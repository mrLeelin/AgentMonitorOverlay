import { useEffect, useState } from "react";
import type { PlaneBotJob, PlaneWorkerActivity } from "@amo-studio/protocol";

const stages: Record<PlaneWorkerActivity["stage"], string> = {
  observe: "执行中", reminded: "已提醒执行卡", reviewed: "已提请主控复核", switching: "交接中", blocked: "交接受阻", waiting: "等待中",
};

export function PlaneJobActivity({ job, compact = false }: { job: PlaneBotJob; compact?: boolean }) {
  const activity = job.state === "executing" && job.activity;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!activity) return;
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [!!activity]);
  if (!activity) return null;
  const duration = (from: number) => {
    const minutes = Math.floor((now - from) / 60_000);
    return minutes > 0 ? minutes + " 分钟" : "不足 1 分钟";
  };
  const { workers, consecutiveFailures } = activity;
  const urgent = workers.find(w => w.stage === "blocked") ?? workers.find(w => w.stage === "switching" || w.stage === "reviewed") ?? workers.find(w => w.stage === "reminded");
  const elapsed = "开工 " + duration(Date.parse(activity.startedAt));
  const failed = consecutiveFailures > 0 ? `连续 ${consecutiveFailures} 次验收失败` : "";
  if (compact) return <span className="plane-activity-summary" data-attention={!!urgent || consecutiveFailures >= 3}>
    {[elapsed, failed, urgent && stages[urgent.stage]].filter(Boolean).join(" · ")}
  </span>;
  return <section className="plane-activity" aria-label="工单执行情况">
    <header><strong>执行情况</strong><span>{elapsed}</span>{failed && <b>{failed}</b>}</header>
    {workers.map(w => <div key={w.taskId} data-stage={w.stage}>
      <span className="plane-activity-phase">{stages[w.stage]}</span>
      <strong>{w.title}</strong>
      {w.since !== undefined && <span className="plane-activity-counts">
        {w.readOnly ? "只读任务已用 " + duration(w.since) : duration(w.since) + "内未观察到文件修改"} · 工具调用 {w.calls} 次 · 上下文压缩 {w.compactions} 次
      </span>}
    </div>)}
  </section>;
}
