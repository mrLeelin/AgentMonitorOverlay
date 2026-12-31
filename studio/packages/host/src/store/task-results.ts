import { checkingDelivery, reopenedCompletion, type Id, type TaskResult } from "@amo-studio/protocol";
import type { Store } from "./store.js";

export const RESULTS_KEY = "task-results:";

// Row identity, unlike updatedAt, distinguishes two writes in the same millisecond and also changes on rollback.
const histories = new WeakMap<NonNullable<ReturnType<Store["cachedKv"]>>, TaskResult[]>();

// Readers may annotate their local results. Copy JSON containers, sharing only immutable primitives (notably long reports).
function copyEvidence<T>(value: T): T {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(copyEvidence) as T;
  const copy = { ...value };
  for (const key of Object.keys(copy) as (keyof T)[]) {
    if (typeof copy[key] === "object") copy[key] = copyEvidence(copy[key]);
  }
  return copy;
}

/** Only persisted data is shared. Authority, acceptance and dependency freshness are evaluated on every read. */
function storedResults(store: Store, taskId: Id): TaskResult[] {
  const row = store.cachedKv(RESULTS_KEY + taskId);
  if (!row) return [];
  let results = histories.get(row);
  if (!results) {
    results = JSON.parse(row.value) as TaskResult[];
    histories.set(row, results);
  }
  return results;
}

export function taskResults(store: Store, taskId: Id): TaskResult[] {
  return copyEvidence(storedResults(store, taskId));
}

/** Extract only immutable scalar fields. Reading an inbox must not clone every worktree, review and check detail. */
export function deliveryRows(store: Store, taskId: Id) {
  const reports = storedResults(store, taskId).filter(r => r.taskId === taskId && !r.managerTaskId);
  return reports.map((r, index) => {
    const checks = r.planeBotVerification?.acceptanceChecks ?? r.acceptanceChecks ?? [];
    const source = r.submissionBasis ?? r.autoFinish;
    const tree = r.worktrees?.find(t => t.taskId === taskId && t.sessionId === r.sessionId);
    return {
      id: r.id, taskId, sessionId: r.sessionId, createdAt: r.createdAt, state: r.state,
      ...(r.botDelivery && { botDelivery: { ...r.botDelivery } }),
      workspaceId: tree?.workspaceId ?? source?.workspaceId, cwd: tree?.cwd, turnItemId: source?.turnItemId,
      version: index + 1, latest: index === reports.length - 1, withdrawn: r.withdrawn,
      reopened: r.reopened || reopenedCompletion(r) ? true as const : undefined,
      checking: checkingDelivery(r) ? true as const : undefined,
      botId: r.submittedByBotId ?? r.submittedByLead?.botId,
      botName: r.submittedByLead?.name ?? r.participatingBots?.find(bot => bot.id === r.submittedByBotId)?.name,
      verified: checks.filter(c => c.status === "verified" && c.detail?.trim()).length, total: checks.length,
      summary: r.summary.length > 480 ? r.summary.slice(0, 480) + "…" : r.summary,
    };
  });
}
