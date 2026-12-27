import { useState } from "react";
import type { Id, Session } from "@amo-studio/protocol";
import { IconChevronDown, IconChevronRight } from "../chat/icons.js";
import { needsPerson, SESSION_LOOK } from "../lib/status.js";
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
    return { task, at, label, text, accepted, submitted, running, gaps, issue, review: returned && (live || question) ? current.review : undefined,
      attention: !!question || submitted || returned || problem };
  }).sort((a, b) => b.at.localeCompare(a.at));
}

export function LeadProgress({ delivery, sessions, waiting, onOpen }: {
  delivery: RootDeliveryHook; sessions: readonly Session[]; waiting: Record<Id, Id[]> | null; onOpen(id: Id): void;
}) {
  const [expanded, setExpanded] = useState(false);
  if (!delivery.isRoot || !delivery.childLatest.length) return null;
  if (delivery.error) return <div role="status" className="side-note">下级进度读取失败。<button type="button" className="link-btn" onClick={delivery.reload}>重试</button></div>;
  if (delivery.workflow.rootTaskId !== delivery.root?.id) return null;
  const rows = leadProgressRows(delivery, sessions, waiting);
  const accepted = rows.filter(row => row.accepted).length;
  const pending = rows.filter(row => row.submitted && !row.issue).length;
  const blocked = rows.filter(row => row.issue).length;
  const running = rows.filter(row => row.running).length;
  const latest = rows.find(row => row.text || row.attention) ?? rows[0]!;
  const awaitingSummary = accepted === rows.length && delivery.root.column === "doing" && !delivery.pendingReview;
  return <section className="lead-progress" aria-label="主控汇总" data-testid="lead-progress">
    <button type="button" className="lead-progress-heading" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      <strong>主控汇总</strong>
      <span>下级已验收 {accepted}/{rows.length}</span>
      {running > 0 && <span>{running} 项执行中</span>}
      {pending > 0 && <span className="lead-progress-pending">{pending} 项待主控验收</span>}
      {blocked > 0 && <span className="lead-progress-pending">{blocked} 项验收受阻</span>}
      {awaitingSummary && <span className="lead-progress-pending">{delivery.latestRootResult ? "等待重新提交总交付" : "总交付尚未提交"}</span>}
      <span className="lead-progress-toggle">{expanded ? "收起" : "查看全部"}{expanded ? <IconChevronDown /> : <IconChevronRight />}</span>
    </button>
    <div aria-live="polite">
      {(expanded ? rows : [latest]).map(row => <div key={row.task.id} className="lead-progress-row" data-testid="lead-progress-row">
        <div className="lead-progress-title">
          <span data-tone={row.attention ? "attention" : row.accepted ? "ok" : row.running ? "running" : "normal"}>{row.label}</span>
          <button type="button" className="link-btn" title={`打开任务 · ${row.task.title}`} onClick={() => onOpen(row.task.id)}>{row.task.title || "未命名任务"}</button>
          <time dateTime={row.at} title={new Date(row.at).toLocaleString()}>{reportTime(row.at)}</time>
        </div>
        {row.text && <p title={row.text}>{row.text}</p>}
        {expanded && row.review && <p className="dim">退回原因 · {row.review}</p>}
        {!!row.gaps && <span className="lead-progress-pending">{row.gaps} 项检查仍需关注</span>}
      </div>)}
    </div>
  </section>;
}

function reportTime(at: string) {
  const date = new Date(at);
  const time = date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
  return date.toDateString() === new Date().toDateString() ? time : `${date.getMonth() + 1}/${date.getDate()} ${time}`;
}
