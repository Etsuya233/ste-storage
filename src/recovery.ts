import type { Backup, BackupInfo } from "./backups.ts";
import { same, select, type Client, type Fields } from "./model.ts";
import { snapshot, type Session, type StorageCoordinator } from "./storage.ts";

export function belongs(info: BackupInfo, session: Session) {
  return info.target === session.target.key && info.integrity === session.target.integrity;
}

interface Preview {
  client: Client;
  backup: Backup;
  current: Fields;
  session: Session;
}

export class Recovery {
  private readonly storage: StorageCoordinator;
  private busy = false;
  constructor(storage: StorageCoordinator) {
    this.storage = storage;
  }

  // 只使用加载事件中捕获的字段。切换后晚到的检查不清理其他聊天的备份。
  async inspect(session: Session, loaded: Fields, clients = new Map(this.storage.clients)) {
    const { services } = this.storage;
    if (!clients.size) return 0;
    const db = await services.backups();
    let differences = 0;
    for (const info of await db.list()) {
      if (info.kind !== "pending" || !belongs(info, session) || info.session === session.id)
        continue;
      const client = clients.get(info.client);
      if (!client || this.storage.clients.get(info.client) !== client) continue;
      const backup = await db.get(info.id);
      if (!backup || backup.revision !== info.revision || backup.kind !== "pending") continue;
      if (this.storage.active !== session) return 0;
      this.storage.context(session);
      const fields = select(loaded, client.keys);
      if (
        client.keys.every((key) => Object.hasOwn(fields, key)) &&
        same(snapshot(backup.data), fields)
      ) {
        await db.remove(info.id, info.revision);
      } else differences++;
    }
    return differences;
  }

  async preview(info: BackupInfo): Promise<Preview> {
    const session = this.storage.active;
    const client = this.storage.clients.get(info.client);
    if (
      !session ||
      !belongs(info, session) ||
      (session.id === info.session && info.kind === "pending")
    )
      throw new Error("备份与当前打开的聊天不匹配");
    if (!client) throw new Error("请先启用对应插件");
    const backup = await (await this.storage.services.backups()).get(info.id);
    if (
      !backup ||
      backup.revision !== info.revision ||
      backup.kind !== info.kind ||
      !belongs(backup, session)
    )
      throw new Error("备份已变化，请重新选择");
    const current = snapshot(select(this.storage.context(session).chatMetadata, client.keys));
    return { session, client, current, backup };
  }

  async restore(preview: Preview) {
    if (this.busy) throw new Error("正在恢复，请稍候");
    const { session, client, current, backup } = preview;
    const assertCurrent = () => {
      const values = select(this.storage.context(session).chatMetadata, client.keys);
      if (this.storage.clients.get(client.id) !== client || !same(current, snapshot(values)))
        throw new Error("当前内容已变化，请重新预览");
    };
    this.busy = true;
    try {
      await this.preview(backup);
      assertCurrent();
      // 当前版本未能完整保全时，只阻止这次覆盖。其余业务可以继续运行。
      await this.storage.protect(client);
      assertCurrent();
      const result = await client.restore(backup.data, assertCurrent);
      if (backup.kind === "pending") {
        try {
          await (await this.storage.services.backups()).dismiss(backup.id, backup.revision);
        } catch {
          this.storage.services.warn("恢复已完成，原备份仍保留在本机");
        }
      }
      if (this.storage.active === session) return result;
    } finally {
      this.busy = false;
    }
  }
}
