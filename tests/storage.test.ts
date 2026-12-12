import "fake-indexeddb/auto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { BackupStore } from "../src/backups.ts";
import { StorageCoordinator } from "../src/storage.ts";
import { Recovery } from "../src/recovery.ts";
import { readFile, type Fields, type Client, type Context } from "../src/model.ts";

function setup() {
  const db = new BackupStore("test-" + Math.random());
  const warnings: string[] = [];
  let disk: Fields = {};
  let calls = 0;
  let timer: (() => void) | undefined;
  const ctx: Context = {
    characters: [{ avatar: "alice.png" }],
    characterId: 0,
    chatId: "chat",
    chatMetadata: { integrity: "one", external: "old" },
    getRequestHeaders: () => ({}),
    saveMetadata: async () => {
      calls++;
      disk = JSON.parse(JSON.stringify(ctx.chatMetadata));
    },
  };
  const coordinator = new StorageCoordinator(
    {
      context: () => ctx,
      backups: async () => db,
      read: async () => disk,
      warn: (s) => warnings.push(s),
      changed: () => {},
    },
    {
      now: () => 0,
      later(cb) {
        timer = cb;
        return 1 as unknown as NodeJS.Timeout;
      },
      cancel() {
        timer = undefined;
      },
    },
  );
  const session = coordinator.switchChat()!;
  const recovery = new Recovery(coordinator);
  const client: Client = {
    id: "phone",
    keys: ["ste_phone"],
    summarize: () => "微信",
    restore: async (data, check) => {
      check();
      await phone.publish(data, { immediate: true });
    },
  };
  const phone = coordinator.register(client);
  const memory = coordinator.register({
    id: "memory",
    keys: ["steMemory", "steMemoryMirror"],
    summarize: () => "记录",
    restore: async () => {},
  });
  const tick = async () => {
    const task = timer;
    timer = undefined;
    task?.();
    await new Promise((resolve) => setImmediate(resolve));
  };
  return {
    coordinator,
    db,
    ctx,
    session,
    phone,
    memory,
    recovery,
    client,
    warnings,
    tick,
    get disk() {
      return disk;
    },
    get calls() {
      return calls;
    },
  };
}

test("业务立即可见，最新字段共同保存，宿主正常返回不清理备份", async () => {
  const f = setup();
  const sending = f.phone.publish({ ste_phone: { a: 1 } });
  assert.deepEqual(f.ctx.chatMetadata.ste_phone, { a: 1 });
  await Promise.all([
    sending,
    f.memory.publish({ steMemory: { space: 1 }, steMemoryMirror: { data: [1] } }),
    f.phone.publish({ ste_phone: { a: 2 } }),
  ]);
  assert.equal(f.calls, 0);
  f.ctx.chatMetadata = { ...f.ctx.chatMetadata, external: "new" };
  await f.tick();
  assert.equal(f.calls, 1);
  assert.deepEqual(f.disk, {
    integrity: "one",
    external: "new",
    ste_phone: { a: 2 },
    steMemory: { space: 1 },
    steMemoryMirror: { data: [1] },
  });
  assert.equal((await f.db.list()).length, 2);
  await f.coordinator.forceSync();
  assert.equal(f.calls, 2);
  assert.equal((await f.db.list()).length, 0);
});

test("Memory 关键提交由业务核验，不产生重复回读", async () => {
  const f = setup();
  f.coordinator.services.read = async () => {
    throw new Error("不应回读");
  };
  await f.memory.publish(
    { steMemory: {}, steMemoryMirror: {} },
    { immediate: true, verify: false },
  );
  assert.equal(f.calls, 1);
  await assert.rejects(f.memory.publish({ steMemory: {} }));
  await assert.rejects(f.phone.publish({ ste_phone: {}, other: true }));
});

test("宿主吞错或核验超时都保留原内容，允许重试", async () => {
  const f = setup();
  const save = f.ctx.saveMetadata;
  f.ctx.saveMetadata = async () => {};
  await assert.rejects(f.phone.publish({ ste_phone: { n: 1 } }, { immediate: true }), /不一致/);
  const read = f.coordinator.services.read;
  f.coordinator.services.read = async () => {
    throw new Error("timeout");
  };
  await assert.rejects(f.coordinator.forceSync(), /timeout/);
  assert.equal((await f.db.list()).length, 1);
  assert.deepEqual(f.ctx.chatMetadata.ste_phone, { n: 1 });
  f.ctx.saveMetadata = save;
  f.coordinator.services.read = read;
  await f.coordinator.forceSync();
  assert.equal((await f.db.list()).length, 0);
});

test("等待核验时的新修改不能被旧回执清除", async () => {
  const f = setup();
  await f.phone.publish({ ste_phone: { n: 1 } });
  const started = Promise.withResolvers<void>(),
    reading = Promise.withResolvers<Fields>();
  f.coordinator.services.read = () => {
    started.resolve();
    return reading.promise;
  };
  const result = f.coordinator.forceSync();
  await started.promise;
  await f.phone.publish({ ste_phone: { n: 2 } });
  reading.resolve(f.disk);
  await assert.rejects(result, /变化/);
  assert.deepEqual((await f.db.get((await f.db.list())[0].id))?.data, { ste_phone: { n: 2 } });
});

test("切换后不补写旧聊天，A → B → A 的旧预览也失效", async () => {
  const f = setup();
  await f.phone.publish({ ste_phone: { n: 1 } });
  f.ctx.chatId = "B";
  f.coordinator.switchChat();
  await f.tick();
  assert.equal(f.calls, 0);
  const [record] = await f.db.list();
  await assert.rejects(f.recovery.preview(record));
  f.ctx.chatId = "chat";
  f.ctx.chatMetadata = { integrity: "one" };
  f.coordinator.switchChat();
  const preview = await f.recovery.preview(record);
  f.ctx.chatId = "B";
  f.coordinator.switchChat();
  f.ctx.chatId = "chat";
  f.coordinator.switchChat();
  await assert.rejects(f.recovery.restore(preview), /变化/);
  assert.equal(f.calls, 0);
});

test("重载只比较，用户手动恢复后可撤销", async () => {
  const f = setup();
  await f.phone.publish({ ste_phone: { n: 2 } });
  f.ctx.chatMetadata = { integrity: "one", ste_phone: { n: 1 }, other: "untouched" };
  const session = f.coordinator.switchChat()!;
  assert.equal(await f.recovery.inspect(session, f.ctx.chatMetadata), 1);
  assert.deepEqual(f.ctx.chatMetadata.ste_phone, { n: 1 });
  const [record] = await f.db.list();
  const preview = await f.recovery.preview(record);
  await f.recovery.restore(preview);
  assert.deepEqual(f.disk.ste_phone, { n: 2 });
  assert.equal(f.disk.other, "untouched");
  const undo = (await f.db.list()).find((i) => i.kind === "before")!;
  await f.recovery.restore(await f.recovery.preview(undo));
  assert.deepEqual(f.disk.ste_phone, { n: 1 });
});

test("同名不同角色、integrity 变化禁止恢复，文件内容匹配静默清理", async () => {
  const f = setup();
  await f.phone.publish({ ste_phone: { n: 2, a: [1, 2], unused: undefined } });
  const [record] = await f.db.list();
  f.ctx.characters = [{ avatar: "bob.png" }];
  f.coordinator.switchChat();
  await assert.rejects(f.recovery.preview(record));
  f.ctx.characters = [{ avatar: "alice.png" }];
  f.ctx.chatMetadata.integrity = "changed";
  f.coordinator.switchChat();
  await assert.rejects(f.recovery.preview(record));
  f.ctx.chatMetadata = { integrity: "one", ste_phone: { a: [1, 2], n: 2 } };
  assert.equal(await f.recovery.inspect(f.coordinator.switchChat()!, f.ctx.chatMetadata), 0);
  assert.deepEqual(await f.db.list(), []);
});

test("配额不足不回滚业务，但无法保全当前内容时禁止覆盖恢复", async () => {
  const f = setup();
  await f.phone.publish({ ste_phone: { n: 2 } });
  const [record] = await f.db.list();
  f.ctx.chatMetadata = { integrity: "one", ste_phone: { n: 1 } };
  f.coordinator.switchChat();
  const put = f.db.put.bind(f.db);
  f.db.put = async () => {
    throw new Error("quota");
  };
  await assert.rejects(f.recovery.restore(await f.recovery.preview(record)), /quota/);
  assert.deepEqual(f.ctx.chatMetadata.ste_phone, { n: 1 });
  await f.phone.publish({ ste_phone: { n: 3 } });
  assert.ok(f.warnings.some((s) => s.includes("quota")));
  await f.tick();
  assert.deepEqual(f.disk.ste_phone, { n: 3 });
  f.db.put = put;
  await f.recovery.restore(await f.recovery.preview(record));
  assert.deepEqual(f.disk.ste_phone, { n: 2 });
});

test("固定文件核验选择正确的群聊和角色路径，并检查身份", async () => {
  const f = setup();
  const fetcher: typeof fetch = async (path, init) => {
    const body = JSON.parse(String(init?.body));
    if (path === "/api/chats/group/get") assert.deepEqual(body, { id: "chat" });
    else {
      assert.equal(path, "/api/chats/get");
      assert.deepEqual(body, { avatar_url: "alice.png", file_name: "chat" });
    }
    return Response.json([{ chat_metadata: { integrity: "one" } }]);
  };
  await readFile(f.session.target, {}, fetcher);
  f.ctx.groupId = "group";
  const group = f.coordinator.switchChat()!.target;
  assert.ok(group.group);
  await readFile(group, {}, fetcher);
  await assert.rejects(readFile({ ...group, integrity: "different" }, {}, fetcher), /身份/);
});
