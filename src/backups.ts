export interface Backup {
  id: string;
  target: string;
  integrity: string;
  client: string;
  session: string;
  revision: number;
  createdAt: number;
  kind: "pending" | "before" | "dismissed";
  data: Record<string, unknown>;
}

export type BackupInfo = Omit<Backup, "data">;
type Entry = BackupInfo & { dismissedAt?: number };

const retention = 7 * 24 * 60 * 60 * 1000;

function summary({ dismissedAt: _, ...info }: Entry): BackupInfo {
  return info;
}

function openDatabase(name: string): Promise<IDBDatabase> {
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

function deleteBackup(tx: IDBTransaction, id: string) {
  tx.objectStore("entries").delete(id);
  tx.objectStore("payloads").delete(id);
}

export class BackupStore {
  private readonly name: string;

  constructor(name = "ste-storage-backups") {
    this.name = name;
  }

  // Keep large payloads out of list/prune reads. Both stores commit atomically.
  private async run<T, R>(
    mode: IDBTransactionMode,
    read: (entries: IDBObjectStore) => IDBRequest<T>,
    apply: (value: T, tx: IDBTransaction) => R,
  ): Promise<R> {
    const db = await openDatabase(this.name);
    try {
      return await new Promise<R>((resolve, reject) => {
        const tx = db.transaction(["entries", "payloads"], mode);
        let result: R;
        let failure: unknown;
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

  put(record: Backup): Promise<void> {
    const { data, ...info } = record;
    return this.run(
      "readwrite",
      (entries) => entries.get(info.id),
      (old: Entry | undefined, tx) => {
        if (
          old &&
          !(
            old.kind === "pending" &&
            info.kind === "pending" &&
            old.session === info.session &&
            old.target === info.target &&
            old.integrity === info.integrity &&
            old.client === info.client &&
            old.revision < info.revision
          )
        ) {
          throw new Error("Backup revision or identity conflict");
        }
        const entry: Entry = info;
        if (entry.kind === "dismissed") entry.dismissedAt = Date.now();
        tx.objectStore("entries").put(entry);
        tx.objectStore("payloads").put(data, entry.id);
      },
    );
  }

  list(): Promise<BackupInfo[]> {
    return this.run(
      "readonly",
      (entries) => entries.getAll(),
      (entries) => entries.map(summary),
    );
  }

  async get(id: string): Promise<Backup | undefined> {
    const result = await this.run(
      "readonly",
      (entries) => entries.get(id),
      (entry: Entry | undefined, tx) => {
        if (entry) return { info: summary(entry), payload: tx.objectStore("payloads").get(id) };
      },
    );
    if (!result) return undefined;
    if (!result.payload.result) throw new Error("Backup payload missing");
    return { ...result.info, data: result.payload.result };
  }

  remove(id: string, revision: number): Promise<void> {
    return this.run(
      "readwrite",
      (entries) => entries.get(id),
      (entry: Entry | undefined, tx) => {
        if (!entry) return;
        if (entry.revision !== revision) throw new Error("Backup revision conflict");
        deleteBackup(tx, id);
      },
    );
  }

  dismiss(id: string, revision: number): Promise<void> {
    return this.run(
      "readwrite",
      (entries) => entries.get(id),
      (entry: Entry | undefined, tx) => {
        if (entry?.revision !== revision) throw new Error("Backup missing or revision conflict");
        if (entry.kind === "dismissed") return;
        entry.kind = "dismissed";
        entry.dismissedAt = Date.now();
        tx.objectStore("entries").put(entry);
      },
    );
  }

  prune(now: number): Promise<void> {
    return this.run(
      "readwrite",
      (entries) => entries.getAll(),
      (entries: Entry[], tx) => {
        for (const entry of entries) {
          if (
            entry.kind === "dismissed" &&
            entry.dismissedAt !== undefined &&
            now - entry.dismissedAt >= retention
          ) {
            deleteBackup(tx, entry.id);
          }
        }
      },
    );
  }
}
