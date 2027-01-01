import type { PlaneBotJob, Workspace } from "@amo-studio/protocol";
import { useLayoutEffect, useRef, useState } from "react";
import { IconChevronRight } from "../chat/icons.js";
import { call, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { planeBotNeedsAttention } from "./planeBotAttention.js";
import { PlaneJobActivity } from "./PlaneJobActivity.js";
import { PlaneBotCanvasLink, PlaneBotDeliveryCard, PlaneBotWritebackHistory, PlaneReworkRetry, planeBotCheckChanged, planeBotStatus } from "./PlaneBot.js";

function jobKey(job: PlaneBotJob) { return job.jobId ?? `item:${job.itemId}:${job.taskId ?? job.botSessionId ?? ""}`; }

function scrollContainer(row: HTMLElement): Element | null {
  for (let parent = row.parentElement; parent; parent = parent.parentElement) {
    if (/^(auto|scroll)$/.test(getComputedStyle(parent).overflowY)) return parent;
  }
  return document.scrollingElement;
}

export function usePlaneJobs(link: HostLink, botId: string, enabled = true) {
  const [error, setError] = useState(false);
  const [jobs, setJobs, reload] = useLiveResource<PlaneBotJob[] | null>({
    load: !enabled ? null : () => call(link, "GET /api/team-board/bots/:id/jobs", { id: botId }).then((rows) => { setError(false); return rows; }),
    initial: null, reset: true, reloadDelay: 80,
    reloadOn: (event): boolean => event.type === "plane.bot.changed" || (event.type === "data.purged" && event.taskIds.length > 0)
      || (jobs ?? []).some((job) => planeBotCheckChanged(job, event)),
    onError: () => setError(true),
  }, [link, botId, enabled]);
  const visible = enabled ? (jobs ?? []).filter((job) => !!job.item) : [];
  return { jobs, visible, error, setJobs, reload };
}

function priority(job: PlaneBotJob) {
  if (job.state === "archived") return 3;
  if (planeBotNeedsAttention(job)) return 0;
  return job.state === "sent" || job.state === "reported" || job.state === "declined" ? 2 : 1;
}

export function BotJobSummary({ source, workspaces, onOpen, onSetup }: {
  source: ReturnType<typeof usePlaneJobs>; workspaces: readonly Workspace[]; onOpen(key?: string): void; onSetup(): void;
}) {
  const { jobs, visible, error, reload } = source;
  const rows = [...visible].sort((a,b) => priority(a) - priority(b)).slice(0, 3);
  return <section className="bot-bento-tile span-2 station-jobs" aria-label="团队工单">
    <div className="bot-bento-kicker"><strong>团队工单 {jobs && visible.length}</strong>
      <button type="button" className="link-btn" onClick={() => onOpen()}>查看全部 <IconChevronRight /></button>
    </div>
    {error && <p className="form-error">工单读取失败。<button type="button" className="link-btn" onClick={reload}>重试</button></p>}
    {!error && !jobs && <p className="settings-hint">正在读取工单…</p>}
    {!error && jobs && !rows.length && <div className="station-empty">暂无工单<button type="button" className="link-btn" onClick={onSetup}>接单设置</button></div>}
    {rows.map(row => {
      const project = row.project?.name ?? workspaces.find(w => w.id === row.workspaceId)?.name;
      const status = planeBotStatus(row);
      return <button type="button" className="station-job" key={jobKey(row)} data-state={row.state} data-attention={priority(row) === 0}
        title={[row.item.title, project, status].filter(Boolean).join(" · ")} onClick={() => onOpen(jobKey(row))}>
        <b>{row.item.number}</b><span><strong>{row.item.title}</strong>{project && <small>{project}</small>}</span>
        <small>{status}</small><IconChevronRight />
      </button>;
    })}
  </section>;
}

export function PlaneBotJobs({ link, botId, onOpen, showEmpty = false, initialJob, station = false, onLeave }: {
  link: HostLink; botId: string; onOpen(taskId: string, sessionId?: string, botId?: string): void;
  showEmpty?: boolean; initialJob?: string; station?: boolean; onLeave?(): void;
}) {
  const [selected, setSelected] = useState<string | null>(initialJob ?? null);
  const [filter, setFilter] = useState<"active" | "all" | "archived">(station ? "all" : "active");
  const [archivedExpanded, setArchivedExpanded] = useState(false);
  const listHeading = useRef<HTMLHeadingElement>(null);
  const detailHeading = useRef<HTMLHeadingElement>(null);
  const entry = useRef<{ row: HTMLButtonElement; scroller: Element | null; scrollTop: number } | null>(null);
  const { jobs, visible, error, setJobs, reload } = usePlaneJobs(link, botId);
  const activeJobs = visible.filter((row) => row.state !== "archived");
  const archivedJobs = visible.filter((row) => row.state === "archived");
  const hasMixedStates = activeJobs.length > 0 && archivedJobs.length > 0;
  const effectiveFilter = hasMixedStates ? filter : "all";
  const shown = effectiveFilter === "active" ? activeJobs : effectiveFilter === "archived" ? archivedJobs : visible;
  const job = selected ? visible.find((item) => jobKey(item) === selected) : undefined;
  const inDetail = !!job;
  useLayoutEffect(() => {
    const previous = entry.current;
    if (!previous) {
      if (initialJob && inDetail) detailHeading.current?.focus({ preventScroll: true });
      else if (initialJob && !selected) listHeading.current?.focus({ preventScroll: true });
      return;
    }
    if (inDetail) {
      if (previous.scroller) previous.scroller.scrollTop = 0;
      detailHeading.current?.focus({ preventScroll: true });
    } else {
      if (previous.scroller) previous.scroller.scrollTop = previous.scrollTop;
      (previous.row.isConnected ? previous.row : listHeading.current)?.focus({ preventScroll: true });
      entry.current = null;
      setSelected(null);
    }
  }, [inDetail, initialJob, selected]);
  if (!visible.length && !showEmpty) return null;
  const open = (taskId: string, sessionId?: string) => onOpen(taskId, sessionId, botId);
  const update = (updated: PlaneBotJob) => setJobs((rows) => rows?.map((row) => jobKey(row) === jobKey(updated) ? updated : row) ?? null);
  const openRow = (row: PlaneBotJob, trigger: HTMLButtonElement) => {
    const scroller = scrollContainer(trigger);
    entry.current = { row: trigger, scroller, scrollTop: scroller?.scrollTop ?? 0 };
    setSelected(jobKey(row));
  };
  const renderJobRow = (row: PlaneBotJob) => <li key={jobKey(row)}>
    <button type="button" className="plane-bot-job" aria-current={row === job ? "true" : undefined} data-state={row.state} title={`${row.item.number} · ${row.item.title}`} onClick={(event) => openRow(row, event.currentTarget)}>
      <strong>{row.item.number} · {row.item.title}</strong>
      <span className="plane-bot-job-status">{planeBotStatus(row)}</span>
      <IconChevronRight />
      <PlaneJobActivity job={row} compact />
    </button>
  </li>;
  const related = job && (job.topicId || job.botTaskId || job.taskId) ? <section className="plane-bot-job-related" aria-label="相关工作">
    <strong>相关工作</strong>
    <div className="plane-bot-card-actions">
      <PlaneBotCanvasLink job={job} onOpen={onLeave} />
      {job.botTaskId && <button type="button" className="btn-ghost small" onClick={() => open(job.botTaskId!, job.botSessionId ?? undefined)}>{job.jobId ? "打开 Bot 对话" : "查看 Bot 分析"}</button>}
      {job.taskId && <button type="button" className="btn-ghost small" onClick={() => open(job.taskId!)}>打开执行任务</button>}
    </div>
  </section> : null;
  return <section aria-label="猩球工单" data-station={station || undefined} className="settings-section plane-bot-jobs">
    <div className="plane-bot-job-list" hidden={inDetail && (!station || !!job.delivery)}>
      {initialJob && jobs && selected && !job && !error && <p className="settings-hint">这张工单已不在当前列表中。</p>}
      <header>
        <div className="plane-bot-job-title-row">
          <h2 ref={listHeading} tabIndex={-1}>猩球工单</h2>
          {!!visible.length && <span className="plane-bot-job-count">{visible.length} 张工单</span>}
          {activeJobs.length > 0 && hasMixedStates && <span className="plane-bot-job-active-pill">{activeJobs.length} {station ? "未归档" : "进行中"}</span>}
        </div>
        {hasMixedStates && <div className="plane-bot-job-filters" role="group" aria-label="筛选 猩球工单">
          <button type="button" aria-pressed={filter === "active"} onClick={() => { setSelected(null); setFilter("active"); setArchivedExpanded(false); }}>{station ? "未归档" : "进行中"} ({activeJobs.length})</button>
          <button type="button" aria-pressed={filter === "all"} onClick={() => { setSelected(null); setFilter("all"); }}>全部 ({visible.length})</button>
          <button type="button" aria-pressed={filter === "archived"} onClick={() => { setSelected(null); setFilter("archived"); }}>已归档 ({archivedJobs.length})</button>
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
      <header className="plane-bot-job-heading" data-state={job.state}>
        <div className="plane-bot-job-trail">
          <button type="button" className="plane-bot-job-back" onClick={() => setSelected(null)}><IconChevronRight />返回工单列表</button>
          <span>猩球 · {job.item.number}</span>
        </div>
        <h2 ref={detailHeading} tabIndex={-1}>{job.item.title}</h2>
        <span className="plane-bot-job-progress" role="status">{planeBotStatus(job)}</span>
      </header>
      <div className="plane-bot-job-content">
        <PlaneJobActivity job={job} />
        {error && <p className="form-error">工单更新失败。<button type="button" className="btn-ghost small" onClick={reload}>重试</button></p>}
        {job.state === "failed" && job.error && <p className="form-error">{job.error}</p>}
        {job.failureStage === "rework" && <PlaneReworkRetry key={job.jobId} link={link} job={job} onUpdate={update} />}
        {job.state === "awaiting-approval" && !job.jobId && <p className="settings-hint">到团队看板的原单上确认。</p>}
        {job.delivery ? <PlaneBotDeliveryCard key={job.delivery.resultId} link={link} job={job} onJobChange={update} onReload={reload} onOpen={open} pageActions={<>{related}</>} /> : related}
        <PlaneBotWritebackHistory job={job} />
      </div>
    </article>}
  </section>;
}
