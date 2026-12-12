import { uniqueId } from "./model.ts";

export interface AccountStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const key = "ste-storage.profile.v1";

// 只在 TauriTavern 已加载账号设置后调用。不要把资料标识当作网页版账号名。
export function tauriProfile(store: AccountStorage | undefined, created: () => void) {
  if (!store) throw new Error("TauriTavern 未提供账号设置");
  let id = store.getItem(key);
  if (id === null) {
    id = uniqueId();
    store.setItem(key, id);
    if (store.getItem(key) !== id) throw new Error("无法写入本机备份标识");
    created();
  }
  // 损坏的标识可能对应已有备份，不能静默覆盖。
  if (!/^[a-f0-9]{32}$/.test(id)) throw new Error("本机备份标识无效，请检查账号设置");
  return {
    name: "ste-storage-tauri-v1:" + id,
    check(current: AccountStorage | undefined) {
      if (current?.getItem(key) !== id) throw new Error("账号设置已变化，请重新加载页面");
    },
  };
}

export async function webAccount(headers: Record<string, string>, request = fetch) {
  const response = await request("/api/users/me", {
    headers,
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error("无法确认当前账号，HTTP " + response.status);
  const { handle } = await response.json();
  if (typeof handle !== "string" || !handle.trim()) throw new Error("宿主未返回账号标识");
  return "ste-storage-v1:" + handle;
}
