import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { Session, SessionItem } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { useSessionItems } from "../host/useSessionItems.js";
import { relativeTime, SESSION_LOOK, type StatusLook } from "../lib/status.js";
import { sessionWord, StatusAnchor, StatusWord } from "./StatusWord.js";
import { LeadHeading } from "./FocusWorking.js";
import { planTitle } from "../chat/questions/flow.js";

// One session in the Focus list, opened to show its latest content (stage 16 split out of FocusApp.tsx).
// 2026-12-22: redesigned card layout uses a 20px geometric anchor (or BotAvatar), right-aligned status tag + time,
// and inline metadata inside the card instead of floating above it.

type Approval = Extract<SessionItem, { type: "approval" }>;
const SNIPPET_MAX = 300;

/** Items a Focus entry reads: its latest (the Host adds pending questions and approvals from further back). */
const FOCUS_TAIL = 60;

/** Latest content worth showing: the pending approval, else a pending question (answered in the workbench), else the last agent reply. */
export function latestSnippet(items: readonly SessionItem[]): { text: string; approval: Approval | null } {
  const question = items.find((i): i is Extract<SessionItem, { type: "question" }> => i.type === "question" && i.state === "pending");
  if (question && !items.some((i) => i.type === "approval" && i.state === "pending")) {
    const text =
      question.source === "plan-review"
        ? `计划待审：${planTitle(question.plan ?? "")}`
        : question.source === "mcp-form"
          ? `等你填写：${question.message ?? ""}`
          : (question.questions ?? []).map((q) => q.question).join("\n");
    return { text: text.length > SNIPPET_MAX ? `${text.slice(0, SNIPPET_MAX)}…` : text, approval: null };
  }
  const approval = [...items].reverse().find((i): i is Approval => i.type === "approval" && i.state === "pending") ?? null;
  if (approval) return { text: [approval.summary, approval.detail].filter(Boolean).join("\n"), approval };
  const reply = [...items].reverse().find((i) => i.type === "agent");
  const text = reply && reply.type === "agent" ? reply.markdown.trim() : "";
  return { text: text.length > SNIPPET_MAX ? `${text.slice(0, SNIPPET_MAX)}…` : text, approval: null };
}

/** Finished work to look at: a reply that ended unseen, or a session waiting for review. */
export const TO_REVIEW: StatusLook = { label: "完成待审核", dot: "var(--focus-review, var(--attention))", text: "var(--focus-review-text, var(--attention))" };

/** 完成待审核 rather than a 事: a reply that ended (not failed, not cut off) unseen, or a session waiting for review. */
export function isToReview(s: Session, waiting: readonly Session[]): boolean {
  return s.status === "awaiting-review" || (!waiting.includes(s) && s.status !== "error" && s.status !== "interrupted");
}

/** The robot's words: how many 事 and how many 完成待审核. */
export function summary(things: number, toReview: number): string {
  return [things ? `${things} 件事` : "", toReview ? `${toReview} 个完成待审核` : ""].filter(Boolean).join(" · ") || "没有待处理";
}

export function FocusEntry({
  link,
  session,
  title,
  avatar,
  leadRole,
  meta,
  open,
  finished,
  toReview,
  onToggle,
  onOpen,
  onDone,
  pin,
  cut = 0,
}: {
  link: HostLink;
  session: Session;
  title: string;
  avatar?: ReactNode;
  leadRole?: string | undefined;
  /** Compact inline metadata (project · owner · wait time · reminder), rendered inside the card. */
  meta?: string | undefined;
  open: boolean;
  finished: boolean;
  toReview: boolean;
  onToggle(): void;
  onOpen(): void;
  /** 我知道了: a 完成待审核 entry counts as reviewed (seen) and leaves the list. */
  onDone(): void;
  /** 置顶 (2026-10-21): the task's pin, shown on hover. */
  pin?: ReactNode;
  /** Its subagents cut off since the person last looked (2026-10-28): said in red. */
  cut?: number;
}) {
  const status = session.status;
  const look = toReview ? TO_REVIEW : SESSION_LOOK[status];
  const word = sessionWord(status, { toReview });
  const leadMeta = leadRole ? (
    <>
      <StatusWord tone={word.tone} word={look.label} showMark />
      {cut > 0 && <b className="focus-cut" data-testid="focus-cut">· {cut} 个子会话被中断</b>}
    </>
  ) : undefined;
  return (
    <div className={[open ? "focus-entry open" : "focus-entry", leadRole ? "focus-lead" : ""].filter(Boolean).join(" ")} data-tone={word.tone} data-testid="focus-entry" data-finished={finished || undefined} data-review={toReview || undefined} data-interrupted={session.status === "interrupted" || cut > 0 || undefined}>
      <div className="focus-row-line">
        <button type="button" className={leadRole ? "focus-row focus-lead-row" : "focus-row"} onClick={onToggle} aria-expanded={open}>
          {leadRole ? (
            <>
              <LeadHeading title={title} role={leadRole} status={leadMeta} tone={word.tone} />
              <span className="focus-lead-pill">
                <StatusWord tone={word.tone} word={word.word} />
              </span>
            </>
          ) : (
            <>
              {avatar ? (
                <span className="focus-avatar-wrap">
                  {avatar}
                  <span className={`focus-avatar-badge ${word.tone}`} aria-hidden="true" />
                </span>
              ) : (
                <StatusAnchor tone={word.tone} />
              )}
              <span className="focus-row-text">
                <span className="focus-row-head">
                  <span className="focus-title">{title}</span>
                  <span className="focus-row-right">
                    <StatusWord tone={word.tone} word={word.word} />
                    <span className="focus-time">{relativeTime(session.updatedAt)}</span>
                  </span>
                </span>
                <span className="focus-sub" style={{ color: look.text }}>
                  {look.label}
                  {cut > 0 && (
                    <b className="focus-cut" data-testid="focus-cut">
                      {" · "}
                      {cut} 个子会话被中断
                    </b>
                  )}
                  {!avatar && session.title && session.title.trim() !== title.trim() ? ` · ${session.title}` : ""}
                </span>
                {meta && <span className="focus-meta" title={meta}>{meta}</span>}
              </span>
            </>
          )}
        </button>
        {pin && <span className="focus-row-controls">{pin}</span>}
      </div>
      {open && (toReview
        ? <ReviewActions onOpen={onOpen} {...(finished ? { onDone } : {})} />
        : <FocusDetail link={link} session={session} onOpen={onOpen} />)}
    </div>
  );
}

function ReviewActions({ onOpen, onDone }: { onOpen(): void; onDone?(): void }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    ref.current?.closest(".focus-entry")?.scrollIntoView({ block: "nearest" });
  }, []);
  return <div ref={ref} className="focus-detail"><div className="focus-actions">
    <SessionActions onOpen={onOpen} onDone={onDone} primaryOpen />
  </div></div>;
}

/** The session's latest content and what can be done about it; `children` adds actions (取消置顶). */
export function FocusDetail({ link, session, onOpen, children }: { link: HostLink; session: Session; onOpen(): void; children?: ReactNode }) {
  // Its latest only: what is pending sits at the end (a long session's whole log was 10 MB, 2026-10-24).
  const { items } = useSessionItems(link, session.id, FOCUS_TAIL);
  const { text, approval } = latestSnippet(items);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const approve = async (a: Approval) => {
    setBusy(true);
    setError(null);
    try {
      await call(link, "POST /api/approvals/:approvalId", { approvalId: a.approvalId }, { sessionId: session.id, decision: "accept" });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="focus-detail">
      <span className="focus-snippet" data-testid="focus-snippet">
        {text || "（还没有内容）"}
      </span>
      {error && (
        <span className="focus-error" role="alert">
          {error}
        </span>
      )}
      <div className="focus-actions">
        {approval && (
          <button type="button" className="focus-approve" disabled={busy} onClick={() => void approve(approval)}>
            批准
          </button>
        )}
        <SessionActions onOpen={onOpen} />
        {children}
      </div>
    </div>
  );
}

function SessionActions({ onOpen, onDone, primaryOpen = false }: { onOpen(): void; onDone?(): void; primaryOpen?: boolean }) {
  return (
    <>
        <button
          type="button"
          className={primaryOpen ? "focus-btn primary" : "focus-btn"}
          onClick={onOpen}
        >
          在工作台打开
        </button>
        {onDone && (
          <button type="button" className="focus-btn ghost" title="不用切回来看：算作审核完成，从 Focus 里移走" data-testid="focus-done" onClick={onDone}>
            我知道了
          </button>
        )}
    </>
  );
}
