import { GORILLA_SOURCE_PREFIX, type Id, type TaskWorktreeEvidence } from "@amo-studio/protocol";
import { HostError } from "../core/shared.js";
import { isOrderWorker, isolatedOrderTask } from "./work-order-identity.js";
import { assertPlaneManagedBase, planeManagedMemberVersion, planeManagedScope, usesPlaneLeadTree, usesPlaneSharedCheckout, usesPlaneSharedUnity, type PlaneManagedScope } from "./plane-bot.js";
import type { Store } from "./store.js";

/** Read the test scope only while the original approval still owns this version. */
export function approvedOrderTestScope(store: Store, jobId: Id, planHash: string) {
  const order = store.db.prepare("SELECT j.item_data FROM plane_bot_jobs j JOIN plane_bot_approvals a ON a.job_id = j.id AND a.plan_hash = j.approved_plan_hash WHERE j.id = ? AND a.plan_hash = ?")
    .get(jobId, planHash) as { item_data: string } | undefined;
  if (!order) throw new HostError("conflict", "工单批准范围已变化。");
  const { leadSelectsRunner, requiresPlayMode, requiresVisual } = JSON.parse(order.item_data);
  return { leadSelectsRunner: !!leadSelectsRunner, requiresPlayMode: !!requiresPlayMode, requiresVisual: !!requiresVisual };
}

/** A clean aggregate cannot hide worker edits reverted before the lead submitted the report. */
export function unchangedOrderTrees(base: string, trees: readonly TaskWorktreeEvidence[]): boolean {
  return trees.length > 0 && trees.every(tree => tree.headCommit === base && tree.baseCommit === base &&
    tree.workingTreeDirty === false && tree.changedPaths?.length === 0 && !!tree.changeDigest && !tree.integrations?.length);
}

/** An order already owns its root during intake, before an approved plan exists. */
export function isWorkOrderTask(store: Store, id: Id): boolean {
  return isOrderWorker(store, id) || !!store.db.prepare("SELECT 1 FROM plane_bot_jobs WHERE root_task_id = ?").get(id);
}

/** Reopening and replacing the lead also apply to older jobs, before there was a board source filter. */
export function activeRootOrder(store: Store, taskId: Id) {
  return store.db.prepare("SELECT id, item_id AS itemId, bot_id AS botId FROM plane_bot_jobs WHERE root_task_id = ? AND archived_at IS NULL AND declined_at IS NULL")
    .get(taskId) as { id: Id; itemId: Id; botId: Id } | undefined;
}

/** Runs in the same transaction as the new term. Only changed owners need a notification. */
export function transferRootOrder(store: Store, taskId: Id, botId: Id) {
  const order = activeRootOrder(store, taskId);
  if (!order || order.botId === botId) return;
  store.db.prepare("UPDATE plane_bot_jobs SET bot_id = ? WHERE id = ?").run(botId, order.id);
  return order.itemId;
}

/** A job without a task still owns its Bot. Ordinary topic archival can leave the job itself unarchived. */
export function hasOpenBotOrders(store: Store, botId: Id): boolean {
  return !!store.db.prepare(`SELECT 1 FROM plane_bot_jobs j
    LEFT JOIN tasks t ON t.id = COALESCE(j.root_task_id, j.task_id)
    LEFT JOIN topics tp ON tp.id = COALESCE(t.topic_id, j.topic_id)
    WHERE j.bot_id = ? AND j.source GLOB ? AND j.archived_at IS NULL AND j.declined_at IS NULL
      AND ((j.root_task_id IS NULL AND j.task_id IS NULL) OR (t.id IS NOT NULL AND t.archived_at IS NULL AND (tp.id IS NULL OR tp.archived_at IS NULL)))
    LIMIT 1`).get(botId, GORILLA_SOURCE_PREFIX + "*");
}

/** Patrol needs only a task for deduplication and the readable fields of each outstanding order. */
export function ordersForPatrol(store: Store, botId: Id, visibleProjects?: readonly Id[]) {
  const scope = visibleProjects ? JSON.stringify(visibleProjects) : null;
  const rows = store.db.prepare(`SELECT j.item_data AS item, j.error, t.id AS taskId FROM plane_bot_jobs j
    LEFT JOIN tasks t ON t.id = COALESCE(j.root_task_id, j.task_id)
    WHERE j.bot_id = ? AND j.source GLOB ? AND j.archived_at IS NULL AND j.declined_at IS NULL AND (j.error IS NOT NULL OR t.column_name = 'review')
      AND (? IS NULL OR j.workspace_id IN (SELECT value FROM json_each(?)))
    ORDER BY j.rowid DESC LIMIT 10`).all(botId, GORILLA_SOURCE_PREFIX + "*", scope, scope) as { item: string; error: string | null; taskId: Id | null }[];
  return rows.map(({ item, error, taskId }) => {
    let data: { number?: unknown; title?: unknown } | null = null;
    try { data = JSON.parse(item); } catch { /* A broken title must not hide the error. */ }
    return { taskId, error, number: typeof data?.number === "string" ? data.number : "", title: typeof data?.title === "string" ? data.title : "" };
  });
}

/** Read again after an await and before dispatch. An earlier approval can remain on a job pending reapproval. */
export function workOrder(store: Store, taskId: Id | null): WorkOrder | undefined {
  const scope = taskId ? planeManagedScope(store, taskId) : undefined;
  return scope && new WorkOrder(store, scope);
}

export function isOrderWorktreeWorker(store: Store, taskId: Id | null): boolean {
  if (!taskId || store.getTask(taskId)?.lead) return false;
  const order = workOrder(store, taskId);
  return !!order && (order.leadTree || order.sharedVerification);
}

/** An isolated verification task has a fixed directory even when it is outside the order's management tree. */
export function orderDirectory(store: Store, taskId: Id | null) {
  const order = workOrder(store, taskId);
  const isolated = isolatedOrderTask(store, taskId);
  return {
    order,
    isolated,
    get sharedWorker() { return !!order?.sharedVerification && !!taskId && !store.getTask(taskId)?.lead; },
  };
}

export function dispatchOrder(store: Store, managerId: Id, planHash: string | undefined): WorkOrder | undefined {
  const order = workOrder(store, managerId);
  if (!order && !planHash) return;
  if (!order || order.planHash !== planHash) throw new HostError("conflict", "工单批准的计划已换版，请从当前主控重新派工。");
  order.assertBase();
  return order;
}

/** Keep approval checks and membership recording together. The caller writes inside the task creation transaction. */
export function orderForMember(store: Store, managerId: Id | null, workspaceId: Id, planHash?: string): WorkOrder | undefined {
  const order = workOrder(store, managerId);
  if (!order && planHash === undefined) return;
  if (!order?.approved || order.planHash !== planHash || order.workspaceId !== workspaceId) {
    throw new HostError("conflict", "猩球工单下级须从已批准的本地项目和派工计划创建。");
  }
  return order;
}

export class WorkOrder {
  constructor(private readonly store: Store, readonly scope: PlaneManagedScope) {}

  get jobId() { return this.scope.job_id; }
  get rootTaskId() { return this.scope.root_task_id; }
  get planHash() { return this.scope.plan_hash; }
  get workspaceId() { return this.scope.workspace_id; }
  get approvedAt() { return this.scope.approved_at; }
  get approved() { return !!this.approvedAt; }
  get projectPath() { return this.scope.project_path; }
  get usesWorktree() { return !!this.scope.use_worktree; }
  get baseCommit() { return this.scope.base_commit; }
  get originalDirectory() { return this.scope.use_worktree ? undefined : this.scope.project_path; }
  get sharedVerification() { return usesPlaneSharedUnity(this.store, this.scope); }
  // Orders approved before checkout_mode was recorded retain their Unity execution policy.
  get checkoutMode() { return this.scope.checkout_mode ?? (this.sharedVerification ? "sparse" as const : undefined); }
  get sharedCheckout() { return usesPlaneSharedCheckout(this.store, this.scope); }
  get leadTree() { return usesPlaneLeadTree(this.store, this.scope); }
  get sharedTree() { return this.sharedCheckout || this.leadTree; }

  assertBase(): void {
    assertPlaneManagedBase(this.store, this.scope);
  }

  hasMember(taskId: Id): boolean {
    return planeManagedMemberVersion(this.store, taskId) === this.planHash;
  }

  assertCurrentMember(taskId: Id): void {
    if (taskId !== this.rootTaskId && !this.hasMember(taskId)) {
      throw new HostError("conflict", "此任务属于旧版 工单计划，历史结果及工作树仍可查看。");
    }
  }

  recordMember(taskId: Id): void {
    this.store.db.prepare("INSERT INTO plane_bot_managed_members (task_id, job_id, plan_hash) VALUES (?, ?, ?)").run(taskId, this.scope.job_id, this.planHash);
  }

  /** Version 1 shared verification used a single worker; version 2 can share the same checkout. */
  checkWorkerCount(count: number): void {
    if (!count || !this.sharedVerification || this.sharedCheckout) return;
    const existing = this.store.db.prepare(`SELECT t.title FROM plane_bot_managed_members m JOIN tasks t ON t.id = m.task_id
      WHERE m.job_id = ? AND m.plan_hash = ? AND t.lead = 0 LIMIT 1`).get(this.scope.job_id, this.planHash) as { title: string } | undefined;
    if (existing) throw new HostError("conflict", `此 Unity 工单已有执行卡「${existing.title}」。请在原卡继续复现、修复或返工，复用同一棵工作树。`);
    if (count > 1) throw new HostError("conflict", "此 Unity 工单只使用一张执行卡。请把复现、修复和验证步骤放进同一张卡。");
  }
}
