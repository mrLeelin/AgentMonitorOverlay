import { lstat, opendir, realpath, statfs } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { UnityStorage, UnityStorageEntry } from "@amo-studio/protocol";
import { checkoutInventory, readReviewRuns, reviewCheckoutRoot, reviewProjectDirectory } from "../../store/review-checkouts.js";
import { checkUnityVolume } from "./refs-storage.js";
import { baselineInventory } from "./auto-baseline.js";
import type { Store } from "../../store/store.js";
import type { UnityReviewRun } from "./shared-review.js";

const local = (path: string) => isAbsolute(path) && (process.platform !== "win32" || /^[a-z]:[\\/]/i.test(path));
const inside = (root: string, path: string) => {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
};

function inventory(store: Store, root: string): UnityStorageEntry[] {
  const ext = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
  const entries: UnityStorageEntry[] = [
    { kind: "plugin", path: fileURLToPath(new URL("../../plugins/packages/unity" + ext, import.meta.url)) },
    { kind: "runner", path: fileURLToPath(new URL("./shared-process" + ext, import.meta.url)) },
    { kind: "root", path: root },
    { kind: "framework", path: join(root, "test-framework") },
  ];
  const runs = readReviewRuns<UnityReviewRun>(store);
  const baseline = baselineInventory(store);
  // Build from Host registrations only. A checkout's own manifest cannot grant access to another directory.
  const inventory = checkoutInventory(store, runs, root);
  for (const [key, run] of inventory.entries) {
    if (!/^[a-f0-9]{24}$/.test(key)) continue;
    const directory = reviewProjectDirectory(root, key, run.refs);
    const checkout = join(directory, "worktree");
    const project = run.unityDirectory !== undefined ? resolve(checkout, run.unityDirectory) : run.project ?? checkout;
    if (!inside(checkout, project)) continue;
    const info = { projectKey: key, projectName: basename(relative(checkout, project) || run.path) + (run.refs ? " · " + run.refs.drive + ": ReFS" : "") + (inventory.backups.has(key) ? " · 迁移备份" : "") };
    let message: string | undefined;
    if (run.refs) {
      try { checkUnityVolume(directory, run.refs); }
      catch { message = "原 ReFS 卷不可用，已跳过"; }
      const path = baseline(directory, key, run.refs.id);
      if (path) entries.push({ ...info, message, kind: "baseline", path });
    }
    if (run.editor && local(run.editor) && basename(run.editor).toLowerCase() === "unity.exe")
      entries.push({ ...info, kind: "editor", path: run.editor });
    entries.push({ ...info, message, kind: "checkout", path: checkout }, { ...info, message, kind: "project", path: project },
      { ...info, message, kind: "library", path: join(project, "Library") }, { ...info, kind: "evidence", path: join(root, key, "runs") },
      { ...info, kind: "assemblies", path: join(root, key, "assemblies-stable") },
      { ...info, message, kind: "recovery", path: join(directory, "interrupted-library") });
  }
  return entries;
}

async function inspect(entry: UnityStorageEntry) {
  const file = entry.kind === "plugin" || entry.kind === "runner" || entry.kind === "editor";
  try {
    const stat = await lstat(entry.path);
    if (!(file ? stat.isFile() : stat.isDirectory()) || relative(entry.path, await realpath(entry.path))) {
      entry.message = "类型异常或指向其他位置，已跳过";
      return;
    }
    entry.directory = file ? dirname(entry.path) : entry.path;
    if (file) entry.bytes = stat.size;
  } catch (error) {
    entry.message = (error as NodeJS.ErrnoException).code === "ENOENT" ? (file ? "文件不存在" : "尚未创建或已移除") : "无法读取";
  }
}

type Scan = { signature: string; requestedAt: number; doneAt?: number; sizes: Map<string, { bytes: number; partial: boolean }> };
const scans = new WeakMap<Store, Scan>();

export function stopUnityStorage(store: Store) {
  scans.delete(store);
}

// Traverse only while the page is in use. Stream entries instead of materialising a large Unity Library,
// and keep one low-concurrency scan per data store even when several settings windows poll at once.
async function measure(store: Store, scan: Scan, entries: UnityStorageEntry[]) {
  const started = Date.now();
  const active = () => scans.get(store) === scan && store.db.isOpen && Date.now() - scan.requestedAt < 20_000;
  let remaining = 1_000_000;
  try {
    for (const { kind, directory } of entries) {
      if (!directory || !["project", "library", "evidence", "framework", "assemblies", "recovery", "baseline"].includes(kind)) continue;
      const size = { bytes: 0, partial: true };
      scan.sizes.set(directory, size);
      let complete = true;
      const visit = async (dir: string, depth: number): Promise<void> => {
        if (!active() || remaining < 1 || Date.now() - started > 120_000 || depth > 100) { complete = false; return; }
        try {
          if (relative(dir, await realpath(dir))) { complete = false; return; }
          for await (const item of await opendir(dir)) {
            if (!active() || --remaining < 0 || Date.now() - started > 120_000) { complete = false; return; }
            if (depth === 0 && kind === "project" && item.name.toLowerCase() === "library") continue;
            const path = join(dir, item.name);
            if (item.isDirectory()) await visit(path, depth + 1);
            else if (item.isFile()) {
              const stat = await lstat(path).catch(() => undefined);
              if (stat?.isFile()) size.bytes += stat.size;
              else complete = false;
            } else complete = false;
          }
        } catch { complete = false; }
      };
      await visit(directory, 0);
      if (!active()) return;
      size.partial = !complete;
    }
  } finally {
    if (active()) scan.doneAt = Date.now();
    else if (scans.get(store) === scan) scans.delete(store);
  }
}

/** Return physical locations promptly. Only the storage page requests the incremental disk inventory. */
export async function getUnityStorage(store: Store, refresh = false): Promise<UnityStorage> {
  const root = reviewCheckoutRoot(store);
  const entries = [];
  for (const entry of inventory(store, root)) {
    if (!entry.message) await inspect(entry);
    if (entry.kind !== "assemblies" && entry.kind !== "recovery" || entry.directory) entries.push(entry);
  }
  const fs = await statfs(store.path === ":memory:" ? root : dirname(store.path)).catch(() => undefined);
  const now = Date.now();
  const signature = JSON.stringify(entries.map(e => [e.kind, e.path, e.directory]));
  let scan = scans.get(store);
  if (!scan || scan.signature !== signature || (scan.doneAt && (refresh || now - scan.doneAt > 120_000))) {
    scan = { signature, sizes: new Map(), requestedAt: now };
    scans.set(store, scan);
    void measure(store, scan, entries);
  }
  scan.requestedAt = now;
  for (const entry of entries) {
    if (entry.kind !== "checkout" && entry.directory) Object.assign(entry, scan.sizes.get(entry.path));
  }
  return { root, legacy: basename(root) === "plane-unity", entries, checkedAt: scan.doneAt ?? now, scanning: !scan.doneAt,
    freeBytes: fs && fs.bavail * fs.bsize };
}
