import { BackupStore } from "./backups.ts";
import { locate, readFile, type Context, type Client } from "./model.ts";
import { Recovery } from "./recovery.ts";
import { StorageCoordinator, message } from "./storage.ts";
import { createPanel } from "./panel.ts";

interface Host extends Context {
  eventSource: { on(event: string, callback: (...args: unknown[]) => void): void };
  eventTypes: Record<string, string>;
}

const page = window as unknown as Window & {
  SillyTavern: { getContext(): Host };
  STE_STORAGE_API?: unknown;
  toastr?: { warning(text: string, title: string, options: object): void };
};
const context = () => page.SillyTavern.getContext();
let database: Promise<BackupStore> | undefined;

async function openAccount() {
  const response = await fetch("/api/users/me", {
    headers: context().getRequestHeaders(),
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error("无法确认当前帐号");
  const { handle } = await response.json();
  if (typeof handle !== "string" || !handle) throw new Error("宿主未返回帐号标识");
  return new BackupStore("ste-storage-v1:" + handle);
}

function backups() {
  // 身份未知时不把不同账号的私有备份混进默认库。允许下一次操作重试。
  database ??= openAccount().catch((error) => {
    database = undefined;
    throw error;
  });
  return database;
}

function warn(text: string) {
  if (page.toastr)
    page.toastr.warning(text, "聊天保存与恢复", {
      escapeHtml: true,
      preventDuplicates: true,
      timeOut: 10000,
      onclick: () => panel.open(),
    });
  else console.warn("[STE Storage]", text);
}

const storage = new StorageCoordinator({
  context,
  backups,
  warn,
  changed: () => panel.update(),
  read: (target) => readFile(target, context().getRequestHeaders()),
});
const recovery = new Recovery(storage);
const panel = createPanel(storage, recovery);
page.STE_STORAGE_API = {
  version: 1,
  register: (client: Client) => {
    const connection = storage.register(client);
    // Memory 初始化 SQLite 可能晚于聊天加载。注册时还未发布业务修改。
    inspect(new Map([[client.id, client]]));
    return connection;
  },
  forceSync: () => storage.forceSync(),
  openRecovery: () => panel.open(),
};

let preparingReply = false;

function loadChat() {
  preparingReply = false;
  storage.switchChat();
  panel.reset();
  inspect();
}

function inspect(clients?: Map<string, Client>) {
  const session = storage.active;
  if (!session) return;
  const loaded = { ...context().chatMetadata };
  void recovery
    .inspect(session, loaded, clients)
    .then((count) => {
      if (session === storage.active && count > 0)
        warn("发现与聊天文件不同的本机备份，点击查看。当前内容未被替换。");
    })
    .catch((error) => {
      if (session === storage.active) warn("本机备份检查失败：" + message(error));
    });
}

const { eventTypes: types, eventSource: events } = context();
function on(name: string, callback: (...args: unknown[]) => void) {
  if (types[name]) events.on(types[name], callback);
}
on("CHAT_CHANGED", loadChat);
function refreshIdentity() {
  const next = locate(context());
  if (
    next?.key !== storage.active?.target.key ||
    next?.integrity !== storage.active?.target.integrity
  )
    loadChat();
}
on("CHAT_RENAMED", refreshIdentity);
on("CHARACTER_RENAMED", refreshIdentity);
on("GROUP_UPDATED", refreshIdentity);
// ST 在解析斜杠命令、检查连接之前发 STARTED，提前返回时不一定发 ENDED。
// 请求组装完成才进入低频保存。Tauri 恢复已有 Agent 任务时跳过请求组装。
on("GENERATION_STARTED", (type, options, dryRun) => {
  if (dryRun === true) return;
  preparingReply = type !== "quiet" && type !== "impersonate";
  if (preparingReply && (options as { agentResume?: boolean } | undefined)?.agentResume) {
    preparingReply = false;
    storage.queue.setGenerating(true);
  }
});
on("GENERATE_AFTER_DATA", (_, dryRun) => {
  if (dryRun === true || !preparingReply) return;
  preparingReply = false;
  storage.queue.setGenerating(true);
});
function finishReply() {
  preparingReply = false;
  storage.queue.setGenerating(false);
}
on("GENERATION_ENDED", finishReply);
on("GENERATION_STOPPED", finishReply);
on("APP_READY", () => {
  if (!storage.active) loadChat();
});
loadChat();
void backups()
  .then((db) => db.prune(Date.now()))
  .catch((error) => console.warn("[STE Storage]", error));
