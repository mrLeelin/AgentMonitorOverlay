import { realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { recordedFileEdits, TURN_STATUSES } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import type { Store } from "../../store/store.js";
import { readSessionGitSegments } from "../repository/session-changes.js";

export type SnapshotFiles = { taskId: string; worktree: string; changedPaths: readonly string[] };
const key = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;

// A junction may occur anywhere below the session cwd. For a deletion, preserve the missing suffix under the nearest real ancestor.
function physicalFile(base: string, file: string, cache: Map<string, string>) {
  const absolute = resolve(base, file.replaceAll("\\", "/")).replace(/^\\\\\?\\(?=[a-z]:\\)/i, "");
  if (process.platform === "win32" && absolute.startsWith("\\\\")) return key(absolute); // Do not probe network or device paths from tool output.
  let path = absolute;
  while (true) {
    const existing = cache.get(path);
    if (existing) return key(resolve(existing, relative(path, absolute)));
    try {
      const physical = realpathSync.native(path);
      cache.set(path, physical);
      return key(resolve(physical, relative(path, absolute)));
    } catch {
      const parent = dirname(path);
      if (parent === path) return key(absolute);
      path = parent;
    }
  }
}

export function checkSnapshotOwners(store: Store, claim: SnapshotFiles, reserved: Iterable<SnapshotFiles>) {
  const cache = new Map<string, string>();
  const requested = new Map<string, string>();
  for (const path of claim.changedPaths) {
    if (isAbsolute(path) || /[:\0]/.test(path) || path.split(/[\\/]/).includes("..")) throw new HostError("bad_request", "请使用 Git 根目录内的相对文件路径。");
    requested.set(physicalFile(claim.worktree, path, cache), path);
  }
  function check(base: string, file: string, reason: string) {
    const path = requested.get(physicalFile(base, file, cache));
    if (path) throw new HostError("conflict", "文件「" + path + "」" + reason + "，无法确认改动归属。请从本次验收清单中去掉该路径、等待另一任务结束或使用独立工作树。");
  }

  for (const other of reserved) {
    if (other.taskId === claim.taskId) continue;
    for (const path of other.changedPaths) check(other.worktree, path, "已被另一任务选中冻结或验收");
  }

  // Only a live turn can establish a writer. Reading every past turn would lock shared source files indefinitely.
  const live = store.db.prepare("SELECT id FROM sessions WHERE task_id <> ? AND archived_at IS NULL AND runtime <> 'remote' AND status IN (SELECT value FROM json_each(?))")
    .all(claim.taskId, JSON.stringify(TURN_STATUSES));
  for (const { id } of live) {
    const other = store.getSession(String(id));
    if (!other?.taskId || store.getTask(other.taskId)?.archivedAt) continue;
    const turn = store.findItems(other.id, "turn", {}, { newest: true, limit: 1 })[0];
    if (turn?.type === "turn" && turn.state !== "running") continue;
    // Older sessions can have tool events without a turn row. Bound them to the latest user request where possible.
    const after = turn?.seq ?? Number(store.db.prepare("SELECT MAX(seq) AS seq FROM items WHERE session_id = ? AND type = 'user'").get(other.id)?.seq ?? 0);
    const edits = store.listEditItems(other.id, false, after);
    if (!edits.length) continue;
    const segments = readSessionGitSegments(store, other.id);
    const fallback = other.cwd ?? store.getWorkspace(other.workspaceId)?.path;
    for (const item of edits) {
      if (!turn && other.endedAt && item.createdAt <= other.endedAt) continue;
      if (turn?.type === "turn" && item.raw?.turnId && item.raw.turnId !== turn.turnId) continue;
      const base = segments.findLast(s => s.fromSeq <= item.seq)?.cwd ?? fallback;
      if (!base || !isAbsolute(base)) continue;
      // Native edits and confirmed shell writes are both relative to the active session segment, never the tool's own cwd.
      for (const file of recordedFileEdits(item)) check(base, file.path, "在另一任务的当前回合中有写入记录");
    }
  }
}
