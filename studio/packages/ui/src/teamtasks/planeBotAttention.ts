import { workbenchEntries, type EntrySettings } from "../shell/entries.js";
import type { PlaneBotArchiveReason, PlaneBotAttention } from "@amo-studio/protocol";
import { useEffect, useRef } from "react";
import { dismissToast, showToast } from "../lib/toast.js";
import { call, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";

export function orderAttentionEnabled(settings: EntrySettings | null) {
  return workbenchEntries(settings).orderAttention;
}

export function useWorkOrderAttention(source: HostLink | null, settings: EntrySettings | null) {
  const link = orderAttentionEnabled(settings) ? source : null;
  const [jobs, , reload] = useLiveResource<PlaneBotAttention[]>({
    load: link ? () => call(link, "GET /api/team-board/bot-attention") : null,
    initial: [], reset: true, reloadDelay: 80, reloadStrategy: "throttle",
    reloadOn: (event) => event.type === "plane.bot.changed" || event.type === "data.purged" || event.type === "bots.changed"
      || event.type === "profiles.updated" || event.type === "workspace.upserted" || event.type === "workspace.removed",
  }, [link?.url, link?.token]);
  const trackPlane = jobs.some((job) => job.requesterReview === "waiting" || (job.manualIntake && job.rootTaskId));
  useEffect(() => {
    if (!link || !trackPlane) return;
    // Gorilla comments and state changes originate outside Studio.
    const timer = setInterval(reload, 30_000);
    return () => clearInterval(timer);
  }, [link, trackPlane, reload]);
  const visible = link ? jobs : [];
  useUnityEnvironmentAlerts(workbenchEntries(settings).unity ? visible : []);
  return visible;
}

type ArchiveState = Pick<PlaneBotAttention, "state" | "requesterReview" | "archiveReason">;

export function planeBotArchiveReason(job: ArchiveState): PlaneBotArchiveReason | undefined {
  return job.archiveReason ?? (job.state === "sent" && job.requesterReview === "confirmed" ? "requester-confirmed" : undefined);
}

export function planeBotNeedsReplan(job: Pick<PlaneBotAttention, "manualIntake" | "rootTaskId" | "baseDrift">): boolean {
  return !!(job.manualIntake && job.rootTaskId && job.baseDrift);
}

export function unityEnvironmentHint(message: string) {
  if (message.startsWith("系统可用内存不足")) return "内存不足，Unity 编译中断。请保存工作，关闭闲置的 Unity 或其他高内存程序，等内存释放后在工单聊天中让机器人重试本版。";
  if (message.includes("测试超时")) return "Unity 验收超时。请在工单的「诊断与日志」检查内存和编译错误，处理后让机器人重试本版。";
  return "Unity 验收环境异常。请打开工单的「诊断与日志」查看原因，处理后在工单聊天中让机器人重试本版。";
}

function useUnityEnvironmentAlerts(jobs: readonly PlaneBotAttention[]) {
  const active = useRef(new Set<string>());
  useEffect(() => () => {
    for (const key of active.current) dismissToast(key);
    active.current.clear();
  }, []);
  useEffect(() => {
    const next = new Set<string>();
    for (const job of jobs) {
      if (!job.unityEnvironment || planeBotArchiveReason(job)) continue;
      const key = "unity-environment-" + job.unityEnvironment.runId;
      next.add(key);
      if (active.current.has(key)) continue;
      showToast({ key, sticky: true, error: true, text: `${job.item.number} · ${job.item.title}　${unityEnvironmentHint(job.unityEnvironment.message)}`,
        action: window.amo?.openInWorkbench ? { label: "打开工单聊天", onClick: () => void window.amo?.openInWorkbench?.({ taskId: job.botTaskId, ...(job.botSessionId ? { sessionId: job.botSessionId } : {}) }) } : undefined });
    }
    for (const key of active.current) if (!next.has(key)) dismissToast(key);
    active.current = next;
  }, [jobs]);
}

type AttentionJob = ArchiveState & Pick<PlaneBotAttention, "manualIntake" | "rootTaskId" | "baseDrift" | "systemPauseReason" | "awaitingRequester" | "failureStage" | "unityEnvironment">;

export function planeBotAttentionWord(job: AttentionJob) {
  if (planeBotArchiveReason(job)) return "待归档";
  if (job.unityEnvironment) return "验收环境异常";
  if (job.state === "paused" && job.systemPauseReason) return "已暂停";
  if (planeBotNeedsReplan(job)) return "待重新分析";
  if (job.state === "awaiting-approval") return "待确认";
  if (job.state === "awaiting-user" && !job.awaitingRequester) return "待答复";
  if (job.state === "review") return "待验收";
  if (job.state === "failed") return job.failureStage === "rework" ? "返工暂停" : job.failureStage === "writeback" ? "回写失败" : "失败";
  return undefined;
}

export function planeBotNeedsAttention(job: AttentionJob): boolean {
  return !!planeBotAttentionWord(job);
}

export function planeBotTaskIds(jobs: readonly PlaneBotAttention[]) {
  return new Set(jobs.flatMap((job) => [job.rootTaskId ?? job.taskId, ...(job.requestTaskIds ?? [])]));
}
