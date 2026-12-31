import { useMemo, useState, type ReactNode } from "react";
import { SendHorizontal } from "lucide-react";
import { answerValues, type CollaborationDecisionTarget, type DecisionRequest, type QuestionReply, type SessionItem, type Task } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { keepWhere, useLiveResource } from "../host/live.js";
import { PromptCard } from "../chat/questions/QuestionCard.js";
import { Markdown } from "../lib/markdown.js";

/**
 * A decision's evidence and background (2026-11-17): folded, so the question stays the first thing read; the agent
 * writes it as Markdown (files, cells, commits).
 */
export function DecisionDetail({ detail }: { detail?: string }) {
  if (!detail) return null;
  return (
    <details className="decision-detail" data-testid="decision-detail">
      <summary>背景与证据</summary>
      <div className="decision-detail-body">
        <Markdown source={detail} />
      </div>
    </details>
  );
}

export function decisionAudienceLabel(decision: Pick<DecisionRequest, "audience" | "planeDelivery">): string {
  if (decision.audience !== "plane-requester") return "需要你在 Studio 决定";
  if (decision.planeDelivery?.state === "posted") return !decision.planeDelivery.confirmed && decision.planeDelivery.sentAt
    ? "正在核对猩球原单上的提问评论" : decision.planeDelivery.allowAllReplies ? "等待猩球原单上的任一成员回复" : "等待被 @ 的人在猩球原单回复";
  if (decision.planeDelivery?.state === "failed") return `猩球提问同步失败：${decision.planeDelivery.error}`;
  return "等待发送到 猩球原单";
}

/** Open decision requests across all tasks, kept live. */
export function useOpenDecisions(link: HostLink) {
  const [open] = useLiveResource<readonly DecisionRequest[]>(
    {
      load: () => call(link, "GET /api/decisions", {}, undefined, { state: "open" }),
      initial: [],
      onEvent: (cur, e) => (e.type === "decision.upserted" ? keepWhere(cur, e.decision, e.decision.state === "open") : cur),
    },
    [link],
  );
  return open;
}

/** A copied notice is history unless this chat still owns the live question. Never answer it through the generic decision route. */
export function CollaborationDecisionCard({ link, decision, notice, history }: {
  link: HostLink; decision: DecisionRequest; notice: Extract<SessionItem, { type: "notice" }>; history: ReactNode;
}) {
  const [checking, setChecking] = useState(true);
  const [target, , reload] = useLiveResource<CollaborationDecisionTarget | null>({
    initial: null, reset: true, reloadDelay: 100, onLoading: setChecking,
    load: () => call(link, "GET /api/responsibility/collaboration/:id/decision", { id: notice.id }).catch(() => null),
    reloadOn: e => e.type === "decision.upserted" && e.decision.id === decision.id ||
      e.type === "session.upserted" && (e.session.id === notice.sessionId || e.session.id === decision.sessionId) ||
      e.type === "task.upserted" || e.type === "bot-lead.changed" || e.type === "bots.changed" || e.type === "bot-groups.changed" ||
      e.type === "workspace.upserted" || e.type === "workspace.removed" || e.type === "topic.upserted" || e.type === "settings.updated" || e.type === "data.purged",
  }, [link, notice.id, decision.id]);
  if (!target || target.decisionId !== decision.id || target.taskId !== decision.taskId) return history;
  const answer = async (value: string) => {
    try {
      await call(link, "POST /api/responsibility/:kind/:id/respond", { kind: target.kind, id: target.id },
        { taskId: target.taskId, revision: target.revision, response: { kind: "decision", answer: value }, collaborationNoticeId: notice.id });
    } finally { reload(); }
  };
  return <DecisionCard link={link} decision={decision} sessionTitle="协作主控" checking={checking} onAnswer={answer} />;
}

/**
 * One question from an agent: pick an option or write an answer. The answer goes back to the asking session as mail,
 * or as a message once its turn is over (collab/service.ts deliverAnswer, 2026-11-05).
 * Options are whole rows that wrap (agents write long ones). The workbench uses DecisionPrompt below instead.
 */
export function DecisionCard({
  link,
  decision,
  sessionTitle,
  className = "decision-card",
  workOrder = false,
  checking = false,
  onAnswer,
}: {
  link: HostLink;
  decision: DecisionRequest;
  sessionTitle?: string;
  className?: string;
  workOrder?: boolean;
  checking?: boolean;
  onAnswer?(value: string): Promise<void>;
}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const answer = async (value: string) => {
    if (busy || checking || !value.trim()) return;
    setBusy(true);
    setError(null);
    try {
      if (onAnswer) await onAnswer(value.trim());
      else await call(link, "POST /api/decisions/:id/answer", { id: decision.id }, { answer: value.trim() });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };
  return (
    <div className={className} data-testid="decision-card">
      {(!workOrder || decision.audience === "plane-requester") && <span className="decision-from">
        {decision.audience === "plane-requester" ? decisionAudienceLabel(decision) : sessionTitle ? `${sessionTitle} 在等你决定` : "等你决定"}
      </span>}
      <div className="decision-question">{decision.question}</div>
      {decision.options.length > 0
        ? <div className="decision-context"><DecisionDetail detail={decision.detail} /><span>点击选项直接发送</span></div>
        : <DecisionDetail detail={decision.detail} />}
      {decision.options.length > 0 && (
        <div className="decision-options" role="group" aria-label="选项">
          {decision.options.map((o, i) => (
            <button key={o} type="button" className="decision-option" aria-label={o} title={o} disabled={busy || checking} onClick={() => void answer(o)}>
              <span className="decision-num" aria-hidden="true">
                {i + 1}
              </span>
              <span className="decision-option-text">{o}</span>
              <SendHorizontal size={15} strokeWidth={1.7} aria-hidden="true" />
            </button>
          ))}
        </div>
      )}
      <form
        className="decision-answer"
        onSubmit={(e) => {
          e.preventDefault();
          void answer(text);
        }}
      >
        <input className="field" value={text} onChange={(e) => setText(e.target.value)} placeholder={decision.options.length ? "或输入其他答复" : "输入答复"} aria-label="决定" disabled={busy || checking} />
        <button type="submit" className="btn-ghost small" disabled={busy || checking || !text.trim()}>
          回答
        </button>
      </form>
      <div className="decision-caption"><span>回答会作为留言发回</span><span>AMO MCP · 非阻断</span></div>
      {error && (
        <span className="form-error" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}

/** AMO's nonblocking decision uses the same popup as runtime questions, sending its answer as mail (or a message after the turn). */
export function DecisionPrompt({ link, decision, onClose, onAnswer, autoFocus }: { autoFocus?: boolean; link: HostLink; decision: DecisionRequest; onClose(): void; onAnswer?(value: string): Promise<void> }) {
  const item = useMemo(() => ({
    id: decision.id,
    questions: [{ id: decision.id, question: decision.question, options: decision.options.map((label) => ({ label })), other: true }],
  }), [decision]);
  const answer = async (body: QuestionReply): Promise<string | null> => {
    if (body.action !== "answer") return "请选择选项或填写你的决定";
    const value = answerValues(body.answers[0]).join("、").trim();
    if (!value) return "请选择选项或填写你的决定";
    try {
      if (onAnswer) await onAnswer(value);
      else await call(link, "POST /api/decisions/:id/answer", { id: decision.id }, { answer: value });
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  };
  return <PromptCard autoFocus={autoFocus} key={decision.id} link={link} sessionId={decision.sessionId} item={item} eyebrow={decision.audience === "plane-requester" ? "猩球原单提问" : "等你决定"} origin="跨工具请求 · AMO MCP" interaction="mail" onClose={onClose} onReply={answer} allowSkip={false} detail={<>{decision.audience === "plane-requester" && <p className="side-note">{decisionAudienceLabel(decision)}</p>}<DecisionDetail detail={decision.detail} /></>} />;
}

/** Compact rows reopen a decision's popup; options no longer take space from the conversation. */
export function SessionDecisions({ decisions, openId, onOpen }: { decisions: readonly DecisionRequest[]; openId: string | null; onOpen?: (id: string) => void }) {
  if (!decisions.length) return null;
  return (
    <section className="thread-decisions" aria-label="待决策" data-testid="thread-decisions">
      {decisions.map((d) => (
        <div className="q-pending" key={d.id} data-testid="decision-record">
          <span className="decision-kind">AMO MCP · 非阻断</span>
          <span className="q-pending-text" title={d.question}>{d.audience === "plane-requester" ? decisionAudienceLabel(d) : "等你决定"}：{d.question}</span>
          {openId === d.id ? <span className="q-pending-hint">在弹出的卡片里回答</span> : <button type="button" className="btn-ghost small" disabled={!onOpen} onClick={() => onOpen?.(d.id)}>回答</button>}
        </div>
      ))}
    </section>
  );
}

/**
 * Decisions other sessions of this task wait on (task page, right column): a line each that opens the session, where
 * the card itself sits above the conversation.
 */
export function DecisionPanel({ decisions, task, current, sessionTitle, onOpen }: { decisions: readonly DecisionRequest[]; task: Task; current: string | null; sessionTitle(id: string): string; onOpen(sessionId: string): void }) {
  const others = decisions.filter((d) => d.taskId === task.id && d.sessionId !== current);
  if (!others.length) return null;
  return (
    <section className="mail-panel" aria-label="其他会话待决策">
      <div className="anno-head">
        <span className="anno-title">其他会话待决策</span>
        <span className="anno-count" data-testid="decision-count">
          {others.length}
        </span>
      </div>
      {others.map((d) => (
        <div key={d.id} className="decision-elsewhere" data-testid="decision-elsewhere">
          <span className="decision-from">{sessionTitle(d.sessionId)} 在等你决定</span>
          <span className="decision-elsewhere-q">{d.question}</span>
          <button type="button" className="btn-ghost small" onClick={() => onOpen(d.sessionId)}>
            去回答
          </button>
        </div>
      ))}
    </section>
  );
}
