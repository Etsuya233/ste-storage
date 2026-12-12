// Build first. Resolve playwright-core locally or via NODE_PATH. Optional overrides:
// CHROMIUM_EXECUTABLE_PATH, WEBKIT_EXECUTABLE_PATH. Pass "chromium" or "webkit" to run one engine.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";

const { chromium, webkit } = createRequire(import.meta.url)("playwright-core");
const bundle = await readFile(new URL("../dist/index.js", import.meta.url), "utf8");
const style = await readFile(new URL("../dist/style.css", import.meta.url), "utf8");
const origin = "http://ste-storage.test";

function installHost(chatMetadata) {
  const listeners = new Map();
  window.hostEvent = (name, ...args) => listeners.get(name)?.(...args);
  const context = {
    chatMetadata,
    chatId: "example",
    characterId: 0,
    characters: [{ avatar: "owner.png" }],
    eventTypes: {
      GENERATION_STARTED: "start",
      GENERATE_AFTER_DATA: "assembled",
      GENERATION_ENDED: "end",
      GENERATION_STOPPED: "stop",
    },
    eventSource: {
      on(name, callback) {
        listeners.set(name, callback);
      },
    },
    getRequestHeaders: () => ({ "Content-Type": "application/json" }),
    async saveMetadata() {
      const response = await fetch("/mock/save", {
        method: "POST",
        body: JSON.stringify(context.chatMetadata),
      });
      if (!response.ok) throw new Error("mock save failed");
    },
  };
  window.SillyTavern = { getContext: () => context };
  window.warnings = [];
  window.toastr = { warning: (text) => window.warnings.push(text) };
}

function installClient() {
  window.client = window.STE_STORAGE_API.register({
    id: "phone",
    keys: ["phone"],
    reloadAfterRestore: true,
    summarize: (data) => data.phone,
    async restore(data, assertCurrent) {
      assertCurrent();
      await window.client.publish(data, { immediate: true });
      return "reload";
    },
  });
}

async function smoke(browser) {
  const context = await browser.newContext({ serviceWorkers: "block" });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  if (process.env.DEBUG_SMOKE) {
    page.on("console", (message) => console.log(message.text()));
    page.on("pageerror", console.error);
  }
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  let file = { integrity: "abc", phone: "initial", unrelated: "kept" };
  let swallow = false;
  let saves = 0;
  let reads = 0;

  // All traffic is fulfilled in memory, including reloads. Never contact a real host.
  await context.route("**/*", (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    switch (url.pathname) {
      case "/":
        return route.fulfill({
          contentType: "text/html; charset=utf-8",
          body: `<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/style.css">
           <div id="extensionsMenu"></div><script>(${installHost})(${JSON.stringify(file)})</script>
           <script src="/index.js"></script>`,
        });
      case "/style.css":
        return route.fulfill({ contentType: "text/css", body: style });
      case "/index.js":
        return route.fulfill({
          contentType: "application/javascript; charset=utf-8",
          body: bundle,
        });
      case "/api/users/me":
        return route.fulfill({ json: { handle: "test" } });
      case "/mock/save":
        saves++;
        if (!swallow) file = request.postDataJSON();
        return route.fulfill({ json: {} });
      case "/api/chats/get":
        reads++;
        return route.fulfill({ json: [{ chat_metadata: file }] });
      default:
        return route.abort();
    }
  });

  const panel = page.locator("#ste-storage");
  const button = (name, scope = panel) => scope.getByRole("button", { name, exact: true });
  const open = () => page.locator("#ste-storage-entry").click();
  const current = () => page.evaluate(() => SillyTavern.getContext().chatMetadata.phone);
  const settled = () => page.locator("#ste-storage[aria-busy]").waitFor({ state: "detached" });

  await page.goto(origin);
  await page.evaluate(installClient);
  assert.deepEqual(
    await page.evaluate(() => [
      window.isSecureContext,
      window.STE_STORAGE_API?.version,
      typeof window.client?.publish,
    ]),
    [false, 1, "function"],
  );
  await page.evaluate(() => window.client.publish({ phone: "saved" }));
  await open();
  await button("强制同步").click();
  await settled();
  assert.deepEqual([saves, reads, file.phone], [1, 1, "saved"]);

  // Simulate a native save that resolves without persisting. Only IndexedDB retains the unsaved edit.
  swallow = true;
  await assert.rejects(
    page.evaluate(() => window.client.publish({ phone: "local" }, { immediate: true })),
    /不一致/,
  );
  assert.deepEqual([saves, reads, file.phone, await current()], [2, 2, "saved", "local"]);
  swallow = false;
  await page.reload();
  // Check a slow client that has not registered when Storage first examines the chat.
  await open();
  await panel.getByText("启用对应插件后才能查看和恢复。").waitFor();
  await button("关闭").click();
  await page.evaluate(installClient);
  await page.waitForFunction(() => window.warnings.length > 0);
  assert.match((await page.evaluate(() => window.warnings)).join(" "), /不同的本机备份/);
  await open();
  await button("保留当前数据").click();
  await settled();
  assert.deepEqual([saves, file.phone, await current()], [2, "saved", "saved"]);

  async function restore(label, before, after, count) {
    const row = panel.locator("article").filter({ hasText: label });
    await button("查看差异", row).click();
    await panel.getByText("当前 · " + before, { exact: true }).waitFor();
    await panel.getByText("备份 · " + after, { exact: true }).waitFor();
    await button("恢复备份").click();
    await panel.getByText(/刷新会中断主聊天回复/).waitFor();
    assert.deepEqual([saves, await current()], [count - 1, before]);
    await button("确认恢复").click();
    await settled();
    await button("稍后刷新").waitFor();
    assert.deepEqual(
      [saves, reads, file.phone, await current(), file.unrelated],
      [count, count, after, after, "kept"],
    );
  }

  await restore("已保留当前数据", "saved", "local", 3);
  await button("稍后刷新").click();
  assert.equal(await current(), "local");
  await open();
  await button("现在刷新").waitFor();
  await restore("恢复前版本", "local", "saved", 4);
  // 下一次装载 Storage 前安装时钟，让 Date.now 和 setTimeout 使用同一时间源。
  await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
  await Promise.all([page.waitForEvent("load"), button("现在刷新").click()]);
  assert.equal(await current(), "saved");
  assert.equal(await page.evaluate(() => typeof window.client), "undefined");

  // 模拟斜杠命令提前退出和自动续写。
  await page.evaluate(installClient);
  await page.clock.pauseAt(new Date("2026-01-01T00:01:00Z"));
  async function expectSaveAfter(ms, value) {
    const before = saves;
    await page.clock.fastForward(ms - 1);
    assert.equal(saves, before);
    await Promise.all([page.waitForResponse(origin + "/mock/save"), page.clock.fastForward(1)]);
    assert.equal(saves, before + 1);
    assert.equal(file.phone, value);
  }
  await page.evaluate(async () => {
    window.hostEvent("start", "normal", {}, false);
    await window.client.publish({ phone: "after command" });
  });
  await expectSaveAfter(5000, "after command");
  await page.evaluate(async () => {
    window.hostEvent("start", "normal", {}, false);
    window.hostEvent("assembled", {}, false);
    await window.client.publish({ phone: "during reply" });
  });
  await page.clock.fastForward(18000);
  assert.equal(saves, 5);
  await page.evaluate(() => window.hostEvent("end"));
  await page.clock.fastForward(2000);
  await page.evaluate(() => {
    window.hostEvent("start", "continue", {}, false);
    window.hostEvent("assembled", {}, false);
  });
  await expectSaveAfter(10000, "during reply");
  await page.evaluate(async () => {
    window.hostEvent("stop");
    window.hostEvent("start", "quiet", {}, false);
    window.hostEvent("assembled", {}, false);
    await window.client.publish({ phone: "after stop" });
  });
  await expectSaveAfter(5000, "after stop");
  assert.deepEqual(errors, []);
}

for (const name of process.argv.length > 2 ? process.argv.slice(2) : ["chromium", "webkit"]) {
  const engine = { chromium, webkit }[name];
  assert.ok(engine, "unknown browser: " + name);
  const browser = await engine.launch({
    executablePath: process.env[name.toUpperCase() + "_EXECUTABLE_PATH"],
  });
  try {
    await smoke(browser);
    console.log(name, browser.version(), "HTTP recovery smoke passed");
  } finally {
    await browser.close();
  }
}
