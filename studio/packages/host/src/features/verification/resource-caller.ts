import { relative } from "node:path";
import { isCommon, type Id } from "@amo-studio/protocol";
import type { Store } from "../../store/store.js";
import { isManagedPeer, taskExecutionPermission } from "../../store/task-execution-permission.js";
import { orderDirectory } from "../../store/work-order.js";

/** Only coordinate direct use of the original project. Isolated candidate verification runs separately. */
export function resourceCaller(store: Store, sessionId: Id) {
  const session = store.getSession(sessionId);
  const task = session?.taskId && store.getTask(session.taskId);
  if (!session || !task || session.kind !== "main" || session.writer !== "workbench" || session.runtime === "remote" ||
      session.botLeadTerm || session.archivedAt || session.holderRetired || task.holderSwitch || task.lead || task.archivedAt ||
      task.column === "done" || task.remote || session.workspaceId !== task.workspaceId || isManagedPeer(store, session) ||
      session.options.permission === "plan" || session.options.permission === "read-only" ||
      taskExecutionPermission(store, task.id) === "read-only") return;
  const workspace = store.getWorkspace(task.workspaceId);
  if (!workspace || workspace.archivedAt || isCommon(workspace) || (session.cwd && relative(workspace.path, session.cwd)) ||
      (task.topicId && store.getTopic(task.topicId)?.archivedAt !== null)) return;
  const { order, isolated } = orderDirectory(store, task.id);
  if (isolated || (order && order.originalDirectory === undefined)) return;
  const manager = task.managerTaskId && store.getTask(task.managerTaskId);
  if (task.managerTaskId && (!manager || !manager.lead || manager.archivedAt)) return;
  return { session, task, path: workspace.path, assignment: JSON.stringify([workspace.id, workspace.path, task.id, task.managerTaskId, task.holderGeneration, task.topicId]) };
}
