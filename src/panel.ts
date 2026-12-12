import type { BackupInfo } from "./backups.ts";
import { belongs, type Recovery } from "./recovery.ts";
import { message, type StorageCoordinator } from "./storage.ts";

function element<K extends keyof HTMLElementTagNameMap>(name: K, text = "", className = "") {
  const node = document.createElement(name);
  node.textContent = text;
  node.className = className;
  return node;
}

const labels = { pending: "未确认备份", before: "恢复前版本", dismissed: "已保留当前数据" };

export function createPanel(storage: StorageCoordinator, recovery: Recovery) {
  const dialog = element("dialog");
  dialog.id = "ste-storage";
  dialog.setAttribute("aria-label", "聊天保存与恢复");
  const entry = element("div", "", "list-group-item flex-container flexGap5 interactable");
  entry.id = "ste-storage-entry";
  entry.setAttribute("role", "button");
  entry.tabIndex = 0;
  const caption = element("span", "聊天保存与恢复");
  entry.append(
    element("i", "", "fa-solid fa-clock-rotate-left fa-fw extensionsMenuExtensionButton"),
    caption,
  );
  document.querySelector("#extensionsMenu")?.append(entry);
  const heading = element("header");
  const status = element("p");
  const backupNotice = element("div", "", "notice");
  const profileNotice = element("div", "", "notice");
  const feedback = element("p", "", "notice");
  feedback.setAttribute("role", "status");
  const list = element("section");
  const reloadNotice = element("div", "", "notice");
  reloadNotice.hidden = true;
  const reload = element("button", "现在刷新", "primary");
  reload.onclick = () => {
    if (!working) location.reload();
  };
  const later = element("button", "稍后刷新");
  later.onclick = () => dialog.close();
  reloadNotice.append(
    element(
      "p",
      "已恢复并核验。刷新后才能继续编辑该插件的数据。请先等主聊天回复完成，并保存其他草稿。",
    ),
    reload,
    later,
  );
  const close = element("button", "关闭");
  close.onclick = () => dialog.close();
  heading.append(element("strong", "聊天保存与恢复"), close);
  let generation = 0;
  let working = false;
  let backupError = "";

  function setProfilePending(pending: boolean) {
    profileNotice.textContent = pending
      ? "首次启用本机备份，正在等待酒馆保存标识。请暂时不要关闭页面。"
      : "";
  }

  function action(label: string, run: () => Promise<void>, primary = false) {
    const button = element("button", label, primary ? "primary" : "");
    button.onclick = async () => {
      if (working) return;
      const sequence = generation;
      working = true;
      dialog.setAttribute("aria-busy", "true");
      feedback.textContent = "";
      try {
        await run();
      } catch (error) {
        if (sequence === generation) feedback.textContent = message(error);
      } finally {
        working = false;
        dialog.removeAttribute("aria-busy");
      }
    };
    return button;
  }

  function update() {
    const active = storage.active;
    caption.textContent = active?.error
      ? "聊天保存异常 · 查看"
      : active?.unprotected.size || backupError
        ? "本机备份异常 · 查看"
        : "聊天保存与恢复";
    status.textContent = active
      ? ["聊天文件", active.target.file, active.state, active.error].filter(Boolean).join(" · ")
      : "请先打开一个聊天";
    backupNotice.textContent = active?.unprotected.size
      ? "本机备份失败。关闭页面可能丢失未同步的修改，请先强制同步。"
      : backupError;
  }

  async function review(info: BackupInfo) {
    const preview = await recovery.preview(info);
    const { client, current, backup } = preview;
    const box = element("article");
    const cancel = action("返回", refresh);
    const restore = action(
      "恢复备份",
      async () => {
        const confirm = action(
          "确认恢复",
          async () => {
            const result = await recovery.restore(preview);
            if (preview.session !== storage.active) return;
            if (result === "reload") reloadNotice.hidden = false;
            else feedback.textContent = "恢复完成。可通过恢复前版本反悔。";
            await refresh();
          },
          true,
        );
        box.append(element("p", "将替换该插件的当前内容。恢复前会保留一份本机副本。"));
        if (client.reloadAfterRestore) {
          box.append(
            element(
              "p",
              "恢复后需手动刷新整个页面。刷新会中断主聊天回复，未保存的草稿可能丢失。可以稍后刷新。",
              "notice",
            ),
          );
        }
        restore.replaceWith(confirm);
        box.append(cancel);
      },
      true,
    );
    box.append(
      element("strong", info.client + " · " + new Date(info.createdAt).toLocaleString()),
      element("p", "当前 · " + client.summarize(current)),
      element("p", "备份 · " + client.summarize(backup.data)),
      element("small", "条数相同也可能有内容差异。请核对聊天和时间。"),
      restore,
      cancel,
    );
    list.replaceChildren(box);
  }

  function row(info: BackupInfo, matching: boolean) {
    const card = element("article");
    card.append(
      element("strong", info.client + " · " + labels[info.kind]),
      element("small", new Date(info.createdAt).toLocaleString()),
    );
    if (!matching) card.append(element("p", "请打开原聊天后恢复 · " + info.target));
    else if (!storage.clients.has(info.client))
      card.append(element("p", "启用对应插件后才能查看和恢复。"));
    else card.append(action("查看差异", () => review(info), true));
    if (info.kind === "pending" && matching) {
      card.append(
        action("保留当前数据", async () => {
          await (await storage.services.backups()).dismiss(info.id, info.revision);
          feedback.textContent = "不再提醒这份备份，七天内仍可恢复。";
          await refresh();
        }),
      );
    }
    card.append(
      action("导出", async () => {
        const backup = await (await storage.services.backups()).get(info.id);
        if (!backup || backup.revision !== info.revision) throw new Error("备份已变化，请重新选择");
        const link = element("a");
        link.download = info.client + "-" + info.createdAt + ".json";
        link.href = URL.createObjectURL(
          new Blob([JSON.stringify(backup)], { type: "application/json" }),
        );
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 10000);
      }),
    );
    if (info.kind !== "pending" || !matching)
      card.append(
        action("删除", async () => {
          if (!window.confirm("永久删除这份本机副本？")) return;
          await (await storage.services.backups()).remove(info.id, info.revision);
          await refresh();
        }),
      );
    return card;
  }

  async function refresh() {
    const session = storage.active;
    const sequence = generation;
    const contents = element("div");
    const others = element("details");
    others.append(element("summary", "其他聊天的副本"));
    let records: BackupInfo[];
    try {
      records = await (await storage.services.backups()).list();
    } catch (error) {
      if (sequence !== generation || session !== storage.active) return;
      list.replaceChildren();
      backupError = "无法读取本机备份。" + message(error);
      update();
      return;
    }
    if (sequence !== generation || session !== storage.active) return;
    backupError = "";
    update();
    for (const info of records.sort((a, b) => b.createdAt - a.createdAt)) {
      if (session && belongs(info, session)) {
        if (info.session === session.id && info.kind === "pending") continue;
        contents.append(row(info, true));
      } else others.append(row(info, false));
    }
    if (!contents.childElementCount) contents.append(element("p", "当前聊天没有待处理的旧备份。"));
    if (others.childElementCount > 1) contents.append(others);
    list.replaceChildren(contents);
  }

  const sync = action(
    "强制同步",
    async () => {
      await storage.forceSync();
      await refresh();
    },
    true,
  );
  dialog.append(
    heading,
    status,
    reloadNotice,
    sync,
    feedback,
    element("h3", "本机恢复副本"),
    profileNotice,
    backupNotice,
    list,
  );
  document.body.append(dialog);
  function reset() {
    reloadNotice.hidden = true;
    render();
  }
  function render() {
    generation++;
    backupError = "";
    feedback.textContent = "";
    list.replaceChildren();
    update();
    if (dialog.open)
      void refresh().catch((error) => {
        feedback.textContent = message(error);
      });
  }
  function open() {
    if (!dialog.open) dialog.showModal();
    render();
  }
  entry.onclick = (event) => {
    event.stopPropagation();
    document.getElementById("extensionsMenuButton")?.click();
    open();
  };
  entry.onkeydown = (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      entry.click();
    }
  };
  return { open, reset, update, setProfilePending };
}
