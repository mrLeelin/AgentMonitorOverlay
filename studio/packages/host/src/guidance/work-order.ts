import type { Session } from "@amo-studio/protocol";
import type { Store } from "../store/store.js";
import { isManagedPeer } from "../store/task-execution-permission.js";
import { workOrder, type WorkOrder } from "../store/work-order.js";
import { SHARED_UNITY_WORKER_INSTRUCTION } from "./unity.js";

export function gitGuidance(order: WorkOrder | undefined): string {
  if (order?.originalDirectory !== undefined) return "原目录工单不暂存、不提交，不调用 task_git。保留现场，交付实际改动和验证证据。";
  return "通知和询问回合不操作 Git。仅在工作或重开回合用 task_git 按清单暂存本卡文件。" +
    (order ? "工单独立工作树只暂存，由交付流程生成版本。" : "用户明确要求本地提交时才用 commit。");
}

/** Bot personas and restored threads may have skipped the role card. Retain the scope even if already present. */
export function workerGuidance(store: Store, session: Pick<Session, "taskId" | "startedBy">, existing?: string) {
  const { taskId } = session;
  if (!taskId || isManagedPeer(store, session) || store.getTask(taskId)?.lead || !workOrder(store, taskId)?.sharedVerification) return;
  return { text: existing?.includes(SHARED_UNITY_WORKER_INSTRUCTION) ? "" : SHARED_UNITY_WORKER_INSTRUCTION };
}
