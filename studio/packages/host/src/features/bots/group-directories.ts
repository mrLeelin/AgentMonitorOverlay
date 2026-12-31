import { lstat, opendir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";

const skip = new Set(["node_modules", "library", "temp", "tmp", "logs", "obj", "cache", "__pycache__", "usersettings",
  "secrets", "credentials", "keys", "certs", "private", "keystore", "keychains", "passwords", "tokens"]);
const priority = ["assets", "src", "packages", "projectsettings", "scripts", "scenes", "resources", "prefabs", "app", "public", "docs", "tests"];
function rank(name: string) {
  const index = priority.indexOf(name.toLowerCase());
  return index < 0 ? priority.length : index;
}

export function projectEntry(name:string) {
  return !name.startsWith(".") && !skip.has(name.toLowerCase()) && !/[\u0000-\u001f\u007f\\/:`\u202a-\u202e\u2066-\u2069]/u.test(name);
}

/** Only enumerate names. Do not accept a model-supplied path, follow links, or inspect files. */
export async function projectDirectories(root: string, signal: AbortSignal, depth: 1 | 2 = 2): Promise<{ paths: string[]; truncated: boolean }> {
  signal.throwIfAborted();
  if (!isAbsolute(root)) throw new Error("项目路径无效。");
  const base = resolve(root);
  const paths: string[] = [];
  let truncated = false;
  let remaining = 2048;
  let characters = 3200;
  async function list(parent?: string) {
    signal.throwIfAborted();
    const dir = parent ? join(base, parent) : base;
    const before = await lstat(dir);
    if (!before.isDirectory() || before.isSymbolicLink() || relative(dir, await realpath(dir))) throw new Error("项目目录包含链接或已变化。");
    const entries = await opendir(dir);
    const names: string[] = [];
    try {
      // Recheck after opening, before consuming names from a possibly replaced directory.
      const after = await lstat(dir);
      if (after.dev !== before.dev || after.ino !== before.ino || relative(dir, await realpath(dir))) throw new Error("项目目录已变化。");
      for (let count = 0; ; count++) {
        signal.throwIfAborted();
        // Count files and filtered entries too, so a large generated tree cannot exhaust the host.
        if (count === 512 || remaining === 0) { truncated = true; break; }
        const entry = await entries.read();
        if (!entry) break;
        remaining--;
        const name = entry.name;
        if (!entry.isDirectory() || entry.isSymbolicLink() || !projectEntry(name)) continue;
        names.push(name);
      }
    } finally { await entries.close(); }
    names.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    for (const name of names) {
      const path = parent ? parent + "/" + name : name;
      if (paths.length === 64 || path.length > characters) { truncated = true; break; }
      characters -= path.length;
      paths.push(path);
    }
  }
  await list();
  if (depth === 1) return {paths,truncated};
  for (const parent of paths.slice()) {
    if (paths.length === 64 || !remaining || !characters) { truncated = true; break; }
    await list(parent);
  }
  signal.throwIfAborted();
  return { paths, truncated };
}
