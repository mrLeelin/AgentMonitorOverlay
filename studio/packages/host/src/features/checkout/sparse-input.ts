import { HostError } from "../../core/shared.js";

// Keep brackets literal (Unity folders and web routes commonly contain them). Git metacharacters
// must be escaped by the checkout writer, never interpreted as a user-supplied pattern.
const reserved = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$) *(?:\.|$)/iu;

export function normalizeSparsePaths(value: unknown, limit = 100): string[] {
  if (!Array.isArray(value) || !value.length || value.length > limit) throw new HostError("bad_request", "请填写 1 至 " + limit + " 个项目内的文件或目录。");
  return [...new Set(Array.from(value, (value) => {
    if (typeof value !== "string") throw new HostError("bad_request", "检出路径必须是项目内的文件或目录。");
    const path = value.replaceAll("\\", "/").replace(/\/$/, "");
    if (!path || path.length > 400 || /[:\u0000-\u001f*?"<>|]/.test(path) || path.split("/").some((part) =>
      !part || part.length > 255 || /^(?:\.git|git~\d+)$/i.test(part) || /[ .]$/.test(part) || reserved.test(part))) {
      throw new HostError("bad_request", "检出路径须是项目相对路径，不能包含上级目录、Git 元数据、设备名或通配符。");
    }
    return path;
  }))].sort();
}

/** Keep previously recorded paths. A request already covered by a parent costs no new entry. */
export function mergeSparsePaths(wanted: string[], added: string[], cumulativeLimit?: number): string[] {
  const entries = new Set(wanted);
  for (const path of added) {
    const parts = path.split("/");
    if (!parts.some((_, i) => entries.has(parts.slice(0, i + 1).join("/")))) entries.add(path);
  }
  if (entries.size === wanted.length) return wanted;
  return normalizeSparsePaths([...entries], cumulativeLimit ?? entries.size);
}

/** Selecting a parent also checks out all of its children. A narrower request remains valid. */
export function guardSparseDirectories(paths: Iterable<string>, protectedDirectories: string[]) {
  if (!protectedDirectories.length) return;
  const blocked = new Set<string>();
  for (const path of protectedDirectories) {
    const target = path.toLowerCase();
    blocked.add(target);
    for (let i = target.indexOf("/"); i >= 0; i = target.indexOf("/", i + 1)) blocked.add(target.slice(0, i));
  }
  for (const path of paths) {
    if (blocked.has(path.toLowerCase())) throw new HostError("bad_request", "项目限制整目录检出，请改选具体文件或子目录：" + path);
  }
}
