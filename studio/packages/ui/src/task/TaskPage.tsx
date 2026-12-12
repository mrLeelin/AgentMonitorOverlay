import { useEffect, useMemo, useRef, useState } from "react";
import { planeTicketChatJobId } from "@amo-studio/protocol";
import { isManagedBy, projectWorkspaces, remoteHeldTasks, selectLeadRoutingGroup, supportsLeadRuntime, type Annotation, type BotTopicProposal, type ApprovalDecision, type ChecklistItem, type GorillaBoardReference, type ModelProfile, type Session, type SessionOptions, type SubsessionSetup, type Task, type TaskColumn, type TodoView, type Topic, type Workspace } from "@amo-studio/protocol";
import { call, HostApiError, type HostLink, type Passage } from "../host/client.js";
import { useSessionItems } from "../host/useSessionItems.js";
import { useLiveResource } from "../host/live.js";
import { useAnnotations } from "../review/useAnnotations.js";
import { useAnnotationRefs } from "../review/annotationRefs.js";
import { rememberSession } from "../shell/lastPlace.js";
import { navHistory } from "../shell/navHistory.js";
import { shortModel } from "../lib/profiles.js";
import { StartingCover } from "../lib/StartingCover.js";
import { sessionModelName, useProfileChoices } from "../lib/choices.js";
import { SessionTree } from "./SessionTree.js";
import { Thread } from "./Thread.js";
import { BotAvatar } from "../bots/BotAvatar.js";
import { HolderTag, LeadHolderTag, RouteDeclineMark } from "./HolderTag.js";
import { executionHolder } from "./holder.js";
import { useBots } from "../bots/roster.js";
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
import { recordedEdits } from "../files/changes.js";
import { IconFile } from "../attach/icons.js";
import { FilePreview } from "../files/FilePreview.js";
import { ArchiveIcon, formatDay, TaskArchivedDialog } from "./Archived.js";
import { LeadRoutingMenu, PopMenu, STATUS_DOT, StatusMenu, TaskMeta, TopicPicker, below, useGitBranch, type Anchor } from "./TaskHead.js";
import { SessionBanners, SessionHead } from "./SessionHead.js";
import { WorktreeBar } from "./WorktreeBar.js";
import { CopyId } from "../lib/CopyId.js";
import { COLUMN_NAMES } from "../lib/status.js";
import { useDragWidth } from "../lib/dragWidth.js";
import { DescriptionDialog } from "./DescriptionDialog.js";
import { canBindTodo, loadTodoForBind, TodoBindDialog, type TodoBindTarget } from "./TodoBindDialog.js";
import { PlanBanner, useTaskPlans } from "../taskplans/TaskPlans.js";
import { RelayBanner, useRelays } from "../relays/Relays.js";
import { TeamRelayBanner, useTeamSends, useTeamThreads } from "../teamrelay/TeamRelay.js";
import type { ReadPlace } from "./readPlace.js";
import { copyStatus, grantsOf, useRemote } from "../remote/remote.js";
import { GrantDialog } from "./GrantDialog.js";
import { RemoteBanner } from "./RemoteBanner.js";
import { useStoredIds } from "../lib/storedIds.js";
import { ALSO_MINE_KEY, PINNED_KEY } from "../focus/pins.js";
import { readStored, writeStored } from "../lib/stored.js";
import { readSessionDraft, writeSessionDraft } from "./sessionDraft.js";
import { restoreMessageDraft } from "../attach/useAttachments.js";
import { TaskManagement } from "./TaskManagement.js";
import { TaskContext } from "./TaskContext.js";
import { RootDeliveryNotice, RootDeliveryReviewDialog, consumeJumpToRootDelivery, rootResultStatusBadge, useRootDelivery } from "./RootDeliveryReview.js";
import { usePrerequisites, waitingTitles, WAITING_HINT } from "./prerequisites.js";
import { ConfirmDialog } from "../lib/ConfirmDialog.js";
import { decisionNeedsPerson } from "../focus/managedAttention.js";
import { useMarkReviewSeen } from "../board/reviewSeen.js";
import { LocalTeamTask } from "../teamtasks/StudioTeamTasks.js";
import { LocalTeamBoardTask } from "../teamtasks/StudioTeamBoard.js";
import { LocalGorillaTask } from "../teamtasks/LocalGorillaTask.js";
import { PlaneBotTaskAction, usePlaneBotJob } from "../teamtasks/PlaneBot.js";
import { planeBotNeedsAttention } from "../teamtasks/planeBotAttention.js";
import { PlaneBotConversation } from "../teamtasks/PlaneBotConversation.js";
import { TaskWorkspaceDialog } from "./TaskWorkspaceDialog.js";
import { LeadAppointment, openLeadReceipt, type LeadSeed } from "../bots/LeadAppointment.js";
import { MessageLeadAction } from "../bots/LeadConversation.js";
import { LeadRun, localLeadSession } from "../bots/LeadWorkflow.js";
import { useWidthFold } from "../lib/widthFold.js";
import type { LeadAttentionTarget } from "../bots/lead-navigation.js";

/** The right column starts open on 环境 and remembers the person's choices. */
const SIDEBAR_KEY = "amo.taskSidebar";
const SIDEBAR_VIEW_KEY = "amo.taskSidebarView";
const HUB_COMPACT_KEY = "amo.taskHubCompact";
type SidebarView = "environment" | "activity" | "lead" | "description";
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
  /** Opened at a bookmarked passage of `initialSessionId` (书签): scrolled to and flashed once its reply is there. */
  passage?: Passage;
  /** 后退 back to this page: where `initialSessionId`'s conversation had been read. */
  restoreScroll?: ReadPlace;
  /** Opened right after the task was made: the session list starts folded (2026-10-15). */
  justCreated?: boolean;
  inBotWorkspace?: boolean;
  /** What "←" says: where it returns (看板 or 画布). */
  backLabel?: string;
  onBack(): void;
  onOpenTask?(taskId: string, sessionId?: string): void;
  onOpenCanvas?(topicId: string, taskId: string, attention?: LeadAttentionTarget, originatingSession?: string): void;
  onOpenGorillaOriginal?(reference: GorillaBoardReference): void;
}

type Toast = { text: string; command?: string; error?: boolean } | null;

/** Task page: session tree | conversation with composer. Annotations and the scratchpad join in stage 2. */
export function TaskPage({ link, task, sessions, tasks = [task], workspaces, topics = [], profiles, checklist = [], initialSessionId, passage, restoreScroll, justCreated = false, inBotWorkspace = false, backLabel = "看板", onBack, onOpenTask, onOpenCanvas, onOpenGorillaOriginal }: TaskPageProps) {
  const bots = useBots(link, !task.remote);
  const ownerBot = bots.find((bot) => bot.taskId === task.id);
  // The Bot holding this execution card (Bot 持卡 step 2b, 2026-12-11): holderBot, which on a lead card is its term,
  // so lead cards stay out of the execution behaviours (Bot model for new sessions, no terminal).
  const executor = executionHolder(task);
  const executorBot = executor && bots.find((bot) => bot.id === executor.id);
  useMarkReviewSeen(task);
  const own = sessions.filter((s) => s.taskId === task.id);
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
    if (!selected || !own.some((s) => s.id === selected)) {
      const first = firstSession();
      if (first) setSelected(first.id);
    }
  }, [selected, own]);

  const session = own.find((s) => s.id === selected) ?? null;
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
  const teamTasksEnabled = settings?.teamTasksEnabled === true;
  const botsEnabled = settings?.botsEnabled !== false;
  const conversationBot = executor ? executorBot : ownerBot;
  const botBlock = (task.botId || ownerBot || executor) && (!botsEnabled ? "Bots 已关闭" : !conversationBot ? "Bot 配置不可用" : !conversationBot.enabled ? "这个 Bot 已停用" : undefined);
  const { items } = useSessionItems(link, session?.id ?? null);
  const annotations = useAnnotations(link, session?.id ?? null);
  const annotationRefs = useAnnotationRefs(session?.id ?? null, annotations);
  // The model by name ("GPT-6.1 Sol", "Opus 5.5"), also when it is the profile's default.
  const { choices: sessionChoices } = useProfileChoices(link, session?.profileId);
  const modelText = session ? sessionModelName(sessionChoices, session.options) : null;
  const profile = (id: string) => profiles.find((p) => p.id === id);
  // 远程 (step 2, 2026-10-29): a copy of a task another computer granted this one (it runs there: no Git Review,
  // terminal, files or changes to the task here), or a task of this computer granted to other devices.
  const remote = useRemote(link);
  const copy = copyStatus(task, remote);
  const [planeBotJob, setPlaneBotJob] = usePlaneBotJob(link, teamTasksEnabled && !copy ? task.id : null);
  const localSessionId = copy ? null : session?.id ?? null;
  const hasSessionChanges = useMemo(() => {
    // The previous session's items can still be present on the first render after switching.
    return !!localSessionId && items[0]?.sessionId === localSessionId && items.some((item) => recordedEdits(item).length > 0);
  }, [items, localSessionId]);
  const granted = grantsOf(remote, task.id);
  const remoteHeld = remoteHeldTasks(remote).has(task.id);
  const prerequisites = usePrerequisites(link);
  const waitingOn = !copy && task.column === "todo" ? waitingTitles(prerequisites, task.id, tasks) : [];
  // 「我也关心」 (2026-11-02, 问题 #8): this computer's Focus keeps listing the granted task as usual (focus/pins.ts), and
  // what agents open in the device's turns (查看包, Review) pops up here too (远程 Reviewer, the user 2026-11-02).
  const alsoMine = useStoredIds(ALSO_MINE_KEY);
  // 追踪 on the session bar (2026-11-03, 问题 #15): Focus's own 置顶 list, followed across windows.
  const focusPins = useStoredIds(PINNED_KEY);
  const [granting, setGranting] = useState(false);
  const taskWorkspace = workspaces.find((w) => w.id === task.workspaceId);
  const taskTopic = topics.find((t) => t.id === task.topicId);
  const sessionWorkspaceId = session?.workspaceId ?? task.workspaceId;
  const sessionWorkspace = workspaces.find((w) => w.id === sessionWorkspaceId);
  const git = useGitBranch(link, copy ? null : task.workspaceId);
  const otherSessionGit = useGitBranch(link, !copy && sessionWorkspaceId !== task.workspaceId ? sessionWorkspaceId : null);
  const sessionBranch = sessionWorkspaceId === task.workspaceId ? git : otherSessionGit;
  const reviewSession = session && !session.archivedAt ? session : latestMainSession(sessions, task.id);
  const reviewWorkspaceId = reviewSession?.workspaceId ?? task.workspaceId;
  const gitRepo = useIsGitRepo(link, copy ? null : reviewWorkspaceId);
  const otherSessionRepo = useIsGitRepo(link, localSessionId && sessionWorkspaceId !== reviewWorkspaceId ? sessionWorkspaceId : null);
  const canReviewSessionGit = !!localSessionId && (!!session?.cwd || (sessionWorkspaceId === reviewWorkspaceId ? gitRepo : otherSessionRepo));
  const sessionChangesAction = {
    title: hasSessionChanges
      ? "查看当前会话所有已记录的文件改动"
      : canReviewSessionGit
        ? `当前会话没有已记录的文件改动。打开 Git Review 查看${session?.cwd ? "工作树" : "工作区"}改动。`
        : "当前会话没有已记录的文件改动",
    disabled: !hasSessionChanges && !canReviewSessionGit,
    onClick: () => {
      if (!session) return;
      if (hasSessionChanges) openReview({ workspaceId: session.workspaceId, sessionId: session.id, sessionChanges: true });
      else if (canReviewSessionGit) openReview({ workspaceId: session.workspaceId, sessionId: session.id, ...(session.cwd ? { worktreeSessionId: session.id } : {}) });
    },
    "data-testid": "task-session-changes",
  };
  const [statusAt, setStatusAt] = useState<Anchor | null>(null);
  const [routingMenu, setRoutingMenu] = useState<{ at: Anchor; trigger: HTMLElement } | null>(null);
  const canChangeRouting = !!leadRoutingLabel && !copy && !busy && routingGroups.length > 0;
  const [picking, setPicking] = useState<"topic" | "workspace" | null>(null);
  const [taskMenu, setTaskMenu] = useState<Anchor | null>(null);
  const [describing, setDescribing] = useState(false);
  const [managementOpen, setManagementOpen] = useState(false);
  const [deliveryReviewOpen, setDeliveryReviewOpen] = useState(false);
  const [sentPulseKey, setSentPulseKey] = useState(0);
  const [jumpQuickReject, setJumpQuickReject] = useState(() => consumeJumpToRootDelivery(task.id));
  const lastDeliveryTaskId = useRef(task.id);
  const rootDelivery = useRootDelivery(link, task, tasks, !copy && !inBotWorkspace && !planeBotJob, deliveryReviewOpen);
  const rootDeliveryPending = rootDelivery.isRoot && !!rootDelivery.pendingReview && !planeBotJob;
  const rootDeliveryBadge = rootResultStatusBadge(rootDelivery.latestRootResult);
  useEffect(() => {
    if (lastDeliveryTaskId.current === task.id) return;
    lastDeliveryTaskId.current = task.id;
    setDeliveryReviewOpen(false);
    setSentPulseKey(0);
    setJumpQuickReject(consumeJumpToRootDelivery(task.id));
  }, [task.id]);
  const [leadSeed, setLeadSeed] = useState<LeadSeed>();
  const [preparingHandoff, setPreparingHandoff] = useState(false);
  const [managedDescription, setManagedDescription] = useState<Task | null>(null);
  /** 绑定到待办 (问题 #10): the 便签's 待办 to pick from, for the task or one of its sessions. */
  const [todoBind, setTodoBind] = useState<{ view: TodoView; target: TodoBindTarget } | null>(null);
  const bindTodo = (target: TodoBindTarget) => void loadTodoForBind().then((view) => view && setTodoBind({ view, target }));
  // 拆任务提案 this task (a 主控) made, while they wait for the person (also on its topic's canvas).
  const plans = useTaskPlans(link).filter((p) => p.fromTaskId === task.id);
  // 传话 to this task, or from it (a 主控), waiting for the person.
  const relays = useRelays(link).filter((r) => r.toTaskId === task.id || r.fromTaskId === task.id);
  // 会话里用中转 (2026-10-30): what its sessions ask to send through 中转, and whom they wait on there.
  const teamSends = useTeamSends(link);
  const teamThreads = useTeamThreads(link);
  // 2026-11-18（用户定）：侧栏顶上有了「环境与上下文」，没手动开关过侧栏的人默认打开；开关过的照旧。
  const [chosenSidebar, setSidebarState] = useState(() => !inBotWorkspace && (readStored(SIDEBAR_KEY) === null || readFlag(SIDEBAR_KEY)));
  // 苹果方向: under 1240px the task hub folds to its icon strip on its own (lib/widthFold.ts); a Bot's sidebar does not.
  const [hubFolded, choseHubFolded] = useWidthFold(!chosenSidebar, inBotWorkspace ? 0 : 1240);
  const sidebar = !hubFolded;
  const setSidebar = (on: boolean) => {
    choseHubFolded(!on);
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
    return stored === "activity" || stored === "lead" || stored === "description" ? stored : "environment";
  });
  const setSidebarView = (view: SidebarView) => {
    setSidebarViewState(view);
    writeStored(SIDEBAR_VIEW_KEY, view);
  };
  // Active Plane Bot tasks show their local description from the original-work-item menu.
  const showDescriptionTab = !planeBotJob || !!task.archivedAt;
  const showLeadTab = !copy && (localLead || !!task.botLead);
  const activeSidebarView = (sidebarView === "description" && !showDescriptionTab) || (sidebarView === "lead" && !showLeadTab) ? "environment" : sidebarView;
  // A task just made opens with its list hidden (it has one session: nothing to choose between); otherwise the list is
  // as the person last left it. The page is keyed by task, so this is read once per task opened.
  const [sessionsHidden, setSessionsHiddenState] = useState(() => inBotWorkspace || (!justCreated && readFlag(SESSIONS_KEY)));
  const setSessionsHidden = (on: boolean) => {
    setSessionsHiddenState(on);
    if (!inBotWorkspace) writeFlag(SESSIONS_KEY, on);
  };
  const triggerNewSession = () => {
    if (executor && !copy) {
      void newSession({ profileId: executor.profileId });
      return;
    }
    const next = !creating;
    setCreating(next);
    if (next) {
      setSidebar(true);
      setSessionsHidden(false);
    }
  };
  // The new-session form in the session list, opened from 新会话 in the head.
  const [creating, setCreating] = useState(false);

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

  const setColumn = (column: TaskColumn) => run(() => call(link, "PATCH /api/tasks/:id", { id: task.id }, { column }));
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
  // Archiving the whole task says so in a box of its own (stage 14), with the way back to where the task was opened
  // from; restoring it is a plain notice.
  const [archivedBox, setArchivedBox] = useState<{ sessions: number } | null>(null);
  const archiveTask = () => {
    // A copy of a remote task is deleted here, not kept as archived: back to where it was opened from.
    if (copy)
      return run(() => call(link, "POST /api/tasks/:id/archive", { id: task.id }), () => {
        setToast({ text: `已清掉这台电脑上的副本，任务在 ${copy.name} 上照常` });
        onBack();
      });
    const liveSessions = own.filter((s) => !s.archivedAt).length;
    return run(() => call(link, "POST /api/tasks/:id/archive", { id: task.id }), () => setArchivedBox({ sessions: liveSessions }));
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
  // A task filed with a first sentence (放进待办, 2026-11-05): the new session's composer starts with it, to be read
  // and sent (not sent by itself: the person may have picked a model or want to add to it), and the task lets it go.
  // Not started and its prerequisites not finished (2026-11-17, plans/done/task-dependencies.md): asked first, and started only
  // once confirmed — the Host refuses the first session otherwise.
  const [early, setEarly] = useState<{ input: { profileId: string; options?: SessionOptions }; waiting: string[] } | null>(null);
  const newSession = async (input: { profileId: string; options?: SessionOptions }, confirmed = false) => {
    if (!confirmed && !copy && own.length === 0) {
      const waiting = await call(link, "GET /api/tasks/:id/prerequisites", { id: task.id }).catch(() => []);
      if (waiting.length) return setEarly({ input, waiting: waiting.map((t) => t.title || t.id) });
    }
    return run(starts(input.profileId, () => call(link, "POST /api/tasks/:id/sessions", { id: task.id }, confirmed ? { ...input, confirmed } : input)), (s) => {
      if ((task.firstMessage || task.firstMessageAttachments?.length) && !copy) {
        const images = (task.firstMessageAttachments ?? []).map((id) => ({ id }));
        const draft = restoreMessageDraft(task.firstMessage ?? "", images);
        writeSessionDraft(s.id, draft);
        if (readSessionDraft(s.id) === draft) {
          void call(link, "PATCH /api/tasks/:id", { id: task.id }, { firstMessage: "" }).catch(() => undefined);
        }
      }
      setSelected(s.id);
    });
  };
  const restore = (id: string) => run(() => call(link, "POST /api/sessions/:id/unarchive", { id }), () => setSelected(id));
  const archive = (id: string) =>
    run(() => call(link, "POST /api/sessions/:id/archive", { id }), () => {
      const next = own.find((s) => !s.archivedAt && s.id !== id && s.parentId !== id);
      setSelected(next?.id ?? null);
    });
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

  const appointedSession = task.botLead?.kind === "appointed" && task.botLead.term.state === "active" && task.botLead.term.sessionId === session?.id &&
    (task.botLead.term.runState === "idle" || task.botLead.term.runState === "running");
  const leadReadOnly = !!task.lead && (localLead ? !!session && session.id !== localMain?.id : !appointedSession);
  const readOnly = !session || session.writer === "archived" || session.writer === "terminal-handoff" || leadReadOnly;
  // Show what's waiting even when the activity view or the whole sidebar is hidden.
  const sideCount =
    decisions.filter((d) => d.taskId === task.id).length + mail.filter((m) => m.state === "unread").length + annotations.filter((a) => !a.sentAt).length +
    (planeBotJob && !task.archivedAt && planeBotNeedsAttention(planeBotJob) ? 1 : 0) +
    (rootDeliveryPending ? 1 : 0);
  const showActivityBadge = activeSidebarView !== "activity" && sideCount > 0;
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
  function locate(a: Annotation, retry = true) {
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
  async function send(text: string, attachments: string[], { now, afterTurn }: { now: boolean; afterTurn: boolean }, subsessions: SubsessionSetup[]): Promise<boolean> {
    if (!session) return false;
    try {
      const referred = annotationRefs.list.map((a) => a.id);
      await call(link, "POST /api/sessions/:id/messages", { id: session.id }, { text, ...(session.botLeadTerm ? { purpose: "inquiry" } : {}), ...(attachments.length ? { attachments } : {}), ...(referred.length ? { annotations: referred } : {}), ...(now ? { now: true } : {}), ...(afterTurn ? { afterTurn: true } : {}), ...(subsessions.length ? { subsessions } : {}) });
      annotationRefs.sent();
      if (rootDeliveryPending) {
        setSentPulseKey((n) => n + 1);
        setToast({ text: `普通对话已发送：第 ${rootDelivery.version} 版最终交付仍为「待审阅」，如需返工请点「退回修改」。` });
      }
      return true;
    } catch (err) {
      setToast({ text: err instanceof HostApiError ? err.message : String(err), error: true });
      return false;
    }
  }
  /** 立即发送 a waiting message, 重新发送 one never read (2026-11-02). */
  const deliver = (itemId: string, action: DeliveryAction) => {
    if (!session) return;
    const id = session.id;
    void run(async () => {
      if (action === "now") await call(link, "POST /api/sessions/:id/items/:itemId/send-now", { id, itemId });
      else await call(link, "POST /api/sessions/:id/items/:itemId/resend", { id, itemId });
    });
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

  return (
    <section className="taskpage" aria-label="任务" data-bot-workspace={inBotWorkspace || undefined}>
      {inBotWorkspace && <h1 className="sr-only" data-testid="task-title">{ownerBot?.name ?? task.title}</h1>}
      {leadSeed && <LeadAppointment directory={directory} seed={leadSeed} onClose={() => setLeadSeed(undefined)} onReceipt={(receipt) => {
        setLeadSeed(undefined);
        if (receipt.action === "upgrade" && receipt.state.kind === "pending-upgrade") showToast("已登记任命，等待原会话安全交接。");
        else openLeadReceipt(directory, receipt);
      }} />}
      {statusAt && (
        <StatusMenu
          at={statusAt}
          value={task.column}
          {...(rootDeliveryPending ? { extraAction: { label: "去「交付与验收」审核…", onClick: () => setDeliveryReviewOpen(true), testId: "status-open-delivery-review" } } : {})}
          onPick={(c) => void setColumn(c)}
          onClose={() => setStatusAt(null)}
        />
      )}
      {deliveryReviewOpen && rootDelivery.isRoot && !copy && !planeBotJob && (
        <RootDeliveryReviewDialog
          link={link}
          task={task}
          tasks={tasks}
          delivery={rootDelivery}
          onOpenTask={(id) => openTask(id)}
          onOpenManagement={() => setManagementOpen(true)}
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
          {copy && <span className="menu-note">远程任务：名字、状态、说明在 {copy.name} 上改</span>}
          {!task.archivedAt && !copy && (
            <button
              type="button"
              role="menuitem"
              title="让你的另一台电脑远程使用这个任务：会话还在这台电脑上跑"
              onClick={() => {
                setTaskMenu(null);
                setGranting(true);
              }}
              data-testid="task-grant"
            >
              授权给…
            </button>
          )}
          {granted.map((g) => (
            <button
              key={`${g.account}\n${g.device}`}
              type="button"
              role="menuitem"
              disabled={busy}
              title="那边保留已经同步的记录（只读），不能再操作这个任务"
              onClick={() => {
                setTaskMenu(null);
                void run(() => call(link, "POST /api/remote/grants/revoke", {}, { taskId: task.id, account: g.account, device: g.device }), () => setToast({ text: `已收回 ${g.name} 的授权` }));
              }}
              data-testid="task-revoke"
            >
              收回 {g.name} 的授权
            </button>
          ))}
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
      {granting && <GrantDialog link={link} task={task} remote={remote} onClose={() => setGranting(false)} onDone={(text) => {
        setGranting(false);
        setToast({ text });
      }} />}

      {copy && <RemoteBanner task={task} copy={copy} sessions={own} profiles={profiles} usage={remote?.usage?.find((u) => u.account === task.remote?.account && u.device === task.remote?.device)} />}
      {granted.length > 0 && (
        <div className="remote-banner granted" role="status" data-testid="granted-banner">
          <span className="remote-badge">已授权</span>
          <span className="remote-banner-text">
            <span>
              {granted.map((g) => g.name).join("、")} 可以远程使用这个任务（会话还在这台电脑上跑）。{remoteHeld ? (alsoMine.has(task.id) ? "它在线，这台电脑的 Focus 也照常显示这个任务。" : "它在线，这个任务的提醒和进行中只在它那边的 Focus 出现。") : ""}
            </span>
          </span>
          <label className="granted-also-mine" title="勾上后，对方在线时这台电脑的 Focus 也照常显示这个任务的提醒、完成待审核和进行中；对方发消息引出的那一轮里，agent 打开的查看包和 Review 也在这台电脑上弹（只记在这台电脑上）" data-testid="granted-also-mine">
            <input type="checkbox" checked={alsoMine.has(task.id)} onChange={() => alsoMine.toggle(task.id)} />
            我也关心
          </label>
          {granted.map((g) => (
            <button key={`${g.account}\n${g.device}`} type="button" className="btn-ghost small" disabled={busy} onClick={() => void run(() => call(link, "POST /api/remote/grants/revoke", {}, { taskId: task.id, account: g.account, device: g.device }), () => setToast({ text: `已收回 ${g.name} 的授权` }))} data-testid="granted-revoke">
              收回{granted.length > 1 ? ` ${g.name}` : ""}
            </button>
          ))}
        </div>
      )}

      {describing && <DescriptionDialog link={link} task={task} onClose={() => setDescribing(false)} />}
      {managedDescription && <DescriptionDialog link={link} task={managedDescription} onClose={() => setManagedDescription(null)} />}
      {managementOpen && <div className="task-management-panel"><TaskManagement link={link} task={task} tasks={tasks} onOpenTask={(id) => onOpenTask ? onOpenTask(id) : void window.amo?.openInWorkbench?.({ taskId: id })} onDescribe={(id) => setManagedDescription(tasks.find((t) => t.id === id) ?? null)} /></div>}
      {todoBind && <TodoBindDialog view={todoBind.view} target={todoBind.target} onClose={() => setTodoBind(null)} />}
      <PlanBanner link={link} plans={plans} tasks={tasks} workspaces={workspaces} profiles={profiles} />
      <RelayBanner link={link} relays={relays} tasks={tasks} />
      <TeamRelayBanner link={link} sends={teamSends} threads={teamThreads} sessions={own} />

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
        <div className="thread-col">
          {chatBot ? (
            <div className="thread-head bot-chat-head" data-testid="thread-head">
              <span className="bot-identity bot-chat-identity" title={ticketChatTitle ? `${chatBot.name} · ${ticketChatTitle}` : chatBot.name}>
                <BotAvatar name={chatBot.name} avatar={chatBot.avatar} size={20} />
                <span className="bot-chat-name">{chatBot.name}{ticketChatTitle && ` · ${ticketChatTitle}`}</span>
              </span>
            </div>
          ) : session && (
            <SessionHead
              link={link}
              session={session}
              {...(!inBotWorkspace ? {
                sessions: own,
                profiles,
                onSelectSession: setSelected,
                ...(!task.archivedAt && !changingLead && !(copy && copy.state === "revoked") ? { onNewSession: triggerNewSession } : {}),
                rightPanel: { open: sidebar, count: sideCount, toggle: () => setSidebar(!sidebar) },
              } : {})}
              topicId={task.topicId}
              model={[shortModel(profile(session.profileId)), modelText].filter(Boolean).join(" · ")}
              workdir={workdir}
              busy={busy}
              {...(!task.archivedAt ? { tracked: focusPins.has(task.id), onTrack: () => focusPins.toggle(task.id) } : {})}
              onRename={(title) => void run(() => call(link, "PATCH /api/sessions/:id", { id: session.id }, { title }))}
              onTerminal={executor || localLead ? undefined : () => void openTerminal(session)}
              onFork={localLead ? undefined : () => void fork(session.id)}
              onArchive={() => void archive(session.id)}
              onError={showError}
              {...(!copy && canBindTodo() ? { onBindTodo: () => bindTodo({ taskId: task.id, taskTitle: task.title, sessionId: session.id, sessionTitle: session.title }) } : {})}
            />
          )}
          {session && <SessionBanners session={session} taskArchived={!!task.archivedAt} busy={busy} onRestore={() => void restore(session.id)} onReclaim={() => void reclaim(session.id)} />}
          {session && session.cwd && !copy && <WorktreeBar link={link} session={session} onArchiveSession={() => void archive(session.id)} />}
          <FileLinks link={link} workspaceId={session?.workspaceId ?? task.workspaceId} sessionId={session?.id ?? null} cwd={session?.cwd} onPreview={setPreview} onError={showError} {...(copy ? { remoteTask: task.id } : {})}>
            <Thread
              leadReadOnly={leadReadOnly}
              lockPermission={localLead}
              link={link}
              {...(ownerBot && proposalChatId ? { turnAction: (turnId: string | undefined, latest: boolean) => <BotTopicProposalCards key={`${proposalChatId}:${turnId ?? "latest"}`}
                link={link} bot={ownerBot} rows={topicProposals} turnId={turnId} latest={latest} onOpenTopic={(proposal) => openCanvas(proposal.topicId!, proposal.taskId!)} onChanged={reloadTopicProposals} /> } : {})}
              {...(!copy && botsEnabled && !task.archivedAt && !session?.archivedAt ? { leadDirectory: directory,
                ...(ownerBot ? { messageAction: (item) => item.fromPerson && !item.botLetter && !item.queueCancelled && item.sessionId === session?.id ? <MessageLeadAction key={item.id} directory={directory} bot={ownerBot} item={item} conversation={items} /> : null } : {}),
              } : {})}
              {...(!copy && botsEnabled && !task.archivedAt && ownerBot?.enabled && session?.kind === "main" && !session.parentId && !session.archivedAt ? { localTicketBot: ownerBot } : {})}
              bots={bots}
              botsEnabled={botsEnabled}
              botChat={!!executor || !!ownerBot && session?.kind === "main" && !session.parentId}
              botBlock={botBlock || undefined}
              emptyBot={inBotWorkspace && session && !session.endedAt && !session.archivedAt ? ownerBot : undefined}
              {...(copy ? { remote: { blocked: copy.blocked, revoked: copy.state === "revoked" } } : {})}
              presets={settings?.presets ?? []}
              session={session}
              {...(task.firstMessage ? { firstMessage: task.firstMessage } : {})}
              {...(session && profile(session.profileId) ? { profile: profile(session.profileId)! } : {})}
              profiles={profiles}
              subsessionNotes={settings?.subsessionNotes ?? []}
              tasks={tasks}
              sessions={sessions}
              // A remote task runs on the other computer: this one's projects mean nothing there.
              {...(copy ? {} : { projects: projectWorkspaces(workspaces) })}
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
              composerNotice={
                teamTasksEnabled && botsEnabled && ownerBot && !copy
                  ? <PlaneBotConversation key={ownerBot.id} link={link} bot={ownerBot} session={session} sessions={own} tasks={tasks} onOpen={(id, sessionId) => onOpenTask?.(id, sessionId)} />
                  : <RootDeliveryNotice link={link} delivery={rootDelivery} hidden={deliveryReviewOpen || managementOpen} pulseKey={sentPulseKey} defaultQuickReject={jumpQuickReject} onOpenModal={() => setDeliveryReviewOpen(true)} onJumpRoot={(id) => openTask(id)} />
              }
            />
          </FileLinks>
          {starting && <StartingCover label={starting} />}
        </div>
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
        {sidebar && (
          <>
          {!preview && sidebarW.handle("调整右侧任务中枢宽度")}
          <aside className={inBotWorkspace ? "task-sidebar" : "task-sidebar task-hub"} style={inBotWorkspace ? undefined : { flexBasis: sidebarW.width }} aria-label="任务侧栏">
            {!inBotWorkspace && (
              <section className={hubCompact ? "task-hub-card compact" : "task-hub-card"} aria-label="任务信息与操作">
                <div className="task-hub-top">
                  <button
                    type="button"
                    className="task-hub-status"
                    data-column={task.archivedAt ? "archived" : task.column}
                    disabled={!!task.archivedAt || busy || !!copy}
                    title="改状态"
                    aria-label={`状态：${COLUMN_NAMES[task.column]}`}
                    onClick={(e) => setStatusAt(below(e.currentTarget))}
                    data-testid="task-status"
                  >
                    <span className="meta-dot" style={{ background: task.archivedAt ? "var(--text-faint)" : STATUS_DOT[task.column] }} />
                    {task.archivedAt ? "已归档" : COLUMN_NAMES[task.column]}
                  </button>
                  <CopyId id={task.id} label="任务" className="task-hub-id" testId="task-id" />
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

                <h1 className="task-title task-hub-title" data-testid="task-title">
                  {ownerBot && <BotAvatar name={ownerBot.name} avatar={ownerBot.avatar} size={24} />}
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
                  {!copy && botsEnabled && task.lead && <LeadHolderTag directory={directory} task={task} />}
                  {!copy && <RouteDeclineMark task={task} />}
                  {!copy && botsEnabled && <HolderTag link={link} task={task} tasks={tasks} bots={bots} profiles={profiles} running={own.some((s) => !s.archivedAt && s.status === "running")} onError={showError} />}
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
                      branch={git}
                      hideStatus
                      hideId
                      disabled={!!task.archivedAt || busy || !!copy}
                      {...(granted.length ? { workspaceDisabledReason: "请先收回这个任务的远程授权，再切换工作区" } : {})}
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
                        >
                          <ArchiveIcon size={14} />
                          归档
                        </button>
                      )}
                    </div>
                    <div className="task-hub-gov">
                      {rootDelivery.isRoot && !copy && !planeBotJob && (
                        <button
                          type="button"
                          className="task-hub-gov-delivery"
                          data-pending={rootDeliveryPending ? "true" : undefined}
                          onClick={() => setDeliveryReviewOpen(true)}
                          data-testid="task-delivery-review-open"
                        >
                          <span>
                            <strong>交付与验收</strong>
                            {rootDelivery.version > 0 ? ` · 第 ${rootDelivery.version} 版` : ""}
                          </span>
                          <span className="root-delivery-pill" data-tone={rootDeliveryBadge.tone}>{rootDeliveryBadge.text}</span>
                        </button>
                      )}
                      <button type="button" className="link-btn" aria-expanded={managementOpen} onClick={() => setManagementOpen(!managementOpen)} data-testid="task-management-toggle">
                        {task.lead && !task.managerTaskId ? "总主控 · 查看管理与交付" : <>直属主控：{tasks.find((t) => t.id === task.managerTaskId)?.title || "未分配"}{task.lead ? " · 查看管理与交付" : " · 设置归属"}</>}
                      </button>
                      {!copy && <TaskContext link={link} task={task} tasks={tasks} session={session} />}
                      {!copy && topicIsLive && !task.archivedAt && <button type="button" className="link-btn" onClick={() => openCanvas(task.topicId!, task.id)}>在专题画布定位</button>}
                      {waitingOn.length > 0 && (
                        <span className="task-waiting" data-testid="task-waiting" title={WAITING_HINT}>
                          等待前置：{waitingOn.join("、")}
                        </span>
                      )}
                    </div>
                  </>
                )}
              </section>
            )}

            {!inBotWorkspace && (
              <section className={creating ? "task-hub-sessions creating" : "task-hub-sessions"} aria-label="任务会话">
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
                      title={localLead ? "启动主控会话，只读项目并安排工作" : copy ? `在这个任务里开一个新会话（在 ${copy.name} 上跑，只能选那边允许的模型）` : "在这个任务里开一个新会话"}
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
                    profiles={localLead ? profiles.filter((profile) => supportsLeadRuntime(profile.runtime)) : profiles}
                    selected={selected}
                    busy={busy}
                    onSelect={setSelected}
                    onNewSession={(input) => void newSession(input)}
                    onRestore={(id) => void restore(id)}
                    unread={unread}
                    creating={creating}
                    onCreating={setCreating}
                    onCollapse={() => setSessionsHidden(true)}
                    {...(copy ? { remote: { name: copy.name, allowed: task.remote!.allowed, blocked: copy.blocked } } : {})}
                  />
                )}
              </section>
            )}

            <div className="task-sidebar-head">
              <div className="task-sidebar-views" role="group" aria-label="侧栏内容">
                <button type="button" className="btn-ghost small" aria-pressed={activeSidebarView === "environment"} aria-controls="task-sidebar-environment" onClick={() => setSidebarView("environment")} data-testid="sidebar-environment">环境</button>
                <button type="button" className="btn-ghost small" aria-pressed={activeSidebarView === "activity"} aria-controls="task-sidebar-activity" aria-description={showActivityBadge ? `${sideCount} 项待处理` : undefined} onClick={() => setSidebarView("activity")} data-testid="sidebar-activity">
                  进度和批注
                  {showActivityBadge && <span className="sidebar-count" aria-hidden="true">{sideCount}</span>}
                </button>
                {showLeadTab && <button type="button" className="btn-ghost small" aria-pressed={activeSidebarView === "lead"} aria-controls="task-sidebar-lead" onClick={() => setSidebarView("lead")} data-testid="sidebar-lead">主控</button>}
                {showDescriptionTab && <button type="button" className="btn-ghost small" aria-pressed={activeSidebarView === "description"} aria-controls="task-sidebar-description" onClick={() => setSidebarView("description")} data-testid="sidebar-description">任务说明</button>}
              </div>
              {inBotWorkspace && <button type="button" className="session-list-fold" aria-label="折叠侧栏" aria-expanded={true} title="折叠侧栏" onClick={() => setSidebar(false)} data-testid="sidebar-collapse">›</button>}
            </div>
            {/* Keep views mounted so switching preserves edits and the environment's refresh state. */}
            <div id="task-sidebar-environment" className="task-sidebar-body" hidden={activeSidebarView !== "environment"}>
              <EnvPanel link={link} session={session} items={items} workspace={sessionWorkspace} branch={sessionBranch} machine={remote?.device?.name ?? null} />
            </div>
            <div id="task-sidebar-activity" className="task-sidebar-body" hidden={activeSidebarView !== "activity"}>
              {teamTasksEnabled && !copy && <>
                {!planeBotJob && <LocalGorillaTask link={link} taskId={task.id} onOpen={onOpenGorillaOriginal} />}
                <LocalTeamTask link={link} taskId={task.id} archived={!!task.archivedAt} />
                <LocalTeamBoardTask key={task.id} link={link} taskId={task.id} archived={!!task.archivedAt} onOpenGorillaOriginal={onOpenGorillaOriginal}
                  onDescribe={planeBotJob && task.description && !task.archivedAt ? () => setDescribing(true) : undefined}
                  actions={planeBotJob ? (openOriginal) => <PlaneBotTaskAction key={task.id} link={link} task={task} tasks={tasks} job={planeBotJob} setJob={setPlaneBotJob}
                    openOriginal={openOriginal} onOpen={openTask} /> : undefined} />
              </>}
              <DecisionPanel decisions={decisions} task={task} current={session?.id ?? null} sessionTitle={(id) => sessions.find((s) => s.id === id)?.title || "会话"} onOpen={setSelected} />
              <MailPanel
                mail={mail}
                sessions={sessions}
                tasks={tasks}
                current={session}
                busy={busy}
                onForward={(m, sessionId) => void forwardMail(m, sessionId)}
                onDismiss={(m) => void dismissMail(m)}
              />
              <ChecklistPanel link={link} items={checklist} sessions={sessions} />
              <NotesPanel link={link} taskId={task.id} notes={notes} sessions={sessions} />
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
            </div>
            {showLeadTab && <div id="task-sidebar-lead" className="task-sidebar-body" hidden={activeSidebarView !== "lead"}>
              <LeadRun sidebar link={link} task={task} sessions={sessions} directory={directory} botsEnabled={botsEnabled}
                onChooseUpgrade={canContinueLegacyUpgrade ? () => void continueLegacyUpgrade() : undefined} onRepair={() => setManagementOpen(true)} onOpen={openTask}
                onAppendWork={appointed && !task.managerTaskId && topicIsLive && botsEnabled && !task.archivedAt ? () => setLeadSeed({
                  source: { kind: "manual" }, intent: "continue", taskId: task.id, topicId: task.topicId!, fixedTarget: true,
                }) : undefined} />
            </div>}
            {showDescriptionTab && <section id="task-sidebar-description" className="task-sidebar-description" aria-label="任务说明" hidden={activeSidebarView !== "description"}>
              {!task.archivedAt && !copy && <div className="task-sidebar-description-actions">
                <button type="button" className="btn-ghost small" onClick={() => setDescribing(true)}>{task.description ? "编辑" : "添加说明"}</button>
              </div>}
              <div className="task-sidebar-body" tabIndex={0}>
                {task.description ? <p className="task-sidebar-description-text" data-testid="task-description">{task.description}</p> : <p className="side-note">还没有说明。</p>}
              </div>
            </section>}
          </aside>
          </>
        )}
        {!sidebar && (!inBotWorkspace || showLeadTab || planeBotJob) && (
          <div className="session-list-rail sidebar-rail">
            <button type="button" className="session-list-fold" aria-label="展开侧栏" aria-expanded={false} title={sideCount ? `展开任务侧栏 · ${sideCount} 项待处理` : "展开任务侧栏"} onClick={() => setSidebar(true)} data-testid="sidebar-expand">‹</button>
            {!inBotWorkspace && !copy && rootDeliveryPending && (
              <button
                type="button"
                className="rail-quick-btn attention"
                aria-label="交付与验收（待你审核）"
                title={`最终交付待你审核（第 ${rootDelivery.version} 版）· 点击查看或退回`}
                onClick={() => setDeliveryReviewOpen(true)}
                data-testid="rail-delivery-review"
              >
                <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M2.5 9.5 4 3.5h8l1.5 6v3h-11zM2.5 9.5h3.2l1 1.5h2.6l1-1.5h3.2" />
                </svg>
                <span className="rail-attention-dot" aria-hidden="true" />
              </button>
            )}
            {!inBotWorkspace && !task.archivedAt && !changingLead && !(copy && copy.state === "revoked") && (
              <button type="button" className="rail-quick-btn primary" aria-label="新会话" title="新会话" onClick={triggerNewSession} data-testid="new-session-toggle">
                <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10" /></svg>
              </button>
            )}
            {!inBotWorkspace && !copy && (gitRepo || reviewSession?.cwd) && (
              <button type="button" className="rail-quick-btn" aria-label="Review" title="Git Review" onClick={() => openReview({ workspaceId: reviewWorkspaceId, ...(reviewSession ? { sessionId: reviewSession.id } : {}), ...(reviewSession?.cwd ? { worktreeSessionId: reviewSession.id } : {}) })} data-testid="task-review">
                <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 2.5h7l3 3v8H3zM6 7.5h4M8 5.5v4M6 11.5h4" /></svg>
              </button>
            )}
            {!inBotWorkspace && !copy && (
              <button type="button" className="rail-quick-btn" aria-label="会话改动" {...sessionChangesAction}>
                <IconFile />
              </button>
            )}
            {!inBotWorkspace && !copy && (
              <button type="button" className="rail-quick-btn" aria-label="书签" title="书签" onClick={() => openMarks({ topicId: task.topicId ?? "none", workspaceId: task.workspaceId, taskId: task.id })} data-testid="task-marks">
                <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 2.5h7v11l-3.5-2.6-3.5 2.6z" /></svg>
              </button>
            )}
          </div>
        )}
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
      {archivedBox && (
        <TaskArchivedDialog
          title={task.title || "未命名任务"}
          sessions={archivedBox.sessions}
          backLabel={backLabel}
          onBack={() => {
            setArchivedBox(null);
            onBack();
          }}
          onClose={() => setArchivedBox(null)}
        />
      )}
    </section>
  );
}
