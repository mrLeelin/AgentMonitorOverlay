import { workOrder } from "../../store/work-order.js";
import { createHash } from "node:crypto";
import { lstat, readFile, readlink, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { recordedFileEdits, type FileDiff, type TaskPatchPart, type TaskPatchSource, type TaskRehearsal } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import type { Store } from "../../store/store.js";
import { git } from "../repository/git.js";
import { isolatedOrderOwner } from "../../store/work-order-identity.js";

interface Piece {
  path: string; line: number; old: string[]; added: string[]; patch: string;
  left?: string; right?: string; source?: TaskPatchSource;
}
export type Evidence = { file: FileDiff; source: TaskPatchSource };
const digest = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");

// Split at unchanged lines. Nearby edits in one Git hunk need not belong to the same task.
function split(path: string, patch: string): Piece[] {
  const out: Piece[] = [];
  let hunk: Piece[] = [], before = 0, after = 0, line = -1, left: string | undefined, current: Piece | undefined;
  const flush = () => {
    if (before === 0 && after === 0) out.push(...hunk);
    hunk = []; current = undefined; left = undefined; line = -1;
  };
  for (const s of patch.replace(/\r\n/g, "\n").split("\n")) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(s);
    if (m) {
      flush();
      before = Number(m[2] ?? 1); after = Number(m[3] ?? 1);
      line = Number(m[1]) + (before === 0 ? 1 : 0);
    } else if (line >= 0 && s.startsWith(" ")) {
      if (current) current.right = s.slice(1);
      current = undefined; left = s.slice(1); line++; before--; after--;
    } else if (line >= 0 && /^[+-]/.test(s)) {
      if (!current) {
        current = { path, line, old: [], added: [], patch: "", left };
        hunk.push(current);
      }
      current.patch += s + "\n";
      if (s[0] === "-") { current.old.push(s.slice(1)); before--; line++; }
      else { current.added.push(s.slice(1)); after--; }
    } else if (s.startsWith("\\") && current) current.patch += s + "\n";
    else if (s && line >= 0) flush();
  }
  flush();
  return out;
}

export function parseGit(text: string) {
  const result: Piece[] = [];
  for (const block of text.split(/^diff --git /m).slice(1)) {
    const header = block.split("\n", 1)[0]!;
    const path = /^a\/(.*) b\/\1$/.exec(header)?.[1];
    const pieces = path ? split(path, block) : [];
    if (pieces.length) result.push(...pieces);
    else result.push({ path: path ?? header, line: 0, old: [], added: [], patch: "二进制、文件属性或无法定位的差异" });
  }
  return result;
}

function intersects(a: Piece, b: Piece) {
  return a.path === b.path && a.line > 0 && b.line > 0 && a.line < b.line + Math.max(1, b.old.length) && b.line < a.line + Math.max(1, a.old.length);
}
function matches(a: Piece, b: Piece) {
  if (a.path !== b.path || !a.line || a.line !== b.line || a.patch !== b.patch) return false;
  // Insertions have no removed text. A position alone cannot establish their base.
  if (!a.old.length && !b.left?.trim() && !b.right?.trim()) return false;
  return (b.left === undefined || a.left === b.left) && (b.right === undefined || a.right === b.right);
}
function part(piece: Piece, status: TaskPatchPart["status"], sources: TaskPatchSource[] = []): TaskPatchPart {
  return { path: piece.path, line: piece.line, patch: piece.patch, status, sources };
}

export function classify(taskId: string, records: Evidence[], combined: string, staged: string, unstaged: string, untracked: string[]): TaskPatchPart[] {
  const parts: TaskPatchPart[] = [];
  const byPath = new Map<string, Piece[]>(), matched = new Set<Piece>();
  for (const { file, source } of records) {
    const edits = split(file.path, file.diff ?? "");
    if (!edits.length) parts.push({ path: file.path, line: 0, patch: file.diff || "仅有文件记录，无可核对补丁", status: "missing", sources: [source] });
    for (const p of edits) {
      p.source = source;
      const list = byPath.get(p.path) ?? [];
      list.push(p); byPath.set(p.path, list);
      if (source.taskId === taskId) parts.push(part(p, "record", [source]));
    }
  }
  const index = parseGit(staged);
  for (const p of index) parts.push(part(p, "staged"));
  for (const p of parseGit(unstaged)) parts.push(part(p, "unstaged"));
  for (const p of parseGit(combined)) {
    const related = (byPath.get(p.path) ?? []).filter(q => intersects(p, q));
    const exact = related.filter(q => matches(p, q));
    for (const q of exact) matched.add(q);
    const owners = new Set(related.map(q => q.source!.taskId));
    const overlapsIndex = index.some(q => intersects(p, q) && !matches(p, q));
    const status = owners.size > 1 || overlapsIndex && related.length ? "overlap" : !exact.length ? "unknown" :
      owners.has(taskId) ? "mine" : "other";
    parts.push(part(p, status, (status === "overlap" ? related : exact).map(q => q.source!)));
  }
  for (const path of untracked) parts.push({ path, patch: "未跟踪文件，没有可核对的 HEAD 原文", line: 0, status: "unknown", sources: [] });
  for (const list of byPath.values()) for (const q of list) if (!matched.has(q)) {
    parts.push(part(q, !q.old.length && !q.left?.trim() && !q.right?.trim() ? "missing" : "stale", [q.source!]));
  }
  return parts;
}

export async function snapshot(cwd: string, also: string[] = []) {
  const read = (...args: string[]) => git(cwd, ["-c", "core.fsmonitor=false", ...args]);
  const head = (await read("rev-parse", "--verify", "HEAD")).trim();
  const branch = (await read("rev-parse", "--abbrev-ref", "HEAD")).trim();
  const diff = (...args: string[]) => read("diff", "--no-ext-diff", "--no-textconv", "--relative", "--no-renames", "--full-index",
    "--src-prefix=a/", "--dst-prefix=b/", "--unified=3", ...args, "--", ".");
  const combined = await diff(head);
  const staged = await diff("--cached", head);
  const unstaged = await diff();
  const untracked = (await read("ls-files", "--others", "--exclude-standard", "-z", "--", ".")).split("\0").filter(Boolean);
  const indexPath = (await read("rev-parse", "--git-path", "index")).trim();
  const index = await readFile(resolve(cwd, indexPath)).then(digest, e => { if (e.code !== "ENOENT") throw e; return ""; });
  const files: string[] = [];
  let total = 0;
  const changed = (await read("diff", "--no-ext-diff", "--no-textconv", "--relative", "--no-renames", "--name-only", "-z", head, "--", ".")).split("\0").filter(Boolean);
  const names = [...new Set([...changed, ...untracked, ...also])].sort();
  for (const name of names) {
    const path = resolve(cwd, name);
    const stat = await lstat(path).catch((e) => { if (e.code !== "ENOENT") throw e; });
    if (!stat) { files.push(name + ":deleted"); continue; }
    if (stat.isSymbolicLink()) { files.push(name + ":" + await readlink(path)); continue; }
    if (!stat.isFile() || (total += stat.size) > 256 * 1024 * 1024) throw new HostError("conflict", "存在子仓库或改动文件超过 256 MiB，无法完整核对。");
    const file = await realpath(path);
    const inside = relative(cwd, file);
    if (isAbsolute(inside) || inside === ".." || inside.startsWith(".." + sep)) throw new HostError("conflict", "文件不在当前工作区内，无法核对。");
    files.push(name + ":" + digest(await readFile(file)));
  }
  return { head, branch, combined, staged, unstaged, untracked, names, index, filesHash: digest(JSON.stringify(files)), hash: digest(JSON.stringify([head, branch, combined, staged, unstaged, files, index])) };
}

export async function rehearse(store: Store, workspaceId: string, cwd: string, taskId: string): Promise<TaskRehearsal> {
  const task = store.getTask(taskId);
  if (!task || task.workspaceId !== workspaceId || task.archivedAt || task.botId || task.remote) throw new HostError("not_found", "找不到该项目的本地任务。");
  const root = await realpath(cwd);
  const before = await snapshot(root);
  const records: Evidence[] = [];
  let bytes = 0;
  for (const session of store.listSessions()) {
    if (session.workspaceId !== workspaceId || !session.taskId || session.runtime === "remote") continue;
    const owner = store.getTask(session.taskId);
    if (!owner || owner.workspaceId !== workspaceId || owner.botId || owner.remote) continue;
    const dir = session.cwd ?? store.getWorkspace(workspaceId)!.path;
    if (relative(root, await realpath(dir).catch(() => dir))) continue;
    for (const item of store.listEditItems(session.id, false)) for (const file of recordedFileEdits(item)) {
      const path = relative(dir, resolve(dir, file.path));
      if (!path || path === ".." || path.startsWith(".." + sep) || isAbsolute(path)) continue;
      if (records.length >= 10000 || (bytes += file.diff?.length ?? 0) > 16 * 1024 * 1024)
        throw new HostError("conflict", "项目补丁记录过多，无法完整核对归属。");
      records.push({ file: { ...file, path: path.split(sep).join("/") }, source: { taskId: owner.id, title: owner.title, sessionId: session.id, itemId: item.id } });
    }
  }
  const parts = classify(taskId, records, before.combined, before.staged, before.unstaged, before.untracked);
  const after = await snapshot(root);
  const unchanged = before.hash === after.hash;
  const eligibility = new Map<string,boolean>();
  function eligible(id: string) {
    if (!eligibility.has(id)) {
      const owner = store.getTask(id);
      eligibility.set(id, !!owner && !owner.archivedAt && !(owner.topicId && store.getTopic(owner.topicId)?.archivedAt) &&
        !workOrder(store,id) && !isolatedOrderOwner(store,id));
    }
    return eligibility.get(id);
  }
  const canCommit = unchanged && before.branch !== "HEAD" && eligible(taskId);
  if (canCommit) {
    const protectedPaths = new Set(parts.filter(p => p.status === "missing" || p.status === "staged" && !p.line).map(p => p.path));
    const staged = new Set(parts.filter(p => p.status === "staged").map(p => p.path + ":" + p.line));
    for (const p of parts) {
      if (!["mine","other"].includes(p.status) || !p.line || /\\ No newline|\uFFFD/.test(p.patch) ||
          protectedPaths.has(p.path) || staged.has(p.path + ":" + p.line) || !p.sources.length || !p.sources.every(s => eligible(s.taskId))) continue;
      p.selectable = digest(JSON.stringify([taskId, p.path, p.line, p.patch, p.sources]));
    }
  }
  return { head: before.head, branch: before.branch, root, unchanged, parts: unchanged ? parts : [],
    revision: canCommit ? digest(JSON.stringify([root, taskId, before.hash, parts])) : undefined };
}
