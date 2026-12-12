// Build first. Resolve playwright-core locally or via NODE_PATH. Optional overrides:
// CHROMIUM_EXECUTABLE_PATH, WEBKIT_EXECUTABLE_PATH. Pass "chromium" or "webkit" to run one engine.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";

const { chromium, webkit } = createRequire(import.meta.url)("playwright-core");
const bundle = await readFile(new URL("../dist/index.js", import.meta.url), "utf8");
const style = await readFile(new URL("../dist/style.css", import.meta.url), "utf8");
const origin = "http://ste-storage.test";

function installHost(chatMetadata, tauri, account) {
  const listeners = new Map();
  window.hostEvent = (name, ...args) => {
    for (const callback of listeners.get(name) ?? []) callback(...args);
  };
  const context = {
    chatMetadata,
    chatId: "example",
    characterId: 0,
    characters: [{ avatar: "owner.png" }],
    eventTypes: {
      APP_READY: "app",
      SETTINGS_LOADED: "settings",
      SETTINGS_UPDATED: "saved-settings",
      GENERATION_STARTED: "start",
      GENERATE_AFTER_DATA: "assembled",
      GENERATION_ENDED: "end",
      GENERATION_STOPPED: "stop",
    },
    eventSource: {
      on(name, callback) {
        if (!listeners.has(name)) listeners.set(name, []);
        listeners.get(name).push(callback);
        if (name === "settings" && context.accountStorage) callback();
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
  if (tauri) {
    // 两份宿主配置共用同一个浏览器和站点，只有收到加载事件后才允许访问设置。
    window.__TAURITAVERN__ = {
      ready: new Promise((resolve) => {
        window.bridgeReady = resolve;
      }),
    };
    window.loadSettings = () => {
      const state = JSON.parse(localStorage.getItem(account) ?? "{}");
      context.accountStorage = {
        getItem: (key) => state[key] ?? null,
        setItem(key, value) {
          state[key] = value;
          window.profileWrites++;
        },
      };
      window.persistSettings = () => {
        localStorage.setItem(account, JSON.stringify(state));
        window.hostEvent("saved-settings");
      };
      window.hostEvent("settings");
    };
    window.profileWrites = 0;
    // 重开时先加载设置，再加载插件，验证宿主重放事件的路径。
    if (localStorage.getItem(account)) {
      window.loadSettings();
      window.bridgeReady();
    }
  }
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

async function smoke(browser, tauri) {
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
  let account = "test";
  let accountRequests = 0;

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
           <div id="extensionsMenu"></div><script>(${installHost})(${JSON.stringify(file)},${tauri},${JSON.stringify(account)})</script>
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
        accountRequests++;
        if (tauri || !account) return route.fulfill({ status: 404 });
        return route.fulfill({ json: { handle: account } });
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
  if (tauri) {
    await page.evaluate(() => window.loadSettings());
    assert.equal(await page.evaluate(() => window.profileWrites), 0);
    await page.evaluate(() => window.bridgeReady());
    await open();
    await panel.getByText(/正在等待酒馆保存标识/).waitFor();
    assert.equal(await page.evaluate(() => window.profileWrites), 1);
    await page.evaluate(() => window.persistSettings());
    await panel.getByText(/正在等待酒馆保存标识/).waitFor({ state: "hidden" });
    await button("关闭").click();
  }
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
  // 同一聊天、同一站点、不同账号不能看到之前写入的待恢复副本。
  account = "other";
  await page.reload();
  if (tauri) {
    await page.evaluate(() => window.bridgeReady());
    await page.evaluate(() => window.loadSettings());
  }
  await open();
  await panel.getByText("当前聊天没有待处理的旧备份。").waitFor();
  assert.equal(await panel.locator("article").count(), 0);
  if (tauri) {
    await page.evaluate(() => window.persistSettings());
    assert.equal(await page.evaluate(() => window.profileWrites), 1);
    assert.equal(
      await page.evaluate(() => localStorage.getItem("test") === localStorage.getItem("other")),
      false,
    );
  }
  account = "test";
  await page.reload();
  // Check a slow client that has not registered when Storage first examines the chat.
  await open();
  await panel.getByText("启用对应插件后才能查看和恢复。").waitFor();
  if (tauri) assert.equal(await page.evaluate(() => window.profileWrites), 0);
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
  if (tauri) {
    assert.equal(accountRequests, 0);
    assert.deepEqual(await page.evaluate(() => window.warnings), []);
  } else {
    // 账号接口出错时文件仍可核验，备份列表错误单独呈现。账号恢复后允许重试。
    account = "";
    await page.reload();
    await page.evaluate(installClient);
    await page.evaluate(() => window.client.publish({ phone: "no local backup" }));
    await open();
    await button("强制同步").click();
    await settled();
    assert.equal(file.phone, "no local backup");
    await panel.getByText(/聊天文件.*已核验/).waitFor();
    await panel.getByText(/无法读取本机备份.*404/).waitFor();
    assert.equal(await panel.getByRole("status").textContent(), "");
    account = "test";
    await button("强制同步").click();
    await settled();
    await panel.getByText(/无法读取本机备份/).waitFor({ state: "hidden" });
  }
  assert.deepEqual(errors, []);
  await context.close();
}

for (const name of process.argv.length > 2 ? process.argv.slice(2) : ["chromium", "webkit"]) {
  const engine = { chromium, webkit }[name];
  assert.ok(engine, "unknown browser: " + name);
  const browser = await engine.launch({
    executablePath: process.env[name.toUpperCase() + "_EXECUTABLE_PATH"],
  });
  try {
    await smoke(browser, false);
    await smoke(browser, true);
    console.log(name, browser.version(), "HTTP recovery smoke passed");
  } finally {
    await browser.close();
  }
}
