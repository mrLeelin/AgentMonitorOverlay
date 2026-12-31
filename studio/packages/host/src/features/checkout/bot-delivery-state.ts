import type { Id, Session, Task, TaskWorktreeTarget } from "@amo-studio/protocol";
import { statSync } from "node:fs";
import { leadTreeOwner, leadTreeRoot } from "../../store/lead-tree.js";
import { HostError } from "../../core/shared.js";
import { worktreePathKey } from "../../core/worktree-path.js";
import { DELIVERY_MODE_PREFIX } from "../../store/kv-keys.js";
import type { Store } from "../../store/store.js";
import { taskResults } from "../../store/task-results.js";
import { TASK_WORKTREE_PREFIX, leadTreeKey } from "../../store/task-worktree.js";
import { recordedWorktreeAt } from "./registry.js";

// This association survives session deletion. A missing task can never turn a protected
// checkout into an ordinary, abandoned checkout eligible for automatic deletion.
const KEY = "worktrees.bot-delivery:";
type Binding = { rootId: Id; workspaceId: Id; project: string; cwd?: string; baseCommit?: string };
const changed = () => new HostError("conflict", "交付所在的项目、工作目录或版本已变化，请核对后重新交付。");

export function registerBotDelivery(store: Store, rootId: Id) {
  const task = store.getTask(rootId);
  const workspace = task && store.getWorkspace(task.workspaceId);
  if (!task || task.managerTaskId || !workspace || workspace.archivedAt) throw changed();
  if (!store.getKv(KEY + rootId)) store.setKv(KEY + rootId, JSON.stringify({ rootId, workspaceId: workspace.id, project: workspace.path }));
  store.setKv(DELIVERY_MODE_PREFIX + rootId, task.lead ? "appointed:strict" : "independent:strict");
}

export function isBotDelivery(store: Store, id: Id) {
  return !!store.getKv(KEY + id);
}

/** A retired tree cannot be recreated from HEAD without losing the delivered files. */
export function assertBotTreeAvailable(store: Store, task: Task) {
  const root = task.managerTaskId ? leadTreeRoot(store, task.id) : task;
  const id = root && leadTreeOwner(store, root.id, root.workspaceId);
  const value = id && store.getKv(KEY + id)?.value;
  if (!value) return;
  const binding = JSON.parse(value) as Binding;
  if (binding.workspaceId !== task.workspaceId && id !== task.id)
    throw new HostError("conflict", "此交付只写回一个项目。其他项目请单独交办，未在原目录开工。");
  if (binding.workspaceId !== task.workspaceId || store.getWorkspace(task.workspaceId)?.path !== binding.project) throw changed();
  if (binding.cwd && !statSync(binding.cwd, { throwIfNoEntry: false })?.isDirectory())
    throw new HostError("conflict", "原交付工作目录已回收或不可用。可查看保存的成果，继续开发请新建任务。");
  return binding;
}

export function botDeliverySource(store: Store, task: Task, session: Session) {
  const saved = store.getKv(KEY + task.id);
  if (!saved) return;
  const binding = JSON.parse(saved.value) as Binding;
  const workspace = store.getWorkspace(task.workspaceId);
  const cwd = session.cwd;
  if (!cwd || !workspace || workspace.archivedAt || workspace.id !== binding.workspaceId || workspace.path !== binding.project ||
      binding.rootId !== task.id || session.taskId !== task.id || session.workspaceId !== workspace.id || task.managerTaskId ||
      task.remote || task.archivedAt || session.runtime === "remote" || cwd === workspace.path || binding.cwd && binding.cwd !== cwd) throw changed();
  const raw = store.getKv(TASK_WORKTREE_PREFIX + leadTreeKey(task.id, task.workspaceId));
  const spec = raw && JSON.parse(raw.value) as { ready?: boolean; target?: TaskWorktreeTarget; baseCommit: string };
  const direct = recordedWorktreeAt(store, cwd)?.record;
  const baseCommit = spec?.ready && spec.target?.cwd === cwd ? spec.baseCommit :
    direct?.kind === "task" && direct.taskId === task.id && direct.workspaceId === workspace.id && direct.cwd === cwd ? direct.baseCommit : undefined;
  if (!baseCommit || binding.baseCommit && binding.baseCommit !== baseCommit) throw changed();
  if (!binding.cwd) store.setKv(KEY + task.id, JSON.stringify({ ...binding, cwd, baseCommit }));
  return { project: workspace.path, cwd, baseCommit };
}

export interface BotTreeDecision {
  rootId: Id;
  resultId?: Id;
  finishedAt?: string;
  canRemove?: boolean;
  digest?: string;
  baseCommit?: string;
  project?: string;
}

export function botTreeDecision(store: Store, cwd: string, registeredOwner?: Id): BotTreeDecision | undefined {
  // A worktree inventory already knows the registered owner. Avoid scanning all previous deliveries for every row.
  const owner = registeredOwner ?? recordedWorktreeAt(store, cwd)?.record.taskId;
  const path = worktreePathKey(cwd);
  let row: Binding | undefined;
  if (owner) {
    const value = store.getKv(KEY + owner)?.value;
    if (!value) return;
    row = JSON.parse(value) as Binding;
  } else {
    row = store.listKv(KEY).map(r => JSON.parse(r.value) as Binding).find(b => b.cwd && worktreePathKey(b.cwd) === path);
  }
  if (!row) return;
  const { rootId, baseCommit, project } = row;
  if ((owner && rootId !== owner) || !row.cwd || worktreePathKey(row.cwd) !== path) return { rootId };
  const task = store.getTask(rootId);
  if (!baseCommit || !task || task.workspaceId !== row.workspaceId || task.managerTaskId || task.column !== "done" ||
      store.getWorkspace(task.workspaceId)?.path !== project) return { rootId };
  const latest = taskResults(store, rootId).at(-1);
  const delivery = latest?.botDelivery;
  if (!latest || latest.withdrawn || latest.reopened || !delivery ||
      !(delivery.status === "adopted" && latest.state === "accepted" && latest.reviewedBy === "user" ||
        delivery.status === "discarded" && latest.state === "manual")) return { rootId };
  return { rootId, resultId: latest.id, finishedAt: latest.updatedAt, baseCommit, project, digest: delivery.digest,
    canRemove: !!delivery.archiveDirectory && !delivery.issue };
}
