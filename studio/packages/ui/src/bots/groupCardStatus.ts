import type { GroupWorkCard } from "@amo-studio/protocol";

export function groupCardStatus({ ownerId, work, steps = [] }: GroupWorkCard) {
  const owners = new Set([ownerId ?? work.ownerId, ...steps.map(s => s.ownerId)].filter(Boolean));
  const shared = owners.size > 1;
  const compact = !shared && steps.length === 1;
  const single = compact ? steps[0] : undefined;
  const running = steps.filter(s => s.activity === "running");
  // A child can still run while the lead is paused or waiting for a decision.
  const passive = work.activity === "idle" || work.activity === "pending" || work.activity === "waiting" && work.status === "等待进展" ||
    work.status === "带队中" && !work.live;
  const alert = steps.find(s => s.status === "等你处理" || s.status === "等你决定") ??
    steps.find(s => s.activity === "error" || s.activity === "returned");
  const focus = passive && (alert || running[0] || steps.find(s => s.activity === "review" || s.activity === "waiting") ||
    steps.find(s => s.activity === "pending"));
  const activity = focus ? focus.activity : work.activity;
  const status = activity === "running" && (focus || work.live || work.runningSince) ? shared ? "协作中" : "执行中" : focus ? focus.status : work.status;
  const live = single?.live ?? work.live;
  const since = running.length === 1 ? running[0]?.live?.startedAt : !running.length ? work.live?.startedAt ?? work.runningSince : undefined;
  return { activity, status, shared, count: owners.size, single, live, since };
}
