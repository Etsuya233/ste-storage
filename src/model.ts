export type Fields = Record<string, unknown>;

export interface Client {
  id: string;
  keys: readonly string[];
  reloadAfterRestore?: boolean;
  summarize(data: Fields): string;
  restore(data: Fields, assertCurrent: () => void): Promise<void | "reload">;
}

export interface Context {
  chatId?: string;
  characterId?: number | string;
  groupId?: number | string | null;
  characters: readonly { avatar?: string }[];
  chatMetadata: Fields;
  saveMetadata(): Promise<void>;
  getRequestHeaders(): Record<string, string>;
}

export interface Target {
  key: string;
  group: boolean;
  owner: string;
  file: string;
  integrity: string;
}

// 角色列表顺序可能变化。分支也可能沿用相同的 integrity，不能单独拿它定位文件。
export function locate(ctx: Context): Target | undefined {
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
    integrity: typeof slug === "string" ? slug : "",
  };
}

export function uniqueId() {
  return Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) =>
    n.toString(16).padStart(8, "0"),
  ).join("");
}

export function select(data: Fields, keys: readonly string[]): Fields {
  const fields: Fields = {};
  for (const key of keys)
    if (Object.hasOwn(data, key) && data[key] !== undefined) fields[key] = data[key];
  return fields;
}

// 只比较已规范化的 JSON 值，忽略对象键序，保留数组顺序与 null。
export function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && same((a as Fields)[key], (b as Fields)[key]))
  );
}

export async function readFile(
  target: Target,
  headers: Record<string, string>,
  request = fetch,
): Promise<Fields> {
  const response = await request(target.group ? "/api/chats/group/get" : "/api/chats/get", {
    method: "POST",
    headers,
    body: JSON.stringify(
      target.group ? { id: target.file } : { avatar_url: target.owner, file_name: target.file },
    ),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error("聊天文件核验失败，HTTP " + response.status);
  const rows = await response.json();
  const metadata = Array.isArray(rows) && rows[0]?.chat_metadata;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata))
    throw new Error("无法读取目标聊天头");
  if (target.integrity && metadata.integrity !== target.integrity)
    throw new Error("聊天文件身份已变化");
  return metadata;
}
