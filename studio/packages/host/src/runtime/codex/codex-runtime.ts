import { randomUUID } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { relative } from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { AMO_MCP_SERVER_NAME, inTurn, type ApprovalDecision, type Attachment, type Id, type ModelOption, type ModelProfile, type ProfileChoices, type QuestionReply, type Session, type SessionOptions, type SlashCommand, type SlashCommandList, type SlashCommandResult, type UserDelivery, type Workspace, type AccountUsage, type codex } from "@amo-studio/protocol";
import { StopOnce, stopInOrder } from "../../core/lifecycle.js";
import { DispatchQueue } from "../../core/dispatch-queue.js";
import { verificationGuides } from "../../core/verification-guides.js";
import { endLeadTurn, leadTurnFull } from "../../store/lead-turn.js";
import { recordCommunication } from "../../store/communication.js";
import { codexTaskWorkPermission, effectiveTaskExecution, executionGrant, isTaskEffectivelyReadOnly, relayExecutionStamp } from "../../store/execution-policy.js";
import { executionPermissionId, type MessagePurpose } from "@amo-studio/protocol";
import { codexLimit, limitPermission, turnExecution } from "./execution.js";
import { manualLeadPermission } from "../../store/bot-leads.js";
import { isOrderWorker, isolatedOrderOwner } from "../../store/work-order-identity.js";
import { workerGuidance } from "../../guidance/work-order.js";
import { isOrderWorktreeWorker } from "../../store/work-order.js";
import { missingWorkGuidance, readExecutionPlanMode } from "../../core/plan-guidance.js";
import { isManagedPeer, taskExecutionNetworkAccess, taskExecutionPermission } from "../../store/task-execution-permission.js";
import { CODEX_INQUIRY_THREAD_PREFIX, CODEX_PROMOTED_THREAD_PREFIX, SESSION_WORKTREE_SWITCH_PREFIX } from "../../store/kv-keys.js";
import type { Store } from "../../store/store.js";
import { codexThreadParams, profileGone, type CodexConfig } from "../profiles.js";
import { McpIdentities } from "../../mcp/identity.js";
import { activeManagementTerm } from "../../core/bot-lead-access.js";
import { LEAD_MANAGEMENT_TOOLS } from "../../mcp/names.js";
import { codexAutoCompactConfig } from "../compact.js";
import { CODEX_DEFAULT_PERMISSION, codexPermission, codexPermissions, type CodexPermission } from "../choices.js";
import { RuntimeBase, STOP_GRACE_MS, type ForkTarget, type InterruptOptions, type ReplyOnlyInput, type RuntimeEvents, type SendOptions, type SessionRuntimeApi } from "../runtime.js";
import { personsMessage, unreadDelivery, withDelivery, workerReport } from "../items.js";
import { isBotConversationInput, queueMessagePurpose } from "../message-purpose.js";
import type { CodexServerHandle } from "./server-manager.js";
import { codexUsage, reviewTarget, STANDARD_TIER, toModelOption, type CodexModel, type CodexSkill, type GetAccountRateLimitsResponse } from "./account.js";
import { CodexAsks, type KeptAsks } from "./asks.js";
import { CodexEvents } from "./events.js";
import { composeHandoffContext } from "@amo-studio/protocol";
import { applyModelPrefs, fillDefaults, readModelPrefs } from "../../core/model-prefs.js";
import { fallbackQueue, startWithFailover } from "./failover.js";
import { ASYNC_ANSWER_CLIENT, newSessionState, type CodexCore, type SessionState } from "./state.js";
import type { SessionGoal, SessionGoalState, SessionGoalUpdate } from "@amo-studio/protocol";
import { RpcError } from "./rpc-client.js";
import { codexReplyOnly } from "./reply-only.js";
import type { BalanceAsk } from "../balance.js";
import { readChatSettings } from "../chat-settings.js";
import { cleanPromptSuggestion, CODEX_PROMPT_SUGGESTION_PROMPT, shouldSuggestForSession } from "../prompt-suggestion.js";
import { CodexTurnCharges } from "./turn-charges.js";
import { assertDeliveryTools, confirmsDeliverySession, DeliveryToolsError, requiredDeliveryTools } from "../delivery-tools.js";

export { codexRetry, codexUsage, fastTier, reviewTarget } from "./account.js";
export { describePlan, describeReview, describeTool, inputQuestions } from "./describe.js";

// Drives Codex sessions through app-server and turns its events into Studio sessions and items.
// Behaviour follows studio/spikes/RESULTS.md: approvals are broadcast and first-answer-wins, forks must carry an explicit
// provider, parent/child links are only available when threads start, and subagent events arrive on the parent's
// connection.
// Stage 16 split the runtime: this file keeps the operations and the servers; what their notifications become is
// CodexEvents' (events.ts), approvals and questions CodexAsks' (asks.ts).

/** What the runtime needs from the server manager; CodexServerManager satisfies it, tests can fake it. */
export interface CodexServers {
  ensure(profileId: string): Promise<CodexServerHandle>;
  on(event: "ready", listener: (handle: CodexServerHandle) => void): unknown;
  off(event: "ready", listener: (handle: CodexServerHandle) => void): unknown;
}

export interface CodexCheckpoint {
  sessions: Map<Id, SessionState>;
  asks: KeptAsks;
  policies: Map<Id, Map<Id, string>>;
}

export interface CodexRuntimeOptions {
  kept?: { snapshot: CodexCheckpoint; handles: Map<string, CodexServerHandle> };
  store: Store;
  servers: CodexServers;
  profiles: readonly ModelProfile[];
  balanceFor?: (profileId: Id) => BalanceAsk | null;
  now?: () => Date;
  /** 停止 not answered by the app-server this long: Studio takes the turn as stopped (default STOP_GRACE_MS). */
  stopGraceMs?: number;
  /**
   * Tests only: fixed approval policy and sandbox for every session. Otherwise each session's permission option
   * decides (choices.ts; default "ask": outside the Windows sandbox, every command except known-safe reads waits for
   * the person — user decision 2026-10-13, spikes/RESULTS.md s9-02). Applied at thread start, on resume and on every
   * turn, so older threads and switched options follow it.
   */
  approvalPolicy?: "untrusted" | "on-request" | "never";
  sandbox?: "read-only" | "workspace-write" | "danger-full-access";
  /** Set when app-servers have the AMO MCP: every thread then names its session to it (spikes/RESULTS.md section j). */
  identities?: McpIdentities;
  /**
   * The AMO role card for a thread about to start (2026-10-17): its developer instructions, so a Codex session knows
   * its place from the first turn, as a Claude one does from its MCP server's instructions. `roleGiven` notes that the
   * session was told (later changes then come with its next message).
   */
  roleInstructions?: (draft: { taskId: Id | null; topicId: Id | null; workspaceId: Id; startedBy?: Id; autoAssistant?: boolean; id?: Id }) => string | undefined;
  roleGiven?: (sessionId: Id) => void;
}

/** Every change, already persisted (except `item.delta`, which carries the last persisted seq), and log lines. */
export type CodexRuntimeEvents = RuntimeEvents;

/** Codex may report the physical ReFS path of a checkout reached through its AMO junction (or another letter case). */
async function sameDirectory(requested: string, reported: string | null | undefined): Promise<boolean> {
  if (!reported) return false;
  if (!relative(requested, reported)) return true;
  return Promise.all([realpath(requested), realpath(reported)]).then(([a, b]) => !relative(a, b), () => false);
}

export abstract class CodexRuntime extends RuntimeBase {
  private reserveLeadWrite: (session: Session, itemId?: Id) => boolean = () => false;
  setLeadTurnCheck(check: (session: Session, itemId?: Id) => boolean) { this.reserveLeadWrite = check; }
  async replyOnly(input: ReplyOnlyInput): Promise<string> {
    const profile = this.profile(input.profileId);
    const { client } = await this.options.servers.ensure(profile.id);
    return codexReplyOnly(client, profile, input);
  }

  private readonly state = new Map<Id, SessionState>();
  private readonly attached = new Map<CodexServerHandle["client"], () => void>();
  private readonly detaching = new StopOnce();
  private readonly liveClients = new Map<Id, CodexServerHandle["client"]>();
  /** Shutdown and transfer need the whole connection. A turn only depends on its own subscription. */
  private readonly restoring = new WeakMap<CodexServerHandle["client"], Promise<void>>();
  private readonly restoringSessions = new WeakMap<CodexServerHandle["client"], { queue: DispatchQueue; pending: Map<Id, Promise<void>> }>();
  private readonly deferredThreads = new WeakMap<CodexServerHandle["client"], Map<Id, { threadId: Id; adopted?: boolean; pending?: Promise<void> }>>();
  private readonly openingThreads = new Set<Promise<void>>();
  private nextRestoreCheck = Promise.resolve();
  private readonly appliedThreadPolicies = new WeakMap<CodexServerHandle["client"], Map<Id, string>>();
  private readonly checkedCatalogs = new WeakMap<CodexServerHandle["client"], Set<Id>>();
  private readonly usageCache = new Map<Id, AccountUsage>();
  private readonly modelCache = new Map<Id, { at: number; models: ModelOption[] }>();
  private readonly listingModels = new Map<string, Promise<ModelOption[]>>();
  /** skills/list per profile and folder. */
  private readonly skillCache = new Map<string, { at: number; skills: CodexSkill[] }>();
  private readonly asks: CodexAsks;
  private readonly events: CodexEvents;
  private readonly turnCharges?: CodexTurnCharges;
  private readonly goalRevisions = new Map<Id, number>();
  private readonly goalMutations = new Map<Id, Promise<unknown>>();
  private readonly goalStopVersions = new Map<Id, number>();

  constructor(private readonly options: CodexRuntimeOptions) {
    super(options.store, "codex", options.now, options.profiles);
    const core: CodexCore = {
      ...this.makeCore(),
      sessionState: (id) => this.sessionState(id),
      knownState: (id) => this.state.get(id),
      findByThread: (threadId) => this.findByThread(threadId),
      handleFor: (profileId, id) => this.handleFor(profileId, { id }),
      profile: (id) => this.profile(id),
    };
    this.asks = new CodexAsks(core, (...args) => this.sessionPolicy.agentCommandProblem(...args), (...args) => this.sessionPolicy.assignmentPermission(...args));
    if (options.balanceFor) this.turnCharges = new CodexTurnCharges(options.balanceFor);
    this.events = new CodexEvents(
      core,
      this.asks,
      (profileId, limits) => {
        const profile = this.options.profiles.find((p) => p.id === profileId);
        if (profile && profile.provider === null) this.usageCache.set(profile.id, codexUsage(profile, limits));
      },
      (sessionId, completed) => void this.afterTurn(sessionId, completed),
      this.turnCharges,
    );
    const kept = options.kept;
    if (kept) {
      for (const [id, state] of kept.snapshot.sessions) this.state.set(id, state);
      this.asks.restore(kept.snapshot.asks, kept.handles);
      for (const [profile, handle] of kept.handles) {
        this.attach(handle);
        this.appliedThreadPolicies.set(handle.client, kept.snapshot.policies.get(profile) ?? new Map());
        // Don't touch the relay before its buffered events have drained. On first use,
        // check whether the old observer actually had this idle thread in memory.
        const idle = this.store.listSessions().filter(s => s.profileId === profile && s.runtimeRef && !s.archivedAt &&
          s.kind !== "sub" && !kept.snapshot.sessions.has(s.id) && this.canDefer(s));
        this.deferredThreads.set(handle.client, new Map(idle.map(s => [s.id, { threadId: s.runtimeRef!, adopted: true }])));
        // The connection still has all its subscriptions. Resuming an already finished
        // thread before the relay drains would mark its unseen final reply interrupted.
        this.restoring.set(handle.client, Promise.resolve());
      }
    } else this.asks.cancelStale();
    // Sessions not running any more (the last Host stopped mid-turn): close what that turn left open.
    for (const s of this.store.listSessions()) {
      if (s.runtime === "codex" && !inTurn(s.status) && !kept?.snapshot.sessions.has(s.id)) this.settleTurn(s.id, false);
    }
    options.servers.on("ready", this.onReady);
  }

  private readonly onReady = (handle: CodexServerHandle) => {
    if (this.detaching.started) return;
    this.attach(handle);
    void this.restore(handle);
  };

  /** An injected manager can outlive this Host. Release only our subscriptions, never its clients. */
  override detachObservers(): Promise<void> {
    return this.detaching.run(() => {
      const pending = [...this.attached.keys()].map(client => this.restoring.get(client)).concat([...this.openingThreads]);
      const releases = [...this.attached.values()];
      return stopInOrder(
        () => { this.options.servers.off("ready", this.onReady); },
        ...releases,
        () => this.liveClients.clear(),
        async () => { await Promise.allSettled(pending); },
        () => super.detachObservers(),
      );
    });
  }

  checkpoint(handles: Map<string, CodexServerHandle>): CodexCheckpoint | undefined {
    // A failover callback closes over its original dispatch guard. Wait for the next
    // output rather than transferring that authority, or starting the message twice.
    if (this.goalMutations.size || this.openingThreads.size || [...handles.values()].some(h => this.restoringSessions.has(h.client))) return;
    const sessions = new Map<Id, SessionState>();
    for (const [id, state] of this.state) {
      if (state.failover || state.unconfirmedActive) return;
      const session = this.store.getSession(id);
      if (session && handles.has(session.profileId) && (inTurn(session.status) || this.hasBackgroundWork(id) || state.text.size)) {
        if (this.blockedRestores.has(id)) return;
        // A handover can miss stream boundaries. The new observer must not time a partial call.
        const { clock: _clock, ...snapshot } = state;
        sessions.set(id, snapshot);
      }
    }
    const policies = new Map<Id, Map<Id, string>>();
    for (const [id, handle] of handles) {
      const known = this.appliedThreadPolicies.get(handle.client);
      if (known) policies.set(id, known);
    }
    return { sessions, policies, asks: this.asks.checkpoint() };
  }

  /** Deltas are transient. Seed the new window's snapshot with the complete prefix,
   * including text the daemon received while no workbench was connected. */
  publishStreamingText(): void {
    for (const state of this.state.values()) {
      for (const [native, text] of state.text) {
        const item = state.items.get(native);
        if (item) this.updateItem(item, row => row.type === "agent" && row.streaming ? { ...row, markdown: text }
          : row.type === "reasoning" && row.streaming ? { ...row, text } : row);
      }
    }
  }

  hasBackgroundWork(sessionId: Id): boolean {
    const state = this.state.get(sessionId);
    return !!(state?.activeTurnId || this.exclusiveTurn(sessionId) || state?.unconfirmedActive || state?.failover?.preparing || state?.sent.size || this.goalMutations.has(sessionId));
  }

  /** Approvals waiting in the session (their request ids). */
  pendingApprovals(sessionId: Id): string[] {
    return this.asks.pendingApprovals(sessionId);
  }

  /** Reattach worktree execution recorded as active so its inbox can distinguish live work from an interrupted turn. */
  async reconnectPlaneWorktreeSessions(installed: (session: Session) => boolean = () => true): Promise<void> {
    const profiles = new Set(this.store.listSessions().filter((session) =>
      session.runtime === "codex" && session.writer === "workbench" && !session.archivedAt && session.runtimeRef &&
      inTurn(session.status) && isOrderWorktreeWorker(this.store, session.taskId) && installed(session)).map((session) => session.profileId));
    await Promise.all([...profiles].map(async (id) => {
      try { await this.handleFor(id); } catch (error) { this.emit("log", `Plane execution reconnect failed for ${id}: ${String(error)}`); }
    }));
  }

  // ---- operations -------------------------------------------------------------------------------------------------

  /** Creates a main session in a task and starts its Codex thread; sends `text` as the first turn when given. */
  async startSession(input: Parameters<SessionRuntimeApi["startSession"]>[0]): Promise<Session> {
    if (input.reopenSessionId && !input.beforeDispatch) throw Object.assign(new Error("重开恢复缺少当前任务校验。"), { code: "conflict" });
    const profile = this.profile(input.profileId);
    const handle = await this.handleFor(profile.id, input.reopenSessionId ? { id: input.reopenSessionId } : "server");
    const bot = this.sessionPolicy.isBotTask(this.store, input.taskId);
    const identities = isolatedOrderOwner(this.store, input.taskId) ? undefined : this.options.identities;
    const options = this.sessionPolicy.newChatOptions(this.store, input.taskId, profile.id, "codex", input.options);
    // The task only records startedBy after thread/start. Helpers must never get the parent's proactive instructions.
    const role = identities && !bot && !input.leadSessionId ? this.options.roleInstructions?.({ taskId: input.taskId, topicId: input.topicId, workspaceId: input.workspace.id, ...input.managedPeer,
      ...(input.delegatedBy && { startedBy: input.delegatedBy.id, autoAssistant: input.delegatedBy.automatic }) }) : undefined;
    const executor = !input.leadSessionId && this.sessionPolicy.taskExecutor(this.store, input.taskId);
    const persona = input.developerInstructions ?? (executor ? [role, executor.prompt].filter(Boolean).join("\n\n") : role ?? this.sessionPolicy.botTaskInstructions(this.store, input.taskId));
    const worker = workerGuidance(this.store, { taskId: input.taskId, ...input.managedPeer }, persona);
    // Bot chats supply their own persona in place of the standard role card.
    const developerInstructions = [persona, input.supplementalInstructions, worker?.text, identities && missingWorkGuidance("codex", readExecutionPlanMode(this.store), persona)].filter(Boolean).join("\n\n");
    const cwd = input.cwd ?? input.workspace.path;
    const lead = await this.leadConfig(handle, input.taskId, cwd, input.workspace.id, false, !!input.managedPeer, options);
    const permissions = this.permissions(options, input.taskId);
    input.beforeStart?.();
    const token = identities?.issueForThread(bot);
    const params = this.threadParams(profile, token, cwd);
    const started = await handle.client.request("thread/start", {
      cwd,
      ...permissions,
      ...params,
      ...(lead.config ? { config: { ...params.config, ...lead.config } } : {}),
      ...(options.model ? { model: options.model } : {}),
      ...(developerInstructions ? { developerInstructions } : {}),
    });
    this.verifyThreadAccess(started, permissions, lead.policyKey, input.taskId, !!input.managedPeer);
    // A relayed reopen whose first input was never queued can bind a newly subscribed thread to its existing Studio session.
    let recovered: Session | undefined;
    if (input.reopenSessionId) {
      const empty = this.requireSession(input.reopenSessionId);
      input.beforeDispatch?.();
      if (input.text || input.leadSessionId || empty.botLeadTerm || empty.archivedAt || empty.writer !== "workbench" || empty.status !== "idle" ||
          empty.taskId !== input.taskId || empty.profileId !== profile.id || empty.workspaceId !== input.workspace.id ||
          this.store.findItems(empty.id, "user", {}, { limit: 1 }).length || this.store.findItems(empty.id, "turn", {}, { limit: 1 }).length) {
        throw Object.assign(new Error("重开恢复只可绑定原先未投递过输入的空会话。"), { code: "conflict" });
      }
      this.blockedRestores.delete(empty.id);
      recovered = this.updateSession(empty.id, { runtimeRef: started.thread.id, options });
    }
    const session = recovered ?? this.findByThread(started.thread.id) ?? this.createSession({
      id: input.leadSessionId ?? input.chatSessionId,
      ...input.managedPeer,
      taskId: input.taskId,
      topicId: input.topicId,
      parentId: null,
      kind: "main",
      profileId: profile.id,
      workspaceId: input.workspace.id,
      ...(input.cwd ? { cwd: input.cwd } : {}),
      title: input.title ?? "",
      runtimeRef: started.thread.id,
      options,
    }, input.supplementalInstructions || executor || worker || input.leadSessionId ? developerInstructions : undefined);
    if (lead.config && permissions.sandbox === "read-only" && permissions.approvalPolicy === "never") this.store.setKv(`codex-lead-readonly:${session.id}`, started.thread.id);
    this.rememberThreadPolicy(handle, started.thread.id, lead.policyKey);
    if (token) this.options.identities!.bind(token, session.id);
    // Delegated sessions receive their persisted identity just before the deferred first input records the role.
    if (role && !input.delegatedBy) this.options.roleGiven?.(session.id);
    if (input.text) await this.sendMessage(session.id, input.text, [], { purpose: input.firstMessagePurpose, ...(input.communication ? { communication: input.communication } : {}), beforeDispatch: input.beforeDispatch, confirmedEarly: input.confirmedEarly, ...(input.skillText !== undefined ? { skillText: input.skillText } : {}) });
    return this.store.getSession(session.id)!;
  }

  promoteLeadThread(sessionId: Id, recheck: () => void, commit: () => void): Promise<void> {
    return this.withGoalMutation(sessionId, async () => {
      const source = this.writable(sessionId);
      if (!source.taskId || !source.runtimeRef || source.kind !== "main" || source.parentId || source.writer !== "workbench") {
        throw Object.assign(new Error("只支持在 Codex 工作台主会话中原地升级。"), { code: "conflict" });
      }
      const threadId = source.runtimeRef;
      const handle = await this.handleFor(source.profileId, source);
      recheck();
      const before = await handle.client.request("thread/resume", { threadId, excludeTurns: true }, { timeoutMs: 10000 });
      await this.readGoal(handle, source);
      const lead = await this.leadConfig(handle, source.taskId, before.cwd, source.workspaceId, true);
      const config = { ...this.identityConfig(source.id).config, ...lead.config };
      try {
        await this.reloadRestrictedThread(handle, threadId, before, config, { type: "readOnly", networkAccess: false }, recheck);
        recheck();
        commit();
        this.rememberThreadPolicy(handle, threadId, lead.policyKey);
        this.blockedRestores.delete(source.id);
      } catch (error) {
        // If the native reload happened but the task commit failed, the next ordinary turn must reload its own settings.
        this.blockedRestores.add(source.id);
        await handle.client.request("thread/unsubscribe", { threadId }, { timeoutMs: 5000 }).catch(() => undefined);
        throw error;
      }
    });
  }

  moveWorktreeThread(sessionId: Id, cwd: string, recheck: () => void, commit: () => void): Promise<void> {
    return this.withGoalMutation(sessionId, async () => {
      const source = this.writable(sessionId);
      const threadId = source.runtimeRef;
      const conflict = (message: string) => Object.assign(new Error(message), { code: "conflict" });
      if (!threadId || (inTurn(source.status) && !this.betweenTurns(sessionId))) throw conflict("Codex 的当前回合还未结束，无法切换工作目录。");
      const handle = await this.handleFor(source.profileId, source);
      recheck();
      const before = await handle.client.request("thread/resume", { threadId, excludeTurns: true }, { timeoutMs: 10000 });
      if (before.thread.id !== threadId || before.thread.status?.type !== "idle") throw conflict("Codex 原线程尚未空闲，无法切换工作目录。");
      const previous = await this.resumeConfig(handle, source);
      const target = await this.resumeConfig(handle, { ...source, cwd });
      // resume replaces the thread's developer instructions. Sessions started before 2026-12-08 (or by their first
      // message) kept no copy, so rebuild their role card the way thread/start gave it instead of leaving only the rule.
      const developerInstructions = this.sessionPolicy.replaceWorktreeInstructions(target.developerInstructions ?? this.startInstructions(source), this.sessionPolicy.sessionWorktreeInstructions(this.store, source.taskId, cwd, isManagedPeer(this.store, source)));
      const permissions = this.permissions(source.options, source.taskId);
      const expected = this.turnOptions(source).sandboxPolicy;
      const config = { ...target.config, ...(expected.type === "workspaceWrite" ? {
        "sandbox_workspace_write.writable_roots": expected.writableRoots,
        "sandbox_workspace_write.network_access": expected.networkAccess,
        "sandbox_workspace_write.exclude_tmpdir_env_var": expected.excludeTmpdirEnvVar,
        "sandbox_workspace_write.exclude_slash_tmp": expected.excludeSlashTmp,
      } : {}) };
      const validate = () => {
        recheck();
        const current = this.writable(sessionId);
        if (!isDeepStrictEqual(current.options, source.options) || !isDeepStrictEqual(this.turnOptions(current).sandboxPolicy, expected)) {
          throw conflict("会话权限在切换工作树时已变化，请重试。");
        }
      };
      validate();
      let releaseCatalog: (() => void) | undefined;
      try {
        await handle.client.request("thread/unsubscribe", { threadId }, { timeoutMs: 10000 });
        validate();
        releaseCatalog = this.options.identities?.holdForWorktreeSwitch(sessionId);
        const result = await handle.client.request("thread/resume", { threadId, cwd, config, developerInstructions, ...permissions, excludeTurns: true }, { timeoutMs: 10000 });
        // Some app-servers reopen an idle thread read-only in a new directory. turn/start sets the actual session
        // sandbox explicitly together with cwd. Only accept an exact policy or that stricter idle policy.
        const safeSandbox = isDeepStrictEqual(result.sandbox, expected) || isDeepStrictEqual(result.sandbox, { type: "readOnly", networkAccess: false });
        if (result.thread.id !== threadId || result.thread.status?.type !== "idle" || !await sameDirectory(cwd, result.cwd) ||
          !safeSandbox || result.approvalPolicy !== permissions.approvalPolicy || result.approvalsReviewer !== permissions.approvalsReviewer) {
          throw conflict("Codex 未确认原线程已切换目录和权限。若其它窗口占用此线程，请关闭后重试。");
        }
        validate();
        this.store.transaction(() => {
          this.store.setKv(this.sessionPolicy.botSessionPromptKey(sessionId), developerInstructions);
          commit();
        });
        this.rememberThreadPolicy(handle, threadId, target.policyKey);
        this.blockedRestores.delete(sessionId);
      } catch (err) {
        this.blockedRestores.add(sessionId);
        try {
          await handle.client.request("thread/unsubscribe", { threadId }, { timeoutMs: 5000 });
          const restored = await handle.client.request("thread/resume", { threadId, cwd: before.cwd, config: previous.config, developerInstructions: previous.developerInstructions, ...permissions, excludeTurns: true }, { timeoutMs: 10000 });
          if (restored.thread.id === threadId && await sameDirectory(before.cwd, restored.cwd)) this.blockedRestores.delete(sessionId);
        } catch (rollback) { this.emit("log", `could not restore the previous directory of ${sessionId}: ${String(rollback)}`); }
        throw err;
      } finally { releaseCatalog?.(); }
    });
  }

  /** The developer instructions thread/start gave a session that kept no copy: its role card, or its Bot task's. */
  private startInstructions(session: Session): string | undefined {
    const bot = this.sessionPolicy.isBotTask(this.store, session.taskId);
    const role = this.options.identities && !bot && !isolatedOrderOwner(this.store, session.taskId)
      ? this.options.roleInstructions?.({ id: session.id, taskId: session.taskId, topicId: session.topicId, workspaceId: session.workspaceId, startedBy: session.startedBy }) : undefined;
    const executor = this.sessionPolicy.taskExecutor(this.store, session.taskId);
    const persona = executor ? [role, executor.prompt].filter(Boolean).join("\n\n") : role ?? this.sessionPolicy.botTaskInstructions(this.store, session.taskId);
    const worker = workerGuidance(this.store, session, persona);
    return [persona, worker?.text].filter(Boolean).join("\n\n") || undefined;
  }

  private async reloadRestrictedThread(handle: CodexServerHandle, threadId: Id, before: codex.v2.ThreadResumeResponse, config: CodexConfig, expected: codex.v2.SandboxPolicy, recheck: () => void,
    policy: { approvalPolicy: CodexPermission["approvalPolicy"]; approvalsReviewer: CodexPermission["reviewer"]; sandbox: CodexPermission["sandbox"] } = { sandbox: "read-only", approvalPolicy: "never", approvalsReviewer: "user" },
    developerInstructions?: string): Promise<codex.v2.ThreadResumeResponse> {
    const conflict = (message: string) => Object.assign(new Error(message), { code: "conflict" });
    const sandbox = expected.type === "readOnly" ? "read-only" : expected.type === "workspaceWrite" ? "workspace-write" : expected.type === "dangerFullAccess" ? "danger-full-access" : null;
    if (!sandbox || policy.sandbox !== sandbox || before.thread.id !== threadId || before.thread.status?.type !== "idle") throw conflict("Codex 原线程无法重新加载执行权限，请先结束当前工作。");
    const reload = async (probe: boolean) => {
      const approvalPolicy = probe ? "never" : policy.approvalPolicy;
      const reviewer = probe ? (policy.approvalsReviewer === "user" ? "auto_review" : "user") : policy.approvalsReviewer;
      const wanted = probe ? { type: "readOnly", networkAccess: false } : expected;
      recheck();
      await handle.client.request("thread/unsubscribe", { threadId }, { timeoutMs: 10000 });
      recheck();
      const result = await handle.client.request("thread/resume", {
        threadId, cwd: before.cwd, sandbox: probe ? "read-only" : sandbox, approvalPolicy, approvalsReviewer: reviewer, config, developerInstructions, excludeTurns: true,
      }, { timeoutMs: 10000 });
      recheck();
      if (result.thread.id !== threadId || result.thread.status?.type !== "idle" || relative(before.cwd, result.cwd) ||
          !isDeepStrictEqual(result.sandbox, wanted) || result.approvalPolicy !== approvalPolicy || result.approvalsReviewer !== reviewer) {
        throw conflict("Codex 未确认原线程已重新加载权限。若有连接此会话的终端或窗口，请先退出再重试。");
      }
      return result;
    };
    // A hot rejoin ignores config. When the old thread already matched the sandbox, prove it reloaded by changing the
    // approval reviewer with approvals disabled, then restore the normal reviewer before committing the role.
    if (isDeepStrictEqual(before.sandbox, expected) && before.approvalPolicy === policy.approvalPolicy && before.approvalsReviewer === policy.approvalsReviewer) {
      await reload(true);
    }
    const result = await reload(false);
    await this.verifyLeadTools(handle, threadId);
    recheck();
    return result;
  }

  private async hasOnlyAmoTools(handle: CodexServerHandle, threadId: Id): Promise<boolean> {
    const inventory = await handle.client.request("mcpServerStatus/list", { threadId, detail: "toolsAndAuthOnly", limit: 100 }, { timeoutMs: 10000 });
    return !inventory.nextCursor && inventory.data.every(server => server.name === AMO_MCP_SERVER_NAME || server.runtimeStatus === "disabled");
  }

  private async verifyLeadTools(handle: CodexServerHandle, threadId: Id): Promise<void> {
    if (!await this.hasOnlyAmoTools(handle, threadId)) {
      throw Object.assign(new Error("无法确认原线程已停用所有非 AMO 的 MCP 工具，消息未发送。"), { code: "conflict" });
    }
  }

  // A retained app-server can still have the anonymous tool list from a pre-fix thread.
  // A hot resume keeps that list. Only detach this idle subscription, once it has persisted history.
  private async refreshVerificationTools(handle: CodexServerHandle, session: Session, purpose: SendOptions["purpose"]) {
    const threadId = session.runtimeRef;
    if (!threadId || !this.options.identities || session.kind !== "main" || purpose !== "work" || this.checkedCatalogs.get(handle.client)?.has(threadId)) return;
    const st = this.sessionState(session.id);
    const idle = () => {
      const latest = this.writable(session.id);
      return this.stillBound(session, st) && !st.activeTurnId && !st.unconfirmedActive && !inTurn(latest.status) && latest.goal?.status !== "active" &&
        latest.taskId === session.taskId && latest.cwd === session.cwd && latest.workspaceId === session.workspaceId && isDeepStrictEqual(latest.options, session.options);
    };
    if (!idle()) return;
    const expected = () => verificationGuides(this.store, session.id).flatMap(([, guide]) => guide.tool ? [guide.tool] : []);
    const tools = expected();
    if (!tools.length || !this.store.findItems(session.id, "turn", {}, { limit: 1 }).length) return;
    const inventory = await handle.client.request("mcpServerStatus/list", { threadId, serverName: AMO_MCP_SERVER_NAME, detail: "toolsAndAuthOnly" }, { timeoutMs: 5000 }).catch(() => null);
    const amo = inventory?.data.find(server => server.name === AMO_MCP_SERVER_NAME);
    if (!amo || amo.toolsError || !amo.tools.amo_whoami) return;
    if (tools.some(name => !amo.tools[name])) {
      const { thread } = await handle.client.request("thread/read", { threadId, includeTurns: false }, { timeoutMs: 5000 });
      if (thread.id !== threadId || thread.status.type !== "idle" || !idle()) return;
      if ((await this.readGoal(handle, session)).goal?.status === "active" || !idle() || !isDeepStrictEqual(tools, expected())) return;
      this.blockedRestores.add(session.id);
      await handle.client.request("thread/unsubscribe", { threadId }, { timeoutMs: 10000 });
      if (!idle() || !await this.resumeThread(handle, session, purpose) || !idle()) throw Object.assign(new Error("会话在刷新验收工具时已变化，请重试。"), { code: "conflict" });
      await this.verifyDeliveryTools(handle, session, threadId, purpose, tools);
    }
    let checked = this.checkedCatalogs.get(handle.client);
    if (!checked) this.checkedCatalogs.set(handle.client, checked = new Set());
    checked.add(threadId);
  }

  private async isolateInquiryTools(handle: CodexServerHandle, session: Session, threadId: Id): Promise<void> {
    const st = this.sessionState(session.id);
    const turnEvents = st.turnEvents;
    const recheck = () => {
      const current = this.writable(session.id);
      if (!this.stillBound(session, st) || current.runtimeRef !== threadId || current.taskId !== session.taskId ||
          current.workspaceId !== session.workspaceId || current.cwd !== session.cwd || !isDeepStrictEqual(current.options, session.options) ||
          st.turnEvents !== turnEvents || st.activeTurnId || st.unconfirmedActive || inTurn(current.status) || current.goal?.status === "active" ||
          this.threadPolicyKey(current.taskId, current.workspaceId, false, current.options)) {
        throw Object.assign(new Error("会话正在运行或权限已变化，请等当前回合结束后重新发送只读询问。"), { code: "conflict" });
      }
      this.assertExecutionReady(session.id, "inquiry");
    };
    recheck();
    await this.readGoal(handle, session);
    recheck();
    // A turn sandbox cannot constrain external MCP servers. Apply the normal read-only
    // configuration to this thread alone, without changing the session's saved permissions.
    const { config, cwd, developerInstructions } = await this.resumeConfig(handle, session, { ...session.options, permission: "read-only" });
    recheck();
    const before = await handle.client.request("thread/resume", { threadId, excludeTurns: true }, { timeoutMs: 10000 });
    if (!cwd || !await sameDirectory(cwd, before.cwd)) throw Object.assign(new Error("原线程工作目录已变化，未发送只读询问。"), { code: "conflict" });
    recheck();
    // Even a failed verification can leave a retained app-server on the temporary configuration.
    this.store.setKv(CODEX_INQUIRY_THREAD_PREFIX + session.id, threadId);
    await this.reloadRestrictedThread(handle, threadId, before, config, { type: "readOnly", networkAccess: false }, recheck, undefined, developerInstructions);
  }

  private async verifyDeliveryTools(handle: CodexServerHandle, session: Session, threadId: Id, purpose?: SendOptions["purpose"],
    required: readonly string[] = requiredDeliveryTools(this.store, session, purpose)): Promise<void> {
    if (purpose === "inquiry" && !this.threadPolicyKey(session.taskId, session.workspaceId, false, session.options) && !await this.hasOnlyAmoTools(handle, threadId)) {
      await this.isolateInquiryTools(handle, session, threadId);
    }
    if (!required.length) return;
    let catalog: codex.v2.ListMcpServerStatusResponse;
    try {
      catalog = await handle.client.request("mcpServerStatus/list", { threadId, serverName: AMO_MCP_SERVER_NAME, detail: "toolsAndAuthOnly" }, { timeoutMs: 10000 });
    } catch (err) {
      // Let sendUnlocked's thread-not-found recovery resume unloaded threads instead of misreporting missing MCP tools.
      if (err instanceof RpcError && err.message === `mcpServerStatus/list: thread not found: ${threadId}`) throw err;
      throw new DeliveryToolsError(required, [], "Codex 无法读取本会话的 AMO MCP 工具列表");
    }
    const amo = catalog.data.find((server) => server.name === AMO_MCP_SERVER_NAME);
    if (!amo) throw new DeliveryToolsError(required, [], "Codex 本会话未注册 AMO MCP 服务");
    if (amo.toolsError) throw new DeliveryToolsError(required, [], `AMO MCP 工具加载失败（${amo.toolsError}）`);
    if (["disabled", "failed", "authenticationRequired", "cancelled"].includes(amo.runtimeStatus ?? "")) {
      throw new DeliveryToolsError(required, [], `AMO MCP 状态异常（${amo.runtimeStatus}）`);
    }
    const tools = Object.values(amo.tools).flatMap((tool) => tool ? [tool.name] : []);
    assertDeliveryTools(required, tools);
    if (this.options.identities) {
      // An anonymous catalog can advertise a write tool that will refuse to run. Confirm the thread's own identity.
      const identity = await handle.client.request("mcpServer/tool/call", { threadId, server: AMO_MCP_SERVER_NAME, tool: "amo_whoami", arguments: {} }, { timeoutMs: 10000 }).catch(() => null);
      if (!confirmsDeliverySession(identity, session)) {
        throw new DeliveryToolsError(required, [], "Codex 的 AMO MCP 会话身份未确认");
      }
    }
    assertDeliveryTools(requiredDeliveryTools(this.store, this.requireSession(session.id), purpose), tools);
  }

  /**
   * Starts a turn, or steers the running one; images go as `localImage` input (app-server reads the file). A steered
   * message shows at once as `waiting` (2026-11-02: before, it showed only once read, and a 停止 before that lost it
   * unseen); `now` (立即发送) then makes the turn give way to it.
   */
  async sendMessage(sessionId: Id, text: string, images: readonly Attachment[] = [], options: SendOptions = {}): Promise<{ mode: "start" | "steer" }> {
    return this.send(sessionId, text, images, [], options);
  }

  /** `extra`: more input (a skill); `again`: the row of a message sent again (重新发送), reused instead of a new one. */
  private async send(sessionId: Id, text: string, images: readonly Attachment[], extra: readonly codex.v2.UserInput[], options: SendOptions = {}, again?: Id): Promise<{ mode: "start" | "steer" }> {
    return this.withGoalMutation(sessionId, () => this.sendUnlocked(sessionId, text, images, extra, options, again));
  }

  /** An uncertain reply cannot be retried on the strength of a local "unsent" label. The native
   * history must either confirm the exact message or be complete and idle before a retry. */
  private async checkAnswerRetry(handle: CodexServerHandle, session: Session, rowId: Id) {
    const row = this.store.getItem(rowId);
    if (row?.type !== "user" || !row.asyncAnswer?.clientId) return;
    const { clientId, threadId, itemId } = row.asyncAnswer;
    const changed = () => Object.assign(new Error("暂时无法确认原答复是否送达，请核对原会话，未重复发送。"), { code: "conflict" });
    const delivered = () => Object.assign(new Error("原答复已经送达，无需重新发送。"), { code: "conflict" });
    if (!row.delivery && row.raw?.itemId) throw delivered();
    if (row.sessionId !== session.id || clientId !== ASYNC_ANSWER_CLIENT + rowId || threadId !== session.runtimeRef || row.delivery === "expired") throw changed();
    const { thread } = await handle.client.request("thread/read", { threadId, includeTurns: true },
      { timeoutMs: Math.min(handle.client.defaultTimeoutMs || 5000, 5000) }).catch(() => { throw changed(); });
    const current = this.writable(session.id);
    if (current.runtimeRef !== threadId || current.profileId !== session.profileId || thread.id !== threadId) throw changed();
    for (const turn of thread.turns) {
      const echo = turn.items.find(i => i.type === "userMessage" && i.clientId === clientId);
      if (echo) {
        this.events.confirmAsyncAnswer(current, turn.id, echo.id, clientId);
        throw delivered();
      }
    }
    const question = this.store.getItem(itemId);
    if (question?.type !== "question" || question.state !== "pending" || question.sessionId !== session.id ||
        thread.status.type !== "idle" || !thread.turns.some(t => t.id === question.raw?.turnId) ||
        thread.turns.some(t => t.itemsView !== "full" || t.status === "inProgress")) throw changed();
  }

  /** Only a request that passed every local check can have an uncertain native receipt. */
  private recordAnswerAttempt(clientId?: Id | null) {
    if (!clientId?.startsWith(ASYNC_ANSWER_CLIENT)) return;
    this.updateItem(clientId.slice(ASYNC_ANSWER_CLIENT.length), item => item.type === "user" && item.asyncAnswer && !item.asyncAnswer.clientId
      ? { ...item, asyncAnswer: { ...item.asyncAnswer, clientId } } : item);
  }

  private async sendUnlocked(sessionId: Id, text: string, images: readonly Attachment[], extra: readonly codex.v2.UserInput[], options: SendOptions, again?: Id): Promise<{ mode: "start" | "steer" }> {
    if (this.state.get(sessionId)?.failover?.preparing) throw Object.assign(new Error("正在切换备用渠道，请稍后再发。"), { code: "conflict" });
    let session = this.writable(sessionId);
    if (!options.beforeDispatch) this.assertExecutionReady(sessionId, options.purpose, options.confirmedEarly);
    this.checkGoalPurpose(session, options.purpose);
    if (session.runtimeRef) this.requireLeadThread(session, true);
    const handle = await this.handleFor(session.profileId, session);
    if (again && options.asyncAnswer?.clientId) await this.checkAnswerRetry(handle, session, again);
    if (this.exclusiveTurn(sessionId)) throw Object.assign(new Error("Codex 正在压缩上下文或审阅代码，请等这一轮结束后再发。"), { code: "conflict" });
    // A different thread on the same profile may have reattached this one while
    // it was paused. Refresh only this idle thread if its cached catalog is stale.
    if (options.resumingLead && options.fromPerson && this.options.identities && session.runtimeRef && this.leadTask(session.taskId) &&
        !inTurn(session.status) && !this.sessionState(sessionId).activeTurnId && session.goal?.status !== "active") {
      const required = ["task_message", "task_review_result", "task_submit_result", "task_workflow"];
      const threadId = session.runtimeRef;
      try {
        await this.verifyDeliveryTools(handle, session, threadId, options.purpose, required);
      } catch (error) {
        if (!(error instanceof DeliveryToolsError) && !(error instanceof RpcError && error.method === "mcpServerStatus/list")) throw error;
        const current = this.writable(sessionId);
        if (current.runtimeRef !== threadId || current.profileId !== session.profileId || current.taskId !== session.taskId ||
            inTurn(current.status) || this.sessionState(sessionId).activeTurnId || current.goal?.status === "active" || !this.leadTask(current.taskId) ||
            !this.store.findItems(sessionId, "turn", {}, { limit: 1 }).length) throw error;
        this.requireLeadThread(current);
        this.appliedThreadPolicies.get(handle.client)?.delete(threadId);
        await this.resumeThread(handle, current, options.purpose ?? "work");
        await this.verifyDeliveryTools(handle, this.writable(sessionId), threadId, options.purpose, required);
      }
    }
    const existingThread = session.runtimeRef;
    if (!session.runtimeRef) {
      const profile = this.profile(session.profileId);
      const workspace = this.store.getWorkspace(session.workspaceId);
      if (!workspace) throw new Error(`workspace ${session.workspaceId} not found`);
      const bot = this.sessionPolicy.isBotTask(this.store, session.taskId);
      // A channel handoff already has a Studio session. Codex may fetch the catalog inside thread/start.
      const token = isolatedOrderOwner(this.store, session.taskId) ? undefined : this.options.identities?.tokenFor(sessionId, bot);
      const role = token && !bot ? this.options.roleInstructions?.({ id: session.id, taskId: session.taskId, topicId: session.topicId, workspaceId: workspace.id, startedBy: session.startedBy }) : undefined;
      const cwd = session.cwd ?? workspace.path;
      const params = this.threadParams(profile, token, cwd);
      const lead = await this.leadConfig(handle, session.taskId, cwd, session.workspaceId, false, isManagedPeer(this.store, session), session.options);
      const permissions = this.permissions(session.options, session.taskId);
      options.beforeDispatch?.();
      if (this.writable(sessionId).profileId !== session.profileId) throw Object.assign(new Error("模型渠道已变化，请重新发送。"), { code: "conflict" });
      const started = await handle.client.request("thread/start", {
        cwd,
        ...permissions,
        ...params,
        ...(lead.config ? { config: { ...params.config, ...lead.config } } : {}),
        ...(session.options.model ? { model: session.options.model } : {}),
        ...(role ? { developerInstructions: this.sessionPolicy.replaceWorktreeInstructions(role, this.sessionPolicy.sessionWorktreeInstructions(this.store, session.taskId, cwd, isManagedPeer(this.store, session))) } : {}),
      });
      this.verifyThreadAccess(started, permissions, lead.policyKey, session.taskId, isManagedPeer(this.store, session));
      if (lead.config && permissions.sandbox === "read-only" && permissions.approvalPolicy === "never") {
        if (!isDeepStrictEqual(started.sandbox, { type: "readOnly", networkAccess: false }) || started.approvalPolicy !== "never") {
          throw Object.assign(new Error("Codex 未确认新线程处于只读模式。"), { code: "conflict" });
        }
        this.store.setKv(`codex-lead-readonly:${sessionId}`, started.thread.id);
      }
      session = this.updateSession(sessionId, { runtimeRef: started.thread.id });
      this.rememberThreadPolicy(handle, started.thread.id, lead.policyKey);
      this.blockedRestores.delete(sessionId);
    }
    if (this.blockedRestores.has(sessionId) || (!inTurn(session.status) && this.staleThreadPolicy(handle, session, options.purpose))) {
      try { await this.resumeThread(handle, session, options.purpose ?? "work"); }
      catch (error) {
        if (!this.missingThreadOnResume(error, session.runtimeRef)) throw error;
        const recovered = await this.recoverEmptyBotThread(handle, session, again, () => {
          this.requireLeadThread(this.writable(sessionId));
          if (again) this.assertCurrentMessage(sessionId, again, options.confirmedEarly);
          else if (!options.beforeDispatch) this.assertExecutionReady(sessionId, options.purpose, options.confirmedEarly);
          options.beforeDispatch?.();
        });
        if (!recovered) throw error;
      }
    }
    if (existingThread && this.sameBinding(session)) await this.refreshVerificationTools(handle, session, options.purpose ?? "work");
    session = this.writable(sessionId);
    this.requireLeadThread(session);
    this.checkGoalPurpose(session, options.purpose);
    if (again) this.assertCurrentMessage(sessionId, again, options.confirmedEarly);
    const st = this.sessionState(sessionId);
    // A thread a took-over app-server still runs, whose turn is not known yet: steering needs its id and turn/start would be refused.
    if (!st.activeTurnId && st.unconfirmedActive) {
      await this.confirmActiveTurn(handle, session);
      if (!st.activeTurnId && st.unconfirmedActive) throw Object.assign(new Error("Codex 仍在运行这个会话，但暂时无法确认当前轮次，消息没有送出，请稍后重试。"), { code: "conflict" });
    }
    if (!st.activeTurnId) session = await this.syncBotHome(handle, session);
    // Mentions inserted by either composer must carry the same native skill input as /skill commands.
    // RuntimeRouter supplies the original composer text; examples in appended role/business data are not selections.
    const skillText = options.skillText ?? (again ? "" : text.split(/\r?\n\r?\n(?=\[AMO_SHARED_CONTEXT:)/, 1)[0]!);
    const names = new Set([...skillText.matchAll(/(?:^|\s)\$([A-Za-z0-9][\w:.-]*)/g)].map((match) => match[1]!));
    const firstSkill = /^\s*\/([A-Za-z0-9][\w:.-]*)(?:\s|$)/.exec(skillText)?.[1];
    if (firstSkill) names.add(firstSkill);
    const mentioned: codex.v2.UserInput[] = [];
    if (names.size) {
      const supplied = new Set(extra.flatMap((input) => input.type === "skill" ? [input.name] : []));
      for (const skill of await this.skills(session).catch(() => [])) {
        if (names.has(skill.name) && !supplied.has(skill.name)) { mentioned.push({ type: "skill", name: skill.name, path: skill.path }); supplied.add(skill.name); }
      }
    }
    const input: codex.v2.UserInput[] = [...(text ? [{ type: "text" as const, text, text_elements: [] }] : []), ...images.map((a) => ({ type: "localImage" as const, path: a.path })), ...extra, ...mentioned];
    if (!session.title) this.updateSession(sessionId, { title: (text || "图片").slice(0, 60) });
    // An explicit card answer belongs to one question and waits for its own native receipt. Ordinary
    // typed messages retain their existing meaning. A system notification cannot answer for the person.
    const previous = again ? this.store.getItem(again) : undefined;
    const report = workerReport(previous);
    const asyncAnswer = previous?.type === "user" ? previous.asyncAnswer : options.asyncAnswer;
    if (previous?.type === "user" && asyncAnswer && !previous.delivery && previous.raw?.itemId)
      throw Object.assign(new Error("原答复已经送达，无需重新发送。"), { code: "conflict" });
    if (!asyncAnswer && (!again || personsMessage(previous))) this.asks.closeAsync(sessionId);
    const binding = {
      ...(options.responsibilityFollowUp ? { responsibilityFollowUp: options.responsibilityFollowUp } : {}),
      ...(asyncAnswer ? { asyncAnswer } : {}),
    };
    const setDelivery = (itemId: Id, delivery: UserDelivery | undefined) => this.updateItem(itemId, (it) => (it.type === "user" ? withDelivery(it, delivery) : it));
    let row = again;
    const steerTurn = st.activeTurnId;
    if (steerTurn) {
      delete st.failover;
      // Studio's row from the start; Codex echoes the id back with the message once it read it (events.ts).
      if (row) setDelivery(row, "waiting");
      else {
        const pictures = images.map((a) => ({ id: a.id, path: a.path }));
        row = this.appendItem(sessionId, { type: "user", text, ...binding, ...(options.fromPerson ? { fromPerson: true } : {}), ...(options.desktopInput ? { desktopInput: true as const } : {}), ...(options.purpose ? { messagePurpose: options.purpose } : {}), ...(options.communication ? { communication: options.communication } : {}), ...(pictures.length ? { images: pictures } : {}), delivery: "waiting" }, { method: "user/steer", turnId: steerTurn }).id;
      }
      const clientId = asyncAnswer ? ASYNC_ANSWER_CLIENT + row : randomUUID();
      const entry = { itemId: row, kind: "steer" as const, input };
      st.sent.set(clientId, entry);
      try {
        this.assertCurrentMessage(sessionId, row, options.confirmedEarly);
        await this.verifyDeliveryTools(handle, this.requireSession(sessionId), session.runtimeRef!, options.purpose ?? "work");
        this.assertCurrentMessage(sessionId, row, options.confirmedEarly);
        options.beforeDispatch?.();
        // turn/completed can land during MCP verification. afterTurn is queued behind this send and owns any
        // unread row, including the distinction between a person's follow-up and a paused inbox message.
        if (st.activeTurnId !== steerTurn || st.sent.get(clientId) !== entry) return { mode: "start" };
        if (options.purpose === "inquiry") {
          const activeId = st.turns.get(steerTurn);
          const active = activeId && this.store.getItem(activeId);
          if (!active || active.type !== "turn" || !active.request?.execution?.verified || active.request.execution.mode !== "read-only") {
            throw Object.assign(new Error("本次只读询问须等当前回合结束后单独发送。"), { code: "conflict" });
          }
        }
        const latest = this.writable(sessionId);
        if (latest.runtimeRef !== session.runtimeRef || latest.profileId !== session.profileId || this.staleThreadPolicy(handle, latest, options.purpose)) {
          throw Object.assign(new Error("当前回合仍在使用旧权限，请等回合结束后重试。"), { code: "conflict" });
        }
        this.recordAnswerAttempt(clientId);
        await handle.client.request("turn/steer", { threadId: session.runtimeRef!, expectedTurnId: steerTurn, input, clientUserMessageId: clientId });
        // An async question answered while its turn still runs: the session runs again (unless something else waits).
        if (this.store.getSession(sessionId)?.status === "awaiting-answer") this.asks.afterAnswer(sessionId);
        if (options.now) await this.sendNow(sessionId, row);
        return { mode: "steer" };
      } catch (err) {
        // The turn ended meanwhile and afterTurn took the message on to the next turn: it is on its way.
        if (st.sent.get(clientId) !== entry) return { mode: "start" };
        if (!st.activeTurnId && err instanceof RpcError && /expectedTurnId does not match the active turn/i.test(err.message)) return { mode: "start" };
        st.sent.delete(clientId);
        // The turn ended as the message went out (its turn/completed not handled yet): it starts the next turn instead
        // of failing (2026-10-21: "turn/steer: no active turn to steer").
        if (!/no active turn/i.test(err instanceof Error ? err.message : String(err))) {
          setDelivery(row, "unsent");
          throw err;
        }
      }
    }
    // A row shown already goes with an id, so its echo settles it rather than adding another.
    if (!row && (options.fromPerson || options.communication)) row = this.appendItem(sessionId, { type: "user", text, ...binding, ...(options.fromPerson ? { fromPerson: true } : {}), ...(options.desktopInput ? { desktopInput: true as const } : {}), ...(options.communication ? { communication: options.communication } : {}), messagePurpose: options.purpose ?? "work",
      ...(images.length ? { images: images.map((a) => ({ id: a.id, path: a.path })) } : {}), delivery: "waiting" }, { method: "user" }).id;
    const clientId = row ? asyncAnswer ? ASYNC_ANSWER_CLIENT + row : randomUUID() : undefined;
    if (row && clientId) {
      st.sent.set(clientId, { itemId: row, kind: "start", input });
    }
    // Status and the active turn come from turn/started and turn/completed: a short turn can finish before this
    // response arrives, so setting them here would leave the session stuck in "running".
    const checkDispatch = () => {
      this.requireLeadThread(this.writable(sessionId));
      if (row) this.assertCurrentMessage(sessionId, row, options.confirmedEarly);
      else if (!options.beforeDispatch) this.assertExecutionReady(sessionId, options.purpose, options.confirmedEarly);
      options.beforeDispatch?.();
    };
    try {
      const tier = await this.serviceTier(session);
      const purpose = options.purpose ?? "work";
      const prefs = readModelPrefs(this.store)[session.profileId];
      const startTurn = async (threadId: Id) => {
        checkDispatch();
        await this.verifyDeliveryTools(handle, this.requireSession(sessionId), threadId, purpose);
        const bot = await this.pendingBotContext(sessionId, row ? [row] : []);
        checkDispatch();
        this.checkBotHome(sessionId);
        if (row) setDelivery(row, asyncAnswer || report ? "waiting" : undefined);
        queueMessagePurpose(this.store, sessionId, purpose, false, !!row && isBotConversationInput(this.store.getItem(row)));
        const outbound = [...input];
        const current = this.requireSession(sessionId);
        const queue = !asyncAnswer && prefs?.failover && purpose === "work" && this.canFailover(current) ? fallbackQueue(this.options.profiles, prefs, current.profileId) : [];
        // Never attach progress to a steer, a retry on a different thread, or a question/notification.
        const sent = clientId && st.sent.get(clientId);
        if (sent && !queue.length && !asyncAnswer && purpose === "work" && options.progressForAnswer) {
          const progress = options.progressForAnswer();
          sent.received = progress?.received;
          if (progress) outbound.push({ type: "text", text: progress.text, text_elements: [] });
        }
        if (bot) outbound.push({ type: "text", text: bot.text, text_elements: [] });
        const send = (key?: string) => this.requestTurn(handle, current, purpose, { threadId, input: outbound, ...(key ? { clientUserMessageId: key } : {}), ...this.turnOptions(current, purpose, row), ...tier });
        if (!queue.length) {
          const started = await send(clientId);
          if (sent && report) sent.report = { handle, threadId, turnId: started.turn.id };
        } else {
          // Never consult a backup's own chain. Only the original channel's explicit list is authorized for this input.
          let expected = current;
          const beforeSeq = this.store.lastItemSeq(sessionId);
          const valid = () => {
            const latest = this.writable(sessionId);
            if (!this.stillBound(expected, st) || st.activeTurnId || !this.canFailover(latest) || !isDeepStrictEqual(latest.options, expected.options)
                || latest.taskId !== current.taskId || latest.cwd !== current.cwd || latest.workspaceId !== current.workspaceId) throw new Error("会话已变化，已取消故障转移。");
            this.assertExecutionReady(sessionId, purpose, options.confirmedEarly);
            options.beforeDispatch?.();
          };
          const allowed = () => fallbackQueue(this.options.profiles, readModelPrefs(this.store)[current.profileId], current.profileId);
          await startWithFailover(st, clientId, send, reason => {
            if (!queue.some(p => allowed().some(t => t.id === p.id))) return;
            return async key => {
              if (st.failover) st.failover.preparing = true;
              while (queue.length) {
                const candidate = queue.shift()!;
                const target = allowed().find(t => t.id === candidate.id);
                if (!target) continue;
                const check = () => {
                  if (st.failover?.clientId !== key || !allowed().some(t => isDeepStrictEqual(t, target))) throw new Error("故障转移已取消。");
                  valid();
                };
                check();
                const source = this.profile(expected.profileId);
                this.appendItem(sessionId, { type: "notice", level: "warning", message: `故障转移：${source.label} ${reason}，正在尝试 ${target.label}。` }, { method: "turn/failover" });
                let ready;
                try {
                  ready = await this.prepareBackup(expected, target, check);
                } catch (err) {
                  check();
                  if (!queue.length) throw err;
                  this.appendItem(sessionId, { type: "notice", level: "warning", message: `${target.label} 启动失败，继续尝试下一渠道。` }, { method: "turn/failover" });
                  continue;
                }
                check();
                const history = this.store.listItems(sessionId).filter(i => i.seq <= beforeSeq && i.id !== row && (i.type !== "user" || !i.delivery));
                const digest = this.sessionPolicy.buildHandoffDigest(history, {
                  sessionId, fromRuntime: "codex", fromLabel: this.profile(current.profileId).label, fromModel: current.options.model,
                  toRuntime: "codex", toLabel: target.label, toModel: ready.options.model, cwd: ready.cwd, isolatedCwd: !!current.cwd,
                });
                const context = digest.initialRequest || digest.recentTurns || digest.editedFiles ? digest.text : "";
                const retryInput = context ? [{ type: "text" as const, text: composeHandoffContext(text, context), text_elements: [] }, ...outbound.slice(text ? 1 : 0)] : outbound;
                expected = this.updateSession(sessionId, { profileId: target.id, runtimeRef: ready.threadId, options: ready.options });
                if (st.failover) st.failover.preparing = false;
                queueMessagePurpose(this.store, sessionId, purpose, false);
                return this.requestTurn(ready.handle, expected, purpose, { threadId: ready.threadId, input: retryInput, clientUserMessageId: key, ...this.turnOptions(expected, purpose, row), ...ready.tier });
              }
              throw new Error("没有可用的备用渠道。");
            };
          }, err => {
            if (!this.stillBound(expected, st) || st.activeTurnId || this.requireSession(sessionId).status !== "running") return;
            this.appendItem(sessionId, { type: "error", message: String(err) }, { method: "turn/failover" });
            this.setStatus(sessionId, "error");
            void this.afterTurn(sessionId);
          });
        }
        bot?.delivered();
      };
      try {
        await startTurn(session.runtimeRef!);
      } catch (err) {
        if (!(err instanceof RpcError) || (err.method !== "turn/start" && err.method !== "mcpServerStatus/list")) throw err;
        if (err.message === `${err.method}: thread not found: ${session.runtimeRef}`) {
          const current = this.requireSession(sessionId);
          if (!current.runtimeRef || current.runtimeRef !== session.runtimeRef || current.profileId !== session.profileId) throw err;
          if (this.isEmptyRecoverableThread(current, row)) {
            const recovered = await this.recoverEmptyBotThread(handle, current, row, checkDispatch);
            if (!recovered) throw err;
            await startTurn(recovered);
          } else {
            // An explicit "thread not found" did not start a turn. Reattach the existing history and retry that input.
            checkDispatch();
            if (!await this.resumeThread(handle, current, purpose, { retryingTurnStart: true })) throw err;
            await startTurn(current.runtimeRef);
          }
        } else {
          const current = this.requireSession(sessionId);
          if (err.code !== -32603 || !row || !clientId || purpose !== "work" || !current.botLeadTerm ||
              !current.runtimeRef || current.runtimeRef !== session.runtimeRef ||
              !st.sent.has(clientId) || !this.isEmptyRecoverableThread(current, row) ||
              !await this.nativeLeadThreadIsEmpty(handle, current.runtimeRef) ||
              !st.sent.has(clientId) || !this.isEmptyRecoverableThread(current, row)) throw err;
          // Keep the original message and request identity. A rejected RPC can be retried only after confirming
          // the same native thread has no turn. An uncertain outcome or an existing turn must be reconciled.
          this.appendItem(sessionId, { type: "notice", level: "warning", message: `主控首轮请求被运行时拒绝，已核对原会话没有开工，正在重试一次。 ${err.message.slice(0, 500)}` }, { method: "turn/start-retry" });
          await startTurn(current.runtimeRef);
        }
      }
    } catch (err) {
      if (row && clientId) {
        // A native echo is stronger evidence than a lost turn/start response. Do not offer a second send.
        if ((asyncAnswer || report) && !st.sent.has(clientId)) {
          const message = this.store.getItem(row);
          if (message?.type === "user" && !message.delivery && message.raw?.itemId) return { mode: "start" };
        }
        st.sent.delete(clientId);
        setDelivery(row, "unsent");
      }
      throw err;
    }
    return { mode: "start" };
  }

  private canFailover(s: Session): boolean {
    return s.kind === "main" && s.writer === "workbench" && !s.archivedAt && !s.goal && !s.pendingHandoff && !s.botLeadTerm &&
      !this.leadTask(s.taskId) && !this.sessionPolicy.taskExecutor(this.store, s.taskId) && !this.sessionPolicy.isBotTask(this.store, s.taskId) &&
      !this.store.getKv(SESSION_WORKTREE_SWITCH_PREFIX + s.id);
  }

  /** Prepare the target before moving the Studio session. The old binding survives startup failures. */
  private async prepareBackup(source: Session, target: ModelProfile, check: () => void) {
    const handle = await this.handleFor(target.id, "server");
    const prefs = readModelPrefs(this.store)[target.id];
    const choices = applyModelPrefs(await this.choices(target.id), prefs);
    const defaults = fillDefaults({}, choices, prefs);
    const model = choices.models.find(m => m.id === defaults.model) ?? choices.models.find(m => m.isDefault) ?? choices.models[0];
    // An automatic handoff may not adopt a more permissive default from the backup.
    const options: SessionOptions = { ...defaults, model: model?.id ?? target.model ?? undefined, permission: source.options.permission ?? CODEX_DEFAULT_PERMISSION,
      ...(source.options.executionMode ? { executionMode: source.options.executionMode } : {}),
      ...(source.options.executionPin ? { executionPin: source.options.executionPin } : {}),
      ...(source.options.followsTask ? { followsTask: true } : {}),
      ...(source.options.standardPermissionPinned ? { standardPermissionPinned: true } : {}), mcp: source.options.mcp };
    const cwd = source.cwd ?? this.store.getWorkspace(source.workspaceId)?.path;
    if (!cwd) throw new Error("找不到会话所属的项目目录。");
    const lead = await this.leadConfig(handle, source.taskId, cwd, source.workspaceId, false, isManagedPeer(this.store, source), options);
    const permissions = this.permissions(options, source.taskId);
    const token = isolatedOrderOwner(this.store, source.taskId) ? undefined : this.options.identities?.tokenFor(source.id);
    const params = this.threadParams(target, token, cwd);
    const developerInstructions = this.sessionPolicy.botSessionPrompt(this.store, source.id) ?? this.startInstructions(source);
    check();
    const started = await handle.client.request("thread/start", {
      cwd, ...permissions, ...params, config: { ...params.config, ...lead.config },
      ...(options.model ? { model: options.model } : {}), ...(developerInstructions ? { developerInstructions } : {}),
    });
    const threadId = started.thread.id;
    this.verifyThreadAccess(started, permissions, lead.policyKey, source.taskId, isManagedPeer(this.store, source));
    try {
      check();
      if (lead.config && permissions.sandbox === "read-only" && permissions.approvalPolicy === "never") {
        if (!isDeepStrictEqual(started.sandbox, { type: "readOnly", networkAccess: false }) || started.approvalPolicy !== "never") throw new Error("备用渠道未确认只读权限。");
      }
      const next = { ...source, profileId: target.id, runtimeRef: threadId, options };
      await this.verifyDeliveryTools(handle, next, threadId, "work");
      const tier = await this.serviceTier(next);
      check();
      if (lead.config && permissions.sandbox === "read-only" && permissions.approvalPolicy === "never") this.store.setKv(`codex-lead-readonly:${source.id}`, threadId);
      this.rememberThreadPolicy(handle, threadId, lead.policyKey);
      return { handle, threadId, options, cwd, tier };
    } catch (err) {
      void handle.client.request("thread/unsubscribe", { threadId }, { timeoutMs: 5000 }).catch(() => undefined);
      throw err;
    }
  }

  private async nativeLeadThreadIsEmpty(handle: CodexServerHandle, threadId: Id): Promise<boolean> {
    try {
      try {
        const { thread } = await handle.client.request("thread/read", { threadId, includeTurns: true }, { timeoutMs: 5000 });
        return thread.id === threadId && thread.status.type === "idle" && thread.turns.length === 0;
      } catch (error) {
        if (!(error instanceof RpcError) || error.method !== "thread/read" || error.code !== -32601) return false;
      }
      // Some app-server builds cannot list turns. Their local rollout for a thread with no work has only metadata.
      const { thread } = await handle.client.request("thread/read", { threadId, includeTurns: false }, { timeoutMs: 5000 });
      if (thread.id !== threadId || thread.status.type !== "idle" || !thread.path?.endsWith(".jsonl")) return false;
      const info = await stat(thread.path);
      if (!info.isFile() || info.size > 128 * 1024) return false;
      const records = (await readFile(thread.path, "utf8")).trim().split(/\r?\n/);
      if (records.length !== 1) return false;
      const record = JSON.parse(records[0]!);
      return record.type === "session_meta" && record.payload?.id === threadId;
    } catch {
      return false;
    }
  }

  private isEmptyRecoverableThread(session: Session, sendingRow?: Id): boolean {
    const { id, runtimeRef } = session;
    const current = this.store.getSession(id);
    return !!current && current.runtimeRef === runtimeRef && !current.archivedAt && current.writer === "workbench" && current.status === "idle" && !current.goal &&
      (this.sessionPolicy.isBotHome(this.store, id) || (current.botLeadTerm ? !!this.sessionPolicy.botSessionPrompt(this.store, id) && !!activeManagementTerm(this.store, current)
        : this.threadPolicyKey(current.taskId, current.workspaceId, false, current.options) !== undefined)) &&
      !this.store.getKv(CODEX_PROMOTED_THREAD_PREFIX + id) &&
      !this.store.findItems(id, "turn", {}, { limit: 1 }).length && !this.store.findItems(id, "agent", {}, { limit: 1 }).length &&
      !this.store.findItems(id, "user").some((item) => item.type === "user" && item.id !== sendingRow && !item.delivery);
  }

  private missingThreadOnResume(error: unknown, threadId: Id | null | undefined): boolean {
    return !!threadId && error instanceof RpcError && error.method === "thread/resume" &&
      (error.message === `thread/resume: thread not found: ${threadId}` || error.message === `thread/resume: no rollout found for thread id ${threadId}`);
  }

  private async recoverEmptyBotThread(handle: CodexServerHandle, session: Session, sendingRow: Id | undefined, checkDispatch: () => void): Promise<Id | undefined> {
    const { id, runtimeRef: threadId } = session;
    const stillEmpty = () => this.isEmptyRecoverableThread(session, sendingRow);
    if (!threadId || !stillEmpty()) return;

    const { policyKey, ...config } = await this.resumeConfig(handle, session);
    const permissions = this.permissions(session.options, session.taskId);
    checkDispatch();
    if (!stillEmpty()) return;
    // Codex may have a rollout even if Studio missed its turn events. Reattach to it before considering a fresh thread.
    try {
      const resumed = await handle.client.request("thread/resume", { threadId, ...config, ...permissions, excludeTurns: true });
      if (resumed.thread.id !== threadId || resumed.thread.status.type !== "idle") return;
      if (this.staleThreadPolicy(handle, session)) await this.reloadRestrictedThread(handle, threadId, resumed, config.config, this.turnOptions(session).sandboxPolicy, checkDispatch, permissions);
      this.rememberThreadPolicy(handle, threadId, policyKey);
      this.blockedRestores.delete(id);
      return threadId;
    } catch (error) {
      if (!this.missingThreadOnResume(error, threadId)) throw error;
    }

    checkDispatch();
    if (!stillEmpty()) return;
    const workspace = this.store.getWorkspace(session.workspaceId);
    const cwd = session.cwd ?? workspace?.path;
    if (!cwd) return;
    const params = this.threadParams(this.profile(session.profileId), undefined);
    const developerInstructions = config.developerInstructions ?? this.sessionPolicy.botTaskInstructions(this.store, session.taskId);
    const started = await handle.client.request("thread/start", {
      cwd, ...permissions, ...params, config: { ...params.config, ...config.config },
      ...(session.options.model ? { model: session.options.model } : {}),
      ...(developerInstructions ? { developerInstructions } : {}),
    });
    try {
      checkDispatch();
      if (!stillEmpty()) return;
      this.verifyThreadAccess(started, permissions, policyKey, session.taskId, isManagedPeer(this.store, session));
      if (permissions.sandbox === "read-only" && permissions.approvalPolicy === "never") this.store.setKv(`codex-lead-readonly:${id}`, started.thread.id);
      this.blockedRestores.delete(id);
      this.updateSession(id, { runtimeRef: started.thread.id });
      this.rememberThreadPolicy(handle, started.thread.id, policyKey);
      return started.thread.id;
    } finally {
      if (this.store.getSession(id)?.runtimeRef !== started.thread.id) {
        await handle.client.request("thread/unsubscribe", { threadId: started.thread.id }, { timeoutMs: 5000 }).catch(() => undefined);
      }
    }
  }

  /**
   * 立即发送 (2026-11-02): Codex reads a steered message at its next step — while a command runs, only once it is done.
   * As the TUI's "press esc to interrupt and send immediately": the turn is interrupted, and the messages it did not
   * read go on as the next turn (afterTurn).
   */
  async sendNow(sessionId: Id, itemId: Id): Promise<void> {
    const session = this.writable(sessionId);
    if (!session.runtimeRef) return;
    // Restored first: after a Host restart the running turn is known only once the thread is resumed.
    const handle = await this.handleFor(session.profileId, session);
    const st = this.sessionState(sessionId);
    const waitingFor = () => [...st.sent.values()].some((m) => m.itemId === itemId && m.kind === "steer");
    if (!waitingFor()) return;
    await this.confirmActiveTurn(handle, session);
    // After the await: the thread may be another one now, or the turn over (its unread messages are settled already).
    const current = this.writable(sessionId);
    if (current.runtimeRef !== session.runtimeRef || current.profileId !== session.profileId) throw Object.assign(new Error("Codex 会话已变化，请重试。"), { code: "conflict" });
    if (!st.activeTurnId || !waitingFor()) return;
    this.assertCurrentMessage(sessionId, itemId);
    await handle.client.request("turn/interrupt", { threadId: session.runtimeRef, turnId: st.activeTurnId });
  }

  /** 重新发送 (2026-11-02): a message Codex never read goes again, as the same row; also a held one of Studio's inbox. */
  async resend(sessionId: Id, itemId: Id, images: readonly Attachment[] = [], options: SendOptions = {}): Promise<{ mode: "start" | "steer" }> {
    this.writable(sessionId);
    const item = this.store.getItem(itemId);
    if (item?.type !== "user" || item.sessionId !== sessionId) throw Object.assign(new Error(`message ${itemId} not found`), { code: "not_found" });
    if (item.delivery !== "unsent" && item.delivery !== "held") return { mode: this.sessionState(sessionId).activeTurnId ? "steer" : "start" };
    return this.send(sessionId, item.text, images, [], { ...options, purpose: item.messagePurpose ?? options.purpose, asyncAnswer: item.asyncAnswer }, itemId);
  }

  /**
   * A turn ended with steered messages it never read (stopped, given way to 立即发送, or ended as they came): Codex has
   * dropped them, so they go on as the next turn, as the TUI does — the first starts it, the rest are steered into it.
   * 2026-11-02, the user: a message waiting when 停止 is pressed is sent, not lost (as the Claude Code CLI does too).
   * The person's messages only (2026-11-17): one the inbox brought (a 传话, an answer…) goes back to it, held, and is
   * sent by its rules — after 停止, with the person's next message; before, it started the stopped session again.
   */
  private async afterTurn(sessionId: Id, completed?: { threadId: string; nativeTurnId: string; turnId: string }): Promise<void> {
    const switching = !!this.store.getKv(SESSION_WORKTREE_SWITCH_PREFIX + sessionId);
    const startedNext = await this.withGoalMutation(sessionId, () => this.afterGoalTurn(sessionId));
    if (!startedNext && completed && !switching) void this.samplePromptSuggestion(sessionId, completed);
  }

  /** Best-effort next-prompt prediction via Codex experimental `thread/sample` (Codex 0.165+); older versions ignore quietly. */
  private async samplePromptSuggestion(sessionId: Id, completed: { threadId: string; nativeTurnId: string; turnId: string }): Promise<void> {
    if (!readChatSettings(this.store).promptSuggestions) return;
    const session = this.store.getSession(sessionId);
    if (!shouldSuggestForSession(session) || session!.status !== "idle" || session!.runtimeRef !== completed.threadId) return;
    const st = this.state.get(sessionId);
    if (st?.activeTurnId) return;
    // A delivery notification or the manager reopening a child is not a new prompt from the person.
    // Sampling that transcript can keep the provider busy while the next delivery is already on its way.
    const task = session?.taskId ? this.store.getTask(session.taskId) : undefined;
    if (task?.lead || task?.managerTaskId) {
      const [last] = this.store.findItems(sessionId, "user", {}, { newest: true, limit: 1 });
      if (last?.type !== "user" || !last.fromPerson || last.delivery || last.queueCancelled) return;
    }
    const beforeSeq = this.store.lastItemSeq(sessionId);
    try {
      const handle = await this.handleFor(session!.profileId, { id: sessionId });
      const res = await handle.client.request("thread/sample", {
        threadId: completed.threadId,
        expectedTurnId: completed.nativeTurnId,
        prompt: CODEX_PROMPT_SUGGESTION_PROMPT,
        effort: "low",
      }, { timeoutMs: 15_000 });
      if (!readChatSettings(this.store).promptSuggestions) return;
      const fresh = this.store.getSession(sessionId);
      if (!shouldSuggestForSession(fresh) || fresh!.status !== "idle" || fresh!.runtimeRef !== completed.threadId) return;
      if (this.state.get(sessionId)?.activeTurnId) return;
      const newer = this.store.listItems(sessionId, beforeSeq);
      if (newer.some((it) => it.type === "user" || it.type === "agent" || it.type === "suggestion")) return;
      const text = cleanPromptSuggestion(this.store, sessionId, res?.text);
      if (!text) return;
      this.appendItem(sessionId, { type: "suggestion", text }, { method: "thread/sample", turnId: completed.turnId });
    } catch (err) {
      this.emit("log", `prompt suggestion skipped for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** turn/start may have succeeded even though the connection lost the first input event. */
  private async reconcileProgress(sessionId: Id, st: SessionState) {
    for (const [clientId, sent] of st.sent) {
      if (!sent.report) continue;
      const { handle, threadId, turnId } = sent.report;
      const id = st.turns.get(turnId), turn = id && this.store.getItem(id);
      if (!turn || turn.type !== "turn" || turn.state === "running") continue;
      const history = await handle.client.request("thread/read", { threadId, includeTurns: true }, { timeoutMs: 5000 }).catch(() => undefined);
      // A late echo, a thread replacement or a stop can settle this row during the read.
      if (st.sent.get(clientId) !== sent) continue;
      st.sent.delete(clientId);
      const row = this.store.getItem(sent.itemId);
      if (row?.type !== "user" || row.delivery !== "waiting" || row.sessionId !== sessionId) continue;
      const thread = history?.thread;
      const original = thread?.id === threadId && this.store.getSession(sessionId)?.runtimeRef === threadId
        ? thread.turns.find(t => t.id === turnId) : undefined;
      const echo = original?.items.find(i => i.type === "userMessage" && i.clientId === clientId);
      if (echo) {
        recordCommunication(this.store, row, turn.id);
        if (row.queuedRole) this.consumed?.(row);
        this.updateItem(row.id, it => it.type === "user" ? { ...withDelivery(it, undefined), raw: { ...it.raw, runtime: "codex", method: "user/inbox", turnId, itemId: echo.id } } : it);
        this.emit("message-delivered", sessionId, row.text);
      } else {
        // Never replay an ambiguous input or loop on a broken channel. The inbox rechecks pauses and ownership.
        const retry = !row.progressDelivery && turn.state === "interrupted" && original?.status === "interrupted" &&
          original.itemsView === "full" && !original.items.length && thread?.status.type === "idle";
        this.updateItem(row.id, it => it.type !== "user" ? it : retry ? { ...withDelivery(it, "held"), progressDelivery: "retry" }
          : { ...withDelivery(it, "unsent"), deliveryReason: "无法确认原回合已收到这条进展，请核对后再发送。" });
      }
    }
  }

  private async afterGoalTurn(sessionId: Id): Promise<boolean> {
    const st = this.sessionState(sessionId);
    if (st.sent.size) await this.reconcileProgress(sessionId, st);
    const steered = [...st.sent].filter(([, m]) => m.kind === "steer");
    if (!steered.length) return false;
    for (const [clientId] of steered) st.sent.delete(clientId);
    const switching = !!this.store.getKv(SESSION_WORKTREE_SWITCH_PREFIX + sessionId);
    const left = steered.filter(([, m]) => {
      if (!switching && personsMessage(this.store.getItem(m.itemId))) return true;
      this.updateItem(m.itemId, (it) => (it.type === "user" ? withDelivery(it, "held") : it));
      return false;
    });
    if (!left.length) return false;
    const lost = (from: number, reason?: string) => {
      for (const [, m] of left.slice(from)) {
        this.updateItem(m.itemId, (it) => it.type === "user" && !(it.asyncAnswer && !it.delivery && it.raw?.itemId)
          ? { ...withDelivery(it, "unsent"), ...(reason ? { deliveryReason: reason } : {}) } : it);
      }
    };
    const session = this.store.getSession(sessionId);
    if (!session?.runtimeRef || session.archivedAt || session.writer !== "workbench") { lost(0); return false; }
    try { this.requireLeadThread(session); } catch { lost(0); return false; }
    const [firstId, first] = left[0]!;
    // The rest stay waiting (fresh entries, so a later afterTurn taking them on is seen): steered into the new turn
    // below, or on to the one after it when that turn ends first (its afterTurn).
    const rest = left.slice(1).map(([clientId, m]) => [clientId, { ...m }] as const);
    st.sent.set(firstId, { ...first, kind: "start" });
    for (const [clientId, m] of rest) st.sent.set(clientId, m);
    let handle: CodexServerHandle;
    try {
      handle = await this.handleFor(session.profileId, session);
      this.requireLeadThread(this.writable(sessionId));
      this.assertCurrentMessage(sessionId, first.itemId);
      const firstRow = this.store.getItem(first.itemId);
      const firstPurpose = firstRow?.type === "user" ? firstRow.messagePurpose ?? "work" : "work";
      this.checkGoalPurpose(this.requireSession(sessionId), firstRow?.type === "user" ? firstRow.messagePurpose : undefined);
      const home = await this.syncBotHome(handle, this.requireSession(sessionId));
      const tier = await this.serviceTier(home);
      await this.verifyDeliveryTools(handle, home, session.runtimeRef, firstPurpose);
      const bot = await this.pendingBotContext(sessionId, [first.itemId]);
      this.requireLeadThread(this.writable(sessionId));
      this.checkBotHome(sessionId);
      this.assertCurrentMessage(sessionId, first.itemId);
      this.checkGoalPurpose(this.requireSession(sessionId), firstRow?.type === "user" ? firstRow.messagePurpose : undefined);
      queueMessagePurpose(this.store, sessionId, firstPurpose, false, isBotConversationInput(firstRow));
      this.updateItem(first.itemId, (it) => (it.type === "user" ? withDelivery(it, it.asyncAnswer ? "waiting" : undefined) : it));
      const outbound = bot ? [...first.input, { type: "text" as const, text: bot.text, text_elements: [] }] : first.input;
      const current = this.requireSession(sessionId);
      await this.requestTurn(handle, current, firstPurpose, { threadId: session.runtimeRef, input: outbound, clientUserMessageId: firstId, ...this.turnOptions(current, firstPurpose, first.itemId), ...tier });
      bot?.delivered();
    } catch (err) {
      this.emit("log", `could not send the unread messages of ${sessionId}: ${String(err)}`);
      for (const [clientId] of left) st.sent.delete(clientId);
      lost(0, err instanceof Error ? err.message : String(err));
      return false;
    }
    for (const [clientId, m] of rest) {
      if (st.sent.get(clientId) !== m) continue;
      // The new turn is over already (a short one): what is left starts the next.
      if (!st.activeTurnId) { void this.afterTurn(sessionId); return true; }
      try {
        this.assertCurrentMessage(sessionId, m.itemId);
        this.recordAnswerAttempt(clientId);
        await handle.client.request("turn/steer", { threadId: session.runtimeRef, expectedTurnId: st.activeTurnId, input: m.input, clientUserMessageId: clientId });
      } catch {
        if (!st.activeTurnId && st.sent.get(clientId) === m) void this.afterTurn(sessionId);
        return true;
      }
    }
    return true;
  }

  /** Switches model, effort or permissions; Codex applies them from the next turn (a running turn keeps its own). */
  async setOptions(sessionId: Id, options: SessionOptions, checkLeadEdit?: () => void): Promise<Session> {
    return this.withGoalMutation(sessionId, async () => {
      const session = this.requireSession(sessionId);
      if (checkLeadEdit && this.leadTask(session.taskId)) {
        checkLeadEdit();
        if (options.permission !== "read-only") throw new Error("主控只负责管理与验收，不能直接改写项目。");
        if (session.options.permission !== options.permission) {
          this.requireLeadThread(session);
          if (this.sessionState(sessionId).activeTurnId) throw new Error("请等主控当前轮次结束后再切换权限。");
          const key = `codex-lead-grant:${sessionId}`;
          this.store.deleteKv(key);
        }
        return this.updateSession(sessionId, { options });
      }
      options = this.sessionPolicy.updatedChatOptions(this.store, session, options);
      // Serialize even the first Goal activation with option edits: neither may capture the other's old permissions.
      if (session.goal) {
        const handle = await this.handleFor(session.profileId, session);
        await this.syncGoalSettings(handle, { ...this.writable(sessionId), options });
      }
      // Changing a default never answers an earlier request.
      return this.updateSession(sessionId, { options });
    });
  }

  async getGoal(sessionId: Id): Promise<SessionGoalState> {
    const s = this.requireSession(sessionId);
    if (s.runtime !== "codex") return { goal: null, unavailable: "这个 Agent 尚未接入原生 Goal。" };
    if (s.kind === "sub") return { goal: null, unavailable: "Codex 子 agent 的生命周期由父会话管理，不能单独控制 Goal。" };
    if (!s.runtimeRef) return { goal: null, unavailable: "Codex 会话尚未建立。" };
    return this.readGoal(await this.handleFor(s.profileId, s), s);
  }

  setGoal(sessionId: Id, input: SessionGoalUpdate, beforeDispatch?: () => void): Promise<SessionGoalState> {
    if (input.roundBudget !== undefined) return Promise.reject(Object.assign(new Error("Codex Goal 不支持续跑轮数上限，请使用 Token 预算。"), { code: "bad_request" }));
    const stopVersion = this.goalStopVersions.get(sessionId) ?? 0;
    const check = () => {
      if (input.status !== "paused" && stopVersion !== (this.goalStopVersions.get(sessionId) ?? 0)) throw Object.assign(new Error("会话已停止，这次待开启的 Goal 已取消。"), { code: "bad_request" });
      beforeDispatch?.();
    };
    return this.withGoalMutation(sessionId, async () => {
      check();
      let s = this.goalWritable(sessionId);
      const handle = await this.handleFor(s.profileId, s);
      s = this.goalWritable(sessionId);
      check();
      if (input.status !== "paused") {
        try {
          if (this.blockedRestores.has(sessionId) || this.staleThreadPolicy(handle, s)) await this.resumeThread(handle, s, "work");
          check();
          await this.syncGoalSettings(handle, s);
        } catch (error) {
          if (!input.objective || !(error instanceof RpcError) ||
              (error.message !== `thread/settings/update: thread not found: ${s.runtimeRef}` &&
               error.message !== `thread/resume: thread not found: ${s.runtimeRef}` &&
               error.message !== `thread/resume: no rollout found for thread id ${s.runtimeRef}`)) throw error;
          const recovered = await this.recoverEmptyBotThread(handle, s, undefined, () => {
            this.goalWritable(sessionId);
            check();
          });
          if (!recovered) throw error;
          s = this.goalWritable(sessionId);
          check();
          await this.syncGoalSettings(handle, s);
        }
        this.goalWritable(sessionId);
        check();
        await this.verifyDeliveryTools(handle, this.requireSession(sessionId), s.runtimeRef!, "work");
        this.goalWritable(sessionId);
        check();
        queueMessagePurpose(this.store, sessionId, "work", inTurn(this.requireSession(sessionId).status) && !this.betweenTurns(sessionId));
      }
      const revision = this.goalRevisions.get(sessionId) ?? 0;
      const result = await handle.client.request("thread/goal/set", { threadId: s.runtimeRef!, ...input, origin: "user" });
      if ((this.goalRevisions.get(sessionId) ?? 0) === revision) this.recordGoal(sessionId, result.goal);
      return { goal: this.requireSession(sessionId).goal ?? null };
    });
  }

  clearGoal(sessionId: Id): Promise<SessionGoalState> {
    return this.withGoalMutation(sessionId, async () => {
      const s = this.goalWritable(sessionId), handle = await this.handleFor(s.profileId, s);
      this.goalWritable(sessionId);
      const revision = this.goalRevisions.get(sessionId) ?? 0;
      await handle.client.request("thread/goal/clear", { threadId: s.runtimeRef!, origin: "user" });
      if ((this.goalRevisions.get(sessionId) ?? 0) === revision) this.recordGoal(sessionId, null);
      return { goal: this.requireSession(sessionId).goal ?? null };
    });
  }

  private goalWritable(sessionId: Id): Session {
    const s = this.writable(sessionId);
    if (s.runtime !== "codex") throw Object.assign(new Error("这个 Agent 尚未接入原生 Goal。"), { code: "bad_request" });
    if (s.kind === "sub") throw Object.assign(new Error("Codex 子 agent 的生命周期由父会话管理，不能单独控制 Goal。"), { code: "bad_request" });
    this.requireLeadThread(s);
    return s;
  }

  private checkGoalPurpose(session: Session, purpose?: SendOptions["purpose"]): void {
    if (session.goal?.status === "active" && (purpose === "inquiry" || purpose === "notification")) throw Object.assign(new Error("Goal 正在持续执行，请先暂停续跑，再发起只读询问或通知。"), { code: "bad_request" });
  }

  private withGoalMutation<T>(sessionId: Id, operation: () => Promise<T>): Promise<T> {
    const next = (this.goalMutations.get(sessionId) ?? Promise.resolve()).then(operation, operation);
    this.goalMutations.set(sessionId, next);
    void next.finally(() => { if (this.goalMutations.get(sessionId) === next) this.goalMutations.delete(sessionId); }).catch(() => undefined);
    return next;
  }

  private recordGoal(sessionId: Id, goal: SessionGoal | null): void {
    this.goalRevisions.set(sessionId, (this.goalRevisions.get(sessionId) ?? 0) + 1);
    const s = this.store.getSession(sessionId);
    if (!s || (goal && goal.threadId !== s.runtimeRef)) return;
    if (JSON.stringify(s.goal ?? null) !== JSON.stringify(goal)) this.updateSession(sessionId, { goal });
    this.publish({ type: "session.goal", sessionId, goal });
  }

  private async readGoal(handle: CodexServerHandle, session: Session): Promise<SessionGoalState> {
    const revision = this.goalRevisions.get(session.id) ?? 0;
    try {
      const result = await handle.client.request("thread/goal/get", { threadId: session.runtimeRef! }, { timeoutMs: 5000 });
      // A reply about the old binding (the session was switched, or archived, meanwhile) is not recorded on the new one.
      if (this.sameBinding(session) && (this.goalRevisions.get(session.id) ?? 0) === revision) this.recordGoal(session.id, result.goal);
      return { goal: this.requireSession(session.id).goal ?? null };
    } catch (err) {
      // Reading the panel shouldn't create a thread. An explicit first Goal can recover it.
      if (err instanceof RpcError && err.message === `thread/goal/get: thread not found: ${session.runtimeRef}` && this.sessionPolicy.isBotHome(this.store, session.id) && this.isEmptyRecoverableThread(session)) {
        return { goal: null };
      }
      if ((err instanceof RpcError && err.code === -32601) || /goals feature is disabled|does not support goals/i.test(String(err))) {
        if (this.sameBinding(session)) this.recordGoal(session.id, null);
        return { goal: null, unavailable: "当前 Codex CLI 未提供 Goal，或尚未启用 Goals 功能。" };
      }
      throw err;
    }
  }

  private async syncGoalSettings(handle: CodexServerHandle, session: Session): Promise<void> {
    const saved = this.requireSession(session.id);
    const choices = await this.choices(session.profileId);
    const model = session.options.model ? choices.models.find((m) => m.id === session.options.model) : choices.models.find((m) => m.isDefault);
    const options = { ...session.options, ...(model ? { model: model.id, effort: session.options.effort ?? model.defaultEffort } : {}) };
    // thread/settings/update takes no cwd (ThreadSettingsUpdate); passing it would make the acknowledgement compare paths.
    const tier = await this.serviceTier(session);
    // A queued personal downgrade must reach an already running Goal. Keep the thread stale for a cold reload
    // before its next launch. Settings alone cannot isolate an external MCP server.
    const changingBoundary = this.staleThreadPolicy(handle, { ...session, options });
    if (changingBoundary && (codexLimit(this.store, session.taskId, options) !== "read-only" || !await this.hasOnlyAmoTools(handle, session.runtimeRef!))) {
      throw Object.assign(new Error("请先暂停 Goal，再重新加载此会话的最新权限。"), { code: "conflict" });
    }
    const latest = this.writable(session.id);
    if (latest.runtimeRef !== session.runtimeRef || latest.profileId !== session.profileId || latest.taskId !== session.taskId ||
        !isDeepStrictEqual(latest.options, saved.options) || this.staleThreadPolicy(handle, latest)) {
      throw Object.assign(new Error("Codex 会话或授权已变化，请重试。"), { code: "conflict" });
    }
    const { summary: _summary, cwd: _cwd, ...settings } = this.turnOptions({ ...latest, options });
    await handle.client.updateThreadSettings({ threadId: session.runtimeRef!, ...settings, ...tier });
  }

  /** Stopping or archiving is also a request to stop the next automatic Goal round. */
  private async pauseGoal(sessionId: Id): Promise<void> {
    // Stop takes precedence over queued settings/activation, including a settings RPC still awaiting its event.
    this.goalStopVersions.set(sessionId, (this.goalStopVersions.get(sessionId) ?? 0) + 1);
    const s = this.requireSession(sessionId);
    // Native children may exist only as parent activity; like resume/archive, Goal control belongs to the parent.
    if (s.kind === "sub") return;
    if (!s.runtimeRef) return;
    const handle = await this.handleFor(s.profileId, s);
    const state = await this.readGoal(handle, s);
    if (state.goal?.status !== "active") return;
    const result = await handle.client.request("thread/goal/set", { threadId: s.runtimeRef, status: "paused", origin: "user" }, { timeoutMs: 5000 });
    this.recordGoal(sessionId, result.goal);
  }

  /**
   * The ChatGPT login's quota (the profile with no provider of its own): `account/rateLimits/read`, kept up to date by
   * `account/rateLimits/updated`. Without `refresh` only what was read before (no app-server is started for it).
   */
  async usage(profileId: Id, refresh: boolean): Promise<AccountUsage | null> {
    const profile = this.profile(profileId);
    if (profile.provider !== null) return null;
    if (refresh) {
      try {
        const handle = await this.handleFor(profileId, "server");
        const r = (await handle.client.request("account/rateLimits/read", { excludeResetCreditDetails: true })) as unknown as GetAccountRateLimitsResponse;
        this.usageCache.set(profileId, codexUsage(profile, r.rateLimits));
      } catch (err) {
        this.usageCache.set(profileId, { profileId, label: profile.label, windows: [], note: `读不到用量：${String((err as Error).message ?? err)}`, updatedAt: new Date().toISOString() });
      }
    }
    return this.usageCache.get(profileId) ?? { profileId, label: profile.label, windows: [], note: "展开刷新后显示", updatedAt: null };
  }

  /** 远程额度 (2026-11-06): only what was read before (account/rateLimits/updated, or a refresh). */
  cachedUsage(profileId: Id): AccountUsage | null {
    return this.usageCache.get(profileId) ?? null;
  }

  /** `thread/name/set`: the name the TUI and `codex resume` show as well. */
  async rename(sessionId: Id, title: string): Promise<Session> {
    const session = this.requireSession(sessionId);
    if (session.runtimeRef) {
      const handle = await this.handleFor(session.profileId, session);
      await handle.client.request("thread/name/set", { threadId: session.runtimeRef, name: title });
    }
    return this.updateSession(sessionId, { title });
  }

  /** Models (from the profile's app-server, `model/list`) and permission settings. */
  async choices(profileId: Id, refresh = false): Promise<ProfileChoices> {
    const profile = this.profile(profileId);
    const upstream = profile.upstreamModels;
    const cliModels = upstream ? await this.profileModels(profile, refresh).catch(() => []) : await this.profileModels(profile, refresh);
    let models: ModelOption[] = cliModels;
    if (upstream) {
      const ids = new Set(upstream);
      if (profile.model) ids.add(profile.model);
      const metadata = new Map(cliModels.map(m => [m.id, m]));
      models = [...ids].map(id => metadata.get(id) ?? { id, label: id, efforts: [], isDefault: id === profile.model });
    }
    let effortsPending = false;
    // Third-party Codex servers can return only "none" for a GPT model known to the built-in catalog.
    // Keep the raw caches independent so a failed lookup or later catalog refresh is reversible.
    const builtin = this.options.profiles.find(p => p.id === "codex-default" && p.runtime === "codex");
    const rules = new Map(profile.codexOverrides?.map(rule => [rule.model, rule]));
    if (builtin && builtin.id !== profileId && models.some(m => /^gpt-/i.test(m.id) && !rules.has(m.id))) {
      const reference = await this.gptReference(builtin, refresh);
      effortsPending = !reference;
      models = models.map(model => {
        if (!/^gpt-/i.test(model.id)) return model;
        const source = reference?.find(m => m.id === model.id);
        if (!source?.efforts.length) return model;
        const defaultEffort = model.defaultEffort && source.efforts.includes(model.defaultEffort) ? model.defaultEffort : source.defaultEffort;
        return { ...model, efforts: source.efforts, defaultEffort };
      });
    }
    if (rules.size) {
      models = [...models];
      for (const rule of rules.values()) {
        const index = models.findIndex(m => m.id === rule.model);
        const option: ModelOption = { ...models[index], id: rule.model, label: models[index]?.label || rule.model, efforts: rule.efforts, defaultEffort: rule.defaultEffort };
        if (rule.fast) option.fast = { tier: "priority" };
        else delete option.fast;
        if (index < 0) models.push(option);
        else models[index] = option;
      }
    }
    return { profileId, models, ...(effortsPending ? { effortsPending } : {}), permissions: codexPermissions(), defaultPermission: CODEX_DEFAULT_PERMISSION, source: "cli" };
  }

  private async gptReference(builtin: ModelProfile, refresh = false): Promise<ModelOption[] | null> {
    // A slow optional catalog must not hold the relay open for the full RPC timeout.
    // The shared request can still populate the cache for the next lookup.
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        this.profileModels(builtin, refresh).catch(() => null),
        new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 3000); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  invalidateModelCache(profileId: Id): void {
    for (const cache of [this.modelCache, this.listingModels]) {
      for (const key of cache.keys()) if (key.startsWith(profileId + "|")) cache.delete(key);
    }
  }

  private async profileModels(profile: ModelProfile, refresh = false): Promise<ModelOption[]> {
    const profileId = profile.id;
    // Keyed by the profile's own model too: a channel's model changed in 设置 → 模型 is the default at once.
    const cacheKey = `${profileId}|${profile.model ?? ""}`;
    if (refresh) return this.listModels(profile, cacheKey);
    const cached = this.modelCache.get(cacheKey);
    // An older list is answered at once and asked again behind it (2026-10-23: 开始 and 新会话 waited for it).
    if (cached && Date.now() - cached.at >= 10 * 60_000) this.listModels(profile, cacheKey).catch((err: unknown) => this.emit("log", `could not list the models of ${profileId}: ${String(err)}`));
    return cached ? cached.models : this.listModels(profile, cacheKey);
  }

  /** The profile's models from its app-server (`model/list`) into the cache; one ask at a time per key. */
  private listModels(profile: ModelProfile, cacheKey: string): Promise<ModelOption[]> {
    let asking = this.listingModels.get(cacheKey);
    if (!asking) {
      asking = (async () => {
        const handle = await this.handleFor(profile.id, "server");
        const r = (await handle.client.request("model/list", { includeHidden: false })) as unknown as { data: CodexModel[] };
        const models = r.data.map((m) => toModelOption(m, profile));
        // A profile pinned to a model the list does not show (hidden, or a custom catalog) still offers it.
        if (profile.model && !models.some((m) => m.id === profile.model)) models.unshift({ id: profile.model, label: profile.model, efforts: [], isDefault: true });
        if (this.listingModels.get(cacheKey) === asking) this.modelCache.set(cacheKey, { at: Date.now(), models });
        return models;
      })().finally(() => {
        if (this.listingModels.get(cacheKey) === asking) this.listingModels.delete(cacheKey);
      });
      this.listingModels.set(cacheKey, asking);
    }
    return asking;
  }

  /**
   * 等待回答 with no turn running: request_user_input_async questions a finished turn left open (events.ts,
   * turn/completed). The router lets a message start the next turn then (2026-11-17, the Free 主控).
   */
  betweenTurns(sessionId: Id): boolean {
    // A turn row still running is a turn this Host took over after a restart: activeTurnId comes only with turn/started.
    return this.store.getSession(sessionId)?.status === "awaiting-answer" && !this.sessionState(sessionId).activeTurnId && !this.asks.waiting(sessionId) && !this.store.findItems(sessionId, "turn", { state: "running" }, { limit: 1 }).length;
  }

  /**
   * A message can join the running turn: it is one this Host follows (turn/started gave its id), so turn/steer has it —
   * not a review or a compaction, which Codex keeps to themselves (activeTurnNotSteerable, 2026-11-17).
   */
  steerable(sessionId: Id): boolean {
    const st = this.sessionState(sessionId);
    return !!st.activeTurnId && !this.exclusiveTurn(sessionId);
  }

  /** Normal messages are retried in a new turn. Notices must never outlive this turn or start a server. */
  async remindTurn(sessionId: Id, expectedTurnId: Id, noticeId: Id): Promise<void> {
    const s = this.store.getSession(sessionId), notice = this.store.getItem(noticeId);
    if (s?.status !== "running" || !s.runtimeRef || notice?.type !== "notice" || notice.sessionId !== sessionId ||
        !noticeId.startsWith("i-turn-reminder-") || this.state.get(sessionId)?.activeTurnId !== expectedTurnId || this.exclusiveTurn(sessionId)) return;
    const client = this.liveClients.get(s.profileId);
    if (!client?.isOpen) return;
    await client.request("turn/steer", { threadId: s.runtimeRef, expectedTurnId, clientUserMessageId: noticeId,
      input: [{ type: "text", text: "【AMO 当前回合提醒，不增加操作授权】" + notice.message, text_elements: [] }] });
  }

  exclusiveTurn(sessionId: Id): boolean {
    const st = this.state.get(sessionId);
    return !!(st?.compacting || st?.reviewTurns.size);
  }

  async interrupt(sessionId: Id, options: InterruptOptions = {}): Promise<void> {
    const pending = this.state.get(sessionId);
    if (pending?.failover?.preparing && !options.expectedTurnId) {
      delete pending.failover;
      if (this.requireSession(sessionId).status === "running") this.setStatus(sessionId, "interrupted");
      return;
    }
    if (pending && (!options.expectedTurnId || pending.activeTurnId === options.expectedTurnId)) delete pending.failover;
    const session = this.requireSession(sessionId);
    // Pause even between native rounds, when there is temporarily no activeTurnId.
    let pauseError: unknown;
    if (!options.expectedTurnId) {
      try { await this.pauseGoal(sessionId); } catch (err) { pauseError = err; }
    }
    // A turn this Host took over after a restart is known only once the thread is resumed (handleFor waits for it).
    let handle: CodexServerHandle | undefined;
    if (session.runtimeRef && inTurn(session.status)) {
      try { handle = await this.handleFor(session.profileId, session); await this.confirmActiveTurn(handle, session); }
      catch (err) { this.emit("log", `could not restore ${sessionId} before stopping it: ${String(err)}`); }
    }
    const st = this.sessionState(sessionId);
    // The turn read below belongs to the thread this stop was asked for.
    const latest = this.requireSession(sessionId);
    if (latest.runtimeRef !== session.runtimeRef || latest.profileId !== session.profileId) throw Object.assign(new Error("Codex 会话已变化，请重试。"), { code: "conflict" });
    if (options.beforeHandoff) {
      if (!handle || !options.expectedTurnId || st.activeTurnId !== options.expectedTurnId || !session.runtimeRef || st.unconfirmedActive)
        throw Object.assign(new Error("Codex 无法确认待交接的运行回合，未请求中断。"), { code: "conflict" });
      options.beforeHandoff();
      await handle.client.request("turn/interrupt", { threadId: session.runtimeRef, turnId: options.expectedTurnId });
      return;
    }
    if (options.expectedTurnId && st.activeTurnId !== options.expectedTurnId) return;
    if (!st.activeTurnId && st.unconfirmedActive && session.runtimeRef) {
      throw Object.assign(new Error("Codex 仍在运行这个会话，但暂时无法确认要停止的轮次，请稍后再点停止。"), { code: "conflict" });
    }
    if (!st.activeTurnId || !session.runtimeRef) {
      // No turn to stop, but still 等待回答 for async questions (2026-11-17: the Free 主控's 停止 found nothing and it
      // waited on): the person stops waiting.
      if (options.person && this.betweenTurns(sessionId)) this.asks.endAsyncWait(sessionId);
      if (pauseError) throw pauseError;
      return;
    }
    this.asks.cancelQuestionsOf(sessionId);
    // The person stops waiting for this turn's async questions too (2026-11-17: once the turn stopped, the open card put
    // the session back to 等待回答 until a second 停止). Not when 立即发送 makes the turn give way: they are still asked.
    if (options.person && this.asks.openAsync(sessionId).length) {
      this.asks.dismissAsync(sessionId);
      this.asks.afterAnswer(sessionId);
    }
    // 停止's fallback (2026-11-04, plans/done/message-delivery.md): the app-server is shared by the channel's sessions, so it
    // is not closed; the turn is taken as stopped here, and what the turn had not read becomes 没送到.
    const turnId = st.activeTurnId;
    const grace = this.options.stopGraceMs ?? STOP_GRACE_MS;
    this.armStopGrace(sessionId, grace, () => this.state.get(sessionId)?.activeTurnId === turnId, () => {
      st.activeTurnId = null;
      if (turnId && session.taskId && taskExecutionPermission(this.store, session.taskId)) this.store.setKv("execution.stopping:" + sessionId, turnId);
      this.settleTurn(sessionId, false);
      this.appendItem(sessionId, { type: "notice", level: "warning", message: `点了停止 ${Math.round(grace / 1000)} 秒后 Codex 还没停下，Studio 不再等它，把这一轮记成已停止。发一条消息即可接着对话；还不行的话重启 Studio。` });
      this.setStatus(sessionId, "idle");
    }, "taking it as stopped");
    handle ??= await this.handleFor(session.profileId, session);
    try { await handle.client.request("turn/interrupt", { threadId: session.runtimeRef, turnId }); }
    catch (err) { if (!/no active turn|turn not found/i.test(String(err))) throw err; }
    if (pauseError) throw new Error(`当前回复已请求停止，但 Goal 续跑状态未能确认：${String(pauseError)}`);
  }

  /** Forks with an explicit provider so the fork never falls back to the server default. */
  async fork(sessionId: Id, profileId?: Id, target?: ForkTarget): Promise<Session> {
    const parent = this.requireSession(sessionId);
    this.requireLeadThread(parent);
    if (!parent.runtimeRef) throw new Error(`session ${sessionId} has no thread yet`);
    const profile = this.profile(profileId ?? parent.profileId);
    const handle = await this.handleFor(parent.profileId, parent);
    const cwd = target?.cwd ?? parent.cwd;
    const options = target ? this.sessionPolicy.updatedChatOptions(this.store, parent, target.options ?? parent.options) : parent.options;
    const lead = await this.leadConfig(handle, parent.taskId, cwd ?? this.store.getWorkspace(parent.workspaceId)?.path, parent.workspaceId, false, isManagedPeer(this.store, parent), options);
    const permissions = this.permissions(options, parent.taskId);
    const token = this.options.identities?.issueForThread(this.sessionPolicy.isBotTask(this.store, parent.taskId));
    const params = this.threadParams(profile, token, cwd);
    const forkConfig = target && options.effort ? { model_reasoning_effort: options.effort } : undefined;
    const storedPrompt = this.sessionPolicy.botSessionPrompt(this.store, parent.id);
    const forkBase = storedPrompt && profile.id !== parent.profileId ? this.sessionPolicy.botTaskInstructions(this.store, parent.taskId) : storedPrompt;
    const forkPrompt = cwd !== parent.cwd || profile.id !== parent.profileId && storedPrompt && cwd
      ? this.sessionPolicy.replaceWorktreeInstructions(forkBase ?? this.startInstructions(parent), this.sessionPolicy.sessionWorktreeInstructions(this.store, parent.taskId, cwd, isManagedPeer(this.store, parent))) : forkBase;
    const release = this.events.holdForks(parent.runtimeRef);
    let created: string | undefined;
    try {
      target?.recheck?.();
      const r = await handle.client.request("thread/fork", {
        threadId: parent.runtimeRef, ...params, ...permissions,
        ...(target && options.model ? { model: options.model } : {}),
        ...(target ? { lastTurnId: target.lastTurnId } : {}),
        ...(cwd ? { cwd } : {}),
        ...(forkPrompt ? { developerInstructions: forkPrompt } : {}),
        ...(lead.config || forkConfig ? { config: { ...params.config, ...forkConfig, ...lead.config } } : {}),
      });
      created = r.thread.id;
      this.verifyThreadAccess(r, permissions, lead.policyKey, parent.taskId, isManagedPeer(this.store, parent));
      if (cwd && !await sameDirectory(cwd, r.cwd)) throw new Error("Codex 没有在所选工作目录创建分支。");
      if (target) {
        const last = r.thread.turns.at(-1) ?? (await handle.client.request("thread/turns/list", { threadId: created, limit: 1, sortDirection: "desc" })).data[0];
        if (last?.id !== target.lastTurnId) throw new Error("Codex 未能从这轮回复创建分支，请更新 Codex 后重试。");
      }
      if (target?.title) await handle.client.request("thread/name/set", { threadId: created, name: target.title });
      target?.recheck?.();
      if (this.requireSession(sessionId).archivedAt) throw new Error("原会话已归档，请恢复后重试。");
      const fork = this.events.adoptThread(cwd ? { ...r.thread, cwd } : r.thread, { ...parent, options }, "fork", parent.profileId, target?.title, target?.placement);
      if (forkPrompt) this.store.setKv(this.sessionPolicy.botSessionPromptKey(fork.id), forkPrompt);
      if (lead.config && permissions.sandbox === "read-only" && permissions.approvalPolicy === "never") this.store.setKv(`codex-lead-readonly:${fork.id}`, r.thread.id);
      this.rememberThreadPolicy(handle, r.thread.id, lead.policyKey);
      if (token) this.options.identities!.bind(token, fork.id);
      return fork;
    } catch (err) {
      if (created && !this.findByThread(created)) {
        await handle.client.request("thread/archive", { threadId: created }).catch((archiveError: unknown) => this.emit("log", `could not archive failed fork ${created}: ${String(archiveError)}`));
      }
      throw err;
    } finally {
      release(created);
    }
  }

  /** Archives the session with its forks and subagents, and archives their threads. */
  async archive(sessionId: Id): Promise<Session[]> {
    const ids = new Set<Id>([sessionId]);
    const all = this.store.listSessions();
    for (let oldSize = -1; oldSize !== ids.size;) {
      oldSize = ids.size;
      for (const s of all) if (s.parentId && ids.has(s.parentId)) ids.add(s.id);
    }
    for (const id of ids) if (!this.store.getSession(id)?.archivedAt) await this.pauseGoal(id);
    const changed = this.archiveTree(sessionId);
    await this.finishArchive(changed);
    return changed;
  }

  async finishArchive(sessions: readonly Session[]): Promise<void> {
    for (const s of sessions) {
      if (!s.runtimeRef || s.kind === "sub") continue;
      try {
        const handle = await this.handleFor(s.profileId, s);
        await handle.client.request("thread/archive", { threadId: s.runtimeRef });
      } catch (err) {
        this.emit("log", `thread/archive failed for ${s.id}: ${String(err)}`);
      }
    }
  }

  async releaseSession(sessionId: Id): Promise<void> {
    this.blockedRestores.delete(sessionId);
    this.state.delete(sessionId);
  }

  async unarchive(sessionId: Id): Promise<Session[]> {
    const changed = this.unarchiveTree(sessionId);
    for (const s of changed) {
      if (!s.runtimeRef || s.kind === "sub") continue;
      try {
        const handle = await this.handleFor(s.profileId, s);
        await handle.client.request("thread/unarchive", { threadId: s.runtimeRef });
        await this.resumeThread(handle, s);
      } catch (err) {
        this.emit("log", `thread/unarchive failed for ${s.id}: ${String(err)}`);
      }
    }
    return changed;
  }

  /** Answers a pending approval. Throws if it was already answered here or elsewhere. */
  respondApproval(sessionId: Id, approvalId: string, decision: ApprovalDecision): Promise<void> {
    return this.asks.respondApproval(sessionId, approvalId, decision);
  }

  /** Answers request_user_input or an MCP form (see CodexAsks). */
  answerQuestion(sessionId: Id, itemId: Id, reply: QuestionReply): Promise<void> {
    return this.asks.answerQuestion(sessionId, itemId, reply);
  }

  // ---- CLI features (stage 12, S12-E) -------------------------------------------------------------------------------

  /**
   * Codex has no command line in app-server: its `/` commands are requests. Offered: review mode (review/start) and the
   * project's skills (skills/list); `compact` is Studio's own and maps to thread/compact/start.
   */
  async listCommands(sessionId: Id): Promise<SlashCommandList> {
    const session = this.requireSession(sessionId);
    const workspace = this.store.getWorkspace(session.workspaceId);
    return workspace ? this.commandsFor(session.profileId, session.cwd ? { ...workspace, path: session.cwd } : workspace, true) : { commands: [] };
  }

  async listProfileCommands(profileId: Id, workspace: Workspace, botSkills = false): Promise<SlashCommandList> {
    return this.commandsFor(profileId, workspace, false, botSkills);
  }

  private async commandsFor(profileId: Id, workspace: Workspace, review: boolean, botSkills = false): Promise<SlashCommandList> {
    this.profile(profileId);
    const commands: SlashCommand[] = review ? [
      {
        name: "code-review",
        description: "让 Codex 审查改动：默认审查未提交的改动，也可以写 base <分支>、commit <提交> 或你的审查要求",
        argumentHint: "[base <分支> | commit <提交> | 要求]",
        group: "runtime",
      },
    ] : [];
    try {
      for (const skill of await this.profileSkills(profileId, workspace.path, botSkills)) {
        commands.push({ name: skill.name, description: (skill.shortDescription || skill.description).replace(/\s+/g, " ").trim(), group: "skill", skillPath: skill.path,
          ...(botSkills && skill.pluginId ? { skillPluginId: skill.pluginId } : {}), ...(botSkills && skill.scope ? { skillScope: skill.scope === "repo" ? "project" : "global" } : {}), ...(botSkills && skill.enabled === false ? { skillDisabled: true } : {}) });
      }
      return { commands };
    } catch (err) {
      this.emit("log", `skills/list failed for ${profileId}: ${String(err)}`);
      return { commands, note: `读不到 Codex 的 skills：${String((err as Error).message ?? err)}` };
    }
  }

  private async skills(session: Session): Promise<CodexSkill[]> {
    const cwd = session.cwd ?? this.store.getWorkspace(session.workspaceId)?.path;
    if (!cwd) return [];
    return this.profileSkills(session.profileId, cwd);
  }

  private async profileSkills(profileId: Id, cwd: string, botSkills = false): Promise<CodexSkill[]> {
    const key = `${profileId}|${cwd}`;
    const cached = this.skillCache.get(key);
    if (!botSkills && cached && Date.now() - cached.at < 60_000) return cached.skills;
    const handle = await this.handleFor(profileId, "server");
    const r = (await handle.client.request("skills/list", { cwds: [cwd], ...(botSkills ? { forceReload: true } : {}) })) as unknown as { data: Array<{ skills: CodexSkill[] }> };
    const skills = r.data.flatMap((e) => e.skills);
    const enabled = skills.filter((skill) => skill.enabled !== false);
    this.skillCache.set(key, { at: Date.now(), skills: enabled });
    return botSkills ? skills : enabled;
  }

  /**
   * `compact` → thread/compact/start, `code-review` → review/start (inline), a skill → a turn with the `skill` input
   * (the text says `$name args`, as the Codex TUI writes it). Compaction and review start turns of their own, so they
   * wait for the running turn to end.
   */
  async runCommand(sessionId: Id, name: string, args: string): Promise<SlashCommandResult> {
    // Skills call send(), which already owns this lock.
    if (name === "compact" || name === "code-review") return this.withGoalMutation(sessionId, () => this.runCommandUnlocked(sessionId, name, args));
    return this.runCommandUnlocked(sessionId, name, args);
  }

  private async runCommandUnlocked(sessionId: Id, name: string, args: string): Promise<SlashCommandResult> {
    const session = this.writable(sessionId);
    if (session.runtimeRef) this.requireLeadThread(session, true);
    const st = this.sessionState(sessionId);
    if (name === "compact" || name === "code-review") {
      if (!session.runtimeRef) throw Object.assign(new Error("请先在当前模型渠道发一条消息，再运行此命令。"), { code: "conflict" });
      // Restored first: a turn a took-over app-server still runs is known only once the thread is resumed.
      const handle = await this.handleFor(session.profileId, session);
      if (this.exclusiveTurn(sessionId)) throw Object.assign(new Error("回复还在生成，这一轮结束后再运行这个命令"), { code: "conflict" });
      await this.confirmActiveTurn(handle, session);
      if (st.activeTurnId || st.unconfirmedActive) throw Object.assign(new Error("回复还在生成，这一轮结束后再运行这个命令"), { code: "conflict" });
      // review/start has no sandbox override. A previous work turn may have temporarily changed the thread defaults.
      const verifyReview = name === "code-review" && !!this.threadPolicyKey(session.taskId, session.workspaceId, false, session.options);
      if (verifyReview || this.blockedRestores.has(sessionId) || this.staleThreadPolicy(handle, session)) {
        await this.resumeThread(handle, session, name === "compact" ? "inquiry" : "work", { verifyLoadedPolicy: verifyReview });
      }
      // Everything is checked again after the last await: the reattachment may have found a running turn, and the
      // session, its thread or its permission evidence may have changed meanwhile.
      const current = this.writable(sessionId);
      this.requireLeadThread(current);
      if (current.runtimeRef !== session.runtimeRef || current.profileId !== session.profileId) throw Object.assign(new Error("Codex 会话已变化，请重试。"), { code: "conflict" });
      if (st.activeTurnId || st.unconfirmedActive) throw Object.assign(new Error("回复还在生成，这一轮结束后再运行这个命令"), { code: "conflict" });
      if (this.blockedRestores.has(sessionId) || this.staleThreadPolicy(handle, current)) throw Object.assign(new Error("Codex 尚未确认此会话的最新权限，请稍后重试。"), { code: "conflict" });
      this.assertExecutionReady(sessionId, name === "compact" ? "inquiry" : "work");
      // The person's command opens the turn in the conversation (Codex writes no message of its own for it).
      this.appendItem(sessionId, { type: "user", text: `/${name}${args ? ` ${args}` : ""}` }, { method: "command" });
      if (name === "compact") {
        st.compacting = true;
        try { await handle.client.request("thread/compact/start", { threadId: session.runtimeRef! }); }
        catch (err) { st.compacting = false; throw err; }
      } else {
        const seen = st.turnEvents;
        const r = (await handle.client.request("review/start", { threadId: session.runtimeRef!, target: reviewTarget(args), delivery: "inline" })) as unknown as { turn: { id: string } };
        if (st.turnEvents === seen || st.activeTurnId === r.turn.id) st.reviewTurns.add(r.turn.id);
      }
      return { mode: "start" };
    }
    const skill = (await this.skills(session)).find((s) => s.name === name);
    if (!skill) throw Object.assign(new Error(`Codex 没有 /${name} 这个命令`), { code: "bad_request" });
    const sent = await this.send(sessionId, `$${skill.name}${args ? ` ${args}` : ""}`, [], [{ type: "skill", name: skill.name, path: skill.path }]);
    return { mode: sent.mode };
  }

  /** Where an attached terminal should connect. The token must only travel through an env var. */
  async attachInfo(sessionId: Id, beforeAttach?: () => void): Promise<{ url: string; token: string; threadId: string }> {
    return this.withGoalMutation(sessionId, async () => {
      const s = this.writable(sessionId);
      if (this.leadTask(s.taskId)) throw new Error("主控的本地文件只读，不能接管到终端。");
      if (!s.runtimeRef) throw new Error(`session ${sessionId} has no thread yet`);
      const handle = await this.handleFor(s.profileId, s);
      beforeAttach?.();
      await this.resumeThread(handle, s, "work", { verifyLoadedPolicy: true });
      beforeAttach?.();
      const current = this.writable(sessionId);
      if (s.runtimeRef !== current.runtimeRef || s.profileId !== current.profileId || this.staleThreadPolicy(handle, current)) {
        throw Object.assign(new Error("Codex 尚未确认此会话的最新权限，请等当前工作结束后重试。"), { code: "conflict" });
      }
      return { url: handle.url, token: handle.token, threadId: s.runtimeRef };
    });
  }

  /** Records who may write; used by terminal attach and reclaim. */
  setWriter(sessionId: Id, writer: Session["writer"]): Session {
    return this.updateSession(sessionId, { writer });
  }

  /**
   * The thread is not running (any more): a turn the last Host saw start, and its streaming text and running tools,
   * are over. `notify` adds a line saying the reply was cut off.
   */
  private settleTurn(sessionId: Id, notify: boolean): void {
    this.turnCharges?.cancelSession(sessionId);
    // Approvals are not settled here: the app-server replays the ones still wanted after resubscribing (asks.ts).
    const cut = this.settleLeftovers(sessionId, { restart: notify });
    // Steered and never read (now unsent, or held again for the inbox's): the turn (and Codex's copy of it) is gone.
    const st = this.state.get(sessionId);
    st?.sent.clear();
    if (st) { delete st.clock; st.compacting = false; st.reviewTurns.clear(); }
    if (cut && notify) this.appendItem(sessionId, { type: "notice", level: "warning", message: "这一轮回复被中断了（Host 或 Codex 重启）。发一条消息即可接着对话。" });
  }

  // ---- server events ----------------------------------------------------------------------------------------------

  private attach(handle: CodexServerHandle): void {
    if (this.detaching.started || this.attached.has(handle.client)) return;
    this.liveClients.set(handle.profileId, handle.client);
    // One message Studio cannot handle stays a line in its session (and the log); the server and other sessions go on.
    const notification = (n: codex.ServerNotification) => {
      try {
        if (n.method === "thread/goal/updated" || n.method === "thread/goal/cleared") {
          const s = this.findByThread(n.params.threadId);
          if (s) this.recordGoal(s.id, n.method === "thread/goal/updated" ? n.params.goal : null);
          return;
        }
        this.events.onNotification(handle, n);
      } catch (err) {
        this.events.handlerFailed(n.method, (n.params as { threadId?: string } | undefined)?.threadId, err);
      }
    };
    const request = (r: codex.ServerRequest) => {
      try {
        this.asks.onServerRequest(handle, r);
      } catch (err) {
        this.events.handlerFailed(r.method, (r.params as { threadId?: string } | undefined)?.threadId, err);
        // Unanswered, the turn would wait for ever.
        handle.client.respondError(r.id, -32603, `AMO Studio could not handle ${r.method}`);
      }
    };
    const close = () => {
      detach();
      if (this.liveClients.get(handle.profileId) === handle.client) this.liveClients.delete(handle.profileId);
      this.asks.onConnectionLost(handle.profileId);
      // Steered messages the app-server had not read went with it (2026-11-02).
      for (const [id, st] of this.state) {
        if (this.store.getSession(id)?.profileId !== handle.profileId) continue;
        delete st.clock;
        this.turnCharges?.cancelSession(id);
        for (const m of st.sent.values()) this.updateItem(m.itemId, (it) => (it.type === "user" && it.delivery === "waiting" ? withDelivery(it, unreadDelivery(it)) : it));
        st.sent.clear();
        // An acknowledged command may lose its turn/started on disconnect. Release the router reservation;
        // handleFor will resubscribe and check the actual turn before any new input goes to this thread.
        if (!st.activeTurnId && this.exclusiveTurn(id)) this.setStatus(id, "interrupted");
      }
    };
    const detach = () => {
      handle.client.off("notification", notification);
      handle.client.off("request", request);
      handle.client.off("close", close);
      this.attached.delete(handle.client);
    };
    this.attached.set(handle.client, detach);
    handle.client.on("notification", notification);
    handle.client.on("request", request);
    handle.client.once("close", close);
  }

  /** After a (re)connect, subscribe again to every live thread served by this profile's server. */
  private restore(handle: CodexServerHandle): Promise<void> {
    let pending = this.restoring.get(handle.client);
    if (!pending) {
      pending = this.resubscribe(handle);
      this.restoring.set(handle.client, pending);
      void pending.catch((err: unknown) => this.emit("log", "resubscribe failed: " + String(err)));
    }
    return pending;
  }

  private readonly blockedRestores = new Set<Id>();

  private canDefer(s: Session) {
    return s.status === "idle" && s.writer === "workbench" && s.goal?.status !== "active" && !this.hasBackgroundWork(s.id);
  }

  // Resuming unloaded threads starts their stdio MCP processes, even if the user just
  // requested a model list. An incomplete inventory must never hide a live subscription.
  private async loadedThreads(handle: CodexServerHandle): Promise<Set<Id> | undefined> {
    const ids = new Set<Id>(), seen = new Set<string>();
    let cursor: string | undefined;
    try {
      do {
        if (this.detaching.started || !handle.client.isOpen) return;
        const result = await handle.client.request("thread/loaded/list", { limit: 500, ...(cursor && { cursor }) }, { timeoutMs: 3_000 });
        if (!Array.isArray(result.data) || result.data.some(id => typeof id !== "string")) return;
        for (const id of result.data) ids.add(id);
        if (result.nextCursor == null) return ids;
        cursor = result.nextCursor;
        if (!cursor || typeof cursor !== "string" || seen.has(cursor)) return;
        seen.add(cursor);
      } while (cursor);
    } catch { /* Older servers need the original reattachment path. */ }
  }

  private async openDeferred(handle: CodexServerHandle, id: Id) {
    const threads = this.deferredThreads.get(handle.client), gate = threads?.get(id);
    if (!threads || !gate) return;
    if (gate.pending) return gate.pending;
    const opening = Promise.resolve().then(async () => {
      if (gate.adopted && (await this.loadedThreads(handle))?.has(gate.threadId)) return;
      const current = this.store.getSession(id);
      if (this.detaching.started || !handle.client.isOpen || !current || current.archivedAt ||
          current.profileId !== handle.profileId || current.runtimeRef !== gate.threadId) return;
      try { await this.resumeThread(handle, current, undefined, { background: true }); }
      catch (error) { this.emit("log", `thread/resume failed for ${id}: ${String(error)}`); }
    }).finally(() => { threads.delete(id); this.openingThreads.delete(opening); });
    gate.pending = opening;
    this.openingThreads.add(opening);
    return opening;
  }

  private async resubscribe(handle: CodexServerHandle): Promise<void> {
    const sessions = this.store.listSessions().filter(s => s.profileId === handle.profileId && s.runtimeRef && !s.archivedAt && s.kind !== "sub");
    if (!sessions.length) return;
    const priority = (s: Session) => Number(inTurn(s.status) || s.goal?.status === "active");
    const queue = new DispatchQueue(), pending = new Map<Id, Promise<void>>();
    const inventory = sessions.some(s => this.canDefer(s)) ? this.loadedThreads(handle) : undefined;
    const deferred = new Map<Id, { threadId: Id }>();
    this.deferredThreads.set(handle.client, deferred);
    // Publish every gate before the first RPC. A new thread has no old subscription to wait for.
    for (const s of sessions.sort((a, b) => priority(b) - priority(a))) {
      pending.set(s.id, queue.run(s.id, async () => {
        if (this.detaching.started || !handle.client.isOpen) return;
        try {
          if (inventory && this.canDefer(s) && (await inventory)?.has(s.runtimeRef!) === false) {
            const current = this.store.getSession(s.id);
            if (current && !current.archivedAt && current.profileId === s.profileId &&
                current.runtimeRef === s.runtimeRef && this.canDefer(current)) {
              deferred.set(s.id, { threadId: s.runtimeRef! });
              return;
            }
          }
          if (!this.detaching.started && handle.client.isOpen && this.sameBinding(s)) await this.resumeThread(handle, s, undefined, { background: true });
        } catch (err) {
          this.emit("log", `thread/resume failed for ${s.id}: ${String(err)}`);
        }
      }));
      // Keep running work ahead of later requests, even if all four slots are in use.
      if (priority(s)) queue.prioritize(s.id);
    }
    this.restoringSessions.set(handle.client, { queue, pending });
    try { await Promise.all(pending.values()); }
    finally { this.restoringSessions.delete(handle.client); }
  }

  private async resumeThread(handle: CodexServerHandle, session: Session, purpose?: SendOptions["purpose"], { verifyLoadedPolicy = false, retryingTurnStart = false, background = false } = {}): Promise<boolean> {
    // Reconnecting to an inquiry must not turn it back into a work thread, especially while a reply is streaming.
    const afterInquiry = !!session.runtimeRef && this.store.getKv(CODEX_INQUIRY_THREAD_PREFIX + session.id)?.value === session.runtimeRef;
    const keepInquiry = afterInquiry && (background || purpose === "inquiry") &&
      !this.threadPolicyKey(session.taskId, session.workspaceId, false, session.options) && this.store.getKv(CODEX_PROMOTED_THREAD_PREFIX + session.id)?.value !== session.runtimeRef;
    const options = keepInquiry ? { ...session.options, permission: "read-only" } : session.options;
    const { policyKey: loadedKey, ...config } = await this.resumeConfig(handle, session, options);
    const policyKey = keepInquiry ? undefined : loadedKey;
    if (background) {
      // Several channels can finish config/read together. Keep the network requests concurrent
      // but let the Host serve inbox and desktop events between synchronous Git checks.
      this.nextRestoreCheck = this.nextRestoreCheck.then(() => yieldTurn());
      await this.nextRestoreCheck;
      if (this.detaching.started || !handle.client.isOpen) return false;
    }
    const turnEventsBefore = this.sessionState(session.id).turnEvents;
    const current = this.store.getSession(session.id);
    if (!current || current.archivedAt || !current.runtimeRef || current.runtimeRef !== session.runtimeRef || current.profileId !== session.profileId) return false;
    const threadId = current.runtimeRef;
    const refresh = this.staleThreadPolicy(handle, current, keepInquiry ? "inquiry" : purpose);
    if (this.threadPolicyKey(current.taskId, current.workspaceId, false, current.options) !== policyKey || current.taskId !== session.taskId ||
        current.workspaceId !== session.workspaceId || current.cwd !== session.cwd || !isDeepStrictEqual(current.options, session.options)) {
      this.blockedRestores.add(current.id);
      throw Object.assign(new Error("加载期间会话或执行权限已变化，请重试。"), { code: "conflict" });
    }
    // An automatic reattachment may resume an active Goal. If blocked, an eligible explicit action retries reattachment.
    try {
      const recoveringWork = current.goal?.status === "active" || (!purpose && inTurn(current.status));
      // Subscribing to the old turn lets us observe its real completion. A queued
      // authorization change must block fresh input, not the completion handshake.
      const observing = background && !purpose && current.taskId &&
        (this.store.getKv("execution.wait:" + current.taskId) || this.store.getKv("execution.stopping:" + current.id));
      if (!observing) this.assertExecutionReady(current.id, recoveringWork ? "work" : purpose ?? "inquiry");
    } catch (error) {
      this.blockedRestores.add(current.id);
      throw error;
    }
    const marked = this.store.getKv(CODEX_PROMOTED_THREAD_PREFIX + current.id)?.value === current.runtimeRef;
    const promoted = marked && this.leadTask(current.taskId);
    const restoring = !promoted && (marked || (afterInquiry && !keepInquiry));
    // Idle history already lives in Studio. If the server reports unexpected activity, confirmActiveTurn checks it below.
    const excludeTurns = promoted || !inTurn(current.status) && current.goal?.status !== "active";
    let r = await handle.client.request("thread/resume", { threadId, ...config, ...this.permissions(options, current.taskId), ...(excludeTurns ? { excludeTurns: true } : {}) }).catch((error: unknown) => {
      // A thread created without a turn can still be live in the app-server but have no rollout to resume.
      if (!refresh && this.missingThreadOnResume(error, threadId) && error instanceof Error && /no rollout found/i.test(error.message) && !this.store.findItems(current.id, "turn", {}, { limit: 1 }).length) return null;
      this.blockedRestores.add(current.id);
      throw error;
    });
    if (r && (r.thread.id !== threadId || (policyKey && config.cwd && !await sameDirectory(config.cwd, r.cwd)))) {
      this.blockedRestores.add(current.id);
      throw Object.assign(new Error("Codex 恢复的线程或工作目录与原授权不符，未继续执行。"), { code: "conflict" });
    }
    const expected = this.turnOptions(current).sandboxPolicy;
    const desired = this.permissions(current.options, current.taskId);
    const differentPolicy = policyKey && r && (!isDeepStrictEqual(r.sandbox, expected) || r.approvalPolicy !== desired.approvalPolicy || r.approvalsReviewer !== desired.approvalsReviewer);
    if ((refresh || marked || restoring || differentPolicy) && r) {
      this.blockedRestores.add(current.id);
      if (r.thread.status?.type === "idle" && (await this.readGoal(handle, current)).goal?.status !== "active") {
        const recheck = () => {
          const latest = this.requireSession(current.id);
          if (latest.runtimeRef !== threadId || latest.profileId !== current.profileId || latest.archivedAt || latest.goal?.status === "active"
              || latest.taskId !== current.taskId || latest.workspaceId !== current.workspaceId || latest.cwd !== current.cwd || !isDeepStrictEqual(latest.options, current.options)
              || this.threadPolicyKey(latest.taskId, latest.workspaceId, false, latest.options) !== policyKey) {
            throw Object.assign(new Error("Codex 会话或授权已变化，请重试。"), { code: "conflict" });
          }
          this.assertExecutionReady(current.id, purpose ?? "inquiry");
        };
        if (restoring) {
          // 撤销主控或结束临时询问后，首次接续须冷加载执行会话的配置，确认成功才清除持久标记。
          const permissions = this.permissions(current.options, current.taskId);
          const validate = () => {
            recheck();
            const latest = this.requireSession(current.id);
            if (this.leadTask(latest.taskId) || latest.taskId !== current.taskId || !isDeepStrictEqual(latest.options, current.options)) {
              throw Object.assign(new Error("恢复期间任务权限已变化，请重试。"), { code: "conflict" });
            }
          };
          const previousCwd = r.cwd;
          const reload = async (temporary: boolean) => {
            validate();
            await handle.client.request("thread/unsubscribe", { threadId }, { timeoutMs: 10000 });
            validate();
            const policy = temporary ? { sandbox: "read-only" as const, approvalPolicy: "never" as const, approvalsReviewer: "auto_review" as const } : permissions;
            const settings = !temporary && expected.type === "workspaceWrite" ? { ...config.config,
              "sandbox_workspace_write.writable_roots": expected.writableRoots, "sandbox_workspace_write.network_access": expected.networkAccess,
              "sandbox_workspace_write.exclude_tmpdir_env_var": expected.excludeTmpdirEnvVar, "sandbox_workspace_write.exclude_slash_tmp": expected.excludeSlashTmp,
            } : config.config;
            const result = await handle.client.request("thread/resume", { threadId, ...config, config: settings, ...policy, excludeTurns: true }, { timeoutMs: 10000 });
            validate();
            const readOnly = { type: "readOnly", networkAccess: false };
            const stricter = !temporary && expected.type !== "readOnly" && isDeepStrictEqual(result.sandbox, readOnly);
            const mismatch = result.thread.id !== threadId || result.thread.status?.type !== "idle" ? "线程状态"
              : !await sameDirectory(previousCwd, result.cwd) ? "工作目录"
              : !stricter && !isDeepStrictEqual(result.sandbox, temporary ? readOnly : expected) ? "文件权限（" + result.sandbox.type + "）"
              : result.approvalPolicy !== policy.approvalPolicy || result.approvalsReviewer !== policy.approvalsReviewer ? "审批设置" : undefined;
            if (mismatch) {
              throw Object.assign(new Error("未确认原线程已恢复执行权限，" + mismatch + "与原配置不符。请关闭占用此线程的其他窗口后重试。"), { code: "conflict" });
            }
            if (stricter) {
              validate();
              await handle.client.updateThreadSettings({ threadId, approvalPolicy: permissions.approvalPolicy, approvalsReviewer: permissions.approvalsReviewer, sandboxPolicy: expected });
            }
            return result;
          };
          if (r.approvalPolicy === permissions.approvalPolicy && r.approvalsReviewer === permissions.approvalsReviewer) await reload(true);
          r = await reload(false);
          if (policyKey) await this.verifyLeadTools(handle, threadId);
          validate();
          this.store.deleteKv(CODEX_PROMOTED_THREAD_PREFIX + current.id);
          this.appliedThreadPolicies.get(handle.client)?.delete(threadId);
        } else r = await this.reloadRestrictedThread(handle, threadId, r, config.config, expected, recheck, desired);
        if (afterInquiry) this.store.deleteKv(CODEX_INQUIRY_THREAD_PREFIX + current.id);
        this.rememberThreadPolicy(handle, threadId, policyKey);
      } else if (promoted) {
        if (r.thread.id !== threadId || r.sandbox?.type !== "readOnly" || r.sandbox.networkAccess || r.approvalPolicy !== "never" || r.approvalsReviewer !== "user") {
          throw Object.assign(new Error("Codex 重连时未能确认原地升级线程的只读权限。"), { code: "conflict" });
        }
        await this.verifyLeadTools(handle, threadId);
      } else if (restoring || (purpose && r.thread.status?.type === "idle")) {
        throw Object.assign(new Error("请暂停 Goal，再重新加载此会话的最新权限。"), { code: "conflict" });
      } else if (verifyLoadedPolicy) {
        throw Object.assign(new Error("当前回合仍在使用旧权限，请等回合结束后再接入终端。"), { code: "conflict" });
      }
    }
    this.blockedRestores.delete(current.id);
    if (!r) return false;
    if (policyKey && r.sandbox?.type === "readOnly" && !r.sandbox.networkAccess && r.approvalPolicy === "never") {
      this.store.setKv(`codex-lead-readonly:${current.id}`, threadId);
    }
    const st = this.sessionState(current.id);
    await this.readGoal(handle, current);
    // The session may have been switched to another channel or thread, or archived, while the thread was read: what was
    // learnt belongs to the old binding and is not written to the new one.
    if (!this.stillBound(current, st)) return false;
    let active = (r.thread as { status?: { type?: string } }).status?.type === "active";
    // Turn events that came while the thread was resumed are newer than its answer: they decide activeTurnId.
    if (active && st.turnEvents === turnEventsBefore && !st.activeTurnId) {
      const running = r.thread.turns?.find((turn) => turn.status === "inProgress");
      if (running) st.activeTurnId = running.id;
      else {
        st.unconfirmedActive = true;
        await this.confirmActiveTurn(handle, current).catch((err: unknown) => this.emit("log", `could not confirm the running turn of ${current.id}: ${String(err)}`));
        if (!this.stillBound(current, st)) return false;
      }
    }
    // What is true now, after every await: a turn event says so itself (and has set the status), otherwise the answer
    // stands unless the thread read again was idle (confirmActiveTurn cleared unconfirmedActive) or named its turn.
    const settled = st.turnEvents === turnEventsBefore;
    if (!settled) active = !!st.activeTurnId;
    else if (active) active = !!st.activeTurnId || st.unconfirmedActive;
    if (!active && settled && this.leadTask(current.taskId) && r.thread.status?.type === "idle") endLeadTurn(this.store, current);
    if (!active && settled && r.thread.status?.type === "idle" && this.store.getKv("execution.stopping:" + current.id)) {
      this.store.deleteKv("execution.stopping:" + current.id);
      this.updateSession(current.id, {});
    }
    if (retryingTurnStart) return !active;
    if (!active && settled) {
      st.activeTurnId = null;
      st.unconfirmedActive = false;
      this.settleTurn(current.id, true);
    }
    const status = this.requireSession(current.id).status;
    if (active && !inTurn(status)) this.setStatus(current.id, "running");
    if (!active && settled && inTurn(status)) this.setStatus(current.id, "interrupted");
    return true;
  }

  /** The session still has the thread, channel and state this operation began with (it is not archived, switched or forgotten). */
  private stillBound(session: Session, st: SessionState): boolean {
    return this.sameBinding(session) && this.state.get(session.id) === st;
  }

  /** The session still has the thread and channel an RPC was asked about (and is not archived). */
  private sameBinding(session: Session): boolean {
    const latest = this.store.getSession(session.id);
    return !!latest && !latest.archivedAt && latest.runtimeRef === session.runtimeRef && latest.profileId === session.profileId;
  }

  /**
   * The thread is active but no turn is known (a Host took over a running app-server and thread/resume named none):
   * ask the thread again, for the turn in progress, or for its being idle after all. A turn that started or ended
   * meanwhile is the events' to say.
   */
  private async confirmActiveTurn(handle: CodexServerHandle, session: Session): Promise<void> {
    const st = this.sessionState(session.id);
    if (st.activeTurnId || !st.unconfirmedActive || !session.runtimeRef) return;
    const seen = st.turnEvents;
    const threadId = session.runtimeRef;
    let active = true, turnId: string | undefined;
    try {
      const { thread } = await handle.client.request("thread/read", { threadId, includeTurns: true }, { timeoutMs: 5000 });
      active = thread.status.type === "active";
      turnId = thread.turns.find((turn) => turn.status === "inProgress")?.id;
    } catch { /* the turns come from the list below */ }
    if (active && !turnId) {
      try { turnId = (await handle.client.request("thread/turns/list", { threadId, limit: 5, sortDirection: "desc" }, { timeoutMs: 5000 })).data.find((turn) => turn.status === "inProgress")?.id; }
      catch { /* still unknown: the caller refuses or retries */ }
    }
    if (st.turnEvents !== seen || st.activeTurnId || !this.stillBound(session, st)) return;
    if (turnId) { st.activeTurnId = turnId; st.unconfirmedActive = false; return; }
    if (active) return;
    st.unconfirmedActive = false;
    this.settleTurn(session.id, true);
    if (inTurn(this.requireSession(session.id).status)) this.setStatus(session.id, "interrupted");
  }

  // ---- helpers ----------------------------------------------------------------------------------------------------

  /**
   * Who answers approvals and how commands run, for thread/start and thread/resume. Approvals always go to the person,
   * whatever `approvals_reviewer` their own Codex config sets (an automatic reviewer would answer instead).
   */
  private async syncBotHome(handle: CodexServerHandle, session: Session): Promise<Session> {
    const change = this.sessionPolicy.codexHomeChange(this.store, session);
    if (!change) return session;
    const { id, runtimeRef } = session;
    if (runtimeRef && change.options.permission !== session.options.permission && this.restrictedTask(session.taskId, change.options)) {
      // Updating sandbox settings alone leaves the old thread's MCP servers running.
      const recheck = () => {
        const current = this.writable(id);
        if (current.runtimeRef !== runtimeRef || current.profileId !== session.profileId || this.sessionState(id).activeTurnId || !isDeepStrictEqual(this.sessionPolicy.codexHomeChange(this.store, current), change)) {
          throw Object.assign(new Error("Bot 主聊天配置已变化，请重新发送消息。"), { code: "conflict" });
        }
        if (current.goal?.status === "active") throw Object.assign(new Error("请先暂停 Goal，再切换 Bot 主聊天权限。"), { code: "conflict" });
      };
      const { approvalPolicy, approvalsReviewer, sandboxPolicy } = this.turnOptions({ ...session, ...change });
      if (await this.hasOnlyAmoTools(handle, runtimeRef)) {
        // A new thread has no persisted rollout yet and cannot be resumed.
        recheck();
        await handle.client.updateThreadSettings({ threadId: runtimeRef, approvalPolicy, approvalsReviewer, sandboxPolicy });
      } else {
        const before = await handle.client.request("thread/resume", { threadId: runtimeRef, excludeTurns: true }, { timeoutMs: 10000 });
        await this.readGoal(handle, session);
        const restricted = await this.leadConfig(handle, session.taskId, before.cwd, change.workspaceId, false, false, change.options);
        const config = { ...this.identityConfig(id).config, ...restricted.config };
        await this.reloadRestrictedThread(handle, runtimeRef, before, config, sandboxPolicy, recheck);
      }
      recheck();
      this.store.setKv(`codex-lead-readonly:${id}`, runtimeRef);
      this.rememberThreadPolicy(handle, runtimeRef, this.threadPolicyKey(session.taskId, change.workspaceId, false, change.options));
    }
    return this.updateSession(id, change);
  }

  // Skills and tool checks can yield while the person changes the project's permissions.
  private checkBotHome(id: Id): void {
    if (this.sessionPolicy.codexHomeChange(this.store, this.requireSession(id))) throw Object.assign(new Error("Bot 的项目或权限已变化，请重新发送消息。"), { code: "conflict" });
  }

  private permissions(options: SessionOptions, taskId: Id | null) {
    const p = this.permissionOf(options, taskId);
    return { approvalPolicy: p.approvalPolicy, approvalsReviewer: p.reviewer, sandbox: p.sandbox };
  }

  private verifyThreadAccess(result: Pick<codex.v2.ThreadStartResponse, "sandbox" | "approvalPolicy" | "approvalsReviewer">,
    desired: { sandbox: CodexPermission["sandbox"]; approvalPolicy: string; approvalsReviewer: string }, policyKey: string | undefined, taskId: Id | null, peer: boolean) {
    if (!policyKey) return;
    const expected = desired.sandbox === "read-only" ? { type: "readOnly", networkAccess: false } :
      desired.sandbox === "danger-full-access" ? { type: "dangerFullAccess" } : {
        type: "workspaceWrite", writableRoots: [], networkAccess: !peer && !isolatedOrderOwner(this.store, taskId) && taskExecutionNetworkAccess(this.store, taskId),
        excludeTmpdirEnvVar: true, excludeSlashTmp: true,
      };
    if (!isDeepStrictEqual(result.sandbox, expected) || result.approvalPolicy !== desired.approvalPolicy || result.approvalsReviewer !== desired.approvalsReviewer) {
      throw Object.assign(new Error("Codex 没有确认本次执行权限，未发送任务。请核对沙箱、网络和审批设置。"), { code: "conflict" });
    }
  }

  private permissionOf(options: SessionOptions, taskId: Id | null, workSession?: Session, workItemId?: Id) {
    if (this.leadTask(taskId)) return limitPermission(codexPermission("read-only"), "read-only");
    const limit = codexLimit(this.store, taskId, options, workSession, workItemId);
    if (limit === "read-only") return limitPermission(codexPermission("read-only"), limit);
    return limitPermission(this.nativePermission(options, taskId), limit);
  }

  private nativePermission(options: SessionOptions, taskId: Id | null): CodexPermission {
    if (isolatedOrderOwner(this.store, taskId)) return { approvalPolicy: "never" as const, sandbox: "workspace-write" as const, reviewer: "user" as const };
    // 2026-11-07: 主控 manages tasks and canvases through AMO, never escalates into local file editing.
    if (this.restrictedTask(taskId, options)) return { approvalPolicy: "never" as const, sandbox: "read-only" as const, reviewer: "user" as const };
    const assigned = this.sessionPolicy.assignmentPermission(this.store, taskId);
    const grant = executionGrant(this.store, taskId);
    if (options.executionMode && !grant && taskExecutionPermission(this.store, taskId)) {
      throw Object.assign(new Error("原卡归属或工作范围已变化，请由本人重新确认执行权限。"), { code: "conflict" });
    }
    if (grant && !isOrderWorktreeWorker(this.store, taskId)) {
      if (options.permission !== executionPermissionId(grant.mode, "codex")) throw Object.assign(new Error("执行权限已变化，请等待当前卡刷新后再试。"), { code: "conflict" });
      if (grant.mode === "limited") return { approvalPolicy: "never" as const, sandbox: "workspace-write" as const, reviewer: "user" as const };
      return codexPermission(options.permission);
    }
    if (assigned && assigned !== options.permission) throw Object.assign(new Error("当前会话与机器人接单权限不一致，请核对项目和持卡人。"), { code: "conflict" });
    if (assigned && assigned !== "workspace-write" && !isOrderWorktreeWorker(this.store, taskId)) return codexPermission(assigned);
    if (taskExecutionPermission(this.store, taskId) || isOrderWorktreeWorker(this.store, taskId)) {
      return { approvalPolicy: "never" as const, sandbox: "workspace-write" as const, reviewer: "user" as const };
    }
    const p = codexPermission(options.permission);
    return { approvalPolicy: this.options.approvalPolicy ?? p.approvalPolicy, sandbox: this.options.sandbox ?? p.sandbox, reviewer: p.reviewer };
  }

  private async requestTurn(handle: CodexServerHandle, session: Session, purpose: MessagePurpose, params: codex.v2.TurnStartParams) {
    if (session.taskId && (this.store.getKv("execution.wait:" + session.taskId) || this.store.getKv("execution.stopping:" + session.id))) {
      throw Object.assign(new Error("执行权限调整或原生回合退出尚未确认，未启动新回合。"), { code: "conflict" });
    }
    if (this.staleThreadPolicy(handle, session, purpose) || this.blockedRestores.has(session.id) || params.threadId !== session.runtimeRef) {
      throw Object.assign(new Error("Codex 尚未确认此会话的最新权限，消息未发送。请重试。"), { code: "conflict" });
    }
    const execution = turnExecution(params, purpose, session.taskId ? relayExecutionStamp(this.store, session.taskId) : undefined);
    const before = this.store.lastItemSeq(session.id);
    const seen = this.sessionState(session.id).turnEvents;
    const channel = this.profile(session.profileId).label;
    const automatic = (params.sandboxPolicy?.type === "workspaceWrite" || params.sandboxPolicy?.type === "dangerFullAccess") && session.options.permission === "read-only" && this.leadTask(session.taskId);
    this.recordAnswerAttempt(params.clientUserMessageId);
    const result = await handle.client.request("turn/start", params).catch((error: unknown) => {
      // A transport error may hide a successful start. Only an explicit rejection releases the checkout.
      if (automatic && error instanceof RpcError && !this.sessionState(session.id).activeTurnId) endLeadTurn(this.store, session);
      throw error;
    });
    // Never persist the input or infer a past request from mutable session options. A missed receipt must
    // not turn a successful dispatch into a failure (which could send a second copy).
    try {
      const st = this.state.get(session.id);
      if (st && result.turn?.id?.trim()) {
        const turnId = result.turn.id;
        const id = st.turns.get(turnId);
        const row = id && this.store.getItem(id);
        // A malformed/replayed response cannot replace a previous turn's evidence or attach to a later event.
        if (row && (row.seq <= before || row.sessionId !== session.id || row.type !== "turn" || row.turnId !== turnId || row.request)) return result;
        if (!id && st.turnEvents !== seen) return result;
        if (automatic) this.appendItem(session.id, { type: "notice", level: "info", message: params.sandboxPolicy?.type === "dangerFullAccess"
          ? "执行权限 · 本轮主控按项目授权使用完全访问，下一轮重新检查。" : "执行权限 · 主控本轮可修改工作区文件，下一轮重新检查。" }, { method: "lead/auto-write", turnId });
        execution.verified = !!execution.sandbox && !!execution.approval && !!execution.reviewer &&
          ["inProgress", "completed", "interrupted"].includes(result.turn.status) && !result.turn.error;
        const request = { profileId: session.profileId, channel, model: params.model ?? undefined, effort: params.effort ?? undefined, serviceTier: params.serviceTier ?? undefined, execution };
        if (id) this.updateItem(id, it => it.type === "turn" ? { ...it, request } : it);
        else st.acknowledged = { turnId, request };
      }
    } catch (err) {
      this.emit("log", `could not attach turn settings for ${session.id}: ${String(err)}`);
    }
    return result;
  }

  /**
   * turn/start overrides: permissions (a turn takes a sandbox policy object rather than a mode), the chosen model and
   * effort (they stick for later turns too), and reasoning summaries — models that keep their thinking private (GPT)
   * still show what they thought about.
   */
  private turnOptions(session: Session, purpose?: SendOptions["purpose"], itemId?: Id) {
    const { profileId, options, taskId, workspaceId, cwd } = session;
    // Old sessions can retain an effort no longer available on this channel.
    const profile = this.options.profiles.find(p => p.id === profileId);
    const rule = profile?.codexOverrides?.find(r => r.model === (options.model ?? profile.model));
    const effort = rule && !rule.efforts.includes(options.effort ?? "") ? rule.defaultEffort : options.effort;
    // Only an explicit work turn consumes the user's grant. Resume, forks, unattended Goal settings and effectively read-only tasks stay read-only.
    const taskReadOnly = isTaskEffectivelyReadOnly(this.store, taskId) || isManagedPeer(this.store, session);

    const inquiry = purpose === "inquiry" || (purpose === "notification" && !!executionGrant(this.store, taskId));
    const message = purpose === "work" && itemId && !taskReadOnly && !this.leadTask(taskId) ? this.store.getItem(itemId) : undefined;
    const workPermission = message?.type === "user" && message.sessionId === session.id && message.fromPerson && message.desktopInput &&
        !message.queuedFromDevice && !message.replacesItemId && !message.relayFromSessionId && message.messagePurpose === "work" && options.executionMode !== "limited"
      ? codexTaskWorkPermission(this.store, session, message.createdAt) : undefined;
    const selected: SessionOptions = workPermission ? { ...options, permission: workPermission,
      executionMode: workPermission === "full-auto" ? "full" : workPermission === "workspace-write" ? "standard" : "read-only" } : options;
    const { approvalPolicy, sandbox, reviewer } = taskReadOnly || inquiry || this.leadTask(taskId)
      ? { approvalPolicy: "never", sandbox: "read-only", reviewer: "user" } as const
      : this.permissionOf(selected, taskId, purpose === "work" || purpose === "reopen" ? session : undefined,
        message?.type === "user" && message.sessionId === session.id && message.messagePurpose === "work" ? message.id : undefined);
    const selfTest = !!isolatedOrderOwner(this.store, taskId);
    // A separately authorized network grant applies only to the working turn. Restore,
    // inquiry, lead and review sandboxes remain offline even with the same thread id.
    const approvalNetwork = approvalPolicy === "on-request" && (purpose === "work" || purpose === "reopen") &&
      !selfTest && !isManagedPeer(this.store, session) && taskExecutionNetworkAccess(this.store, taskId, workspaceId);
    const sandboxPolicy: codex.v2.SandboxPolicy =
      sandbox === "danger-full-access"
        ? { type: "dangerFullAccess" }
        : sandbox === "read-only"
          ? { type: "readOnly", networkAccess: approvalNetwork }
          : { type: "workspaceWrite", writableRoots: [], networkAccess: !selfTest && !isManagedPeer(this.store, session) && taskExecutionNetworkAccess(this.store, taskId, workspaceId), excludeTmpdirEnvVar: true, excludeSlashTmp: true };
    const workdir = cwd ?? this.store.getWorkspace(workspaceId)?.path;
    return {
      ...(workdir ? { cwd: workdir } : {}),
      approvalPolicy,
      approvalsReviewer: reviewer,
      sandboxPolicy,
      summary: "auto" as const,
      ...(options.model ? { model: options.model } : {}),
      ...(effort ? { effort } : {}),
    };
  }

  /**
   * The `serviceTier` for turn/start (stage 13, 「Fast」): the model's fast tier when the session asks for it and the
   * model has one; "default" (standard speed) when Fast was turned off, or the model has none. Nothing when Fast was
   * never chosen (the person's own Codex config, `service_tier`, applies), and nothing on a profile with no fast tier
   * at all (DeepSeek and other providers never hear of speed tiers).
   */
  private async serviceTier(session: Session): Promise<{ serviceTier?: string }> {
    const profile = this.profile(session.profileId);
    const rule = profile.codexOverrides?.find(r => r.model === (session.options.model ?? profile.model));
    if (rule && !rule.fast) return { serviceTier: STANDARD_TIER };
    if (session.options.fast === undefined) return {};
    if (rule) return { serviceTier: session.options.fast ? "priority" : STANDARD_TIER };
    let models: ModelOption[];
    try {
      models = (await this.choices(session.profileId)).models;
    } catch {
      return {};
    }
    if (!models.some((m) => m.fast)) return {};
    const model = models.find((m) => m.id === session.options.model) ?? models.find((m) => m.isDefault);
    return { serviceTier: (session.options.fast && model?.fast?.tier) || STANDARD_TIER };
  }

  // Only conversation threads opt in. Reply-only jobs stay tool-free.
  private conversationConfig(profileId: Id, token?: string): CodexConfig {
    return { "tools.update_plan.enabled": readExecutionPlanMode(this.store) !== "off", ...codexAutoCompactConfig(this.store, profileId), ...(token ? McpIdentities.threadConfig(token) : {}) };
  }

  private threadParams(profile: ModelProfile, token: string | undefined, cwd?: string) {
    const base = codexThreadParams(profile);
    return { ...base, config: { ...base.config, ...this.sessionPolicy.codexAgentShell(this.store, cwd), ...this.conversationConfig(profile.id, token) } };
  }

  private leadTask(taskId: Id | null): boolean {
    return !!taskId && this.store.getTask(taskId)?.lead === true;
  }

  private threadPolicyKey(taskId: Id | null, workspaceId: Id, promoting = false, options: SessionOptions = {}): string | undefined {
    if (promoting || this.leadTask(taskId)) return "read-only-lead";
    if (taskId && isTaskEffectivelyReadOnly(this.store, taskId)) return "effective-read-only";
    if (isolatedOrderOwner(this.store, taskId)) return "plane-self-test";
    const mode = codexLimit(this.store, taskId, options);
    const boundary = mode && mode !== "full" ? ":" + mode + ":" + (options.permission ?? CODEX_DEFAULT_PERMISSION) : "";
    const grant = taskExecutionPermission(this.store, taskId);
    const assigned = this.sessionPolicy.assignmentPermission(this.store, taskId);
    const execution = executionGrant(this.store, taskId);
    if (execution) return [execution.mode, execution.scope, taskExecutionNetworkAccess(this.store, taskId, workspaceId)].join(":") + boundary;
    if (assigned && assigned !== "workspace-write") return "assignment:" + assigned + ":" + taskExecutionNetworkAccess(this.store, taskId, workspaceId) + boundary;
    if (grant || isOrderWorktreeWorker(this.store, taskId)) return `${grant ?? "workspace-write"}:${taskExecutionNetworkAccess(this.store, taskId, workspaceId)}` + boundary;
    if (boundary) return "project" + boundary;
  }

  private staleThreadPolicy(handle: CodexServerHandle, session: Session, purpose?: SendOptions["purpose"]): boolean {
    if (session.runtimeRef && purpose !== "inquiry" && this.store.getKv(CODEX_INQUIRY_THREAD_PREFIX + session.id)?.value === session.runtimeRef) return true;
    if (session.runtimeRef && !this.leadTask(session.taskId) && this.store.getKv(CODEX_PROMOTED_THREAD_PREFIX + session.id)?.value === session.runtimeRef) return true;
    const key = this.threadPolicyKey(session.taskId, session.workspaceId, false, session.options);
    return !!key && !!session.runtimeRef && this.appliedThreadPolicies.get(handle.client)?.get(session.runtimeRef) !== key;
  }

  private rememberThreadPolicy(handle: CodexServerHandle, threadId: Id, key: string | undefined): void {
    if (!key) return;
    let policies = this.appliedThreadPolicies.get(handle.client);
    if (!policies) this.appliedThreadPolicies.set(handle.client, policies = new Map());
    policies.set(threadId, key);
  }

  private restrictedTask(taskId: Id | null, options: SessionOptions): boolean {
    return this.sessionPolicy.isReadOnlyTask(this.store, taskId, "codex", options);
  }

  private requireLeadThread(session: Session, beforeResume = false): void {
    if (!this.restrictedTask(session.taskId, session.options)) {
      this.store.deleteKv(`codex-lead-readonly:${session.id}`);
      return;
    }
    // Both ordinary and Bot-held development cards can tighten between turns. Allow only
    // the restore step here. The final check still requires the verified read-only thread.
    if (beforeResume && !this.leadTask(session.taskId) && !this.sessionPolicy.isBotTask(this.store, session.taskId)) {
      const duty = taskExecutionPermission(this.store, session.taskId);
      const held = this.sessionPolicy.taskExecutor(this.store, session.taskId);
      if ((!held || duty === "workspace-write" && !session.startedBy) && isTaskEffectivelyReadOnly(this.store, session.taskId)) return;
      if (!held && !duty && !session.startedBy && session.options.executionMode === "read-only") return;
    }
    if (this.store.getKv(`codex-lead-readonly:${session.id}`)?.value !== session.runtimeRef) {
      throw new Error(this.leadTask(session.taskId)
        ? "这个会话在主控只读限制生效前已启动，请新开主控会话；旧会话不能继续执行。"
        : "这个 Bot 会话没有应用只读限制，请新开聊天继续。");
    }
  }

  /** MCP servers run outside the command sandbox: a read-only lead must not inherit their write tools. */
  private async leadConfig(handle: CodexServerHandle, taskId: Id | null, cwd: string | undefined, workspaceId: Id, promoting = false, managedPeer = false, options: SessionOptions = {}): Promise<{ config?: CodexConfig; policyKey?: string }> {
    const mode = codexLimit(this.store, taskId, options);
    const bot = this.sessionPolicy.isBotTask(this.store, taskId);
    const selfTest = isolatedOrderOwner(this.store, taskId);
    const taskReadOnly = !!taskId && isTaskEffectivelyReadOnly(this.store, taskId);
    const worktreeWorker = managedPeer || taskReadOnly || !!taskExecutionPermission(this.store, taskId) || isOrderWorktreeWorker(this.store, taskId) || (!!mode && mode !== "full");
    const lead = promoting || this.leadTask(taskId);
    const executor = !!this.sessionPolicy.taskExecutor(this.store, taskId);
    const restricted = selfTest || bot || lead || worktreeWorker || executor;
    const managedWorker = !restricted && !!taskId && (() => {
      const task = this.store.getTask(taskId);
      return !!task && (!!task.managerTaskId || isOrderWorker(this.store, task.id));
    })();
    if (!restricted && !managedWorker) return {};
    if (managedWorker) {
      if (!this.options.identities) return {};
      const read = await handle.client.request("config/read", { includeLayers: false, ...(cwd ? { cwd } : {}) }).catch(() => null) as codex.v2.ConfigReadResponse | null;
      const servers = read?.config && typeof read.config === "object" ? read.config.mcp_servers : undefined;
      const amo = servers && typeof servers === "object" && !Array.isArray(servers) ? servers.amo : undefined;
      return amo && typeof amo === "object" && !Array.isArray(amo) ? { config: { "mcp_servers.amo.enabled": true } } : {};
    }
    const policyKey = this.threadPolicyKey(taskId, workspaceId, promoting, options);
    const networkAccess = !managedPeer && !selfTest && !lead && taskExecutionNetworkAccess(this.store, taskId, workspaceId);
    const read = await handle.client.request("config/read", { includeLayers: false, ...(cwd ? { cwd } : {}) }) as codex.v2.ConfigReadResponse;
    if (!read.config || typeof read.config !== "object") throw new Error("无法读取 Codex 配置，不能安全启动受限会话。");
    const config: CodexConfig = {};
    // This automatic run needs an actual Windows sandbox. Apply a per-thread default without changing the user's config.
    const windows = read.config.windows;
    if ((selfTest || worktreeWorker || lead) && process.platform === "win32" && (!windows || typeof windows !== "object" || !("sandbox" in windows))) {
      config["windows.sandbox"] = "unelevated";
    }
    if (selfTest || worktreeWorker || lead) {
      // Thread-level entry points such as native review need the work turn's write boundary, even before the first turn.
      config["sandbox_workspace_write.network_access"] = networkAccess;
      config["sandbox_workspace_write.writable_roots"] = [];
      config["sandbox_workspace_write.exclude_tmpdir_env_var"] = true;
      config["sandbox_workspace_write.exclude_slash_tmp"] = true;
    }
    // These native tools and hooks can act outside the filesystem sandbox; keys verified with `codex features list`.
    for (const feature of ["plugins", "apps", "multi_agent", "multi_agent_v2", "computer_use", "browser_use", "browser_use_external", "in_app_browser", "in_app_local_automation", "hooks", "artifact"]) config[`features.${feature}`] = false;
    config["agents.enabled"] = false;
    if (selfTest || (!lead && (!worktreeWorker || ((bot || executor) && !taskExecutionPermission(this.store, taskId))))) config["features.image_generation"] = false;
    const servers = read.config.mcp_servers;
    if (servers && typeof servers === "object" && !Array.isArray(servers)) {
      // Only amend an existing server: tool settings alone would create an AMO entry with no transport.
      const amo = servers.amo;
      if (!selfTest && amo && typeof amo === "object" && !Array.isArray(amo)) {
        if (this.options.identities) config["mcp_servers.amo.enabled"] = true;
        if (lead) for (const name of LEAD_MANAGEMENT_TOOLS) config[`mcp_servers.amo.tools.${name}.approval_mode`] = "approve";
        if (!managedPeer && worktreeWorker && taskExecutionPermission(this.store, taskId) === "workspace-write") config["mcp_servers.amo.tools.task_git.approval_mode"] = "approve";
      }
      for (const name of Object.keys(servers)) {
        if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error("Codex MCP 服务名无法安全隔离，不能启动只读主控。");
        if (selfTest || name !== "amo" || (bot && !this.options.identities)) config[`mcp_servers.${name}.enabled`] = false;
      }
    }
    return { config, policyKey };
  }

  private async resumeConfig(handle: CodexServerHandle, session: Session, options = session.options): Promise<{ config: CodexConfig; policyKey?: string; cwd?: string; developerInstructions?: string }> {
    this.requireLeadThread(session, true);
    const cwd = session.cwd ?? this.store.getWorkspace(session.workspaceId)?.path;
    const lead = await this.leadConfig(handle, session.taskId, cwd, session.workspaceId, false, isManagedPeer(this.store, session), options);
    const savedPrompt = this.sessionPolicy.botSessionPrompt(this.store, session.id);
    const hasBot = session.botLeadTerm || this.sessionPolicy.isBotTask(this.store, session.taskId) || (!!this.sessionPolicy.taskExecutor(this.store, session.taskId) && !this.leadTask(session.taskId));
    const prompt = hasBot ? this.sessionPolicy.withBotContextGuidance(savedPrompt ?? this.startInstructions(session)) : savedPrompt;
    return { config: { ...this.identityConfig(session.id).config, ...this.sessionPolicy.codexAgentShell(this.store, cwd), ...lead.config }, policyKey: lead.policyKey, ...(cwd ? { cwd } : {}), ...(prompt ? { developerInstructions: prompt } : {}) };
  }

  /** thread/resume applies these settings when the server loads the thread again. */
  private identityConfig(sessionId: Id): { config: CodexConfig } {
    const session = this.requireSession(sessionId);
    const ids = isolatedOrderOwner(this.store, session.taskId) ? undefined : this.options.identities;
    return { config: this.conversationConfig(session.profileId, ids?.tokenFor(sessionId, this.sessionPolicy.isBotTask(this.store, session.taskId))) };
  }

  private async handleFor(profileId: Id, scope: "all" | "server" | Pick<Session, "id"> = "all"): Promise<CodexServerHandle> {
    if (this.detaching.started) throw Object.assign(new Error("工作台正在关闭。"), { code: "conflict" });
    const handle = await this.options.servers.ensure(profileId);
    if (this.detaching.started) throw Object.assign(new Error("工作台正在关闭。"), { code: "conflict" });
    this.attach(handle);
    const all = this.restore(handle), restoring = this.restoringSessions.get(handle.client);
    if (!restoring || scope === "all") await all;
    else if (scope !== "server") {
      // History is queued oldest first. The conversation just opened or messaged should
      // not wait behind every idle subscription. Keep the same gate and binding checks.
      restoring.queue.prioritize(scope.id);
      await restoring.pending.get(scope.id);
    }
    if (typeof scope === "object" && !this.detaching.started) await this.openDeferred(handle, scope.id);
    if (this.detaching.started) throw Object.assign(new Error("工作台正在关闭。"), { code: "conflict" });
    return handle;
  }

  private profile(id: Id): ModelProfile {
    const p = this.options.profiles.find((x) => x.id === id);
    if (!p) throw profileGone(id);
    if (p.runtime !== "codex") throw new Error(`unknown Codex profile ${id}`);
    return p;
  }

  private findByThread(threadId: string): Session | undefined {
    return this.store.findSessionByRuntimeRef("codex", threadId);
  }

  private sessionState(id: Id): SessionState {
    let st = this.state.get(id);
    if (!st) {
      st = newSessionState();
      this.state.set(id, st);
    }
    return st;
  }

}


