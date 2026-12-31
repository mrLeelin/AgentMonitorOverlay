import { useMovableRef } from "../lib/dialogMove.js";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Id, Session } from "@amo-studio/protocol";
import { BotAvatar } from "../bots/BotAvatar.js";
import { IconChevronDown, IconChevronRight } from "../chat/icons.js";
import { needsPerson, SESSION_LOOK } from "../lib/status.js";
import { executionHolder } from "./holder.js";
import type { RootDeliveryHook } from "./RootDeliveryReview.js";
import { deliveryChildRows, resultChecks } from "./rootDeliveryReviewState.js";
import "./lead-progress.css";

/** A live view of the explicit tree. Only a current, reviewed delivery can advance the counter. */
export function leadProgressRows(delivery: RootDeliveryHook, sessions: readonly Session[], waiting: Record<Id, Id[]> | null) {
  const active = new Map<Id, Session>();
  for (const s of sessions) {
    if (s.taskId && !s.archivedAt && s.kind === "main" && !s.parentId && !s.startedBy && !s.holderRetired && s.writer !== "archived" && !active.has(s.taskId)) active.set(s.taskId, s);
  }
  const stale = new Set(delivery.workflow.staleResultIds);
  const questions = new Map(delivery.workflow.decisions.map(d => [d.taskId, d]));
  return deliveryChildRows(delivery).map(({ task, result, blocker }) => {
    const session = active.get(task.id);
    const state = session?.status;
    const progress = delivery.workflow.runningProgress?.[task.id];
    const current = result && !result.withdrawn && result.managerTaskId === task.managerTaskId ? result : null;
    const accepted = !blocker && current?.reviewedBy === "manager";
    const returned = current?.state === "returned" && current.reviewedBy === "manager" && !current.reopened;
    const question = questions.get(task.id);
    const live = session?.status === "running" && task.column === "doing" && progress && progress.sessionId === session.id && (!current || progress.at >= current.updatedAt) ? progress : null;
    const submitted = current?.state === "submitted" && task.column === "review" && !stale.has(current.id);
    const issue = submitted ? delivery.workflow.checkBlockers?.[current.id] : undefined;
    const running = task.column === "doing" && state === "running";
    const problem = state === "error" || state === "interrupted" || needsPerson(state ?? null);
    const label = question ? "待主控决定" : accepted ? "已验收" : issue ? "验收受阻" : submitted ? "待主控验收"
      : state && problem ? SESSION_LOOK[state].label
      : running ? returned ? "执行中 · 上版退回" : "执行中 · 未交付"
      : returned ? "已退回" : current?.reopened ? "已重开" : current ? "待复核"
      : waiting?.[task.id]?.length ? "等待前置" : task.column === "todo" ? "待开始" : "未交付";
    const text = question?.question ?? issue ?? live?.text ?? (returned ? current.review : accepted || submitted ? current?.summary : "") ?? "";
    const at = question?.createdAt ?? live?.at ?? (problem && !accepted && !submitted ? session?.updatedAt : undefined) ?? current?.updatedAt ?? task.updatedAt;
    const gaps = accepted || submitted ? resultChecks(current)?.filter(c => c.status !== "verified").length : 0;
    return { task, at, label, text, accepted, submitted, running, gaps, issue, question: !!question, review: returned && (live || question) ? current.review : undefined,
      attention: !!question || submitted || returned || problem };
  }).sort((a, b) => b.at.localeCompare(a.at));
}

export type LeadProgressRow = ReturnType<typeof leadProgressRows>[number];

export interface LeadProgressSummary {
  error: string;
  rows: LeadProgressRow[];
  total: number;
  accepted: number;
  pending: number;
  blocked: number;
  running: number;
  questions: number;
  attentionCount: number;
  awaitingSummary: boolean;
  hasLatestRootResult: boolean;
}

export function leadProgressSummary(delivery: RootDeliveryHook, sessions: readonly Session[], waiting: Record<Id, Id[]> | null): LeadProgressSummary | null {
  if (!delivery.isRoot || !delivery.childLatest.length) return null;
  if (delivery.error) {
    return { error: delivery.error, rows: [], total: delivery.childLatest.length, accepted: 0, pending: 0, blocked: 0, running: 0, questions: 0, attentionCount: 0, awaitingSummary: false, hasLatestRootResult: !!delivery.latestRootResult };
  }
  if (delivery.workflow.rootTaskId !== delivery.root?.id) return null;
  const rows = leadProgressRows(delivery, sessions, waiting);
  const accepted = rows.filter(row => row.accepted).length;
  const pending = rows.filter(row => row.submitted && !row.issue).length;
  const blocked = rows.filter(row => !!row.issue).length;
  const running = rows.filter(row => row.running).length;
  const questions = rows.filter(row => row.question).length;
  const attentionCount = rows.filter(row => !row.accepted && (!!row.issue || row.attention)).length;
  const awaitingSummary = accepted === rows.length && delivery.root.column === "doing" && !delivery.pendingReview;
  return { error: "", rows, total: rows.length, accepted, pending, blocked, running, questions, attentionCount, awaitingSummary, hasLatestRootResult: !!delivery.latestRootResult };
}

function rowTone(row: LeadProgressRow): "attention" | "ok" | "running" | "normal" {
  return row.issue || row.attention ? "attention" : row.accepted ? "ok" : row.running ? "running" : "normal";
}

function rowPriority(row: LeadProgressRow): number {
  if (row.issue) return 0;
  if (row.attention) return 1;
  if (row.running) return 2;
  return 3;
}

function SegmentedBar({ summary, className }: { summary: LeadProgressSummary; className: string }) {
  const warn = summary.blocked + summary.pending + summary.questions;
  const runningOnly = summary.rows.filter(r => !r.accepted && !r.issue && !r.attention && r.running).length;
  const rest = Math.max(0, summary.total - summary.accepted - warn - runningOnly);
  return <span className={className} aria-hidden="true">
    {summary.accepted > 0 && <span className="lp-seg-ok" style={{ flex: summary.accepted }} />}
    {runningOnly > 0 && <span className="lp-seg-run" style={{ flex: runningOnly }} />}
    {warn > 0 && <span className="lp-seg-warn" style={{ flex: warn }} />}
    {rest > 0 && <span className="lp-seg-rest" style={{ flex: rest }} />}
  </span>;
}

function StatusSummaryChips({ summary }: { summary: LeadProgressSummary }) {
  const hasAny = summary.blocked > 0 || summary.questions > 0 || summary.pending > 0 || summary.running > 0 || summary.awaitingSummary;
  if (!hasAny) return null;
  return <div className="lp-chips">
    {summary.blocked > 0 && <span className="lp-chip" data-tone="attention">{summary.blocked} 项验收受阻</span>}
    {summary.questions > 0 && <span className="lp-chip" data-tone="attention">{summary.questions} 项待决定</span>}
    {summary.pending > 0 && <span className="lp-chip" data-tone="attention">{summary.pending} 项待主控验收</span>}
    {summary.running > 0 && <span className="lp-chip" data-tone="running">{summary.running} 项执行中</span>}
    {summary.awaitingSummary && <span className="lp-chip" data-tone="attention">{summary.hasLatestRootResult ? "等待重新提交总交付" : "总交付尚未提交"}</span>}
  </div>;
}

function ProgressRowItem({ row, onOpen, compact = false }: { row: LeadProgressRow; onOpen(id: Id): void; compact?: boolean }) {
  const tone = rowTone(row);
  const holder = row.task.botLead?.kind === "appointed" ? row.task.botLead.term : executionHolder(row.task);
  return <div className="lead-progress-row" data-testid="lead-progress-row" data-tone={tone} data-blocked={row.issue ? "true" : undefined}>
    <div className="lead-progress-title">
      <span className="lp-dot" data-tone={tone} aria-hidden="true" />
      <span className="lead-progress-label" data-tone={tone}>{row.label}</span>
      {holder && <BotAvatar botId={"botId" in holder ? holder.botId : holder.id} name={holder.name} avatar={holder.avatar} size={15} />}
      <button type="button" className="link-btn" title={`打开任务 · ${row.task.title || "未命名任务"}`} onClick={() => onOpen(row.task.id)}>
        {row.task.title || "未命名任务"}
      </button>
      <time dateTime={row.at} title={new Date(row.at).toLocaleString()}>{reportTime(row.at)}</time>
    </div>
    {row.text && <p className={compact ? "lead-progress-text compact" : "lead-progress-text"} title={row.text}>{row.text}</p>}
    {row.review && <p className="lead-progress-review">退回原因 · {row.review}</p>}
    {!!row.gaps && <span className="lead-progress-gap">{row.gaps} 项检查仍需关注</span>}
  </div>;
}

function LeadProgressList({ rows, onOpen, compact = false }: { rows: readonly LeadProgressRow[]; onOpen(id: Id): void; compact?: boolean }) {
  const [showAccepted, setShowAccepted] = useState(false);
  const activeRows = rows.filter(r => !r.accepted).sort((a, b) => rowPriority(a) - rowPriority(b) || b.at.localeCompare(a.at));
  const acceptedRows = rows.filter(r => r.accepted);
  const collapseAccepted = activeRows.length > 0 && acceptedRows.length > 0;
  return <div className="lead-progress-list" aria-live="polite">
    {activeRows.map(row => <ProgressRowItem key={row.task.id} row={row} onOpen={onOpen} compact={compact} />)}
    {collapseAccepted ? (
      <div className="lead-progress-accepted-group">
        <button
          type="button"
          className="lead-progress-accepted-toggle"
          aria-expanded={showAccepted}
          data-testid="lead-progress-accepted-toggle"
          onClick={() => setShowAccepted(!showAccepted)}
        >
          {showAccepted ? <IconChevronDown /> : <IconChevronRight />}
          <span>已验收（{acceptedRows.length} 项）</span>
          <span className="lead-progress-accepted-hint">{showAccepted ? "折叠" : "展开查看"}</span>
        </button>
        {showAccepted && acceptedRows.map(row => <ProgressRowItem key={row.task.id} row={row} onOpen={onOpen} compact={compact} />)}
      </div>
    ) : acceptedRows.map(row => <ProgressRowItem key={row.task.id} row={row} onOpen={onOpen} compact={compact} />)}
  </div>;
}

/**
 * Scheme B (2026-12-27): compact progress capsule in SessionHead with an anchored popover, keeping the
 * conversation flow uncluttered while giving one-click access even when the right sidebar is folded.
 */
export function LeadProgressCapsule({
  delivery,
  sessions,
  waiting,
  sidebarOpen,
  onOpen,
  onOpenSidebar,
}: {
  delivery: RootDeliveryHook;
  sessions: readonly Session[];
  waiting: Record<Id, Id[]> | null;
  sidebarOpen: boolean;
  onOpen(id: Id): void;
  onOpenSidebar?(): void;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number; maxHeight: number }>({ left: 8, top: 48, maxHeight: 420 });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const movableRef = useMovableRef(popoverRef);
  const summary = leadProgressSummary(delivery, sessions, waiting);

  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const btn = triggerRef.current;
      if (!btn) return;
      const r = btn.getBoundingClientRect();
      const width = Math.min(440, window.innerWidth - 20);
      const top = Math.max(8, Math.round(r.bottom + 6));
      const left = Math.max(8, Math.min(Math.round(r.right - width), window.innerWidth - width - 8));
      const maxHeight = Math.max(180, Math.min(480, window.innerHeight - top - 14));
      setPos({ left, top, maxHeight });
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open, sidebarOpen]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus({ preventScroll: true });
    };
    const onDown = (e: MouseEvent) => {
      const target = e.target;
      if (!(target instanceof Node)) return;
      if (popoverRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      setOpen(false);
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("mousedown", onDown, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("mousedown", onDown, true);
    };
  }, [open]);

  if (!summary) return null;
  if (summary.error) {
    return <button type="button" className="lead-progress-capsule" data-tone="attention" data-testid="lead-progress" title={`下级进度读取失败：${summary.error}`} onClick={delivery.reload}>
      <span>下级进度失败 · 重试</span>
    </button>;
  }

  const capsuleTone = summary.blocked > 0 || summary.questions > 0 || summary.pending > 0 || summary.awaitingSummary
    ? "attention"
    : summary.running > 0 ? "running"
    : summary.accepted === summary.total ? "ok" : "normal";

  const highlight = summary.blocked > 0 ? { tone: "attention", text: `${summary.blocked} 受阻` }
    : summary.questions > 0 ? { tone: "attention", text: `${summary.questions} 待决定` }
    : summary.pending > 0 ? { tone: "attention", text: `${summary.pending} 待验收` }
    : summary.running > 0 ? { tone: "running", text: `${summary.running} 进行中` }
    : summary.awaitingSummary ? { tone: "attention", text: summary.hasLatestRootResult ? "待重提" : "待总交付" }
    : null;

  const tooltip = [
    `主控汇总 · 下级已验收 ${summary.accepted}/${summary.total}`,
    summary.running > 0 && `${summary.running} 项执行中`,
    summary.pending > 0 && `${summary.pending} 项待主控验收`,
    summary.blocked > 0 && `${summary.blocked} 项验收受阻`,
    summary.questions > 0 && `${summary.questions} 项待主控决定`,
    summary.awaitingSummary && (summary.hasLatestRootResult ? "等待重新提交总交付" : "总交付尚未提交"),
  ].filter(Boolean).join(" · ");

  return <>
    <button
      ref={triggerRef}
      type="button"
      className="lead-progress-capsule"
      data-tone={capsuleTone}
      data-testid="lead-progress"
      aria-expanded={open}
      aria-haspopup="dialog"
      aria-label={tooltip}
      title={tooltip}
      onClick={() => setOpen(!open)}
    >
      <SegmentedBar summary={summary} className="lp-seg-mini" />
      <span className="lp-capsule-count"><span className="lp-capsule-prefix">下级 </span>{summary.accepted}/{summary.total}</span>
      {highlight && <span className="lp-capsule-note" data-tone={highlight.tone}>· {highlight.text}</span>}
      <span className="lp-capsule-caret" data-open={open ? "true" : undefined} aria-hidden="true"><IconChevronDown /></span>
    </button>
    {open && createPortal(
      <section
        ref={movableRef}
        className="lead-progress-popover"
        data-testid="lead-progress-popover"
        role="dialog"
        aria-label="主控汇总"
        style={{ left: pos.left, top: pos.top, maxHeight: pos.maxHeight }}
      >
        <header className="lead-progress-popover-head">
          <div className="lead-progress-popover-title">
            <strong>主控汇总</strong>
            <span>下级已验收 {summary.accepted}/{summary.total}</span>
          </div>
          <div className="lead-progress-popover-actions">
            {!sidebarOpen && onOpenSidebar && (
              <button
                type="button"
                className="link-btn"
                onClick={() => { setOpen(false); onOpenSidebar(); }}
                data-testid="lead-progress-pin-sidebar"
              >
                在侧栏查看
              </button>
            )}
            <button type="button" className="lead-progress-close" aria-label="收起主控汇总" onClick={() => setOpen(false)}>收起</button>
          </div>
        </header>
        <div className="lead-progress-popover-meta">
          <SegmentedBar summary={summary} className="lp-seg-wide" />
          <StatusSummaryChips summary={summary} />
        </div>
        <div className="lead-progress-popover-body">
          <LeadProgressList rows={summary.rows} onOpen={(id) => { setOpen(false); onOpen(id); }} />
        </div>
      </section>,
      document.body,
    )}
  </>;
}

/**
 * Scheme B (2026-12-27): unified subordinate progress and review blocker panel inside the right sidebar's
 *「主控 / 机器人」tab, replacing the basic column-only list for root leads so progress is maintained in one place.
 */
export function LeadProgressPanel({
  delivery,
  sessions,
  waiting,
  onOpen,
}: {
  delivery: RootDeliveryHook;
  sessions: readonly Session[];
  waiting: Record<Id, Id[]> | null;
  onOpen(id: Id): void;
}) {
  const summary = leadProgressSummary(delivery, sessions, waiting);
  if (!summary) return null;
  if (summary.error) {
    return <div className="tbp-fleet lead-progress-panel" data-testid="lead-progress-panel">
      <div role="status" className="side-note">下级进度读取失败。<button type="button" className="link-btn" onClick={delivery.reload}>重试</button></div>
    </div>;
  }
  return <section className="tbp-fleet lead-progress-panel" aria-label="主控汇总" data-testid="lead-progress-panel">
    <div className="tbp-fleet-head" data-testid="task-bot-fleet">
      <span>下辖进展与验收</span>
      <strong>下级已验收 {summary.accepted}/{summary.total}</strong>
    </div>
    <SegmentedBar summary={summary} className="lp-seg-wide" />
    <StatusSummaryChips summary={summary} />
    <LeadProgressList rows={summary.rows} onOpen={onOpen} compact />
  </section>;
}

function reportTime(at: string) {
  const date = new Date(at);
  const time = date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
  return date.toDateString() === new Date().toDateString() ? time : `${date.getMonth() + 1}/${date.getDate()} ${time}`;
}
