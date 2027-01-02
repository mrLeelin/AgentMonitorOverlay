import { acceptsBotMessages, sessionRoutingMention, splitFileRefItems } from "@amo-studio/protocol";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type ReactNode, type SetStateAction } from "react";
import { draftRoutingPicks, readComposerDraft, writeSessionDraft } from "./sessionDraft.js";
import { pausedLead, ResumeLeadButton } from "./ResumeLead.js";
import { listenOutcomeDraft } from "../bots/outcomeDraft.js";
import { beginOutcomeSend } from "../bots/outcomeDraftPins.js";
import type { EarlierItems } from "../host/useSessionItems.js";
import { splitHandoffContext, splitRoleUpdate, type Annotation, type ApprovalDecision, type DecisionRequest, type ModelProfile, type Session, type SessionItem, type SessionPreset, type SlashCommand, type RoutingConfig, type Task, type Workspace } from "@amo-studio/protocol";
import { call, copyText, HostApiError, type HostLink } from "../host/client.js";
import { SessionOptionsBar } from "../chat/SessionOptionsBar.js";
import { LeadPatchSession } from "../chat/LeadPatchCard.js";
import { SessionGoalBar, useSessionGoal } from "../chat/SessionGoal.js";
import { PersistentTimer } from "../chat/PersistentTimer.js";
import { GoalTag } from "../chat/GoalTag.js";
import { goalCommand } from "../chat/goalMode.js";
import { useSessionChoices } from "../lib/choices.js";
import { useSettings } from "../settings/useSettings.js";
import { readSelection, type SelectionAnchor } from "../lib/selection.js";
import { ReplyNav } from "./ReplyNav.js";
import { navHistory } from "../shell/navHistory.js";
import { FindBar } from "../gitreview/FindBar.js";
import { DirectConversation, Transcript, TranscriptSkills, type DeliveryAction } from "../chat/Transcript.js";
import type { TranscriptDeliveryCard } from "../chat/deliveryTimeline.js";
import { BotDeliveryScope } from "../bots/WorkThread.js";
import { SubagentStatusContext } from "../chat/ProcessRows.js";
import { DelegationDock, DelegationRows } from "../chat/DelegatedSessions.js";
import { delegationProgress, withDelegationHistory } from "../chat/delegations.js";
import { useScrollOnSend, useTranscriptView } from "../chat/prefs.js";
import { chatEnterAction, NEWLINE_SHORTCUTS, PRIMARY_ENTER_LABELS, primaryEnterKey, sendChord, useEnterMode, useFollowupMode, useNewlineShortcut } from "../chat/inputPrefs.js";
import { IconArrowDown, IconStop } from "../chat/icons.js";
import { sessionStats, type ApprovalItem } from "../chat/turns.js";
import { restoreMessageDraft, useAttachments } from "../attach/useAttachments.js";
import { AttachmentInput } from "../attach/AttachmentInput.js";
import type { ResourceInputHandle } from "../attach/ResourceInput.js";
import { resourceMessage } from "../attach/inlineResources.js";
import { AssignmentPreview, useAssignmentPreview } from "../bots/AssignmentPreview.js";
import { MessageQueue } from "./MessageQueue.js";
import { historyText } from "./historyText.js";
import { inputHistory, rememberInput, repeatedReferences, type BotRouting } from "./inputHistory.js";
import { QUICK_COMMIT, recalledPicks, splitMentionRefs, type MentionPick } from "../attach/mentions.js";
import { RecipientNotice, recipientSendKey, resolveBotMentions, sendBotRequests, useBotRecipients, useMentionQuestion } from "../attach/useBotRecipients.js";
import { readStoredJson, writeStored, writeStoredJson } from "../lib/stored.js";
import { useChatCollaboration } from "../bots/ReleasePlan.js";
import { AttachLink } from "../attach/MessageAttachments.js";
import { MentionList, useComposerMentions } from "../attach/useMentions.js";
import { FileSelector } from "../attach/FileSelector.js";
import { QuickCommitDialog } from "../attach/QuickCommitDialog.js";
import { PromptTemplateDialog } from "../attach/PromptTemplateDialog.js";
import { markFileMessage } from "../marks/open.js";
import { QuestionCard } from "../chat/questions/QuestionCard.js";
import { DecisionPrompt, SessionDecisions } from "../collab/DecisionPanel.js";
import { PlanReviewBar, sendRevision } from "../chat/questions/PlanReview.js";
import { WakeBar } from "../chat/WakeBar.js";
import { ContextHint } from "../chat/ContextHint.js";
import { QuestionSeatContext } from "../chat/questions/QuestionRecord.js";
import { AnnotationBubble, contentRect, SelectionBar, type BubbleTarget, type ContentRect } from "../review/AnnotationBubble.js";
import { annotationAt, annotationRect, flashAnnotation, highlightsSupported, useAnnotationHighlights } from "../review/highlights.js";
import { READ_HERE_EVENT } from "../lib/scrollPin.js";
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
import { ReplyReceipt, useBotReplyDraft } from "../bots/BotReplyComposer.js";
import type { LeadDirectory } from "../bots/LeadAppointment.js";
import { TranscriptBots } from "../bots/BotAvatar.js";
import { capabilityChoices } from "../bots/CapabilityChips.js";
import { BotChatEmpty } from "../bots/BotWorkspaceChat.js";
import { DispatchActions, DispatchBar, useAssignWork } from "../bots/AssignWork.js";
import { useHomeWorkComposer } from "../bots/HomeWorkComposer.js";
import { LocalBotTicket, type LocalBotTicketSeed } from "../bots/LocalBotTicket.js";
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
  onShowParticipants?(): void;
  botBlock?: string;
  emptyBot?: StudioBot;
  directBot?: StudioBot | undefined;
  botChat?: boolean;
  reviewCapsule?: ReactNode;
  composerNotice?: ReactNode;
  deliveryCards?: readonly TranscriptDeliveryCard[] | undefined;
  session: Session | null;
  /** The task was filed with this sentence (放进待办): shown while it has no session; its first session starts with it. */
  firstMessage?: string;
  /** The session's model profile (its account mark and models). */
  profile?: ModelProfile;
  profiles?: readonly ModelProfile[];
  routingConfig?: RoutingConfig;
  /** Tasks the composer can @ (the message then says which AMO tasks they are). */
  tasks?: readonly Task[];
  /** Sessions the composer can @ (those of the same project or topic are offered). */
  sessions?: readonly Session[];
  /** Projects the composer can @ once something is typed (2026-10-29; the message then says which folder). */
  projects?: readonly Workspace[];
  /** 常用预设, shown as chips for sessions on the same profile. */
  presets: readonly SessionPreset[];
  items: readonly SessionItem[];
  earlier?: EarlierItems | undefined;
  /** Unsent annotations are highlighted in the replies they point at. */
  annotations: readonly Annotation[];
  /** The annotations the next message refers to (批注N tags in the composer, 2026-10-15). */
  annotationRefs?: AnnotationRefs;
  model: string;
  busy: boolean;
  onApprove(item: ApprovalItem, decision: ApprovalDecision): void;
  onJump(sessionId: string): void;
  onSend(text: string, attachments: string[], delivery: { now: boolean; afterTurn: boolean }): Promise<boolean>;
  onInterrupt(): void;
  /** 立即发送 a waiting message / 重新发送 one never read (the buttons under it). */
  onDelivery?(itemId: string, action: DeliveryAction): Promise<boolean>;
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
  /** Wide new-session card centered in the main area when the task has no live session yet (2026-12-22). */
  emptyAction?: ReactNode;
}


/** Conversation of one session plus its composer. */
export function Thread({ link, onShowParticipants, bots, botsEnabled, botBlock, emptyBot, directBot, botChat = false, reviewCapsule, composerNotice, deliveryCards, presets, session, firstMessage, profile, profiles = [], routingConfig, tasks = [], sessions = [], projects, items, earlier, annotations, annotationRefs, model, busy, onApprove, onJump, onSend, onInterrupt, onDelivery, onSaveAnnotation, onEditAnnotation, onDeleteAnnotation, onBookmark, initialScroll, atPassage = false, onError, decisions = [], remote, emptyAction, leadDirectory, leadReadOnly, lockPermission, messageAction, turnAction, localTicketBot }: ThreadProps) {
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
  const pendingDraft = useRef<(typeof composer & { picks?: ReadonlyMap<string, MentionPick> }) | null>(null);
  const draftTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const flushDraft = useCallback(() => {
    clearTimeout(draftTimer.current);
    const p = pendingDraft.current;
    pendingDraft.current = null;
    if (p) writeSessionDraft(p.id, p.text, Date.now(), p.goal, p.goalBudget, p.picks);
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
  useEffect(() => listenOutcomeDraft(sessionId, setDraft), [sessionId, setDraft]);
  const input = useRef<ResourceInputHandle>(null);
  const [picks, setPicks] = useState<ReadonlyMap<string, MentionPick>>(new Map());
  useLayoutEffect(() => {
    if (pendingDraft.current?.id === sessionId) pendingDraft.current.picks = picks;
  }, [sessionId, picks, draft]);
  const pendingReferences = useRef<string | null>(null);
  useLayoutEffect(() => {
    setPicks(draftRoutingPicks(sessionId));
    const saved = readComposerDraft(sessionId).text;
    pendingReferences.current = saved.includes("@") ? saved : null;
  }, [sessionId]);
  useEffect(() => {
    if (!sessionId || pendingReferences.current === null) return;
    if (draft !== pendingReferences.current) { pendingReferences.current = null; return; }
    if (items.at(-1)?.sessionId !== sessionId) return;
    pendingReferences.current = null;
    const refs = repeatedReferences(draft, inputHistory(sessionId, items, !session?.startedBy));
    if (refs.size) setPicks(current => new Map([...refs, ...current]));
  }, [sessionId, session?.startedBy, items, draft]);
  const recall = useRef<{ sessionId: string; shown: string; index: number; entries: ReturnType<typeof inputHistory> } | null>(null);
  useEffect(() => {
    if (recall.current?.sessionId !== sessionId || recall.current.shown !== draft) recall.current = null;
  }, [sessionId, draft]);
  function browseInput(key: "ArrowUp" | "ArrowDown") {
    const field = input.current;
    if (!sessionId || !field || field.selectionStart !== field.selectionEnd) return false;
    const active = recall.current?.sessionId === sessionId && recall.current.shown === draft ? recall.current : null;
    // Only an empty composer can start browsing. Editing a recalled entry ends it.
    if (!active && (draft !== "" || key === "ArrowDown")) return false;
    if (field.selectionStart !== draft.length && draft.includes("\n")) return false;
    // Freeze the order while browsing, even if another message arrives.
    const entries = active?.entries ?? inputHistory(sessionId, items, !session?.startedBy);
    const step = key === "ArrowUp" ? -1 : 1;
    let index = (active?.index ?? entries.length) + step;
    let shown = "";
    let restored = new Map<string, MentionPick>();
    let routing: BotRouting | undefined;
    while (entries[index]) {
      const entry = entries[index]!;
      if ("draft" in entry) {
        shown = entry.draft;
        restored = new Map(entry.picks);
        routing = entry.routing;
      } else if (entry.botLetter?.kind === "mention") {
        const { botId, destination, others, text } = entry.botLetter;
        shown = restoreMessageDraft(historyText(text)?.text ?? text, entry.images ?? []);
        routing = { recipients: [{ botId, destination }, ...others ?? []], delegated: true };
        for (const recipient of routing.recipients) {
          const bot = availableBots.find(b => b.id === recipient.botId);
          if (bot) restored.set(bot.name, { kind: "bot", id: bot.id });
        }
      } else {
        const recalled = historyText(entry.text);
        shown = recalled === null ? "" : restoreMessageDraft(recalled.text, entry.images ?? []);
        if (recalled) restored = recalled.picks;
      }
      if (shown.trim()) break;
      index += step;
    }
    if (index < 0) return !!active;
    if (entries[index] && !routing && !restored.size) restored = repeatedReferences(shown, entries, index);
    field.setSelectionRange(0, draft.length);
    field.insert(shown);
    const reviewed = entries[index] ? recalledPicks(shown, restored) : new Map<string, MentionPick>();
    setPicks(reviewed);
    botTargets.restore(reviewed, routing?.recipients ?? [], routing?.delegated ?? true);
    recall.current = entries[index] ? { sessionId, entries, index, shown } : null;
    // A recalled trailing @name or /command isn't a request for completions.
    mentions.track({ selectionStart: null });
    slash.track({ selectionStart: null });
    return true;
  }
  const attach = useAttachments(link, { text: draft, insert: (text) => input.current?.insert(text) });
  // 找文件: the selector, opened with Ctrl+P or from the @ list (with what was typed after @).
  const [finding, setFinding] = useState<{ query: string } | null>(null);
  const canMentionBot = botsEnabled && !botBlock && !!session && !remote && !session.archivedAt;
  const availableBots = useMemo(() => canMentionBot ? bots.filter((bot) => acceptsBotMessages(bot) && (bot.taskId === null || bot.taskId !== session?.taskId)) : [], [bots, canMentionBot, session?.taskId]);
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

  const botSend = useRef<{ key: string; id: string; resolved?: boolean } | undefined>(undefined);
  const botInFlight = useRef(false);
  const [sendingBot, setSendingBot] = useState(false);
  const botReply = useBotReplyDraft(link, sessionId, localTicketBot, bots);
  const [changingCapability, setChangingCapability] = useState(false);
  const task = tasks.find(t => t.id === session?.taskId);
  const capabilityTask = task && !task.archivedAt && !task.remote && !task.botId && !task.holderSwitch &&
    !remote && !leadReadOnly && session?.kind === "main" && session.writer === "workbench" ? task : undefined;
  const eligible = capabilityChoices(availableBots, projects?.find(p => p.id === session?.workspaceId));
  async function addParticipant(add: string) {
    if (!capabilityTask || changingCapability) return;
    setChangingCapability(true);
    try {
      if (capabilityTask.holderBot?.id !== add && !capabilityTask.capabilityBots?.some(ref => ref.id === add)) {
        await call(link, "PATCH /api/tasks/:id/capabilities", { id: capabilityTask.id }, { add });
      }
      onShowParticipants?.();
    } catch (error) {
      onError?.(error instanceof Error ? error.message : "更新机器人能力失败。");
    } finally {
      setChangingCapability(false);
    }
  }
  const canDelegateBot = session?.kind === "main" && !bots.some((bot) => bot.taskId && bot.taskId === session.taskId);
  const mentions = useComposerMentions({
    picks: { value: picks, set: setPicks },
    link,
    text: draft,
    setText: setDraft,
    tasks,
    bots: availableBots,
    capabilityHint: capabilityTask ? id => !eligible.some(b => b.id === id) ? "当前项目不可引用" :
      capabilityTask.holderBot?.id === id || capabilityTask.capabilityBots?.some(ref => ref.id === id) ? "已加入" : undefined : undefined,
    onChooseBot: capabilityTask ? (bot, text) => {
      if (changingCapability) return;
      if (!eligible.some(b => b.id === bot.id)) return onError?.("当前项目不可引用该机器人的能力。");
      setDraft(text);
      void addParticipant(bot.id);
    } : undefined,
    sessions,
    current: session,
    onFile: (path) => attach.addFiles([path]),
    onFind: (query) => setFinding({ query }),
    onMark: (ref) => attach.addRefs([ref]),
    inlineFiles: true,
    routingConfig: session?.taskId && !session.archivedAt && session.kind !== "sub" && !task?.lead && !remote && !botChat && !leadReadOnly && !composer.goal ? routingConfig : undefined,
    commit: !composer.goal,
    ...(projects ? { projects } : {}),
  });
  const botTargets = useBotRecipients(link, availableBots, mentions.bots(draft), sendingBot, { sessionId, canDelegate: canDelegateBot, draft });
  const commitPick = mentions.commitPick;
  const committing = commitPick?.kind === "commit" && !commitPick.binding?.recalled;
  // `/` opens commands and skills; `$` completes skill mentions at the caret.
  const assignment = useAssignWork(() => input.current?.focus());
  const assignWork = assignment.action;
  const ticketActions = localTicketBot && !botBlock && session?.writer === "workbench" ? [...(assignWork ? [assignWork] : []), ...mentions.actions] : mentions.actions;
  const goal = useSessionGoal(link, session);
  const settings = useSettings(link);
  const { choices } = useSessionChoices(link, session, profile);
  const canGoal = !!goal?.supported && !botChat && !leadReadOnly && session?.writer === "workbench";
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
  const historyHasSkills = useMemo(() => conversationItems.some(item => item.type === "user" && /(^|\s)\$[\w:.-]+|^\s*\/[\w:.-]+/.test(item.botLetter?.text ?? item.text)), [conversationItems]);
  const slash = useSlashCommands({ link, session, text: draft, historyHasSkills, setText: mentions.change, actions: goalMode ? mentions.actions : ticketActions, completionOnly: goalMode,
    goal: canGoal && !isRevising ? { select: () => setGoalMode(true) } : undefined,
    onComplete: (caret) => requestAnimationFrame(() => input.current?.setSelectionRange(caret, caret)), onRun: (command, args) => void runInputCommand(command, args, `/${command.name}${args ? " " + args : ""}`) });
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
  useLayoutEffect(toBottom, [items, session?.status, deliveryCards]);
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
    const viewport = scroller.current;
    const content = viewport?.querySelector(".thread-inner");
    if (!viewport || !content) return;
    const ro = new ResizeObserver(toBottom);
    // When the composer wraps, the last report can slip below the viewport without changing its own height.
    // The same stick flag keeps a reader who scrolled up in place.
    ro.observe(content);
    ro.observe(viewport);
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
  // Keep sends and session controls locked. The person can draft in the current lead's composer while paused.
  const paused = leadReadOnly && botsEnabled && session?.writer === "workbench" && !session.archivedAt ? pausedLead(task) : undefined;
  const draftOnly = !!paused && paused.sessionId === session?.id;
  // An archived session has no composer (stage 14): the task page's banner says so and restores it.
  const archived = !!session && (session.writer === "archived" || !!session.archivedAt);
  // 不把输入草稿传进记录区，避免每次按键都重绘历史气泡。
  const directConversation = useMemo(() => {
    if (!directBot) return null;
    if (blocked || archived || readOnly) return { bot: directBot };
    return { bot: directBot, quote(text: string) {
      const field = input.current;
      if (!field) return;
      const draft = field.value;
      field.focus();
      field.setSelectionRange(draft.length, draft.length);
      field.insert((draft ? "\n\n" : "") + text.split("\n").map(line => "> " + line).join("\n") + "\n\n");
    } };
  }, [directBot, blocked, archived, readOnly]);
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
  const placeholder = draftOnly ? "可以先写好要求，恢复主控后再发送。"
    : remoteSub
    ? "子 agent 不能单独接收消息，请在父会话里继续。"
    : blocked
      ? `${blocked}${readOnly ? "" : "（可以先写好）"}`
      : composerPlaceholder({ readOnly, claudeSub, isRevising, planReview: !!planReview, sendKeys, newlineKey: newlineKeys,
          codexFollowup: session?.runtime === "codex" && !botChat && enterMode === "send" && newline === "shift" });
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
  const askHalt = (kind: "stop" | "now") => {
    if (!session) return;
    const request = { sessionId: session.id, kind };
    setHaltAsked(cur => cur?.sessionId === session.id && cur.kind === "stop" ? cur : request);
    // A failed send cannot clear a newer request, especially after switching sessions.
    return () => setHaltAsked(cur => cur === request ? null : cur);
  };
  // Kept the same between keystrokes, as the Transcript is drawn again only when its props change (2026-10-20).
  const halt = useRef(askHalt);
  halt.current = askHalt;
  const deliver = useCallback(
    async (itemId: string, action: DeliveryAction) => {
      const undo = action === "now" ? halt.current("now") : undefined;
      const ok = await onDelivery?.(itemId, action) ?? false;
      if (!ok) undo?.();
      return ok;
    },
    [onDelivery],
  );
  // Images must finish uploading (or be removed when they failed) before the message can go.
  const attachHold = attach.uploading ? "图片上传中…" : attach.failed ? "有图片上传失败，移除后再发送" : "";
  const referring = !isRevising && (annotationRefs?.list.length ?? 0) > 0;
  const canSend = !assignment.busy && !assignment.blocked && (!assignment.active || !!draft.trim()) && !changingCapability && !readOnly && !blocked && !attachHold && !(goalMode && (goal?.draft.busy || !!goalUnavailable || !goal?.state)) && (!!draft.trim() || (!attach.empty && !isRevising) || referring);
  const canOpenTicket = !!localTicketBot && !!leadDirectory && !readOnly && !blocked;
  const commitConflict = committing && (!!botTargets.recipients.length || !!botReply.current || assignment.active);
  const commitNotice = "快速提交只适用于当前会话。请将它和给机器人的消息分开发送，两项选择都已保留。";
  const address = JSON.stringify([sessionId, botTargets.picked, botTargets.delegated, botTargets.recipients, assignment.active, committing]);
  const latestAddress = useRef(address);
  latestAddress.current = address;
  const recipientQuestion = useMentionQuestion({ link, draft, address, picked: botTargets.picked, field: input, sending: sendingBot, images: attach.images,
    source: { sourceSessionId: sessionId ?? undefined, recipients: botTargets.recipients, delegated: botTargets.delegated } });
  const preview = useAssignmentPreview(sessionId, botTargets, draft, attach.images, mentions.preview, onError,
    [address, assignment.target, assignment.readOnly, assignment.useWorktree, session?.workspaceId, task?.topicId, goalMode, isRevising, referring, remote]);
  function canPreviewAssignment() {
    return !!leadDirectory && !remote && !isRevising && !goalMode && !referring && !mentions.routing(draft).length;
  }
  function previewAssignment() {
    if (commitConflict) return onError?.(commitNotice);
    if (!canPreviewAssignment())
      return onError?.("请在本地普通聊天中单独交办，移除消息引用和派工组提及。");
    preview.open();
  }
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
    // The suggestion is offered only in an empty composer. Insert and move the caret together so a
    // subsequent selection, command or session switch cannot be overwritten by a late focus callback.
    input.current?.insert(text);
  }

  /** "要修改": text already typed goes at once; otherwise the composer collects it. */
  async function revise(feedback: string): Promise<boolean> {
    if (!session || !planReview) return false;
    if (mentions.routing(feedback).length) { onError?.("计划的修改意见不支持 @派工组，请用普通消息发送。"); return false; }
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

  async function runInputCommand(command: SlashCommand, args: string, text: string) {
    const at = Date.now();
    const ok = await runCommand(command, args);
    if (ok && sessionId) rememberInput(sessionId, text, new Map(), { at });
    return ok;
  }

  const currentComposer = useRef<typeof composer | null>(composer);
  currentComposer.current = composer;
  useEffect(() => () => { currentComposer.current = null; }, []);

  const collaborationSession=task && session?.kind==="main" && leadDirectory && !remote && !readOnly && session.writer==="workbench" ? session : undefined;
  const collaboration=useChatCollaboration(leadDirectory,collaborationSession,items,scroller,onError);
  const dispatchCount = !botReply.current && botTargets.recipients.length && canPreviewAssignment() &&
    (assignment.active || !canGoal || goalCommand(draft) === null)
    ? botTargets.recipients.length : 0;
  const personalMessage=(()=>{
    if (localTicketBot && !attachHold) {
      try { return resourceMessage(mentions.preview(draft),attach.images); }
      catch { return; } // A stale inline token is handled by the normal send validation.
    }
  })();
  const homeWork = useHomeWorkComposer({
    link, bot: localTicketBot, sessionId, text: personalMessage?.text??"", visibleText: personalMessage ? splitFileRefItems(personalMessage.text).text : draft, attachments:personalMessage?.ids,
    eligible: !committing && !botReply.current && !goalMode && !isRevising && !assignment.active && !preview.prepared && !referring &&
      !botTargets.recipients.length && !mentions.routing(draft).length,
    disabled: !canOpenTicket || !!remote || session?.writer !== "workbench",
    profiles, focusDraft: () => input.current?.focus(), onError, onOriginal: leadDirectory?.onTask,
    onSent: () => {
      if (currentComposer.current?.id !== sessionId || currentComposer.current.text !== draft) return;
      if (sessionId) rememberInput(sessionId, draft, picks, { at: Date.now(), sent: draft.trim() });
      if (personalMessage) attach.reset();
      mentions.clearPicks();
      setDraft("");
      jumpToEnd();
    },
  });

  async function send(action: "send" | "opposite" | "now" = "send") {
    const text = draft.trim();
    if (!canSend || homeWork.busy) return;
    if (commitConflict) return onError?.(commitNotice);
    if (botReply.current) {
      if (botReply.sending || sendingBot) return;
      if (isRevising || preview.prepared || assignment.active || goalMode || referring || mentions.routing(text).length || botTargets.input.botMentions.length)
        return onError?.("请用收件人标签选择目标，退出其他发送模式后再回复。");
      const message = resourceMessage(mentions.preview(text), attach.images);
      if (!message.text.trim()) return onError?.("请填写要发送的内容。");
      try {
        if (await botReply.send(message.text, message.ids) && currentComposer.current?.id === sessionId && currentComposer.current.text === draft) {
          setDraft(""); attach.reset(); mentions.clearPicks(); botRequests.refresh(); jumpToEnd();
        }
      } catch (error) { onError?.(error instanceof Error ? error.message : "未能确认送达，请核对原会话。"); }
      return;
    }
    if (preview.prepared) return preview.dispatch();
    if (assignment.active) {
      if (botTargets.recipients.length) return previewAssignment();
      if (!canOpenTicket || isRevising || goalMode || referring || mentions.routing(text).length) return onError?.("请先退出其他发送模式并移除消息引用，再创建任务。");
      const message = resourceMessage(mentions.preview(text), attach.images);
      try {
        if (await assignment.send(message.text, message.ids, title => preview.duplicate(localTicketBot, message, title), target => openTicket({ text: mentions.preview(text), target, lead: true, readOnly: assignment.readOnly }, draft))) {
          setDraft("");
          attach.reset();
        }
      } catch (err) { onError?.(err instanceof Error ? err.message : String(err)); }
      return;
    }
    const routingIssue = mentions.routingError(text);
    if (routingIssue) return onError?.(routingIssue);
    const at = Date.now();
    const previous = items.findLast(item => item.type === "user" && item.sessionId === sessionId)?.id;
    const commandGoal = canGoal && !isRevising ? goalCommand(text) : null;
    if (goal && !isRevising && (goalMode || commandGoal !== null)) {
      if (goal.draft.busy) return;
      if (commandGoal !== null) {
        setDraft(commandGoal, true);
        if (!commandGoal) { input.current?.focus(); return; }
      }
      const objective = commandGoal ?? text;
      if (attach.images.length || referring || mentions.bots(objective).length || mentions.routing(objective).length) {
        goal.updateDraft({ note: "目标支持文字和文件引用。请移除图片、批注、机器人或派工组提及，或取消目标模式后发送。" });
        return;
      }
      const message = resourceMessage(mentions.preview(objective), []).text;
      if (await goal.change("create", message, composer.goalBudget)) {
        if (sessionId && commandGoal !== null) rememberInput(sessionId, draft, picks, { at, previous, sent: message });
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
    const { recipients, delegated } = botTargets;
    if (recipients.length && sessionId && !remote) {
      if (sendingBot || botInFlight.current) return;
      if (botTargets.input.botMentions.length !== recipients.length) {
        onError?.("原来的 Bot 已改名或不可用，请重新选择。");
        return;
      }
      if (mentions.routing(text).length) return onError?.("请将派工组提及另发。");
      const request = botTargets.requestText(text);
      if (!request) { onError?.("请输入要交给 Bot 的事。"); return; }
      const message = resourceMessage(mentions.preview(text), attach.images);
      const key = recipientSendKey(sessionId, draft, message.ids, botTargets.picked, recipients, delegated);
      const attemptKey = "amo.botSend:" + sessionId;
      const saved = readStoredJson(attemptKey) as Partial<NonNullable<typeof botSend.current>> | undefined;
      if (botSend.current?.key !== key) botSend.current = saved?.key === key && typeof saved.id === "string"
        ? { key, id: saved.id, resolved: saved.resolved === true } : { key, id: crypto.randomUUID() };
      const attempt = botSend.current;
      botInFlight.current = true;
      setSendingBot(true);
      try {
        const { id } = attempt;
        const body = { id, sourceSessionId: sessionId, text: message.text, ...(message.ids.length ? { attachments: message.ids } : {}) };
        if (!attach.empty && !attempt.resolved) {
          const result = await resolveBotMentions(link, { ...body, recipients, delegated, ...recipientQuestion.binding });
          if (currentComposer.current?.id !== sessionId || currentComposer.current.text !== draft) return;
          if (latestAddress.current !== address) return onError?.("收件人或投递方式已经变化，原消息尚未发送。");
          const action = recipientQuestion.receive(result);
          if (action === "clarify") return;
          if (action === "preview") return previewAssignment();
          attempt.resolved = true;
        }
        writeStoredJson(attemptKey, attempt);
        if (delegated && recipients.length > 1) await call(link, "POST /api/bot-mentions", {}, { ...body, recipients });
        else if (delegated) await call(link, "POST /api/bots/:id/mentions", { id: recipients[0]!.botId }, { ...body, destination: recipients[0]!.destination });
        else {
          const direct = recipients.length > 1 ? message : resourceMessage(mentions.preview(request), attach.images);
          await sendBotRequests(link, id, recipients, direct.text, sessionId, direct.ids);
        }
        writeStored(attemptKey, null);
        botSend.current = undefined;
        rememberInput(sessionId, draft, picks, { at, previous, ...(delegated ? { sent: message.text } : {}), routing: { recipients, delegated } });
        if (currentComposer.current?.id === sessionId && currentComposer.current.text === draft) {
          mentions.clearPicks();
          setDraft("");
          attach.reset();
          requestAnimationFrame(() => { if (currentComposer.current?.id === sessionId && document.activeElement === document.body) input.current?.focus(); });
        }
        botRequests.refresh();
        jumpToEnd();
      } catch (err) {
        botRequests.refresh();
        onError?.(err instanceof Error ? err.message : "Bot 请求未送达。");
      } finally { botInFlight.current = false; setSendingBot(false); }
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
      if (!(await runInputCommand(command.command, command.args, draft))) setDraft((d) => (d.trim() ? d : text));
      return;
    }
    if (await homeWork.intercept()) return;
    // Clear at once so the next message can be typed while this one is on its way; put it back if sending failed
    // (and nothing new was typed meanwhile). Clearing after the request would wipe what was typed in between.
    const content = text ? mentions.expand(text) : "";
    const { text: message, ids } = resourceMessage(content, attach.images);
    const settleReferences = beginOutcomeSend(sessionId, draft);
    setDraft("");
    const sent = attach.take();
    jumpToEnd();
    const givesWay = action === "now" && sendsNow;
    const afterTurn = !givesWay && !planReview && (action === "opposite" ? !queueAfterTurn : queueAfterTurn);
    const undoHalt = givesWay ? askHalt("now") : undefined;
    // 2026-11-05: a message sent right after 停止 never came back — no row, no error, the composer already empty. Slow:
    // the hint says it is on its way; given up on: its text comes back into the composer, saying why.
    const sid = session?.id ?? "";
    let settled = false;
    const restoreRouting = () => {
      if (currentComposer.current?.id !== sid) return;
      const routing = [...picks].filter(([, pick]) => pick.kind === "routing");
      if (routing.length) setPicks(current => new Map([...routing, ...current]));
    };
    const restoreDraft = (current: string) => current.includes(text) ? current : current.trim() ? `${text}\n\n${current}` : text;
    const slow = setTimeout(() => !settled && setSending(sid), SEND_SLOW_MS);
    const giveUp = setTimeout(() => {
      if (settled) return;
      setSending((cur) => (cur === sid ? null : cur));
      setDraft(restoreDraft);
      restoreRouting();
      onError?.(`发出去 ${SEND_GIVE_UP_MS / 1000} 秒了，Host 还没回应：文字放回了输入框。先看一眼对话里有没有这条，没有再发。`);
    }, SEND_GIVE_UP_MS);
    let ok = false;
    try { ok = await onSend(message, ids, { now: givesWay, afterTurn }); }
    finally { settleReferences(ok); }
    settled = true;
    clearTimeout(slow);
    clearTimeout(giveUp);
    setSending((cur) => (cur === sid ? null : cur));
    if (ok) {
      if (sessionId) rememberInput(sessionId, draft, picks, { at, previous, sent: message });
      attach.release(sent);
    }
    else {
      undoHalt?.();
      setDraft(restoreDraft);
      restoreRouting();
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
      const group = sessionRoutingMention(back);
      const message = group ? back.replace(group.block, "") : back;
      if (group) setPicks(current => new Map(current).set(group.tag, { kind: "routing", id: group.id }));
      const restored = original?.type === "user" ? attach.restoreMessage(message, original.images ?? []) : message;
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
    <BotDeliveryScope cards={deliveryCards}>
      <div className="thread-wrap" data-dragging={dragging || undefined} {...dropTarget}>
        <SessionDecisions decisions={decisions} openId={!readOnly && !nativeQuestionOpen ? decision?.id ?? null : null} onOpen={readOnly ? undefined : openDecision} />
        {reviewCapsule && (
          <div className="thread-reply-tools">
            {reviewCapsule}
          </div>
        )}
        <ReplyNav scroller={scroller} items={items} onBookmark={onBookmark} />
        {/* Ctrl+F finds in the conversation on the page (folded steps are not searched). */}
        <FindBar active={!!session} container={scroller} within=".thread-inner" />
        <div
          className="thread"
          data-bot-direct={directBot ? "" : undefined}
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
            {emptyBot && !deliveryCards?.length && !conversationItems.some((item) => item.type === "user" || item.type === "agent" || item.id.startsWith("bot-assignment:") || item.type === "notice" && item.key === "bot-memory") && <div className="bot-workspace-chat-welcome"><BotChatEmpty bot={emptyBot} /></div>}
            {!session && leadReadOnly && <div className="thread-empty">主控会话会在任命或恢复后创建。可以先查看专题和交付记录。</div>}
            {!session && !leadReadOnly && (emptyAction ? (
              <div className="thread-empty-stage">{emptyAction}</div>
            ) : firstMessage ? (
              <div className="thread-empty thread-first" data-testid="task-first-message">
                <div>这个任务还没有会话。新建会话后，会自动发送下面的待办说明。</div>
                <blockquote className="thread-first-text">{splitMentionRefs(firstMessage).text}</blockquote>
              </div>
            ) : (
              <div className="thread-empty">这个任务还没有会话。点击「开始新会话」后可以编辑草稿。</div>
            ))}
            <LeadPatchSession.Provider value={task?.lead && !readOnly && !isRemote && !archived ? sessionId : null}>
            <AttachLink.Provider value={link}>
              <TranscriptBots.Provider value={bots}>
              <TranscriptSkills.Provider value={slash.skillLinks}>
              <QuestionSeatContext.Provider value={seat}>
                {/* A remote session's approvals grey while its computer is away (or the grant is gone): they are checked again there. */}
                <SubagentStatusContext.Provider value={subagentStatus}>
                  <BotConversation.Provider value={{ rows: botRequests.rows, leadDirectory, collaborations: collaboration.cards, messageAction, turnAction, onChanged: botRequests.refresh,
                    onReply: localTicketBot && leadDirectory && canMentionBot && !readOnly && !botReply.sending ? row => {
                      botReply.start(row); input.current?.focus();
                    } : undefined, onFollowUp: canMentionBot && !readOnly && sessionId ? async (row, text, id) => {
                    if (!row.sessionId) throw new Error("找不到这次请求的 Bot 会话。");
                    if (row.reportToSource) {
                      await call(link, "POST /api/bots/:id/mentions", { id: row.botId }, { id, sourceSessionId: sessionId, destination: { sessionId: row.sessionId }, text: `请向 @${row.botName} 追问：${text}` });
                    } else {
                      await call(link, "POST /api/bots/:id/requests", { id: row.botId }, { id, sourceSessionId: sessionId, destination: { sessionId: row.sessionId }, text });
                    }
                    botRequests.refresh();
                  } : undefined }}>
                    <DirectConversation.Provider value={directConversation}>
                    <DelegationRows.Provider value={delegationRows}>
                      <Transcript deliveryCards={deliveryCards} earlier={earlier} session={session} items={conversationItems.filter((item) => !(item.type === "user" && (delegations.inlineReportIds.has(item.id) || item.queueCancelled || (onDelivery && !readOnly && !blocked && !archived && item.fromPerson && item.afterTurn && item.delivery === "held"))))} annotations={annotations} model={model} busy={busy || !!blocked} view={view} onApprove={onApprove} onJump={openFromTranscript} keepTurn={initialScroll?.key} {...(onDelivery && !readOnly && !blocked ? { onDelivery: deliver } : {})} givingWay={halting === "now"} waitsForSubagents={waitsForSubagents} />
                    </DelegationRows.Provider>
                    </DirectConversation.Provider>
                  </BotConversation.Provider>
                </SubagentStatusContext.Provider>
              </QuestionSeatContext.Provider>
              </TranscriptSkills.Provider>
              </TranscriptBots.Provider>
            </AttachLink.Provider>
            </LeadPatchSession.Provider>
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
          {/* Different panels can be present at once. Reusing a key can leave a stale report after delivery. */}
          {delegations.summary && <DelegationDock key={"delegation:" + session.id} summary={delegations.summary} profiles={profiles} onOpen={openFromTranscript} />}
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
          {!archived && onDelivery && !readOnly && !blocked && <MessageQueue key={"queue:" + session.id} items={items} sessionId={session.id} link={link} remote={isRemote} onSend={id => deliver(id, "now")} onError={onError} />}
          {composerNotice}
          {draftOnly && paused && task && <div className="wake-bar lead-change" data-kind="limit" role="group" aria-label="主控已暂停">
            <span className="wake-bar-dot" aria-hidden="true" />
            <div className="lead-change-copy" title={paused.reason}><strong>主控已暂停</strong><span>恢复后会处理排队消息，草稿需手动发送。</span></div>
            <ResumeLeadButton link={link} taskId={task.id} term={paused} draftPending={!!draft.trim() || !attach.empty} />
          </div>}
          {botReply.receipt && leadDirectory && <ReplyReceipt sent={botReply.receipt} open={leadDirectory.onTask} close={botReply.clearReceipt}/>}
          {!archived && !botChat && goal.goal && <SessionGoalBar key={"goal:" + session.id} control={goal} disabled={readOnly || !!blocked} />}
          {!archived && !botChat && generating && session.runtime === "codex" && <PersistentTimer items={items} effort={session.options.effort} />}
          {collaboration.jumpBar}
          {!archived && (
          <div className={`composer-card${readOnly && !draftOnly ? " disabled" : ""}${dragging ? " dropping" : ""}`}>
            {goalMode && !isRevising && <div className="goal-tag-row">
              <GoalTag disabled={goal.draft.busy} onCancel={() => setGoalMode(false)} />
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
            {commitPick?.kind === "commit" && <div className="goal-tag-row" data-testid="commit-scope">
              {commitPick.binding?.recalled ? "上次选择 · " : "仅当前会话 · "}
              {commitPick.push ? "快速提交 · 提交、合并并推送" : "快速提交 · 提交、合并，不推送"}
              {commitPick.binding?.recalled && <> · 本次仅保留文字 <button type="button" className="link-btn" onClick={() => mentions.askCommit(commitPick.binding!.at)}>重新选择</button></>}
            </div>}
            {commitConflict && <div className="composer-notice" role="status">{commitNotice}</div>}
            {botTargets.recalled && <div className="composer-notice" role="status">上次的收件人尚未启用，本次仅保留文字。
              <button type="button" className="link-btn" onClick={mentions.restoreRecipients}>使用上次的收件人</button></div>}
            {!isRevising && !goalMode && canMentionBot && <RecipientNotice text={draft} bots={availableBots} bound={botTargets.input.botMentions} pick={mentions.dropBot?.pick} disabled={!canSend || sendingBot} plain={() => void send()} />}
            {dispatchCount > 1 && !assignment.active && !preview.prepared && botTargets.preview}
            {recipientQuestion.notice}
            {preview.notice(previewAssignment)}
            {canOpenTicket && localTicketBot && !botTargets.recipients.length && !goalMode && !isRevising && !preview.prepared && <DispatchBar bot={localTicketBot} assignment={assignment} />}
            {!botTargets.input.botMentions.length && homeWork.hint}
            {homeWork.dialog}
            {botReply.field}
            <div className="chat-input">
              {botTargets.menu}
              <AttachmentInput
                key={sessionId ?? "empty"}
                ref={input}
                attach={attach}
                aria-label="输入消息"
                value={draft}
                onChange={(text, offsets) => { recall.current = null; mentions.change(text, offsets); }}
                mentionOffsets={mentions.offsets}
                onSelect={(selection) => {
                  if (recall.current && selection.selectionStart === recall.current.shown.length) return;
                  mentions.track(selection);
                  slash.track(selection);
                }}
                mentions={mentions.names}
                mentionKinds={mentions.kinds} routingIds={mentions.routingIds}
                {...botTargets.input}
                dropBot={goalMode || isRevising || sendingBot ? undefined : mentions.dropBot}
                skills={slash.skills}
                onOpenSkill={slash.openSkill}
                disabled={readOnly && !draftOnly || assignment.busy || homeWork.busy || sendingBot || (goalMode && goal.draft.busy)}
                rows={2}
                placeholder={assignment.active ? "输入任务要求，发送后创建任务" : goalMode && !isRevising ? goal.goal ? "输入新目标，发送后将替换当前目标并继续执行。" : "描述要完成的目标，发送后会持续执行。" : activeSuggestion ? "" : placeholder}
                onKeyDown={(e) => {
                  if (slash.onKeyDown(e)) return;
                  if (mentions.onKeyDown(e)) return;
                  if (!readOnly && !goalMode && !isRevising && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey &&
                      (e.key === "ArrowUp" || e.key === "ArrowDown") && browseInput(e.key)) {
                    e.preventDefault();
                    return;
                  }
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
              <SessionOptionsBar choices={choices} key={session.id} dispatched={!!task?.dispatchPermission} hasManager={!!task?.managerTaskId}
                references={botChat && !isRemote ? { field: input, mentions, find: () => setFinding({ query: "" }) } : undefined}
                goal={isRemote ? undefined : {
                  detail: !canGoal ? "当前会话暂不支持" : goalMode ? "取消目标模式，保留输入内容" : goal.goal ? "用下一条消息更新目标" : "把下一条消息设为目标",
                  action: canGoal && !isRevising && !goal.draft.busy ? () => {
                    setGoalMode(!goalMode);
                    requestAnimationFrame(() => input.current?.focus());
                  } : undefined,
                }}
                continuous={settings?.modelPrefs?.[session.profileId]?.continuousMode === true}
                link={link} session={session} attach={attach} composerDisabled={readOnly || assignment.busy} profile={profile} profiles={profiles} presets={presets} disabled={readOnly || isRemote} botChat={botChat} lead={!!task?.lead} lockPermission={lockPermission} onSwitchSession={onJump} assignWork={canOpenTicket ? assignWork : undefined} taskTag={assignment.tag} />
              {assignment.dialog}
              {preview.recipients && leadDirectory && sessionId && <AssignmentPreview key={preview.key} prepared={preview.prepared} onPrepare={preview.prepare} scope={sessionId} link={link} tasks={leadDirectory.tasks} topics={leadDirectory.topics} workspaces={leadDirectory.workspaces}
                workspaceId={assignment.target?.workspaceId ?? session?.workspaceId ?? undefined} topicId={assignment.target ? assignment.target.topicId : task?.topicId ?? undefined}
                readOnly={assignment.active ? assignment.readOnly : undefined} useWorktree={assignment.active ? assignment.useWorktree : undefined}
                recipients={preview.recipients} onTask={leadDirectory.onTask} onClose={preview.close}
                onDone={() => { preview.close(); assignment.clear(); setDraft(""); attach.reset(); mentions.clearPicks(); }} />}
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
                <DispatchActions recipients={dispatchCount} delegated={botTargets.delegated} requiresPreview={assignment.active} prepared={preview.prepared}
                  onPreview={previewAssignment} onSend={() => void send()}
                  disabled={!canSend || homeWork.busy || preview.changed || (dispatchCount > 0 && (sendingBot || !botTargets.requestText(draft)))}
                  label={assignment.active ? "发送并创建任务" : isRevising ? "发送修改意见" : sendLabel}
                  title={assignment.blocked ? "请先选择专题或项目" : assignment.active ? "发送并创建任务" : isRevising ? "把修改意见发给 Claude" : goalMode ? sendLabel : generating ? `${followupHint}${oppositeHint}${immediateHint}` : sendKeys} />
              </div>
            </div>
          </div>
          )}
          <ComposerStats stats={stats} partial={!!earlier} canCompact={!readOnly && session.runtime !== "dsh" && session.runtime !== "deepseek" && !isRemote}
            contextHint={!readOnly && !isRemote && <ContextHint key={session.id} link={link} session={session} context={stats.context} items={items} />}
            busy={generating || compacting} compacting={compacting} onCompact={() => void runCommand(COMPACT, "")} />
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
      {canOpenTicket && ticketMenu && ticketMenu.sessionId === sessionId && <ContextMenu at={ticketMenu} label="任务操作" onClose={() => setTicketMenu(undefined)}>
        <button type="button" role="menuitem" autoFocus onClick={() => { openTicket(ticketMenu.seed); setTicketMenu(undefined); setBar(null); setTicketPassage(undefined); window.getSelection()?.removeAllRanges(); }}>用这段内容创建任务</button>
      </ContextMenu>}
      {localTicketBot && leadDirectory && ticket && ticket.sessionId === sessionId && <LocalBotTicket key={sessionId} directory={leadDirectory} bot={localTicketBot} workspaceId={session?.workspaceId ?? null} sessionId={ticket.sessionId} seed={ticket}
        onClose={() => setTicket(undefined)} onCreated={() => {
          if (ticket.clearDraft !== undefined && currentComposer.current?.id === sessionId && currentComposer.current.text === ticket.clearDraft) {
            setDraft("");
            attach.reset();
            mentions.clearPicks();
            if (ticket.target) assignment.clear();
          }
        }} />}
    </BotDeliveryScope>
  );
}
