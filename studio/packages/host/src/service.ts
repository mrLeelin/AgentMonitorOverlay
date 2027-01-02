import type { RetentionSchedule } from "./core/retention-schedule.js";
import { hostModules, installModules, moduleRetention, ModuleAccess, type ModuleHooks, type TeamTasksFeature, type GorillaFeature, type UnityEditorSlots, type UnityVerification } from "./host-modules.js";
import { EventEmitter } from "node:events";
import type { HostErrorCode, HostEvent, Id, ModelProfile, Session, StateSnapshot, Task, Topic, Workspace } from "@amo-studio/protocol";
import { isCommon, type StudioModules } from "@amo-studio/protocol";
import type { HostEventInput, Store } from "./store/store.js";
import { initializeOwnerPolicy, preserveLegacyModelLimits } from "./store/execution-policy.js";
import type { SessionRuntimeApi } from "./runtime/runtime.js";
import type { HostOptions } from "./core/options.js";
import { DshFeature } from "./features/dsh/service.js";
import { ProjectsFeature } from "./features/projects/service.js";
import { ConfigFeature } from "./features/config/service.js";
import { routingGroupSignature } from "./features/config/routing-resolve.js";
import { ClaudeAccountsFeature } from "./features/claudeaccounts/service.js";
import { TasksFeature } from "./features/tasks/service.js";
import { TopicsFeature } from "./features/topics/service.js";
import { SessionsFeature } from "./features/sessions/service.js";
import { continueGroupWork, followUp, groupJobFacts, recognizeGroupDelivery, validGroupRevision, validateFollowUp } from "./features/responsibility/follow-up.js";
import { PlanReviews } from "./features/sessions/plan-reviews.js";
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
import { ResponsibilitySnapshot } from "./features/responsibility/service.js";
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
import { registerGuide } from "./core/verification-guides.js";
import { testTreeVersion } from "./features/checkout/snapshot.js";
import { assertSnapshotHead, prepareSnapshot } from "./features/checkout/prepare-snapshot.js";
import { checkManualLeadWrite, reserveAutomaticLeadWrite } from "./features/taskfiles/lead-patch-scope.js";
import { taskFileActions } from "./features/taskfiles/actions.js";
import { RelaysFeature } from "./features/relays/service.js";
import { DutyFeature } from "./features/duty/service.js";
import { BotsFeature } from "./features/bots/service.js";
import { BotLeadsFeature } from "./features/botleads/service.js";
import { GroupWork } from "./features/botleads/group-work.js";
import { botLeadRoleCardFor } from "./features/guide/role.js";
import { OrchestrationFeature } from "./features/orchestration/service.js";
import { SharedContextFeature } from "./features/sharedcontext/service.js";
import { ChatFilesFeature } from "./features/chatfiles/service.js";
import { CliFeature } from "./features/cli/service.js";
import { DataFeature } from "./features/datamgmt/service.js";
import { WorktreesFeature } from "./features/worktrees/service.js";
import { startSparseOperations } from "./features/checkout/sparse-operations.js";
import { sessionWorktreeInstructions } from "./features/checkout/registry.js";
import { SESSION_WORKTREE_SWITCH_PREFIX } from "./store/kv-keys.js";
import { StatsFeature } from "./features/stats/service.js";
import { InternalPluginManager } from "./plugins/manager.js";
import { ExternalPluginManager } from "./plugins/external/manager.js";
import { bindPluginManager } from "./plugins/ports.js";
import { ChannelsFeature } from "./features/channels/service.js";
import { MaintenanceFeature } from "./features/maintenance/service.js";
import { DevicesFeature } from "./features/devices/service.js";
import { ArchivedRuntime } from "./runtime/archived.js";
import { RuntimeRouter } from "./host-router.js";
import { HostLifecycle, PendingWork, StopOnce, stopInOrder } from "./core/lifecycle.js";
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
  routingGroupSignature(task: Task | null | undefined) { return routingGroupSignature(this.store, task); }
  /** Claude 多账号 (2026-11-03): the Claude subscription's accounts, signing in and switching. */
  readonly claudeAccounts: ClaudeAccountsFeature = new ClaudeAccountsFeature(this);
  readonly tasks: TasksFeature = new TasksFeature(this, async ({ sessionId, text, images, ...options }) => {
    await this.sessions.sendMessage(sessionId, text, images, [], options);
  });
  readonly topics: TopicsFeature = new TopicsFeature(this);
  readonly sessions: SessionsFeature = new SessionsFeature(this, (from, to, text) => {
    this.collab.sendMail(from, { kind: "session", sessionId: to }, text);
  });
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
  readonly taskFiles = taskFileActions(this);
  private readonly integrations = new ModuleAccess(this);
  readonly orchestration: OrchestrationFeature = new OrchestrationFeature(this, this.integrations.delivery);
  readonly planReviews: PlanReviews;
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
  readonly configuredModules: StudioModules;
  get modules(): StudioModules {
    const selected = this.configuredModules;
    if (!this.internalPlugins) return selected;
    const unity = this.internalPlugins.enabled("unity"), teamPlatform = this.internalPlugins.enabled("gorilla");
    return selected.unity === unity && selected.teamPlatform === teamPlatform ? selected : Object.freeze({ ...selected, unity, teamPlatform });
  }
  readonly internalPlugins: InternalPluginManager;
  readonly externalPlugins: ExternalPluginManager;
  private readonly hooks: readonly ModuleHooks[];
  readonly retention: RetentionSchedule;
  get modulesBusy() { return this.externalPlugins.busy || this.hooks.some(module => module.keepsHostAlive?.()); }
  get hasTeamPlatform() { return this.integrations.hasTeamPlatform; }
  get gorilla(): GorillaFeature { return this.integrations.gorilla; }
  get teamTasks(): TeamTasksFeature { return this.integrations.teamTasks; }
  get unity(): UnityVerification | undefined { return this.integrations.unity; }
  get editorSlots(): UnityEditorSlots { return this.integrations.editorSlots; }
  originalTaskContext(id: Id): string { return this.integrations.originalTaskContext(id); }
  /** 值守 (2026-10-31): items that start a session, run a command or one of Studio's jobs at set times. */
  readonly duty: DutyFeature = new DutyFeature(this);
  readonly bots: BotsFeature = new BotsFeature(this);
  readonly outcomes: Outcomes = new Outcomes(this);
  readonly outcomeLibrary: OutcomeLibrary = new OutcomeLibrary(this);
  readonly practices: BotPractices = new BotPractices(this);
  readonly checks: BotChecks = new BotChecks(this);
  readonly releasePlans: ReleasePlans = new ReleasePlans(this);
  collaborationChain(taskId: Id) {
    return new ResponsibilitySnapshot(this).view("task", taskId).chains.find(chain => chain.nodes.some(node => node.id === taskId));
  }
  readonly botLeads: BotLeadsFeature = new BotLeadsFeature(this);
  /** The runtimes of this computer, plus "remote" for copies of tasks paired devices granted it (远程 step 2). */
  readonly runtime: SessionRuntimeApi;

  platformUnavailable(taskId?: Id | null, sessionId?: Id) { return this.integrations.platformUnavailable(taskId, sessionId); }
  assertPlatformAvailable(taskId?: Id | null, sessionId?: Id) { this.integrations.assertPlatformAvailable(taskId, sessionId); }
  teamTasksEnabled() { return this.integrations.teamTasksEnabled(); }
  requireTeamTasks() { this.integrations.requireTeamTasks(); }

  private workflowsStarted = false;

  observe(listener: (event: HostEvent) => void) {
    this.lifecycle.onStop(() => { this.off("event", listener); });
    this.on("event", listener);
  }

  connectPlatform(): void {
    for (const module of this.hooks) module.connect?.(this.lifecycle);
  }

  startBackground(): void {
    this.lifecycle.start("duty", () => this.duty.start(), () => this.duty.stop());
    this.lifecycle.start("topic-memory", () => this.topicMemory.start(), () => this.topicMemory.stop());
  }

  startMaintenance(): void {
    this.lifecycle.start("data", () => this.data.start(() => this.bots.chatRetention.sweep()), () => this.data.stop());
    for (const module of this.hooks) module.maintain?.(this.lifecycle);
    this.lifecycle.start("retention", () => this.retention.start());
  }

  private readonly ending = new StopOnce();
  stopWorkflows(): Promise<void> {
    return this.ending.run(() => stopInOrder(() => this.lifecycle.stop(), () => this.runtime.detachObservers?.()));
  }

  constructor(
    readonly store: Store,
    runtime: SessionRuntimeApi,
    readonly profiles: readonly ModelProfile[],
    readonly options: HostOptions = {},
  ) {
    super();
    preserveLegacyModelLimits(store);
    initializeOwnerPolicy(store);
    // Feature watchers are permanent observers of this one Host (now more than EventEmitter's default ten).
    this.setMaxListeners(20);
    // Old session records remain readable but cannot start work on another machine.
    const router = runtime instanceof RuntimeRouter ? runtime : RuntimeRouter.around(store, runtime);
    router.register("remote", new ArchivedRuntime());
    this.runtime = router;
    this.planReviews = new PlanReviews(store, this.sessions.inbox,
      id => this.orchestration.teamSession(id), (task, bot) => this.bots.work.planReviewer(task, bot));
    this.configuredModules = hostModules(options);
    this.internalPlugins = new InternalPluginManager({
      store, modules: this.configuredModules,
      changed: () => { if (!this.stopping) this.publish({ type: "settings.updated", settings: this.config.settings() }); },
      refresh: pluginId => { if (!this.stopping) this.publish({ type: "plugin.refresh", pluginId }); },
      subscribe: listener => {
        this.on("event", listener);
        return () => { this.off("event", listener); };
      },
    });
    const unbind = bindPluginManager(store, this.internalPlugins);
    const refreshDuty = () => this.duty.changed();
    // Windows disk operations already hold manager.work() through their final read-back.
    this.internalPlugins.attach("refs-drive", { drain() {} });
    this.internalPlugins.attach("memory", { pause: refreshDuty, resume: refreshDuty });
    this.internalPlugins.attach("remote", { pause: () => this.devices.stop() });
    this.internalPlugins.attach("automation", {
      pause: () => { this.checks.pause(); refreshDuty(); },
      resume: () => { this.checks.resume(); refreshDuty(); },
    });
    this.lifecycle.onStop(unbind);
    this.hooks = installModules(this, this.integrations.installed);
    this.retention = moduleRetention(this, this.integrations.installed);
    this.lifecycle.onStop(() => this.retention.stop());
    this.config.internalPlugins = () => this.internalPlugins.list();
    this.config.orderVerification = {
      pending: () => !!this.unity?.reviews.hasPendingOrders(),
      resume: () => this.unity?.reviews.resume(),
    };
    this.lifecycle.onStop(() => this.internalPlugins.stop());
    this.externalPlugins = new ExternalPluginManager({
      store,
      changed: () => { if (!this.stopping) this.publish({ type: "settings.updated", settings: this.config.settings() }); },
      signal: event => { if (!this.stopping) this.publish(event); },
      createTodo: async (workspaceId, title) => (await this.tasks.createTask({ workspaceId, title, column: "todo" })).task.id,
    });
    this.config.externalPlugins = () => this.externalPlugins.list();
    const dispatchPluginEvent = (event: HostEvent) => this.externalPlugins.onEvent(event);
    this.on("event", dispatchPluginEvent);
    this.lifecycle.onStop(() => {
      this.off("event", dispatchPluginEvent);
      return this.externalPlugins.stop();
    });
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
      const worktree = sessionWorktreeInstructions(store, input.taskId, input.cwd, !!input.managedPeer);
      return { prompt: [worktree, skills?.prompt].filter(Boolean).join("\n\n"), unavailable: skills?.unavailable ?? [] };
    });
    router.setBotContextResolver((sessionId, itemIds, directText) => this.bots.botTurnContext(sessionId, itemIds, directText));
    router.setMessageContext({
      task: (id) => this.sharedContext.taskContext(id),
      session: (id) => this.sharedContext.sessionContext(id),
      goal: (id) => this.sharedContext.goalContext(id),
      startup: (id) => this.originalTaskContext(id),
      consumed: item => this.sessions.inbox.acknowledgeRole(item),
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
    for (const module of this.hooks) if (module.stop) this.lifecycle.onStop(() => module.stop?.());
    this.lifecycle.onStop(() => this.devices.stop());
    this.lifecycle.onStop(() => this.mcp.stop());
    this.lifecycle.onStop(() => this.checks.shutdown());
    this.lifecycle.onStop(() => this.tasks.stopColumns());
    this.lifecycle.onStop(this.config.watchClaudeAccounts());
    this.tasks.latestDelivery = (id) => this.orchestration.results(id).at(-1);
    this.tasks.hasPendingCollaboration = (id) => this.releasePlans.hasPendingWork(id);
    for (const module of this.hooks) module.register();
    this.bots.currentWorkAccepted = (task, result, tasks) => this.orchestration.acceptedInTree(task, result, result.id, tasks);
    this.bots.startGroupWork = job => new GroupWork(this,job.groupId).startAutomatic(job);
    this.bots.operations.checkout=(task,session)=>{
      const cwd=this.taskPlans.worktrees.collaborationCwd(task,session);
      this.worktrees.assertAvailable(cwd);
      return cwd;
    };
    this.devices.groupWork = (id,check) => new GroupWork(this,id,undefined,check);
    this.bots.deviceInput = (binding,id,session) => this.devices.botInput(binding,id,session);
    this.bots.deviceRoleChanged = id => this.devices.roleChanged(id);
    this.orchestration.canSendDeviceReturn = (taskId,resultId,origin) => this.devices.canSendReturn(taskId,resultId,origin);
    this.bots.continueGroupWork = job => continueGroupWork(this,job);
    this.bots.chatRevisionTarget = (taskId,resultId)=>this.orchestration.chatRevisionTarget(taskId,resultId);
    this.bots.recognizeDelivery = (taskId,resultId,revision,record)=>this.orchestration.recognizeDelivery(taskId,resultId,revision,record);
    this.bots.recognizeGroupDelivery = job=>recognizeGroupDelivery(this,job);
    this.bots.requestChatRevision = (taskId,resultId,revision,text,images,record)=>
      this.orchestration.requestChatRevision(taskId,resultId,revision,text,images,{record});
    this.orchestration.validGroupRevision=(source,taskId,session)=>validGroupRevision(this,source,taskId,session);
    this.bots.groupJobFacts = (groupId,workspaceId,posts) => groupJobFacts(this,groupId,workspaceId,posts);
    this.bots.groupAssignmentOptions = (groupId,workspaceId) => new GroupWork(this,groupId).assignmentOptions(workspaceId);
    this.bots.sendTaskReply = (id,work,source) => followUp(this,"bot",id,{...work,reopen:false},source);
    this.bots.reopenPersonalWork = async (id,sessionId,taskId,resultId,operationId,text,reserve)=>{
      const chain=new ResponsibilitySnapshot(this).view("bot",id).chains.find(c=>c.rootId===taskId);
      if (chain?.contact.kind!=="bot" || chain.contact.id!==id || chain.contact.sessionId!==sessionId ||
          !chain.followUp?.reopen || chain.outcome?.id!==resultId) throw new HostError("conflict","原会话或交付版本已变化，未重新开工。");
      return followUp(this,"bot",id,{rootId:taskId,revision:chain.followUp.revision,reopen:true,operationId,text},undefined,reserve);
    };
    this.bots.personalWorkRoute = (id,sessionId,taskId) => {
      const chain=new ResponsibilitySnapshot(this).view("bot",id).chains.find(c=>c.rootId===taskId);
      if (chain?.contact.kind==="bot" && chain.contact.sessionId===sessionId && chain.followUp && !chain.followUp.reopen)
        return chain.followUp;
    };
    this.sessions.leadDigest = (session) => this.orchestration.leadDigest(session);
    this.tasks.ensureStructure();
    startSparseOperations(this.store);
    this.lifecycle.onStop(() => {
      this.taskPlans.worktrees.stopAccepting();
      return this.worktrees.shutdown();
    });
    this.lifecycle.onStop(() => this.pendingWorkflows.drain());
    this.lifecycle.onStop(() => this.bots.stopCoordinations());
    this.lifecycle.onStop(() => this.sessions.inbox.stop());
    this.lifecycle.onStop(() => this.sessions.peerWaits.stop());
    this.lifecycle.onStop(() => router.beginShutdown());
    if (!options.deferWorkflows) this.startWorkflows();
  }

  private readonly registeredQueues = new Set<import("./core/resource-endpoint.js").ResourceEndpoint>();
  registerResourceQueue(queue: import("./core/resource-endpoint.js").ResourceEndpoint, active = true) {
    if (this.lifecycle.stopped) throw new HostError("conflict", "工作台正在关闭。");
    const keys = [queue.policy.queueKey, queue.policy.recoveryKey].filter(Boolean);
    if (!queue.provider || !queue.wakePrefix || new Set(keys).size !== keys.length || [...this.registeredQueues].some(other =>
      other.provider === queue.provider || other.wakePrefix.startsWith(queue.wakePrefix) || queue.wakePrefix.startsWith(other.wakePrefix) ||
      keys.includes(other.policy.queueKey) || keys.includes(other.policy.recoveryKey) || queue.policy.legacyReceipts && other.policy.legacyReceipts)) {
      throw new HostError("conflict", "重复的资源队列或存储标识。");
    }
    queue.basis = id => {
      const manager = this.store.getTask(id)?.managerTaskId;
      return JSON.stringify([this.sharedContext.binding(id), this.sharedContext.prerequisites(id), manager && this.botLeads.currentTerm(manager)?.termId]);
    };
    queue.version ??= testTreeVersion;
    this.registeredQueues.add(queue);
    let detachGuide: (() => void) | undefined;
    const detach = () => {
      detachGuide?.();
      const index = this.tasks.resourceQueues.indexOf(queue);
      if (index >= 0) this.tasks.resourceQueues.splice(index, 1);
    };
    const attach = () => {
      if (this.lifecycle.stopped) throw new HostError("conflict", "工作台正在关闭。");
      if (this.tasks.resourceQueues.includes(queue)) return;
      if (queue.policy.guide) detachGuide = registerGuide(this.store, queue.provider, queue.policy.guide);
      this.tasks.resourceQueues.push(queue);
      if (this.workflowsStarted) queue.watch();
    };
    this.lifecycle.onStop(() => { detachGuide?.(); return queue.stop?.(); });
    if (active) attach();
    return { attach, detach };
  }

  startWorkflows(): void {
    if (this.lifecycle.stopped) throw new HostError("conflict", "工作台正在关闭。");
    if (this.workflowsStarted) return;
    this.workflowsStarted = true;
    this.lifecycle.onStop(() => this.taskPlans.stop());
    this.lifecycle.onStop(() => this.botLeads.stop());
    this.lifecycle.onStop(() => this.orchestration.recovery.stop());
    this.lifecycle.onStop(() => this.orchestration.workerWatch.stop());
    for (const module of this.hooks) module.prepare?.(this.lifecycle);
    this.botLeads.repairLegacyTrees();
    this.relays.prepareInbox();
    this.sharedContext.watch();
    this.orchestration.prepareInbox();
    this.sessions.inbox.canAutoDispatch = (id) => {
      if (this.store.getKv(SESSION_WORKTREE_SWITCH_PREFIX + id)) return false;
      if (!this.relays.canAutoDispatch(id)) return false;
      if (this.platformUnavailable(null, id)) return false;
      try { this.botLeads.assertTurn(id); return this.integrations.canAutoDispatch(id); }
      catch { return false; }
    };
    this.sessions.inbox.workerProgress = (item, decision) => this.orchestration.workerProgress(item, decision);
    this.sessions.inbox.validateProducerMessage = (item) => {
      this.devices.validateQueued(item);
      if (item.id.startsWith("gorilla-continue:")) this.gorilla.validateContinuation(item);
      validateFollowUp(this, item);
      this.releasePlans.validateProducerMessage(item);
      this.bots.completion.validate(item);
      this.planReviews.validate(item);
      this.integrations.validateProducer(item);
      this.bots.validatePeerMessage(item);
      this.orchestration.validateMessage(item);
      this.integrations.validateContinuation(item);
      for (const queue of this.tasks.resourceQueues) queue.validateMessage(item);
      this.relays.validateMessage(item);
    };
    this.planReviews.recover();
    this.sessions.watchReports();
    this.duty.botJob = this.bots.dutyJob();
    this.bots.recover();
    this.collab.watchAnswers();
    this.canvasReview.returns.watch();
    this.tasks.watchColumns();
    this.botLeads.watch();
    this.orchestration.watch();
    this.lifecycle.onStop(this.taskFiles.watch());
    this.sessions.watchToolCalls(id => {
      const stage = this.orchestration.workerWatch.status(id)?.stage;
      return stage === "reminded" || stage === "reviewed";
    });
    this.worktrees.resumeRemovals();
    this.worktrees.startAutoCleanup();
    this.internalPlugins.resumeDrains();
    for (const module of this.hooks) module.resume();
    for (const queue of this.tasks.resourceQueues) queue.watch();
    for (const module of this.hooks) module.afterQueues?.();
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
      this.tasks.resourceQueues.find(q => q.provider === provider)?.version?.(path) : this.integrations.snapshot(path)?.version;
    this.orchestration.currentTestSnapshot = path => this.integrations.snapshot(path, true);
    this.orchestration.testSnapshotWorker = () => this.integrations.snapshotWorker;
    this.orchestration.prepareTestSnapshot = async (path, provider, paths) => {
      const queue = () => this.tasks.resourceQueues.find(q => q.provider === provider);
      const adapter = provider ? queue() : undefined;
      if (provider && !adapter) return () => undefined;
      // Only the built-in editor and the default Git provider share this digest format.
      const unity = provider ? adapter === this.integrations.installed.unity?.editor : !!this.integrations.unity;
      if (adapter && !unity && adapter.version !== testTreeVersion) {
        const version = adapter.version?.(path);
        return () => queue() === adapter && version ? { version, changedPaths: [] } : undefined;
      }
      const snapshot = await prepareSnapshot(path, unity, paths);
      return () => {
        if (provider ? queue() !== adapter : !!this.integrations.unity !== unity)
          throw new HostError("conflict", "核对期间测试环境已变化，请重试。");
        assertSnapshotHead(path, snapshot);
        return snapshot;
      };
    };
    this.orchestration.prepareAcceptance = (task, result) => this.taskPlans.worktrees.prepareAcceptance(task, result);
    this.orchestration.assertPlaneEvidence = (worktrees, exact, prepared) => this.taskPlans.worktrees.assertPlaneEvidence(worktrees, exact, prepared);
    this.orchestration.captureSharedPlaneDelivery = (row, prepared) => this.taskPlans.worktrees.captureSharedDelivery(row, prepared);
    this.orchestration.refreshWorker = (...args) => this.botLeads.holders.refreshWorker(...args);
    this.orchestration.assertLeadTreeEvidence = (task, worktrees, prepared) => this.taskPlans.worktrees.assertLeadTreeEvidence(task, worktrees, prepared);
    this.orchestration.receivedBotReply = (sessionId, requestId) => this.bots.receivedReply(sessionId, requestId);
    this.orchestration.lessonsAccepted = (task, result) => this.bots.acceptedLessons(task, result);
    this.orchestration.deliveryFiled = (task, result) => this.outcomes.captureDelivery(task, result);
    this.orchestration.deliveryReviewed = (task, result) => this.bots.stats.record(task, result);
    this.orchestration.continuations = taskId => this.bots.work.afterAcceptancePreview(taskId);
    this.orchestration.validateChecker = task => this.taskPlans.validateChecker(task);
    this.taskPlans.appointPlannedLead = (task, bot, plan, key, run) => this.botLeads.appointPlannedLead(task, bot, plan, key, run);
    this.taskPlans.startupContext = (id) => this.originalTaskContext(id);
    this.botLeads.openingRoleCard = (task, term) => botLeadRoleCardFor(this, task, term);
    this.observe((event) => {
      this.dispatchTiming.observe(event);
      if (event.type === "item.updated") this.planReviews.settled(event.item);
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
    this.tasks.planLocalLead = (...args) => this.taskPlans.worktrees.planLocalLead(...args);
    this.tasks.moveLeadHome = (rootId) => this.taskPlans.worktrees.moveLeadHome(rootId);
    router.checkTaskWorktree = (taskId, cwd, work) => {
      this.worktrees.assertNotRemoving(cwd);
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
      const code: HostErrorCode = e.code === "read_only" || e.code === "bad_request" || e.code === "not_found" || e.code === "conflict" ? e.code : fallback;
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

// Register only declared feature fields. The check below also catches forgotten fields.
type RegisteredFeatures =
  | "projects"
  | "config"
  | "claudeAccounts"
  | "tasks"
  | "topics"
  | "sessions"
  | "planning"
  | "collab"
  | "canvases"
  | "canvasReview"
  | "review"
  | "promptTemplates"
  | "mcp"
  | "attachments"
  | "scratchpad"
  | "gitReview"
  | "viewPacks"
  | "files"
  | "openIn"
  | "marks"
  | "topicDocs"
  | "topicMemory"
  | "taskPlans"
  | "worktrees"
  | "orchestration"
  | "sharedContext"
  | "relays"
  | "chatFiles"
  | "cli"
  | "data"
  | "stats"
  | "channels"
  | "dsh"
  | "maintenance"
  | "devices"
  | "teamTasks"
  | "gorilla"
  | "duty"
  | "bots"
  | "botLeads";
declare module "./core/feature.js" {
  interface FeatureServices extends Pick<HostService, RegisteredFeatures> {}
}
type FeatureFields = { [K in keyof HostService]-?: HostService[K] extends WorkspaceFeature ? K : never }[keyof HostService];
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const featureNamesListed: Same<FeatureFields, FeatureName> = true;
void featureNamesListed;
