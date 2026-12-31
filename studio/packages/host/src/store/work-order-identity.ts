import { gorillaProjectFromSource, planeTicketChatId, planeTicketChatJobId, type Id, type ResponsibilityEntry, type Session } from "@amo-studio/protocol";
import type { Store } from "./store.js";

// Keep historical worker and ticket chat identities independent from live platform services.
const PLANE_SELF_TEST_KEY = "plane-bot.self-test:";
export function isolatedOrderTask(store: Store, taskId: Id | null): { rootTaskId: Id; cwd: string } | undefined {
  const record = taskId ? store.getKv(PLANE_SELF_TEST_KEY + taskId) : undefined;
  return record ? JSON.parse(record.value) : undefined;
}
export const isolatedOrderOwner = (store: Store, taskId: Id | null) => isolatedOrderTask(store, taskId)?.rootTaskId;
export const registerIsolatedOrderTask = (store: Store, taskId: Id, rootTaskId: Id, cwd: string) => store.setKv(PLANE_SELF_TEST_KEY + taskId, JSON.stringify({ rootTaskId, cwd }));

export function orderWorkerWorkspaceId(store: Store, taskId: Id): Id | undefined {
  const job = store.db.prepare("SELECT workspace_id FROM plane_bot_jobs WHERE task_id = ?").get(taskId) as { workspace_id: Id } | undefined;
  return job?.workspace_id;
}

export const ORDER_CHAT_INSTRUCTION = "plane-ticket-instruction:";

/** Only the current assignee's dedicated chat, never an execution session or a chat left behind by a transfer. */
export function currentOrderChat(store: Store, session: Session, botId: Id): boolean {
  const jobId = planeTicketChatJobId(session.id);
  return !!jobId && !session.cwd && !!store.db.prepare(`SELECT 1 FROM plane_bot_jobs j JOIN tasks t ON t.id = j.root_task_id
    WHERE j.id = ? AND j.bot_id = ? AND j.workspace_id = ? AND j.manual_intake = 1
      AND j.archived_at IS NULL AND j.declined_at IS NULL AND j.approved_at IS NOT NULL
      AND t.workspace_id = j.workspace_id AND t.archived_at IS NULL AND t.column_name <> 'done'`)
    .get(jobId, botId, session.workspaceId);
}

/** Intake is authoritative even before a plan is approved. A personal assignment must never supersede an order. */
export function orderContacts(store: Store) {
  const entries = new Map<Id, ResponsibilityEntry>();
  for (const row of store.db.prepare("SELECT id,item_id,source,root_task_id,task_id FROM plane_bot_jobs WHERE root_task_id IS NOT NULL OR task_id IS NOT NULL").all()) {
    const order: ResponsibilityEntry = { kind: "order", id: String(row.id), itemId: String(row.item_id), projectId: gorillaProjectFromSource(String(row.source)) ?? undefined };
    if (row.root_task_id) entries.set(String(row.root_task_id), order);
    if (row.task_id) entries.set(String(row.task_id), order);
  }
  return entries;
}

/** The ticket chat lives on the Bot's own task, outside the execution topic. */
export function orderChatForRoot(store: Store, taskId: Id): Session | undefined {
  const job = store.db.prepare("SELECT id FROM plane_bot_jobs WHERE root_task_id = ? AND manual_intake = 1 AND archived_at IS NULL")
    .get(taskId) as { id: Id } | undefined;
  return job && store.getSession(planeTicketChatId(job.id));
}

export function isOrderWorker(store: Store, taskId: Id): boolean {
  return orderWorkerWorkspaceId(store, taskId) !== undefined;
}

export function inOrderWorktree(session: Session | undefined, taskId: Id, workspaceId: Id): session is Session & { cwd: string } {
  return !!session?.cwd && session.taskId === taskId && session.workspaceId === workspaceId;
}

/** A new main session on the same task takes the worker's checkout, even if its original chat was archived. */
export function orderWorkerSession(store: Store, taskId: Id, workspaceId: Id) {
  return store.listSessions({ taskId }).find((session) => session.kind === "main" && !session.parentId && inOrderWorktree(session, taskId, workspaceId));
}

export function isOrderSession(store: Store, id: Id): boolean {
  if (planeTicketChatJobId(id)) return true;
  return isOrderOwnedTask(store, store.getSession(id)?.taskId);
}

/** A queued message or a persisted checkout can outlive approval and even the active manager. */
export function isOrderOwnedTask(store: Store, taskId?: Id | null): boolean {
  if (!taskId) return false;
  return !!isolatedOrderOwner(store, taskId) || !!store.db.prepare(`WITH RECURSIVE chain(id, parent) AS (
    SELECT id, manager_task_id FROM tasks WHERE id = ?
    UNION SELECT t.id, t.manager_task_id FROM tasks t JOIN chain c ON t.id = c.parent
  ) SELECT 1 FROM chain JOIN plane_bot_jobs j ON j.root_task_id = chain.id OR j.task_id = chain.id
  UNION ALL SELECT 1 FROM plane_bot_managed_members WHERE task_id = ? LIMIT 1`).get(taskId, taskId);
}
