import type { RoleSubject } from "./role.js";
import type { Store } from "../store/store.js";
import { AUTO_ASSISTANT_PREFIX, TASK_EXECUTOR_PREFIX } from "../store/kv-keys.js";
import { isWorkOrderTask } from "../store/work-order.js";
import { taskExecutionPermission } from "../store/task-execution-permission.js";

export function isAutoAssistant(store: Store, sessionId: string): boolean {
  return !!store.getKv(AUTO_ASSISTANT_PREFIX + sessionId);
}

/** Role eligibility only. The actual dispatch also checks the active user input and the current setting. */
export function canAutoDelegate(store: Store, session: RoleSubject): boolean {
  if (session.kind !== "main" || !session.taskId || session.startedBy || session.runtime === "remote") return false;
  const task = store.getTask(session.taskId);
  return !!task && !task.archivedAt && !task.lead && !task.managerTaskId && !task.botId && !task.holderBot && !task.remote &&
    session.workspaceId === task.workspaceId && !store.getKv(TASK_EXECUTOR_PREFIX + task.id) &&
    !taskExecutionPermission(store, task.id) && !isWorkOrderTask(store, task.id);
}
