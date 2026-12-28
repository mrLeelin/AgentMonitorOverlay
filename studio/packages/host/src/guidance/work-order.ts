import type { Session } from "@amo-studio/protocol";
import type { Store } from "../store/store.js";
import { isManagedPeer } from "../store/task-execution-permission.js";
import { readTaskCheckoutMode } from "../store/task-worktree.js";
import { workOrder, type WorkOrder } from "../store/work-order.js";
import { worktreeGuide } from "../core/verification-guides.js";
import { SHARED_UNITY_WORKER_INSTRUCTION } from "./unity.js";

export function gitGuidance(order: WorkOrder | undefined): string {
  if (order?.originalDirectory !== undefined) return "原目录工单不暂存、不提交，不调用 task_git。保留现场，交付实际改动和验证证据。";
  return "通知和询问回合不操作 Git。仅在工作或重开回合用 task_git 按清单暂存本卡文件。" +
    (order ? "工单独立工作树只暂存，由交付流程生成版本。" : "用户明确要求本地提交时才用 commit。");
}

export const SPARSE_READ_GUIDANCE = "可用 task_worktree_search 查找未检出路径，用 task_worktree_preview 预览追加范围。";

export function sharedDispatchGuidance(sparse: boolean): string {
  return sparse
    ? "本项目按需检出。" + SPARSE_READ_GUIDANCE + "派工时只在执行卡要用还没检出的路径时，在任务条目填 requiredPaths（项目相对文件或目录），省略 execution。Host 在同一棵树上补齐文件，写入范围仍以 ownedPaths 为准"
    : "派工时省略 execution";
}

const sparseWorker = "当前工作树按需检出。" + SPARSE_READ_GUIDANCE + "需要补齐文件时用 task_worktree_add_paths，传 paths（项目相对路径）或 groups（项目文件组）。保留现有改动和检出规则。";

/** Bot personas and restored threads may have skipped the role card. Retain the scope even if already present. */
export function workerGuidance(store: Store, session: Pick<Session, "taskId" | "startedBy">, existing?: string) {
  const { taskId } = session;
  if (!taskId || isManagedPeer(store, session) || store.getTask(taskId)?.lead) return;
  const unity = worktreeGuide(store, "unity-editor") && workOrder(store, taskId)?.sharedVerification;
  const instructions = [
    readTaskCheckoutMode(store, taskId) === "sparse" ? sparseWorker : "",
    unity ? SHARED_UNITY_WORKER_INSTRUCTION : "",
  ].filter(Boolean);
  if (!instructions.length) return;
  return { text: instructions.filter(line => !existing?.includes(line)).join("\n") };
}
