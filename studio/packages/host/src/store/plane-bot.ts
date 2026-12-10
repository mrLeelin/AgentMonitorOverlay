import { execFileSync } from "node:child_process";
import { PLANE_WORKTREE_RETENTION_DAYS, planeTicketChatId, type Id, type PlaneWorktreeRetentionDays, type Session } from "@amo-studio/protocol";
import { HostError } from "../core/shared.js";
import type { Store } from "./store.js";

export const PLANE_WORKTREE_RETENTION_KEY = "settings:plane-worktree-retention-days";
export function planeWorktreeRetentionDays(store: Store): PlaneWorktreeRetentionDays | null {
  const saved = store.getKv(PLANE_WORKTREE_RETENTION_KEY)?.value;
  return PLANE_WORKTREE_RETENTION_DAYS.find((days) => String(days) === saved) ?? null;
}

const PLANE_SELF_TEST_KEY = "plane-bot.self-test:";
export function planeSelfTestTask(store: Store, taskId: Id | null): { rootTaskId: Id; cwd: string } | undefined {
  const record = taskId ? store.getKv(PLANE_SELF_TEST_KEY + taskId) : undefined;
  return record ? JSON.parse(record.value) : undefined;
}
export const planeSelfTestOwner = (store: Store, taskId: Id | null) => planeSelfTestTask(store, taskId)?.rootTaskId;
export const registerPlaneSelfTest = (store: Store, taskId: Id, rootTaskId: Id, cwd: string) => store.setKv(PLANE_SELF_TEST_KEY + taskId, JSON.stringify({ rootTaskId, cwd }));

export type PlaneManagedScope = { job_id: Id; root_task_id: Id; approved_at: string | null; plan_hash: string; base_commit: string; workspace_id: Id; project_path: string; use_worktree: number; start_branch?: string | null };

const SHARED_UNITY_KEY = "plane-bot.shared-unity:";
export const registerPlaneSharedUnity = (store: Store, rootTaskId: Id) => store.setKv(SHARED_UNITY_KEY + rootTaskId, "2");
export const usesPlaneSharedUnity = (store: Store, scope: PlaneManagedScope) => !!scope.use_worktree && ["1", "2"].includes(store.getKv(SHARED_UNITY_KEY + scope.root_task_id)?.value ?? "");
export const usesPlaneSharedCheckout = (store: Store, scope: PlaneManagedScope) => !!scope.use_worktree && store.getKv(SHARED_UNITY_KEY + scope.root_task_id)?.value === "2";
// 总主控的共享执行树 (2026-12-02, plans/lead-shared-worktree.md): a job approved with its own worktree gives the root lead one
// checkout at the approved base, and the lead and all its cards work in it. usesPlaneSharedCheckout keeps meaning the
// Unity job's bot verification; usesPlaneSharedTree is any job whose cards share one checkout.
const SHARED_TREE_KEY = "plane-bot.shared-tree:";
export const registerPlaneSharedTree = (store: Store, rootTaskId: Id) => store.setKv(SHARED_TREE_KEY + rootTaskId, "1");
export const usesPlaneLeadTree = (store: Store, scope: PlaneManagedScope) => !!scope.use_worktree && store.getKv(SHARED_TREE_KEY + scope.root_task_id)?.value === "1";
export const usesPlaneSharedTree = (store: Store, scope: PlaneManagedScope) => usesPlaneSharedCheckout(store, scope) || usesPlaneLeadTree(store, scope);

export function planeSharedUnityWorker(store: Store, taskId: Id | null): boolean {
  if (!taskId || store.getTask(taskId)?.lead) return false;
  const scope = planeManagedScope(store, taskId);
  return !!scope && usesPlaneSharedUnity(store, scope);
}

export function planeManagedWorktreeWorker(store: Store, taskId: Id | null): boolean {
  if (!taskId || store.getTask(taskId)?.lead) return false;
  const scope = planeManagedScope(store, taskId);
  return !!scope && (usesPlaneLeadTree(store, scope) || usesPlaneSharedUnity(store, scope));
}

export function planeManagedScope(store: Store, taskId: Id): PlaneManagedScope | undefined {
  return store.db.prepare(`WITH RECURSIVE chain(id, parent) AS (
    SELECT id, manager_task_id FROM tasks WHERE id = ?
    UNION SELECT t.id, t.manager_task_id FROM tasks t JOIN chain c ON t.id = c.parent
  )
  SELECT a.job_id, j.root_task_id, j.approved_at, a.plan_hash, a.base_commit, a.workspace_id, a.project_path, j.use_worktree, j.start_branch
  FROM chain JOIN plane_bot_jobs j ON j.root_task_id = chain.id
  JOIN plane_bot_approvals a ON a.job_id = j.id AND a.plan_hash = j.approved_plan_hash`).get(taskId) as PlaneManagedScope | undefined;
}

export function planeGitHead(path: string, ref = "HEAD"): string | null {
  try {
    return execFileSync("git", ["rev-parse", "--verify", `${ref}^{commit}`], {
      cwd: path, encoding: "utf8", timeout: 5000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

/**
 * The first level of a project's folder that its base commit records as something other than a folder (2026-12-02): a
 * checkout of that base cannot hold the project's folder, so the job's lead could not start in its tree. Null when every
 * level is a folder or missing (a missing one starts empty in the checkout).
 */
export function planeProjectPathBlocked(path: string, baseCommit: string): string | null {
  const run = (...args: string[]) => {
    try { return execFileSync("git", args, { cwd: path, encoding: "utf8", timeout: 5000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return null; }
  };
  const parts = (run("rev-parse", "--show-prefix") ?? "").split("/").filter(Boolean);
  for (let level = 1; level <= parts.length; level++) {
    const folder = parts.slice(0, level).join("/");
    const type = run("cat-file", "-t", `${baseCommit}:${folder}`);
    if (type === null) return null;
    if (type !== "tree") return folder;
  }
  return null;
}

function checkedOutBranch(path: string): string | null {
  try {
    return execFileSync("git", ["symbolic-ref", "--quiet", "HEAD"], { cwd: path, encoding: "utf8", windowsHide: true, timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

export function assertPlaneManagedBase(store: Store, scope: PlaneManagedScope): void {
  if (!scope.approved_at) throw new HostError("conflict", "工单计划正在重新确认，请在工单上批准新版后继续。");
  const workspace = store.getWorkspace(scope.workspace_id);
  const ref = scope.use_worktree ? scope.base_commit : "HEAD";
  const branch = workspace && !scope.use_worktree ? checkedOutBranch(workspace.path) : null;
  if (branch?.startsWith("refs/heads/amo/review/")) throw new HostError("conflict", "原工程正在试跑 工单验收版本，请先切回开发再继续原目录执行。");
  if (!scope.use_worktree && scope.start_branch && branch !== `refs/heads/${scope.start_branch}`) {
    throw new HostError("conflict", `请先将项目原目录切回工单的起始分支「${scope.start_branch}」。`);
  }
  if (!workspace || workspace.archivedAt || workspace.path !== scope.project_path || planeGitHead(workspace.path, ref) !== scope.base_commit) {
    throw new HostError("conflict", "工单批准的项目或 Git 基准已变化，请重新分析并批准计划。");
  }
}

export function planeManagedMemberVersion(store: Store, taskId: Id): string | undefined {
  const member = store.db.prepare("SELECT plan_hash FROM plane_bot_managed_members WHERE task_id = ?").get(taskId) as { plan_hash: string } | undefined;
  return member?.plan_hash;
}

export function planeBotWorkspaceId(store: Store, taskId: Id): Id | undefined {
  const job = store.db.prepare("SELECT workspace_id FROM plane_bot_jobs WHERE task_id = ?").get(taskId) as { workspace_id: Id } | undefined;
  return job?.workspace_id;
}

/** The ticket chat lives on the Bot's own task, outside the execution topic. */
export function planeTicketChatForRoot(store: Store, taskId: Id): Session | undefined {
  const job = store.db.prepare("SELECT id FROM plane_bot_jobs WHERE root_task_id = ? AND manual_intake = 1 AND archived_at IS NULL")
    .get(taskId) as { id: Id } | undefined;
  return job && store.getSession(planeTicketChatId(job.id));
}

export function isPlaneBotWorker(store: Store, taskId: Id): boolean {
  return planeBotWorkspaceId(store, taskId) !== undefined;
}

export function inPlaneBotWorktree(session: Session | undefined, taskId: Id, workspaceId: Id): session is Session & { cwd: string } {
  return !!session?.cwd && session.taskId === taskId && session.workspaceId === workspaceId;
}

/** A new main session on the same task takes the worker's checkout, even if its original chat was archived. */
export function planeBotWorkerSession(store: Store, taskId: Id, workspaceId: Id) {
  return store.listSessions({ taskId }).find((session) => session.kind === "main" && !session.parentId && inPlaneBotWorktree(session, taskId, workspaceId));
}
