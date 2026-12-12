import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { SaveQueue } from "../src/queue.ts";

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function setup(t: TestContext, save = async () => {}) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  const calls: number[] = [];
  const failures: unknown[] = [];
  const queue = new SaveQueue(
    async () => {
      calls.push(Date.now());
      await save();
    },
    (error) => failures.push(error),
    { now: Date.now, later: setTimeout, cancel: clearTimeout },
  );

  async function tick(ms: number) {
    t.mock.timers.tick(ms);
    await setImmediate();
  }
  return { queue, calls, failures, tick };
}

test("saves five seconds after the last change, capped at thirty seconds", async (t) => {
  const { queue, calls, tick } = setup(t);
  queue.dirty();
  await tick(4000);
  queue.dirty();
  await tick(4999);
  assert.deepEqual(calls, []);
  await tick(1);
  assert.deepEqual(calls, [9000]);

  for (let i = 0; i < 8; i++) {
    queue.dirty();
    await tick(i === 7 ? 1999 : 4000);
  }
  assert.deepEqual(calls, [9000]);
  await tick(1);
  assert.deepEqual(calls, [9000, 39000]);
});

test("generation end allows five seconds for the host without moving the original deadline", async (t) => {
  const { queue, calls, tick } = setup(t);
  queue.dirty();
  await tick(4000);
  queue.setGenerating(true);
  await tick(25999);
  assert.deepEqual(calls, []);
  await tick(1);
  queue.dirty();
  await tick(30000);
  assert.deepEqual(calls, [30000, 60000]);
  queue.dirty();
  await tick(29000);
  queue.setGenerating(false);
  await tick(999);
  assert.deepEqual(calls, [30000, 60000]);
  await tick(1);
  assert.deepEqual(calls, [30000, 60000, 90000]);
  queue.setGenerating(true);
  queue.dirty();
  await tick(7000);
  queue.setGenerating(false);
  await tick(4999);
  assert.equal(calls.length, 3);
  await tick(1);
  assert.equal(calls.at(-1), 102000);
});

test("auto-continue cannot keep postponing an unsaved edit", async (t) => {
  const { queue, calls, tick } = setup(t);
  queue.setGenerating(true);
  queue.dirty();
  await tick(18000);
  queue.setGenerating(false);
  await tick(2000);
  queue.setGenerating(true);
  queue.dirty();
  await tick(9999);
  assert.deepEqual(calls, []);
  await tick(1);
  assert.deepEqual(calls, [30000]);
  await tick(8000);
  queue.setGenerating(false);
  await tick(5000);
  assert.equal(calls.length, 1);
});

test("flush immediately saves and verifies once even during generation", async (t) => {
  const { queue, calls, tick } = setup(t);
  queue.setGenerating(true);
  queue.dirty();
  let verified = false;
  await queue.flush(async () => {
    assert.deepEqual(calls, [0]);
    verified = true;
  });
  assert.equal(verified, true);
  await tick(60000);
  assert.deepEqual(calls, [0]);
});

test("a slow host coalesces overdue streaming changes without a burst", async (t) => {
  const gate = deferred();
  const versions: number[] = [];
  let version = 0;
  const { queue, calls, tick } = setup(t, async () => {
    versions.push(version);
    await gate.promise;
  });
  queue.setGenerating(true);
  queue.dirty();
  await tick(30000);
  for (let i = 0; i < 10; i++) {
    version++;
    queue.dirty();
    await tick(10000);
  }
  assert.deepEqual(calls, [30000]);
  gate.resolve();
  await setImmediate();
  await tick(0);
  assert.deepEqual(versions, [0, 10]);
  queue.dirty();
  await tick(29999);
  assert.deepEqual(calls, [30000, 130000]);
  await tick(1);
  assert.deepEqual(calls, [30000, 130000, 160000]);
});

test("a queued flush consumes changes up to its actual start, including overdue ones", async (t) => {
  const gate = deferred();
  const { queue, calls, tick } = setup(t, () => gate.promise);
  const first = queue.flush();
  await tick(0);
  queue.dirty();
  await tick(6000);
  const next = queue.flush();
  queue.dirty();
  await tick(6000);
  gate.resolve();
  await Promise.all([first, next]);
  await tick(30000);
  assert.deepEqual(calls, [0, 12000]);
});

test("failure reports once and preserves changes arriving during the failed save", async (t) => {
  const gate = deferred();
  let first = true;
  const { queue, calls, failures, tick } = setup(t, async () => {
    if (first) {
      first = false;
      await gate.promise;
    }
  });
  queue.dirty();
  await tick(5000);
  queue.dirty();
  await tick(1000);
  const failure = new Error("host failure");
  gate.reject(failure);
  await setImmediate();
  assert.deepEqual(failures, [failure]);
  await tick(3999);
  assert.deepEqual(calls, [5000]);
  await tick(1);
  assert.deepEqual(calls, [5000, 10000]);
  await assert.rejects(
    queue.flush(async () => {
      throw new Error("verify failed");
    }),
    /verify failed/,
  );
  assert.deepEqual(failures, [failure]);
});

test("reset cancels pending work and unstarted verification but serializes the next chat", async (t) => {
  const gate = deferred();
  const { queue, calls, failures, tick } = setup(t, () => gate.promise);
  let verified = false;
  const verify = async () => {
    verified = true;
  };
  const active = assert.rejects(queue.flush(verify), /聊天已切换/);
  await tick(0);
  const pending = assert.rejects(queue.flush(verify), /聊天已切换/);
  queue.dirty();
  queue.reset();
  await pending;
  await tick(5000);
  queue.dirty();
  await tick(5000);
  assert.deepEqual(calls, [0]);
  gate.resolve();
  await active;
  await tick(0);
  assert.deepEqual(calls, [0, 10000]);
  assert.equal(verified, false);
  assert.deepEqual(failures, []);
});

test("reset leaves a running read-only verification intact and drops the old timer", async (t) => {
  const gate = deferred();
  const { queue, calls, tick } = setup(t);
  let verifying = false;
  const active = queue.flush(async () => {
    verifying = true;
    await gate.promise;
  });
  await tick(0);
  assert.equal(verifying, true);
  queue.reset();
  gate.resolve();
  await active;
  queue.dirty();
  queue.reset();
  await tick(30000);
  assert.deepEqual(calls, [0]);
});

test("host failure rejects a forced save without running its verification", async (t) => {
  const { queue, failures } = setup(t, async () => {
    throw new Error("host failure");
  });
  let verified = false;
  await assert.rejects(
    queue.flush(async () => {
      verified = true;
    }),
    /host failure/,
  );
  assert.equal(verified, false);
  assert.deepEqual(failures, []);
});

test("an old chat's late auto-save failure never surfaces in the next chat", async (t) => {
  const gate = deferred();
  const { queue, calls, failures, tick } = setup(t, () => gate.promise);
  queue.dirty();
  await tick(5000);
  queue.reset();
  gate.reject(new Error("old chat"));
  await setImmediate();
  assert.deepEqual(failures, []);
  assert.deepEqual(calls, [5000]);
});
