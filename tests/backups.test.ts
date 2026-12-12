import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { test } from "node:test";
import { BackupStore, type Backup } from "../src/backups.ts";

const backup: Backup = {
  id: "one",
  session: "tab-a",
  target: "chat",
  client: "phone",
  integrity: "token",
  revision: 1,
  createdAt: 100,
  kind: "pending",
  data: { messages: ["hello"] },
};

test("lists only summaries and reads the full backup across connections", async (t) => {
  const store = new BackupStore(t.name);
  assert.deepEqual(await store.list(), []);
  await store.put(backup);
  const { data, ...summary } = backup;
  assert.deepEqual(await store.list(), [summary]);
  assert.deepEqual(await new BackupStore(t.name).get(backup.id), backup);
});

test("concurrent updates keep the newest revision and reject stale operations", async (t) => {
  const store = new BackupStore(t.name);
  const other = new BackupStore(t.name);
  const latest = { ...backup, revision: 3, data: { messages: ["changed"] } };
  await store.put(backup);
  const [newer] = await Promise.allSettled([
    store.put(latest),
    other.put({ ...backup, revision: 2 }),
  ]);
  assert.equal(newer.status, "fulfilled");
  await assert.rejects(other.put(backup), /conflict/);
  await assert.rejects(other.put(latest), /conflict/);
  await assert.rejects(other.remove(backup.id, 1), /conflict/);
  await assert.rejects(other.dismiss(backup.id, 1), /conflict/);
  assert.deepEqual(await store.get(backup.id), latest);
  await other.remove(backup.id, 3);
  assert.equal(await store.get(backup.id), undefined);
  assert.deepEqual(await store.list(), []);
});

test("refuses to overwrite a different identity or a protected backup", async (t) => {
  const store = new BackupStore(t.name);
  await store.put(backup);
  for (const field of ["session", "target", "integrity", "client"]) {
    await assert.rejects(store.put({ ...backup, revision: 2, [field]: "other" }), /conflict/);
  }
  await assert.rejects(store.put({ ...backup, revision: 2, kind: "before" }), /conflict/);
  assert.deepEqual(await store.get(backup.id), backup);
  for (const kind of ["before", "dismissed"] as const) {
    const record = { ...backup, id: kind, kind };
    await store.put(record);
    await assert.rejects(store.put({ ...backup, id: kind, revision: 2 }), /conflict/);
    assert.deepEqual(await store.get(kind), record);
  }
});

test("retains dismissed data for seven days from dismissal, preserving pending and before", async (t) => {
  const store = new BackupStore(t.name);
  const day = 86400000;
  const now = 20 * day;
  t.mock.method(Date, "now", () => now);
  await store.put(backup);
  await store.put({ ...backup, id: "two" });
  await store.put({ ...backup, id: "three", kind: "before" });
  await store.dismiss(backup.id, 1);
  await store.prune(now + 7 * day - 1);
  assert.deepEqual(await store.get(backup.id), { ...backup, kind: "dismissed" });
  await store.prune(now + 7 * day);
  assert.equal(await store.get(backup.id), undefined);
  assert.deepEqual((await store.list()).map((info) => info.kind).sort(), ["before", "pending"]);
});

test("a failed payload write rolls back the summary update", async (t) => {
  const store = new BackupStore(t.name);
  await store.put(backup);
  await assert.rejects(store.put({ ...backup, revision: 2, data: { invalid: () => {} } }), {
    name: "DataCloneError",
  });
  assert.deepEqual(await store.get(backup.id), backup);
});

test("unavailable IndexedDB rejects reads and writes", async (t) => {
  const store = new BackupStore(t.name);
  const original = globalThis.indexedDB;
  try {
    Reflect.deleteProperty(globalThis, "indexedDB");
    await assert.rejects(store.list(), /unavailable/);
    await assert.rejects(store.put(backup), /unavailable/);
  } finally {
    globalThis.indexedDB = original;
  }
});

test("a transaction abort after successful writes still rejects put", async (t) => {
  const store = new BackupStore(t.name);
  await store.put(backup);
  const put = IDBObjectStore.prototype.put;
  t.mock.method(
    IDBObjectStore.prototype,
    "put",
    function (this: IDBObjectStore, ...args: Parameters<typeof put>) {
      const request = put.apply(this, args);
      if (this.name === "payloads") request.onsuccess = () => this.transaction.abort();
      return request;
    },
  );
  await assert.rejects(store.put({ ...backup, revision: 2 }), /abort/i);
  assert.deepEqual(await store.get(backup.id), backup);
});
