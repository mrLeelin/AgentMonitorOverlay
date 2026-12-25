import { useEffect, useId, useState, type ReactNode } from "react";
import type { Session, Task } from "@amo-studio/protocol";
import type { HostLink } from "../host/client.js";
import { relativeTime, SESSION_LOOK, type StatusLook } from "../lib/status.js";
import { FocusDetail, TO_REVIEW } from "./FocusEntry.js";
import { sessionWord, StatusAnchor, StatusWord, type Tone } from "./StatusWord.js";
import { ranFor } from "./pins.js";

// 进行中 with subagents (方案 D, 2026-10-21) and 置顶 (the same day).
// 2026-12-22: redesigned cards replace the left stripe + bulky badge with a 20px geometric anchor (or BotAvatar),
// smartly deduplicate subtitles that match the task title, and show compact right-aligned tags only when needed.

/** Waiting for its subagents: the session itself is not running, some of its subagents are. */
export const WAITING_SUBS: StatusLook = { label: "等子 agent", dot: "var(--running)", text: "var(--running-text)" };

type GoTo = (sessionId: string, taskId: string | null | undefined) => void;

/** A row's status word: 完成待审核, waiting for its subagents (`ring`), or the session's own status. */
function rowWord(session: Session, look: StatusLook, ring: boolean) {
  if (look === SESSION_LOOK["awaiting-answer"]) return sessionWord("awaiting-answer");
  return sessionWord(session.status, { toReview: look === TO_REVIEW, waitsSubs: ring });
}

export function PinButton({ pinned, onToggle }: { pinned: boolean; onToggle(): void }) {
  return (
    <button
      type="button"
      className={pinned ? "focus-pin on" : "focus-pin"}
      aria-pressed={pinned}
      aria-label={pinned ? "取消置顶" : "置顶"}
      title={pinned ? "取消置顶" : "置顶：一直放在 Focus 最上面，详情展开"}
      onClick={onToggle}
      data-testid="focus-pin"
    >
      <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
        <circle cx="8" cy="6" r="3.4" fill={pinned ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.5" />
        <path d="M8 9.6V14.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
    </button>
  );
}

const LEAD_BADGE: Partial<Record<Tone, string>> = { att: "!", done: "✓", bad: "!" };

export function LeadHeading({ title, role, status, tone = "run" }: { title: string; role: string; status?: ReactNode; tone?: Tone }) {
  const badge = LEAD_BADGE[tone];
  return (
    <>
      <span className="focus-lead-icon" aria-hidden="true">
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
          <rect x="6" y="2" width="4" height="3.2" rx="0.7" />
          <path d="M8 5.2v2.6m-4 2.2v-2.2h8V10" />
          <rect className="focus-lead-node" x="2" y="10" width="4" height="3.2" rx="0.7" />
          <rect className="focus-lead-node" x="10" y="10" width="4" height="3.2" rx="0.7" />
        </svg>
        <span className={`focus-lead-badge ${tone}`}>{badge ?? ""}</span>
      </span>
      <span className="focus-row-text">
        <span className="focus-title">{title}</span>
        <span className="focus-lead-meta"><span>{role}</span>{status}</span>
      </span>
    </>
  );
}

export function LeadCard({ task, header, origin, managedCount, tone = "run", children }: {
  task: Task;
  header?: ((toggle: ReactNode) => ReactNode) | undefined;
  origin?: ReactNode;
  managedCount: number;
  tone?: Tone;
  children?: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const managedId = useId();
  const summary = `${managedCount} 项直属任务进行中`;
  const toggle = managedCount > 0 && (
    <button type="button" className="focus-managed-toggle" title={summary} aria-expanded={expanded} aria-controls={managedId} onClick={() => setExpanded(!expanded)}>
      <span className="focus-lead-dot" aria-hidden="true" />
      {managedCount} 项进行中
      <svg viewBox="0 0 12 12" width="11" height="11" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="m4.5 3 3 3-3 3" />
      </svg>
    </button>
  );
  return (
    <div className="focus-lead" data-tone={tone} data-testid="focus-working-lead">
      {header ? header(toggle) : (
        <div className="focus-row-line">
          <button type="button" className="focus-row focus-lead-row" onClick={() => void window.amo?.openInWorkbench?.({ taskId: task.id })} title={task.title || "在工作台打开主控"}>
            <LeadHeading title={task.title || "未命名任务"} role={task.managerTaskId ? "主控" : "总主控"} tone={tone} />
          </button>
          {toggle && <span className="focus-row-controls">{toggle}</span>}
        </div>
      )}
      {origin}
      {managedCount > 0 && (
        <div id={managedId} className="focus-managed" hidden={!expanded}>
          {expanded && children}
        </div>
      )}
    </div>
  );
}

function SubsToggle({ count, open, onToggle }: { count: number; open: boolean; onToggle(): void }) {
  return (
    <button
      type="button"
      className="focus-subs-toggle"
      aria-expanded={open}
      title={open ? "收起" : `${count} 个子 agent 或委派会话在跑，展开看`}
      onClick={onToggle}
      data-testid="focus-subs-toggle"
    >
      {open ? "▾" : "▸"} {count}
    </button>
  );
}

/** Ticks while shown, for the「已跑」 times. */
function useNow(on: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, [on]);
  return now;
}

function SubRows({ subs, goTo }: { subs: readonly Session[]; goTo: GoTo }) {
  const now = useNow(true);
  return (
    <div className="focus-subs" data-testid="focus-subs">
      {subs.map((sub) => (
        <button key={sub.id} type="button" className="focus-sub-row" onClick={() => goTo(sub.id, sub.taskId)} title={sub.kind === "sub" ? "在工作台打开这个子 agent" : "在工作台打开这个委派会话（它开的会话）"} data-testid="focus-sub-row" data-delegated={sub.kind !== "sub" || undefined}>
          <StatusAnchor tone="run" size="sm" />
          {sub.kind !== "sub" && (
            <svg className="focus-sub-kind" width="11" height="11" viewBox="0 0 16 16" aria-label="委派会话">
              <path d="M3.5 3v3.5A2.5 2.5 0 0 0 6 9h7" />
              <path d="M10.5 6.5 13 9l-2.5 2.5" />
            </svg>
          )}
          <span className="focus-sub-name">{sub.title || (sub.kind === "sub" ? "子 agent" : "委派会话")}</span>
          {/* A running subagent's session last changed when it started (or was resumed). */}
          <span className="focus-time">{ranFor(sub.updatedAt, now)}</span>
        </button>
      ))}
    </div>
  );
}

/** One session's row with its subagent toggle and pin, and its subagents when opened. */
function Row({
  session,
  title,
  leadRole,
  managed,
  managedToggle,
  avatar,
  line,
  look,
  ring,
  subs,
  subsOpen,
  onToggleSubs,
  pinned,
  onPin,
  badge,
  goTo,
}: {
  session: Session;
  title: string;
  leadRole?: string | undefined;
  managed?: boolean | undefined;
  managedToggle?: ReactNode;
  avatar?: ReactNode;
  line: ReactNode;
  look: StatusLook;
  ring: boolean;
  subs: readonly Session[];
  subsOpen: boolean;
  onToggleSubs(): void;
  pinned: boolean;
  onPin?: (() => void) | undefined;
  badge?: ReactNode;
  goTo: GoTo;
}) {
  const { tone, word } = rowWord(session, look, ring);
  // Plain running rows rely on the pulsing green leading anchor to save horizontal room; other states show their tag.
  const showInlineTag = !badge && !(tone === "run" && !ring);
  const statusTag = <StatusWord tone={tone} word={word} showMark={Boolean(leadRole)} />;
  const rowClass = leadRole ? "focus-row focus-lead-row" : managed ? "focus-row focus-managed-row" : "focus-row";
  const updated = relativeTime(session.updatedAt);
  const tooltip = leadRole || managed ? [title, typeof line === "string" ? line : null, updated].filter(Boolean).join("\n") : "在工作台打开";
  const hasTrailing = Boolean(badge || managedToggle || subs.length > 0 || onPin);
  return (
    <>
      <div className="focus-row-line">
        <button type="button" className={rowClass} onClick={() => goTo(session.id, session.taskId)} title={tooltip}>
          {leadRole ? <LeadHeading title={title} role={leadRole} status={statusTag} tone={tone} /> : <>
            {avatar ? (
              <span className="focus-avatar-wrap">
                {avatar}
                <span className={`focus-avatar-badge ${tone}`} aria-hidden="true" />
              </span>
            ) : (
              <StatusAnchor tone={tone} ring={ring} size={managed ? "sm" : "md"} />
            )}
            <span className="focus-row-text">
              <span className="focus-row-head">
                <span className="focus-title">{title}</span>
                <span className="focus-row-right">
                  {showInlineTag && statusTag}
                  {!badge && <span className="focus-time">{updated}</span>}
                </span>
              </span>
              {(!managed || avatar) && line && <span className="focus-sub" style={{ color: look.text }}>{line}</span>}
            </span>
          </>}
        </button>
        {hasTrailing && (
          <span className="focus-row-controls">
            {badge}
            {managedToggle}
            {subs.length > 0 && <SubsToggle count={subs.length} open={subsOpen} onToggle={onToggleSubs} />}
            {onPin && <PinButton pinned={pinned} onToggle={onPin} />}
          </span>
        )}
      </div>
      {subsOpen && subs.length > 0 && <SubRows subs={subs} goTo={goTo} />}
    </>
  );
}

/** A 进行中 entry: the session runs, or waits for its subagents. */
export function WorkingEntry({
  session,
  title,
  leadRole,
  managed,
  managedToggle,
  avatar,
  brief,
  subs,
  subsOpen,
  onToggleSubs,
  onPin,
  badge,
  goTo,
}: {
  session: Session;
  title: string;
  leadRole?: string | undefined;
  managed?: boolean | undefined;
  managedToggle?: ReactNode;
  avatar?: ReactNode;
  brief?: string;
  subs: readonly Session[];
  subsOpen: boolean;
  onToggleSubs(): void;
  onPin?: (() => void) | undefined;
  badge?: ReactNode;
  goTo: GoTo;
}) {
  const own = session.status === "running";
  const waitsSubs = !own && subs.length > 0;
  const look = waitsSubs ? WAITING_SUBS : SESSION_LOOK.running;
  // Deduplicate subtitle when brief repeats the task title verbatim.
  const dedupedBrief = brief && brief.trim() === title.trim() ? (subs.length ? undefined : "主会话运行中") : brief;
  const line = subs.length ? [look.label, dedupedBrief].filter(Boolean).join(" · ") : dedupedBrief;
  return (
    <div className="focus-entry" data-tone="run" data-testid="focus-working-entry" data-waiting-subs={waitsSubs || undefined}>
      <Row session={session} title={title} leadRole={leadRole} managed={managed} managedToggle={managedToggle} avatar={avatar} line={line} look={{ ...look, text: "var(--text-dim)" }} ring={waitsSubs} subs={subs} subsOpen={subsOpen} onToggleSubs={onToggleSubs} pinned={false} onPin={onPin} badge={badge} goTo={goTo} />
    </div>
  );
}

/** A pinned task's session: on top, one line on what it does; its detail opens while it waits for the person. */
export function PinnedEntry({
  link,
  session,
  title,
  leadRole,
  managedToggle,
  avatar,
  brief,
  look,
  ring,
  subs,
  subsOpen,
  onToggleSubs,
  onUnpin,
  badge,
  detail,
  onDone,
  goTo,
}: {
  link: HostLink;
  session: Session;
  title: string;
  leadRole?: string | undefined;
  managedToggle?: ReactNode;
  avatar?: ReactNode;
  brief?: string;
  look: StatusLook;
  ring: boolean;
  subs: readonly Session[];
  subsOpen: boolean;
  onToggleSubs(): void;
  onUnpin(): void;
  badge?: ReactNode;
  /** It waits for an approval, an answer or a plan: dealt with right here. */
  detail: boolean;
  onDone?: () => void;
  goTo: GoTo;
}) {
  const dedupedBrief = brief && brief.trim() === title.trim() ? undefined : brief;
  return (
    <div className={detail ? "focus-entry open pinned" : "focus-entry pinned"} data-tone={rowWord(session, look, ring).tone} data-testid="focus-pinned">
      <Row session={session} title={title} leadRole={leadRole} managedToggle={managedToggle} avatar={avatar} line={dedupedBrief ? `${look.label} · ${dedupedBrief}` : look.label} look={look} ring={ring} subs={subs} subsOpen={subsOpen} onToggleSubs={onToggleSubs} pinned onPin={onUnpin} badge={badge} goTo={goTo} />
      {detail && <FocusDetail link={link} session={session} onOpen={() => goTo(session.id, session.taskId)} {...(onDone ? { onDone } : {})} />}
    </div>
  );
}
