import type { PlaneBotJob } from "@amo-studio/protocol";
import { useLayoutEffect, useRef, useState } from "react";
import { IconChevronRight } from "../chat/icons.js";
import { call, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { PlaneBotCanvasLink, PlaneBotDeliveryCard, PlaneBotWritebackHistory, planeBotCheckChanged, planeBotStatus } from "./PlaneBot.js";

function jobKey(job: PlaneBotJob) { return job.jobId ?? `item:${job.itemId}:${job.taskId ?? job.botSessionId ?? ""}`; }

function scrollContainer(row: HTMLElement): Element | null {
  for (let parent = row.parentElement; parent; parent = parent.parentElement) {
    if (/^(auto|scroll)$/.test(getComputedStyle(parent).overflowY)) return parent;
  }
  return document.scrollingElement;
}

export function PlaneBotJobs({ link, botId, onOpen, showEmpty = false }: { link: HostLink; botId: string; onOpen(taskId: string, sessionId?: string, botId?: string): void; showEmpty?: boolean }) {
  const [error, setError] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [filter, setFilter] = useState<"active" | "all" | "archived">("active");
  const [archivedExpanded, setArchivedExpanded] = useState(false);
  const listHeading = useRef<HTMLHeadingElement>(null);
  const detailHeading = useRef<HTMLHeadingElement>(null);
  const entry = useRef<{ row: HTMLButtonElement; scroller: Element | null; scrollTop: number } | null>(null);
  const [jobs, setJobs, reload] = useLiveResource<PlaneBotJob[] | null>({
    load: () => call(link, "GET /api/team-board/plane/bots/:id/jobs", { id: botId }).then((rows) => { setError(false); return rows; }),
    initial: null, reset: true, reloadDelay: 80,
    reloadOn: (event): boolean => event.type === "plane.bot.changed" || (event.type === "data.purged" && event.taskIds.length > 0)
      || (jobs ?? []).some((job) => planeBotCheckChanged(job, event)),
    onError: () => setError(true),
  }, [link, botId]);
  const visible = (jobs ?? []).filter((job) => !!job.item);
  const activeJobs = visible.filter((row) => row.state !== "archived");
  const archivedJobs = visible.filter((row) => row.state === "archived");
  const hasMixedStates = activeJobs.length > 0 && archivedJobs.length > 0;
  const effectiveFilter = hasMixedStates ? filter : "all";
  const shown = effectiveFilter === "active" ? activeJobs : effectiveFilter === "archived" ? archivedJobs : visible;
  const job = selected ? visible.find((item) => jobKey(item) === selected) : undefined;
  const inDetail = !!job;
  useLayoutEffect(() => {
    const previous = entry.current;
    if (!previous) return;
    if (inDetail) {
      if (previous.scroller) previous.scroller.scrollTop = 0;
      detailHeading.current?.focus({ preventScroll: true });
    } else {
      if (previous.scroller) previous.scroller.scrollTop = previous.scrollTop;
      (previous.row.isConnected ? previous.row : listHeading.current)?.focus({ preventScroll: true });
      entry.current = null;
      setSelected(null);
    }
  }, [inDetail]);
  if (!visible.length && !showEmpty) return null;
  const open = (taskId: string, sessionId?: string) => onOpen(taskId, sessionId, botId);
  const update = (updated: PlaneBotJob) => setJobs((rows) => rows?.map((row) => jobKey(row) === jobKey(updated) ? updated : row) ?? null);
  const openRow = (row: PlaneBotJob, trigger: HTMLButtonElement) => {
    const scroller = scrollContainer(trigger);
    entry.current = { row: trigger, scroller, scrollTop: scroller?.scrollTop ?? 0 };
    setSelected(jobKey(row));
  };
  const renderJobRow = (row: PlaneBotJob) => <li key={jobKey(row)}>
    <button type="button" className="plane-bot-job" data-state={row.state} title={`${row.item.number} · ${row.item.title}`} onClick={(event) => openRow(row, event.currentTarget)}>
      <strong>{row.item.number} · {row.item.title}</strong>
      <span className="plane-bot-job-status">{planeBotStatus(row)}</span>
      <IconChevronRight />
    </button>
  </li>;
  const related = job && (job.topicId || job.botTaskId || job.taskId) ? <section className="plane-bot-job-related" aria-label="相关工作">
    <strong>相关工作</strong>
    <div className="plane-bot-card-actions">
      <PlaneBotCanvasLink job={job} />
      {job.botTaskId && <button type="button" className="btn-ghost small" onClick={() => open(job.botTaskId!, job.botSessionId ?? undefined)}>{job.jobId ? "打开 Bot 对话" : "查看 Bot 分析"}</button>}
      {job.taskId && <button type="button" className="btn-ghost small" onClick={() => open(job.taskId!)}>打开执行任务</button>}
    </div>
  </section> : null;
  return <section aria-label="Plane 工单" className="settings-section plane-bot-jobs">
    <div className="plane-bot-job-list" hidden={inDetail}>
      <header>
        <div className="plane-bot-job-title-row">
          <h2 ref={listHeading} tabIndex={-1}>Plane 工单</h2>
          {!!visible.length && <span className="plane-bot-job-count">{visible.length} 张工单</span>}
          {activeJobs.length > 0 && hasMixedStates && <span className="plane-bot-job-active-pill">{activeJobs.length} 进行中</span>}
        </div>
        {hasMixedStates && <div className="plane-bot-job-filters" role="group" aria-label="筛选 Plane 工单">
          <button type="button" aria-pressed={filter === "active"} onClick={() => { setFilter("active"); setArchivedExpanded(false); }}>进行中 ({activeJobs.length})</button>
          <button type="button" aria-pressed={filter === "all"} onClick={() => setFilter("all")}>全部 ({visible.length})</button>
          <button type="button" aria-pressed={filter === "archived"} onClick={() => setFilter("archived")}>已归档 ({archivedJobs.length})</button>
        </div>}
      </header>
      {error && <p className="form-error">工单加载失败。<button type="button" className="btn-ghost small" onClick={reload}>重试</button></p>}
      {!error && !jobs && <p className="settings-hint" role="status">正在加载工单…</p>}
      {!error && jobs && !visible.length && <p className="settings-hint">这个机器人还没有接手工单。</p>}
      {!!shown.length && <ul>{shown.map(renderJobRow)}</ul>}
      {hasMixedStates && effectiveFilter === "active" && <>
        <button type="button" className="plane-bot-archived-toggle" aria-expanded={archivedExpanded} onClick={() => setArchivedExpanded((open) => !open)}>
          <span>已归档工单（{archivedJobs.length} 张）</span>
          <span>{archivedExpanded ? "收起归档" : "展开查看"}</span>
        </button>
        {archivedExpanded && <ul className="plane-bot-archived-list">{archivedJobs.map(renderJobRow)}</ul>}
      </>}
    </div>
    {job && <article className="plane-bot-job-page">
      <button type="button" className="btn-ghost small plane-bot-job-back" onClick={() => setSelected(null)}><IconChevronRight />返回工单列表</button>
      <header className="plane-bot-job-heading" data-state={job.state}>
        <h2 ref={detailHeading} tabIndex={-1}>{job.item.title}</h2>
        <div><span className="plane-bot-job-status">Plane · {job.item.number}</span><span className="plane-bot-job-status" role="status">{planeBotStatus(job)}</span></div>
      </header>
      <div className="plane-bot-job-content">
        {error && <p className="form-error">工单更新失败。<button type="button" className="btn-ghost small" onClick={reload}>重试</button></p>}
        {job.state === "failed" && job.error && <p className="form-error">{job.error}</p>}
        {job.state === "awaiting-approval" && !job.jobId && <p className="settings-hint">到团队看板的原单上确认。</p>}
        {job.delivery ? <PlaneBotDeliveryCard key={job.delivery.resultId} link={link} job={job} onJobChange={update} onReload={reload} onOpen={open} pageActions={<>{related}</>} /> : related}
        <PlaneBotWritebackHistory job={job} />
      </div>
    </article>}
  </section>;
}
