import { BackupStore } from "./backups.ts";
import { tauriProfile, webAccount, type AccountStorage } from "./account.ts";
import { locate, readFile, type Context, type Client } from "./model.ts";
import { Recovery } from "./recovery.ts";
import { StorageCoordinator, message } from "./storage.ts";
import { createPanel } from "./panel.ts";

interface Host extends Context {
  accountStorage?: AccountStorage;
  eventSource: { on(event: string, callback: (...args: unknown[]) => void): void };
  eventTypes: Record<string, string>;
}

const page = window as unknown as Window & {
  __TAURITAVERN__?: { ready?: Promise<unknown> };
  __TAURITAVERN_MAIN_READY__?: Promise<unknown>;
  SillyTavern: { getContext(): Host };
  STE_STORAGE_API?: unknown;
  toastr?: { warning(text: string, title: string, options: object): void };
};
const context = () => page.SillyTavern.getContext();
let database: Promise<BackupStore> | undefined;
let profile: ReturnType<typeof tauriProfile> | undefined;

async function openAccount() {
  if (!tauriReady) return new BackupStore(await webAccount(context().getRequestHeaders()));
  // 宿主桥和账号设置独立初始化。超时只影响本机备份，后续请求仍可重试。
  let timer: number | undefined;
  try {
    await Promise.race([
      tauriReady,
      new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => reject(new Error("TauriTavern 账号设置尚未就绪")), 10_000);
      }),
    ]);
  } finally {
    window.clearTimeout(timer);
  }
  profile = tauriProfile(context().accountStorage, () => panel.setProfilePending(true));
  return new BackupStore(profile.name);
}

async function backups() {
  // 身份未知时不把不同账号的私有备份混进默认库。允许下一次操作重试。
  database ??= openAccount().catch((error) => {
    database = undefined;
    throw error;
  });
  const db = await database;
  profile?.check(context().accountStorage);
  return db;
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
// TauriTavern 会向后注册的扩展重放 SETTINGS_LOADED 和 APP_READY。
const tauriReady =
  page.__TAURITAVERN__ || page.__TAURITAVERN_MAIN_READY__
    ? Promise.all([
        page.__TAURITAVERN__?.ready ?? page.__TAURITAVERN_MAIN_READY__,
        new Promise<void>((resolve) => {
          on("SETTINGS_LOADED", () => resolve());
          on("APP_READY", () => resolve());
        }),
      ])
    : undefined;
if (tauriReady) on("SETTINGS_UPDATED", () => panel.setProfilePending(false));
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
