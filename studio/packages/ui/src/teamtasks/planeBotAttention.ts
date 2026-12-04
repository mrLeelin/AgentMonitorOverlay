import type { PlaneBotArchiveReason, PlaneBotAttention } from "@amo-studio/protocol";
import { useEffect } from "react";
import { call, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";

export function usePlaneBotAttention(link: HostLink | null) {
  const [jobs, , reload] = useLiveResource<PlaneBotAttention[]>({
    load: () => link ? call(link, "GET /api/team-board/plane/bot-attention") : Promise.resolve([]),
    initial: [], reset: true, reloadDelay: 80,
    reloadOn: (event) => event.type === "plane.bot.changed" || event.type === "data.purged" || event.type === "bots.changed",
  }, [link]);
  const trackPlane = jobs.some((job) => job.requesterReview === "waiting" || (job.manualIntake && job.rootTaskId));
  useEffect(() => {
    if (!link || !trackPlane) return;
    // Plane comments and state changes originate outside Studio.
    const timer = setInterval(reload, 30_000);
    return () => clearInterval(timer);
  }, [link, trackPlane, reload]);
  return jobs;
}

type ArchiveState = Pick<PlaneBotAttention, "state" | "requesterReview" | "archiveReason">;

export function planeBotArchiveReason(job: ArchiveState): PlaneBotArchiveReason | undefined {
  return job.archiveReason ?? (job.state === "sent" && job.requesterReview === "confirmed" ? "requester-confirmed" : undefined);
}

export function planeBotNeedsReplan(job: Pick<PlaneBotAttention, "manualIntake" | "rootTaskId" | "baseDrift">): boolean {
  return !!(job.manualIntake && job.rootTaskId && job.baseDrift);
}

export function planeBotNeedsAttention(job: ArchiveState & Pick<PlaneBotAttention, "manualIntake" | "rootTaskId" | "baseDrift" | "awaitingRequester">): boolean {
  return job.state === "awaiting-approval" || (job.state === "awaiting-user" && !job.awaitingRequester) || job.state === "review" || job.state === "failed"
    || planeBotNeedsReplan(job) || !!planeBotArchiveReason(job);
}

export function planeBotTaskIds(jobs: readonly PlaneBotAttention[]) {
  return new Set(jobs.flatMap((job) => [job.rootTaskId ?? job.taskId, ...(job.requestTaskIds ?? [])]));
}
