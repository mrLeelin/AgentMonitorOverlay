import type { ResourceQueueEntry, ResourceWaitReason, UnityAcceptanceSource, UnityConsoleRun } from "@amo-studio/protocol";
import type { Store } from "../../store/store.js";
import { isOrderOwnedTask } from "../../store/work-order-identity.js";
import type { unityRoute } from "./acceptance-settings.js";
import type { EditorUsage } from "../verification/editor-usage.js";
import { editorResourceId } from "../verification/editor-usage.js";
import { STAGE_LABEL } from "./editmode/policy.js";

export type ForegroundRoute = ReturnType<typeof unityRoute>;
type Observation = EditorUsage & { unity?: { id?: string; source: UnityAcceptanceSource; operation: "inspect" | "compile" | "editmode" } };
type Active = Pick<Observation, "sessionId" | "queuedAt" | "progress"> & {
  attemptId?: string; project: string; acceptance?: ForegroundRoute; purpose?: "inspect" | "compile"; testMethod?: string;
};
const waits: Record<ResourceWaitReason, string> = {
  occupied: "等待其他任务交还", reserved: "等待已有排位", checking: "检查原工程状态", playing: "等待退出播放或暂停", unsaved: "等待处理未保存内容",
  compiling: "等待编译完成", refreshing: "等待刷新完成", claimable: "等待重新申请", offered: "等待领取", unknown: "等待原工程",
};
const interrupted = { timeout: "领取超时", undelivered: "通知未送达", invalidated: "使用权失效", cancel: "已取消" };

function history(store: Store): Observation[] {
  try {
    const rows = JSON.parse(store.getKv("editor-usage.v1")?.value ?? "[]");
    return Array.isArray(rows) ? rows.filter(entry => entry?.provider === "unity-editor" && typeof entry.taskId === "string" &&
      Number.isFinite(entry.endedAt)).slice(-50).reverse() : [];
  } catch { return []; }
}

/** Project the existing queue and its bounded usage log. Never infer a formal pass from a normal release. */
export function foregroundRuns(store: Store, entries: ResourceQueueEntry[], tickets: Active[]): UnityConsoleRun[] {
  const live = new Map(tickets.map(t => [t.sessionId + "/" + editorResourceId(t.project), t]));
  const source = (taskId: string) => isOrderOwnedTask(store, taskId) ? "team" : "personal";
  const runs: UnityConsoleRun[] = [];
  for (const entry of entries) {
    const { taskId, state, operation } = entry;
    if (state === "failed") continue; // Termination is recorded in the usage log below.
    const t = live.get(entry.sessionId + "/" + entry.resourceId);
    if (!t) continue;
    const acquired = state === "acquired";
    const progress = t.progress ? STAGE_LABEL[t.progress.stage] : undefined;
    const stage = acquired ? progress ?? (operation === "compile" ? "原工程编译" : operation === "inspect" ? "原工程核查" : "原工程 EditMode")
      : state === "offered" ? waits.offered : waits[entry.waitReason ?? "unknown"];
    runs.push({
      id: t.attemptId ?? entry.sessionId + "/" + entry.resourceId, taskId, item: entry.taskTitle, source: t.acceptance?.source ?? source(taskId),
      requested: "foreground", actual: "foreground", stage, state: acquired ? "opening" : "queued", editor: "", commit: "",
      project: t.project, mode: t.testMethod ? "editmode" : t.purpose === "compile" ? "compile" : undefined, method: t.testMethod,
      queuedAt: t.queuedAt ?? entry.since, startedAt: acquired ? entry.since : undefined,
    });
  }
  runs.sort((a, b) => Number(b.state === "opening") - Number(a.state === "opening"));
  for (const row of history(store)) {
    const { unity, taskId, endReason, check } = row;
    const task = store.getTask(taskId);
    if (!task) continue;
    const outcome = check?.retestOutcome ?? check?.outcome;
    const stage = endReason !== "release" ? interrupted[endReason]
      : outcome === "passed" ? "已回报 EditMode 通过" : outcome === "failed" ? "EditMode 失败"
      : outcome === "blocked" ? "现场受阻" : outcome === "retryable" ? "未核实结果" : "已交还原工程";
    runs.push({
      id: unity?.id ?? row.sessionId + "/" + row.resourceId + "/" + row.endedAt, taskId, item: task.title, source: unity?.source ?? source(taskId),
      requested: "foreground", actual: "foreground", editor: "", commit: "", stage, canceled: endReason === "cancel",
      mode: unity?.operation === "inspect" ? undefined : unity?.operation, queuedAt: row.queuedAt, startedAt: row.acquiredAt, finishedAt: row.endedAt,
      state: endReason === "release" && (!outcome || outcome === "passed") ? "ready" : "failed",
      message: "原工程占用记录，仅说明本次现场操作，不能替代正式候选的验收证据。",
    });
  }
  return runs;
}
