import { useMovableRef } from "../lib/dialogMove.js";
import { createContext, Fragment, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Annotation, ApprovalDecision, Session, SessionItem, StudioBot, TurnCharge, TurnUsage } from "@amo-studio/protocol";
import { RequestRows, TimingBreakdown, speedDescription } from "./TurnTiming.js";
import { splitAnnotationRefs, splitHandoffContext, splitRoleUpdate } from "@amo-studio/protocol";
import { Markdown, renderPlainFilePaths } from "../lib/markdown.js";
import { TaskRunner } from "../board/TaskRunner.js";
import { Discuss } from "../bots/GroupDiscussion.js";
import { MessagesSquare, Reply } from "lucide-react";
import "./directConversation.css";
import { ReplyMenu, type ReplyContextMenu } from "./ReplyMenu.js";
import { copyText } from "../host/client.js";
import type { EarlierItems } from "../host/useSessionItems.js";
import { IconBranch, IconCheck, IconChevronDown, IconChevronRight, IconCopy, IconEdit, IconTerminal, IconSparkle } from "./icons.js";
import { ProcessCounts, ProcessGroup, ProcessActions, Shimmer, MemberRow } from "./ProcessRows.js";
import { ExecutionPlanCard } from "./ExecutionPlanCard.js";
import { TimelineRailFx } from "./TimelineRailFx.js";
import { deliveryTimeline, type TranscriptDeliveryCard } from "./deliveryTimeline.js";
import { DelegationRow } from "./DelegatedSessions.js";
import { LeadOperationCard } from "./LeadOperationCard.js";
import { LeadPatchCard } from "./LeadPatchCard.js";
import { AttachedRequests, BotConversationReply, TurnWork, WorkThread } from "../bots/WorkThread.js";
import { createTranscriptBuilder, foldable, formatDuration, formatTokens, outputSpeed, previousPlan, segmentMembers, turnLabel, windowStart, type AgentItem, type ApprovalItem, type Row, type Segment, type TurnItem } from "./turns.js";
import type { TranscriptView } from "./prefs.js";
import { ReadingRelay } from "../devices/ReadingRelay.js";
import { AttachLink, MessageFiles, MessageImages } from "../attach/MessageAttachments.js";
import { splitFileRefItems } from "../attach/refs.js";
import { MentionNavigation } from "../attach/MentionNavigation.js";
import { mentionSpans, splitMentionRefs } from "../attach/mentions.js";
import { mentionTargetKind, REF_KIND_TAGS } from "../attach/refKinds.js";
import { inlineMessage } from "../attach/InlineMessage.js";
import { copySentMessage } from "../attach/messageClipboard.js";
import { useFileLinks } from "../files/FileLinks.js";
import { skillTokens } from "../attach/skillTokens.js";
import type { SlashCommand } from "@amo-studio/protocol";
import { BotAvatar, TranscriptBots } from "../bots/BotAvatar.js";
import { BotConversation, BotReply } from "../bots/BotRequests.js";
import { CollaborationDecisionCard } from "../collab/DecisionPanel.js";
import { botSurface } from "../bots/botSurface.js";
import { mentionSurface, replySurface } from "./materials.js";

/** The line under a message whose @ names were explained to the model (2026-11-05: sub-session setups named too). */
function mentionBrief(blocks: string): string {
  const kinds = ["项目", "专题", "任务", "会话"].filter((k) => blocks.includes(`提到的${k}：`));
  if (blocks.includes("子会话派工组（")) return kinds.length ? `AMO：已附上${kinds.join("、")}说明和子会话派工组` : "AMO：已指定本条消息的子会话派工组";
  const sub = blocks.includes("子会话的设定（") || blocks.includes("子会话的开法（");
  if (!kinds.length && sub) return "AMO：已附上子会话设定";
  return `AMO：已附上提到的${kinds.join("、") || "任务、会话"}说明${sub ? "和子会话设定" : ""}`;
}
import { TurnChanges } from "../files/ChangedFiles.js";
import { QuestionRecord } from "./questions/QuestionRecord.js";
import { CommandRecord, CompactionRow, HandoffRow, NoticeRow } from "./cli/CliRows.js";
import { RowBoundary } from "../lib/ErrorBoundary.js";
import { pinScroll } from "../lib/scrollPin.js";

// The conversation, one turn after another (DSH ui-chat): the person's bubble, the work (folded once the turn is
// done), the answer, and a footer with copy, time and token usage. A running turn ends with a live status line.

/** Asks the transcript to unfold whatever hides an item (e.g. to locate an annotation). */
export const REVEAL_ITEM_EVENT = "amo:reveal-item";

export const DirectConversation = createContext<{ bot: StudioBot; quote?: (text: string) => void } | null>(null);

interface TranscriptProps {
  deliveryCards?: readonly TranscriptDeliveryCard[] | undefined;
  session: Session | null;
  items: readonly SessionItem[];
  annotations: readonly Annotation[];
  model: string;
  busy: boolean;
  view: TranscriptView;
  onApprove(item: ApprovalItem, decision: ApprovalDecision): void;
  onJump(sessionId: string): void;
  /** A turn the drawn window must include (the place 后退 goes back to). */
  keepTurn?: string;
  earlier?: EarlierItems | undefined;
  /** 立即发送 a message still waiting, or 重新发送 one never read (2026-11-02); absent: no buttons (read only). */
  onDelivery?(itemId: string, action: DeliveryAction): Promise<boolean>;
  /**
   * 立即发送 was asked and the turn has not given way yet (2026-11-03, 问题 #16: the turn can take a while to stop, and
   * the row still read 「等待送达 · 立即发送」 as if the send had not gone): waiting messages say it is being interrupted.
   */
  givingWay?: boolean;
  /**
   * A DSH session whose subagents still run (2026-11-06): DSH's turn ends only once they have, so a message waits for
   * them; the row says so.
   */
  waitsForSubagents?: boolean;
}

export type DeliveryAction = "now" | "resend";

/** onDelivery for the person's messages, however deep in the turns they are drawn. */
const DeliveryContext = createContext<{ onDelivery: TranscriptProps["onDelivery"]; givingWay: boolean; waitsForSubagents: boolean }>({ onDelivery: undefined, givingWay: false, waitsForSubagents: false });

/** Drawn again only when what it shows changes (2026-10-20: every key typed in the composer drew the whole conversation). */
export const Transcript = memo(TranscriptBody);

function TranscriptBody({ session, items, annotations, model, busy, view, onApprove, onJump, keepTurn, earlier, deliveryCards, onDelivery, givingWay = false, waitsForSubagents = false }: TranscriptProps) {
  // The task page can supply new callbacks when a delta arrives. Actions use the latest committed handlers.
  const actions = useRef({ onApprove, onJump, onDelivery });
  useLayoutEffect(() => {
    actions.current = { onApprove, onJump, onDelivery };
  }, [onApprove, onJump, onDelivery]);
  const approve = useCallback<TranscriptProps["onApprove"]>((item, decision) => actions.current.onApprove(item, decision), []);
  const jump = useCallback<TranscriptProps["onJump"]>((id) => actions.current.onJump(id), []);
  const deliver = useCallback((id: string, action: DeliveryAction) => actions.current.onDelivery?.(id, action) ?? Promise.resolve(false), []);
  const deliveryAction = onDelivery ? deliver : undefined;
  const delivery = useMemo(() => ({ onDelivery: deliveryAction, givingWay, waitsForSubagents }), [deliveryAction, givingWay, waitsForSubagents]);
  const sessionRunning = session?.status === "running" || session?.status === "awaiting-approval" || session?.status === "awaiting-answer";
  const buildTranscript = useMemo(createTranscriptBuilder, []);
  const segments = useMemo(() => buildTranscript(items, sessionRunning), [buildTranscript, items, sessionRunning]);
  const paged = !!earlier;
  // Turns the person unfolded or folded, against how finished turns start: folded, except in 详细 (2026-11-04, the
  // user: the replies in between and the work's headings are what is read there) — 完全展开 does not fold at all.
  const [toggled, setToggled] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => setToggled(new Set()), [session?.id, view]);
  const toggle = useCallback((key: string) => {
    setToggled((cur) => {
      const next = new Set(cur);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);
  const startsOpen = view === "detailed";

  // The drawn window: from the turn keyed `key` on (null: all of them), worked out once per session and view; new
  // turns come after it. 完全展开 draws every turn's work, so it holds fewer turns.
  const unfoldedWork = view === "verbose" || view === "detailed";
  const [from, setFrom] = useState<{ session: string | undefined; view: TranscriptView; key: string | null } | null>(null);
  const settled = !!from && from.session === session?.id && from.view === view;
  const startAt = (index: number) => segments[index]?.key ?? null;
  // A late-loaded older page can precede a lone dispatch notice. Keep a complete
  // first window open, without resetting a window the person already expanded.
  const fromKey = settled ? from.key : startAt(windowStart(segments, unfoldedWork, segments.length, undefined, keepTurn));
  const start = fromKey === null ? 0 : Math.min(Math.max(0, segments.findIndex((s) => s.key === fromKey)), windowStart(segments, unfoldedWork));
  const currentWork = useContext(WorkThread);
  const direct = useContext(DirectConversation);
  const { reports, attached } = useMemo(() => {
    const attached = new Map<string, React.ReactNode[]>();
    const roots = new Set<string>();
    if (currentWork && deliveryCards?.some(card => card.requestFor)) {
      // If the commissioning turn is paged out, leave the actionable item on the timeline.
      const visible = new Set(segments.slice(start).flatMap(seg => [...seg.inputs, ...seg.tail])
        .filter(i => i.sessionId === currentWork.sessionId && (i.type === "user" || i.id.startsWith("bot-assignment:"))).map(i => i.id));
      for (const work of currentWork.cards) if (work.sourceSessionId === currentWork.sessionId && work.sourceItemId && visible.has(work.sourceItemId)) roots.add(work.taskId);
    }
    const detached = deliveryCards?.filter(card => {
      if (!card.requestFor || !roots.has(card.requestFor)) return true;
      const entries = attached.get(card.requestFor) ?? [];
      entries.push(<RowBoundary key={card.id} what="任务处理记录">{card.content}</RowBoundary>);
      attached.set(card.requestFor, entries);
      return false;
    });
    return { attached, reports: deliveryTimeline(segments, detached, paged) };
  }, [segments, deliveryCards, paged, currentWork, start]);
  const cardsAt = (index: number) => reports.get(index)?.map(card => <RowBoundary key={card.id} what="交付记录">{card.content}</RowBoundary>);
  useEffect(() => {
    if (!settled && segments.length) setFrom({ session: session?.id, view, key: fromKey });
  }, [settled, segments.length, session?.id, view, fromKey]);

  useEffect(() => {
    const target = deliveryCards?.find(card => card.reveal);
    if (!target || earlier?.loading || earlier?.error) return;
    for (const [index, cards] of reports) {
      if (!cards.includes(target)) continue;
      if (start > 0 && index < start) setFrom({ session: session?.id, view, key: segments[Math.max(0, index - 1)]!.key });
      return;
    }
    // A report returned to a different chat is placed by time. Load until its slot is known.
    earlier?.load(() => {}, target.turnItemId);
  }, [deliveryCards, reports, earlier, segments, start, session?.id, view]);

  // 显示更早的: the turn that was first stays where it was on screen (the browser does not anchor at the very top).
  const earlierRef = useRef<HTMLButtonElement>(null);
  const keepInPlace = useRef<{ el: HTMLElement; top: number; scroller: HTMLElement; height: number; offset: number } | null>(null);
  useLayoutEffect(() => {
    const kept = keepInPlace.current;
    keepInPlace.current = null;
    if (!kept) return;
    // A page boundary can split a turn. Its first section then gets a new key.
    const { el, top, scroller, height, offset } = kept;
    pinScroll(scroller, () => el.isConnected ? el.getBoundingClientRect().top - top : scroller.scrollHeight - height + offset - scroller.scrollTop);
  }, [start, segments, earlier]);
  const rememberPosition = () => {
    const first = earlierRef.current?.nextElementSibling;
    if (!(first instanceof HTMLElement)) return;
    const scroller = scrollerOf(first);
    if (!scroller) return;
    const el = Array.from(scroller.querySelectorAll<HTMLElement>(".turn[data-key]")).find(node => node.getBoundingClientRect().bottom > scroller.getBoundingClientRect().top) ?? first;
    keepInPlace.current = { el, top: el.getBoundingClientRect().top, scroller, height: scroller.scrollHeight, offset: scroller.scrollTop };
  };
  const showEarlier = () => {
    if (!start && earlier) {
      earlier.load(() => {
        rememberPosition();
        setFrom({ session: session?.id, view, key: null });
      });
      return;
    }
    rememberPosition();
    setFrom({ session: session?.id, view, key: startAt(windowStart(segments, unfoldedWork, start)) });
  };

  // A frame can run before React commits an older page. Resolve the jump against the committed transcript.
  const pendingJump = useRef<{ sessionId?: string; id: string } | null>(null);
  useLayoutEffect(() => {
    const revealItem = (id: string) => {
      const index = segments.findIndex((s) => s.rows.some((r) => (r.kind === "item" ? r.item.id === id : r.members.some((m) => m.id === id))) || s.answer?.id === id || s.inputs.some((i) => i.id === id) || s.tail.some((i) => i.id === id));
      const seg = segments[index];
      if (!seg) {
        if (earlier && !earlier.error && !items.some(row => row.id === id)) {
          pendingJump.current = { sessionId: session?.id, id };
          if (!earlier.loading) earlier.load(() => {}, id);
        }
        return;
      }
      setToggled((cur) => {
        const next = new Set(cur);
        if (startsOpen) next.delete(seg.key);
        else next.add(seg.key);
        return next;
      });
      // Earlier than the window: drawn from there on.
      if (index < start) setFrom({ session: session?.id, view, key: seg.key });
    };
    const reveal = (e: Event) => {
      pendingJump.current = null;
      revealItem((e as CustomEvent<string>).detail);
    };
    const pending = pendingJump.current;
    if (pending && !earlier?.loading) {
      pendingJump.current = null;
      if (pending.sessionId === session?.id) revealItem(pending.id);
    }
    window.addEventListener(REVEAL_ITEM_EVENT, reveal);
    return () => window.removeEventListener(REVEAL_ITEM_EVENT, reveal);
  }, [earlier, items, segments, start, startsOpen, session?.id, view]);

  const highlights = useCallback((id: string) => annotations.filter((a) => a.itemId === id && !a.sentAt), [annotations]);
  const last = segments.at(-1);
  const carried = previousPlan(segments, session?.id, earlier?.plan);
  const runningTurn = last?.running ? last.turn : null;

  return (
    <DeliveryContext.Provider value={delivery}><AttachedRequests.Provider value={attached}>
      {session&&<ReadingRelay session={session.id} reveal={REVEAL_ITEM_EVENT}/>}
      {(start > 0 || earlier) && (
        <button ref={earlierRef} type="button" className="turn-earlier" data-testid="turn-earlier" onClick={showEarlier} disabled={earlier?.loading} title={earlier?.error}>
          {earlier?.loading ? "正在加载更早的对话…" : earlier?.error ? "加载失败，点击重试" : earlier ? "显示更早的对话" : `显示更早的对话（还有 ${start} 轮）`}
        </button>
      )}
      {start === 0 && cardsAt(-1)}
      {segments.slice(start).map((seg, i) => <Fragment key={seg.key}>
        <RowBoundary what="这一轮">
        {seg === last && carried && <ExecutionPlanCard key={carried.item.id} plan={carried.plan} running={false} showSteps={false} recordedAt={carried.item.createdAt} previous />}
        <TurnView
          seg={seg}
          timestamp={direct ? directTime(seg, i ? segments[start + i - 1] : undefined) : undefined}
          latest={start + i === segments.length - 1}
          recent={start + i >= segments.length - RECENT_TURNS}
          view={view}
          model={model}
          busy={busy}
          unfolded={toggled.has(seg.key) !== startsOpen}
          onToggle={toggle}
          highlights={highlights}
          onApprove={approve}
          onJump={jump}
        />
        </RowBoundary>
        {cardsAt(start + i)}
      </Fragment>)}
      {sessionRunning && (
        <RunningStatus
          session={session}
          turn={runningTurn}
          compacting={!!last?.running && [...segmentMembers(last), ...last.tail].some((i) => i.type === "compaction" && i.state === "running")}
          awaiting={session?.status === "awaiting-answer" ? "等你回答" : session?.status === "awaiting-approval" ? "等待你的确认" : null}
        />
      )}
    </AttachedRequests.Provider></DeliveryContext.Provider>
  );
}

/** The last turns, always drawn (chat.css: the ones before skip drawing while off screen). 问题 #17 (2026-11-04): this was
 *  "the last two children" in CSS, and while a turn runs its running line is one of them, so the reply on screen as a
 *  message went out was switched to skipping at that very moment and could stay blank until the next reply came. */
const RECENT_TURNS = 3;

/** The element that scrolls `el`. */
function scrollerOf(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const y = getComputedStyle(p).overflowY;
    if (y === "auto" || y === "scroll") return p;
  }
  return null;
}

// 用相邻对话的开始时间分隔，加载更早记录后重新判断首条是否需要时间。
function directTime(seg: Segment, previous?: Segment) {
  const began = (s: Segment) => s.inputs[0]?.createdAt ?? s.turn?.createdAt ?? s.answer?.createdAt;
  const now = began(seg);
  if (!now) return;
  const last = previous && began(previous);
  const date = new Date(now);
  if (last && date.toDateString() === new Date(last).toDateString() && date.getTime() - Date.parse(last) < 5 * 60_000) return;
  return now;
}

const TurnView = memo(function TurnView({
  timestamp,
  seg,
  latest,
  recent,
  view,
  model,
  busy,
  unfolded,
  onToggle,
  highlights,
  onApprove,
  onJump,
}: {
  seg: Segment;
  timestamp: string | undefined;
  latest: boolean;
  recent: boolean;
  view: TranscriptView;
  model: string;
  busy: boolean;
  unfolded: boolean;
  onToggle(key: string): void;
  highlights(id: string): Annotation[];
  onApprove: TranscriptProps["onApprove"];
  onJump(id: string): void;
}) {
  // Bot 开专题提案 (2026-12-11): a Bot chat shows the cards filed in this turn under its reply.
  const { turnAction, collaborations, rows: botReplies } = useContext(BotConversation);
  const work = useContext(WorkThread);
  const replyMenu = useRef<ReplyContextMenu>(null);
  const canFold = foldable(seg) && view !== "verbose";
  const folded = canFold && !unfolded;
  const finished = !seg.running;
  const flat = view === "verbose" || (view === "detailed" && seg.running);
  const planIndex = seg.rows.findIndex((row) => row.kind === "item" && row.plan);
  const plannedWork = !folded && planIndex >= 0;
  const [processFolded, setProcessFolded] = useState(false);
  // The outer fold unmounts process rows, so keep each section's choice on the turn.
  const [openGroups, setOpenGroups] = useState(() => new Set<string>());
  const toggleGroup = (key: string) => setOpenGroups(prev => {
    const next = new Set(prev);
    if (!next.delete(key)) next.add(key);
    return next;
  });
  const compact = view === "compact" || view === "standard";
  // Bot consultations already have actionable receipts. Retain the underlying
  // diagnostics in detailed views and keep failed or running calls visible.
  const displayRows = compact && !folded && !plannedWork && (botReplies.length || collaborations?.size) ? seg.rows.filter(row =>
    row.kind !== "group" || !row.members.every(m => m.type === "tool" && m.status === "completed" &&
      (botReplies.length && /(?:^|[._])bot_(?:contact|ask)$/.test(m.name) || collaborations?.size && /(?:^|[._])bot_collaborate$/.test(m.name)))) : seg.rows;
  const processes = !folded && view !== "verbose" ? displayRows.filter(row => row.kind === "group") : [];
  const hideProcesses = processes.length > 1 && processFolded;
  const visibleRows = folded ? seg.rows.filter((row) => row.kind === "item" && (row.item.type === "delegation" || latest && row.plan)) : displayRows;
  return (
    <section className="turn" data-testid="turn" data-key={seg.key} data-recent={recent || undefined} data-running={seg.running || undefined} data-folded={folded || undefined}>
      {timestamp && <time className="direct-time" dateTime={timestamp} title={new Date(timestamp).toLocaleString()}>
        {new Date(timestamp).toDateString() !== new Date().toDateString() && new Date(timestamp).toLocaleDateString() + " "}{clock(timestamp)}
      </time>}
      {seg.inputs.map((item) => (item.type === "user" ? <UserBubble key={item.id} item={item} /> : null))}
      {finished && seg.rows.length > 0 && (!work || canFold || seg.turn?.state !== "completed") && (
        <button
          type="button"
          className={`turn-fold${canFold ? "" : " static"}${seg.turn?.state === "failed" ? " failed" : seg.turn?.state === "interrupted" ? " stopped" : ""}`}
          data-testid="turn-fold"
          aria-expanded={canFold ? !folded : undefined}
          onClick={() => canFold && onToggle(seg.key)}
          tabIndex={canFold ? 0 : -1}
        >
          <span className="turn-fold-label">{work && seg.turn?.state === "completed" ? "回复过程" : turnLabel(seg.turn)}</span>
          {folded && planIndex >= 0 && <ProcessCounts members={seg.rows.flatMap(row => row.kind === "group" ? row.members : [])} />}
          {canFold && <span className="turn-fold-chev" aria-hidden="true">{folded ? <IconChevronRight /> : <IconChevronDown />}</span>}
        </button>
      )}
      {visibleRows.length > 0 && (
        <div className="turn-work" data-planned-work={plannedWork || undefined} data-turn-running={plannedWork && seg.running ? "" : undefined}>
          {plannedWork && seg.running && <TimelineRailFx />}
          {processes.length > 1 && (
            <button type="button" className="turn-fold" data-testid="process-fold" aria-expanded={!hideProcesses} onClick={() => setProcessFolded(value => !value)}>
              {hideProcesses ? <IconChevronRight /> : <IconChevronDown />}
              <span className="turn-fold-label">本轮执行过程 · {processes.length} 段</span>
              {hideProcesses && <ProcessCounts members={processes.flatMap(row => row.members)} />}
            </button>
          )}
          {visibleRows.map((row, index) => (
            <RowBoundary key={row.key}>
              {hideProcesses && row.kind === "group"
                ? <ProcessActions members={row.members} />
                : <RowView row={row} view={view} flat={plannedWork ? view === "verbose" || index < planIndex : flat} plannedWork={plannedWork} open={openGroups.has(row.key)} toggleGroup={toggleGroup} running={seg.running} busy={busy} highlights={highlights} onApprove={onApprove} onJump={onJump} />}
            </RowBoundary>
          ))}
        </div>
      )}
      {/* What the person answered stays in sight when the turn's work folds away (like their messages). */}
      {folded &&
        seg.rows.map((row) =>
          row.kind === "item" && (row.item.id.startsWith("bot-reply:") || collaborations?.has(row.item.id) || row.item.id.startsWith("i-collaboration-")) ? (
            <StandaloneItem key={row.key} item={row.item} busy={busy} highlights={highlights} onApprove={onApprove} />
          ) : row.kind === "item" && row.item.type === "question" ? (
            <QuestionRecord key={row.key} item={row.item} />
          ) : row.kind === "item" && row.item.type === "compaction" ? (
            <CompactionRow key={row.key} item={row.item} />
          ) : row.kind === "item" && row.item.type === "handoff" ? (
            <HandoffRow key={row.key} item={row.item} />
          ) : null,
        )}
      {seg.answer && <AgentReply item={seg.answer} highlights={highlights(seg.answer.id)} onContextMenu={event => replyMenu.current?.(event)} />}
      {finished && <TurnChanges items={segmentMembers(seg)} />}
      {seg.tail.filter((item) => item.type !== "handoff").map((item) => (
        <RowBoundary key={item.id}>
          <StandaloneItem item={item} busy={busy} highlights={highlights} onApprove={onApprove} />
        </RowBoundary>
      ))}
      {finished && seg.answer && !seg.answer.streaming && (
        <TurnFooter
          replyMenu={replyMenu}
          turnItemId={seg.turn?.state === "completed" ? seg.turn.id : undefined}
          answer={seg.answer}
          turn={seg.turn ?? undefined}
          charge={seg.turn?.state === "completed" ? seg.turn.charge : undefined}
          subs={subagentsUsage(segmentMembers(seg))}
          endedAt={seg.turn?.endedAt}
          model={model}
          always={latest}
        />
      )}
      {turnAction?.(seg.turn?.id, latest)}
      {work && <TurnWork inputs={seg.interleaved ? [...seg.inputs, ...segmentMembers(seg)] : seg.inputs} />}
      {seg.tail.filter((item) => item.type === "handoff").map((item) => (
        <RowBoundary key={item.id}>
          <HandoffRow item={item} />
        </RowBoundary>
      ))}
    </section>
  );
});

function RowView({
  row,
  open,
  toggleGroup,
  view,
  flat,
  plannedWork,
  running,
  busy,
  highlights,
  onApprove,
  onJump,
}: {
  row: Row;
  open: boolean;
  toggleGroup(key: string): void;
  view: TranscriptView;
  flat: boolean;
  plannedWork: boolean;
  running: boolean;
  busy: boolean;
  highlights(id: string): Annotation[];
  onApprove: TranscriptProps["onApprove"];
  onJump(id: string): void;
}) {
  if (row.kind === "group") {
    if (plannedWork && flat) return row.members.map((item) => <MemberRow key={item.id} item={item} view={view} onJump={onJump} inlineFiles />);
    // A single thought needs no header of its own.
    if (!plannedWork && row.members.length === 1 && row.members[0]!.type === "reasoning") return <MemberRow item={row.members[0]!} view={view} onJump={onJump} />;
    return <ProcessGroup members={row.members} open={open} onToggle={() => toggleGroup(row.key)} closed={row.closed} view={view} planned={plannedWork} flat={flat || (!plannedWork && view === "detailed" && !row.closed)} onJump={onJump} />;
  }
  if (row.plan) return <ExecutionPlanCard plan={row.plan} running={running} showSteps={plannedWork} recordedAt={row.item.createdAt} />;
  if (row.item.type === "delegation") return <DelegationRow itemId={row.item.id} onOpen={onJump} renderDelivery={(item) => <DeliveryLine item={item} report />} />;
  return <StandaloneItem item={row.item} busy={busy} highlights={highlights} onApprove={onApprove} />;
}

function StandaloneItem({ item, busy, highlights, onApprove }: { item: SessionItem; busy: boolean; highlights(id: string): Annotation[]; onApprove: TranscriptProps["onApprove"] }) {
  const { collaborations, leadDirectory } = useContext(BotConversation);
  switch (item.type) {
    case "user":
      return <UserBubble item={item} />;
    case "agent":
      return <AgentReply item={item} highlights={highlights(item.id)} />;
    case "approval":
      return <ApprovalCard item={item} busy={busy} onApprove={onApprove} />;
    case "question":
      return <QuestionRecord item={item} />;
    case "error":
      return (
        <div className="msg-error" role="alert" data-testid="msg-error" {...botSurface(() => ({ kind: "error", title: "本轮运行失败", text: item.message, hint: "松手诊断这条报错" }))}>
          <span className="state-dot error" aria-hidden="true" />
          <span className="msg-error-title">本轮运行失败</span>
          <span className="msg-error-text">{item.message}</span>
        </div>
      );
    case "notice":
      if (item.leadOperation) return <LeadOperationCard item={item} operation={item.leadOperation} />;
      if (item.leadPatch) return <LeadPatchCard item={item} patch={item.leadPatch} />;
      if (item.id.startsWith("bot-assignment:")) return <>
        {!item.botSourceItemId && item.message!=="已创建机器人任务" && <div className="msg-user-row"><div className="msg-user">{item.message}</div></div>}
        <TurnWork inputs={[item]} />
      </>;
      if (item.botConversation) return <BotConversationReply item={item}/>;
      if (item.collaborationDecisionId && leadDirectory && collaborations) {
        const decision=leadDirectory.decisions?.find(d=>d.id===item.collaborationDecisionId && d.state==="open" && !d.routedToTaskId && d.audience!=="plane-requester");
        if (decision) return <CollaborationDecisionCard link={leadDirectory.link} decision={decision} notice={item} history={<NoticeRow item={item} />} />;
      }
      if (item.id.startsWith("i-collaborate-") && collaborations?.has(item.id)) return <>{collaborations.get(item.id)}</>;
      return item.id.startsWith("bot-reply:") ? <BotReply item={item} /> : <NoticeRow item={item} />;
    case "compaction":
      return <CompactionRow item={item} />;
    case "handoff":
      return <HandoffRow item={item} />;
    case "command":
      return <CommandRecord item={item} />;
    default:
      return null;
  }
}

/**
 * The person's message: images first, then the annotations it referred to (批注N tags, 2026-10-15), the text, then the
 * files it referenced (both read back from the text), and a small 「AMO 更新」 tag when the Host told the session what
 * changed about its task (2026-10-17; the tag shows the lines on hover).
 */
export const TranscriptSkills = createContext<{ skills: readonly SlashCommand[]; openSkill(name: string): void } | null>(null);

function UserBubble({ item }: { item: Extract<SessionItem, { type: "user" }> }) {
  const skillLinks = useContext(TranscriptSkills);
  const link = useContext(AttachLink);
  const fileLinks = useFileLinks();
  const { text: withoutHandoff } = splitHandoffContext(item.text);
  const { text: sent, update } = splitRoleUpdate(withoutHandoff);
  const revision = item.communication?.kind === "revision" ? item.communication.deliveryReturn : undefined;
  const letter = item.botLetter;
  // A todo mention carries the original references before the Host's private routing instructions.
  const { text: own, refs: annotations } = splitAnnotationRefs(letter?.kind === "mention" ? letter.text : sent);
  const { text: withRefs, refs } = splitFileRefItems(own);
  // Its @ names (快速提交 among them) coloured as in the composer; what the message told the model of them on hover.
  const navigate = useContext(MentionNavigation);
  const roster = useContext(TranscriptBots);
  const { messageAction, collaborations } = useContext(BotConversation);
  if (letter?.kind === "reply" || item.id.startsWith("bot-reply:")) return <>
    <BotReply item={item} />
    {item.delivery && <DeliveryLine item={item} />}
  </>;
  const recipients = letter?.kind === "mention" ? [letter, ...(letter.others ?? [])] : [];
  const botNames = new Map(roster.filter((b) => recipients.some((r) => r.botId === b.id)).map((b) => [b.name, b]));
  const heading = letter && letter.kind !== "mention" ? letter.heading : undefined;
  const contextNotice = !item.fromPerson && item.id.startsWith("i-context-") && sent.startsWith("[AMO_SHARED_CONTEXT:");
  const { text, names, commit, blocks } = splitMentionRefs(contextNotice ? "共同需求已更新，请按最新版本核对任务。" : letter && letter.kind !== "mention" ? letter.text : withRefs);
  const mentionNames = [...names.keys(), ...botNames.keys()];
  // 只使用当前会话实际发现的技能，消息文本不能自行指定要打开的路径。
  function renderText(part: string) {
    if (!skillLinks?.skills.length || !/[$/]/.test(part)) return renderPlainFilePaths(part);
    const { skills, openSkill } = skillLinks;
    let at = 0;
    const parts = [];
    for (const token of skillTokens(part, skills)) {
      if (part[token.start] === "/" && part !== text && !text.startsWith(part)) continue;
      const skill = skills.find(s => s.name === token.name)!;
      const label = part.slice(token.start, token.end);
      const props = { className: "skill-token amo-ref", "data-ref-kind": "skill", "data-ref-tag": REF_KIND_TAGS.skill, title: skill.description };
      parts.push(<Fragment key={token.start}>{renderPlainFilePaths(part.slice(at, token.start))}
        <button type="button" {...props} {...mentionSurface("技能", label)} aria-label={`打开技能 ${skill.name}`} onClick={() => openSkill(skill.name)}>{label}</button>
      </Fragment>);
      at = token.end;
    }
    return at ? [...parts, renderPlainFilePaths(part.slice(at))] : renderPlainFilePaths(part);
  }
  const inline = inlineMessage(text, item.images ?? [], refs, (part) => mentionNames.length
    ? mentionSpans(part, mentionNames).map((p, i) => {
      if (!p.mention) return <Fragment key={i}>{renderText(p.text)}</Fragment>;
      const name = p.text.slice(1);
      const bot = botNames.get(name);
      const detail = names.get(name);
      const target = /^AMO (项目|专题|任务|会话) ([^，\s（]+)/u.exec(detail ?? "");
      const kind = mentionTargetKind(name, detail);
      const tag = REF_KIND_TAGS[kind];
      const tip = kind === "session" ? (detail ? `${p.text}\n${detail}` : p.text) : detail;
      const body = kind === "session" ? <span className="amo-ref-label">{p.text}</span> : p.text;
      const surface = bot ? mentionSurface("机器人", p.text, bot.id) : mentionSurface(tag, p.text, target?.[2]);
      if (navigate && bot) return <button type="button" key={i} {...surface} className="mention-link bot-mention-chip amo-ref" data-ref-kind="bot" data-ref-tag={REF_KIND_TAGS.bot} onClick={() => navigate("机器人", bot.id)}><BotAvatar botId={bot.id} name={name} avatar={bot.avatar} size={18} />{name}</button>;
      if (navigate && target) return <button type="button" key={i} {...surface} className="mention-link mention-token amo-ref" data-ref-kind={kind} data-ref-tag={tag} title={tip} data-testid="msg-mention" onClick={() => navigate(target[1]!, target[2]!)}>{body}</button>;
      return bot ? <span key={i} {...surface} className="bot-mention-chip amo-ref" data-ref-kind="bot" data-ref-tag={REF_KIND_TAGS.bot}><BotAvatar botId={bot.id} name={name} avatar={bot.avatar} size={18} />{name}</span>
        : <span key={i} {...surface} className="mention-token amo-ref" data-ref-kind={kind} data-ref-tag={tag} title={tip} data-testid="msg-mention">{body}</span>;
    })
    : renderText(part));
  const copyable = !!(text.trim() || item.images?.length || refs.length || annotations.length);
  return (
    <><div className="msg-user-row" data-bot-letter={heading ? true : undefined}>
      <div className="msg-user" data-testid="msg-user" data-item-id={item.id} data-copyable={copyable ? "" : undefined}
        {...(text.trim() && botSurface(hit => hit.closest(".msg-image, .file-chip, .icon-btn") ? null : ({ kind: "text", key: item.id, title: "消息正文", text, hint: "松手讨论这段文字" })))}>
        {heading && <strong className="bot-letter-heading">{heading}</strong>}
        {!!item.reportSources?.length && <div className="bot-letter-heading">来自 {item.reportSources.map(source =>
          navigate ? <button type="button" key={source.sessionId} className="mention-link mention-token amo-ref" data-ref-kind="session" data-ref-tag={REF_KIND_TAGS.session}
            {...mentionSurface("会话", source.title, source.sessionId)} title={`打开来源会话 · ${source.title}`} onClick={() => navigate("会话", source.sessionId)}>{source.title}</button>
            : <span key={source.sessionId} {...mentionSurface("会话", source.title, source.sessionId)}>{source.title}</span>)}</div>}
        {inline.images.length ? <MessageImages images={inline.images} /> : null}
        {annotations.length > 0 && (
          <span className="msg-anno-refs">
            {annotations.map((r) => (
              <span key={r.n} className="anno-ref sent amo-ref" data-ref-kind="anno" data-ref-tag={REF_KIND_TAGS.anno} title={`「${r.quote}」\n${r.note}`} data-testid="msg-annotation-ref"
                {...botSurface(() => ({ kind: "text", title: `批注${r.n}`, text: `「${r.quote}」\n${r.note}`, hint: "松手讨论这条批注" }))}>
                批注{r.n}
              </span>
            ))}
          </span>
        )}
        {revision ? <div data-testid="delivery-return-message">
          <strong className="bot-letter-heading">{revision.by === "chat" ? `聊天中提出的修改要求 · 第 ${revision.version} 版` : `${revision.by === "user" ? "用户" : "直属主控"}退回第 ${revision.version} 版`}</strong>
          <Markdown source={revision.review}/>
          <OriginalMessage body={item.communication?.original ?? sent}/>
        </div> : text && (
          <span className="msg-text">
            {inline.parts}
          </span>
        )}
        {contextNotice ? <OriginalMessage body={sent}/> : !revision && item.communication?.original && <OriginalMessage body={item.communication.original} />}
        <MessageFiles files={inline.files} />
        {blocks && (
          <span className={commit ? "msg-role-update quick-commit" : "msg-role-update"} title={blocks} data-testid="msg-mention-brief">
            {commit ? `快速提交 · ${commit.push ? "提交、合并并推送" : "提交、合并，不推送"}` : mentionBrief(blocks)}
          </span>
        )}
        {update && (
          <span className="msg-role-update" title={update} data-testid="msg-role-update">
            AMO 更新：已告诉它任务的变化
          </span>
        )}
        {copyable && (
          <CopyMessageButton label="复制消息" copy={() => copySentMessage({ text: revision?.review ?? item.communication?.original ?? text, refs, images: item.images ?? [], annotations }, link, fileLinks?.workspaceId ?? undefined, fileLinks?.remote)} />
        )}
      </div>
      {item.delivery && <DeliveryLine item={item} />}
      {messageAction?.(item)}
    </div>{collaborations?.get(item.id)}</>
  );
}

function OriginalMessage({ body }: { body: string }) {
  const [open, setOpen] = useState(false);
  return <details className="message-original" onToggle={e => setOpen(e.currentTarget.open)} data-testid="message-original">
    <summary>{open ? "收起原文" : "查看完整原文"} · {body.length.toLocaleString("zh-CN")} 字符</summary>
    {open && <pre>{body}</pre>}
  </details>;
}

/**
 * 立即发送 (2026-11-02): a message sent while the model worked and not read yet (Claude: after its next tool call or at
 * the turn's end; Codex: at its next step), or one whose process went before reading it.
 */
function DeliveryLine({ item, report = false }: { item: Extract<SessionItem, { type: "user" }>; report?: boolean }) {
  const { id: itemId, delivery, deliveryReason: reason, fromPerson, afterTurn } = item;
  const { onDelivery, givingWay, waitsForSubagents } = useContext(DeliveryContext);
  const [asked, setAsked] = useState(false);
  useEffect(() => setAsked(false), [delivery]);
  // `held`: still in Studio's inbox. 立即发送 lets it go before the running turn finishes.
  const held = delivery === "held";
  const expired = delivery === "expired";
  const waiting = delivery === "waiting" || held;
  // 问题 #16: once 立即发送 is under way (this button, or Ctrl+Enter in the composer) the row says so until it is read.
  const interrupting = delivery === "waiting" && (asked || givingWay);
  const forSubagents = delivery === "waiting" && waitsForSubagents;
  const title = expired ? reason ?? "此通知已永久过期，保留历史且不能重新发送。" : interrupting
    ? "正在让模型停下当前这一步，停下后马上读到这条（它手上的命令或输出可能要几秒才收得住）"
    : held
      ? afterTurn
        ? "这条消息已排队，轮到它时会单独开启一轮。"
        : fromPerson
          ? "这一轮是在回答询问或处理通知，你的这条要等它结束后再送进去，不打断它；Studio 重启了也会接着送"
          : "这条是 AMO 替别处转来的（中转回复、值守、传话、子会话的回报…）：等会话这一轮做完再送进去，不打断它；Studio 重启了也会接着送"
      : forSubagents
        ? "DSH 要等它开的子 agent 都跑完，这一轮才结束，这条要等那时才送到。「立即发送」会打断这一轮。不想等的话，让它用 AMO 的子会话（session_start）开子 agent"
        : waiting
        ? "模型还没读到这条：工具调用后或这一轮结束时读到"
        : "这条消息没送进会话（会话的进程没了，或者送的时候出错了），模型没读到它";
  return (
    <div className={`msg-delivery ${delivery}${interrupting ? " interrupting" : ""}`} data-testid="msg-delivery" data-delivery={interrupting ? "interrupting" : delivery}>
      <span className="msg-delivery-state" title={title}>
        {expired ? "已过期 · 保留历史" : interrupting ? "◐ 正在打断当前这一步，停下后马上发出…" : held ? (asked ? "◐ 正在送进去…" : report ? "主会话本轮结束后自动送达" : "◐ 等这一轮结束后送进去") : forSubagents ? "◐ 等子 agent 跑完后送到" : waiting ? "◐ 等待送达" : "! 没送到"}
      </span>
      {reason && <span className="dim">{reason}</span>}
      {onDelivery && !interrupting && !expired && (
        <button
          type="button"
          className="msg-delivery-btn"
          data-testid={waiting ? "send-now" : "resend"}
          disabled={asked}
          title={waiting ? "打断当前这一步，让模型马上读到这条" : "把这条消息再发一次"}
          onClick={async () => {
            setAsked(true);
            if (!await onDelivery(itemId, waiting ? "now" : "resend")) setAsked(false);
          }}
        >
          {waiting ? "立即发送" : asked ? "正在发送…" : "重新发送"}
        </button>
      )}
    </div>
  );
}

/** The 「生成中」 caret: made once, so Markdown's memo sees the same node and skips drawing again. */
const STREAM_CARET = <span className="stream-caret" aria-label="生成中" />;

function AgentReply({ item, highlights, onContextMenu }: { item: AgentItem; highlights: readonly Annotation[]; onContextMenu?: ReplyContextMenu }) {
  const directBot = useContext(DirectConversation)?.bot;
  const files = useFileLinks();
  const surface = useMemo(() => !item.streaming && item.markdown ? replySurface(item.id, item.markdown, !files?.remote) : {},
    [item.id, item.streaming, item.markdown, files?.remote]);
  const message = (
    <div className="msg-agent" data-testid="msg-agent" data-item-id={item.id} data-item-type="agent" data-streaming={item.streaming || undefined}
      {...surface} onContextMenu={onContextMenu}>
      {item.markdown ? <Markdown source={item.markdown} highlights={highlights} {...(item.streaming ? { trailing: STREAM_CARET } : {})} /> : null}
      {item.streaming && !item.markdown ? STREAM_CARET : null}
    </div>
  );
  if (!directBot) return message;
  return <div className="direct-answer">
    <BotAvatar botId={directBot.id} name={directBot.name} avatar={directBot.avatar} size={34}/>
    {message}
  </div>;
}

const APPROVAL_TITLE: Record<ApprovalItem["kind"], string> = { command: "请求执行命令", fileChange: "请求修改文件", permissions: "请求更多权限" };

export function ApprovalCard({ item, busy, onApprove }: { item: ApprovalItem; busy: boolean; onApprove: TranscriptProps["onApprove"] }) {
  const Icon = item.kind === "command" ? IconTerminal : item.kind === "fileChange" ? IconEdit : IconSparkle;
  return (
    <div className="approval pending" data-testid="approval" data-state={item.state}>
      <div className="approval-head">
        <Icon />
        <span className="approval-title">{APPROVAL_TITLE[item.kind]}</span>
        <span className="approval-wait">等待你的确认</span>
      </div>
      <code className="approval-detail">{item.kind === "permissions" && /^Glob\b/iu.test(item.summary) ? "查找文件 · " + item.summary : item.summary}</code>
      {item.detail && <span className="approval-cwd">{item.detail}</span>}
      <div className="approval-actions">
        <button type="button" className="btn-attention" disabled={busy} onClick={() => onApprove(item, "accept")}>
          批准
        </button>
        <button type="button" className="btn-outline-attention" disabled={busy} onClick={() => onApprove(item, "decline")}>
          拒绝
        </button>
      </div>
    </div>
  );
}

// ---- footer -----------------------------------------------------------------------------------------------------

const clock = (iso: string) => {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

/** What the turn's Claude subagents spent (each one's row carries its total), null when it started none that counted. */
export function subagentsUsage(items: readonly SessionItem[]): SubsUsage | null {
  const rows = items.flatMap((i) => (i.type === "subagent" && i.usage ? [i.usage] : []));
  if (!rows.length) return null;
  return rows.reduce((t, u) => ({ count: t.count + 1, input: t.input + u.input, cachedInput: t.cachedInput + u.cachedInput, output: t.output + u.output }), { count: 0, input: 0, cachedInput: 0, output: 0 });
}

type SubsUsage = { count: number; input: number; cachedInput: number; output: number };

function CopyMessageButton({ copy, label }: { copy(): Promise<void>; label: string }) {
  const [result, setResult] = useState<"copying" | "copied" | "failed" | null>(null);
  useEffect(() => {
    if (!result || result === "copying") return;
    const t = setTimeout(() => setResult(null), 1500);
    return () => clearTimeout(t);
  }, [result]);
  const title = result === "copied" ? "已复制" : result === "failed" ? "复制失败，点击重试" : result === "copying" ? "正在复制…" : label;
  return (
    <button type="button" className="icon-btn" aria-label={title} title={title} aria-busy={result === "copying" || undefined} onClick={() => {
      if (result === "copying") return;
      setResult("copying");
      void copy().then(() => setResult("copied"), () => setResult("failed"));
    }}>
      {result === "copied" ? <IconCheck /> : <IconCopy />}
    </button>
  );
}

const chargeNumber = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 });

function formatCharge({ amount, unit }: TurnCharge): string {
  const minimum = 0.0001;
  const belowMinimum = amount > 0 && amount < minimum;
  const value = chargeNumber.format(belowMinimum ? minimum : amount);
  const money = unit === "USD" ? `$${value}` : unit === "CNY" || unit === "RMB" ? `¥${value}` : `${value} ${unit}`;
  return belowMinimum ? `花费低于 ${money}` : `花费约 ${money}`;
}

export const ForkFromReply = createContext<((turnItemId: string, answer: string) => void) | null>(null);

function TurnFooter({ turnItemId, answer, turn, charge, subs, endedAt, model, always, replyMenu }: { turnItemId: string | undefined; answer: AgentItem; turn?: TurnItem; charge?: TurnCharge; subs: SubsUsage | null; endedAt?: string; model: string; always: boolean; replyMenu: React.Ref<ReplyContextMenu> }) {
  const fork = useContext(ForkFromReply);
  const direct = useContext(DirectConversation);
  const quoteReply = direct?.quote;
  const work = useContext(WorkThread);
  const branch = fork && turnItemId ? () => fork(turnItemId, answer.markdown) : undefined;
  const speed = outputSpeed(turn);
  return (
    <div className="turn-foot" data-reveal={always && !direct ? "always" : "hover"} data-testid="turn-foot">
      {quoteReply && <button type="button" className="icon-btn" aria-label="引用回复" title="引用回复" onClick={() => quoteReply(answer.markdown)}><Reply size={15}/></button>}
      <CopyMessageButton copy={() => copyText(answer.markdown)} label="复制回复" />
      {branch && <button type="button" className="icon-btn" aria-label="从这条回复创建分支" title="从这条回复创建分支" onClick={branch}><IconBranch /></button>}
      {work?.enabled && work.sessionId === answer.sessionId &&
        <Discuss link={work.link} source={{kind:"chat",sessionId:work.sessionId,itemId:answer.id}} text={answer.markdown}
          trigger={open => <ReplyMenu contextMenu={replyMenu} className="icon-btn" text={answer.markdown}
            secondary={branch && { label: "从这里分支", icon: <IconBranch/>, run: branch }}
            action={{ label: "发到群里讨论", icon: <MessagesSquare size={15}/>, run: open }}/>} />}
      <span className="turn-foot-time">{clock(endedAt ?? answer.createdAt)}</span>
      {turn?.usage && <UsageButton turn={turn} usage={turn.usage} speed={speed} subs={subs} model={model} />}
      {speed !== null && (
        <span className="turn-foot-speed" title={speedDescription(turn)} data-testid="turn-speed">
          {turn?.decode?.basis ? "约 " : ""}
          {speed} tok/s
        </span>
      )}
      {charge && (
        <span className="turn-foot-speed" title="根据本轮期间的 API Key 扣费变化估算，已核对本轮 Token 用量" data-testid="turn-charge">
          {formatCharge(charge)}
        </span>
      )}
      {subs && (
        <span className="turn-foot-speed" title={`这一轮的 ${subs.count} 个子 agent 另外用了 ${formatTokens(subs.input + subs.output)}（输入 ${n(subs.input)}、输出 ${n(subs.output)}），不在左边的「用量」里`} data-testid="turn-subs-usage">
          子 agent +{formatTokens(subs.input + subs.output)}
        </span>
      )}
    </div>
  );
}

const n = (v: number) => v.toLocaleString("en-US");

function UsageButton({ turn, usage, speed, subs = null, model }: { turn: TurnItem; usage: TurnUsage; speed: number | null; subs?: SubsUsage | null; model: string }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const movableRef = useMovableRef(panel);
  useLayoutEffect(() => {
    const popup = panel.current, anchor = box.current;
    if (!open || !popup || !anchor) return;
    // The transcript clips its scrolling children. The top layer also lets the first
    // reply open downward without moving the person's position in the conversation.
    popup.showPopover();
    const place = () => {
      const rect = anchor.getBoundingClientRect();
      const { width, height } = popup.getBoundingClientRect();
      const above = rect.top - 6 - height;
      const alongside = above < 8 && rect.bottom + height + 14 > innerHeight && rect.right + width + 14 <= innerWidth;
      const top = alongside ? rect.top - height / 2 : above >= 8 ? above : rect.bottom + 6;
      const left = alongside ? rect.right + 6 : rect.left;
      popup.style.top = Math.max(8, Math.min(top, innerHeight - height - 8)) + "px";
      popup.style.left = Math.max(8, Math.min(left, innerWidth - width - 8)) + "px";
    };
    const scroll = (event: Event) => {
      if (event.target instanceof Node && event.target.contains(anchor)) place();
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(popup);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", scroll, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", scroll, true);
      if (popup.matches(":popover-open")) popup.hidePopover();
    };
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !box.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("keydown", close);
    window.addEventListener("mousedown", close);
    return () => {
      window.removeEventListener("keydown", close);
      window.removeEventListener("mousedown", close);
    };
  }, [open]);
  const hit = usage.input ? Math.round((usage.cachedInput / usage.input) * 100) : null;
  return (
    <span className="usage" ref={box}>
      <button type="button" className="usage-pill" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        用量 {formatTokens(usage.input + usage.output)}
      </button>
      {open && (
        <div ref={movableRef} popover="manual" className="usage-panel" role="dialog" aria-label="本轮用量">
          <div data-dialog-grip="" className="usage-title">本轮用量</div>
          <dl>
            {turn.request ? <RequestRows request={turn.request} /> : <><dt>会话模型</dt><dd>{model}</dd><dt>本轮权限</dt><dd data-testid="turn-execution">未核实</dd></>}
            {hit !== null && (
              <>
                <dt>缓存命中</dt>
                <dd>{hit}%</dd>
              </>
            )}
            <dt>未缓存输入</dt>
            <dd>{n(usage.input - usage.cachedInput)} tok</dd>
            <dt>缓存读取</dt>
            <dd>{n(usage.cachedInput)} tok</dd>
            <dt>输出</dt>
            <dd>
              {n(usage.output)} tok{usage.reasoning ? `（其中推理 ${n(usage.reasoning)}）` : ""}
            </dd>
            {speed !== null && (
              <>
                <dt>输出速度</dt>
                <dd title={speedDescription(turn)}>{turn.decode?.basis ? "约 " : ""}{speed} tok/s{turn.decode?.basis === "request" ? "（含等待）" : ""}</dd>
              </>
            )}
            {subs && (
              <>
                <dt>子 agent（{subs.count} 个）</dt>
                <dd data-testid="usage-subs">
                  输入 {n(subs.input)} · 输出 {n(subs.output)} tok
                </dd>
                <dt>连同子 agent</dt>
                <dd>{formatTokens(usage.input + usage.output + subs.input + subs.output)}</dd>
              </>
            )}
            {usage.context !== undefined && (
              <>
                <dt>上下文</dt>
                <dd>
                  {formatTokens(usage.context)}
                  {usage.contextWindow ? ` / ${formatTokens(usage.contextWindow)} · ${Math.round((usage.context / usage.contextWindow) * 100)}%` : " tok"}
                </dd>
              </>
            )}
          </dl>
          {turn.timing && <TimingBreakdown timing={turn.timing} tokens={turn.decode?.tokens ?? 0} total={usage.output} />}
        </div>
      )}
    </span>
  );
}

// ---- running status ---------------------------------------------------------------------------------------------

/**
 * The live line at the bottom while the session works: the runner, the elapsed time and (once known) the speed.
 * `awaiting`: what the session waits for from the person ("等待你的确认", "等你回答"), or null while it works. While the
 * CLI retries a model request or compacts the context, the line says so instead (stage 12, S12-E).
 */
function RunningStatus({ session, turn, awaiting, compacting }: { session: Session; turn: TurnItem | null; awaiting: string | null; compacting: boolean }) {
  const startedAt = turn?.startedAt;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const start = startedAt ? Date.parse(startedAt) : NaN;
  const speed = outputSpeed(turn ?? undefined);
  const retry = turn?.retry;
  const label = awaiting
    ? awaiting
    : retry
      ? `正在重试 ${retry.attempt}${retry.max ? `/${retry.max}` : ""} · ${retry.reason}`
      : compacting
        ? "正在压缩上下文…"
        : Number.isFinite(start)
      ? `正在工作，用时 ${formatDuration(Math.max(1000, now - start))}${speed !== null ? ` · ${turn?.decode?.basis ? "约 " : ""}${speed} tok/s` : ""} ···`
      : "正在工作";
  return (
    <div className="run-status" data-testid="run-status" data-retrying={retry ? "" : undefined}>
      <span className="sr-only" role="status" aria-live="polite">
        {awaiting ?? "正在工作"}
      </span>
      {awaiting ? <img className="run-bot" src="./icon.svg" alt="" aria-hidden="true" /> : <TaskRunner sessions={[session]} />}
      <Shimmer active={!awaiting} className="run-text">
        {label}
      </Shimmer>
    </div>
  );
}
