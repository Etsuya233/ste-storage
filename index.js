"use strict";
(() => {
  // src/backups.ts
  var retention = 7 * 24 * 60 * 60 * 1e3;
  function summary({ dismissedAt: _, ...info }) {
    return info;
  }
  function openDatabase(name) {
    return new Promise((resolve, reject) => {
      if (!globalThis.indexedDB) throw new Error("IndexedDB unavailable");
      const request = indexedDB.open(name, 1);
      let blocked = false;
      request.onblocked = () => {
        blocked = true;
        reject(new Error("Backup database upgrade blocked"));
      };
      request.onupgradeneeded = () => {
        const db = request.result;
        db.createObjectStore("entries", { keyPath: "id" });
        db.createObjectStore("payloads");
      };
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        if (blocked) request.result.close();
        else resolve(request.result);
      };
    });
  }
  function deleteBackup(tx, id) {
    tx.objectStore("entries").delete(id);
    tx.objectStore("payloads").delete(id);
  }
  var BackupStore = class {
    name;
    constructor(name = "ste-storage-backups") {
      this.name = name;
    }
    // Keep large payloads out of list/prune reads. Both stores commit atomically.
    async run(mode, read, apply) {
      const db = await openDatabase(this.name);
      try {
        return await new Promise((resolve, reject) => {
          const tx = db.transaction(["entries", "payloads"], mode);
          let result;
          let failure;
          tx.oncomplete = () => resolve(result);
          tx.onabort = () => reject(failure ?? tx.error ?? new Error("Backup transaction aborted"));
          const request = read(tx.objectStore("entries"));
          request.onsuccess = () => {
            try {
              result = apply(request.result, tx);
            } catch (error) {
              failure = error;
              tx.abort();
            }
          };
        });
      } finally {
        db.close();
      }
    }
    put(record) {
      const { data, ...info } = record;
      return this.run(
        "readwrite",
        (entries) => entries.get(info.id),
        (old, tx) => {
          if (old && !(old.kind === "pending" && info.kind === "pending" && old.session === info.session && old.target === info.target && old.integrity === info.integrity && old.client === info.client && old.revision < info.revision)) {
            throw new Error("Backup revision or identity conflict");
          }
          const entry = info;
          if (entry.kind === "dismissed") entry.dismissedAt = Date.now();
          tx.objectStore("entries").put(entry);
          tx.objectStore("payloads").put(data, entry.id);
        }
      );
    }
    list() {
      return this.run(
        "readonly",
        (entries) => entries.getAll(),
        (entries) => entries.map(summary)
      );
    }
    async get(id) {
      const result = await this.run(
        "readonly",
        (entries) => entries.get(id),
        (entry, tx) => {
          if (entry) return { info: summary(entry), payload: tx.objectStore("payloads").get(id) };
        }
      );
      if (!result) return void 0;
      if (!result.payload.result) throw new Error("Backup payload missing");
      return { ...result.info, data: result.payload.result };
    }
    remove(id, revision) {
      return this.run(
        "readwrite",
        (entries) => entries.get(id),
        (entry, tx) => {
          if (!entry) return;
          if (entry.revision !== revision) throw new Error("Backup revision conflict");
          deleteBackup(tx, id);
        }
      );
    }
    dismiss(id, revision) {
      return this.run(
        "readwrite",
        (entries) => entries.get(id),
        (entry, tx) => {
          if (entry?.revision !== revision) throw new Error("Backup missing or revision conflict");
          if (entry.kind === "dismissed") return;
          entry.kind = "dismissed";
          entry.dismissedAt = Date.now();
          tx.objectStore("entries").put(entry);
        }
      );
    }
    prune(now) {
      return this.run(
        "readwrite",
        (entries) => entries.getAll(),
        (entries, tx) => {
          for (const entry of entries) {
            if (entry.kind === "dismissed" && entry.dismissedAt !== void 0 && now - entry.dismissedAt >= retention) {
              deleteBackup(tx, entry.id);
            }
          }
        }
      );
    }
  };

  // src/model.ts
  function locate(ctx) {
    const group = ctx.groupId != null && ctx.groupId !== "";
    const owner = group ? String(ctx.groupId) : ctx.characters[Number(ctx.characterId)]?.avatar;
    const file = ctx.chatId;
    if (!owner || !file || !ctx.chatMetadata) return;
    const slug = ctx.chatMetadata.integrity;
    return {
      key: JSON.stringify([group ? "group" : "character", owner, file]),
      group,
      owner,
      file,
      integrity: typeof slug === "string" ? slug : ""
    };
  }
  function uniqueId() {
    return Array.from(
      crypto.getRandomValues(new Uint32Array(4)),
      (n) => n.toString(16).padStart(8, "0")
    ).join("");
  }
  function select(data, keys) {
    const fields = {};
    for (const key2 of keys)
      if (Object.hasOwn(data, key2) && data[key2] !== void 0) fields[key2] = data[key2];
    return fields;
  }
  function same(a, b) {
    if (a === b) return true;
    if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((key2) => Object.hasOwn(b, key2) && same(a[key2], b[key2]));
  }
  async function readFile(target, headers, request = fetch) {
    const response = await request(target.group ? "/api/chats/group/get" : "/api/chats/get", {
      method: "POST",
      headers,
      body: JSON.stringify(
        target.group ? { id: target.file } : { avatar_url: target.owner, file_name: target.file }
      ),
      signal: AbortSignal.timeout(3e4)
    });
    if (!response.ok) throw new Error("\u804A\u5929\u6587\u4EF6\u6838\u9A8C\u5931\u8D25\uFF0CHTTP " + response.status);
    const rows = await response.json();
    const metadata = Array.isArray(rows) && rows[0]?.chat_metadata;
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata))
      throw new Error("\u65E0\u6CD5\u8BFB\u53D6\u76EE\u6807\u804A\u5929\u5934");
    if (target.integrity && metadata.integrity !== target.integrity)
      throw new Error("\u804A\u5929\u6587\u4EF6\u8EAB\u4EFD\u5DF2\u53D8\u5316");
    return metadata;
  }

  // src/account.ts
  var key = "ste-storage.profile.v1";
  function tauriProfile(store, created) {
    if (!store) throw new Error("TauriTavern \u672A\u63D0\u4F9B\u8D26\u53F7\u8BBE\u7F6E");
    let id = store.getItem(key);
    if (id === null) {
      id = uniqueId();
      store.setItem(key, id);
      if (store.getItem(key) !== id) throw new Error("\u65E0\u6CD5\u5199\u5165\u672C\u673A\u5907\u4EFD\u6807\u8BC6");
      created();
    }
    if (!/^[a-f0-9]{32}$/.test(id)) throw new Error("\u672C\u673A\u5907\u4EFD\u6807\u8BC6\u65E0\u6548\uFF0C\u8BF7\u68C0\u67E5\u8D26\u53F7\u8BBE\u7F6E");
    return {
      name: "ste-storage-tauri-v1:" + id,
      check(current) {
        if (current?.getItem(key) !== id) throw new Error("\u8D26\u53F7\u8BBE\u7F6E\u5DF2\u53D8\u5316\uFF0C\u8BF7\u91CD\u65B0\u52A0\u8F7D\u9875\u9762");
      }
    };
  }
  async function webAccount(headers, request = fetch) {
    const response = await request("/api/users/me", {
      headers,
      cache: "no-store",
      signal: AbortSignal.timeout(1e4)
    });
    if (!response.ok) throw new Error("\u65E0\u6CD5\u786E\u8BA4\u5F53\u524D\u8D26\u53F7\uFF0CHTTP " + response.status);
    const { handle } = await response.json();
    if (typeof handle !== "string" || !handle.trim()) throw new Error("\u5BBF\u4E3B\u672A\u8FD4\u56DE\u8D26\u53F7\u6807\u8BC6");
    return "ste-storage-v1:" + handle;
  }

  // src/queue.ts
  var IDLE = 5e3;
  var INTERVAL = 3e4;
  var realClock = {
    now: Date.now,
    later: (callback, delay) => setTimeout(callback, delay),
    cancel: (timer) => clearTimeout(timer)
  };
  function switched() {
    return new Error("\u804A\u5929\u5DF2\u5207\u6362\uFF0C\u5DF2\u53D6\u6D88\u65E7\u4FDD\u5B58");
  }
  var SaveQueue = class {
    clock;
    save;
    failed;
    forced = [];
    running = false;
    timer;
    epoch = 0;
    generation = false;
    first;
    last = 0;
    constructor(save, failed, clock = realClock) {
      this.save = save;
      this.failed = failed;
      this.clock = clock;
    }
    reset() {
      this.epoch++;
      this.cancelTimer();
      this.first = void 0;
      this.generation = false;
      for (const task of this.forced.splice(0)) task.reject(switched());
    }
    setGenerating(value) {
      if (this.generation === value) return;
      this.generation = value;
      if (this.first !== void 0) {
        if (!value) this.last = this.clock.now();
        this.schedule();
      }
    }
    dirty() {
      this.last = this.clock.now();
      this.first ??= this.last;
      this.schedule();
    }
    flush(verify) {
      return new Promise((resolve, reject) => {
        this.forced.push({ verify, resolve, reject });
        this.schedule();
      });
    }
    cancelTimer() {
      if (this.timer !== void 0) this.clock.cancel(this.timer);
      this.timer = void 0;
    }
    // 宿主忙时只记录首末修改时间。空闲后按最新状态安排一次保存，避免积压定时任务。
    schedule() {
      this.cancelTimer();
      if (this.running) return;
      if (this.forced.length) {
        void this.run(this.forced.shift());
        return;
      }
      if (this.first === void 0) return;
      const deadline = this.first + INTERVAL;
      const due = this.generation ? deadline : Math.min(deadline, this.last + IDLE);
      this.timer = this.clock.later(
        () => {
          this.timer = void 0;
          void this.run();
        },
        Math.max(0, due - this.clock.now())
      );
    }
    async run(task) {
      this.running = true;
      const epoch = this.epoch;
      try {
        await Promise.resolve();
        if (this.epoch !== epoch) throw switched();
        this.first = void 0;
        await this.save();
        if (this.epoch !== epoch) throw switched();
        await task?.verify?.();
        task?.resolve();
      } catch (error) {
        if (task) task.reject(error);
        else if (this.epoch === epoch) this.failed(error);
      } finally {
        this.running = false;
        this.schedule();
      }
    }
  };

  // src/storage.ts
  function message(error) {
    return error instanceof Error ? error.message : String(error);
  }
  function snapshot(data) {
    return JSON.parse(JSON.stringify(data));
  }
  var StorageCoordinator = class {
    clients = /* @__PURE__ */ new Map();
    services;
    queue;
    active;
    constructor(services, clock) {
      this.services = services;
      this.queue = new SaveQueue(
        () => this.save(),
        (error) => this.fail(error),
        clock
      );
    }
    switchChat() {
      this.queue.reset();
      const target = locate(this.services.context());
      this.active = target ? {
        id: uniqueId(),
        target,
        revision: 0,
        writes: /* @__PURE__ */ new Map(),
        state: "\u6682\u65E0\u5F85\u4FDD\u5B58\u4FEE\u6539",
        error: "",
        unprotected: /* @__PURE__ */ new Set()
      } : void 0;
      this.services.changed();
      return this.active;
    }
    // ST 可在同一聊天内替换 metadata 对象。每次发布从最新宿主上下文取值。
    context(session = this.active) {
      const ctx = this.services.context();
      const target = locate(ctx);
      if (!session || session !== this.active || target?.key !== session.target.key || target.integrity !== session.target.integrity)
        throw new Error("\u5F53\u524D\u804A\u5929\u5DF2\u53D8\u5316\uFF0C\u8BF7\u56DE\u5230\u539F\u804A\u5929\u540E\u518D\u8BD5");
      return ctx;
    }
    register(client) {
      const { id, keys } = client;
      const owners = new Set([...this.clients.values()].flatMap((c) => c.keys));
      if (!id || this.clients.has(id) || !keys.length || keys.some((key2) => !key2 || owners.has(key2) || key2 === "integrity" || key2 === "__proto__"))
        throw new Error("\u91CD\u590D\u6216\u65E0\u6548\u7684 STE Storage \u6CE8\u518C\uFF1A" + id);
      this.clients.set(id, client);
      this.services.changed();
      return {
        publish: (data, options) => this.publish(client, data, options),
        protect: () => this.protect(client),
        dispose: () => {
          if (this.clients.get(id) === client) this.clients.delete(id);
        }
      };
    }
    fail(error) {
      if (!this.active) return;
      this.active.error = message(error);
      this.active.state = "\u4FDD\u5B58\u5F02\u5E38";
      this.services.changed();
      this.services.warn("\u804A\u5929\u4FDD\u5B58\u5F02\u5E38\uFF1A" + message(error));
    }
    record(session, client, data, kind) {
      return {
        id: kind === "pending" ? session.id + ":" + client.id : uniqueId(),
        client: client.id,
        session: session.id,
        revision: session.revision,
        kind,
        createdAt: Date.now(),
        target: session.target.key,
        integrity: session.target.integrity,
        data
      };
    }
    async protect(client) {
      const session = this.active;
      const data = snapshot(select(this.context(session).chatMetadata, client.keys));
      const record = this.record(session, client, data, "before");
      await (await this.services.backups()).put(record);
      if (!same(data, snapshot(select(this.context(session).chatMetadata, client.keys))))
        throw new Error("\u4FDD\u5168\u671F\u95F4\u5185\u5BB9\u5DF2\u53D8\u5316\uFF0C\u8BF7\u91CD\u65B0\u786E\u8BA4");
    }
    async publish(client, data, options) {
      const session = this.active;
      const ctx = this.context(session);
      if (this.clients.get(client.id) !== client || client.keys.some((k) => !Object.hasOwn(data, k) || data[k] === void 0) || Object.keys(data).some((key2) => !client.keys.includes(key2)))
        throw new Error("\u63D0\u4EA4\u5B57\u6BB5\u4E0E\u6CE8\u518C\u4FE1\u606F\u4E0D\u4E00\u81F4");
      if (typeof ctx.saveMetadata !== "function") throw new Error("\u5BBF\u4E3B\u4E0D\u652F\u6301 saveMetadata");
      const fields = select(data, client.keys);
      Object.assign(ctx.chatMetadata, fields);
      session.revision++;
      session.state = "\u5F85\u4FDD\u5B58";
      const record = this.record(session, client, fields, "pending");
      const previous = session.writes.get(client.id);
      const done = this.backup(session, record, previous?.done);
      session.writes.set(client.id, { record, done });
      if (!options?.immediate) this.queue.dirty();
      this.services.changed();
      if (options?.immediate) {
        try {
          await this.flush(session, options.verify === false ? [] : [client]);
        } finally {
          await done;
        }
      } else await done;
    }
    async backup(session, record, previous) {
      await previous;
      try {
        await (await this.services.backups()).put(record);
        session.unprotected.delete(record.client);
      } catch (error) {
        session.unprotected.add(record.client);
        if (this.active === session)
          this.services.warn("\u672C\u673A\u5907\u4EFD\u5931\u8D25\uFF0C\u4FEE\u6539\u4ECD\u5728\u9875\u9762\u4E2D\uFF0C\u8BF7\u5C3D\u5FEB\u5F3A\u5236\u540C\u6B65\u3002" + message(error));
      }
      if (this.active === session) this.services.changed();
    }
    async save() {
      const session = this.active;
      const ctx = this.context(session);
      const revision = session.revision;
      for (const { record } of session.writes.values()) {
        for (const [key2, value] of Object.entries(record.data)) {
          if (!same(ctx.chatMetadata[key2], value))
            throw new Error(record.client + " \u9875\u9762\u5185\u5BB9\u5DF2\u88AB\u66FF\u6362\uFF0C\u8BF7\u5148\u68C0\u67E5\u672C\u673A\u5907\u4EFD");
        }
      }
      session.state = "\u6B63\u5728\u4FDD\u5B58";
      this.services.changed();
      await ctx.saveMetadata();
      if (this.active === session && session.revision === revision) {
        session.state = "\u5BBF\u4E3B\u5DF2\u8FD4\u56DE\uFF0C\u5C1A\u672A\u6838\u9A8C";
        session.error = "";
        this.services.changed();
      }
    }
    async forceSync() {
      this.context();
      if (!this.clients.size) throw new Error("\u6CA1\u6709\u5DF2\u63A5\u5165\u7684\u63D2\u4EF6");
      return this.flush(this.active, [...this.clients.values()]);
    }
    async flush(session, clients) {
      const metadata = this.context(session).chatMetadata;
      const expected = clients.map((client) => ({
        client,
        data: snapshot(select(metadata, client.keys)),
        write: session.writes.get(client.id)
      }));
      try {
        const verify = expected.length ? () => this.verify(session, expected) : void 0;
        await this.queue.flush(verify);
      } catch (error) {
        if (this.active === session) this.fail(error);
        throw error;
      }
    }
    async verify(session, expected) {
      const file = await this.services.read(session.target);
      for (const { client, data } of expected) {
        if (!same(data, select(file, client.keys)))
          throw new Error(client.id + " \u6587\u4EF6\u56DE\u8BFB\u4E0E\u63D0\u4EA4\u4E0D\u4E00\u81F4\uFF0C\u539F\u5907\u4EFD\u5DF2\u4FDD\u7559");
      }
      await Promise.all(expected.map(({ write }) => write?.done));
      const live = this.context(session).chatMetadata;
      for (const { client, data, write } of expected) {
        if (write !== session.writes.get(client.id) || !same(data, snapshot(select(live, client.keys))))
          throw new Error("\u6838\u9A8C\u671F\u95F4\u5185\u5BB9\u53D1\u751F\u53D8\u5316\uFF0C\u8BF7\u91CD\u65B0\u540C\u6B65");
      }
      for (const { client, write } of expected) {
        if (!write || session.writes.get(client.id) !== write) continue;
        session.writes.delete(client.id);
        session.unprotected.delete(client.id);
        try {
          const db = await this.services.backups();
          await db.remove(write.record.id, write.record.revision);
        } catch (error) {
          if (this.active === session)
            this.services.warn("\u6587\u4EF6\u5DF2\u6838\u9A8C\uFF0C\u672C\u673A\u5907\u4EFD\u672A\u6E05\u7406\uFF1A" + message(error));
        }
      }
      this.context(session);
      if (expected.some(({ client }) => session.writes.has(client.id)))
        throw new Error("\u6838\u9A8C\u540E\u5DF2\u6709\u65B0\u4FEE\u6539\uFF0C\u8BF7\u91CD\u65B0\u540C\u6B65");
      if (!session.writes.size) {
        session.state = expected.map(({ client }) => client.id).join("\u3001") + " \u5DF2\u6838\u9A8C";
        session.error = "";
        this.services.changed();
      }
    }
  };

  // src/recovery.ts
  function belongs(info, session) {
    return info.target === session.target.key && info.integrity === session.target.integrity;
  }
  var Recovery = class {
    storage;
    busy = false;
    constructor(storage2) {
      this.storage = storage2;
    }
    // 只使用加载事件中捕获的字段。切换后晚到的检查不清理其他聊天的备份。
    async inspect(session, loaded, clients = new Map(this.storage.clients)) {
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
        if (client.keys.every((key2) => Object.hasOwn(fields, key2)) && same(snapshot(backup.data), fields)) {
          await db.remove(info.id, info.revision);
        } else differences++;
      }
      return differences;
    }
    async preview(info) {
      const session = this.storage.active;
      const client = this.storage.clients.get(info.client);
      if (!session || !belongs(info, session) || session.id === info.session && info.kind === "pending")
        throw new Error("\u5907\u4EFD\u4E0E\u5F53\u524D\u6253\u5F00\u7684\u804A\u5929\u4E0D\u5339\u914D");
      if (!client) throw new Error("\u8BF7\u5148\u542F\u7528\u5BF9\u5E94\u63D2\u4EF6");
      const backup = await (await this.storage.services.backups()).get(info.id);
      if (!backup || backup.revision !== info.revision || backup.kind !== info.kind || !belongs(backup, session))
        throw new Error("\u5907\u4EFD\u5DF2\u53D8\u5316\uFF0C\u8BF7\u91CD\u65B0\u9009\u62E9");
      const current = snapshot(select(this.storage.context(session).chatMetadata, client.keys));
      return { session, client, current, backup };
    }
    async restore(preview) {
      if (this.busy) throw new Error("\u6B63\u5728\u6062\u590D\uFF0C\u8BF7\u7A0D\u5019");
      const { session, client, current, backup } = preview;
      const assertCurrent = () => {
        const values = select(this.storage.context(session).chatMetadata, client.keys);
        if (this.storage.clients.get(client.id) !== client || !same(current, snapshot(values)))
          throw new Error("\u5F53\u524D\u5185\u5BB9\u5DF2\u53D8\u5316\uFF0C\u8BF7\u91CD\u65B0\u9884\u89C8");
      };
      this.busy = true;
      try {
        await this.preview(backup);
        assertCurrent();
        await this.storage.protect(client);
        assertCurrent();
        const result = await client.restore(backup.data, assertCurrent);
        if (backup.kind === "pending") {
          try {
            await (await this.storage.services.backups()).dismiss(backup.id, backup.revision);
          } catch {
            this.storage.services.warn("\u6062\u590D\u5DF2\u5B8C\u6210\uFF0C\u539F\u5907\u4EFD\u4ECD\u4FDD\u7559\u5728\u672C\u673A");
          }
        }
        if (this.storage.active === session) return result;
      } finally {
        this.busy = false;
      }
    }
  };

  // src/panel.ts
  function element(name, text = "", className = "") {
    const node = document.createElement(name);
    node.textContent = text;
    node.className = className;
    return node;
  }
  var labels = { pending: "\u672A\u786E\u8BA4\u5907\u4EFD", before: "\u6062\u590D\u524D\u7248\u672C", dismissed: "\u5DF2\u4FDD\u7559\u5F53\u524D\u6570\u636E" };
  function createPanel(storage2, recovery2) {
    const dialog = element("dialog");
    dialog.id = "ste-storage";
    dialog.setAttribute("aria-label", "\u804A\u5929\u4FDD\u5B58\u4E0E\u6062\u590D");
    const entry = element("div", "", "list-group-item flex-container flexGap5 interactable");
    entry.id = "ste-storage-entry";
    entry.setAttribute("role", "button");
    entry.tabIndex = 0;
    const caption = element("span", "\u804A\u5929\u4FDD\u5B58\u4E0E\u6062\u590D");
    entry.append(
      element("i", "", "fa-solid fa-clock-rotate-left fa-fw extensionsMenuExtensionButton"),
      caption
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
    const reload = element("button", "\u73B0\u5728\u5237\u65B0", "primary");
    reload.onclick = () => {
      if (!working) location.reload();
    };
    const later = element("button", "\u7A0D\u540E\u5237\u65B0");
    later.onclick = () => dialog.close();
    reloadNotice.append(
      element(
        "p",
        "\u5DF2\u6062\u590D\u5E76\u6838\u9A8C\u3002\u5237\u65B0\u540E\u624D\u80FD\u7EE7\u7EED\u7F16\u8F91\u8BE5\u63D2\u4EF6\u7684\u6570\u636E\u3002\u8BF7\u5148\u7B49\u4E3B\u804A\u5929\u56DE\u590D\u5B8C\u6210\uFF0C\u5E76\u4FDD\u5B58\u5176\u4ED6\u8349\u7A3F\u3002"
      ),
      reload,
      later
    );
    const close = element("button", "\u5173\u95ED");
    close.onclick = () => dialog.close();
    heading.append(element("strong", "\u804A\u5929\u4FDD\u5B58\u4E0E\u6062\u590D"), close);
    let generation = 0;
    let working = false;
    let backupError = "";
    function setProfilePending(pending) {
      profileNotice.textContent = pending ? "\u9996\u6B21\u542F\u7528\u672C\u673A\u5907\u4EFD\uFF0C\u6B63\u5728\u7B49\u5F85\u9152\u9986\u4FDD\u5B58\u6807\u8BC6\u3002\u8BF7\u6682\u65F6\u4E0D\u8981\u5173\u95ED\u9875\u9762\u3002" : "";
    }
    function action(label, run, primary = false) {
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
      const active = storage2.active;
      caption.textContent = active?.error ? "\u804A\u5929\u4FDD\u5B58\u5F02\u5E38 \xB7 \u67E5\u770B" : active?.unprotected.size || backupError ? "\u672C\u673A\u5907\u4EFD\u5F02\u5E38 \xB7 \u67E5\u770B" : "\u804A\u5929\u4FDD\u5B58\u4E0E\u6062\u590D";
      status.textContent = active ? ["\u804A\u5929\u6587\u4EF6", active.target.file, active.state, active.error].filter(Boolean).join(" \xB7 ") : "\u8BF7\u5148\u6253\u5F00\u4E00\u4E2A\u804A\u5929";
      backupNotice.textContent = active?.unprotected.size ? "\u672C\u673A\u5907\u4EFD\u5931\u8D25\u3002\u5173\u95ED\u9875\u9762\u53EF\u80FD\u4E22\u5931\u672A\u540C\u6B65\u7684\u4FEE\u6539\uFF0C\u8BF7\u5148\u5F3A\u5236\u540C\u6B65\u3002" : backupError;
    }
    async function review(info) {
      const preview = await recovery2.preview(info);
      const { client, current, backup } = preview;
      const box = element("article");
      const cancel = action("\u8FD4\u56DE", refresh);
      const restore = action(
        "\u6062\u590D\u5907\u4EFD",
        async () => {
          const confirm = action(
            "\u786E\u8BA4\u6062\u590D",
            async () => {
              const result = await recovery2.restore(preview);
              if (preview.session !== storage2.active) return;
              if (result === "reload") reloadNotice.hidden = false;
              else feedback.textContent = "\u6062\u590D\u5B8C\u6210\u3002\u53EF\u901A\u8FC7\u6062\u590D\u524D\u7248\u672C\u53CD\u6094\u3002";
              await refresh();
            },
            true
          );
          box.append(element("p", "\u5C06\u66FF\u6362\u8BE5\u63D2\u4EF6\u7684\u5F53\u524D\u5185\u5BB9\u3002\u6062\u590D\u524D\u4F1A\u4FDD\u7559\u4E00\u4EFD\u672C\u673A\u526F\u672C\u3002"));
          if (client.reloadAfterRestore) {
            box.append(
              element(
                "p",
                "\u6062\u590D\u540E\u9700\u624B\u52A8\u5237\u65B0\u6574\u4E2A\u9875\u9762\u3002\u5237\u65B0\u4F1A\u4E2D\u65AD\u4E3B\u804A\u5929\u56DE\u590D\uFF0C\u672A\u4FDD\u5B58\u7684\u8349\u7A3F\u53EF\u80FD\u4E22\u5931\u3002\u53EF\u4EE5\u7A0D\u540E\u5237\u65B0\u3002",
                "notice"
              )
            );
          }
          restore.replaceWith(confirm);
          box.append(cancel);
        },
        true
      );
      box.append(
        element("strong", info.client + " \xB7 " + new Date(info.createdAt).toLocaleString()),
        element("p", "\u5F53\u524D \xB7 " + client.summarize(current)),
        element("p", "\u5907\u4EFD \xB7 " + client.summarize(backup.data)),
        element("small", "\u6761\u6570\u76F8\u540C\u4E5F\u53EF\u80FD\u6709\u5185\u5BB9\u5DEE\u5F02\u3002\u8BF7\u6838\u5BF9\u804A\u5929\u548C\u65F6\u95F4\u3002"),
        restore,
        cancel
      );
      list.replaceChildren(box);
    }
    function row(info, matching) {
      const card = element("article");
      card.append(
        element("strong", info.client + " \xB7 " + labels[info.kind]),
        element("small", new Date(info.createdAt).toLocaleString())
      );
      if (!matching) card.append(element("p", "\u8BF7\u6253\u5F00\u539F\u804A\u5929\u540E\u6062\u590D \xB7 " + info.target));
      else if (!storage2.clients.has(info.client))
        card.append(element("p", "\u542F\u7528\u5BF9\u5E94\u63D2\u4EF6\u540E\u624D\u80FD\u67E5\u770B\u548C\u6062\u590D\u3002"));
      else card.append(action("\u67E5\u770B\u5DEE\u5F02", () => review(info), true));
      if (info.kind === "pending" && matching) {
        card.append(
          action("\u4FDD\u7559\u5F53\u524D\u6570\u636E", async () => {
            await (await storage2.services.backups()).dismiss(info.id, info.revision);
            feedback.textContent = "\u4E0D\u518D\u63D0\u9192\u8FD9\u4EFD\u5907\u4EFD\uFF0C\u4E03\u5929\u5185\u4ECD\u53EF\u6062\u590D\u3002";
            await refresh();
          })
        );
      }
      card.append(
        action("\u5BFC\u51FA", async () => {
          const backup = await (await storage2.services.backups()).get(info.id);
          if (!backup || backup.revision !== info.revision) throw new Error("\u5907\u4EFD\u5DF2\u53D8\u5316\uFF0C\u8BF7\u91CD\u65B0\u9009\u62E9");
          const link = element("a");
          link.download = info.client + "-" + info.createdAt + ".json";
          link.href = URL.createObjectURL(
            new Blob([JSON.stringify(backup)], { type: "application/json" })
          );
          link.click();
          setTimeout(() => URL.revokeObjectURL(link.href), 1e4);
        })
      );
      if (info.kind !== "pending" || !matching)
        card.append(
          action("\u5220\u9664", async () => {
            if (!window.confirm("\u6C38\u4E45\u5220\u9664\u8FD9\u4EFD\u672C\u673A\u526F\u672C\uFF1F")) return;
            await (await storage2.services.backups()).remove(info.id, info.revision);
            await refresh();
          })
        );
      return card;
    }
    async function refresh() {
      const session = storage2.active;
      const sequence = generation;
      const contents = element("div");
      const others = element("details");
      others.append(element("summary", "\u5176\u4ED6\u804A\u5929\u7684\u526F\u672C"));
      let records;
      try {
        records = await (await storage2.services.backups()).list();
      } catch (error) {
        if (sequence !== generation || session !== storage2.active) return;
        list.replaceChildren();
        backupError = "\u65E0\u6CD5\u8BFB\u53D6\u672C\u673A\u5907\u4EFD\u3002" + message(error);
        update();
        return;
      }
      if (sequence !== generation || session !== storage2.active) return;
      backupError = "";
      update();
      for (const info of records.sort((a, b) => b.createdAt - a.createdAt)) {
        if (session && belongs(info, session)) {
          if (info.session === session.id && info.kind === "pending") continue;
          contents.append(row(info, true));
        } else others.append(row(info, false));
      }
      if (!contents.childElementCount) contents.append(element("p", "\u5F53\u524D\u804A\u5929\u6CA1\u6709\u5F85\u5904\u7406\u7684\u65E7\u5907\u4EFD\u3002"));
      if (others.childElementCount > 1) contents.append(others);
      list.replaceChildren(contents);
    }
    const sync = action(
      "\u5F3A\u5236\u540C\u6B65",
      async () => {
        await storage2.forceSync();
        await refresh();
      },
      true
    );
    dialog.append(
      heading,
      status,
      reloadNotice,
      sync,
      feedback,
      element("h3", "\u672C\u673A\u6062\u590D\u526F\u672C"),
      profileNotice,
      backupNotice,
      list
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

  // src/index.ts
  var page = window;
  var context = () => page.SillyTavern.getContext();
  var database;
  var profile;
  async function openAccount() {
    if (!tauriReady) return new BackupStore(await webAccount(context().getRequestHeaders()));
    let timer;
    try {
      await Promise.race([
        tauriReady,
        new Promise((_, reject) => {
          timer = window.setTimeout(() => reject(new Error("TauriTavern \u8D26\u53F7\u8BBE\u7F6E\u5C1A\u672A\u5C31\u7EEA")), 1e4);
        })
      ]);
    } finally {
      window.clearTimeout(timer);
    }
    profile = tauriProfile(context().accountStorage, () => panel.setProfilePending(true));
    return new BackupStore(profile.name);
  }
  async function backups() {
    database ??= openAccount().catch((error) => {
      database = void 0;
      throw error;
    });
    const db = await database;
    profile?.check(context().accountStorage);
    return db;
  }
  function warn(text) {
    if (page.toastr)
      page.toastr.warning(text, "\u804A\u5929\u4FDD\u5B58\u4E0E\u6062\u590D", {
        escapeHtml: true,
        preventDuplicates: true,
        timeOut: 1e4,
        onclick: () => panel.open()
      });
    else console.warn("[STE Storage]", text);
  }
  var storage = new StorageCoordinator({
    context,
    backups,
    warn,
    changed: () => panel.update(),
    read: (target) => readFile(target, context().getRequestHeaders())
  });
  var recovery = new Recovery(storage);
  var panel = createPanel(storage, recovery);
  page.STE_STORAGE_API = {
    version: 1,
    register: (client) => {
      const connection = storage.register(client);
      inspect(/* @__PURE__ */ new Map([[client.id, client]]));
      return connection;
    },
    forceSync: () => storage.forceSync(),
    openRecovery: () => panel.open()
  };
  var preparingReply = false;
  function loadChat() {
    preparingReply = false;
    storage.switchChat();
    panel.reset();
    inspect();
  }
  function inspect(clients) {
    const session = storage.active;
    if (!session) return;
    const loaded = { ...context().chatMetadata };
    void recovery.inspect(session, loaded, clients).then((count) => {
      if (session === storage.active && count > 0)
        warn("\u53D1\u73B0\u4E0E\u804A\u5929\u6587\u4EF6\u4E0D\u540C\u7684\u672C\u673A\u5907\u4EFD\uFF0C\u70B9\u51FB\u67E5\u770B\u3002\u5F53\u524D\u5185\u5BB9\u672A\u88AB\u66FF\u6362\u3002");
    }).catch((error) => {
      if (session === storage.active) warn("\u672C\u673A\u5907\u4EFD\u68C0\u67E5\u5931\u8D25\uFF1A" + message(error));
    });
  }
  var { eventTypes: types, eventSource: events } = context();
  function on(name, callback) {
    if (types[name]) events.on(types[name], callback);
  }
  var tauriReady = page.__TAURITAVERN__ || page.__TAURITAVERN_MAIN_READY__ ? Promise.all([
    page.__TAURITAVERN__?.ready ?? page.__TAURITAVERN_MAIN_READY__,
    new Promise((resolve) => {
      on("SETTINGS_LOADED", () => resolve());
      on("APP_READY", () => resolve());
    })
  ]) : void 0;
  if (tauriReady) on("SETTINGS_UPDATED", () => panel.setProfilePending(false));
  on("CHAT_CHANGED", loadChat);
  function refreshIdentity() {
    const next = locate(context());
    if (next?.key !== storage.active?.target.key || next?.integrity !== storage.active?.target.integrity)
      loadChat();
  }
  on("CHAT_RENAMED", refreshIdentity);
  on("CHARACTER_RENAMED", refreshIdentity);
  on("GROUP_UPDATED", refreshIdentity);
  on("GENERATION_STARTED", (type, options, dryRun) => {
    if (dryRun === true) return;
    preparingReply = type !== "quiet" && type !== "impersonate";
    if (preparingReply && options?.agentResume) {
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
  void backups().then((db) => db.prune(Date.now())).catch((error) => console.warn("[STE Storage]", error));
})();
