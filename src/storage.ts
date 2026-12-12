import { BackupStore, type Backup } from "./backups.ts";
import {
  locate,
  same,
  select,
  uniqueId,
  type Client,
  type Fields,
  type Context,
  type Target,
} from "./model.ts";
import { SaveQueue, type Clock } from "./queue.ts";

export interface Session {
  id: string;
  target: Target;
  revision: number;
  writes: Map<string, { record: Backup; done: Promise<void> }>;
  state: string;
  error: string;
  unprotected: Set<string>;
}

interface Check {
  client: Client;
  data: Fields;
  write?: { record: Backup; done: Promise<void> };
}

export interface Services {
  context(): Context;
  read(target: Target): Promise<Fields>;
  backups(): Promise<BackupStore>;
  warn(message: string): void;
  changed(): void;
}

export function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export function snapshot(data: Fields): Fields {
  return JSON.parse(JSON.stringify(data));
}

export class StorageCoordinator {
  readonly clients = new Map<string, Client>();
  readonly services: Services;
  readonly queue: SaveQueue;
  active?: Session;

  constructor(services: Services, clock?: Clock) {
    this.services = services;
    this.queue = new SaveQueue(
      () => this.save(),
      (error) => this.fail(error),
      clock,
    );
  }

  switchChat() {
    this.queue.reset();
    const target = locate(this.services.context());
    this.active = target
      ? {
          id: uniqueId(),
          target,
          revision: 0,
          writes: new Map(),
          state: "暂无待保存修改",
          error: "",
          unprotected: new Set(),
        }
      : undefined;
    this.services.changed();
    return this.active;
  }

  // ST 可在同一聊天内替换 metadata 对象。每次发布从最新宿主上下文取值。
  context(session = this.active) {
    const ctx = this.services.context();
    const target = locate(ctx);
    if (
      !session ||
      session !== this.active ||
      target?.key !== session.target.key ||
      target.integrity !== session.target.integrity
    )
      throw new Error("当前聊天已变化，请回到原聊天后再试");
    return ctx;
  }

  register(client: Client) {
    const { id, keys } = client;
    const owners = new Set([...this.clients.values()].flatMap((c) => c.keys));
    if (
      !id ||
      this.clients.has(id) ||
      !keys.length ||
      keys.some((key) => !key || owners.has(key) || key === "integrity" || key === "__proto__")
    )
      throw new Error("重复或无效的 STE Storage 注册：" + id);
    this.clients.set(id, client);
    this.services.changed();
    return {
      publish: (data: Fields, options?: { immediate?: boolean; verify?: boolean }) =>
        this.publish(client, data, options),
      protect: () => this.protect(client),
      dispose: () => {
        if (this.clients.get(id) === client) this.clients.delete(id);
      },
    };
  }

  private fail(error: unknown) {
    if (!this.active) return;
    this.active.error = message(error);
    this.active.state = "保存异常";
    this.services.changed();
    this.services.warn("聊天保存异常：" + message(error));
  }

  private record(
    session: Session,
    client: Client,
    data: Fields,
    kind: "pending" | "before",
  ): Backup {
    return {
      id: kind === "pending" ? session.id + ":" + client.id : uniqueId(),
      client: client.id,
      session: session.id,
      revision: session.revision,
      kind,
      createdAt: Date.now(),
      target: session.target.key,
      integrity: session.target.integrity,
      data,
    };
  }

  async protect(client: Client) {
    const session = this.active!;
    const data = snapshot(select(this.context(session).chatMetadata, client.keys));
    const record = this.record(session, client, data, "before");
    await (await this.services.backups()).put(record);
    if (!same(data, snapshot(select(this.context(session).chatMetadata, client.keys))))
      throw new Error("保全期间内容已变化，请重新确认");
  }

  private async publish(
    client: Client,
    data: Fields,
    options?: { immediate?: boolean; verify?: boolean },
  ) {
    const session = this.active!;
    const ctx = this.context(session);
    if (
      this.clients.get(client.id) !== client ||
      client.keys.some((k) => !Object.hasOwn(data, k) || data[k] === undefined) ||
      Object.keys(data).some((key) => !client.keys.includes(key))
    )
      throw new Error("提交字段与注册信息不一致");
    if (typeof ctx.saveMetadata !== "function") throw new Error("宿主不支持 saveMetadata");
    // 一次同步交接，不在两个 Memory 字段之间让出控制权。调用方移交独立且不再修改的值。
    const fields = select(data, client.keys);
    Object.assign(ctx.chatMetadata, fields);
    session.revision++;
    session.state = "待保存";
    const record = this.record(session, client, fields, "pending");
    const previous = session.writes.get(client.id);
    const done = this.backup(session, record, previous?.done);
    session.writes.set(client.id, { record, done });
    if (!options?.immediate) this.queue.dirty();
    this.services.changed();
    if (options?.immediate) {
      // 关键操作进入同一队列。Memory 自己执行固定目标核验及清理。
      try {
        await this.flush(session, options.verify === false ? [] : [client]);
      } finally {
        await done;
      }
    } else await done;
  }

  private async backup(session: Session, record: Backup, previous?: Promise<void>) {
    await previous;
    try {
      await (await this.services.backups()).put(record);
      session.unprotected.delete(record.client);
    } catch (error) {
      session.unprotected.add(record.client);
      if (this.active === session)
        this.services.warn("本机备份失败，修改仍在页面中，请尽快强制同步。" + message(error));
    }
    if (this.active === session) this.services.changed();
  }

  private async save() {
    const session = this.active!;
    const ctx = this.context(session);
    const revision = session.revision;
    // 不把旧内容重新写到被其他来源改过的聊天头中。
    for (const { record } of session.writes.values()) {
      for (const [key, value] of Object.entries(record.data)) {
        if (!same(ctx.chatMetadata[key], value))
          throw new Error(record.client + " 页面内容已被替换，请先检查本机备份");
      }
    }
    session.state = "正在保存";
    this.services.changed();
    await ctx.saveMetadata();
    if (this.active === session && session.revision === revision) {
      session.state = "宿主已返回，尚未核验";
      session.error = "";
      this.services.changed();
    }
  }

  async forceSync() {
    this.context();
    if (!this.clients.size) throw new Error("没有已接入的插件");
    return this.flush(this.active!, [...this.clients.values()]);
  }

  private async flush(session: Session, clients: Client[]) {
    const metadata = this.context(session).chatMetadata;
    const expected = clients.map((client) => ({
      client,
      data: snapshot(select(metadata, client.keys)),
      write: session.writes.get(client.id),
    }));
    try {
      const verify = expected.length ? () => this.verify(session, expected) : undefined;
      await this.queue.flush(verify);
    } catch (error) {
      if (this.active === session) this.fail(error);
      throw error;
    }
  }

  private async verify(session: Session, expected: Check[]) {
    const file = await this.services.read(session.target);
    for (const { client, data } of expected) {
      if (!same(data, select(file, client.keys)))
        throw new Error(client.id + " 文件回读与提交不一致，原备份已保留");
    }
    await Promise.all(expected.map(({ write }) => write?.done));
    const live = this.context(session).chatMetadata;
    for (const { client, data, write } of expected) {
      if (
        write !== session.writes.get(client.id) ||
        !same(data, snapshot(select(live, client.keys)))
      )
        throw new Error("核验期间内容发生变化，请重新同步");
    }
    // 先检查所有受核验字段，再逐一清理。清理期间的新提交拥有不同的版本号。
    for (const { client, write } of expected) {
      if (!write || session.writes.get(client.id) !== write) continue;
      session.writes.delete(client.id);
      session.unprotected.delete(client.id);
      try {
        const db = await this.services.backups();
        await db.remove(write.record.id, write.record.revision);
      } catch (error) {
        if (this.active === session)
          this.services.warn("文件已核验，本机备份未清理：" + message(error));
      }
    }
    this.context(session);
    if (expected.some(({ client }) => session.writes.has(client.id)))
      throw new Error("核验后已有新修改，请重新同步");
    if (!session.writes.size) {
      session.state = expected.map(({ client }) => client.id).join("、") + " 已核验";
      session.error = "";
      this.services.changed();
    }
  }
}
