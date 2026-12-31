import { realpath } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import { isObjectId, type Id, type TopicWorktree, type WorktreeCheckoutMode } from "@amo-studio/protocol";
import { forEachDispatch } from "../../core/dispatch-queue.js";
import type { Store } from "../../store/store.js";
import { recordedWorktrees, worktreeId } from "../checkout/registry.js";
import { git } from "../repository/git.js";

export type Checkout = { path: string; head: string; branch: string | null; locked: boolean };

export function parseCheckouts(list: string): Checkout[] {
  return list.split("\0\0").flatMap((record) => {
    const fields = record.split("\0"), path = fields.find((line) => line.startsWith("worktree "))?.slice(9);
    const head = fields.find((line) => line.startsWith("HEAD "))?.slice(5);
    if (!path || !isAbsolute(path) || !isObjectId(head)) return [];
    return [{ path, head, branch: fields.find((line) => line.startsWith("branch "))?.slice(7) ?? null, locked: fields.some((line) => /^(locked|prunable)( |$)/.test(line)) }];
  });
}

type Assignment = { id: Id; workspaceId: Id; cwd?: string; mode?: WorktreeCheckoutMode };
type Candidate = Assignment & { taskId: Id; cwd: string };

function inside(root: string, path: string) {
  const child = relative(root, path);
  return !isAbsolute(child) && child !== ".." && !child.startsWith(".." + sep);
}

export function topicChanges(status: string) {
  const rows = status.split("\0").filter(Boolean);
  return { total: rows.length, conflicts: rows.filter(row => /^(?:.U|U.|AA|DD) /.test(row)).length, files: rows.slice(0, 50).map(row => row.slice(3)) };
}

/** Query only the topic's local execution projects. A frozen plan alone is not a checkout.
 * Resolve junctions before comparing with Git, and never use a path supplied by the renderer. */
export async function topicWorktrees(store: Store, topicId: Id, assignment: (id: Id) => Assignment | undefined, detail: Id | null) {
  const tasks = store.listTasks().filter(t => t.topicId === topicId && !t.archivedAt && !t.remote);
  const ids = new Set(tasks.map(t => t.id));
  const workspaces = new Map(store.listWorkspaces().map(w => [w.id, w]));
  if (!tasks.length) return [];
  const direct = recordedWorktrees(store).map(r => r.record).filter(r => !r.rollbackBlocked && r.taskId && ids.has(r.taskId));
  const candidates: Candidate[] = [];
  const rows = new Map<Id, TopicWorktree>();
  const add = (taskId: Id, row: Omit<TopicWorktree, "taskIds">) => {
    const existing = rows.get(row.id);
    if (!existing) rows.set(row.id, { ...row, taskIds: [taskId] });
    else if (!existing.taskIds.includes(taskId)) existing.taskIds.push(taskId);
  };

  for (const task of tasks) {
    const taskId = task.id, managed = assignment(taskId);
    const own = store.listSessions({ taskId }).filter(s => !s.archivedAt && s.runtime !== "remote");
    const records = direct.filter(r => r.taskId === taskId);
    const start = candidates.length;
    if (managed?.cwd) candidates.push({ ...managed, taskId, cwd: managed.cwd });
    else if (managed) add(taskId, { id: "pending:" + managed.id, workspaceId: managed.workspaceId, kind: "pending", mode: managed.mode });
    for (const s of own) {
      const project = workspaces.get(s.workspaceId);
      if (!s.cwd || (project && !relative(s.cwd, project.path)) || (managed?.cwd && !relative(managed.cwd, s.cwd))) continue;
      const record = records.find(r => !relative(r.cwd, s.cwd!));
      candidates.push({ taskId, id: worktreeId(s.cwd), workspaceId: s.workspaceId, cwd: s.cwd, mode: record ? record.sparse ? "sparse" : "full" : undefined });
    }
    if (!managed && !own.some(s => s.kind === "main")) {
      for (const r of records) if (!r.releasedAt && r.kind === "task" && r.workspaceId === task.workspaceId) {
        candidates.push({ taskId, id: worktreeId(r.cwd), workspaceId: r.workspaceId, cwd: r.cwd, mode: r.sparse ? "sparse" : "full" });
      }
    }
    if (!managed && (candidates.length === start || own.some(s => s.kind === "main" && !s.cwd))) {
      add(taskId, { id: "project:" + task.workspaceId, workspaceId: task.workspaceId, kind: "project", path: workspaces.get(task.workspaceId)?.path });
    }
  }

  const repos = new Map<Id, Checkout[]>(), paths = new Map<string, string>();
  await forEachDispatch([...new Set(candidates.map(c => c.workspaceId))], async id => {
    const project = workspaces.get(id);
    if (!project) return;
    const list = await git(project.path, ["worktree", "list", "--porcelain", "-z"]).catch(() => "");
    repos.set(id, parseCheckouts(list).slice(1));
  });
  await forEachDispatch([...new Set(candidates.map(c => c.cwd))], async cwd => {
    const path = await realpath(cwd).catch(() => null);
    if (path) paths.set(cwd, path);
  });
  for (const { id, workspaceId, taskId, cwd, mode } of candidates) {
    const path = paths.get(cwd);
    const checkout = path && repos.get(workspaceId)?.find(tree => inside(tree.path, path));
    if (!checkout) {
      add(taskId, { id: "unavailable:" + id, workspaceId, kind: "unavailable", path: cwd });
      continue;
    }
    add(taskId, { id: worktreeId(checkout.path), workspaceId, kind: "tree", path: checkout.path, mode,
      branch: checkout.branch?.replace(/^refs\/heads\//, "") ?? null, head: checkout.head });
  }
  // File enumeration can be expensive on Unity projects. Only inspect the explicitly expanded tree.
  const selected = detail && rows.get(detail);
  if (selected && selected.kind === "tree" && selected.path) {
    selected.changes = await git(selected.path, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"]).then(topicChanges, () => null);
  }
  return [...rows.values()].sort((a, b) => Number(b.kind === "tree") - Number(a.kind === "tree"));
}
