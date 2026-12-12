import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type ReactNode, type SetStateAction } from "react";
import { readComposerDraft, writeSessionDraft } from "./sessionDraft.js";
import { splitAnnotationRefs, splitHandoffContext, splitRoleUpdate, type Annotation, type ApprovalDecision, type BotDestination, type DecisionRequest, type ModelProfile, type Session, type SessionItem, type SessionPreset, type SlashCommand, type SubsessionNote, type SubsessionSetup, type Task, type Workspace } from "@amo-studio/protocol";
import { call, copyText, HostApiError, type HostLink } from "../host/client.js";
import { SessionOptionsBar } from "../chat/SessionOptionsBar.js";
import { SessionGoalBar, useSessionGoal } from "../chat/SessionGoal.js";
import { GoalTag } from "../chat/GoalTag.js";
import { goalCommand } from "../chat/goalMode.js";
import { sessionModel, useSessionChoices } from "../lib/choices.js";
import { useSettings } from "../settings/useSettings.js";
import { readSelection, type SelectionAnchor } from "../lib/selection.js";
import { ReplyNav } from "./ReplyNav.js";
import { navHistory } from "../shell/navHistory.js";
import { FindBar } from "../gitreview/FindBar.js";
import { REVEAL_ITEM_EVENT, Transcript, type DeliveryAction } from "../chat/Transcript.js";
import { SubagentStatusContext } from "../chat/ProcessRows.js";
import { DelegationDock, DelegationRows } from "../chat/DelegatedSessions.js";
import { delegationProgress, withDelegationHistory } from "../chat/delegations.js";
import { useScrollOnSend, useTranscriptView } from "../chat/prefs.js";
import { chatEnterAction, NEWLINE_SHORTCUTS, PRIMARY_ENTER_LABELS, primaryEnterKey, sendChord, useEnterMode, useFollowupMode, useNewlineShortcut } from "../chat/inputPrefs.js";
import { IconArrowDown, IconArrowUp, IconStop } from "../chat/icons.js";
import { sessionStats, type ApprovalItem } from "../chat/turns.js";
import { restoreMessageDraft, useAttachments } from "../attach/useAttachments.js";
import { AttachmentInput } from "../attach/AttachmentInput.js";
import type { ResourceInputHandle } from "../attach/ResourceInput.js";
import { resourceMessage } from "../attach/inlineResources.js";
import { splitFileRefItems } from "../attach/refs.js";
import { mentionSpans, splitMentionRefs } from "../attach/mentions.js";
import { AttachLink } from "../attach/MessageAttachments.js";
import { MentionList, useComposerMentions } from "../attach/useMentions.js";
import { FileSelector } from "../attach/FileSelector.js";
import { SubSessionDialog } from "../attach/SubSessionDialog.js";
import { QuickCommitDialog } from "../attach/QuickCommitDialog.js";
import { PromptTemplateDialog, remoteTaskTemplates } from "../attach/PromptTemplateDialog.js";
import { markFileMessage } from "../marks/open.js";
import { QuestionCard } from "../chat/questions/QuestionCard.js";
import { DecisionPrompt, SessionDecisions } from "../collab/DecisionPanel.js";
import { PlanReviewBar, sendRevision } from "../chat/questions/PlanReview.js";
import { WakeBar } from "../chat/WakeBar.js";
import { ContextHint } from "../chat/ContextHint.js";
import { QuestionSeatContext } from "../chat/questions/QuestionRecord.js";
import { AnnotationBubble, contentRect, SelectionBar, type BubbleTarget, type ContentRect } from "../review/AnnotationBubble.js";
import { annotationAt, annotationRect, flashAnnotation, highlightsSupported, useAnnotationHighlights } from "../review/highlights.js";
import { pinScroll, READ_HERE_EVENT } from "../lib/scrollPin.js";
import { checkDrawnAfterSend } from "../chat/drawnCheck.js";
import { readPlaceOf, restoreReadPlace, type ReadPlace } from "./readPlace.js";
import { unansweredPrompt } from "./takeBack.js";
import type { AnnotationRefs } from "../review/annotationRefs.js";
import { pendingQuestion } from "../chat/questions/flow.js";
import { SlashMenu, useSlashCommands } from "../chat/cli/SlashMenu.js";
import { BackgroundTasks, latestSuggestionItem } from "../chat/cli/ComposerExtras.js";
import { useChatSettings } from "../chat/cli/chatSettings.js";
import { openReview } from "../gitreview/open.js";
import { awaitsPerson, useMarkSessionSeen, useSessionSeen } from "../lib/sessionSeen.js";
import { cameFromFocus, forgetFocusJump } from "../lib/focusJump.js";
import { TurnStartHint, useTurnStartHint } from "./TurnStartHint.js";
import { useAnnotationMarks } from "./annotationMarks.js";
import { AnnotationRefChips, ComposerStats, composerPlaceholder } from "./ThreadParts.js";
import { BotConversation, useBotRequests, withBotReplies } from "../bots/BotRequests.js";
import type { LeadDirectory } from "../bots/LeadAppointment.js";
import { TranscriptBots } from "../bots/BotAvatar.js";
import { BotChatEmpty } from "../bots/BotWorkspaceChat.js";
import { LocalBotTicket, ticketDraftText, type LocalBotTicketSeed } from "../bots/LocalBotTicket.js";
import { ContextMenu } from "../lib/ContextMenu.js";
import type { StudioBot } from "@amo-studio/protocol";

/** Studio's /compact, as the 压缩 button runs it. */
const COMPACT: SlashCommand = { name: "compact", description: "", group: "studio" };
/** A draft is kept this long after typing stops. */
const DRAFT_SAVE_MS = 400;
/** A message on its way this long: the composer's hint says so; this long with no answer: its text comes back (send). */
const SEND_SLOW_MS = 3000;
const SEND_GIVE_UP_MS = 30_000;

function readTicketPassage() {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed) return null;
  const owner = (node: Node | null) => (node instanceof Element ? node : node?.parentElement)?.closest<HTMLElement>("[data-item-id]");
  const item = owner(selection.anchorNode);
  const text = selection.toString().trim();
  return item && item === owner(selection.focusNode) && text ? { id: item.dataset.itemId, text } : null;
}

interface ThreadProps {
  link: HostLink;
  leadDirectory?: LeadDirectory;
  leadReadOnly?: boolean;
  lockPermission?: boolean;
  messageAction?: React.ContextType<typeof BotConversation>["messageAction"];
  turnAction?: React.ContextType<typeof BotConversation>["turnAction"];
  localTicketBot?: StudioBot;
  bots: readonly StudioBot[];
  botsEnabled: boolean;
  botBlock?: string;
  emptyBot?: StudioBot;
  botChat?: boolean;
  composerNotice?: ReactNode;
  session: Session | null;
  /** The task was filed with this sentence (放进待办): shown while it has no session; its first session starts with it. */
  firstMessage?: string;
  /** The session's model profile (its account mark and models). */
  profile?: ModelProfile;
  /** Every model profile: 开子会话… in the / menu picks one. */
  profiles?: readonly ModelProfile[];
  /** 设置 → 子会话: the person's notes on models as sub-sessions. */
  subsessionNotes?: readonly SubsessionNote[];
  /** Tasks the composer can @ (the message then says which AMO tasks they are). */
  tasks?: readonly Task[];
  /** Sessions the composer can @ (those of the same project or topic are offered). */
  sessions?: readonly Session[];
  /** Projects the composer can @ once something is typed (2026-10-29; the message then says which folder). */
  projects?: readonly Workspace[];
  /** 常用预设, shown as chips for sessions on the same profile. */
  presets: readonly SessionPreset[];
  items: readonly SessionItem[];
  /** Unsent annotations are highlighted in the replies they point at. */
  annotations: readonly Annotation[];
  /** The annotations the next message refers to (批注N tags in the composer, 2026-10-15). */
  annotationRefs?: AnnotationRefs;
  model: string;
  busy: boolean;
  onApprove(item: ApprovalItem, decision: ApprovalDecision): void;
  onJump(sessionId: string): void;
  /** `subsessions`: the 子会话设定 the message names (2026-11-05). */
  onSend(text: string, attachments: string[], delivery: { now: boolean; afterTurn: boolean }, subsessions: SubsessionSetup[]): Promise<boolean>;
  onInterrupt(): void;
  /** 立即发送 a waiting message / 重新发送 one never read (the buttons under it). */
  onDelivery?(itemId: string, action: DeliveryAction): void;
  /** Annotating in place (the bubble by the selection): resolve true once saved. */
  onSaveAnnotation(anchor: SelectionAnchor, note: string): Promise<boolean>;
  /** 书签 (2026-10-19) on the selection bar: the selected passage under the session's topic. */
  onBookmark?(anchor: SelectionAnchor): void;
  /** 后退 back to this session: where it had been read (readPlace), restored once its messages are in. */
  initialScroll?: ReadPlace;
  /** Opened at a bookmarked passage (书签): it scrolls there, so no hint about where the turn starts. */
  atPassage?: boolean;
  onEditAnnotation(id: string, note: string): Promise<boolean>;
  onDeleteAnnotation(id: string): void;
  /** A command or another action of the composer failed (stage 12, S12-E). */
  onError?(text: string): void;
  /** Open decisions of this session (AMO decision_request), answered in the question popup. */
  decisions?: readonly DecisionRequest[];
  /**
   * 远程 (step 2): the session is a copy of one on another computer. `blocked`: why nothing can be sent or answered now
   * (that computer is away: the draft stays, the send button greys); `revoked`: the grant is gone, read only.
   */
  remote?: { blocked: string | null; revoked: boolean };
}


/** Conversation of one session plus its composer. */
export function Thread({ link, bots, botsEnabled, botBlock, emptyBot, botChat = false, composerNotice, presets, session, firstMessage, profile, profiles = [], subsessionNotes = [], tasks = [], sessions = [], projects, items, annotations, annotationRefs, model, busy, onApprove, onJump, onSend, onInterrupt, onDelivery, onSaveAnnotation, onEditAnnotation, onDeleteAnnotation, onBookmark, initialScroll, atPassage = false, onError, decisions = [], remote, leadDirectory, leadReadOnly, lockPermission, messageAction, turnAction, localTicketBot }: ThreadProps) {
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  // The composer's text, kept per session across switching and restarts (sessionDraft.ts).
  const sessionId = session?.id ?? null;
  const [ticket, setTicket] = useState<(LocalBotTicketSeed & { sessionId: string | null; clearDraft?: string })>();
  const [ticketMenu, setTicketMenu] = useState<{ x: number; y: number; sessionId: string | null; seed: LocalBotTicketSeed }>();
  const [ticketPassage, setTicketPassage] = useState<{ at: ContentRect; text: string; sessionId: string | null }>();
  const [held, setHeld] = useState(() => readComposerDraft(sessionId));
  const composer = held.id === sessionId ? held : readComposerDraft(sessionId);
  const draft = composer.text;
  // Kept a moment after typing stops, not on every key (2026-10-20: each key read, sorted and wrote every session's
  // draft); written at once when the session changes or the page goes.
  const pendingDraft = useRef<typeof composer | null>(null);
  const draftTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const flushDraft = useCallback(() => {
    clearTimeout(draftTimer.current);
    const p = pendingDraft.current;
    pendingDraft.current = null;
    if (p) writeSessionDraft(p.id, p.text, Date.now(), p.goal, p.goalBudget);
  }, []);
  useEffect(() => {
    window.addEventListener("pagehide", flushDraft);
    return () => {
      window.removeEventListener("pagehide", flushDraft);
      flushDraft();
    };
  }, [sessionId, flushDraft]);
  const setDraft = useCallback(
    (v: SetStateAction<string>, goalMode?: boolean, goalBudget?: string) =>
      setHeld((h) => {
        const previous = h.id === sessionId ? h : readComposerDraft(sessionId);
        const text = typeof v === "function" ? v(previous.text) : v;
        const next = { id: sessionId, text, goal: goalMode ?? previous.goal, goalBudget: goalMode === false ? "" : goalBudget ?? previous.goalBudget };
        pendingDraft.current = next;
        clearTimeout(draftTimer.current);
        draftTimer.current = setTimeout(flushDraft, DRAFT_SAVE_MS);
        return next;
      }),
    [sessionId, flushDraft],
  );
  const view = useTranscriptView();
  const input = useRef<ResourceInputHandle>(null);
  const attach = useAttachments(link, { text: draft, insert: (text) => input.current?.insert(text) });
  // 找文件: the selector, opened with Ctrl+P or from the @ list (with what was typed after @).
  const [finding, setFinding] = useState<{ query: string } | null>(null);
  const canMentionBot = botsEnabled && !botBlock && !!session && !remote && !session.archivedAt;
  const availableBots = useMemo(() => canMentionBot ? bots.filter((bot) => bot.enabled && (bot.taskId === null || bot.taskId !== session?.taskId)) : [], [bots, canMentionBot, session?.taskId]);
  const lastBotReply = items.findLast((item) => item.id.startsWith("bot-reply:"))?.id;
  const botRequests = useBotRequests(link, remote ? null : sessionId, lastBotReply);
  const startedHere = useMemo(() => sessionId ? sessions.filter((child) => child.startedBy === sessionId) : [], [sessionId, sessions]);
  const conversationItems = useMemo(() => withDelegationHistory(withBotReplies(items, botRequests.rows), startedHere), [items, botRequests.rows, startedHere]);
  const delegations = useMemo(() => delegationProgress(conversationItems, session, startedHere), [conversationItems, session, startedHere]);
  const delegationRows = useMemo(() => ({ rows: delegations.rows, profiles }), [delegations.rows, profiles]);
  const openFromTranscript = (id: string) => {
    if (sessionId && scroller.current) navHistory.noteScroll(sessionId, readPlaceOf(scroller.current));
    onJump(id);
  };

  const locateDelegation = (id: string) => {
    const container = scroller.current;
    if (!container) return;
    const locate = (retry: boolean) => {
      if (scroller.current !== container || !container.isConnected) return;
      const row = container.querySelector<HTMLDetailsElement>(`details[data-item-id="${CSS.escape(id)}"]`);
      if (!row) {
        if (retry) {
          window.dispatchEvent(new CustomEvent(REVEAL_ITEM_EVENT, { detail: id }));
          requestAnimationFrame(() => requestAnimationFrame(() => locate(false)));
        }
        return;
      }
      row.open = true;
      row.querySelector("summary")?.focus({ preventScroll: true });
      pinScroll(container, () => row.getBoundingClientRect().top - container.getBoundingClientRect().top - 16);
    };
    requestAnimationFrame(() => locate(true));
  };
  const botSend = useRef<{ key: string; id: string } | undefined>(undefined);
  const [sendingBot, setSendingBot] = useState(false);
  const [botDestinations, setBotDestinations] = useState<Record<string, string>>({});
  const [botMenu, setBotMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const [delegateBot, setDelegateBot] = useState(true);
  const canDelegateBot = session?.kind === "main" && !bots.some((bot) => bot.taskId && bot.taskId === session.taskId);
  const [botChats, setBotChats] = useState<Session[]>([]);
  const mentions = useComposerMentions({
    link,
    text: draft,
    setText: setDraft,
    tasks,
    bots: availableBots,
    sessions,
    current: session,
    onFile: (path) => attach.addFiles([path]),
    onFind: (query) => setFinding({ query }),
    onMark: (ref) => attach.addRefs([ref]),
    inlineFiles: true,
    subsession: !composer.goal,
    commit: !composer.goal,
    ...(projects ? { projects } : {}),
  });
  const pickedBots = mentions.bots(draft);
  const pickedIds = new Set(pickedBots.map((bot) => bot.id));
  const selectedBots = availableBots.filter((bot) => pickedIds.has(bot.id));
  const selectedBot = selectedBots.find((bot) => bot.id === botMenu?.id);
  const selectedBotId = selectedBot?.id;
  useEffect(() => {
    setBotMenu(null);
    setBotDestinations({});
    setDelegateBot(true);
  }, [sessionId, pickedBots.length === 0]);
  useEffect(() => {
    setBotChats([]);
    if (!selectedBotId) return;
    let current = true;
    void call(link, "GET /api/bots/:id/chats", { id: selectedBotId }).then((rows) => { if (current) setBotChats(rows.filter((chat) => !chat.archivedAt)); }).catch(() => {});
    return () => { current = false; };
  }, [link, selectedBotId, sessionId]);
  // `/` opens commands and skills; `$` completes skill mentions at the caret.
  const ticketActions = localTicketBot && !botBlock && session?.writer === "workbench" ? [{ name: "开工单", description: "创建本地工单", select: () => openTicket({}, /^\s*\/开?工?单?\s*$/u.test(draft) ? draft : undefined) }, ...mentions.actions] : mentions.actions;
  const goal = useSessionGoal(link, session);
  const settings = useSettings(link);
  const { choices } = useSessionChoices(link, session, profile);
  const canGoal = !!goal?.supported && !botChat && !leadReadOnly && session?.writer === "workbench";
  const continuous = canGoal && session.runtime === "codex" && settings?.modelPrefs?.[session.profileId]?.continuousMode === true && !!choices && !!sessionModel(choices, session.options)?.efforts.length;
  const goalMode = canGoal && composer.goal;
  const goalUnavailable = goal?.error || goal?.state?.unavailable;
  const setGoalMode = (on: boolean) => {
    setDraft(text => text, on);
    goal?.updateDraft({ note: null });
    if (on) goal?.refresh();
  };
  const chat = useChatSettings(link);
  const suggestionItem = useMemo(() => latestSuggestionItem(items), [items]);
  const [dismissedSuggestionId, setDismissedSuggestionId] = useState<string | null>(null);
  useEffect(() => setDismissedSuggestionId(null), [session?.id]);
  const compacting = useMemo(() => items.some((i) => i.type === "compaction" && i.state === "running"), [items]);
  const resetAttach = attach.reset;
  useEffect(() => resetAttach(), [session?.id, resetAttach]);
  useEffect(() => setFinding(null), [session?.id]);
  const [dragging, setDragging] = useState(false);

  // A question the agent waits on opens as a card over the conversation (a second-level popup: the conversation and
  // the composer keep their place; a plan review sits above the composer instead). It can be folded to a strip, or
  // closed and opened again from its row in the conversation; "要修改" turns the composer into the feedback box.
  const asked = useMemo(() => pendingQuestion(items), [items]);
  const [hiddenCards, setHiddenCards] = useState<ReadonlySet<string>>(new Set());
  const [decisionId, setDecisionId] = useState<string | null>(null);
  const [revising, setRevising] = useState<string | null>(null);
  useEffect(() => {
    setHiddenCards(new Set());
    setDecisionId(null);
    setRevising(null);
  }, [session?.id]);
  const planReview = asked?.source === "plan-review" ? asked : null;
  const isRevising = !!planReview && revising === planReview.id;
  const slash = useSlashCommands({ link, session, text: draft, setText: setDraft, actions: goalMode ? mentions.actions : ticketActions, completionOnly: goalMode,
    goal: canGoal && !isRevising ? { continuous, select: () => setGoalMode(true) } : undefined,
    onComplete: (caret) => requestAnimationFrame(() => input.current?.setSelectionRange(caret, caret)), onRun: (command, args) => void runCommand(command, args) });
  const seat = useMemo(
    () => ({
      isOpen: (id: string) => asked?.id === id && asked.source !== "plan-review" && !hiddenCards.has(id),
      reopen: (id: string) =>
        setHiddenCards((cur) => {
          const next = new Set(cur);
          next.delete(id);
          return next;
        }),
    }),
    [asked, hiddenCards],
  );
  const nativeQuestionOpen = !!asked && seat.isOpen(asked.id);
  const decision = decisions.find((d) => d.id === decisionId && !hiddenCards.has(d.id)) ?? decisions.find((d) => !hiddenCards.has(d.id));
  const hideCard = (id: string) => setHiddenCards((cur) => new Set(cur).add(id));
  const openDecision = (id: string) => {
    setDecisionId(id);
    setHiddenCards((cur) => {
      const next = new Set(cur);
      next.delete(id);
      if (asked) next.add(asked.id);
      return next;
    });
  };

  // Annotating in place: a bar by a fresh selection in a reply, then the bubble to write in (or to change a note, from
  // its highlighted passage).
  const [bar, setBar] = useState<{ anchor: SelectionAnchor; at: ContentRect } | null>(null);
  const [bubble, setBubble] = useState<BubbleTarget | null>(null);
  useEffect(() => {
    setBar(null);
    setBubble(null);
  }, [session?.id]);
  const selectionRect = (): ContentRect | null => {
    const sel = window.getSelection();
    const el = scroller.current;
    if (!el || !sel || sel.rangeCount === 0) return null;
    const r = sel.getRangeAt(0).getBoundingClientRect();
    return r.width || r.height ? contentRect(el, r) : null;
  };
  const inBubble = (t: EventTarget | null) => t instanceof Element && !!t.closest(".anno-bubble, .sel-bar");

  const sources = new Map(items.filter((i) => i.type === "agent").map((i) => [i.id, (i as { markdown: string }).markdown]));
  // Painted: the unsent ones, and sent ones the next message refers to again; each gets its 批注N mark.
  const shownAnnotations = annotations.filter((a) => !a.sentAt || annotationRefs?.has(a.id));
  useAnnotationHighlights(scroller, shownAnnotations, sources);
  const marks = useAnnotationMarks(scroller, shownAnnotations, annotations);
  const quoteToDraft = (quote: string) =>
    setDraft((d) => `${d.trim() ? `${d.trimEnd()}\n\n` : ""}${quote.split("\n").map((l) => `> ${l}`).join("\n")}\n\n`);

  // Keep following the bottom while new output arrives, unless the person scrolled up to read. Content also grows
  // without new items (a group opening, a running command's output), so watch its size as well.
  const toBottom = () => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  };
  useLayoutEffect(toBottom, [items, session?.status]);
  // 后退 back here: where it had been read, not the end; once the messages are in.
  const restoreTo = useRef(initialScroll);
  // …and the first "a new session: follow its end" below is not for this one.
  const keepRestored = useRef(initialScroll !== undefined);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (restoreTo.current === undefined || !el || !items.length) return;
    stick.current = false;
    restoreReadPlace(el, restoreTo.current);
    restoreTo.current = undefined;
    setAtBottom(el.scrollHeight - el.scrollTop - el.clientHeight < 40);
  }, [items]);
  // Where it is read, noted for 后退 once a frame while it scrolls.
  const noting = useRef(0);
  useEffect(() => () => cancelAnimationFrame(noting.current), []);
  // Scrolled to a passage or an annotation (scrollToBox): stop following the end at once.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const stay = () => {
      stick.current = false;
      setAtBottom(el.scrollHeight - el.scrollTop - el.clientHeight < 40);
    };
    el.addEventListener(READ_HERE_EVENT, stay);
    return () => el.removeEventListener(READ_HERE_EVENT, stay);
  }, [session?.id]);
  useEffect(() => {
    const el = scroller.current?.firstElementChild;
    if (!el) return;
    const ro = new ResizeObserver(toBottom);
    ro.observe(el);
    return () => ro.disconnect();
  }, [session?.id]);
  useEffect(() => {
    // Not for a place gone back to (its reading place was just restored).
    if (keepRestored.current) {
      keepRestored.current = false;
      return;
    }
    stick.current = true;
    setAtBottom(true);
  }, [session?.id]);
  // 发送后跳到最新 (设置 → 界面): a message sent goes straight to the end, wherever the conversation was being read,
  // and the reply is followed. Right away, and once more after the cleared composer and the new message have laid
  // out (a scroll event in between would otherwise turn following off). Off: the reading place stays.
  const jumpOnSend = useScrollOnSend();
  const jumpToEnd = () => {
    if (scroller.current) checkDrawnAfterSend(scroller.current, session?.id);
    if (!jumpOnSend) return;
    const el = scroller.current;
    stick.current = true;
    setAtBottom(true);
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    requestAnimationFrame(() => {
      stick.current = true;
      el.scrollTop = el.scrollHeight;
    });
  };

  // A Claude subagent has no conversation of its own; it is followed from its parent session. So is a DSH one
  // (2026-11-06): Studio shows it from DSH's log; messages to it go through its parent (DSH's send_message).
  const claudeSub = (session?.runtime === "claude" || session?.runtime === "dsh") && session.kind === "sub";
  // 远程 (step 2): a copy of another computer's session — its subagents follow their parent there too, a revoked one is
  // only read, and while that computer is away nothing goes out (what is typed stays).
  const isRemote = session?.runtime === "remote";
  const remoteSub = isRemote && session.kind === "sub";
  const blocked = isRemote ? (remote?.blocked ?? null) : botBlock ?? null;
  const readOnly = !session || claudeSub || remoteSub || !!remote?.revoked || !!leadReadOnly || session.writer === "archived" || session.writer === "terminal-handoff";
  // An archived session has no composer (stage 14): the task page's banner says so and restores it.
  const archived = !!session && (session.writer === "archived" || !!session.archivedAt);
  const generating = !!session && (session.status === "running" || session.status === "awaiting-approval" || session.status === "awaiting-answer");
  // Opened to deal with it (2026-10-21): it waited for the person or had ended unseen, judged as it opens, before
  // opening it counts as seeing it; or Focus just sent the person here for it. Not when it opens at a place of its own
  // (后退, a bookmarked passage).
  const seenData = useSessionSeen();
  // The ▸ rows' subagents, by session id (their status shows on the row).
  const waitsForSubagents = session?.runtime === "dsh" && sessions.some((s) => s.parentId === session.id && s.kind === "sub" && s.status === "running");
  const subagentStatus = useMemo(() => {
    const byId = new Map(sessions.filter((s) => s.kind === "sub").map((s) => [s.id, s.status]));
    return (id: string) => byId.get(id);
  }, [sessions]);
  const arrival = useRef<{ id: string | null; awaits: boolean }>({ id: null, awaits: false });
  if (session && arrival.current.id !== session.id) arrival.current = { id: session.id, awaits: initialScroll === undefined && !atPassage && (awaitsPerson(session, sessions, seenData) || (cameFromFocus(session.id) && session.status !== "running")) };
  useEffect(() => {
    if (sessionId) forgetFocusJump(sessionId);
  }, [sessionId]);
  const loaded = !!session && items.length > 0 && items[items.length - 1]!.sessionId === session.id;
  const turnStart = useTurnStartHint(scroller, sessionId, generating, arrival.current.id === sessionId && arrival.current.awaits, loaded);
  // Focus lists replies that ended while the person was elsewhere; looking at the session here clears them there.
  useMarkSessionSeen(session);
  const [enterMode] = useEnterMode();
  const [newline] = useNewlineShortcut();
  const [followupMode] = useFollowupMode();
  const canInsert = session?.runtime !== "dsh" && session?.runtime !== "pi";
  const queueAfterTurn = followupMode === "queue";
  const alternate = NEWLINE_SHORTCUTS[sendChord(newline)];
  const multiline = draft.includes("\n");
  const sendKey = primaryEnterKey(enterMode, newline, multiline);
  const sendKeys = `${PRIMARY_ENTER_LABELS[sendKey]} 发送${enterMode === "multiline" ? (multiline ? "多行消息" : "单行消息") : ""}`;
  const newlineKeys = sendKey === "plain" ? NEWLINE_SHORTCUTS[newline] : `Enter 或 ${NEWLINE_SHORTCUTS[newline]}`;
  const followupHint = queueAfterTurn || !canInsert ? "本轮结束后发出" : session?.runtime === "claude" ? "工具调用后或本轮结束后读到" : "插入当前回合";
  const placeholder = remoteSub
    ? "子 agent 不能单独接收消息，请在父会话里继续。"
    : blocked
      ? `${blocked}${readOnly ? "" : "（可以先写好）"}`
      : composerPlaceholder({ readOnly, claudeSub, isRevising, planReview: !!planReview, sendKeys, newlineKey: newlineKeys });
  const stats = useMemo(() => sessionStats(items), [items]);
  const sendLabel = goalMode ? (goal?.goal ? "更新目标" : "发送目标") : generating ? (queueAfterTurn || !canInsert ? "排队" : "插话") : "发送";
  // 立即发送 (2026-11-02): Claude and Codex (a remote copy's computer says what it can); DSH waits for the turn's end.
  const sendsNow = generating && !readOnly && !planReview && !isRevising && !goalMode;
  const oppositeHint = sendsNow && canInsert ? ` · Ctrl+Shift+Enter ${queueAfterTurn ? "插话" : "排队"}` : "";
  const immediateHint = sendsNow && enterMode === "send" ? ` · ${alternate} 立即发送` : "";
  // 问题 #16 (2026-11-03): 停止 and 立即发送 ask the model to stop, and it can take a few seconds to (a command or a reply
  // in flight); until the turn ends the composer and the waiting message say so, so it does not read as failed.
  const [haltAsked, setHaltAsked] = useState<{ sessionId: string; kind: "stop" | "now" } | null>(null);
  /** The session a message of the person's has been on its way to for SEND_SLOW_MS (send). */
  const [sending, setSending] = useState<string | null>(null);
  useEffect(() => {
    if (!generating) setHaltAsked(null);
  }, [generating]);
  const halting = generating && haltAsked && haltAsked.sessionId === session?.id ? haltAsked.kind : null;
  const askHalt = (kind: "stop" | "now") => session && setHaltAsked((cur) => (cur?.sessionId === session.id && cur.kind === "stop" ? cur : { sessionId: session.id, kind }));
  // Kept the same between keystrokes, as the Transcript is drawn again only when its props change (2026-10-20).
  const halt = useRef(askHalt);
  halt.current = askHalt;
  const deliver = useCallback(
    (itemId: string, action: DeliveryAction) => {
      if (action === "now") halt.current("now");
      onDelivery?.(itemId, action);
    },
    [onDelivery],
  );
  // Images must finish uploading (or be removed when they failed) before the message can go.
  const attachHold = attach.uploading ? "图片上传中…" : attach.failed ? "有图片上传失败，移除后再发送" : "";
  const referring = !isRevising && (annotationRefs?.list.length ?? 0) > 0;
  const canSend = !readOnly && !blocked && !attachHold && !(goalMode && (goal?.draft.busy || !!goalUnavailable || !goal?.state)) && (!!draft.trim() || (!attach.empty && !isRevising) || referring);
  const canOpenTicket = !!localTicketBot && !!leadDirectory && !readOnly && !blocked;
  function openTicket(seed: LocalBotTicketSeed = {}, clearDraft?: string) {
    if (canOpenTicket) setTicket({ ...seed, sessionId, clearDraft });
  }
  const activeSuggestion =
    suggestionItem &&
    dismissedSuggestionId !== suggestionItem.id &&
    chat.settings.promptSuggestions &&
    !generating &&
    !readOnly &&
    !blocked &&
    !planReview &&
    !asked &&
    !decision &&
    !goalMode &&
    !draft &&
    attach.empty &&
    !referring
      ? suggestionItem
      : null;
  function acceptSuggestion(text: string) {
    setDraft(text);
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.setSelectionRange(text.length, text.length);
    });
  }

  /** "要修改": text already typed goes at once; otherwise the composer collects it. */
  async function revise(feedback: string): Promise<boolean> {
    if (!session || !planReview) return false;
    if (attach.images.length) {
      onError?.("计划的修改意见暂时不能带图片：请先移除图片，或取消修改后用普通消息发送。文字和文件会保留。");
      return false;
    }
    const message = resourceMessage(feedback, []).text;
    setDraft("");
    const failed = await sendRevision(link, session.id, planReview.id, message);
    if (failed) {
      setDraft((d) => d.trim() ? d : feedback);
      onError?.(failed);
      return false;
    }
    setRevising(null);
    return true;
  }

  /** Runs a `/` command: Studio's own here (open the Review window), the rest through the Host. */
  async function runCommand(command: SlashCommand, args: string): Promise<boolean> {
    if (!session) return false;
    if (command.local === "open-review") {
      openReview({ workspaceId: session.workspaceId, sessionId: session.id, ...(session.cwd ? { worktreeSessionId: session.id } : {}) });
      return true;
    }
    jumpToEnd();
    try {
      await call(link, "POST /api/sessions/:id/commands", { id: session.id }, { name: command.name, ...(args ? { args } : {}) });
      return true;
    } catch (err) {
      onError?.(err instanceof HostApiError ? err.message : String(err));
      return false;
    }
  }

  const currentComposer = useRef<typeof composer | null>(composer);
  currentComposer.current = composer;
  useEffect(() => () => { currentComposer.current = null; }, []);

  async function send(action: "send" | "opposite" | "now" = "send") {
    const text = draft.trim();
    if (!canSend) return;
    const commandGoal = canGoal && !isRevising ? goalCommand(text) : null;
    if (goal && !isRevising && (goalMode || commandGoal !== null)) {
      if (goal.draft.busy) return;
      if (commandGoal !== null) {
        setDraft(commandGoal, true);
        if (!commandGoal) { input.current?.focus(); return; }
      }
      const objective = commandGoal ?? text;
      if (attach.images.length || referring || mentions.bots(objective).length || mentions.setups(objective).length) {
        goal.updateDraft({ note: "目标支持文字和文件引用。请移除图片、批注、机器人或子会话设置，或取消目标模式后发送。" });
        return;
      }
      const message = resourceMessage(mentions.preview(objective), []).text;
      if (await goal.change("create", message, composer.goalBudget)) {
        // The request can finish after a session switch. Never clear a different draft or a newer edit.
        const here = currentComposer.current?.id === sessionId;
        const latest = here ? currentComposer.current : readComposerDraft(sessionId);
        if (latest?.goal && latest.text.trim() === objective) {
          if (here) {
            setDraft("", false);
            mentions.clearPicks();
            attach.reset();
          }
          writeSessionDraft(sessionId, "");
        }
        if (here) jumpToEnd();
      }
      return;
    }
    const converted = canOpenTicket && !isRevising ? ticketDraftText(text) : null;
    if (converted) { openTicket({ text: converted }, draft); return; }
    const bots = mentions.bots(text);
    if (bots.length && sessionId && !remote) {
      if (sendingBot) return;
      if (!attach.empty || mentions.setups(text).length) {
        onError?.("Bot 提及目前只支持文字，请将附件或子会话设置另发。");
        return;
      }
      const request = mentionSpans(text, bots.map((bot) => bot.name)).filter((p) => !p.mention).map((p) => p.text).join("").trim();
      if (!request) { onError?.("请输入要交给 Bot 的事。"); return; }
      const recipients = bots.map((bot) => {
        const target = botDestinations[bot.id] ?? "home";
        const destination: BotDestination = target === "home" || target === "new" ? target : { sessionId: target };
        return { botId: bot.id, destination };
      });
      const delegated = canDelegateBot && delegateBot;
      const key = JSON.stringify([sessionId, text, recipients, delegated]);
      if (botSend.current?.key !== key) botSend.current = { key, id: crypto.randomUUID() };
      setSendingBot(true);
      try {
        const id = botSend.current.id;
        if (delegated && recipients.length > 1) await call(link, "POST /api/bot-mentions", {}, { id, sourceSessionId: sessionId, text, recipients });
        else if (delegated) await call(link, "POST /api/bots/:id/mentions", { id: recipients[0]!.botId }, { id, sourceSessionId: sessionId, text, destination: recipients[0]!.destination });
        else {
          for (const [i, target] of recipients.entries()) {
            await call(link, "POST /api/bots/:id/requests", { id: target.botId }, { id: `${id}-${i}`, sourceSessionId: sessionId, text: recipients.length > 1 ? text : request, destination: target.destination });
          }
        }
        botSend.current = undefined;
        setDraft((current) => current.trim() === text ? "" : current);
        botRequests.refresh();
        jumpToEnd();
      } catch (err) {
        onError?.(err instanceof Error ? err.message : "Bot 请求未送达。");
      } finally { setSendingBot(false); }
      return;
    }
    if (isRevising) {
      await revise(text);
      return;
    }
    // A message that starts with a known command runs it; any other text (an unknown /name, a path) is a message.
    const command = text.startsWith("/") ? await slash.match(text) : null;
    if (command) {
      if (!attach.empty) {
        onError?.("命令不能带图片或文件，先移除它们再运行。");
        return;
      }
      setDraft("");
      if (!(await runCommand(command.command, command.args))) setDraft((d) => (d.trim() ? d : text));
      return;
    }
    // Clear at once so the next message can be typed while this one is on its way; put it back if sending failed
    // (and nothing new was typed meanwhile). Clearing after the request would wipe what was typed in between.
    const setups = text ? mentions.setups(text) : [];
    const { text: message, ids } = resourceMessage(text ? mentions.expand(text) : "", attach.images);
    setDraft("");
    const sent = attach.take();
    jumpToEnd();
    const givesWay = action === "now" && sendsNow;
    const afterTurn = !givesWay && !planReview && (action === "opposite" ? !queueAfterTurn : queueAfterTurn);
    if (givesWay) askHalt("now");
    // 2026-11-05: a message sent right after 停止 never came back — no row, no error, the composer already empty. Slow:
    // the hint says it is on its way; given up on: its text comes back into the composer, saying why.
    const sid = session?.id ?? "";
    let settled = false;
    const restoreDraft = (current: string) => current.includes(text) ? current : current.trim() ? `${text}\n\n${current}` : text;
    const slow = setTimeout(() => !settled && setSending(sid), SEND_SLOW_MS);
    const giveUp = setTimeout(() => {
      if (settled) return;
      setSending((cur) => (cur === sid ? null : cur));
      setDraft(restoreDraft);
      onError?.(`发出去 ${SEND_GIVE_UP_MS / 1000} 秒了，Host 还没回应：文字放回了输入框。先看一眼对话里有没有这条，没有再发。`);
    }, SEND_GIVE_UP_MS);
    const ok = await onSend(message, ids, { now: givesWay, afterTurn }, setups);
    settled = true;
    clearTimeout(slow);
    clearTimeout(giveUp);
    setSending((cur) => (cur === sid ? null : cur));
    if (ok) attach.release(sent);
    else {
      if (givesWay) setHaltAsked((cur) => (cur?.kind === "now" ? null : cur));
      setDraft(restoreDraft);
      attach.restore(sent);
    }
  }

  /** 停止 before anything came back for the message (2026-10-28): it goes back into the composer, ahead of what is there. */
  function stop() {
    const back = unansweredPrompt(items);
    askHalt("stop");
    onInterrupt();
    if (back) {
      const original = [...items].reverse().find((i) => i.type === "user" && i.text === back);
      const restored = original?.type === "user" ? attach.restoreMessage(back, original.images ?? []) : back;
      setDraft((d) => (d.trim() ? `${restored}

${d}` : restored));
    }
  }

  // Ctrl+P anywhere on the session's page opens the file selector, Ctrl+Shift+P 快速提交 (10-26) — not while another
  // dialog holds the keys.
  const askCommit = mentions.askCommit;
  useEffect(() => {
    // A remote session's files are on its own computer (step 3).
    if (readOnly || isRemote) return;
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.key.toLowerCase() !== "p") return;
      // The effort picker keeps its native popover mounted even when closed.
      if (document.querySelector('[role="dialog"]:not([popover]), [role="dialog"]:popover-open')) return;
      e.preventDefault();
      if (!e.shiftKey) return setFinding({ query: "" });
      askCommit(input.current?.selectionStart ?? draft.length);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [readOnly, askCommit, isRemote]);

  // Files dragged in from Explorer (or anywhere) over the conversation or the composer. Into a remote session too since
  // 2026-10-29 evening: this computer's Host sends them to the computer it runs on before the message.
  const dropTarget = readOnly
    ? {}
    : {
        onDragOver: (e: DragEvent) => {
          if (attach.onDragOver(e)) setDragging(true);
        },
        onDragLeave: (e: DragEvent) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
        },
        onDrop: (e: DragEvent) => {
          setDragging(false);
          attach.onDrop(e);
        },
      };

  return (
    <>
      <div className="thread-wrap" data-dragging={dragging || undefined} {...dropTarget}>
        <SessionDecisions decisions={decisions} openId={!readOnly && !nativeQuestionOpen ? decision?.id ?? null : null} onOpen={readOnly ? undefined : openDecision} />
        <ReplyNav scroller={scroller} itemCount={items.length} />
        {/* Ctrl+F finds in the conversation on the page (folded steps are not searched). */}
        <FindBar active={!!session} container={scroller} within=".thread-inner" />
        <div
          className="thread"
          data-testid="thread"
          data-view={view}
          ref={scroller}
          onScroll={(e) => {
            const el = e.currentTarget;
            const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
            stick.current = bottom;
            setAtBottom(bottom);
            if (session && !noting.current) {
              const id = session.id;
              noting.current = requestAnimationFrame(() => {
                noting.current = 0;
                navHistory.noteScroll(id, readPlaceOf(el));
              });
            }
          }}
          onMouseDown={(e) => {
            if (!inBubble(e.target)) { setBar(null); setTicketPassage(undefined); }
          }}
          onContextMenu={(event) => {
            if (event.defaultPrevented || !canOpenTicket) return;
            const target = event.target as HTMLElement;
            if (target.closest("button, a, [role=link]")) return;
            const id = target.closest<HTMLElement>("[data-item-id]")?.dataset.itemId;
            const item = conversationItems.find((entry) => entry.id === id && entry.sessionId === sessionId);
            if (item?.type !== "user" && item?.type !== "agent" || item.type === "agent" && item.streaming) return;
            const selected = readTicketPassage();
            const plain = item.type === "user" ? splitRoleUpdate(splitHandoffContext(item.text).text).text : item.markdown;
            const text = selected?.id === item.id ? selected.text : item.type === "user" ? restoreMessageDraft(plain, item.images ?? []) : plain;
            const source = selected?.id !== item.id && item.type === "user" && item.fromPerson && !item.botLetter && !item.queuedFromDevice && !item.relayFromSessionId && !item.queueCancelled && item.delivery !== "expired"
              ? { kind: "user-message" as const, sessionId: item.sessionId, messageId: item.id } : undefined;
            if (!text.trim()) return;
            event.preventDefault();
            setTicketMenu({ x: event.clientX, y: event.clientY, sessionId, seed: { text, source } });
          }}
          onMouseUp={(e) => {
            if (inBubble(e.target) || e.button !== 0) return;
            // After the browser has settled the selection.
            requestAnimationFrame(() => {
              const anchor = readSelection(sources);
              const selected = !anchor && canOpenTicket ? readTicketPassage() : null;
              const at = (anchor || selected) && selectionRect();
              setBar(anchor && at && !bubble ? { anchor, at } : null);
              setTicketPassage(selected && at && !bubble ? { at, text: selected.text, sessionId } : undefined);
            });
          }}
          onMouseMove={(e) => {
            // The highlighted text takes clicks (stage 13: only the quoted text is highlighted, not its block).
            if (!highlightsSupported()) return;
            const over = !inBubble(e.target) && annotationAt(e.clientX, e.clientY) !== null;
            e.currentTarget.style.cursor = over ? "pointer" : "";
          }}
          onClick={(e) => {
            // A highlighted passage opens its note (when nothing is being selected).
            if (inBubble(e.target) || !window.getSelection()?.isCollapsed) return;
            if (highlightsSupported()) {
              const id = annotationAt(e.clientX, e.clientY);
              const annotation = id ? annotations.find((a) => a.id === id && !a.sentAt) : undefined;
              const rect = id ? annotationRect(id) : null;
              if (annotation && rect && scroller.current) setBubble({ kind: "edit", annotation, at: contentRect(scroller.current, rect) });
              return;
            }
            const block = (e.target as Element).closest<HTMLElement>("[data-annotated]");
            const itemId = block?.closest<HTMLElement>("[data-item-id]")?.dataset.itemId;
            if (!block || !itemId || !scroller.current) return;
            const from = Number(block.dataset.srcStart);
            const to = Number(block.dataset.srcEnd);
            const annotation = annotations.find((a) => a.itemId === itemId && !a.sentAt && a.start < to && a.end > from);
            if (annotation) setBubble({ kind: "edit", annotation, at: contentRect(scroller.current, block.getBoundingClientRect()) });
          }}
        >
          {marks.map((m) => (
            <button
              key={m.id}
              type="button"
              className={`anno-mark${annotationRefs?.has(m.id) ? " referred" : ""}`}
              style={{ top: m.top, left: m.left }}
              title={m.title}
              onClick={() => flashAnnotation(m.id)}
              data-testid="annotation-mark"
            >
              批注{m.n}
            </button>
          ))}
          <div className="thread-inner">
            {emptyBot && !conversationItems.some((item) => item.type === "user" || item.type === "agent") && <div className="bot-workspace-chat-welcome"><BotChatEmpty bot={emptyBot} /></div>}
            {!session && leadReadOnly && <div className="thread-empty">主控会话会在任命或恢复后创建。可以先查看专题和交付记录。</div>}
            {!session && !leadReadOnly &&
              (firstMessage ? (
                <div className="thread-empty thread-first" data-testid="task-first-message">
                  <div>这个任务还没有会话。放进待办时写的第一句话在这里，在左侧新建一个会话，它会放进输入框，看过再发：</div>
                  <blockquote className="thread-first-text">{firstMessage}</blockquote>
                </div>
              ) : (
                <div className="thread-empty">这个任务还没有会话。在左侧新建一个会话即可开始。</div>
              ))}
            <AttachLink.Provider value={link}>
              <TranscriptBots.Provider value={bots}>
              <QuestionSeatContext.Provider value={seat}>
                {/* A remote session's approvals grey while its computer is away (or the grant is gone): they are checked again there. */}
                <SubagentStatusContext.Provider value={subagentStatus}>
                  <BotConversation.Provider value={{ rows: botRequests.rows, leadDirectory, messageAction, turnAction, onChanged: botRequests.refresh, onFollowUp: canMentionBot && !readOnly && sessionId ? async (row, text, id) => {
                    if (!row.sessionId) throw new Error("找不到这次请求的 Bot 会话。");
                    if (row.reportToSource) {
                      await call(link, "POST /api/bots/:id/mentions", { id: row.botId }, { id, sourceSessionId: sessionId, destination: { sessionId: row.sessionId }, text: `请向 @${row.botName} 追问：${text}` });
                    } else {
                      await call(link, "POST /api/bots/:id/requests", { id: row.botId }, { id, sourceSessionId: sessionId, destination: { sessionId: row.sessionId }, text });
                    }
                    botRequests.refresh();
                  } : undefined }}>
                    <DelegationRows.Provider value={delegationRows}>
                      <Transcript session={session} items={conversationItems.filter((item) => !(item.type === "user" && (item.queueCancelled || (onDelivery && !readOnly && !blocked && !archived && item.fromPerson && item.afterTurn && item.delivery === "held"))))} annotations={annotations} model={model} busy={busy || !!blocked} view={view} onApprove={onApprove} onJump={openFromTranscript} keepTurn={initialScroll?.key} {...(onDelivery && !readOnly && !blocked ? { onDelivery: deliver } : {})} givingWay={halting === "now"} waitsForSubagents={waitsForSubagents} />
                    </DelegationRows.Provider>
                  </BotConversation.Provider>
                </SubagentStatusContext.Provider>
              </QuestionSeatContext.Provider>
              </TranscriptBots.Provider>
            </AttachLink.Provider>
          </div>
          {bar && !bubble && (
            <SelectionBar
              scroller={scroller}
              at={bar.at}
              canQuote={!readOnly}
              onAnnotate={() => {
                setBubble({ kind: "new", anchor: bar.anchor, at: bar.at });
                setBar(null);
              }}
              onQuote={() => {
                quoteToDraft(bar.anchor.quote);
                setBar(null);
              }}
              onCopy={() => void copyText(bar.anchor.quote)}
              onOpenTicket={canOpenTicket ? () => { openTicket({ text: bar.anchor.quote }); setBar(null); window.getSelection()?.removeAllRanges(); } : undefined}
              {...(onBookmark
                ? {
                    onBookmark: () => {
                      onBookmark(bar.anchor);
                      setBar(null);
                      window.getSelection()?.removeAllRanges();
                    },
                  }
                : {})}
            />
          )}
          {canOpenTicket && ticketPassage && ticketPassage.sessionId === sessionId && !bar && !bubble && <SelectionBar
            scroller={scroller} at={ticketPassage.at} canQuote={false} onOpenTicket={() => {
              openTicket({ text: ticketPassage.text }); setTicketPassage(undefined); window.getSelection()?.removeAllRanges();
            }} />}
          {bubble && (
            <AnnotationBubble
              key={bubble.kind === "edit" ? bubble.annotation.id : `${bubble.anchor.itemId}:${bubble.anchor.start}`}
              scroller={scroller}
              target={bubble}
              onSave={(note) => (bubble.kind === "edit" ? onEditAnnotation(bubble.annotation.id, note) : onSaveAnnotation(bubble.anchor, note))}
              {...(bubble.kind === "edit"
                ? {
                    onDelete: () => {
                      onDeleteAnnotation(bubble.annotation.id);
                      setBubble(null);
                    },
                  }
                : {})}
              onClose={() => {
                setBubble(null);
                window.getSelection()?.removeAllRanges();
              }}
            />
          )}
        </div>
        {turnStart.shown && <TurnStartHint raised={!atBottom} onJump={turnStart.jump} />}
        {!atBottom && (
          <button
            type="button"
            className="to-bottom"
            aria-label="回到底部"
            title="回到底部"
            onClick={() => {
              const el = scroller.current;
              if (!el) return;
              stick.current = true;
              setAtBottom(true);
              el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
            }}
          >
            <IconArrowDown />
          </button>
        )}
        {session && !readOnly && !blocked && (nativeQuestionOpen || decision) && (
          <div className="q-popup" data-testid="question-popup">
            {nativeQuestionOpen && asked ? <QuestionCard link={link} sessionId={session.id} item={asked} onClose={() => hideCard(asked.id)} /> : decision && <DecisionPrompt link={link} decision={decision} onClose={() => hideCard(decision.id)} />}
          </div>
        )}
      </div>
      {session && goal && (
        <div className="composer-dock" {...dropTarget}>
          {delegations.summary && <DelegationDock key={session.id} summary={delegations.summary} profiles={profiles} onLocate={locateDelegation} onOpen={openFromTranscript} />}
          {planReview && !readOnly && (
            <PlanReviewBar
              link={link}
              sessionId={session.id}
              item={planReview}
              revising={isRevising}
              onRevise={() => {
                const text = draft.trim();
                if (text) {
                  void revise(text);
                  return;
                }
                setRevising(planReview.id);
                requestAnimationFrame(() => input.current?.focus());
              }}
              onCancelRevise={() => setRevising(null)}
            />
          )}
          <BackgroundTasks link={link} sessionId={session.id} items={items} readOnly={readOnly || isRemote} onError={(text) => onError?.(text)} />
          {!readOnly && !isRemote && <WakeBar link={link} session={session} />}
          {!readOnly && !isRemote && <ContextHint link={link} session={session} context={stats.context} items={items} busy={generating || compacting} onCompact={() => void runCommand(COMPACT, "")} />}
          {!archived && onDelivery && !readOnly && !blocked && items.filter((item): item is Extract<SessionItem, { type: "user" }> => item.type === "user" && !!item.fromPerson && !!item.afterTurn && item.delivery === "held").map((item) => (
            <QueuedMessage key={item.id} item={item} sessionId={session.id} link={link} remote={isRemote} onSend={() => deliver(item.id, "now")} onError={onError} />
          ))}
          {composerNotice}
          {!archived && !botChat && goal.goal && <SessionGoalBar key={session.id} control={goal} disabled={readOnly || !!blocked} />}
          {!archived && (
          <div className={`composer-card${readOnly ? " disabled" : ""}${dragging ? " dropping" : ""}`}>
            {goalMode && !isRevising && <div className="goal-tag-row">
              {!continuous && <GoalTag disabled={goal.draft.busy} onCancel={() => setGoalMode(false)} />}
              {(goal.capabilities.tokenBudget || goal.capabilities.roundBudget) && <label>
                {goal.capabilities.roundBudget ? "续跑轮数上限" : "Token 预算"}
                <input inputMode="numeric" placeholder="可选" disabled={goal.draft.busy} value={composer.goalBudget} data-testid="goal-initial-budget"
                  onChange={event => setDraft(text => text, true, event.target.value)} />
              </label>}
            </div>}
            {(goalMode || goal.goal) && (goalUnavailable ? <div className="goal-inline-error form-error" role="alert" data-testid="goal-unavailable">
              {goalUnavailable} <button type="button" className="link-btn" onClick={goal.refresh}>重试读取目标</button>
            </div> : goal.draft.note && <div className="goal-inline-error form-error" role="alert" data-testid="goal-error">{goal.draft.note}</div>)}
            {annotationRefs && annotationRefs.list.length > 0 && !isRevising && <AnnotationRefChips refs={annotationRefs} annotations={annotations} />}
            <div className="chat-input">
              {botMenu && selectedBot && <ContextMenu at={botMenu} label="Bot 发送设置" className="bot-send-menu" onClose={() => setBotMenu(null)}>
                {canDelegateBot && <label><input autoFocus type="checkbox" checked={delegateBot} onChange={(e) => setDelegateBot(e.target.checked)} disabled={sendingBot} />由当前 AI 转交</label>}
                <label><span>目标聊天</span>
                <select className="field" value={botDestinations[selectedBot.id] ?? "home"} onChange={(e) => setBotDestinations({ ...botDestinations, [selectedBot.id]: e.target.value })} disabled={sendingBot}>
                  <option value="home">主聊天</option><option value="new">新建聊天</option>
                  {botChats.filter((chat) => chat.id !== selectedBot.homeSessionId).map((chat) => <option key={chat.id} value={chat.id}>{chat.title || "未命名聊天"}</option>)}
                </select>
                </label></ContextMenu>}
              <AttachmentInput
                key={sessionId ?? "empty"}
                ref={input}
                attach={attach}
                aria-label="输入消息"
                value={draft}
                onChange={setDraft}
                onSelect={(selection) => {
                  mentions.track(selection);
                  slash.track(selection);
                }}
                mentions={mentions.names}
                botMentions={selectedBots.map(({ id, name, avatar }) => ({ id, name, avatar }))}
                onBotSettings={setBotMenu}
                skills={slash.skills}
                onOpenSkill={slash.openSkill}
                disabled={readOnly || (goalMode && goal.draft.busy)}
                rows={2}
                placeholder={goalMode && !isRevising ? goal.goal ? "输入新目标，发送后将替换当前目标并继续执行。" : "描述要完成的目标，发送后会持续执行。" : activeSuggestion ? "" : placeholder}
                onKeyDown={(e) => {
                  if (slash.onKeyDown(e)) return;
                  if (mentions.onKeyDown(e)) return;
                  if (goalMode && !isRevising && !goal.draft.busy && e.key === "Escape" && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    setGoalMode(false);
                    return;
                  }
                  if (isRevising && e.key === "Escape") {
                    e.preventDefault();
                    setRevising(null);
                    return;
                  }
                  if (activeSuggestion && !e.nativeEvent.isComposing && !e.ctrlKey && !e.metaKey && !e.altKey) {
                    if ((e.key === "Tab" && !e.shiftKey) || (e.key === "ArrowRight" && !e.shiftKey)) {
                      e.preventDefault();
                      acceptSuggestion(activeSuggestion.text);
                      return;
                    }
                    if (e.key === "Escape") {
                      e.preventDefault();
                      setDismissedSuggestionId(activeSuggestion.id);
                      return;
                    }
                  }
                  const action = chatEnterAction(e, enterMode, newline, multiline);
                  if (action && (action !== "opposite" || (sendsNow && canInsert))) {
                    e.preventDefault();
                    if (!e.repeat) void send(action);
                  }
                }}
              />
              {activeSuggestion && (
                <div className="composer-suggestion-ghost" data-testid="prompt-suggestion-ghost">
                  <span className="composer-suggestion-text">{activeSuggestion.text}</span>
                  <button
                    type="button"
                    className="composer-suggestion-tab"
                    data-testid="prompt-suggestion-accept"
                    title="按 Tab 或右方向键填入输入框（不自动发送），Esc 忽略"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => acceptSuggestion(activeSuggestion.text)}
                  >
                    Tab
                  </button>
                </div>
              )}
            </div>
            <MentionList mentions={mentions} />
            <SlashMenu slash={slash} />
            <div className="chat-bar">
              <SessionOptionsBar choices={choices}
                goal={isRemote ? undefined : {
                  detail: !canGoal ? "当前会话暂不支持" : goalMode ? "取消目标模式，保留输入内容" : goal.goal ? "用下一条消息更新目标" : "把下一条消息设为目标",
                  action: canGoal && !isRevising && !goal.draft.busy ? () => {
                    setGoalMode(!goalMode);
                    requestAnimationFrame(() => input.current?.focus());
                  } : undefined,
                }}
                continuous={continuous ? { active: goalMode || goal.goal?.status === "active", disabled: goal.draft.busy || isRevising, action: () => {
                  if (!goalMode && goal.goal?.status === "active") void goal.change("pause");
                  else setGoalMode(!goalMode);
                } } : undefined}
                link={link} session={session} attach={attach} composerDisabled={readOnly} profile={profile} profiles={profiles} presets={presets} disabled={readOnly || isRemote} botChat={botChat} lockPermission={lockPermission} onSwitchSession={onJump} onOpenTicket={canOpenTicket ? () => openTicket() : undefined} />
              <div className="chat-send-actions">
                <span
                  className="composer-hint"
                  {...(blocked ? { "data-testid": "remote-blocked" } : {})}
                  title={blocked || attachHold || (sending && sending === session?.id ? `Host 还没回应这条消息，${SEND_GIVE_UP_MS / 1000} 秒内还没有，文字会放回输入框` : halting ? "模型手上的命令或回复收住可能要几秒，这一轮结束前会一直显示" : sendsNow ? `${followupHint}${oppositeHint}${immediateHint}` : undefined)}
                >{blocked || attachHold || (sending && sending === session?.id ? "正在发送…" : "") || (halting === "stop" ? "正在停止…" : halting === "now" ? "正在打断，停下后马上发出…" : "") || (generating && !readOnly && !planReview ? followupHint : "")}</span>
                {generating && !readOnly && !blocked && (
                  <button
                    type="button"
                    className={`round-btn stop${halting === "stop" ? " stopping" : ""}`}
                    onClick={stop}
                    disabled={halting === "stop"}
                    aria-label={halting === "stop" ? "正在停止" : "打断"}
                    title={halting === "stop" ? "正在停止：等模型收住手上的这一步" : unansweredPrompt(items) ? "停止生成：还没有回复，刚发的消息放回输入框" : "停止生成"}
                  >
                    <IconStop />
                  </button>
                )}
                <button
                  type="button"
                  className="round-btn send"
                  onClick={() => void send()}
                  disabled={!canSend}
                  aria-label={isRevising ? "发送修改意见" : sendLabel}
                  title={isRevising ? "把修改意见发给 Claude" : goalMode ? sendLabel : generating ? `${followupHint}${oppositeHint}${immediateHint}` : sendKeys}
                >
                  <IconArrowUp />
                </button>
              </div>
            </div>
          </div>
          )}
          <ComposerStats stats={stats} canCompact={!readOnly && session?.runtime !== "dsh" && session?.runtime !== "deepseek" && !isRemote} busy={generating || compacting} compacting={compacting} onCompact={() => void runCommand(COMPACT, "")} />
        </div>
      )}
      {finding && session && (
        <FileSelector
          link={link}
          workspaceId={session.workspaceId}
          initialQuery={finding.query}
          onPick={(path) => attach.addFiles([path])}
          onMark={(path) => markFileMessage(link, path, session?.id)}
          onClose={() => {
            setFinding(null);
            requestAnimationFrame(() => input.current?.focus());
          }}
        />
      )}
      {mentions.askingTemplate && (
        <PromptTemplateDialog
          link={link}
          workspaceId={session?.workspaceId ?? null}
          projects={projects ?? []}
          {...(isRemote && session.taskId ? { remote: remoteTaskTemplates(link, session.taskId, tasks.find((t) => t.id === session.taskId)?.remote?.name ?? "那台电脑") } : {})}
          onDone={(body) => {
            const caret = mentions.finishTemplate(body);
            requestAnimationFrame(() => {
              const el = input.current;
              el?.focus();
              if (el && caret !== null) el.setSelectionRange(caret, caret);
            });
          }}
        />
      )}
      {mentions.askingCommit && (
        <QuickCommitDialog
          onDone={(push) => {
            const caret = mentions.finishCommit(push);
            requestAnimationFrame(() => {
              const el = input.current;
              el?.focus();
              if (el && caret !== null) el.setSelectionRange(caret, caret);
            });
          }}
        />
      )}
      {mentions.askingSubsession && session && (
        <SubSessionDialog
          link={link}
          profiles={profiles}
          defaultPick={{ profileId: session.profileId, model: session.options.model ?? null }}
          notes={subsessionNotes}
          onDone={(spec) => {
            const caret = mentions.finishSubsession(spec);
            requestAnimationFrame(() => {
              const el = input.current;
              el?.focus();
              if (el && caret !== null) el.setSelectionRange(caret, caret);
            });
          }}
        />
      )}
      {canOpenTicket && ticketMenu && ticketMenu.sessionId === sessionId && <ContextMenu at={ticketMenu} label="工单操作" onClose={() => setTicketMenu(undefined)}>
        <button type="button" role="menuitem" autoFocus onClick={() => { openTicket(ticketMenu.seed); setTicketMenu(undefined); setBar(null); setTicketPassage(undefined); window.getSelection()?.removeAllRanges(); }}>用这段内容开工单</button>
      </ContextMenu>}
      {localTicketBot && leadDirectory && ticket && ticket.sessionId === sessionId && <LocalBotTicket key={sessionId} directory={leadDirectory} bot={localTicketBot} workspaceId={session?.workspaceId ?? null} seed={ticket}
        onClose={() => setTicket(undefined)} onCreated={() => {
          if (ticket.clearDraft !== undefined) setDraft((current) => current === ticket.clearDraft ? "" : current);
        }} />}
    </>
  );
}

function QueuedMessage({ item, sessionId, link, remote, onSend, onError }: { item: Extract<SessionItem, { type: "user" }>; sessionId: string; link: HostLink; remote: boolean; onSend(): void; onError?: (text: string) => void }) {
  const own = splitRoleUpdate(splitHandoffContext(item.text).text).text;
  const annotations = splitAnnotationRefs(own);
  const files = splitFileRefItems(annotations.text);
  const mention = splitMentionRefs(files.text);
  const editable = !remote && !item.images?.length && !item.queuedSkillText && !annotations.refs.length && !files.refs.length && !mention.blocks && !own.includes("[AMO_SHARED_CONTEXT:");
  const [editing, setEditing] = useState<{ text: string; originalText: string } | null>(null);
  const [pending, setPending] = useState(false);
  const update = async (remove: boolean) => {
    setPending(true);
    try {
      if (remove) await call(link, "DELETE /api/sessions/:id/items/:itemId/queued", { id: sessionId, itemId: item.id });
      else if (editing) await call(link, "PATCH /api/sessions/:id/items/:itemId/queued", { id: sessionId, itemId: item.id }, editing);
      setEditing(null);
    } catch (error) { onError?.(error instanceof Error ? error.message : String(error)); }
    finally { setPending(false); }
  };
  return (
    <div className={`queued-message${editing ? " editing" : ""}`} data-testid="queued-message">
      <span className="queued-message-icon" aria-hidden="true">⇥</span>
      {editing ? <textarea aria-label="编辑排队消息" value={editing.text} onChange={(e) => setEditing({ ...editing, text: e.target.value })} autoFocus /> : <span className="queued-message-text" title={mention.text}>{mention.text || (item.images?.length ? `图片 ${item.images.length} 张` : "排队消息")}</span>}
      {editing ? <><button type="button" className="queued-message-send" disabled={pending || !editing.text.trim()} onClick={() => void update(false)}>保存</button><button type="button" className="queued-message-send" disabled={pending} onClick={() => setEditing(null)}>取消</button></> : <>
        <button type="button" className="queued-message-send" disabled={pending} onClick={onSend} title="立即送入当前会话" data-testid="send-now">↪ 立即发送</button>
        <button type="button" className="queued-message-send" disabled={!editable || pending} title={editable ? "编辑消息" : "含附件、引用或远程消息暂不支持编辑"} aria-label="编辑消息" onClick={() => setEditing({ text: own, originalText: item.text })}>✎</button>
        <button type="button" className="queued-message-send" disabled={remote || pending} title={remote ? "远程消息暂不支持删除" : "删除排队消息"} aria-label="删除排队消息" onClick={() => void update(true)}>✕</button>
      </>}
    </div>
  );
}
