import { workbenchEntries } from "../shell/entries.js";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useTaskSource } from "../teamtasks/useTaskSource.js";
import { settingsPageForPlugin } from "../modules/internalPlugins.js";
import { TaskPermissionActions } from "./TaskPermissionActions.js";
import { TaskUnityRuns } from "../settings/unity/TaskUnityRuns.js";
import { useContentFade } from "../shell/motion.js";
import { EXECUTION_LABELS, planeTicketChatJobId, TODO_CONTEXT, type Id } from "@amo-studio/protocol";
import { isManagedBy, projectWorkspaces, selectLeadRoutingGroup, supportsLeadRuntime, type Annotation, type BotTopicProposal, type ApprovalDecision, type ChecklistItem, type GorillaBoardReference, type ModelProfile, type Session, type NewSessionInput, type Task, type TaskColumn, type TodoView, type Topic, type Workspace } from "@amo-studio/protocol";
import { call, HostApiError, type HostLink, type Passage } from "../host/client.js";
import { HISTORY_PAGE_SIZE, useReviewItems, useSessionItems } from "../host/useSessionItems.js";
import { useLiveResource } from "../host/live.js";
import { useAnnotations } from "../review/useAnnotations.js";
import { useAnnotationRefs } from "../review/annotationRefs.js";
import { rememberSession } from "../shell/lastPlace.js";
import { navHistory } from "../shell/navHistory.js";
import { shortModel } from "../lib/profiles.js";
import { StartingCover } from "../lib/StartingCover.js";
import { sessionModelName, useProfileChoices } from "../lib/choices.js";
import { modelBadge, taskModelSource } from "../lib/task-models.js";
import { TaskModelPill } from "../lib/TaskModels.js";
import { ForkFromReply } from "../chat/Transcript.js";
import { ForkDialog } from "./ForkDialog.js";
import { SessionTree } from "./SessionTree.js";
import { NewSessionCard, NewSessionPopover, todoOpening } from "./NewSessionCard.js";
import { draftRoutingPicks, readSessionDraft, writeSessionDraft } from "./sessionDraft.js";
import type { MentionPick } from "../attach/mentions.js";
import { Thread } from "./Thread.js";
import { BotAvatar } from "../bots/BotAvatar.js";
import { BotReviewCapsule } from "../bots/BotChangesView.js";
import { HolderTag, LeadHolderTag, RouteDeclineMark } from "./HolderTag.js";
import { executionHolder } from "./holder.js";
import { botChatKind, useBots } from "../bots/roster.js";
import { BotTopicProposalCards } from "../bots/BotTopicProposalCards.js";
import { flash } from "./ReplyNav.js";
import { annotationRange, flashAnnotation, flashRange, highlightsSupported, scrollToBox } from "../review/highlights.js";
import { REVEAL_ITEM_EVENT, type DeliveryAction } from "../chat/Transcript.js";
import { useSettings } from "../settings/useSettings.js";
import { showToast } from "../lib/toast.js";
import { AnnotationPanel } from "../review/AnnotationPanel.js";
import { MailPanel, useTaskMail } from "../collab/MailPanel.js";
import { DecisionPanel, useOpenDecisions } from "../collab/DecisionPanel.js";
import { NotesPanel, useTaskNotes } from "../collab/NotesPanel.js";
import { ChecklistPanel } from "../collab/ChecklistPanel.js";
import { EnvPanel } from "./EnvPanel.js";
import { EditableName } from "./EditableName.js";
import { openReview, useIsGitRepo } from "../gitreview/open.js";
import { latestMainSession } from "../gitreview/logic.js";
import { OnCanvasToggle } from "../canvas/OnCanvasToggle.js";
import { bookmarkPassage, openMarks } from "../marks/open.js";
import { BookmarkCancelled } from "../marks/NotePrompt.js";
import { MarkButton } from "../marks/MarkButton.js";
import { FileLinks, type PreviewTarget } from "../files/FileLinks.js";
import { taskInfoSurface, taskSurface, topicSurface } from "../board/botMaterials.js";
import { marksSurface, reviewSurface, sessionChangesSurface } from "./botTargets.js";
import { IconFile } from "../attach/icons.js";
import { FilePreview } from "../files/FilePreview.js";
import { ArchiveIcon, formatDay } from "./Archived.js";
import { LeadRoutingMenu, PopMenu, STATUS_DOT, StatusMenu, TaskMeta, TopicPicker, below, useGitBranch, type Anchor } from "./TaskHead.js";
import { SessionBanners, SessionHead } from "./SessionHead.js";
import { WorktreeBar } from "./WorktreeBar.js";
import { CopyId } from "../lib/CopyId.js";
import { COLUMN_NAMES } from "../lib/status.js";
import { useDragWidth } from "../lib/dragWidth.js";
import { DescriptionDialog } from "./DescriptionDialog.js";
import { canBindTodo, loadTodoForBind, TodoBindDialog, type TodoBindTarget } from "./TodoBindDialog.js";
import { PlanBanner, useTaskPlans } from "../taskplans/TaskPlans.js";
import { LeadChangeBanner, UndoLeadChange } from "./LeadChange.js";
import { RelayBanner, useRelays } from "../relays/Relays.js";
import type { ReadPlace } from "./readPlace.js";
import { copyStatus } from "../remote/remote.js";
import { useStoredIds } from "../lib/storedIds.js";
import { PINNED_KEY } from "../focus/pins.js";
import { readStored, writeStored } from "../lib/stored.js";
import { TaskOutcomes } from "../bots/OutcomeLibrary.js";
import { clearPendingOutcomeDraft, movePendingOutcomeDraft, pendingOutcomeDraft } from "../bots/outcomeDraft.js";
import { TaskGovernanceChain } from "./TaskGovernanceChain.js";
import { RootDeliveryReviewDialog, consumeJumpToRootDelivery, markJumpToRootDelivery, rootResultStatusBadge, useRootDelivery } from "./RootDeliveryReview.js";
import { BotChatHeader } from "../bots/BotChatHeader.js";
import { useDeliveryTimeline } from "./DeliveryInbox.js";
import { LeadProgressCapsule, leadProgressSummary } from "./LeadProgress.js";
import { ResponsibilityHub } from "./ResponsibilityHub.js";
import { useContactCards } from "./ContactRequests.js";
import { moveTask } from "./moveTask.js";
import { usePrerequisites, waitingTitles, WAITING_HINT } from "./prerequisites.js";
import { ConfirmDialog } from "../lib/ConfirmDialog.js";
import { decisionNeedsPerson } from "../focus/managedAttention.js";
import { useMarkReviewSeen } from "../board/reviewSeen.js";
import { LocalTeamBoardTask } from "../teamtasks/StudioTeamBoard.js";
import { LocalGorillaTask } from "../teamtasks/LocalGorillaTask.js";
import { PlaneBotTaskAction, usePlaneBotJob } from "../teamtasks/PlaneBot.js";
import { planeBotNeedsAttention } from "../teamtasks/planeBotAttention.js";
import { PlaneBotConversation } from "../teamtasks/PlaneBotConversation.js";
import { TaskWorkspaceDialog } from "./TaskWorkspaceDialog.js";
import { LeadAppointment, openLeadReceipt, type LeadSeed } from "../bots/LeadAppointment.js";
import { MessageLeadReceipt } from "../bots/LeadConversation.js";
import { localLeadSession } from "../bots/LeadWorkflow.js";
import { TaskBotPanel } from "./TaskBotPanel.js";
import type { LeadAttentionTarget } from "../bots/lead-navigation.js";

/** The right column starts open on 环境 and remembers the person's choices. */
const SIDEBAR_KEY = "amo.taskSidebar";
const SIDEBAR_VIEW_KEY = "amo.taskSidebarView";
const HUB_COMPACT_KEY = "amo.taskHubCompact";
type SidebarView = "environment" | "activity" | "lead" | "outcomes" | "description" | "unity";
/** Whether the embedded session list in the right hub is folded. */
const SESSIONS_KEY = "amo.sessionsFolded";
const readFlag = (key: string): boolean => readStored(key) === "1";
const writeFlag = (key: string, on: boolean): void => writeStored(key, on ? "1" : "0");

interface TaskPageProps {
  link: HostLink;
  task: Task;
  sessions: readonly Session[];
  /** All tasks (mail shows which task it came from). */
  tasks?: readonly Task[];
  workspaces: readonly Workspace[];
  topics?: readonly Topic[];
  profiles: readonly ModelProfile[];
  /** This task's checklist (from a pack template). */
  checklist?: readonly ChecklistItem[];
  initialSessionId?: string;
  initialDeliveryId?: string;
  /** Opened at a bookmarked passage of `initialSessionId` (书签): scrolled to and flashed once its reply is there. */
  passage?: Passage;
  /** 后退 back to this page: where `initialSessionId`'s conversation had been read. */
  restoreScroll?: ReadPlace;
  /** Opened right after the task was made: the session list starts folded (2026-10-15). */
  justCreated?: boolean;
  inBotWorkspace?: boolean;
  onBack(): void;
  onOpenTask?(taskId: string, sessionId?: string): void;
  onOpenBot?(botId: string): void;
  onOpenContact?(entry: import("@amo-studio/protocol").ResponsibilitySource): void;
  onOpenCanvas?(topicId: string, taskId: string, attention?: LeadAttentionTarget, originatingSession?: string): void;
  onOpenGorillaOriginal?(reference: GorillaBoardReference): void;
}

type Toast = { text: string; command?: string; error?: boolean } | null;

/** Task page: session tree | conversation with composer. Annotations and the scratchpad join in stage 2. */
export function TaskPage({ link, task, sessions, tasks = [task], workspaces, topics = [], profiles, checklist = [], initialSessionId, initialDeliveryId, passage, restoreScroll, justCreated = false, inBotWorkspace = false, onBack, onOpenTask, onOpenBot, onOpenContact, onOpenCanvas, onOpenGorillaOriginal }: TaskPageProps) {
  const bots = useBots(link, !task.remote);
  const ownerBot = bots.find((bot) => bot.taskId === task.id);
  // The Bot holding this execution card (Bot 持卡 step 2b, 2026-12-11): holderBot, which on a lead card is its term,
  // so lead cards stay out of the execution behaviours (Bot model for new sessions, no terminal).
  const executor = executionHolder(task);
  const executorBot = executor && bots.find((bot) => bot.id === executor.id);
  useMarkReviewSeen(task);
  const own = sessions.filter((s) => s.taskId === task.id);
  // Imported todos may only have a title and description. They are task context, not user-authored instructions.
  const startFromTask = !task.remote && task.column === "todo" && own.length === 0 &&
    (task.title.trim() || task.description?.trim() || task.firstMessageAttachments?.length);
  const firstMessage = task.firstMessage || (startFromTask ? TODO_CONTEXT : undefined);
  const localLead = task.lead && task.leadMode === "local";
  const localMain = localLeadSession(task, own);
  // The first live session; in an archived task (or one whose sessions are all archived), the latest archived one.
  const firstSession = () => localMain ?? own.find((s) => !s.archivedAt) ?? [...own].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  const [selected, setSelected] = useState<string | null>(initialSessionId ?? firstSession()?.id ?? null);
  // Notices float over the window (lib/toast); null clears nothing, they go away by themselves.
  const setToast = (t: Toast) => void (t && showToast(t));
  const [busy, setBusy] = useState(false);
  // The quick look of a file named in the conversation (stage 12); it takes the right column while open.
  const [preview, setPreview] = useState<PreviewTarget | null>(null);

  useEffect(() => {
    // The session event may arrive before the start request completes.
    if (!selected && busy) return;
    if (!selected || !own.some((s) => s.id === selected)) {
      const first = firstSession();
      if (first) setSelected(first.id);
    }
  }, [selected, own, busy]);

  const session = own.find((s) => s.id === selected) ?? null;
  const conversation = useContentFade(session?.id ?? null);
  const chatBot = inBotWorkspace && session?.kind === "main" && !session.parentId ? ownerBot : undefined;
  const ticketChatTitle = session && planeTicketChatJobId(session.id) ? session.title : undefined;
  // Bot 开专题提案 (Bot 持卡 step 7, 2026-12-11): one load per Bot chat, drawn under the turn that filed each one.
  const proposalChatId = ownerBot && session?.kind === "main" && !session.parentId && !session.archivedAt ? session.id : null;
  const [topicProposals, , reloadTopicProposals] = useLiveResource<BotTopicProposal[]>({
    initial: [],
    load: proposalChatId ? () => call(link, "GET /api/sessions/:id/bot-topic-proposals", { id: proposalChatId }) : null,
    reloadOn: (event) => event.type === "bots.changed",
    reloadDelay: 150,
  }, [link.url, link.token, proposalChatId]);
  // The session looked at here, for coming back to this task after a restart (shell/lastPlace).
  useEffect(() => {
    if (session) rememberSession(task.id, session.id);
    // 后退 / 前进: another session of this task is another place.
    if (session) navHistory.pickSession(task.id, session.id);
  }, [task.id, session?.id]);
  const settings = useSettings(link);
  const leadBotId = task.botLead?.kind === "appointed" ? task.botLead.term.botId : undefined;
  const leadBotRoutingGroupId = bots.find((bot) => bot.id === leadBotId)?.routingGroupId ?? null;
  const routingConfig = settings?.routingConfig;
  const routingGroups = routingConfig?.groups ?? [];
  const explicitRoutingGroup = routingConfig && task.routingGroupId
    ? selectLeadRoutingGroup({ ...routingConfig, defaultGroupId: null }, task.routingGroupId, () => null)
    : null;
  const botRoutingGroup = routingConfig && leadBotRoutingGroupId
    ? selectLeadRoutingGroup({ ...routingConfig, defaultGroupId: null }, leadBotRoutingGroupId, () => null)
    : null;
  const inheritedRoutingGroup = routingConfig
    ? selectLeadRoutingGroup(routingConfig, null, () => leadBotRoutingGroupId)
    : null;
  const leadRoutingLabel = task.lead && !task.remote && !task.archivedAt && routingConfig
    ? (explicitRoutingGroup ?? inheritedRoutingGroup)?.name ?? "未配置"
    : null;
  const { teamTasksEnabled } = workbenchEntries(settings);
  const botsEnabled = settings?.botsEnabled !== false;
  const conversationBot = executor ? executorBot : ownerBot;
  const botBlock = (task.botId || ownerBot || executor) && (!botsEnabled ? "Bots 已关闭" : !conversationBot ? "Bot 配置不可用" : !conversationBot.enabled ? "这个 Bot 已停用" : undefined);
  const { items, earlier, ready: historyReady, error: historyError } = useSessionItems(link, session?.id ?? null, HISTORY_PAGE_SIZE, true,
    session?.id === initialSessionId ? passage?.itemId ?? restoreScroll?.key : undefined);
  useEffect(() => { if (historyError) showError(historyError); }, [historyError]);
  const annotations = useAnnotations(link, session?.id ?? null);
  const annotationRefs = useAnnotationRefs(session?.id ?? null, annotations);
  // The model by name ("GPT-6.1 Sol", "Opus 5.5"), also when it is the profile's default.
  const { choices: sessionChoices } = useProfileChoices(link, session?.profileId);
  const sessionBadge = session && modelBadge(session, profiles, sessionChoices);
  const holderSource = !task.remote && (task.holderBot || task.lead) ? taskModelSource(own, task.plannedModel) : undefined;
  const sameChannel = holderSource?.profileId === session?.profileId;
  const { choices: holderChoices } = useProfileChoices(link, sameChannel ? null : holderSource?.profileId);
  const holderBadge = holderSource && modelBadge(holderSource, profiles, sameChannel ? sessionChoices : holderChoices);
  const modelText = session ? sessionModelName(sessionChoices, session.options) : null;
  const profile = (id: string) => profiles.find((p) => p.id === id);
  const copy = copyStatus(task);
  const [loadedPlaneBotJob, setPlaneBotJob] = usePlaneBotJob(link, teamTasksEnabled && !copy ? task.id : null);
  const planeBotJob = teamTasksEnabled && !copy ? loadedPlaneBotJob : null;
  const taskSource = useTaskSource(link, task.id, { enabled: copy ? false : settings && teamTasksEnabled, showLink: !chatBot });
  const localSessionId = copy ? null : session?.id ?? null;
  const reviewItems = useReviewItems(link, earlier ? localSessionId : null, items);
  const prerequisites = usePrerequisites(link);
  const waitingOn = !copy && task.column === "todo" ? waitingTitles(prerequisites, task.id, tasks) : [];
  // 追踪 on the session bar (2026-11-03, 问题 #15): Focus's own 置顶 list, followed across windows.
  const focusPins = useStoredIds(PINNED_KEY);
  const taskWorkspace = workspaces.find((w) => w.id === task.workspaceId);
  const taskTopic = topics.find((t) => t.id === task.topicId);
  const sessionWorkspaceId = session?.workspaceId ?? task.workspaceId;
  const sessionWorkspace = workspaces.find((w) => w.id === sessionWorkspaceId);
  const git = useGitBranch(link, copy ? null : task.workspaceId);
  const otherSessionGit = useGitBranch(link, !copy && sessionWorkspaceId !== task.workspaceId ? sessionWorkspaceId : null);
  const sessionBranch = sessionWorkspaceId === task.workspaceId ? git : otherSessionGit;
  const reviewSession = session && !session.archivedAt ? session : latestMainSession(sessions, task.id);
  const reviewWorkspaceId = reviewSession?.workspaceId ?? task.workspaceId;
  const reviewTarget = reviewSurface(link, task, workspaces.find(w => w.id === reviewWorkspaceId), reviewSession);
  const marksTarget = marksSurface(link, task, taskTopic);
  const changesTarget = useMemo(() => sessionChangesSurface(task, session, reviewItems, session?.cwd || sessionWorkspace?.path),
    [task, session, reviewItems, sessionWorkspace?.path]);
  const gitRepo = useIsGitRepo(link, copy ? null : reviewWorkspaceId);
  const sessionChangesAction = {
    ...changesTarget,
    title: localSessionId ? "查看当前会话所有已记录的文件改动" : "当前未选择会话",
    disabled: !localSessionId,
    onClick: () => {
      if (!session) return;
      openReview({ workspaceId: session.workspaceId, sessionId: session.id, sessionChanges: true });
    },
    "data-testid": "task-session-changes",
  };
  const [statusAt, setStatusAt] = useState<(Anchor & { trigger?: HTMLElement }) | null>(null);
  const statusDisabled = !!task.archivedAt || busy || !!copy;
  const [routingMenu, setRoutingMenu] = useState<{ at: Anchor; trigger: HTMLElement } | null>(null);
  const canChangeRouting = !!leadRoutingLabel && !copy && !busy && routingGroups.length > 0;
  const [picking, setPicking] = useState<"topic" | "workspace" | null>(null);
  const [taskMenu, setTaskMenu] = useState<Anchor | null>(null);
  const [describing, setDescribing] = useState(false);
  const [deliveryReviewOpen, setDeliveryReviewOpen] = useState(false);
  const [reviewingFromChain, setReviewingFromChain] = useState(false);
  const lastDeliveryTaskId = useRef(task.id);
  const rootDelivery = useRootDelivery(link, task, tasks, !copy && !inBotWorkspace && !planeBotJob, deliveryReviewOpen, task.lead && !task.managerTaskId ? sessions : undefined);
  const rootDeliveryPending = rootDelivery.isRoot && !!rootDelivery.pendingReview && !planeBotJob;
  const rootDeliveryBadge = rootResultStatusBadge(rootDelivery.latestRootResult);
  const deliveryTarget = taskInfoSurface(task, "交付与验收", [rootDelivery.version > 0 && `第 ${rootDelivery.version} 版交付`, rootDeliveryBadge.text].filter(Boolean).join(" · "), "松手引用交付状态 · 不验收");
  useEffect(() => {
    if (!rootDelivery.isRoot) setDeliveryReviewOpen(false);
  }, [rootDelivery.isRoot]);
  useEffect(() => {
    const changed = lastDeliveryTaskId.current !== task.id;
    lastDeliveryTaskId.current = task.id;
    if (consumeJumpToRootDelivery(task.id)) setDeliveryReviewOpen(true);
    else if (changed) setDeliveryReviewOpen(false);
  }, [task.id]);
  const [leadSeed, setLeadSeed] = useState<LeadSeed>();
  const [preparingHandoff, setPreparingHandoff] = useState(false);
  /** 绑定到待办 (问题 #10): the 便签's 待办 to pick from, for the task or one of its sessions. */
  const [todoBind, setTodoBind] = useState<{ view: TodoView; target: TodoBindTarget } | null>(null);
  const bindTodo = (target: TodoBindTarget) => void loadTodoForBind().then((view) => view && setTodoBind({ view, target }));
  // 拆任务提案 this task (a 主控) made, while they wait for the person (also on its topic's canvas).
  const plans = useTaskPlans(link).filter((p) => p.fromTaskId === task.id);
  // 传话 to this task, or from it (a 主控), waiting for the person.
  const relays = useRelays(link).filter((r) => r.toTaskId === task.id || r.fromTaskId === task.id);
  // 2026-11-18（用户定）：侧栏顶上有了「环境与上下文」，没手动开关过侧栏的人默认打开；开关过的照旧。
  const [sidebar, setSidebarState] = useState(() => !inBotWorkspace && (readStored(SIDEBAR_KEY) === null || readFlag(SIDEBAR_KEY)));
  const setSidebar = (on: boolean) => {
    setSidebarState(on);
    if (!inBotWorkspace) writeFlag(SIDEBAR_KEY, on);
  };
  const [hubCompact, setHubCompactState] = useState(() => readFlag(HUB_COMPACT_KEY));
  const setHubCompact = (on: boolean) => {
    setHubCompactState(on);
    writeFlag(HUB_COMPACT_KEY, on);
  };
  const sidebarW = useDragWidth("amo.taskSidebarWidth", 324, 272, 540, true);
  const [sidebarView, setSidebarViewState] = useState<SidebarView>(() => {
    const stored = readStored(SIDEBAR_VIEW_KEY);
    return stored === "activity" || stored === "lead" || stored === "outcomes" || stored === "description" ? stored : "environment";
  });
  const setSidebarView = (view: SidebarView) => {
    setSidebarViewState(view);
    writeStored(SIDEBAR_VIEW_KEY, view);
  };
  // Active Plane Bot tasks show their local description from the original-work-item menu.
  const showDescriptionTab = !planeBotJob || !!task.archivedAt;
  const showUnityTab = !copy && !!settings?.internalPlugins?.some(plugin => settingsPageForPlugin(plugin)?.id === "unity-verification");
  const showOutcomesTab = !copy && !task.archivedAt && !task.botId && workspaces.some(w => w.id === task.workspaceId && !w.archivedAt);
  // Paused robots may still have reminders to cancel. Keep the tab available even when the last one is paused.
  const showLeadTab = !copy && (localLead || !!task.botLead || (!inBotWorkspace && (!!task.capabilityBots?.length || !!task.botParticipation?.length || (botsEnabled && (!!executor || !!task.holderSwitch || bots.length > 0)))));
  const botTabLabel = localLead && !task.botLead ? "主控" : "机器人";
  const leadSummary = task.lead && !copy && rootDelivery.isRoot ? leadProgressSummary(rootDelivery, sessions, prerequisites) : null;
  const leadAttentionCount = leadSummary ? leadSummary.blocked + leadSummary.pending + leadSummary.questions : 0;
  const botTabDotTone = (task.holderSwitch && task.holderSwitch.state !== "failed") || task.botLead?.kind === "pending-upgrade" || (task.botLead?.kind === "appointed" && task.botLead.term.state === "handing-off") || leadAttentionCount > 0 || !!leadSummary?.awaitingSummary
    ? "attention"
    : own.some((s) => !s.archivedAt && s.status === "running") || (task.botLead?.kind === "appointed" && task.botLead.term.runState === "running") || (leadSummary?.running ?? 0) > 0
      ? "running"
      : task.botLead?.kind === "appointed" || localLead
        ? "lead"
        : executor
          ? "muted"
          : undefined;
  const activeSidebarView = (sidebarView === "description" && !showDescriptionTab) || (sidebarView === "lead" && !showLeadTab) ||
    (sidebarView === "outcomes" && !showOutcomesTab) || (sidebarView === "unity" && !showUnityTab) ? "environment" : sidebarView;
  // A task just made opens with its list hidden (it has one session: nothing to choose between); otherwise the list is
  // as the person last left it. The page is keyed by task, so this is read once per task opened.
  const [sessionsHidden, setSessionsHiddenState] = useState(() => inBotWorkspace || (!justCreated && readFlag(SESSIONS_KEY)));
  const setSessionsHidden = (on: boolean) => {
    setSessionsHiddenState(on);
    if (!inBotWorkspace) writeFlag(SESSIONS_KEY, on);
  };
  const triggerNewSession = () => {
    const field = conversation.current?.querySelector<HTMLElement>(".thread-empty-stage .todo-composer .resource-input");
    if (field) {
      field.focus();
      return;
    }
    if (executor && !copy) {
      void newSession({
        profileId: executor.profileId,
        ...(firstMessage ? todoOpening(firstMessage, "", !task.firstMessage) : {}),
        ...(task.firstMessageAttachments?.length ? { attachments: task.firstMessageAttachments } : {}),
      });
      return;
    }
    const next = !creating;
    setCreating(next);
    if (next) {
      setSidebar(true);
      setSessionsHidden(false);
    }
  };
  // The new-session wide popover beside the sidebar, opened from 新会话 (2026-12-22).
  const [creating, setCreating] = useState(false);
  const sessionsSectionRef = useRef<HTMLElement>(null);
  const sessionProfiles = localLead ? profiles.filter((profile) => supportsLeadRuntime(profile.runtime)) : profiles;
  const remoteSpec = copy ? { name: copy.name, allowed: task.remote!.allowed, blocked: copy.blocked } : undefined;

  /** A save from the annotation bubble: true once stored, else the error as a notice (the bubble keeps the draft). */
  async function annotationCall(fn: () => Promise<unknown>): Promise<boolean> {
    try {
      await fn();
      return true;
    } catch (err) {
      setToast({ text: err instanceof HostApiError ? err.message : String(err), error: true });
      return false;
    }
  }

  function changeLead(action: "confirm" | "cancel" | "undo") {
    const change = task.leadChange;
    if (!change) return;
    setTaskMenu(null);
    if (action === "undo" && !window.confirm("撤销主控升级并恢复原执行会话和权限？专题和交接记录会保留。")) return;
    void run(() => call(link, "POST /api/tasks/:id/lead-change", { id: task.id }, { id: change.id, action }), ({ sessionId }) => {
      if (action === "undo") setSelected(sessionId);
      showToast(action === "undo" ? "已恢复原执行会话" : action === "cancel" ? "已取消升级" : "已确认，当前工作结束后切换为主控");
    });
  }

  async function run<T>(fn: () => Promise<T>, onDone?: (value: T) => void) {
    setBusy(true);
    try {
      const value = await fn();
      onDone?.(value);
    } catch (err) {
      setToast({ text: err instanceof HostApiError ? err.message : String(err), error: true });
    } finally {
      setBusy(false);
    }
  }

  const setColumn = (column: TaskColumn) => {
    if (column === "done" && task.finalDelivery && (rootDeliveryPending || task.finalDelivery.pendingId || task.finalDelivery.reopenedId)) return setDeliveryReviewOpen(true);
    return run(() => moveTask(link, task, column));
  };
  /** 转移: into another topic, or out of its topic (null). */
  const setTopic = (topicId: string | null) =>
    topicId === task.topicId ? Promise.resolve() : run(() => call(link, "PATCH /api/tasks/:id", { id: task.id }, { topicId }));
  const newTopic = (title: string) =>
    run(async () => {
      const topic = await call(link, "POST /api/topics", {}, { title });
      return call(link, "PATCH /api/tasks/:id", { id: task.id }, { topicId: topic.id });
    });
  const setRoutingGroup = (nextId: string | null) => {
    const currentExplicitId = explicitRoutingGroup?.id ?? null;
    if (nextId === currentExplicitId) return Promise.resolve();
    const pickedName = nextId
      ? routingGroups.find((group) => group.id === nextId)?.name ?? nextId
      : inheritedRoutingGroup?.name ?? "未配置";
    return run(
      () => call(link, "PATCH /api/tasks/:id", { id: task.id }, { routingGroupId: nextId }),
      () => setToast({ text: nextId ? `已切换主控派工组为「${pickedName}」，后续派工生效` : `已恢复沿用默认派工组（${pickedName}）` }),
    );
  };
  // Archiving the whole task stays on the now read-only page with its banner and a plain notice (2026-12-30: no modal dialog).
  const archiveTask = () => {
    // A copy of a remote task is deleted here, not kept as archived: back to where it was opened from.
    if (copy)
      return run(() => call(link, "POST /api/tasks/:id/archive", { id: task.id }), () => {
        setToast({ text: `已清掉这台电脑上的副本，任务在 ${copy.name} 上照常` });
        onBack();
      });
    return run(() => call(link, "POST /api/tasks/:id/archive", { id: task.id }), () => setToast({ text: "任务已归档。" }));
  };
  const unarchiveTask = () => run(() => call(link, "POST /api/tasks/:id/unarchive", { id: task.id }), () => setToast({ text: "任务已恢复。" }));
  // 正在启动: the conversation column is covered while a new session starts (its process takes a few seconds).
  const [starting, setStarting] = useState<string | null>(null);
  const starts = <T,>(profileId: string, fn: () => Promise<T>) => async () => {
    setStarting(`正在启动 ${shortModel(profile(profileId))}…`);
    try {
      return await fn();
    } finally {
      setStarting(null);
    }
  };
  // Send the filed message with session creation so the Host starts work and updates the board together.
  // Not started and its prerequisites not finished (2026-11-17, plans/done/task-dependencies.md): asked first, and started only
  // once confirmed — the Host refuses the first session otherwise.
  const draftKey = `todo-supplement:${task.id}`;
  const [extra, setExtra] = useState(() => readSessionDraft(draftKey));
  const [extraPicks, setExtraPicks] = useState<ReadonlyMap<string, MentionPick>>(() => draftRoutingPicks(draftKey));
  useLayoutEffect(() => {
    if (firstMessage && !copy) writeSessionDraft(draftKey, extra, Date.now(), false, "", extraPicks);
  }, [draftKey, extra, extraPicks, firstMessage, copy]);
  const supplement = {
    value: extra, change: setExtra, picks: { value: extraPicks, set: setExtraPicks }, tasks, sessions, projects: projectWorkspaces(workspaces),
    bots: firstMessage && botsEnabled && !botBlock && !executor && !task.botId && !ownerBot && !planeBotJob && !task.archivedAt ? bots : [],
  };
  const [early, setEarly] = useState<{ input: NewSessionInput; waiting: string[] } | null>(null);
  const newSession = async (input: NewSessionInput, confirmed = false) => {
    if (busy) return;
    const request = confirmed ? { ...input, confirmed } : input;
    // Disable Start during the prerequisite check too, so a double click cannot launch two first turns.
    return run(starts(input.profileId, async () => {
      if (!confirmed && !copy && own.length === 0) {
        const waiting = await call(link, "GET /api/tasks/:id/prerequisites", { id: task.id }).catch(() => []);
        if (waiting.length) return setEarly({ input: request, waiting: waiting.map((t) => t.title || t.id) });
      }
      return call(link, "POST /api/tasks/:id/sessions", { id: task.id }, request);
    }), (s) => {
      if (!s) return;
      if (request.todoStart && readSessionDraft(draftKey) === extra) {
        writeSessionDraft(draftKey, "");
        setExtra("");
        setExtraPicks(new Map());
      }
      setSelected(s.id);
      if (!copy && s.workspaceId === task.workspaceId) {
        try { movePendingOutcomeDraft(task.workspaceId, task.id, s.id); }
        catch { setToast({ text: "会话已创建。产出引用仍保留在任务草稿。", error: true }); }
      }
    });
  };
  const restore = (id: string) => run(() => call(link, "POST /api/sessions/:id/unarchive", { id }), () => setSelected(id));
  const [forkPoint, setForkPoint] = useState<{ id: string; turnItemId: string; answer: string }>();
  const canForkReply = session?.runtime === "codex" && session.kind !== "sub" && !!session.runtimeRef && session.writer !== "terminal-handoff" && !session.archivedAt && !task.archivedAt && !copy && !task.lead && !busy;
  const forkSessionId = canForkReply ? session?.id : undefined;
  const openReplyFork = useMemo(() => forkSessionId ? (turnItemId: string, answer: string) => setForkPoint({ id: forkSessionId, turnItemId, answer }) : null, [forkSessionId]);
  useEffect(() => { setForkPoint(undefined); }, [session?.id]);
  // A branch makes something to choose between: the list shows for this task (the remembered choice stays).
  const fork = (id: string) =>
    run(() => call(link, "POST /api/sessions/:id/fork", { id }, {}), (s) => {
      setSelected(s.id);
      setSessionsHiddenState(false);
    });
  const openTerminal = (s: Session) =>
    run(() => call(link, "POST /api/sessions/:id/terminal", { id: s.id }, { launch: true }), (r) =>
      setToast(
        s.runtime === "claude"
          ? { text: "已交给新终端窗口里的 Claude。工作台暂时只读，关闭终端后会自动收回。" }
          : { text: "已在新终端窗口接入同一会话。两边实时同步，都可以输入。", command: r.command },
      ),
    );
  const reclaim = (id: string) => run(() => call(link, "POST /api/sessions/:id/reclaim", { id }));
  const mail = useTaskMail(link, task, sessions);
  const openDecisions = useOpenDecisions(link);
  const decisions = openDecisions.filter((d) => decisionNeedsPerson(d, tasks));
  const notes = useTaskNotes(link, task.id);
  const unread = new Map<string, number>();
  for (const m of mail) if (m.state === "unread" && m.to.kind === "session") unread.set(m.to.sessionId, (unread.get(m.to.sessionId) ?? 0) + 1);
  const forwardMail = (m: { id: string }, sessionId: string) =>
    run(() => call(link, "POST /api/mail/:id/forward", { id: m.id }, { sessionId }), () => {
      setSelected(sessionId);
      setToast({ text: "已把留言转进对话。" });
    });
  const dismissMail = (m: { id: string }) => run(() => call(link, "PATCH /api/mail/:id", { id: m.id }, { state: "dismissed" }));
  const dismissMails = (items: readonly { id: string }[]) => {
    if (!items.length) return;
    void run(async () => {
      for (const item of items) await call(link, "PATCH /api/mail/:id", { id: item.id }, { state: "dismissed" });
    }, () => setToast({ text: `已忽略 ${items.length} 条留言。` }));
  };
  const [activityFilter, setActivityFilter] = useState<"all" | "decision" | "mail" | "checklist" | "notes" | "annotations">("all");
  const openMailCount = mail.filter((m) => m.state === "unread" || m.state === "read").length;
  const otherDecisionCount = decisions.filter((d) => d.taskId === task.id && d.sessionId !== session?.id).length;
  const checklistDoneCount = checklist.filter((c) => c.done).length;
  const activityKindsCount =
    (otherDecisionCount > 0 ? 1 : 0) + (openMailCount > 0 ? 1 : 0) + (checklist.length > 0 ? 1 : 0) + (notes.length > 0 ? 1 : 0) + (annotations.length > 0 ? 1 : 0);
  const showActivityFilterBar = activityKindsCount >= 2 || openMailCount > 3;
  const activeActivityFilter = !showActivityFilterBar
    || (activityFilter === "decision" && otherDecisionCount === 0)
    || (activityFilter === "mail" && openMailCount === 0)
    || (activityFilter === "checklist" && checklist.length === 0)
    || (activityFilter === "notes" && notes.length === 0)
    || (activityFilter === "annotations" && annotations.length === 0)
    ? "all" : activityFilter;

  const appointedSession = task.botLead?.kind === "appointed" && task.botLead.term.state === "active" && task.botLead.term.sessionId === session?.id &&
    (task.botLead.term.runState === "idle" || task.botLead.term.runState === "running");
  const leadReadOnly = !!task.lead && (localLead ? !!session && session.id !== localMain?.id : !appointedSession);
  const readOnly = !session || session.writer === "archived" || session.writer === "terminal-handoff" || leadReadOnly;
  const botChat = !!executor || !!ownerBot && session?.kind === "main" && !session.parentId;
  // Show what's waiting even when the activity view or the whole sidebar is hidden.
  const sideCount =
    decisions.filter((d) => d.taskId === task.id).length + mail.filter((m) => m.state === "unread").length + annotations.filter((a) => !a.sentAt).length +
    (planeBotJob && !task.archivedAt && planeBotNeedsAttention(planeBotJob) ? 1 : 0) +
    (rootDeliveryPending ? 1 : 0);
  const showActivityBadge = activeSidebarView !== "activity" && sideCount > 0;
  // Single-row underline tab bar: track horizontal overflow for edge fades and keep the active tab in view (2026-12-29).
  const sidebarViewsRef = useRef<HTMLDivElement>(null);
  const [sidebarOverflow, setSidebarOverflow] = useState<"none" | "left" | "right" | "both">("none");
  const syncSidebarOverflow = () => {
    const el = sidebarViewsRef.current;
    if (!el) return;
    const left = el.scrollLeft > 2;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
    const next = left && right ? "both" : left ? "left" : right ? "right" : "none";
    setSidebarOverflow((cur) => (cur === next ? cur : next));
  };
  useEffect(() => {
    const el = sidebarViewsRef.current;
    if (!el) return;
    syncSidebarOverflow();
    const ro = new ResizeObserver(syncSidebarOverflow);
    ro.observe(el);
    return () => ro.disconnect();
  }, [sidebar, showUnityTab, showLeadTab, showOutcomesTab, showDescriptionTab, showActivityBadge]);
  useEffect(() => {
    const el = sidebarViewsRef.current;
    if (!el) return;
    const active = el.querySelector<HTMLElement>('.task-sidebar-tab[aria-pressed="true"]');
    active?.scrollIntoView({ block: "nearest", inline: "nearest" });
    syncSidebarOverflow();
  }, [activeSidebarView, sidebar]);
  // Shown on 会话 while the list is hidden, when there is more than the one in front to choose from.
  const liveCount = own.filter((s) => !s.archivedAt).length;

  // Opened at a bookmarked passage (书签): once, when its reply has come in.
  const passageShown = useRef(false);
  useEffect(() => {
    if (!passage || passageShown.current || session?.id !== initialSessionId || !items.some((i) => i.id === passage.itemId)) return;
    passageShown.current = true;
    requestAnimationFrame(() => locatePassage(passage, 8));
  }, [passage, session?.id, items]);

  /** Scrolls to a bookmarked passage and flashes just its text (its block, where highlights are not available). */
  function locatePassage(p: Passage, tries: number) {
    const reply = document.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(p.itemId)}"]`);
    if (!reply) {
      // In a folded turn: unfold it, then look again once it has rendered.
      if (tries <= 0) return;
      window.dispatchEvent(new CustomEvent(REVEAL_ITEM_EVENT, { detail: p.itemId }));
      requestAnimationFrame(() => requestAnimationFrame(() => locatePassage(p, tries - 1)));
      return;
    }
    const item = items.find((i) => i.id === p.itemId);
    const source = item?.type === "agent" ? item.markdown : null;
    const range = source !== null && highlightsSupported() ? annotationRange(reply, p, source) : null;
    if (range) return flashRange(range);
    const target = [...reply.querySelectorAll<HTMLElement>("[data-src-start]")].find((b) => Number(b.dataset.srcStart) < p.end && Number(b.dataset.srcEnd) > p.start) ?? reply;
    scrollToBox(target, () => target.getBoundingClientRect());
    flash(target);
  }

  const bookmark = (anchor: Parameters<typeof bookmarkPassage>[2]) => {
    if (!session) return;
    bookmarkPassage(link, session.id, anchor)
      .then((r) => {
        const where = topics.find((t) => t.id === r.mark.topicId)?.title ?? "未归专题";
        setToast({ text: r.created ? `书签添加成功：已加到「${where}」` : `这段已经在「${where}」的书签里` });
      })
      .catch((err: unknown) => {
        if (!(err instanceof BookmarkCancelled)) setToast({ text: `加书签失败：${err instanceof HostApiError ? err.message : String(err)}`, error: true });
      });
  };

  /** Scrolls to the annotated text of a reply and flashes it (its block, where highlights are not available). */
  const [requestedAnnotation, setRequestedAnnotation] = useState<Annotation>();
  useEffect(() => {
    if (!requestedAnnotation || earlier?.loading) return;
    setRequestedAnnotation(undefined);
    if (items.some(i => i.id === requestedAnnotation.itemId)) locate(requestedAnnotation);
  }, [requestedAnnotation, items, earlier]);
  function locate(a: Annotation, retry = true) {
    if (retry && earlier && !items.some(i => i.id === a.itemId)) {
      earlier.load(() => setRequestedAnnotation(a), a.itemId);
      return;
    }
    const reply = document.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(a.itemId)}"]`);
    if (reply && flashAnnotation(a.id)) return;
    if (!reply) {
      // A reply between steps hides in a folded turn: unfold it, then look again once it has rendered.
      if (!retry) return;
      window.dispatchEvent(new CustomEvent(REVEAL_ITEM_EVENT, { detail: a.itemId }));
      requestAnimationFrame(() => requestAnimationFrame(() => locate(a, false)));
      return;
    }
    const blocks = [...reply.querySelectorAll<HTMLElement>("[data-src-start]")];
    const target =
      blocks.find((b) => Number(b.dataset.srcStart) < a.end && Number(b.dataset.srcEnd) > a.start) ??
      blocks.find((b) => b.textContent?.includes(a.quote)) ??
      reply;
    scrollToBox(target, () => target.getBoundingClientRect());
    flash(target);
  }

  const approve = (approvalId: string, decision: ApprovalDecision) =>
    session ? run(() => call(link, "POST /api/approvals/:approvalId", { approvalId }, { sessionId: session.id, decision })) : Promise.resolve();
  const interrupt = (id: string) => run(() => call(link, "POST /api/sessions/:id/interrupt", { id }));
  async function send(text: string, attachments: string[], { now, afterTurn }: { now: boolean; afterTurn: boolean }): Promise<boolean> {
    if (!session) return false;
    try {
      const referred = annotationRefs.list.map((a) => a.id);
      const effectivePurpose = session.botLeadTerm ? "work" : undefined;
      const post = (restartClaudeRef?: string) => call(link, "POST /api/sessions/:id/messages", { id: session.id }, { text, ...(effectivePurpose ? { purpose: effectivePurpose } : {}), ...(attachments.length ? { attachments } : {}), ...(referred.length ? { annotations: referred } : {}), ...(now ? { now: true } : {}), ...(afterTurn ? { afterTurn: true } : {}), ...(restartClaudeRef ? { restartClaudeRef } : {}) });
      try {
        await post();
      } catch (err) {
        if (!(err instanceof HostApiError) || err.details?.reason !== "claude-history-missing") throw err;
        if (!window.confirm("找不到 Claude 的本地历史文件。要重新开始并发送这条消息吗？\n\nStudio 会保留聊天记录，但 Claude 看不到之前的对话，原有 Goal 也会清除。\n取消会保留输入，你可以恢复历史文件后再试。")) return false;
        await post(err.details.ref);
      }
      annotationRefs.sent();
      if (rootDeliveryPending && !session.botLeadTerm) {
        setToast({ text: `普通对话已发送：第 ${rootDelivery.version} 版最终交付仍为「待审阅」，如需返工请点「继续修改」。` });
      }
      return true;
    } catch (err) {
      setToast({ text: err instanceof HostApiError ? err.message : String(err), error: true });
      return false;
    }
  }
  /** 立即发送 a waiting message, 重新发送 one never read (2026-11-02). */
  const deliver = async (itemId: string, action: DeliveryAction) => {
    if (!session) return false;
    const id = session.id;
    let delivered = false;
    await run(async () => {
      if (action === "now") await call(link, "POST /api/sessions/:id/items/:itemId/send-now", { id, itemId });
      else await call(link, "POST /api/sessions/:id/items/:itemId/resend", { id, itemId });
      delivered = true;
    });
    return delivered;
  };
  const workdir = session ? session.cwd ?? sessionWorkspace?.path : undefined;
  const showError = (text: string) => setToast({ text, error: true });
  const openTask = (id: string, sessionId?: string) => {
    if (id === task.id && sessionId) setSelected(sessionId);
    else if (onOpenTask) onOpenTask(id, sessionId);
    else void window.amo?.openInWorkbench?.({ taskId: id, ...(sessionId ? { sessionId } : {}) });
  };
  const openCanvas = (topicId: string, id: string, attention?: LeadAttentionTarget) => onOpenCanvas?.(topicId, id, attention, session?.id);
  const directory = { link, tasks, topics, workspaces, profiles, bots, decisions, originTopicId: task.topicId ?? undefined, onCanvas: openCanvas, onTask: openTask };
  const pendingLegacyUpgrade = !task.lead && task.botLead?.kind === "legacy" && task.botLead.state === "needs-bot" ? task.botLead : undefined;
  const canContinueLegacyUpgrade = !!pendingLegacyUpgrade && !pendingLegacyUpgrade.issue && botsEnabled && !task.archivedAt && !task.remote && !task.botId && !ownerBot && !copy && !planeBotJob;
  const appointed = task.botLead?.kind === "appointed";
  const requiredCard = appointed || !!task.managerTaskId && tasks.some((item) => item.botLead?.kind === "appointed" && !item.archivedAt && item.topicId === task.topicId && isManagedBy(tasks, task.id, item.id));
  const changingLead = (task.lead && (!localLead || !!localMain)) || task.botLead?.kind === "pending-upgrade";
  const canCreateSession = !inBotWorkspace && !task.archivedAt && (!executor || !!copy) && !(copy && copy.state === "revoked") && !changingLead;
  const topicIsLive = !!task.topicId && !!taskTopic && !taskTopic.archivedAt;
  const continueLegacyUpgrade = async () => {
    if (preparingHandoff || !canContinueLegacyUpgrade) return;
    setPreparingHandoff(true);
    const original = items.filter((item) => item.sessionId === session?.id);
    const lastUser = original.findLast((item) => item.type === "user" && item.fromPerson && !item.queueCancelled);
    const lastReply = original.findLast((item) => item.type === "agent" && !item.streaming);
    const unresolved = openDecisions.filter((decision) => decision.taskId === task.id);
    const approvals = original.flatMap((item) => item.type === "approval" && item.state === "pending" ? [`- ${item.summary}（${item.approvalId}）`] : []);
    const reports = [
      pendingLegacyUpgrade?.summary,
      task.description && `任务目标\n${task.description}`,
      lastUser?.type === "user" && `原话\n${lastUser.text.slice(0, 3500)}`,
      lastReply?.type === "agent" && `当前结论\n${lastReply.markdown.slice(0, 3500)}`,
      unresolved.length && `未决问题\n${unresolved.map((item) => `- ${item.question}（${item.id}）`).join("\n")}`,
      approvals.length && `原会话待处理审批\n${approvals.join("\n")}`,
      session && `原会话：${session.title || session.id}（${session.id}）`,
      workdir && `原工作目录：${workdir}`,
    ].filter(Boolean);
    try {
      if (workdir) {
        const evidence = await call(link, "GET /api/workspaces/:id/git/changes", { id: sessionWorkspaceId }, undefined, { range: "working", ...(session?.cwd ? { worktree: session.id } : {}) });
        if (evidence.status.repo) reports.push(`当前未提交文件\n${evidence.files.slice(0, 40).map((file) => `- ${file.path}`).join("\n") || "无"}${evidence.truncated || evidence.files.length > 40 ? "\n更多文件见原会话的 Review" : ""}`);
      }
    } catch {
      reports.push("未提交文件列表暂不可读，请在原会话的 Review 核对。");
    } finally {
      setLeadSeed({ source: { kind: "manual" }, intent: "upgrade", taskId: task.id, title: task.title, topicTitle: pendingLegacyUpgrade?.topicTitle, profileId: session?.profileId, summary: reports.join("\n\n").slice(0, 20000) || task.title || "沿用当前任务目标与原会话。" });
      setPreparingHandoff(false);
    }
  };

  const worktreeBar = session?.cwd && !copy ? <WorktreeBar key={session.id + session.cwd} link={link} session={session} /> : null;
  const jobId = session && planeTicketChatJobId(session.id);
  const timeline = useDeliveryTimeline({ link, tasks, profiles, kind: task.botId ? "bot" : "task", id: task.botId || task.id,
    initialDeliveryId, historyReady, historyError: historyError || earlier?.error, onSelectSession: target => {
      if (!own.some(s => s.id === target)) return false;
      setSelected(target);
      return true;
    },
    reviewing: deliveryReviewOpen || reviewingFromChain,
    disabled: !!(copy || task.archivedAt || task.remote || jobId || planeBotJob || task.managerTaskId),
    sessionId: session?.id, home: session?.id === ownerBot?.homeSessionId, onOpen: openTask });
  const workerRoot = !rootDelivery.isRoot && rootDelivery.pendingReview && !planeBotJob && rootDelivery.root;
  const requestsAtContact = useContactCards({ link, botId: task.botId, session, profiles, onOpen: openTask,
    disabled: !!(copy || task.archivedAt || task.remote || jobId || planeBotJob || !botsEnabled) });
  const chatCards = useMemo(() => requestsAtContact.length ? [...timeline.cards, ...requestsAtContact] : timeline.cards, [timeline.cards, requestsAtContact]);
  const responsibility = !copy && !task.archivedAt && !task.remote && <>
    <ResponsibilityHub sessionId={session?.id} link={link} tasks={tasks} profiles={profiles} directory={botsEnabled ? directory : undefined} onOpen={openTask} onContact={onOpenContact} onReviewing={setReviewingFromChain}
      deliveries={timeline.rows} deliveryInbox={timeline.available || !!workerRoot} key={(jobId || task.botId || task.id) + "/" + session?.id} kind={jobId ? "order" : task.botId ? "bot" : "task"} id={jobId || task.botId || task.id} />
    {timeline.inbox}
    {workerRoot && <button type="button" className="delivery-trigger" data-pending="true" data-testid="worker-jump-root-review"
      title="去总主控处理 · 聊天和传话不影响验收" onClick={() => { markJumpToRootDelivery(workerRoot.id); openTask(workerRoot.id); }}>总交付待验收</button>}
  </>;
  return (
    <section className="taskpage" aria-label="任务" data-bot-workspace={inBotWorkspace || undefined}>
      {inBotWorkspace && <h1 className="sr-only" data-testid="task-title">{ownerBot?.name ?? task.title}</h1>}
      {leadSeed && <LeadAppointment directory={directory} seed={leadSeed} onClose={() => setLeadSeed(undefined)} onReceipt={(receipt) => {
        setLeadSeed(undefined);
        if (receipt.action === "upgrade" && receipt.state.kind === "pending-upgrade") showToast("已登记任命，等待原会话安全交接。");
        else openLeadReceipt(directory, receipt);
      }} />}
      {statusAt && !statusDisabled && (
        <StatusMenu
          at={statusAt}
          trigger={statusAt.trigger}
          value={task.column}
          {...(rootDeliveryPending ? { extraAction: { label: "验收交付…", onClick: () => setDeliveryReviewOpen(true), testId: "status-open-delivery-review" } } : {})}
          onPick={(c) => void setColumn(c)}
          onClose={() => {
            statusAt.trigger?.focus({ preventScroll: true });
            setStatusAt(null);
          }}
        />
      )}
      {deliveryReviewOpen && rootDelivery.isRoot && !copy && !planeBotJob && (
        <RootDeliveryReviewDialog
          link={link}
          task={task}
          tasks={tasks}
          delivery={rootDelivery}
          showTaskHistory={botsEnabled && task.lead && !task.managerTaskId && !task.remote && !task.archivedAt && tasks.some(t => t.managerTaskId === task.id && !t.lead && !t.archivedAt && !t.remote)}
          workspaceName={workspaces.find(w => w.id === task.workspaceId)?.name}
          profiles={profiles}
          onOpenTask={openTask}
          onClose={() => setDeliveryReviewOpen(false)}
        />
      )}
      {routingMenu && canChangeRouting && (
        <LeadRoutingMenu
          at={routingMenu.at}
          trigger={routingMenu.trigger}
          groups={routingGroups}
          explicitId={explicitRoutingGroup?.id ?? null}
          inherited={inheritedRoutingGroup}
          hasBotDefault={!!botRoutingGroup}
          onPick={(id) => void setRoutingGroup(id)}
          onClose={() => setRoutingMenu(null)}
        />
      )}
      {picking === "workspace" && <TaskWorkspaceDialog link={link} task={task} workspaces={workspaces} hasSessions={own.length > 0} onClose={() => setPicking(null)} />}
      {picking === "topic" && (
        <TopicPicker topics={topics} tasks={tasks} current={task.topicId} onPick={(id) => void setTopic(id)} onCreate={(title) => void newTopic(title)} onClose={() => setPicking(null)} />
      )}
      {taskMenu && (
        <PopMenu at={taskMenu} label="任务" onClose={() => setTaskMenu(null)} testId="task-menu">
          {copy && <span className="menu-note">历史副本仅供查看</span>}
          {!copy && !task.archivedAt && task.leadChange?.state === "done" && <UndoLeadChange busy={busy} onAction={changeLead} />}
          {!task.archivedAt && !copy && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setTaskMenu(null);
                setDescribing(true);
              }}
              data-testid="task-describe"
            >
              {task.description ? "编辑说明…" : "添加说明…"}
            </button>
          )}
          {!copy && canBindTodo() && (
            <button
              type="button"
              role="menuitem"
              title="选一条便签里的待办绑定到这个任务：在待办里点它就回到这里"
              onClick={() => {
                setTaskMenu(null);
                bindTodo({ taskId: task.id, taskTitle: task.title });
              }}
              data-testid="task-bind-todo"
            >
              绑定到待办…
            </button>
          )}
          {!task.archivedAt && !copy && (
            <button
              type="button"
              role="menuitemcheckbox"
              aria-checked={!!task.relayAuto}
              disabled={busy}
              title="主控给这个任务的传话直接送进它的会话，不再等你确认（长任务里自动送话很正常）"
              onClick={() => {
                setTaskMenu(null);
                void run(() => call(link, "PATCH /api/tasks/:id", { id: task.id }, { relayAuto: !task.relayAuto }));
              }}
              data-testid="task-relay-auto"
            >
              {task.relayAuto ? "✓ " : ""}主控传话不用确认
            </button>
          )}
          {task.topicId && !copy && (requiredCard && !task.archivedAt ? <button type="button" role="menuitem" onClick={() => { setTaskMenu(null); openCanvas(task.topicId!, task.id); }}>管理任务正式卡 · 在画布定位</button>
            : <OnCanvasToggle key={task.topicId} link={link} taskId={task.id} topicId={task.topicId} disabled={!!task.archivedAt} onError={(text) => setToast({ text, error: true })} />)}
          {task.archivedAt && <span className="menu-note">任务已归档</span>}
        </PopMenu>
      )}
      {copy && <div className="remote-banner" role="status">历史副本 · {copy.name}　{copy.blocked}</div>}

      {describing && <DescriptionDialog link={link} task={task} onClose={() => setDescribing(false)} />}
      {todoBind && <TodoBindDialog view={todoBind.view} target={todoBind.target} onClose={() => setTodoBind(null)} />}
      <PlanBanner link={link} plans={plans} tasks={tasks} workspaces={workspaces} profiles={profiles} />
      <RelayBanner link={link} relays={relays} tasks={tasks} />

      {task.archivedAt && (
        <div className="archived-banner task" role="status" data-testid="task-archived-banner">
          <ArchiveIcon />
          <span className="archived-banner-text">
            <b>已归档 · 只读</b>
            <span>
              {formatDay(task.archivedAt)} 归档。任务和它的会话只能查看，恢复任务后才能继续。
            </span>
          </span>
          <button type="button" className="btn-primary small" disabled={busy} onClick={() => void unarchiveTask()} data-testid="task-unarchive">
            恢复任务
          </button>
        </div>
      )}

      <div className="task-body">
        <div className="thread-col" ref={conversation}>
          {!session && responsibility && <div className="thread-head thread-head-islands"><div className="thread-island thread-island-left"><span className="thread-title">{task.title}</span></div><div className="thread-island thread-island-right">{responsibility}</div></div>}
          {chatBot && session ? (
            <BotChatHeader bot={chatBot} label={botChatKind(session, chatBot.homeSessionId)}
              sessionId={session.id} ticketTitle={ticketChatTitle || undefined} archived={!!session.archivedAt}
              model={sessionBadge && <TaskModelPill model={sessionBadge} />}>
              {responsibility}
            </BotChatHeader>
          ) : session && (
            <SessionHead
              link={link}
              task={task}
              session={session}
              worktreeBar={worktreeBar}
              {...(!inBotWorkspace ? {
                sessions: own,
                profiles,
                onSelectSession: setSelected,
                ...(!task.archivedAt && !changingLead && !(copy && copy.state === "revoked") ? { onNewSession: triggerNewSession } : {}),
                rightPanel: { open: sidebar, count: sideCount, toggle: () => setSidebar(!sidebar) },
                statusPicker: {
                  open: !!statusAt?.trigger,
                  disabled: statusDisabled,
                  toggle: (trigger) => setStatusAt(statusAt?.trigger === trigger ? null : { ...below(trigger), trigger }),
                },
              } : {})}
              responsibility={responsibility}
              leadProgress={task.lead && !leadReadOnly && leadSummary ? (
                <LeadProgressCapsule
                  key={session.id}
                  delivery={rootDelivery}
                  sessions={sessions}
                  waiting={prerequisites}
                  sidebarOpen={sidebar}
                  onOpen={openTask}
                  onOpenSidebar={showLeadTab ? () => { setSidebar(true); setSidebarView("lead"); } : undefined}
                />
              ) : undefined}
              topicId={task.topicId}
              model={[shortModel(profile(session.profileId)), modelText].filter(Boolean).join(" · ")}
              badge={sessionBadge ?? undefined}
              workdir={workdir}
              busy={busy}
              {...(!task.archivedAt ? { tracked: focusPins.has(task.id), onTrack: () => focusPins.toggle(task.id) } : {})}
              onRename={(title) => void run(() => call(link, "PATCH /api/sessions/:id", { id: session.id }, { title }))}
              onTerminal={executor || localLead ? undefined : () => void openTerminal(session)}
              onFork={localLead ? undefined : () => void fork(session.id)}
              onError={showError}
              {...(!copy && canBindTodo() ? { onBindTodo: () => bindTodo({ taskId: task.id, taskTitle: task.title, sessionId: session.id, sessionTitle: session.title }) } : {})}
            />
          )}
          {session && <SessionBanners session={session} taskArchived={!!task.archivedAt} busy={busy} onRestore={() => void restore(session.id)} onReclaim={() => void reclaim(session.id)} />}
          {chatBot && worktreeBar}
          {!session && !copy && pendingOutcomeDraft(task.workspaceId, task.id) && <div className="task-outcome-pending" role="status">
            任务草稿已引用产出。新建会话后可在输入框查看和编辑。
            <button type="button" className="link-btn" onClick={() => {
              const cleared = clearPendingOutcomeDraft(task.workspaceId, task.id);
              setToast({ text: cleared ? "已清空任务草稿" : "无法清空任务草稿，请检查本地存储。", error: !cleared });
            }}>清空任务草稿</button>
          </div>}
          <FileLinks link={link} workspaceId={session?.workspaceId ?? task.workspaceId} sessionId={session?.id ?? null} cwd={session?.cwd} onPreview={setPreview} onError={showError} {...(copy ? { remoteTask: task.id } : {})}>
            <ForkFromReply.Provider value={openReplyFork}>
            <Thread
              deliveryCards={chatCards}
              emptyAction={liveCount === 0 && canCreateSession ? (
                <NewSessionCard
                  link={link}
                  task={task}
                  workspace={taskWorkspace}
                  profiles={sessionProfiles}
                  busy={busy}
                  localLead={localLead}
                  {...(firstMessage ? { firstMessage } : {})}
                  {...(remoteSpec ? { remote: remoteSpec } : {})}
                  variant="stage"
                  supplement={firstMessage ? supplement : undefined}
                  onStart={(input) => {
                    void newSession(input);
                    setCreating(false);
                  }}
                />
              ) : undefined}
              onShowParticipants={() => { setSidebar(true); setSidebarView("lead"); }}
              reviewCapsule={session && !copy && (
                <BotReviewCapsule
                  link={link}
                  session={session}
                  partial={!!earlier}
                  items={reviewItems[0]?.sessionId === session.id ? reviewItems : []}
                  workspaces={workspaces}
                  botWorkspaceId={chatBot ? chatBot.workspaceId : ownerBot?.workspaceId ?? task.workspaceId}
                />
              )}
              leadReadOnly={leadReadOnly}
              lockPermission={!!task.lead && (leadReadOnly || !!task.managerTaskId || session?.runtime !== "codex")}
              link={link}
              {...(ownerBot && proposalChatId ? { turnAction: (turnId: string | undefined, latest: boolean) => <BotTopicProposalCards key={`${proposalChatId}:${turnId ?? "latest"}`}
                link={link} bot={ownerBot} rows={topicProposals} turnId={turnId} latest={latest} onOpenTopic={(proposal) => openCanvas(proposal.topicId!, proposal.taskId!)} onChanged={reloadTopicProposals} /> } : {})}
              {...(!copy && botsEnabled && !task.archivedAt && !session?.archivedAt ? { leadDirectory: directory,
                ...(ownerBot ? { messageAction: (item) => item.fromPerson && !item.botLetter && !item.queueCancelled && item.sessionId === session?.id ? <MessageLeadReceipt key={item.id} directory={directory} item={item} /> : null } : {}),
              } : {})}
              {...(!copy && !jobId && botsEnabled && !task.archivedAt && ownerBot?.enabled && session?.kind === "main" && !session.parentId && !session.archivedAt ? { localTicketBot: ownerBot } : {})}
              bots={bots}
              botsEnabled={botsEnabled}
              botChat={botChat}
              directBot={jobId ? undefined : chatBot}
              botBlock={botBlock || undefined}
              emptyBot={inBotWorkspace && session && !session.endedAt && !session.archivedAt ? ownerBot : undefined}
              {...(copy ? { remote: { blocked: copy.blocked, revoked: copy.state === "revoked" } } : {})}
              presets={settings?.presets ?? []}
              session={session}
              {...(firstMessage ? { firstMessage } : {})}
              {...(session && profile(session.profileId) ? { profile: profile(session.profileId)! } : {})}
              profiles={profiles}
              routingConfig={routingConfig}
              tasks={tasks}
              sessions={sessions}
              // A remote task runs on the other computer: this one's projects mean nothing there.
              {...(copy ? {} : { projects: projectWorkspaces(workspaces) })}
              earlier={earlier}
              items={items}
              model={modelText ?? shortModel(session ? profile(session.profileId) : undefined)}
              busy={busy}
              onApprove={(item, decision) => void approve(item.approvalId, decision)}
              onJump={setSelected}
              onSend={send}
              onInterrupt={() => session && void interrupt(session.id)}
              onDelivery={deliver}
              onSaveAnnotation={(anchor, note) => annotationCall(() => call(link, "POST /api/sessions/:id/annotations", { id: session!.id }, { ...anchor, note }))}
              onEditAnnotation={(id, note) => annotationCall(() => call(link, "PATCH /api/annotations/:id", { id }, { note }))}
              onDeleteAnnotation={(id) => void run(() => call(link, "DELETE /api/annotations/:id", { id }))}
              onBookmark={bookmark}
              {...(restoreScroll !== undefined && session?.id === initialSessionId ? { initialScroll: restoreScroll } : {})}
              atPassage={!!passage && session?.id === initialSessionId}
              onError={showError}
              annotations={annotations}
              annotationRefs={annotationRefs}
              decisions={session ? decisions.filter((d) => d.sessionId === session.id) : []}
              composerNotice={<>
                {teamTasksEnabled && botsEnabled && ownerBot && !copy &&
                  <PlaneBotConversation key={ownerBot.id} link={link} bot={ownerBot} session={session} sessions={own} tasks={tasks} onOpen={openTask} />}
                {!copy && !task.archivedAt && task.leadChange && <LeadChangeBanner change={task.leadChange} busy={busy} onAction={changeLead} />}
              </>}
            />
            </ForkFromReply.Provider>
          </FileLinks>
          {session && forkPoint?.id === session.id && <ForkDialog link={link} session={session} point={forkPoint} choices={sessionChoices}
            continuous={settings?.modelPrefs?.[session.profileId]?.continuousMode === true} onClose={() => setForkPoint(undefined)}
            onCreated={created => { setForkPoint(undefined); setSelected(created.id); setSessionsHiddenState(false); }} />}
          {starting && <StartingCover label={starting} />}
        </div>
        {taskSource.dialog}
        {/* While open, the quick look takes the right column (files.css hides the sidebar beside it). */}
        {preview && (
          <FilePreview
            link={link}
            file={preview.file}
            line={preview.line}
            endLine={preview.endLine}
            column={preview.column}
            diff={preview.diff}
            onClose={() => setPreview(null)}
            extraActions={<MarkButton link={link} file={preview.file} line={preview.line} sessionId={session?.id ?? null} className="btn-ghost small" />}
          />
        )}
        {sidebar && !preview && sidebarW.handle("调整右侧任务中枢宽度")}
        <div className="task-side-slot" style={inBotWorkspace ? undefined : { "--task-side-width": `${sidebarW.width}px` } as CSSProperties}>
          {sidebar && <aside className={inBotWorkspace ? "task-sidebar" : "task-sidebar task-hub"} aria-label="任务侧栏">
            {!inBotWorkspace && (
              <section className={hubCompact ? "task-hub-card compact" : "task-hub-card"} aria-label="任务信息与操作" {...taskSurface(task)}>
                <div className="task-hub-top">
                  <button
                    type="button"
                    className="task-hub-status"
                    data-column={task.archivedAt ? "archived" : task.column}
                    disabled={statusDisabled}
                    title="改状态"
                    aria-label={`状态：${COLUMN_NAMES[task.column]}`}
                    onClick={(e) => setStatusAt(below(e.currentTarget))}
                    data-testid="task-status"
                    {...taskInfoSurface(task, "任务状态", `当前状态 · ${COLUMN_NAMES[task.column]}`, `松手引用状态 · ${COLUMN_NAMES[task.column]}（不更改）`)}
                  >
                    <span className="meta-dot" style={{ background: task.archivedAt ? "var(--text-faint)" : STATUS_DOT[task.column] }} />
                    {task.archivedAt ? "已归档" : COLUMN_NAMES[task.column]}
                  </button>
                  <span {...taskInfoSurface(task, "任务编号", "", "松手引用完整任务编号")}><CopyId id={task.id} label="任务" className="task-hub-id" testId="task-id" /></span>
                  <span className="spacer" />
                  <button
                    type="button"
                    className="task-hub-icon-btn"
                    aria-label={hubCompact ? "展开任务名片" : "收起任务名片"}
                    aria-expanded={!hubCompact}
                    title={hubCompact ? "展开任务名片" : "收起任务名片给下方腾出空间"}
                    onClick={() => setHubCompact(!hubCompact)}
                    data-testid="task-hub-compact"
                  >
                    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
                      <path d={hubCompact ? "m4 6 4 4 4-4" : "m4 10 4-4 4 4"} />
                    </svg>
                  </button>
                  <button
                    type="button"
                    className="task-hub-icon-btn"
                    aria-label="任务的更多操作"
                    title="更多"
                    onClick={(e) => setTaskMenu(below(e.currentTarget))}
                    data-testid="task-more"
                  >
                    ⋯
                  </button>
                  <button
                    type="button"
                    className="task-hub-icon-btn"
                    aria-label="折叠侧栏"
                    aria-expanded={true}
                    title="折叠侧栏"
                    onClick={() => setSidebar(false)}
                    data-testid="sidebar-collapse"
                  >
                    ›
                  </button>
                </div>

                <h1 className="task-title task-hub-title" data-testid="task-title" {...taskSurface(task, undefined, "松手引用任务名与任务说明")}>
                  {ownerBot && <BotAvatar botId={ownerBot.id} name={ownerBot.name} avatar={ownerBot.avatar} size={24} />}
                  <EditableName
                    value={task.title}
                    placeholder="未命名任务"
                    label="任务名"
                    disabled={!!task.archivedAt || (!!copy && (copy.state === "revoked" || !!copy.blocked))}
                    onSave={(title) => void run(() => call(link, "PATCH /api/tasks/:id", { id: task.id }, { title }))}
                  />
                  {task.lead && (
                    <span className={`lead-badge${!task.managerTaskId ? " root-lead-badge" : ""}`} title={!task.managerTaskId ? "总主控：管理树的最顶层主控，汇总下辖任务的交付" : "主控：管理明确归属的下辖任务"} data-testid="task-lead">
                      {task.managerTaskId ? "主控" : "总主控"}
                    </span>
                  )}
                  {!copy && ((botsEnabled && ((task.lead && task.botLead?.kind === "appointed") || !!executor || !!task.holderSwitch)) || (!!task.holderReason && !task.holderBot && !task.lead)) && (
                    <span className="task-hub-holder-row">
                      {botsEnabled && task.lead && <LeadHolderTag directory={directory} task={task} model={holderBadge} />}
                      <RouteDeclineMark task={task} />
                      {botsEnabled && <HolderTag link={link} task={task} tasks={tasks} bots={bots} profiles={profiles} model={holderBadge} running={own.some((s) => !s.archivedAt && s.status === "running")} onError={showError} />}
                    </span>
                  )}
                </h1>

                {leadRoutingLabel && (
                  <button
                    type="button"
                    className="task-hub-routing"
                    title={`主控派工组：${leadRoutingLabel}`}
                    aria-label={`主控派工组：${leadRoutingLabel}${canChangeRouting ? "，点击切换" : ""}`}
                    aria-haspopup={canChangeRouting ? "menu" : undefined}
                    aria-expanded={canChangeRouting ? !!routingMenu : undefined}
                    disabled={!canChangeRouting}
                    onClick={(e) => {
                      if (!canChangeRouting) return;
                      const trigger = e.currentTarget;
                      setRoutingMenu((current) => (current ? null : { at: below(trigger), trigger }));
                    }}
                    data-testid="task-routing-group"
                    {...taskInfoSurface(task, "主控派工组", leadRoutingLabel)}
                  >
                    <span>主控派工组</span>
                    <strong>{leadRoutingLabel}</strong>
                    {canChangeRouting && (
                      <svg className="task-hub-routing-caret" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
                        <path d="m4.5 6.5 3.5 3.5 3.5-3.5" />
                      </svg>
                    )}
                  </button>
                )}

                {hubCompact && rootDeliveryPending && (
                  <button
                    type="button"
                    className="task-hub-review-chip"
                    onClick={() => setDeliveryReviewOpen(true)}
                    data-testid="task-hub-compact-review"
                    {...deliveryTarget}
                  >
                    <span>● 待你审核 · 第 {rootDelivery.version} 版交付</span>
                    <span className="task-hub-review-chip-cta">
                      去处理
                      <svg className="root-delivery-icon" viewBox="0 0 16 16" aria-hidden="true">
                        <path d="M3.5 8h9M9 4.5 12.5 8 9 11.5" />
                      </svg>
                    </span>
                  </button>
                )}

                {!hubCompact && (
                  <>
                    <TaskMeta
                      task={task}
                      workspace={taskWorkspace}
                      topic={taskTopic}
                      tasks={tasks}
                      branch={git}
                      hideStatus
                      hideId
                      disabled={!!task.archivedAt || busy || !!copy}
                      onStatus={setStatusAt}
                      onWorkspace={() => setPicking("workspace")}
                      onTopic={() => setPicking("topic")}
                      onGitOpen={() => void run(() => call(link, "POST /api/workspaces/:id/git/open", { id: task.workspaceId }))}
                    />
                    <div className="task-hub-actions">
                      {!copy && (gitRepo || reviewSession?.cwd) && (
                        <button
                          type="button"
                          className="task-hub-tile with-icon"
                          title={reviewSession?.cwd ? "Git Review：查看当前会话工作树的未提交改动" : reviewSession ? "Git Review：查看当前会话所在项目的未提交改动" : "Git Review：查看项目工作区的未提交改动"}
                          onClick={() => {
                            openReview({
                              workspaceId: reviewWorkspaceId,
                              ...(reviewSession ? { sessionId: reviewSession.id } : {}),
                              ...(reviewSession?.cwd ? { worktreeSessionId: reviewSession.id } : {}),
                            });
                          }}
                          data-testid="task-review"
                          {...reviewTarget}
                        >
                          <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
                            <path d="M3 2.5h7l3 3v8H3z" />
                            <path d="M6 7.5h4M8 5.5v4M6 11.5h4" />
                          </svg>
                          Review
                        </button>
                      )}
                      {!copy && (
                        <button type="button" className="task-hub-tile with-icon" {...sessionChangesAction}>
                          <IconFile />
                          会话改动
                        </button>
                      )}
                      {!copy && (
                        <button
                          type="button"
                          className="task-hub-tile with-icon"
                          title="书签：这个专题记下的文件和对话片段（Ctrl+Shift+M）"
                          onClick={() => openMarks({ topicId: task.topicId ?? "none", workspaceId: task.workspaceId, taskId: task.id })}
                          data-testid="task-marks"
                          {...marksTarget}
                        >
                          <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
                            <path d="M4.5 2.5h7v11l-3.5-2.6-3.5 2.6z" />
                          </svg>
                          书签
                        </button>
                      )}
                      {!task.archivedAt && (
                        <button
                          type="button"
                          className="task-hub-tile with-icon soft-danger"
                          title={copy ? `归档：清掉这台电脑上的副本（任务在 ${copy.name} 上照常${copy.state === "revoked" ? "" : "；以后那边重新授权才会再出现"}）` : "归档任务：任务和它的会话变成只读，之后可以恢复"}
                          disabled={busy}
                          onClick={() => void archiveTask()}
                          data-testid="task-archive"
                          {...taskInfoSurface(task, "归档前检查", `当前状态 · ${COLUMN_NAMES[task.column]}，尚未归档。请只分析归档前需要核对的事项。`, "松手预览归档前检查 · 不会归档")}
                        >
                          <ArchiveIcon size={14} />
                          归档任务
                        </button>
                      )}
                    </div>
                    <TaskGovernanceChain
                      link={link}
                      task={task}
                      tasks={tasks}
                      session={session}
                      bots={bots}
                      isCopy={!!copy}
                      topicIsLive={topicIsLive}
                      taskTopic={taskTopic}
                      waitingOn={waitingOn}
                      onOpenTask={(id) => openTask(id)}
                      onOpenCanvas={task.topicId ? () => openCanvas(task.topicId!, task.id) : undefined}
                      rootDeliveryBanner={rootDelivery.isRoot && !copy && !planeBotJob ? (
                        <div className="task-delivery-row">
                          <button
                            type="button"
                            className="task-hub-gov-delivery"
                            data-pending={rootDeliveryPending ? "true" : undefined}
                            onClick={() => setDeliveryReviewOpen(true)}
                            data-testid="task-delivery-review-open"
                            {...deliveryTarget}
                          >
                            <span>
                              <strong>交付与验收</strong>
                              {rootDelivery.version > 0 && <span className="task-delivery-version"> · 第 {rootDelivery.version} 版</span>}
                            </span>
                            <span className="root-delivery-pill" data-tone={rootDeliveryBadge.tone}>{rootDeliveryBadge.text}</span>
                          </button>
                        </div>
                      ) : undefined}
                    />
                  </>
                )}
              </section>
            )}

            {!inBotWorkspace && (
              <section ref={sessionsSectionRef} className={creating ? "task-hub-sessions creating" : "task-hub-sessions"} aria-label="任务会话">
                <div className="task-hub-sessions-head">
                  <button
                    type="button"
                    className="task-hub-sessions-toggle"
                    aria-pressed={!sessionsHidden}
                    onClick={() => setSessionsHidden(!sessionsHidden)}
                    data-testid="sessions-toggle"
                  >
                    <span className="archived-caret" aria-hidden="true">{sessionsHidden ? "▸" : "▾"}</span>
                    <span>会话 {liveCount}</span>
                  </button>
                  {!task.archivedAt && !changingLead && !(copy && copy.state === "revoked") && (
                    <button
                      type="button"
                      className="btn-primary small with-icon task-hub-new-session"
                      aria-expanded={executor ? undefined : creating}
                      disabled={!!executor && (busy || !!botBlock)}
                      title={localLead ? "启动主控会话并安排工作" : copy ? `在这个任务里开一个新会话（在 ${copy.name} 上跑，只能选那边允许的模型）` : "在这个任务里开一个新会话"}
                      onClick={triggerNewSession}
                      data-testid="new-session-toggle"
                    >
                      <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
                        <path d="M8 3v10M3 8h10" />
                      </svg>
                      {localLead ? "启动主控" : "新会话"}
                    </button>
                  )}
                </div>
                {(!sessionsHidden || creating || liveCount === 0) && (
                  <SessionTree
                    embedded
                    link={link}
                    task={task}
                    sessions={own}
                    workspaces={workspaces}
                    profiles={sessionProfiles}
                    selected={selected}
                    busy={busy}
                    onSelect={setSelected}
                    onRestore={(id) => void restore(id)}
                    unread={unread}
                    onCollapse={() => setSessionsHidden(true)}
                    remote={!!copy}
                  />
                )}
                {(liveCount > 0 || !!session) && creating && canCreateSession && (
                  <NewSessionPopover anchorRef={sessionsSectionRef} onClose={() => setCreating(false)}>
                    <NewSessionCard
                      link={link}
                      task={task}
                      workspace={taskWorkspace}
                      profiles={sessionProfiles}
                      busy={busy}
                      localLead={localLead}
                      {...(remoteSpec ? { remote: remoteSpec } : {})}
                      variant="popover"
                      firstMessage={firstMessage}
                      supplement={firstMessage ? supplement : undefined}
                      onStart={(input) => {
                        void newSession(input);
                        setCreating(false);
                      }}
                      onCancel={() => setCreating(false)}
                    />
                  </NewSessionPopover>
                )}
              </section>
            )}

            <div className="task-sidebar-head">
              <div
                ref={sidebarViewsRef}
                className="task-sidebar-views"
                role="group"
                aria-label="侧栏内容"
                data-overflow={sidebarOverflow}
                onScroll={syncSidebarOverflow}
                onWheel={(e) => {
                  const el = sidebarViewsRef.current;
                  if (!el || el.scrollWidth <= el.clientWidth) return;
                  if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
                    e.preventDefault();
                    el.scrollLeft += e.deltaY;
                  }
                }}
              >
                <button type="button" className="task-sidebar-tab" aria-pressed={activeSidebarView === "environment"} aria-controls="task-sidebar-environment" onClick={() => setSidebarView("environment")} data-testid="sidebar-environment">环境</button>
                {showUnityTab && <button type="button" className="task-sidebar-tab" aria-pressed={activeSidebarView === "unity"} aria-controls="task-sidebar-unity" onClick={() => setSidebarView("unity")} data-testid="sidebar-unity">Unity 验收</button>}
                <button type="button" className="task-sidebar-tab" aria-pressed={activeSidebarView === "activity"} aria-controls="task-sidebar-activity" aria-description={showActivityBadge ? `${sideCount} 项待处理` : undefined} onClick={() => setSidebarView("activity")} data-testid="sidebar-activity">
                  进度和批注
                  {showActivityBadge && <span className="sidebar-count" aria-hidden="true">{sideCount}</span>}
                </button>
                {showLeadTab && <button type="button" className="task-sidebar-tab" aria-pressed={activeSidebarView === "lead"} aria-controls="task-sidebar-lead" onClick={() => setSidebarView("lead")} data-testid="sidebar-lead">{botTabDotTone && <span className="sidebar-bot-dot" data-tone={botTabDotTone} aria-hidden="true" />}{botTabLabel}</button>}
                {showOutcomesTab && <button type="button" className="task-sidebar-tab" aria-pressed={activeSidebarView === "outcomes"} aria-controls="task-sidebar-outcomes" onClick={() => setSidebarView("outcomes")} data-testid="sidebar-outcomes">产出</button>}
                {showDescriptionTab && <button type="button" className="task-sidebar-tab" aria-pressed={activeSidebarView === "description"} aria-controls="task-sidebar-description" onClick={() => setSidebarView("description")} data-testid="sidebar-description">任务说明</button>}
              </div>
              {inBotWorkspace && <button type="button" className="session-list-fold" aria-label="折叠侧栏" aria-expanded={true} title="折叠侧栏" onClick={() => setSidebar(false)} data-testid="sidebar-collapse">›</button>}
            </div>
            {/* Keep views mounted so switching preserves edits and the environment's refresh state. */}
            <div id="task-sidebar-environment" className="task-sidebar-body" hidden={activeSidebarView !== "environment"}>
              <EnvPanel link={link} session={session} items={items} workspace={sessionWorkspace} branch={sessionBranch} machine={null}
                mcpReadOnly={readOnly || botChat || !!copy || !!task.archivedAt} />
              {session && !copy && !readOnly && !inBotWorkspace && <TaskPermissionActions key={session.id} link={link} task={task} session={session} choices={sessionChoices} />}
            </div>
            {showUnityTab && <div id="task-sidebar-unity" className="task-sidebar-body" hidden={activeSidebarView !== "unity"}>
              {activeSidebarView === "unity" && <TaskUnityRuns key={task.id} link={link} taskId={task.id} />}
            </div>}
            <div id="task-sidebar-activity" className="task-sidebar-body" hidden={activeSidebarView !== "activity"}>
              {showActivityFilterBar && (
                <div className="activity-filter-bar" role="tablist" aria-label="进度和批注筛选">
                  <button type="button" className={`activity-filter-chip${activeActivityFilter === "all" ? " is-active" : ""}`} aria-pressed={activeActivityFilter === "all"} onClick={() => setActivityFilter("all")}>全部</button>
                  {otherDecisionCount > 0 && (
                    <button type="button" className={`activity-filter-chip is-alert${activeActivityFilter === "decision" ? " is-active" : ""}`} aria-pressed={activeActivityFilter === "decision"} onClick={() => setActivityFilter("decision")}>
                      <span>待决策</span><span className="cnt">{otherDecisionCount}</span>
                    </button>
                  )}
                  {openMailCount > 0 && (
                    <button type="button" className={`activity-filter-chip${activeActivityFilter === "mail" ? " is-active" : ""}`} aria-pressed={activeActivityFilter === "mail"} onClick={() => setActivityFilter("mail")}>
                      <span>留言</span><span className="cnt">{openMailCount}</span>
                    </button>
                  )}
                  {checklist.length > 0 && (
                    <button type="button" className={`activity-filter-chip${activeActivityFilter === "checklist" ? " is-active" : ""}`} aria-pressed={activeActivityFilter === "checklist"} onClick={() => setActivityFilter("checklist")}>
                      <span>清单</span><span className="cnt">{checklistDoneCount}/{checklist.length}</span>
                    </button>
                  )}
                  {notes.length > 0 && (
                    <button type="button" className={`activity-filter-chip${activeActivityFilter === "notes" ? " is-active" : ""}`} aria-pressed={activeActivityFilter === "notes"} onClick={() => setActivityFilter("notes")}>
                      <span>进度</span><span className="cnt">{notes.length}</span>
                    </button>
                  )}
                  {annotations.length > 0 && (
                    <button type="button" className={`activity-filter-chip${activeActivityFilter === "annotations" ? " is-active" : ""}`} aria-pressed={activeActivityFilter === "annotations"} onClick={() => setActivityFilter("annotations")}>
                      <span>批注</span><span className="cnt">{annotations.length}</span>
                    </button>
                  )}
                </div>
              )}
              {teamTasksEnabled && !copy && activeActivityFilter === "all" && <>
                {!planeBotJob && <LocalGorillaTask link={link} taskId={task.id} onOpen={onOpenGorillaOriginal} />}
                <LocalTeamBoardTask key={task.id} link={link} taskId={task.id} archived={!!task.archivedAt} onOpenGorillaOriginal={onOpenGorillaOriginal} source={taskSource}
                  onDescribe={planeBotJob && task.description && !task.archivedAt ? () => setDescribing(true) : undefined}
                  actions={planeBotJob ? (openOriginal) => <PlaneBotTaskAction key={task.id} link={link} task={task} tasks={tasks} job={planeBotJob} setJob={setPlaneBotJob}
                    openOriginal={openOriginal} onOpen={openTask} /> : undefined} />
              </>}
              {(activeActivityFilter === "all" || activeActivityFilter === "decision") && (
                <DecisionPanel decisions={decisions} task={task} current={session?.id ?? null} sessionTitle={(id) => sessions.find((s) => s.id === id)?.title || "会话"} onOpen={setSelected} />
              )}
              {(activeActivityFilter === "all" || activeActivityFilter === "mail") && (
                <MailPanel
                  mail={mail}
                  sessions={sessions}
                  tasks={tasks}
                  current={session}
                  busy={busy}
                  onForward={(m, sessionId) => void forwardMail(m, sessionId)}
                  onDismiss={(m) => void dismissMail(m)}
                  onDismissMany={dismissMails}
                />
              )}
              {(activeActivityFilter === "all" || activeActivityFilter === "checklist") && (
                <ChecklistPanel link={link} items={checklist} sessions={sessions} />
              )}
              {(activeActivityFilter === "all" || activeActivityFilter === "notes") && (
                <NotesPanel link={link} taskId={task.id} notes={notes} sessions={sessions} />
              )}
              {(activeActivityFilter === "all" || activeActivityFilter === "annotations") && (
                <AnnotationPanel
                  annotations={annotations}
                  busy={busy}
                  canSend={!readOnly}
                  onEdit={(id, note) => void run(() => call(link, "PATCH /api/annotations/:id", { id }, { note }))}
                  onDelete={(id) => void run(() => call(link, "DELETE /api/annotations/:id", { id }))}
                  onPin={(id, pinned) => void run(() => call(link, "PATCH /api/annotations/:id", { id }, { pinned }))}
                  onLocate={locate}
                  refs={annotationRefs}
                />
              )}
            </div>
            {showLeadTab && <div id="task-sidebar-lead" className="task-sidebar-body" hidden={activeSidebarView !== "lead"}>
              <TaskBotPanel
                link={link}
                model={holderBadge}
                task={task}
                sessions={sessions}
                tasks={tasks}
                workspaces={workspaces}
                profiles={profiles}
                bots={bots}
                directory={directory}
                botsEnabled={botsEnabled}
                currentSessionId={session?.id ?? null}
                rootDelivery={task.lead && !copy && rootDelivery.isRoot ? rootDelivery : undefined}
                waiting={prerequisites}
                onSelectSession={setSelected}
                onOpenTask={openTask}
                {...(onOpenBot ? { onOpenBot } : {})}
                onChooseUpgrade={canContinueLegacyUpgrade ? () => void continueLegacyUpgrade() : undefined}
                onError={showError}
                onAppendWork={appointed && !task.managerTaskId && topicIsLive && botsEnabled && !task.archivedAt ? () => setLeadSeed({
                  source: { kind: "manual" }, intent: "continue", taskId: task.id, topicId: task.topicId!, fixedTarget: true,
                }) : undefined}
              />
            </div>}
            {showOutcomesTab && <div id="task-sidebar-outcomes" className="task-sidebar-body" hidden={activeSidebarView !== "outcomes"}>
              {activeSidebarView === "outcomes" && <TaskOutcomes key={task.workspaceId} link={link} task={task} workspaceId={task.workspaceId} workspaces={workspaces}
                onOpenTask={(id, sessionId) => {
                  if (id === task.id) { if (sessionId) setSelected(sessionId); else setSidebar(false); }
                  else onOpenTask?.(id, sessionId);
                }}/>}
            </div>}
            {showDescriptionTab && <section id="task-sidebar-description" className="task-sidebar-description" aria-label="任务说明" hidden={activeSidebarView !== "description"}>
              {!task.archivedAt && !copy && <div className="task-sidebar-description-actions">
                <button type="button" className="btn-ghost small" onClick={() => setDescribing(true)}>{task.description ? "编辑" : "添加说明"}</button>
              </div>}
              <div className="task-sidebar-body" tabIndex={0}>
                {task.holderBot && session && <p className="side-note">会话基础权限 · {session.options.executionMode ? EXECUTION_LABELS[session.options.executionMode] :
                  session.options.permission === "workspace-write" ? "可修改工作目录" : sessionChoices?.permissions.find(p => p.id === session.options.permission)?.label ?? session.options.permission ?? "渠道默认"}
                  {task.assignmentMode && <><br />接单规则 · 机器人工作范围</>}</p>}
                {task.originBrief && task.originBrief.workspaceId === task.workspaceId && <details className="task-origin-brief">
                  <summary>来源与背景</summary>
                  <p className="task-sidebar-description-text">{task.originBrief.goal}</p>
                  {task.originBrief.summary && <p className="task-sidebar-description-text">{task.originBrief.summary}</p>}
                  <button type="button" className="btn-ghost small" onClick={() => onOpenTask?.(task.originBrief!.taskId, task.originBrief!.sessionId)}>打开原会话 · {task.originBrief.evidenceIds.length} 条工具记录</button>
                </details>}
                {task.requiredChecks?.length && <details className="task-origin-brief" open>
                  <summary>必须验收项 · {task.requiredChecks.length}</summary>
                  <ol>{task.requiredChecks.map(row => <li key={row.id}>{row.criterion}</li>)}</ol>
                </details>}
                {task.description ? <p className="task-sidebar-description-text" data-testid="task-description">{task.description}</p> : <p className="side-note">还没有说明。</p>}
              </div>
            </section>}
          </aside>}
          {!sidebar && (!inBotWorkspace || showLeadTab || planeBotJob) && <div className="session-list-rail sidebar-rail">
            <button type="button" className="session-list-fold" aria-label="展开侧栏" aria-expanded={false} title={sideCount ? `展开任务侧栏 · ${sideCount} 项待处理` : "展开任务侧栏"} onClick={() => setSidebar(true)} data-testid="sidebar-expand">‹</button>
            {!inBotWorkspace && !copy && rootDeliveryPending && (
              <button
                type="button"
                className="rail-quick-btn attention"
                aria-label="交付与验收（待你审核）"
                title={`最终交付待你审核（第 ${rootDelivery.version} 版）· 点击查看或退回`}
                onClick={() => setDeliveryReviewOpen(true)}
                data-testid="rail-delivery-review"
                {...deliveryTarget}
              >
                <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M2.5 9.5 4 3.5h8l1.5 6v3h-11zM2.5 9.5h3.2l1 1.5h2.6l1-1.5h3.2" />
                </svg>
                <span className="rail-attention-dot" aria-hidden="true" />
              </button>
            )}
            {!inBotWorkspace && !copy && showLeadTab && leadSummary && (
              <button
                type="button"
                className="rail-quick-btn lead-progress-rail-btn"
                data-tone={leadAttentionCount > 0 || leadSummary.awaitingSummary ? "attention" : leadSummary.running > 0 ? "running" : "normal"}
                aria-label={`主控汇总：下级已验收 ${leadSummary.accepted}/${leadSummary.total}`}
                title={[
                  `主控汇总 · 下级已验收 ${leadSummary.accepted}/${leadSummary.total}`,
                  leadSummary.blocked > 0 && `${leadSummary.blocked} 项验收受阻`,
                  leadSummary.pending > 0 && `${leadSummary.pending} 项待主控验收`,
                  leadSummary.running > 0 && `${leadSummary.running} 项执行中`,
                  "点击展开侧栏查看",
                ].filter(Boolean).join(" · ")}
                onClick={() => { setSidebar(true); setSidebarView("lead"); }}
                data-testid="rail-lead-progress"
              >
                <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M3 4h10M3 8h7M3 12h5" />
                </svg>
                {leadAttentionCount > 0 && <span className="rail-lead-badge" aria-hidden="true">{leadAttentionCount}</span>}
              </button>
            )}
            {!inBotWorkspace && !task.archivedAt && !changingLead && !(copy && copy.state === "revoked") && (
              <button type="button" className="rail-quick-btn primary" aria-label="新会话" title="新会话" onClick={triggerNewSession} data-testid="new-session-toggle">
                <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10" /></svg>
              </button>
            )}
            {!inBotWorkspace && (
              <div className="rail-status-wrap" data-column={task.archivedAt ? "archived" : task.column}>
                <span className="rail-status-bar" aria-hidden="true" />
                <button
                  type="button"
                  className="rail-quick-btn rail-status-btn"
                  data-column={task.archivedAt ? "archived" : task.column}
                  disabled={statusDisabled}
                  title={task.archivedAt ? "状态：已归档" : `状态：${COLUMN_NAMES[task.column]}（点击切换）`}
                  aria-label={`状态：${task.archivedAt ? "已归档" : COLUMN_NAMES[task.column]}`}
                  onClick={(e) => setStatusAt(below(e.currentTarget))}
                  data-testid="task-status"
                  {...taskInfoSurface(task, "任务状态", `当前状态 · ${COLUMN_NAMES[task.column]}`, `松手引用状态 · ${COLUMN_NAMES[task.column]}（不更改）`)}
                >
                  {task.archivedAt ? (
                    <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
                      <circle cx="8" cy="8" r="4.5" strokeDasharray="2.5 2.5" />
                    </svg>
                  ) : task.column === "done" ? (
                    <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
                      <circle cx="8" cy="8" r="5" />
                      <path d="M5.7 8.2 7.3 9.8 10.5 6.4" />
                    </svg>
                  ) : (
                    <span className="rail-status-dot" aria-hidden="true" />
                  )}
                </button>
              </div>
            )}
            {!inBotWorkspace && !copy && (gitRepo || reviewSession?.cwd) && (
              <button type="button" className="rail-quick-btn" aria-label="Review" title="Git Review" {...reviewTarget} onClick={() => openReview({ workspaceId: reviewWorkspaceId, ...(reviewSession ? { sessionId: reviewSession.id } : {}), ...(reviewSession?.cwd ? { worktreeSessionId: reviewSession.id } : {}) })} data-testid="task-review">
                <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 2.5h7l3 3v8H3zM6 7.5h4M8 5.5v4M6 11.5h4" /></svg>
              </button>
            )}
            {!inBotWorkspace && !copy && (
              <button type="button" className="rail-quick-btn" aria-label="会话改动" {...sessionChangesAction}>
                <IconFile />
              </button>
            )}
            {!inBotWorkspace && !copy && (
              <button type="button" className="rail-quick-btn" aria-label="书签" title="书签" {...marksTarget} onClick={() => openMarks({ topicId: task.topicId ?? "none", workspaceId: task.workspaceId, taskId: task.id })} data-testid="task-marks">
                <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 2.5h7v11l-3.5-2.6-3.5 2.6z" /></svg>
              </button>
            )}
          </div>}
        </div>
      </div>
      {early && (
        <ConfirmDialog
          title="前置任务还没完成"
          action="仍要开始"
          testId="early-start-confirm"
          onCancel={() => setEarly(null)}
          onConfirm={() => {
            const { input } = early;
            setEarly(null);
            void newSession(input, true);
          }}
        >
          <p>这个任务要等{early.waiting.map((t) => `「${t}」`).join("")}完成后才开始（有直属主控的，要它的主控验收）。现在开始，可能和{early.waiting.length > 1 ? "它们" : "它"}改到同一处。</p>
          <p className="dim">确认后照常开始；主控给它派工仍会等前置完成。不想等的话，也可以在画布上删掉这条依赖线。</p>
        </ConfirmDialog>
      )}
    </section>
  );
}
