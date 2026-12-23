import { RetentionSchedule } from "./core/retention-schedule.js";
import { TEAM_TASKS_ENABLED_KEY } from "./store/work-order-keys.js";
import { EventEmitter } from "node:events";
import type { HostErrorCode, HostEvent, Id, ModelProfile, Session, StateSnapshot, Task, Topic, Workspace } from "@amo-studio/protocol";
import { isCommon } from "@amo-studio/protocol";
import { type HostEventInput, type Store } from "./store/store.js";
import type { SessionRuntimeApi } from "./runtime/runtime.js";
import type { CredentialReader, CredentialStore } from "./runtime/credentials.js";
import type { TerminalLauncher } from "./terminal/launcher.js";
import type { ChannelRegistry } from "./runtime/channels.js";
import type { DshRuntime } from "./runtime/dsh/dsh-runtime.js";
import { DshFeature } from "./features/dsh/service.js";
import { ProjectsFeature } from "./features/projects/service.js";
import { ConfigFeature } from "./features/config/service.js";
import { ClaudeAccountsFeature } from "./features/claudeaccounts/service.js";
import type { ClaudeAccounts } from "./runtime/claude/accounts.js";
import { TasksFeature } from "./features/tasks/service.js";
import { TopicsFeature } from "./features/topics/service.js";
import { SessionsFeature } from "./features/sessions/service.js";
import { PlanningFeature } from "./features/planning/service.js";
import { CollabFeature } from "./features/collab/service.js";
import { CanvasFeature } from "./features/canvas/service.js";
import { ReviewFeature } from "./features/review/service.js";
import { PromptTemplatesFeature } from "./features/prompttemplates/service.js";
import { McpFeature } from "./features/mcp/service.js";
import { AttachmentsFeature } from "./features/attachments/service.js";
import { Outcomes } from "./features/bots/outcomes.js";
import { OutcomeLibrary } from "./features/bots/outcome-library.js";
import { BotPractices } from "./features/bots/practices.js";
import { BotChecks } from "./features/bots/checks.js";
import { ReleasePlans } from "./features/bots/release-plan.js";
import { ScratchpadFeature } from "./features/scratchpad/service.js";
import { GitReviewFeature } from "./features/gitreview/service.js";
import { ViewPacksFeature } from "./features/viewpacks/service.js";
import { FilesFeature } from "./features/files/service.js";
import { OpenInFeature } from "./features/openin/service.js";
import { MarksFeature } from "./features/marks/service.js";
import { TopicMemoryFeature } from "./features/topicmemory/service.js";
import { TopicDocsFeature } from "./features/topicdocs/service.js";
import { CanvasReviewFeature } from "./features/canvasreview/service.js";
import { TaskPlansFeature } from "./features/taskplans/service.js";
import { assertPlayModeEntry, assertPlayModeScope, pendingRunNotice } from "./features/unity/delivery.js";
import { independentChanges } from "./features/unity/layout.js";
import { registerGuide } from "./core/verification-guides.js";
import { UnityVerification } from "./features/unity/task-review.js";
import { UnityEditorSlots } from "./features/unity/editmode/unity-editor-slot.js";
import { unitySnapshotInputs } from "./features/unity/project.js";
import { testTreeSnapshot, testTreeVersion } from "./features/taskplans/worktrees.js";
import { checkManualLeadWrite, reserveAutomaticLeadWrite } from "./features/tasks/lead-patch-scope.js";
import { RelaysFeature } from "./features/relays/service.js";
import { TeamTasksFeature } from "./features/teamtasks/service.js";
import { GorillaFeature } from "./features/gorilla/service.js";
import { DutyFeature } from "./features/duty/service.js";
import { BotsFeature } from "./features/bots/service.js";
import { BotLeadsFeature } from "./features/botleads/service.js";
import { botLeadRoleCardFor } from "./features/guide/role.js";
import { OrchestrationFeature } from "./features/orchestration/service.js";
import { SharedContextFeature } from "./features/sharedcontext/service.js";
import { ChatFilesFeature } from "./features/chatfiles/service.js";
import { CliFeature } from "./features/cli/service.js";
import { DataFeature } from "./features/datamgmt/service.js";
import { WorktreesFeature } from "./features/worktrees/service.js";
import { sessionWorktreeInstructions } from "./features/worktrees/registry.js";
import { isOrderOwnedTask, isOrderSession } from "./store/work-order-identity.js";
import { WorkOrder, workOrder } from "./store/work-order.js";
import { assertLocalMessage } from "./core/platform-messages.js";
import { SESSION_WORKTREE_SWITCH_PREFIX } from "./store/kv-keys.js";
import { StatsFeature } from "./features/stats/service.js";
import { ChannelsFeature } from "./features/channels/service.js";
import { MaintenanceFeature } from "./features/maintenance/service.js";
import { DevicesFeature } from "./features/devices/service.js";
import { ArchivedRuntime } from "./runtime/archived.js";
import { RuntimeRouter } from "./runtime/runtime.js";
import { HostLifecycle, PendingWork } from "./core/lifecycle.js";
import { DispatchTiming } from "./core/dispatch-timing.js";
import type { FeatureName, WorkspaceFeature } from "./core/feature.js";
import { requireWorkspace, requireLiveWorkspace } from "./core/workspaces.js";
import type { businessServices } from "./restart-signature.js";
import { HostError, type HostServiceEvents } from "./core/shared.js";

// The composition root behind the Host API: the store, the runtimes and the event stream, the helpers every feature
// shares, and one object per feature (features/<name>/). HTTP routes and MCP tools call into the features.

export { HostError, PROPOSALS_PER_ROUND, TERMINAL_TOKEN_ENV, type HostServiceEvents } from "./core/shared.js";

export class HostService extends EventEmitter<HostServiceEvents> {
  private readonly lifecycle = new HostLifecycle();
  private readonly pendingWorkflows = new PendingWork();

  get stopping() { return this.lifecycle.stopped; }

  /** Durable outboxes share the Host's admission fence and must finish before the Store closes. */
  trackWorkflow<T>(work: () => Promise<T>): Promise<T> {
    if (this.stopping) return Promise.reject(new HostError("conflict", "工作台正在关闭。"));
    return this.pendingWorkflows.track(work);
  }
  private transactionEvents: HostEvent[] | null = null;
  readonly dispatchTiming = new DispatchTiming(this);
  /** Studio windows listening to the event socket (the HTTP server counts them): 外部打开 Review needs one. */
  liveWindows = 0;
  // A generation is exchanged as a unit. Old requests keep their receiver; all new calls,
  // including native MCP tools, resolve through these getters to the installed generation.
  business: Pick<HostService, typeof businessServices[number]> = {
    projects: new ProjectsFeature(this),
    review: new ReviewFeature(this),
    promptTemplates: new PromptTemplatesFeature(this),
    attachments: new AttachmentsFeature(this),
    scratchpad: new ScratchpadFeature(this),
    viewPacks: new ViewPacksFeature(this),
    topicDocs: new TopicDocsFeature(this),
    cli: new CliFeature(this),
    stats: new StatsFeature(this),
  };
  get projects(): ProjectsFeature { return this.business.projects; }
  readonly config: ConfigFeature = new ConfigFeature(this);
  /** Claude 多账号 (2026-11-03): the Claude subscription's accounts, signing in and switching. */
  readonly claudeAccounts: ClaudeAccountsFeature = new ClaudeAccountsFeature(this);
  readonly tasks: TasksFeature = new TasksFeature(this);
  readonly topics: TopicsFeature = new TopicsFeature(this);
  readonly sessions: SessionsFeature = new SessionsFeature(this);
  readonly planning: PlanningFeature = new PlanningFeature(this);
  readonly collab: CollabFeature = new CollabFeature(this);
  readonly canvases: CanvasFeature = new CanvasFeature(this);
  readonly canvasReview: CanvasReviewFeature = new CanvasReviewFeature(this);
  get review(): ReviewFeature { return this.business.review; }
  get promptTemplates(): PromptTemplatesFeature { return this.business.promptTemplates; }
  /** MCP 设置 (2026-11-04): which MCP servers sessions get besides amo. */
  readonly mcp: McpFeature = new McpFeature(this);
  get attachments(): AttachmentsFeature { return this.business.attachments; }
  get scratchpad(): ScratchpadFeature { return this.business.scratchpad; }
  readonly gitReview: GitReviewFeature = new GitReviewFeature(this);
  get viewPacks(): ViewPacksFeature { return this.business.viewPacks; }
  readonly files: FilesFeature = new FilesFeature(this);
  readonly openIn: OpenInFeature = new OpenInFeature(this);
  readonly marks: MarksFeature = new MarksFeature(this);
  readonly topicMemory: TopicMemoryFeature = new TopicMemoryFeature(this);
  get topicDocs(): TopicDocsFeature { return this.business.topicDocs; }
  readonly taskPlans: TaskPlansFeature = new TaskPlansFeature(this);
  readonly orchestration: OrchestrationFeature = new OrchestrationFeature(this, {
    assertEntry: (entry, checks) => {
      if (!this.unity && entry !== undefined) throw new HostError("read_only", "当前工作台未装配 Unity 验收。");
      if (this.unity) assertPlayModeEntry(entry, checks);
    },
    assertScope: assertPlayModeScope, pendingRunNotice, independent: independentChanges,
    assertFinal: (id, result) => {
      if (this.ordersPlatform) this.ordersPlatform.planeBots.assertSharedUnityAcceptance(id, result);
      else if (isOrderOwnedTask(this.store, id) || result.planeBotVerification) throw new HostError("read_only", "请在装配团队工单的工作台确认这次交付。");
    },
  });
  readonly sharedContext: SharedContextFeature = new SharedContextFeature(this);
  readonly relays: RelaysFeature = new RelaysFeature(this);
  readonly chatFiles: ChatFilesFeature = new ChatFilesFeature(this);
  get cli(): CliFeature { return this.business.cli; }
  readonly data: DataFeature = new DataFeature(this);
  readonly worktrees: WorktreesFeature = new WorktreesFeature(this);
  get stats(): StatsFeature { return this.business.stats; }
  readonly channels: ChannelsFeature = new ChannelsFeature(this);
  readonly dsh: DshFeature = new DshFeature(this);
  readonly maintenance: MaintenanceFeature = new MaintenanceFeature(this);
  readonly devices: DevicesFeature = new DevicesFeature(this);
  private readonly chatPlatform?: GorillaFeature;
  private readonly ordersPlatform?: TeamTasksFeature;
  get hasTeamPlatform() { return !!this.ordersPlatform; }
  get gorilla(): GorillaFeature {
    if (!this.chatPlatform) throw new HostError("read_only", "当前工作台未装配猩球办公。");
    return this.chatPlatform;
  }
  get teamTasks(): TeamTasksFeature {
    if (!this.ordersPlatform) throw new HostError("read_only", "当前工作台未装配团队工单。");
    return this.ordersPlatform;
  }

  originalTaskContext(id: Id): string {
    return this.ordersPlatform?.board.contextInstruction(id) ?? "";
  }
  readonly unity?: UnityVerification;
  readonly retention: RetentionSchedule;
  private readonly editorQueue?: UnityEditorSlots;
  get editorSlots(): UnityEditorSlots {
    if (!this.editorQueue) throw new HostError("read_only", "当前工作台未装配 Unity 编辑器。");
    return this.editorQueue;
  }
  /** 值守 (2026-10-31): items that start a session, run a command or one of Studio's jobs at set times. */
  readonly duty: DutyFeature = new DutyFeature(this);
  readonly bots: BotsFeature = new BotsFeature(this);
  readonly outcomes: Outcomes = new Outcomes(this);
  readonly outcomeLibrary: OutcomeLibrary = new OutcomeLibrary(this);
  readonly practices: BotPractices = new BotPractices(this);
  readonly checks: BotChecks = new BotChecks(this);
  readonly releasePlans: ReleasePlans = new ReleasePlans(this);
  readonly botLeads: BotLeadsFeature = new BotLeadsFeature(this);
  /** The runtimes of this computer, plus "remote" for copies of tasks paired devices granted it (远程 step 2). */
  readonly runtime: SessionRuntimeApi;

  platformUnavailable(taskId?: Id | null, sessionId?: Id): boolean {
    if (!this.hasTeamPlatform && (isOrderOwnedTask(this.store, taskId) || !!sessionId && isOrderSession(this.store, sessionId))) return true;
    if (this.unity) return false;
    const id = taskId ?? (sessionId && this.store.getSession(sessionId)?.taskId);
    return !!id && !!workOrder(this.store, id)?.sharedVerification;
  }

  assertPlatformAvailable(taskId?: Id | null, sessionId?: Id): void {
    if (this.platformUnavailable(taskId, sessionId)) {
      throw new HostError("read_only", this.hasTeamPlatform ? "此工单需要在装配 Unity 的工作台执行。" : "这项操作需要在装配团队工单的工作台执行。");
    }
  }

  teamTasksEnabled(): boolean {
    if (!this.ordersPlatform) return false;
    const choice = this.store.getKv(TEAM_TASKS_ENABLED_KEY)?.value;
    return choice === undefined ? this.teamTasks.board.configured() : choice === "1";
  }

  requireTeamTasks(): void {
    if (!this.teamTasksEnabled()) throw new HostError("read_only", "团队任务已关闭。可在「设置 → 平台接入 → 猩球办公 → 团队任务」重新开启。");
  }

  private workflowsStarted = false;

  observe(listener: (event: HostEvent) => void) {
    this.lifecycle.onStop(() => { this.off("event", listener); });
    this.on("event", listener);
  }

  connectPlatform(): void {
    const chat = this.chatPlatform;
    if (chat) this.lifecycle.start("gorilla", () => chat.start(), () => chat.stop());
  }

  startBackground(): void {
    this.lifecycle.start("duty", () => this.duty.start(), () => this.duty.stop());
    this.lifecycle.start("topic-memory", () => this.topicMemory.start(), () => this.topicMemory.stop());
  }

  startMaintenance(): void {
    this.lifecycle.start("data", () => this.data.start(), () => this.data.stop());
    const orders = this.ordersPlatform;
    if (orders) {
      this.lifecycle.start("board-poller", () => orders.poller.start());
    }
    this.lifecycle.start("retention", () => this.retention.start());
  }

  stopWorkflows(): Promise<void> {
    return this.lifecycle.stop().finally(() => this.runtime.detachObservers?.());
  }

  constructor(
    readonly store: Store,
    runtime: SessionRuntimeApi,
    readonly profiles: readonly ModelProfile[],
    readonly options: {
      /** startHost starts persisted work after its HTTP MCP endpoint is listening. */
      deferWorkflows?: boolean;
      /** Selected by the embedding program before startup. User preferences never install a service. */
      teamPlatform?: boolean;
      unity?: boolean;
      launcher?: TerminalLauncher;
      credentials?: CredentialReader | CredentialStore;
      /** Where the common space lives when it is first made; default `common/` next to the database. */
      commonDir?: string;
      /** The person's Claude Code config dir (设置 → 模型 shows whether it holds a login); default theirs, ~/.claude. */
      localClaudeHome?: string;
      /** The person's Claude Code config file (~/.claude.json, or in their CLAUDE_CONFIG_DIR): MCP 设置 reads their servers there. */
      claudeConfigFile?: string;
      /** The Codex home its app-servers run with (tests: a stand-in); default CODEX_HOME or ~/.codex. 设置 → 模型 reads GPT's address there. */
      codexHome?: string;
      /** Claude 多账号: the Claude runtime's accounts (one for the person's own dir when absent). */
      claudeAccounts?: ClaudeAccounts;
      /** The person's own model channels (设置 → 模型); `profiles` is its list. */
      channels?: ChannelRegistry;
      /** DeepSeek on a DSH clone (stage 17): 设置 → 模型 →「检查」 runs through it. */
      dsh?: DshRuntime;
      /** Restarts a Codex profile's app-server so it picks up a channel's new address or key; false while it is busy. */
      restartProfileServer?: (profileId: Id) => Promise<boolean>;
    } = {},
  ) {
    super();
    // Feature watchers are permanent observers of this one Host (now more than EventEmitter's default ten).
    this.setMaxListeners(20);
    // Old session records remain readable but cannot start work on another machine.
    const router = runtime instanceof RuntimeRouter ? runtime : RuntimeRouter.around(store, runtime);
    router.register("remote", new ArchivedRuntime());
    this.runtime = router;
    if (options.unity !== false) {
      this.unity = new UnityVerification(store);
      this.editorQueue = new UnityEditorSlots(this);
    }
    if (options.teamPlatform !== false) {
      this.chatPlatform = new GorillaFeature(this);
      this.ordersPlatform = new TeamTasksFeature(this);
    }
    const unity = this.unity, orders = this.ordersPlatform;
    this.retention = new RetentionSchedule(message => this.log(message),
      unity && ((at, stopping) => unity.reviews.reclaimStorage(at, stopping, message => this.log(message), !!orders)),
      orders && ((at, stopping) => orders.planeBots.reclaimArchivedWorktrees(at, stopping)));
    this.lifecycle.onStop(() => this.retention.stop());
    this.wireTaskWorkflow(router);
    router.checkLeadStart = (input) => {
      this.assertPlatformAvailable(input.taskId, input.chatSessionId ?? input.reopenSessionId);
      this.botLeads.assertStart(input);
    };
    router.checkLeadTurn = (sessionId) => {
      this.assertPlatformAvailable(null, sessionId);
      this.botLeads.assertTurn(sessionId);
    };
    router.checkLeadBoundary = (sessionId) => {
      this.assertPlatformAvailable(null, sessionId);
      this.worktrees.assertAvailable(this.store.getSession(sessionId)?.cwd);
      this.botLeads.assertOrdinarySession(sessionId);
    };
    router.checkLeadRestore = (sessionId) => {
      this.assertPlatformAvailable(null, sessionId);
      this.worktrees.assertAvailable(this.store.getSession(sessionId)?.cwd);
      this.botLeads.assertSessionRestore(sessionId);
    };
    router.checkLeadOptions = (sessionId, options) => {
      this.assertPlatformAvailable(null, sessionId);
      this.botLeads.assertSessionOptions(sessionId, options);
      if ((options.permission === "workspace-write" || options.permission === "full-auto") && this.store.getSession(sessionId)?.options.permission !== options.permission) {
        checkManualLeadWrite(this, sessionId, true);
      }
    };
    router.setSessionPromptContext(async (input) => {
      const skills = await this.bots.chatSkillContext(input);
      const worktree = sessionWorktreeInstructions(store, input.taskId, input.cwd);
      return { prompt: [worktree, skills?.prompt].filter(Boolean).join("\n\n"), unavailable: skills?.unavailable ?? [] };
    });
    router.setBotContextResolver((sessionId) => this.bots.botTurnContext(sessionId));
    router.setMessageContext({
      task: (id) => this.sharedContext.taskContext(id),
      session: (id) => this.sharedContext.sessionContext(id),
      goal: (id) => this.sharedContext.goalContext(id),
      startup: (id) => this.originalTaskContext(id),
      validate: (sessionId, itemId) => {
        const item = this.store.getItem(itemId);
        if (!item || item.sessionId !== sessionId) return false;
        this.sessions.inbox.checkSource(item);
        return this.sharedContext.validateMessage(sessionId, itemId);
      },
      checkStart: (taskId, freeze, sessionId) => {
        if (sessionId) this.relays.assertSessionReady(sessionId);
        this.sharedContext.assertStartable(taskId, freeze, sessionId);
      },
      defer: (sessionId, text, images, options) => this.sessions.deferMessage(sessionId, text, images, options),
    });
    const markDelivered = (id: Id, text: string) => this.sharedContext.markDelivered(id, text);
    const participate = (id: Id) => this.bots.recordParticipation(id);
    const forward = (event: HostEvent) => this.emit("event", event);
    const log = (line: string) => this.log(line);
    router.on("message-delivered", markDelivered);
    router.on("message-delivered", participate);
    router.on("event", forward);
    router.on("log", log);
    this.lifecycle.onStop(() => {
      router.off("message-delivered", markDelivered);
      router.off("message-delivered", participate);
      router.off("event", forward);
      router.off("log", log);
    });
    this.lifecycle.onStop(() => this.ordersPlatform?.poller.shutdown());
    this.lifecycle.onStop(() => this.devices.stop());
    this.lifecycle.onStop(() => this.mcp.stop());
    this.lifecycle.onStop(() => this.checks.shutdown());
    this.lifecycle.onStop(() => this.tasks.stopColumns());
    this.lifecycle.onStop(this.config.watchClaudeAccounts());
    this.tasks.latestDelivery = (id) => this.orchestration.results(id).at(-1);
    if (this.editorQueue && this.unity) {
      const reviews = this.unity.reviews;
      this.worktrees.reviewCheckouts = () => reviews.worktreeCheckouts();
      this.editorQueue.version = path => testTreeSnapshot(path, unitySnapshotInputs)?.version;
      this.editorQueue.baseline = (path, files) => testTreeSnapshot(path, unitySnapshotInputs, files)?.version;
      this.registerResourceQueue(this.editorQueue);
    }
    this.bots.currentWorkAccepted = (task, result, tasks) => this.orchestration.acceptedInTree(task, result, result.id, tasks);
    this.sessions.leadDigest = (session) => this.orchestration.leadDigest(session);
    this.tasks.ensureStructure();
    this.lifecycle.onStop(() => this.pendingWorkflows.drain());
    this.lifecycle.onStop(() => this.sessions.inbox.stop());
    this.lifecycle.onStop(() => router.beginShutdown());
    if (!options.deferWorkflows) this.startWorkflows();
  }

  registerResourceQueue(queue: import("./features/verification/resource-queue.js").ResourceEndpoint): void {
    if (this.lifecycle.stopped) throw new HostError("conflict", "工作台正在关闭。");
    const keys = [queue.policy.queueKey, queue.policy.recoveryKey].filter(Boolean);
    if (!queue.provider || !queue.wakePrefix || new Set(keys).size !== keys.length || this.tasks.resourceQueues.some(other =>
      other.provider === queue.provider || other.wakePrefix.startsWith(queue.wakePrefix) || queue.wakePrefix.startsWith(other.wakePrefix) ||
      keys.includes(other.policy.queueKey) || keys.includes(other.policy.recoveryKey) || queue.policy.legacyReceipts && other.policy.legacyReceipts)) {
      throw new HostError("conflict", "重复的资源队列或存储标识。");
    }
    queue.basis = id => {
      const manager = this.store.getTask(id)?.managerTaskId;
      return JSON.stringify([this.sharedContext.binding(id), this.sharedContext.prerequisites(id), manager && this.botLeads.currentTerm(manager)?.termId]);
    };
    if (queue.policy.guide) registerGuide(this.store, queue.provider, queue.policy.guide);
    queue.version ??= testTreeVersion;
    this.tasks.resourceQueues.push(queue);
    this.lifecycle.onStop(() => queue.stop?.());
    if (this.workflowsStarted) queue.watch();
  }

  startWorkflows(): void {
    if (this.lifecycle.stopped) throw new HostError("conflict", "工作台正在关闭。");
    if (this.workflowsStarted) return;
    this.workflowsStarted = true;
    this.lifecycle.onStop(() => this.taskPlans.stop());
    this.lifecycle.onStop(() => this.botLeads.stop());
    this.lifecycle.onStop(() => this.orchestration.recovery.stop());
    this.lifecycle.onStop(() => this.worktrees.shutdown());
    this.lifecycle.onStop(() => this.unity?.reviews.stop());
    this.lifecycle.onStop(() => this.ordersPlatform?.planeBots.stopRecoveryRetries());
    this.botLeads.repairLegacyTrees();
    this.relays.prepareInbox();
    this.sharedContext.watch();
    this.orchestration.prepareInbox();
    if (this.ordersPlatform) this.collab.canAskPlaneRequester = (decision) => this.teamTasks.planeQuestions.canAskRequester(decision);
    this.sessions.inbox.canAutoDispatch = (id) => {
      if (this.store.getKv(SESSION_WORKTREE_SWITCH_PREFIX + id)) return false;
      if (!this.relays.canAutoDispatch(id)) return false;
      if (this.platformUnavailable(null, id)) return false;
      try { this.botLeads.assertTurn(id); return this.ordersPlatform?.planeQuestions.canAutoDispatch(id) ?? true; }
      catch { return false; }
    };
    this.sessions.inbox.validateProducerMessage = (item) => {
      if (!this.hasTeamPlatform) {
        assertLocalMessage(item);
        if (isOrderSession(this.store, item.sessionId)) throw new HostError("read_only", "当前工作台未装配团队工单。");
      }
      if (!this.unity && item.type === "user" && ["i-unity-editor-slot-", "plane-unity-notice:", "plane-unity-repair-paths:"].some(prefix => item.id.startsWith(prefix))) {
        throw new HostError("read_only", "当前工作台未装配 Unity 编辑器。");
      }
      this.chatPlatform?.groupSessions.validate(item);
      this.bots.validatePeerMessage(item);
      this.orchestration.validateMessage(item);
      this.ordersPlatform?.planeBots.validateContinuation(item);
      for (const queue of this.tasks.resourceQueues) queue.validateMessage(item);
      this.relays.validateMessage(item);
    };
    this.sessions.watchReports();
    this.duty.botJob = this.bots.dutyJob();
    this.bots.recover();
    this.collab.watchAnswers();
    this.canvasReview.returns.watch();
    this.tasks.watchColumns();
    this.botLeads.watch();
    this.orchestration.watch();
    this.worktrees.resumeRemovals();
    this.worktrees.startAutoCleanup();
    this.unity?.reviews.resume();
    this.ordersPlatform?.planeBots.watch();
    this.ordersPlatform?.planeQuestions.watch();
    for (const queue of this.tasks.resourceQueues) queue.watch();
    this.ordersPlatform?.loadReplies();
    this.ordersPlatform?.planeAutoIntake.watch();
    this.taskPlans.watch();
    this.relays.watch();
    this.tasks.recoverColumns();
  }

  private wireTaskWorkflow(router: RuntimeRouter): void {
    const currentTerm = (id: Id) => this.botLeads.currentTerm(id);
    const assertManagementSession: typeof this.botLeads.assertManagementSession = (id, expected) => this.botLeads.assertManagementSession(id, expected);
    for (const feature of [this.taskPlans, this.orchestration, this.canvases, this.sharedContext]) {
      feature.currentTerm = currentTerm;
      feature.assertManagementSession = assertManagementSession;
    }
    this.orchestration.projectBotLead = (id) => {
      const task = this.store.getTask(id);
      return task ? this.botLeads.projectTask(task).botLead ?? null : null;
    };
    this.orchestration.verifyWorktrees = (task, session, input) => this.taskPlans.verifyWorktrees(task, session, input);
    this.orchestration.checkResourceRun = (taskId, sessionId, provider, runId, binding) => {
      const queue = this.tasks.resourceQueues.find(q => provider ? q.provider === provider : q.policy.legacyReceipts);
      if (!queue) throw new HostError("conflict", "找不到该回执对应的验证工具，请重新验证。");
      const receipt = queue.checkReceipt(taskId, sessionId, runId, binding?.entry);
      if (binding && receipt.run.sameDisplayReason && receipt.run.sameDisplayReason !== binding.sameDisplayReason)
        throw new HostError("conflict", "同显依据与本轮预期不符。");
      if (binding && JSON.stringify(binding.samples) !== JSON.stringify(receipt.run.samples)) {
        throw new HostError("conflict", "绑定样本与工具回报不一致。请在回报通过时记录同一组输入、预期和实际显示。");
      }
      return { project: receipt.project, version: receipt.run.version!, method: receipt.method, ...receipt.scope };
    };
    this.orchestration.currentTestVersion = (path, provider) => provider ?
      this.tasks.resourceQueues.find(q => q.provider === provider)?.version?.(path) : testTreeSnapshot(path, this.unity ? unitySnapshotInputs : undefined)?.version;
    this.orchestration.currentTestSnapshot = path => testTreeSnapshot(path, this.unity ? unitySnapshotInputs : undefined);
    this.orchestration.assertPlaneEvidence = (worktrees, exact) => this.taskPlans.worktrees.assertPlaneEvidence(worktrees, exact);
    this.orchestration.captureSharedPlaneDelivery = (row) => this.taskPlans.worktrees.captureSharedDelivery(row);
    this.orchestration.assertLeadTreeEvidence = (task, worktrees) => this.taskPlans.worktrees.assertLeadTreeEvidence(task, worktrees);
    if (this.ordersPlatform) this.orchestration.queuePlaneReturn = (taskId, resultId) => this.teamTasks.planeBots.queueEngineeringReturn(taskId, resultId);
    this.orchestration.receivedBotReply = (sessionId, requestId) => this.bots.receivedReply(sessionId, requestId);
    this.orchestration.lessonsAccepted = (task, result) => this.bots.acceptedLessons(task, result);
    this.orchestration.deliveryFiled = (task, result) => this.outcomes.captureDelivery(task, result);
    this.orchestration.deliveryReviewed = (task, result) => this.bots.stats.record(task, result);
    this.orchestration.continuations = taskId => this.bots.work.afterAcceptancePreview(taskId);
    this.orchestration.validateChecker = task => this.taskPlans.validateChecker(task);
    if (this.ordersPlatform) {
      this.teamTasks.planeBots.reclaimExecution = (scope, result, eligible) => this.taskPlans.worktrees.reclaimPlaneExecution(new WorkOrder(this.store, scope), result, eligible);
      this.teamTasks.planeBots.restoreExecution = (scope, result) => this.taskPlans.worktrees.restorePlaneExecution(new WorkOrder(this.store, scope), result);
      this.topics.restorePlaneWorktrees = (topicId) => this.teamTasks.planeBots.restoreTopicWorktrees(topicId);
      this.data.retainedWorktreeTasks = (topicId) => this.teamTasks.planeBots.retainedWorktreeTasks(topicId);
      this.worktrees.orderReclamation = id => {
        if (this.platformUnavailable(id)) return;
        const job = this.teamTasks.planeBots.worktreeReclamation(id);
        return job && { order: new WorkOrder(this.store, job.scope), result: job.result, eligible: job.eligible, reclaimAt: job.reclaimAt };
      };
      this.taskPlans.workerItemIndex = (id, root) => this.teamTasks.workerItemIndex(id, root);
    }
    this.taskPlans.appointPlannedLead = (task, bot, plan, key, run) => this.botLeads.appointPlannedLead(task, bot, plan, key, run);
    this.taskPlans.startupContext = (id) => this.originalTaskContext(id);
    this.botLeads.openingRoleCard = (task, term) => botLeadRoleCardFor(this, task, term);
    if (this.chatPlatform) this.botLeads.holders.assignmentApproved = (key, taskId, botId) => this.gorilla.assignmentApproved(key, taskId, botId);
    this.observe((event) => {
      this.dispatchTiming.observe(event);
      this.checks.observe(event);
      this.releasePlans.observe(event);
      if (event.type === "session.upserted") {
        this.worktrees.noteArchivedSession(event.session);
        if (event.session.archivedAt) void this.worktrees.runAutoCleanup("completed").catch(() => {});
      }
      if (event.type === "task.upserted" && (event.task.archivedAt || event.task.column === "done")) {
        void this.worktrees.runAutoCleanup("completed").catch(() => {});
      }
      if (event.type === "data.purged" && (event.sessionIds.length || event.taskIds.length)) {
        void this.worktrees.runAutoCleanup("session-deleted").catch(() => {});
      }
      if (event.type === "item.updated" && event.item.type === "background" && event.item.endedAt) {
        const session = this.store.getSession(event.item.sessionId);
        if (session) this.worktrees.noteArchivedSession(session, event.item.endedAt);
      }
    });
    this.tasks.leadHandoffsUnblocked = () => { void this.botLeads.flush(); };
    this.tasks.pendingProfileId = (taskId) => this.taskPlans.pendingProfileId(taskId);
    this.tasks.prepareWorktree = (taskId, beforeAllocate) => this.taskPlans.worktrees.prepare(taskId, beforeAllocate);
    this.tasks.startLeadTree = (rootId, useTree, baseCommit) => this.taskPlans.worktrees.startLeadTree(rootId, useTree, baseCommit);
    this.tasks.moveLeadHome = (rootId) => this.taskPlans.worktrees.moveLeadHome(rootId);
    router.checkTaskWorktree = (taskId, cwd, work) => {
      this.worktrees.assertAvailable(cwd);
      this.taskPlans.worktrees.assertStartable(taskId, cwd ?? "", work);
    };
    this.taskPlans.releaseReady = id => this.releasePlans.canStart(id);
    this.orchestration.releaseSubmission = result => this.releasePlans.submitting(result);
    this.orchestration.releaseAcceptance = result => this.releasePlans.accepting(result);
    router.reserveLeadWrite = (session, itemId) => reserveAutomaticLeadWrite(this, session, itemId);
    router.checkTaskDependencies = (taskId, purpose, sessionId, confirmed) => {
      if (sessionId && (purpose === "work" || purpose === "reopen") && this.store.getTask(taskId)?.lead) checkManualLeadWrite(this, sessionId);
      if (purpose === "work" || purpose === "reopen") this.releasePlans.checkWork(taskId);
      this.taskPlans.assertDependencyExecution(taskId, purpose, sessionId, confirmed);
    };
    this.releasePlans.observe();
    this.checks.recover();
  }

  /** The common space: where tasks without a project, the scheduler and topic sessions without a project run. */
  commonWorkspace(): Workspace {
    const ws = this.store.listWorkspaces().find(isCommon);
    if (!ws) throw new HostError("internal", "the common space is missing");
    return ws;
  }

  snapshot(): StateSnapshot {
    const sessions = this.store.listSessions();
    return {
      workspaces: this.store.listWorkspaces(),
      topics: this.store.listTopics(),
      tasks: this.botLeads.projectTasks(this.sharedContext.projectTasks(this.taskPlans.projectPendingModels(this.store.listTasks()), sessions)),
      sessions,
      profiles: this.allProfiles(),
      eventSeq: this.store.lastEventSeq(),
    };
  }

  /** Every profile the windows know: this computer's, and (hidden) the models of copies of remote tasks, for their names. */
  allProfiles(): ModelProfile[] {
    return [...this.profiles];
  }

  optionalWorkspace(value: unknown): Id | null {
    if (value === undefined || value === null || value === "") return null;
    if (typeof value !== "string" || !this.store.getWorkspace(value)) throw new HostError("bad_request", `workspace ${String(value)} not found`);
    return value;
  }

  /** A model the person can pick, by its id, name or model id (what an agent may say: amo_whoami lists them). */
  profileByRef(ref: string): ModelProfile {
    const low = ref.toLowerCase();
    const p = this.profiles.find((x) => !x.hidden && (x.id === ref || x.label.toLowerCase() === low || x.model?.toLowerCase() === low));
    if (!p) throw new HostError("bad_request", `model ${ref} not found; choose one of: ${this.profiles.filter((x) => !x.hidden).map((x) => x.label).join(", ")}`);
    return p;
  }

  requireProfile(id: Id): ModelProfile {
    const p = this.profiles.find((x) => x.id === id);
    if (!p) throw new HostError("bad_request", `unknown model profile ${id}`);
    return p;
  }

  requireWorkspace(id: Id): Workspace {
    return requireWorkspace(this.store, id);
  }

  requireLiveWorkspace(id: Id): Workspace {
    return requireLiveWorkspace(this.store, id);
  }

  requireTask(id: Id): Task {
    const t = this.store.getTask(id);
    if (!t) throw new HostError("not_found", `task ${id} not found`);
    return t;
  }

  requireTopic(id: Id): Topic {
    const t = this.store.getTopic(id);
    if (!t) throw new HostError("not_found", `topic ${id} not found`);
    return t;
  }

  requireLiveTopic(id: Id): Topic {
    const t = this.requireTopic(id);
    if (t.archivedAt) throw new HostError("read_only", `topic ${t.title} is archived`);
    return t;
  }

  requireSession(id: Id): Session {
    const s = this.store.getSession(id);
    if (!s) throw new HostError("not_found", `session ${id} not found`);
    return s;
  }

  /** A line for host.log (host-process writes them). */
  log(line: string): void {
    this.emit("log", line);
  }

  async wrap<T>(fn: () => Promise<T>, fallback: HostErrorCode = "runtime_error"): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof HostError) throw err;
      const e = err as { code?: string; message?: string };
      // Runtimes mark the errors that are the caller's (a command Studio refuses, a background command not found).
      const code: HostErrorCode = e.code === "read_only" || e.code === "bad_request" || e.code === "not_found" ? e.code : fallback;
      throw new HostError(code, e.message ?? String(err));
    }
  }

  /** Synchronous feature changes and their window notifications share one durable commit boundary. */
  transaction<T>(fn: () => T): T {
    if (this.transactionEvents) return fn();
    const events: HostEvent[] = [];
    this.transactionEvents = events;
    let result: T;
    try { result = this.store.transaction(fn); }
    finally { this.transactionEvents = null; }
    for (const event of events) this.emit("event", event);
    return result;
  }

  publish(event: HostEventInput): HostEvent {
    if (event.type === "task.upserted") event = { ...event, task: this.botLeads.projectTask(this.sharedContext.projectTask(this.taskPlans.projectPendingModel(event.task))) };
    const persisted = this.store.appendEvent(event);
    if (this.transactionEvents) this.transactionEvents.push(persisted);
    else this.emit("event", persisted);
    return persisted;
  }

  /** A failure outside any request (bin.ts catches it and keeps running): the windows show it once. */
  reportError(err: unknown): void {
    const message = (err instanceof Error ? err.message : String(err)).split(/\r?\n/)[0]!.slice(0, 300);
    try {
      this.publish({ type: "host.error", message });
    } catch {
      // The store itself failed: the log has it.
    }
  }
}

// FeatureName (core/feature.ts) names exactly the features above: a new one must be added there so others can declare it.
type FeatureFields = { [K in keyof HostService]-?: HostService[K] extends WorkspaceFeature ? K : never }[keyof HostService];
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const featureNamesListed: Same<FeatureFields, FeatureName> = true;
void featureNamesListed;
