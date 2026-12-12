import { test } from "node:test";
import assert from "node:assert/strict";
import { tauriProfile, webAccount, type AccountStorage } from "../src/account.ts";

function settings(initial: string | null = null): AccountStorage {
  let value = initial;
  return {
    getItem: () => value,
    setItem: (_, next) => {
      value = next;
    },
  };
}

test("TauriTavern 同一配置只创建一次标识，新配置和网页版各自隔离", async () => {
  const first = settings();
  let writes = 0;
  const created = () => {
    writes++;
  };
  const profile = tauriProfile(first, created);
  assert.equal(tauriProfile(first, created).name, profile.name);
  assert.equal(writes, 1);
  const second = settings();
  assert.notEqual(tauriProfile(second, created).name, profile.name);
  assert.throws(() => profile.check(second), /账号设置已变化/);
  assert.throws(() => profile.check(undefined), /账号设置已变化/);
  const handle = profile.name.split(":")[1];
  assert.notEqual(await webAccount({}, async () => Response.json({ handle })), profile.name);
});

test("账号设置缺失、拒写或标识损坏时不覆盖旧值，不打开默认备份库", () => {
  const unexpected = () => assert.fail("不应报告新标识已写入");
  assert.throws(() => tauriProfile(undefined, unexpected), /未提供/);
  assert.throws(() => tauriProfile({ getItem: () => null, setItem() {} }, unexpected), /无法写入/);
  for (const value of ["", "bad-id"]) {
    const store = settings(value);
    assert.throws(() => tauriProfile(store, unexpected), /无效/);
    assert.equal(store.getItem("ste-storage.profile.v1"), value);
  }
});

test("网页版沿用已有库名，账号未知时拒绝打开", async () => {
  assert.equal(
    await webAccount({}, async () => Response.json({ handle: "alice" })),
    "ste-storage-v1:alice",
  );
  await assert.rejects(
    webAccount({}, async () => new Response(null, { status: 401 })),
    /401/,
  );
  await assert.rejects(
    webAccount({}, async () => Response.json({ handle: " " })),
    /账号标识/,
  );
});
