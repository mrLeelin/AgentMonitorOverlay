import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

// Only explicit delivery files. Do not walk a shared directory inside the review transaction.
export function recheckFiles(root: string, paths: readonly string[]) {
  const files: { path: string; digest: string }[] = [];
  let remaining = 8 * 1024 * 1024;
  const inside = (path: string) => path && !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep);
  for (const path of paths.slice(0, 64)) {
    if (!inside(path) || /[:*?]/.test(path)) continue;
    const file = resolve(root, path);
    if (!inside(relative(root, file))) continue;
    try {
      if (!inside(relative(realpathSync(root), realpathSync(file)))) continue;
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.size > remaining) continue;
      remaining -= stat.size;
      files.push({ path, digest: createHash("sha256").update(readFileSync(file)).digest("hex") });
    } catch { /* Missing or unreadable files cannot supply evidence. */ }
  }
  return files;
}
