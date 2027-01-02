import { freezeBrief, orderCriteria, repairChecks, sharedRunCriterion, type RepairContract } from "../botdata/task-brief.js";
import { assertAutoMember, collaborators } from "../botdata/team-choice.js";
import { groupGrant } from "../orchestration/group-recheck.js";
import { bindPractices, plannedPractices } from "../botdata/experience.js";
import { createHash } from "node:crypto";
import { acceptsBotMessages, botCanSeeProject, TASK_TEST_SCOPES, taskManagement } from "@amo-studio/protocol";
import { isCommon, isObjectId, managementRoot, retainsDelivery, supportsLeadRuntime, TASK_DESCRIPTION_MAX, TASK_PLAN_EXECUTION_PERMISSIONS, TASK_PLAN_MAX_TASKS, wouldCycle, type BotLeadTerm, type BotLeadTermRef, type Id, type MessagePurpose, type PlannedTask, type Session, type Task, type TaskPlan, type TaskHolderSource, type TaskPlanExecutionPermission, type TaskResult } from "@amo-studio/protocol";
import { newId } from "../../store/store.js";
import { plannedModel } from "../../store/rows.js";
import { DispatchQueue } from "../../core/dispatch-queue.js";
import { HostError, sessionMoving, textPreview } from "../../core/shared.js";
import { assignmentContext, prepareCommunication } from "../../core/communication.js";
import { Feature } from "../../core/feature.js";
import { roleFacts } from "../../core/role.js";
import { appointmentRequired, assertDistinctLeadChain, assertHolderOffChain, isLocalLeadSession, leadBotUnavailable } from "../../core/bot-lead-access.js";
import { assignedExecutor, assertProjectAssignment, enabledExecutorBot, saveTaskExecutor, type TaskExecutor } from "../botdata/data.js";
import { keepsAcceptance } from "../../runtime/message-purpose.js";
import { DeliveryToolsError } from "../../runtime/delivery-tools.js";
import { normalizeSparsePaths, requestedPaths, TaskPlanWorktrees } from "./worktrees.js";
import { trackSparseOperation } from "../checkout/sparse-operations.js";
import { approvedOrderTestScope, dispatchOrder, workOrder, type WorkOrder } from "../../store/work-order.js";
import { fixturePolicy } from "../unityproject/fixture-policy.js";
import { resolveUnityLayout } from "../unityproject/unity-layout.js";
import { git } from "../repository/git.js";
import { REVIEW_QUESTIONS } from "../../guidance/unity.js";
import { keptInPlace, leadHomeInPlace, leadPolicyRoot, leadTreeOwner, usesLeadTree } from "../../store/lead-tree.js";
import { isBotDelivery } from "../checkout/bot-delivery-state.js";
import { formatRouteOptions, resolveLeadRoutingGroup, resolveRouteAssignment } from "../config/routing-resolve.js";
import { setTaskExecutionNetworkAccess, setTaskExecutionPermission, taskExecutionPermission } from "../../store/task-execution-permission.js";
import { saveAssignment, setTaskDispatchRoute } from "../../store/task-dispatch-route.js";
import { setTaskOwnership, taskOwnership, unityScopeInput } from "../../store/task-ownership.js";
import { leadTurnBusy } from "../../store/lead-turn.js";
import { executionPermissionId } from "@amo-studio/protocol";
import { dispatchExecutionRule, executionDigest, saveExecutionGrant } from "../../store/execution-policy.js";
import { ExecutionAccess, executionWaitKey } from "./execution-access.js";
import { grantedLeadSessions } from "../../store/bot-leads.js";
import { workspaceBotRefusal } from "../../store/workspace-bots.js";
import { findOverlappingPaths, normalizeOwnedPaths, plannedPhase, REVIEW_GUIDANCE, validateTaskOwnership, type ActiveWriteTask } from "./ownership.js";
import type { AcceptedPrerequisiteCheck } from "../sharedcontext/service.js";

const SUMMARY_MAX = 2000;
const FIRST_MESSAGE_MAX = 20_000;
const HOLDER_REASON_MAX = 500;
const PREREQUISITES_PER_PAGE = 8;
const DIRECT_WORKER_SPRAWL_THRESHOLD = 8;
const OVERLAP_WARNING_LIMIT = 4;
/** How long a decided proposal stays listed. */
const DECIDED_SHOWN_MS = 24 * 3600_000;
const STARTS_KEY = "taskplans.pending-starts";
const EARLY_START_KEY = "taskplans.early-start:";
type PendingStart = { taskId: Id; planId: Id; managerTaskId: Id | null; rootTaskId?: Id | null; dependsOn: Id[]; profileId: Id; text: string; options?: PlannedTask["options"]; localLead?: true; starting?: boolean; error?: string };
const START_HELD = "派工启动期间管理权限或前置交付已变化，开始前需重新核对。";
type ProposalInput = { summary?: unknown; tasks?: unknown; topicTitle?: unknown; operationKey?: unknown };
type ProposalOptions = { deferStart?: boolean; verifyTeam?: () => void; bindCreated?: (created: NonNullable<TaskPlan["created"]>) => void;
  repairContracts?: ReadonlyMap<string, RepairContract> };

/** Admission precedes async model selection. Actual path and ownership validation still happens in the plan. */
function requestsCheckout(tasks: unknown): boolean {
  return Array.isArray(tasks) && tasks.some(t => t?.requiredPaths !== undefined || t?.execution?.kind === "worktree");
}

/**
 * A lead organises its managed work directly; a topic session without a lead keeps the editable proposal workflow.
 * Tasks and dependencies are created before any session, and dependent work waits for accepted prerequisites.
 */
export class TaskPlansFeature extends Feature<"canvases" | "collab" | "config" | "sessions" | "tasks" | "topics" | "orchestration" | "sharedContext"> {
  readonly execution = new ExecutionAccess(this.host, {
    profile: id => this.pendingProfileId(id),
    starting: id => !!this.pending()[id]?.starting,
    update: (id, permission) => {
      const entry = this.pending()[id];
      if (!entry) return;
      if (entry.starting) throw new HostError("conflict", "正在启动执行卡，请稍后再调整。");
      this.setPending({ ...entry, options: { ...entry.options, permission } });
    },
  });
  private readonly starts = new DispatchQueue();
  private startScheduled: NodeJS.Immediate | undefined;
  get keepsHostAlive(): boolean { return this.starts.busy || !!this.startScheduled; }
  private stopped = false;
  currentTerm?: (taskId: Id) => BotLeadTerm | null;
  assertManagementSession?: (sessionId: Id, expectedTerm?: BotLeadTermRef) => BotLeadTerm;
  appointPlannedLead?: (task: Task, botId: Id, planId: Id, taskKey: string, run: boolean) => void;
  startupContext?: (taskId: Id) => string;
  workerItemIndex?: (taskId: Id, root: Id) => string;
  releaseReady?: (taskId:Id) => boolean;
  readonly worktrees = new TaskPlanWorktrees(() => this.store, (dependent, prerequisite) => this.acceptedPrerequisite(dependent, prerequisite), (id) => {
    const task = this.store.getTask(id);
    return task ? this.prerequisiteIds(task, this.pending()[id]) : [];
  }, (id) => {
    this.publish({ type: "task.upserted", task: this.requireTask(id) });
  });

  private assertLead(sessionId: Id, taskId: Id, expectedTerm?: BotLeadTermRef): BotLeadTerm | null {
    const session = this.requireSession(sessionId);
    if (session.taskId !== taskId || session.kind !== "main" || session.archivedAt || session.writer === "archived") throw new HostError("read_only", "派工须由当前有效的主控会话发起。");
    if (!expectedTerm && this.store.getTask(taskId)?.leadMode === "local") {
      if (isLocalLeadSession(this.store, session)) return null;
      throw new HostError("read_only", "请在有效且未暂停的本地只读主控会话中派工。");
    }
    if (!expectedTerm && !this.currentTerm?.(taskId) && !session.botLeadTerm) appointmentRequired(taskId);
    if (!this.assertManagementSession) throw new HostError("read_only", "当前主控任期无法校验。");
    return this.assertManagementSession(sessionId, expectedTerm);
  }

  checkProjectScope(manager: Task, workspaceId: Id): void {
    if (workspaceId === manager.workspaceId) return;
    const tasks = this.store.listTasks(), root = managementRoot(tasks, manager.id);
    if (root && tasks.some((task) => task.workspaceId === workspaceId && managementRoot(tasks, task.id)?.id === root.id)) return;
    throw new HostError("read_only", "执行项目不在本管理树的现有授权范围内，请由人在 Studio 确认分工项目。");
  }

  /** Only accepted plans enter this durable queue; installing it never starts old unaccepted proposals. */
  watch(): void {
    this.execution.watch();
    this.host.observe((event) => {
      if (this.stopped) return;
      if (event.type === "task.upserted") {
        // Revoke synchronously: transferring away and back before the async scan must not revive old dispatch.
        const pending = this.pending(), entries = Object.values(pending);
        const tasks = entries.length ? this.store.listTasks() : [];
        let changed = false;
        for (const entry of entries) {
          if (entry.rootTaskId === undefined) continue;
          const task = tasks.find((t) => t.id === entry.taskId);
          if (!task || (task.managerTaskId ?? null) !== entry.managerTaskId || (managementRoot(tasks, entry.taskId)?.id ?? null) !== entry.rootTaskId) {
            delete pending[entry.taskId];
            changed = true;
            // Moving an ancestor doesn't otherwise update its descendants' queued-model badges.
            if (task && task.id !== event.task.id) this.refreshDroppedModel(task);
          }
        }
        if (changed) this.store.setKv(STARTS_KEY, JSON.stringify(pending));
        this.scheduleStarts();
      }
      // A dependency line drawn or taken away holds or frees queued work (2026-11-17).
      if (event.type === "canvas.updated" || event.type === "bot-lead.changed") this.scheduleStarts();
      if (event.type === "session.upserted" && event.session.taskId && !sessionMoving(event.session) &&
          (this.pending()[event.session.taskId] || this.store.getTask(event.session.taskId)?.lead)) this.scheduleStarts();
      if (event.type === "item.updated" && event.item.type === "background" && event.item.state !== "running") this.scheduleStarts();
    });
    this.scheduleStarts();
  }

  private scheduleStarts(): void {
    if (this.stopped) return;
    // Commit events also arrive during MCP proposals. Yield an event-loop turn before a scan can run synchronous Git checks.
    this.startScheduled ??= setImmediate(() => { void this.startReady(); }).unref();
  }

  stop(): Promise<void> | undefined {
    this.stopped = true;
    this.clearScheduledStart();
    return this.starts.busy ? this.starts.drain() : undefined;
  }

  private clearScheduledStart(): void {
    if (this.startScheduled) clearImmediate(this.startScheduled);
    this.startScheduled = undefined;
  }

  list(): TaskPlan[] {
    const since = Date.now() - DECIDED_SHOWN_MS;
    // Older Hosts could leave an open Plane dispatch after automatic creation failed.
    return this.store.listTaskPlans().filter((p) => p.state === "open" ? !p.planePlanHash : Date.parse(p.decidedAt ?? p.createdAt) > since);
  }

  private requirePlan(id: Id): TaskPlan {
    const plan = this.store.getTaskPlan(id);
    if (!plan) throw new HostError("not_found", `proposal ${id} not found`);
    return plan;
  }

  private save(plan: TaskPlan): TaskPlan {
    this.store.putTaskPlan(plan);
    this.publish({ type: "taskplan.upserted", plan });
    return plan;
  }

  /**
   * 持卡人硬检查 (Bot 持卡 step 3, 2026-12-11): the record a Bot would hold an execution card with, or why it cannot. Lead
   * dispatch and 换持卡人 (lead or person) share it: the Bot is enabled with Bots on and its channel usable (botExecutor),
   * it is no lead above the card, and its channel keeps the card's grant: read-only needs a strict read-only mode,
   * network access needs Codex. The returned options carry the grant's permission. Step 5: the card's project may limit
   * which Bots hold its cards (可接卡的 Bot).
   */
  async holderExecutor(botId: Id, card: { workspaceId: Id; managerTaskId: Id | null; executionPermission?: TaskPlanExecutionPermission; networkAccess?: boolean }, source: TaskHolderSource, generation = 1): Promise<TaskExecutor> {
    const executor = this.f.tasks.botExecutor(botId, source, generation);
    if (source !== "person" && card.managerTaskId) assertAutoMember(this.store, card.managerTaskId, card.workspaceId, botId);
    assertHolderOffChain(this.store, card.managerTaskId, botId);
    const name = executor.bot.name;
    const refusal = workspaceBotRefusal(this.store, card.workspaceId, botId, name);
    if (refusal) throw new HostError("bad_request", refusal);
    if (card.networkAccess && this.requireProfile(executor.profileId).runtime !== "codex") throw new HostError("bad_request", `Bot「${name}」的模型渠道不是 Codex，接不了这张已授权联网的卡。`);
    if (!card.executionPermission) return assignedExecutor(this.store, executor, card.workspaceId);
    const label = card.executionPermission === "read-only" ? "只读" : "工作区可写";
    const permission = await this.f.config.resolveDispatchPermission(executor.profileId, card.executionPermission).catch((error: unknown) => {
      if (error instanceof HostError) throw new HostError("bad_request", `Bot「${name}」的模型渠道不支持这张卡的「${label}」授权，换一个 Bot，或先改这张卡的派工权限。`);
      throw error;
    });
    if (source !== "person" && card.managerTaskId) {
      const current=assertAutoMember(this.store,card.managerTaskId,card.workspaceId,botId);
      if (current.profileId!==executor.profileId) throw new HostError("conflict","机器人渠道已变化，请重新核对。");
    }
    const resolved = assignedExecutor(this.store, { ...executor, options: { ...executor.options, permission } }, card.workspaceId, card.executionPermission);
    const manager = card.managerTaskId && this.store.getTask(card.managerTaskId);
    if (manager && card.executionPermission === "workspace-write" && !workOrder(this.store,manager.id)) {
      if (resolved.assignment && resolved.assignment.permission === "read-only") throw new HostError("read_only","机器人接单授权为只读，不能接开发卡。");
      const rule = dispatchExecutionRule(this.store,manager,card.workspaceId,resolved.options.executionMode);
      if (resolved.assignment?.mode === "project") {
        if (!rule || rule.mode==="read-only") throw new HostError("read_only","该项目没有可用的执行授权。");
        assertProjectAssignment(resolved,rule.mode);
      } else if (rule && (rule.mode==="read-only" || resolved.options.permission==="read-only")) {
        throw new HostError("read_only","当前授权只读，无法接手开发卡。");
      }
    }
    return resolved;
  }

  validateChecker(task: Task) {
    const id = task.holderBot?.id;
    if (!id || !task.managerTaskId || taskExecutionPermission(this.store, task.id) !== "read-only")
      throw new HostError("conflict", "原检查卡已不再由只读检查员持有。");
    this.assertTeamHolder(task, id);
    assertHolderOffChain(this.store, task.managerTaskId, id);
    const bot = enabledExecutorBot(this.store, id);
    if (bot.preferences?.autonomousWork === false) throw new HostError("conflict", "检查员已关闭自主工作。");
    const refusal = workspaceBotRefusal(this.store, task.workspaceId, id, bot.name);
    if (refusal || bot.profileId !== task.holderBot?.profileId) throw new HostError("conflict", refusal || "检查员渠道已变化。");
    return [bot.profileId, bot.model, bot.effort];
  }

  assertTeamHolder(task: Task, botId: Id | null) {
    if (!task.managerTaskId) return;
    const plan = this.store.listTaskPlans().find(p => p.team && p.created?.some(c => c.taskId === task.id));
    if (!plan?.team) return;
    if (!botId) throw new HostError("conflict", "有独立检查关系的任务需要指定下一位持卡人。");
    const bot = enabledExecutorBot(this.store, botId);
    if (!botCanSeeProject({ ...bot, id:botId },this.requireWorkspace(task.workspaceId)) || !acceptsBotMessages(bot))
      throw new HostError("conflict", "接任成员当前不可用或无项目权限。");
    const key = plan.created!.find(c => c.taskId === task.id)!.key;
    for (const check of plan.team.roles.filter(r => r.kind === "check")) {
      const related = check.key === key ? check.needs : check.needs.includes(key) ? [check.key] : [];
      for (const role of related) {
        const id = plan.created!.find(c => c.key === role)?.taskId;
        const peer = id && this.store.getTask(id);
        if (!id || !peer || peer.holderBot?.id === botId || peer.holderSwitch?.to?.id === botId ||
            this.f.orchestration.results(id).some(r => r.submittedByBotId === botId || r.participatingBots?.some(b => b.id === botId)))
          throw new HostError("conflict", "检查员与被检查的执行者不能由同一成员担任。");
      }
    }
  }

  /** A 主控's proposal (MCP task_plan_propose). */
  async propose(sessionId: Id, input: ProposalInput, options: ProposalOptions = {}): Promise<TaskPlan> {
    const submit = () => this.proposeTasks(sessionId, input, options);
    if (!requestsCheckout(input.tasks)) return submit();
    if (this.host.stopping) throw new HostError("conflict", "工作台正在关闭，未接受新派工。");
    return trackSparseOperation(this.store, submit);
  }

  private async proposeTasks(sessionId: Id, input: ProposalInput, options: ProposalOptions): Promise<TaskPlan> {
    const facts = roleFacts(this.host, sessionId);
    if (facts.role !== "lead" && facts.role !== "topic") {
      throw new HostError("bad_request", "只有现任主控或专题会话能提拆任务的提案。");
    }
    const term = facts.task ? this.assertLead(sessionId, facts.task.id) : null;
    const plane = facts.task ? workOrder(this.store, facts.task.id) : undefined;
    plane?.assertBase();
    // 总主控的共享执行树 (2026-12-02): a re-approved job's new version has a tree of its own, and the lead's session moves
    // into it only after its current turn. Until then the old session must not dispatch: its cards would work in a tree
    // it cannot read.
    if (plane?.leadTree && term && !this.worktrees.isLeadCheckout(facts.task!.id, this.requireSession(sessionId).cwd ?? "")) {
      throw new HostError("conflict", "工单计划已换版，这个主控会话还在旧版的执行树里，不能再派工。新版主控会话开工后会在新版的执行树里按新计划派工；如果这次交接被取消了，请在任务页点「更换机器人」重新开一个主控会话。");
    }
    if (facts.topic?.archivedAt || this.requireSession(sessionId).archivedAt || this.requireSession(sessionId).writer === "archived") throw new HostError("read_only", "提案来源会话或专题已归档。");
    const operationKey = optionalText(input.operationKey, "operationKey", 200);
    if (input.operationKey !== undefined && !operationKey) throw new HostError("bad_request", "operationKey must be non-empty text");
    const [turn] = this.store.findItems(sessionId, "turn", {}, { newest: true, limit: 1 });
    const operationId = operationKey ? `key:${operationKey}` : turn ? `turn:${turn.id}` : undefined;
    const summary = typeof input.summary === "string" ? input.summary.trim() : "";
    if (!summary) throw new HostError("bad_request", "summary is required: what the split is for, in a few lines");
    if (summary.length > SUMMARY_MAX) throw new HostError("bad_request", `summary is limited to ${SUMMARY_MAX} characters`);
    if (!Array.isArray(input.tasks) || !input.tasks.length) throw new HostError("bad_request", "tasks must list at least one task");
    if (input.tasks.length > TASK_PLAN_MAX_TASKS) throw new HostError("bad_request", `at most ${TASK_PLAN_MAX_TASKS} tasks in one proposal`);
    const defaultWs = facts.task?.workspaceId ?? facts.topic?.workspaceIds[0] ?? this.commonWorkspace().id;
    const callerSession = this.requireSession(sessionId);
    const routingGroup = facts.role === "lead" ? resolveLeadRoutingGroup(this.host, facts.task) : null;
    const sharedUnity = !!plane?.sharedVerification;
    const pinnedDefaults = new Map<string, { effort?: string; fast?: boolean }>();
    const permissionRequests = new Set<string>();
    const tasks: PlannedTask[] = [];
    const recheckAccess: Array<() => void> = [];
    // One capability lookup for all steps inheriting this lead. Don't refetch the same catalog per child.
    let parentModel: Promise<import("@amo-studio/protocol").ModelOption | undefined> | undefined;
    for (const [i, t] of (input.tasks as Array<Record<string, unknown>>).entries()) {
      if (!t || typeof t !== "object") throw new HostError("bad_request", `task ${i + 1} is not an object`);
      const key = typeof t.key === "string" && t.key.trim() ? t.key.trim() : `t${i + 1}`;
      const title = typeof t.title === "string" ? t.title.trim() : "";
      if (!title) throw new HostError("bad_request", `task ${key} needs a title`);
      const workspaceId = t.project === undefined || t.project === "" ? defaultWs : this.workspaceByRef(String(t.project));
      const description = optionalText(t.description, `task ${key}: description`, TASK_DESCRIPTION_MAX);
      const completionCriteria = optionalText(t.completionCriteria, `task ${key}: completionCriteria`, TASK_DESCRIPTION_MAX);
      const leadBotId = optionalText(t.leadBotId, `task ${key}: leadBotId`, 200);
      if (t.lead !== undefined && typeof t.lead !== "boolean") throw new HostError("bad_request", `task ${key}: lead must be true or false`);
      if (leadBotId && t.lead === false) throw new HostError("bad_request", "选择中控机器人时不能将 lead 设为 false。");
      if (facts.role === "topic" && (t.lead || leadBotId)) throw new HostError("bad_request", "专题提案可以创建执行任务。请在新建任务页选择专题后开启「主控任务」，或在团队工单接单时选择机器人带队。");
      const managedWorker = facts.role === "lead" && !t.lead && !leadBotId;
      if (t.permission !== undefined) {
        if (!managedWorker) throw new HostError("bad_request", "只有主控派出的执行卡可以设置派工权限。");
        permissionRequests.add(key);
      }
      const executionPermission = managedWorker ? proposedExecutionPermission(t.permission) : undefined;
      if (t.networkAccess !== undefined && typeof t.networkAccess !== "boolean") throw new HostError("bad_request", `task ${key}: networkAccess 必须是布尔值。`);
      if (t.networkAccess === true && executionPermission !== "workspace-write") throw new HostError("bad_request", `task ${key}: 只有主控派出的工作区可写执行卡可以授权联网。`);
      const execution = plannedExecution(t.execution);
      const requiredPaths = plannedPaths(t.requiredPaths, execution);
      const phase = plannedPhase(t.phase, `task ${key}: phase`);
      const defaultScope = managedWorker && phase === "test-only" && executionPermission === "workspace-write" ? "isolated" : undefined;
      const testScope = t.testScope === undefined ? defaultScope : TASK_TEST_SCOPES.find(scope => scope === t.testScope);
      if (t.testScope !== undefined && (!managedWorker || !testScope)) throw new HostError("bad_request", `task ${key}: 只有受管执行卡可设置 testScope，请填 isolated 或 dynamic-ui。`);
      const parsedScope = t.unityScope === undefined ? undefined : unityScopeInput.safeParse(t.unityScope);
      if (parsedScope && (!parsedScope.success || !plane?.sharedCheckout || executionPermission !== "workspace-write"))
        throw new HostError("bad_request", "仅共享 Unity 可写执行卡可填 unityScope，请列明 mode、reason、visualSteps。");
      const unityScope = parsedScope?.data;
      const ownedPaths = normalizeOwnedPaths(t.ownedPaths, `task ${key}: ownedPaths`);
      const firstMessage = optionalText(t.firstMessage, `task ${key}: firstMessage`, FIRST_MESSAGE_MAX);
      if (t.route !== undefined && typeof t.route !== "string") throw new HostError("bad_request", `task ${key}: route must be text`);
      const routeRef = typeof t.route === "string" ? t.route.trim() : "";
      const activeGroup = !t.lead && !leadBotId ? routingGroup : null;
      const explicitModel = typeof t.model === "string" ? t.model.trim() : t.model === undefined ? "" : String(t.model).trim();
      const inherit = !explicitModel;
      if (t.fast !== undefined && typeof t.fast !== "boolean") throw new HostError("bad_request", `task ${key}: fast 必须是布尔值。`);
      if (t.fast !== undefined && (activeGroup || t.holderBotId || leadBotId)) throw new HostError("bad_request", `task ${key}: 派工组或机器人自行决定 Fast，请省略 fast。`);
      // Bot 持卡 step 3 (2026-12-11, plans/bot-card-holder.md): a lead may name the Bot to hold an execution card, with a
      // reason shown on the card. The card runs on the Bot's own model; with a 主控派工组 route still says what kind of work it is.
      const declinesRouteBot = t.holderBotId === null;
      const namedBotId = optionalText(t.holderBotId, `task ${key}: holderBotId`, 200);
      const holderReason = optionalText(t.holderReason, `task ${key}: holderReason`, HOLDER_REASON_MAX);
      if (holderReason && !namedBotId && !declinesRouteBot) throw new HostError("bad_request", `task ${key}: holderReason 只在指定 holderBotId 时填写。`);
      if ((namedBotId || declinesRouteBot) && !managedWorker) throw new HostError("bad_request", `task ${key}: 只有主控派出的执行卡可以指定持卡 Bot（holderBotId）；二级主控请用 leadBotId。`);
      if (namedBotId && !holderReason) throw new HostError("bad_request", `task ${key}: 指定持卡 Bot 时要写 holderReason：为什么选它，会显示在卡上。`);
      if (namedBotId && (explicitModel || (typeof t.effort === "string" && t.effort.trim()))) throw new HostError("bad_request", `task ${key}: 持卡 Bot 用它自己的模型和强度，指定 holderBotId 时不要再填 model 或 effort。`);
      // 2026-12-07 (user): 自动派工须遵循生效的主控派工组，不接受主控手填 model 绕过；已创建的任务卡仍可由用户手动切换模型。
      if (activeGroup && explicitModel) {
        throw new HostError("bad_request", `task ${key}: 当前主控已启用派工组「${activeGroup.name}」，自动派工须按派工组分配，不要指定 model；请改填 route（可选：${formatRouteOptions(this.store, activeGroup)}）。已创建的任务卡仍可由用户手动切换模型。`);
      }
      const routed = activeGroup ? resolveRouteAssignment(this.host, activeGroup, routeRef, { sharedUnity, strict: true }) : null;
      // Bot 持卡 step 4 (2026-12-11, plans/bot-card-holder.md): a route handed to a Bot puts that Bot on the card. The lead
      // may name another Bot (with a reason, 主控派) or keep Bots off it with holderBotId: null (the group's fallback lane).
      const routeBotId = routed?.botId;
      if (declinesRouteBot && !routeBotId) throw new HostError("bad_request", `task ${key}: holderBotId: null 只用于派工组里交给 Bot 的路线，表示这张卡不用那个 Bot；其他执行卡不填 holderBotId。`);
      if (declinesRouteBot && !holderReason) throw new HostError("bad_request", `task ${key}: 不用路线的 Bot 时要写 holderReason：为什么不用它。`);
      const holderBotId = declinesRouteBot ? undefined : namedBotId ?? routeBotId;
      if (t.capabilityBotIds !== undefined && (!managedWorker || plane || holderBotId))
        throw new HostError("bad_request", "协作能力只能派给本地由模型负责的执行卡，不能同时指定负责机器人。");
      const capabilityBotIds = t.capabilityBotIds === undefined ? undefined :
        collaborators(this.store, facts.task!.id, workspaceId, t.capabilityBotIds).map(ref => ref.id);
      if (t.practiceRefs !== undefined && (!managedWorker || plane)) throw new HostError("bad_request","项目经验只能用于本地受管执行卡。");
      const practiceRefs = t.practiceRefs === undefined ? undefined : plannedPractices(this.store, workspaceId, t.practiceRefs);
      const fromRoute = !!holderBotId && holderBotId === routeBotId;
      const routeLabel = routed ? `派工组「${routed.group.name}」的路线「${routed.routeKey}（${routed.behavior?.name ?? "兜底"}）」` : "";
      const holder = holderBotId ? await this.holderExecutor(holderBotId, { workspaceId, managerTaskId: facts.task!.id, executionPermission, networkAccess: t.networkAccess === true }, fromRoute ? "route" : "lead").catch((error: unknown) => {
        if (!fromRoute || namedBotId || !(error instanceof HostError)) throw error;
        throw new HostError("bad_request", `task ${key}: ${routeLabel}交给的 Bot 接不了这张卡：${error.message} 换一个 Bot：加填 holderBotId 和 holderReason；不用 Bot：填 holderBotId: null 并写 holderReason，按本组兜底模型执行。`);
      }) : undefined;
      const holderNote = fromRoute && !holderReason ? `派工组「${routed!.group.name}」· ${routed!.behavior?.name ?? routed!.routeKey}` : holderReason;
      // Without the route's Bot the card runs on the fallback lane, checked like a fallback route (shared Unity included).
      const laneRoute = declinesRouteBot && activeGroup ? resolveRouteAssignment(this.host, activeGroup, "fallback", { sharedUnity, strict: true }) : routed;
      // An exact model selection remains fixed while the task waits for prerequisites.
      const picked = holder
        ? { profileId: holder.profileId, model: holder.options.model }
        : laneRoute
        ? await this.f.sessions.modelByRef(laneRoute.model ? `${laneRoute.profileId}/${laneRoute.model}` : laneRoute.profileId, { pinDefault: true, defaultProfileId: laneRoute.profileId })
        : inherit
          ? { profileId: callerSession.profileId, model: callerSession.options.model }
          : await this.f.sessions.modelByRef(explicitModel, { pinDefault: true, defaultProfileId: callerSession.profileId });
      if (!t.lead && !leadBotId) this.requireDispatchProfile(picked.profileId);
      if (t.networkAccess === true && this.requireProfile(picked.profileId).runtime !== "codex") throw new HostError("bad_request", `task ${key}: 派工联网授权仅支持 Codex 渠道。`);
      const explicitEffort = typeof t.effort === "string" ? t.effort.trim() : "";
      const rawEffort = laneRoute ? laneRoute.effort : explicitEffort;
      // A channel default can change before startup. Only carry settings from a known, unchanged model.
      const parent = managedWorker && !laneRoute && !holder && inherit && picked.model ? callerSession.options : undefined;
      const needsCatalog = t.fast === true || (parent && ((!rawEffort && parent.effort) || (t.fast === undefined && parent.fast === true)));
      const candidate = !needsCatalog ? undefined : parent
        ? await (parentModel ??= this.f.sessions.modelOption(picked.profileId, picked.model))
        : await this.f.sessions.modelOption(picked.profileId, picked.model);
      const model = !picked.model || candidate?.id === picked.model ? candidate : undefined;
      if (t.fast === true && !model?.fast) throw new HostError("bad_request", `task ${key}: 无法确认该型号支持 Fast，请用 task_plan_models 核对或省略 fast。`);
      const inheritedEffort = parent?.effort && model?.efforts.includes(parent.effort) ? parent.effort : undefined;
      const effort = holder ? holder.options.effort : rawEffort ? await this.f.sessions.effortFor(picked.profileId, picked.model, rawEffort) : inheritedEffort;
      // Preserve an explicit opt-out even during catalog outages, so a later profile default can't turn Fast back on.
      const inheritedFast = parent?.fast === false || model?.fast ? parent?.fast : undefined;
      const fast = holder ? holder.options.fast : laneRoute ? laneRoute.fast : t.fast ?? inheritedFast;
      if (picked.model && !routed && !holder && (inherit || "isDefault" in picked && picked.isDefault)) {
        // Only explicit overrides belong to the receipt. Retrying after a change to the lead's settings must not redispatch.
        pinnedDefaults.set(key, { ...(explicitEffort ? { effort } : {}), ...(t.fast !== undefined ? { fast: t.fast } : {}) });
      }
      let permission = !executionPermission ? undefined : holder ? holder.options.permission : await this.f.config.resolveDispatchPermission(picked.profileId, executionPermission);
      const manager = !plane && facts.task && executionPermission === "workspace-write" ? facts.task : undefined;
      const rule = manager ? dispatchExecutionRule(this.store, manager, workspaceId, holder?.options.executionMode) : undefined;
      if (manager) {
        const stamp = executionDigest([rule, holder?.assignment]);
        recheckAccess.push(() => {
          const actual = dispatchExecutionRule(this.store, this.requireTask(manager.id), workspaceId, holder?.options.executionMode);
          const latest = holder && assignedExecutor(this.store, this.f.tasks.botExecutor(holder.bot.id), workspaceId, executionPermission);
          if (executionDigest([actual, latest?.assignment]) !== stamp) throw new HostError("conflict", "执行权限或接单范围已改变，请重新核对派工。");
        });
      }
      const runtime = this.requireProfile(picked.profileId).runtime;
      let executionRule: PlannedTask["executionRule"];
      if (executionPermission === "workspace-write" && t.networkAccess === false &&
          (runtime !== "codex" || (holder && holder.assignment?.mode !== "project" && permission !== "workspace-write"))) {
        throw new HostError("read_only", "此渠道或接单方式无法保证命令断网，请改用受限的 Codex 执行卡。");
      }
      if (holder?.assignment?.mode === "project" && !rule && (!plane || holder.options.executionMode === "read-only")) throw new HostError("read_only", "这个来源不能沿用本机项目的执行授权，请另选持卡人。");
      if (rule) {
        if (rule.mode === "read-only") throw new HostError("read_only", "当前授权为只读，不能启动开发卡。请改派只读审核或由本人调整执行权限。");
        if (!holder || holder.assignment?.mode === "project") {
          // An explicit offline request cannot be satisfied by an unsandboxed mode.
          const mode = t.networkAccess === false ? "limited" : rule.mode;
          if (holder) assertProjectAssignment(holder, mode);
          const native = executionPermissionId(mode, runtime);
          if (!native) throw new HostError("bad_request", "该渠道无法落实本次派工的执行权限，请选择支持相同限制的渠道。");
          executionRule = { mode, source: rule.source };
          permission = native;
        } else if (permission === "read-only" || (rule.mode !== "full" && permission !== "workspace-write" && !(permission === "auto-review" && rule.mode === "standard"))) {
          throw new HostError("read_only", "机器人接单权限与本次工作限制不一致，请调整执行权限或更换执行人。");
        }
      }
      const options = picked.model || effort || typeof fast === "boolean" || permission
        ? { ...(picked.model ? { model: picked.model } : {}), ...(effort ? { effort } : {}), ...(typeof fast === "boolean" ? { fast } : {}), ...(permission ? { permission } : {}) }
        : undefined;
      const dependsOn = Array.isArray(t.dependsOn) ? t.dependsOn.map(String) : [];
      const contextBasis = plannedBasis(t.contextBasis);
      if (contextBasis) this.f.sharedContext.validatePlanBasis(sessionId, contextBasis);
      tasks.push({ key, title, workspaceId, ...(practiceRefs ? { practiceRefs } : {}), ...(capabilityBotIds ? { capabilityBotIds } : {}), ...(unityScope ? { unityScope } : {}), ...(testScope ? { testScope } : {}), ...(t.lead || leadBotId ? { lead: true } : {}), ...(leadBotId ? { leadBotId } : {}), ...(description ? { description } : {}), ...(completionCriteria ? { completionCriteria } : {}), ...(execution ? { execution } : {}), ...(requiredPaths ? { requiredPaths } : {}), ...(phase ? { phase } : {}), ...(ownedPaths?.length ? { ownedPaths } : {}), ...(firstMessage ? { firstMessage } : {}), profileId: picked.profileId, ...(options ? { options } : {}), ...(contextBasis ? { contextBasis } : {}), dependsOn, ...(executionPermission ? { executionPermission } : {}), ...(executionRule ? { executionRule } : {}), ...(t.networkAccess === false ? { requireOffline: true } : {}), ...(t.networkAccess === true ? { networkAccess: true } : {}), ...(routed ? { routeKey: routed.behavior?.id ?? "fallback" } : {}), ...(holderBotId ? { holderBotId, holderReason: holderNote, ...(fromRoute ? { holderSource: "route" as const } : {}) } : {}), ...(declinesRouteBot ? { routeBotDeclined: routeBotId, holderReason } : {}) });
    }
    checkKeys(tasks, this.topicPrerequisites(facts.topic?.id ?? null));
    // Model lookup may await: re-read the task's role/scope before making anything durable.
    const current = roleFacts(this.host, sessionId);
    if (current.role !== facts.role || current.task?.managerTaskId !== facts.task?.managerTaskId || current.task?.archivedAt || current.task?.remote || this.requireSession(sessionId).archivedAt) throw new HostError("conflict", "提案期间角色或管理范围已变化，请重新核对后提案。");
    if (current.task) this.assertLead(sessionId, current.task.id, term ?? undefined);
    if (plane) this.checkOrderPlan(current.task!.id, plane.planHash, tasks);
    const topicTitle = input.topicTitle === undefined ? undefined : optionalText(input.topicTitle, "topicTitle", 100);
    // Existing receipts normalized omitted models and explicit channel defaults to no model selection.
    // Keep their replay fingerprint while storing the exact model on newly created cards.
    // routeKey (Bot 持卡 step 1, 2026-12-11) only records the route already reflected in profileId and options: kept out
    // so receipts filed before it still replay.
    const requestTasks = tasks.map(({ executionPermission, executionRule: _rule, routeKey: _routeKey, ...task }) => {
      const { permission: _permission, ...selected } = task.options ?? {};
      const options = pinnedDefaults.get(task.key) ?? selected;
      const normalized = { ...task, options: Object.keys(options).length ? options : undefined };
      // Keep fingerprints from before the default permission was assigned, and distinguish explicit grants.
      return permissionRequests.has(task.key) ? { ...normalized, executionPermission } : normalized;
    });
    // Keep old receipts stable. A newly selected repair contract is part of the exact proposal being replayed.
    const contracts = new Map(options.repairContracts);
    const repairContracts = contracts.size ? [...contracts].sort(([a],[b]) => a.localeCompare(b)) : undefined;
    const requestKey = createHash("sha256").update(JSON.stringify({ summary, topicTitle, tasks: requestTasks, planePlanHash: plane?.planHash, repairContracts })).digest("hex");
    // Only the Host's validated release relay owns the dedicated fix step. A caller's free-form operation key grants nothing.
    if (options.verifyTeam && operationKey?.startsWith("release-") && tasks.some(t=>t.key==="fix")) contracts.set("fix","repair");
    const verify = () => { options.verifyTeam?.(); for (const check of recheckAccess) check(); };
    const accept = (proposal: TaskPlan) => this.acceptPlan(proposal, { run: true }, true, term ?? undefined, options.deferStart, verify, options.bindCreated, contracts);
    // Capture the real turn before model lookup awaits. New turns may repeat the same work intentionally.
    if (!operationKey && turn && this.store.findItems(sessionId, "turn", {}, { newest: true, limit: 1 })[0]?.id !== turn.id) throw new HostError("conflict", "提案期间会话回合已变化，请在当前回合重新提案。");
    const previous = this.previousOperation(operationId, requestKey, sessionId, facts.task?.id ?? null, current.topic?.id ?? null);
    if (previous) return previous.state !== "open" ? previous : facts.role === "lead" ? accept(previous) : previous;
    if (current.task?.topicId !== facts.task?.topicId) throw new HostError("conflict", "提案期间专题已变化，请重新核对后提案。");
    this.checkOwnership(current.task ?? null, current.topic?.id ?? null, plane, tasks);
    if (current.task) this.f.topics.leadTopicTitle(current.task.id, input.topicTitle);
    const at = new Date().toISOString();
    if (facts.role === "lead" && facts.task) {
      for (const task of tasks) {
        if (!task.leadBotId) continue;
        const reason = leadBotUnavailable(this.store, task.leadBotId);
        if (reason) throw new HostError("read_only", reason);
        assertDistinctLeadChain(this.store, { id: "", managerTaskId: facts.task.id }, task.leadBotId);
      }
    }
    const plan: TaskPlan = { id: newId("plan"), requestKey, ...(operationId ? { operationId } : {}), ...(plane ? { planePlanHash: plane.planHash } : {}), topicId: current.topic?.id ?? null, ...(topicTitle ? { topicTitle } : {}), fromSessionId: sessionId, fromTaskId: facts.task?.id ?? null, summary, tasks, state: "open", createdAt: at, decidedAt: null };
    // Automatic dispatch is recorded by the same transaction that creates the managed tasks.
    return facts.role === "lead" ? accept(plan) : this.save(plan);
  }

  private previousOperation(operationId: string | undefined, requestKey: string | undefined, sessionId: Id, taskId: Id | null, topicId: Id | null): TaskPlan | undefined {
    if (!operationId) return;
    const explicit = operationId.startsWith("key:");
    const matches = this.store.listTaskPlans().filter((p) => p.operationId === operationId && p.fromTaskId === taskId && p.topicId === topicId
      && (p.fromSessionId === sessionId || (explicit && !!taskId)) && (p.state !== "dismissed" || explicit));
    if (explicit && matches.some((p) => p.requestKey !== requestKey)) throw new HostError("conflict", "operationKey 已用于另一份分工；重试保留原参数，新一批工作使用新的 operationKey 或省略它按当前回合派工。");
    return matches.find((p) => p.requestKey === requestKey);
  }

  /** Return the person's committed approval, then prepare or start the tasks in the background. */
  async accept(id: Id, input: { tasks?: unknown; run?: unknown }): Promise<TaskPlan> {
    const plan = this.requirePlan(id);
    if (plan.state === "open" && plan.planePlanHash) throw new HostError("conflict", "这份 猩球工单的派工由机器人主控处理。");
    const accept = () => this.acceptPlan(plan, input, false, undefined, true);
    if (!requestsCheckout(input.tasks) && !requestsCheckout(plan.tasks)) return accept();
    if (this.host.stopping) throw new HostError("conflict", "工作台正在关闭，未接受新派工。");
    return trackSparseOperation(this.store, accept);
  }

  private async acceptPlan(plan: TaskPlan, input: { tasks?: unknown; run?: unknown }, returnedToCaller: boolean, expectedTerm?: BotLeadTermRef, deferStart = false, verifyTeam?: () => void, bindCreated?: (created: NonNullable<TaskPlan["created"]>) => void, contracts?: ProposalOptions["repairContracts"]): Promise<TaskPlan> {
    if (plan.state === "accepted") return plan;
    if (plan.state !== "open") throw new HostError("conflict", "this proposal was decided already");
    const run = input.run === true;
    const given: Array<Record<string, unknown>> = Array.isArray(input.tasks) ? (input.tasks as Array<Record<string, unknown>>) : plan.tasks.map((t) => ({ ...t }));
    const kept: PlannedTask[] = [];
    for (const t of given) {
      if (!t || typeof t !== "object" || t.include === false) continue;
      const original = plan.tasks.find((p) => p.key === t.key);
      if (!original) throw new HostError("bad_request", `the proposal has no task ${String(t.key)}`);
      const title = typeof t.title === "string" && t.title.trim() ? t.title.trim() : original.title;
      const workspaceId = typeof t.workspaceId === "string" && t.workspaceId ? this.requireLiveWorkspace(t.workspaceId).id : original.workspaceId;
      const description = t.description === undefined ? original.description : optionalText(t.description, "description", TASK_DESCRIPTION_MAX);
      const completionCriteria = t.completionCriteria === undefined ? original.completionCriteria : optionalText(t.completionCriteria, "completionCriteria", TASK_DESCRIPTION_MAX);
      if (original.unityScope && orderCriteria(completionCriteria ?? "").join("\n") !== orderCriteria(original.completionCriteria ?? "").join("\n"))
        throw new HostError("bad_request", "unityScope 按行号绑定完成标准，修改或调序后请主控重新派工并核对 visualSteps。");
      const firstMessage = t.firstMessage === undefined ? original.firstMessage : optionalText(t.firstMessage, "firstMessage", FIRST_MESSAGE_MAX);
      const profileId = typeof t.profileId === "string" && t.profileId ? this.requireProfile(t.profileId).id : original.profileId;
      // Another account picked: the proposed model and effort were that account's; the new one's defaults apply.
      const options = profileId === original.profileId ? original.options : undefined;
      // The route only describes the dispatch while its channel stands; the person picking another channel drops it.
      const routeKey = profileId === original.profileId ? original.routeKey : undefined;
      const lead = t.lead === undefined ? original.lead : t.lead;
      if (lead !== undefined && typeof lead !== "boolean") throw new HostError("bad_request", "lead must be true or false");
      const leadBotId = t.leadBotId === undefined ? original.leadBotId : optionalText(t.leadBotId, "leadBotId", 200);
      if (leadBotId && lead === false) throw new HostError("bad_request", "选择中控机器人时不能将 lead 设为 false。");
      if (!plan.fromTaskId && !original.lead && (lead || leadBotId)) throw new HostError("bad_request", "专题提案中的执行任务不能改为总主控。");
      const execution = t.execution === undefined ? original.execution : plannedExecution(t.execution);
      const requiredPaths = plannedPaths(t.requiredPaths === undefined ? original.requiredPaths : t.requiredPaths, execution);
      const phase = t.phase === undefined ? original.phase : plannedPhase(t.phase, `task ${original.key}: phase`);
      const ownedPaths = t.ownedPaths === undefined ? original.ownedPaths : normalizeOwnedPaths(t.ownedPaths, `task ${original.key}: ownedPaths`);
      const contextBasis = plannedBasis(t.contextBasis === undefined ? original.contextBasis : t.contextBasis);
      const executionPermission = lead || leadBotId ? undefined : original.executionPermission;
      if (executionPermission && profileId !== original.profileId) {
        throw new HostError("bad_request", "更换执行渠道时需重新派工并核对权限。");
      }
      if (contextBasis) this.f.sharedContext.validatePlanBasis(plan.fromSessionId, contextBasis);
      kept.push({ key: original.key, title, workspaceId, ...(original.practiceRefs ? { practiceRefs: original.practiceRefs } : {}), ...(original.capabilityBotIds ? { capabilityBotIds: original.capabilityBotIds } : {}), ...(original.unityScope ? { unityScope: original.unityScope } : {}), ...(!lead && !leadBotId && original.testScope ? { testScope: original.testScope } : {}), ...(lead || leadBotId ? { lead: true } : {}), ...(leadBotId ? { leadBotId } : {}), ...(description ? { description } : {}), ...(completionCriteria ? { completionCriteria } : {}), ...(execution ? { execution } : {}), ...(requiredPaths ? { requiredPaths } : {}), ...(phase ? { phase } : {}), ...(ownedPaths?.length ? { ownedPaths } : {}), ...(firstMessage ? { firstMessage } : {}), ...(profileId ? { profileId } : {}), ...(options ? { options } : {}), ...(contextBasis ? { contextBasis } : {}), dependsOn: original.dependsOn, ...(executionPermission ? { executionPermission } : {}), ...(executionPermission && original.executionRule ? { executionRule: original.executionRule } : {}), ...(original.requireOffline ? { requireOffline: true } : {}), ...(executionPermission && original.networkAccess ? { networkAccess: true } : {}), ...(routeKey && !lead && !leadBotId ? { routeKey } : {}), ...(original.holderBotId && !lead && !leadBotId && profileId === original.profileId ? { holderBotId: original.holderBotId, holderReason: original.holderReason, ...(original.holderSource ? { holderSource: original.holderSource } : {}) } : {}), ...(original.routeBotDeclined && routeKey && !lead && !leadBotId ? { routeBotDeclined: original.routeBotDeclined, holderReason: original.holderReason } : {}) });
    }
    if (!kept.length) throw new HostError("bad_request", "keep at least one task, or dismiss the proposal");
    checkKeys(kept, this.topicPrerequisites(plan.topicId));
    for (const t of kept) { this.requireLiveWorkspace(t.workspaceId); if (!t.lead && t.profileId) this.requireProfile(t.profileId); }
    const topic = plan.topicId ? this.store.getTopic(plan.topicId) : undefined;
    if (plan.topicId && (!topic || topic.archivedAt)) throw new HostError("conflict", "提案专题已归档或不存在，请重新提案。");
    let topicId = topic?.id ?? null;
    // Fail before creating groups/tasks if the proposing lead moved or lost its role while the proposal waited.
    const manager = plan.fromTaskId ? this.store.getTask(plan.fromTaskId) : null;
    if (plan.fromTaskId && (!manager || !manager.lead || manager.archivedAt || manager.remote || manager.topicId !== topicId)) throw new HostError("conflict", "提案来源主控已失效或离开范围，请重新提案后确认。");
    const term = manager && returnedToCaller ? this.assertLead(plan.fromSessionId, manager.id, expectedTerm) : null;
    const plane = manager ? this.checkOrderPlan(manager.id, plan.planePlanHash, kept) : undefined;
    if (plane?.sharedCheckout) includeFixtureMeta(plane, kept);
    // 总主控的共享执行树 (2026-12-02): cards work in the top lead's checkout of their project. A project without one yet gets
    // it now at its current HEAD, still owned by the top lead; a project that is not a Git repository runs in place. A top
    // lead that turned the tree off keeps everyone in the project folder.
    const policyRoot = manager && !plane ? leadPolicyRoot(this.store, manager.id) : null;
    const leadRoot = policyRoot && usesLeadTree(this.store, policyRoot.id) ? policyRoot : null;
    if (leadRoot && isBotDelivery(this.store, leadTreeOwner(this.store, leadRoot.id, leadRoot.workspaceId)) &&
        kept.some(card => card.workspaceId !== leadRoot.workspaceId))
      throw new HostError("conflict", "这次交付只写回一个项目。请将其他项目的修改单独交办。");
    const leadBases = new Map<Id, string>();
    if (policyRoot) for (const t of kept) {
      // execution kind "project" (the default) stays accepted: older lead prompts send it, and it means the tree here.
      if (t.execution?.kind === "worktree") throw new HostError("bad_request", leadRoot ? "总主控已为这棵管理树准备了工作树，下级任务都在其中执行，派工时不要另指定工作树 execution。" : "总主控选择了不用工作树，下级任务都在原项目目录执行，派工时不要指定工作树 execution。");
      const workspace = this.store.getWorkspace(t.workspaceId);
      if (!leadRoot || leadBases.has(t.workspaceId) || !workspace || isCommon(workspace) || this.worktrees.hasLeadTree(leadRoot.id, t.workspaceId)) continue;
      // The lead's own project had no commit at its appointment, so the lead reads in the folder: its cards stay there too
      // (a tree made later would leave the lead outside its cards' directory).
      if (t.workspaceId === leadRoot.workspaceId && leadHomeInPlace(this.store, leadRoot.id)) continue;
      const head = this.worktrees.projectHead(t.workspaceId);
      if (head) leadBases.set(t.workspaceId, head);
    }
    for (const t of kept) {
      if (manager && returnedToCaller) this.checkProjectScope(manager, t.workspaceId);
      if (t.lead && !manager) {
        // Only an existing topic proposal can carry this legacy root. New proposals and converted workers are rejected above.
        const source = this.store.getSession(plan.fromSessionId);
        if (returnedToCaller || !topicId || !source || source.topicId !== topicId || source.taskId || source.archivedAt || source.runtime === "remote" ||
            !plan.tasks.some(original => original.key === t.key && original.lead))
          throw new HostError("bad_request", "二级主控须由现任主控派工。");
        if (!t.leadBotId) throw new HostError("bad_request", "请先为旧专题提案中的主控选择负责机器人。");
      }
      if (t.leadBotId && !this.appointPlannedLead) throw new HostError("conflict", "当前无法任命中控机器人。");
      if (t.leadBotId && manager && !plane) assertAutoMember(this.store,manager.id,t.workspaceId,t.leadBotId);
      if (t.lead && !t.leadBotId) {
        if (!t.profileId) throw new HostError("bad_request", "请选择二级主控的模型渠道。");
        this.requireDispatchProfile(t.profileId, true);
      }
      if (t.lead && t.execution?.kind === "worktree") throw new HostError("bad_request", "只读主控不能使用执行工作树策略。");
      if (t.execution?.kind === "worktree") this.worktrees.checkBase(t.workspaceId, t.execution.baseCommit);
      if (t.completionCriteria && taskDescription(t).length > TASK_DESCRIPTION_MAX) throw new HostError("bad_request", `任务说明和完成标准合计不得超过 ${TASK_DESCRIPTION_MAX} 字符。`);
    }
    // The named holders as the Bots are now: a Bot switched off or moved to another channel since the proposal is refused.
    const holders = new Map<string, TaskExecutor>();
    for (const t of kept) if (t.holderBotId) {
      const executor = await this.holderExecutor(t.holderBotId, { workspaceId: t.workspaceId, managerTaskId: manager?.id ?? null, executionPermission: t.executionPermission, networkAccess: t.networkAccess }, t.holderSource ?? "lead");
      if (executor.profileId !== t.profileId) throw new HostError("conflict", `Bot「${executor.bot.name}」的模型渠道已变更，请重新派工。`);
      if (!t.executionRule && executor.assignment?.mode === "project" && (!plane && executor.runtime === "codex" || executor.options.executionMode === "read-only")) {
        throw new HostError("conflict", "机器人接单授权已变化，请重新派工。");
      }
      if (t.executionRule) {
        assertProjectAssignment(executor, t.executionRule.mode);
        executor.options = { ...executor.options, permission: executionPermissionId(t.executionRule.mode, executor.runtime ?? "codex") };
      }
      holders.set(t.key, { ...executor, ...(t.holderReason ? { reason: t.holderReason } : {}) });
    }
    const checkDispatch = leadBases.size || kept.some(t => requestedPaths(t).length)
      ? await this.worktrees.preflightDispatch(kept, plane, leadRoot?.id, leadBases) : undefined;
    if (checkDispatch && this.host.stopping) throw new HostError("conflict", "工作台正在关闭，未登记新的派工路径。");
    if (manager) this.f.topics.leadTopicTitle(manager.id, plan.topicTitle);
    const made: Array<{ key: string; task: Task }> = [];
    let sparseAdded: string[] = [];
    // No runtime await inside: topic binding, cards, tasks and start receipts commit or roll back together.
    const accepted = this.host.transaction(() => {
      // Permission lookup yielded to other proposals. Replay the winner before writing cards or checking their paths.
      if (holders.size || checkDispatch) {
        const liveTopicId = manager ? this.requireTask(manager.id).topicId : topicId;
        const previous = this.previousOperation(plan.operationId, plan.requestKey, plan.fromSessionId, plan.fromTaskId, liveTopicId);
        if (previous?.state === "accepted") return previous;
        if (liveTopicId !== topicId) throw new HostError("conflict", "提案期间专题已变化，请重新核对后提案。");
      }
      verifyTeam?.();
      checkDispatch?.();
      if (manager && groupGrant(this.store, manager.id)?.mode === "relay") {
        // Recheck under the creation transaction so two proposals cannot both start a first step.
        if (this.store.listTasks().some(t => t.managerTaskId === manager.id && !t.archivedAt && t.column !== "done"))
          throw new HostError("conflict", "接力还有未验收的步骤，请先处理原卡再派下一批。");
        const pending = new Set(kept.map(t => t.key));
        while (pending.size) {
          const ready = kept.filter(t => pending.has(t.key) && !t.dependsOn.some(d => pending.has(d)));
          if (ready.length !== 1) throw new HostError("bad_request", "接力需要明确的先后顺序。请用 dependsOn 串联每一步，前一步验收后再交接。");
          pending.delete(ready[0]!.key);
        }
      }
      this.checkOwnership(manager ?? null, topicId, plane, kept);
      if (manager) {
        if (returnedToCaller) this.assertLead(plan.fromSessionId, manager.id, term ?? undefined);
        topicId = this.f.topics.ensureLeadTopic(manager.id, plan.topicTitle).id;
        this.f.canvases.ensureManagementCards(manager.id);
      }
      // A group per project when the tasks span several (the person's case: one migration in three projects).
      const projects = [...new Set(kept.map((t) => t.workspaceId))];
      const groups = new Map<Id, Id>();
      if (topicId && projects.length > 1) {
        for (const ws of projects) {
          const w = this.store.getWorkspace(ws);
          groups.set(ws, this.f.canvases.canvasCreateGroup(topicId, { title: w && !isCommon(w) ? w.name : "未指定项目", ...(w && !isCommon(w) ? { workspace: ws } : {}) }).groupId);
        }
      }
      for (const t of kept) {
        const description = taskDescription(t);
        if (t.capabilityBotIds) collaborators(this.store, manager?.id ?? null, t.workspaceId, t.capabilityBotIds);
        if (t.holderBotId) assertAutoMember(this.store, manager?.id ?? null, t.workspaceId, t.holderBotId);
        if (t.executionRule) {
          const now = manager && dispatchExecutionRule(this.store, this.requireTask(manager.id), t.workspaceId, holders.get(t.key)?.options.executionMode);
          if (!now || now.source !== t.executionRule.source || now.mode === "read-only" ||
              (t.requireOffline ? "limited" : now.mode) !== t.executionRule.mode) throw new HostError("conflict", "执行权限已变化，请重新核对派工。");
        }
        const task = this.f.tasks.createTaskRecord({
          title: t.title,
          workspaceId: t.workspaceId,
          topicId,
          managerTaskId: manager?.id ?? null,
          ...(t.capabilityBotIds ? { capabilityBotIds: t.capabilityBotIds } : {}),
          ...(t.lead ? { lead: true } : {}),
          ...(t.lead && !t.leadBotId ? { leadMode: "local" as const } : {}),
          ...(description ? { description } : {}),
          column: "todo",
          ...(t.firstMessage ? { firstMessage: t.firstMessage } : {}),
        }, (created) => {
          if (t.executionPermission) setTaskExecutionPermission(this.store, created.id, t.executionPermission);
          const origin = manager?.originBrief?.workspaceId === created.workspaceId ? manager.originBrief : undefined;
          const contract = contracts?.get(t.key);
          const releaseFix = contract && t.key === "fix" && plan.operationId?.startsWith("key:release-");
          const criteria = t.lead || t.executionPermission === "read-only" ? [] : repairChecks(contract, origin);
          const runtimeChecks = plane?.sharedCheckout ? criteria.slice(2) : [];
          if (plane?.sharedCheckout && !t.lead && t.executionPermission === "read-only" && (t.completionCriteria || t.phase === "review")) {
            // Validate only new cards, after replaying any existing receipt. Never guess from words like "click".
            criteria.push(...orderCriteria(t.completionCriteria ?? ""));
            if (!criteria.length || criteria.some(row => !/^(?:\[(?:静态复核|共享实测)\]|【(?:静态复核|共享实测)】)\s*\S/u.test(row.normalize("NFKC"))))
              throw new HostError("bad_request", "共享 Unity 只读卡的 completionCriteria 每行须以 [静态复核] 或 [共享实测] 标明范围。实际操作、运行和截图验证用 [共享实测]，不可用源码推断替代。");
            runtimeChecks.push(...criteria.filter(sharedRunCriterion));
            if (!runtimeChecks.length && t.testScope === "dynamic-ui")
              throw new HostError("bad_request", "纯静态复核不需要 dynamic-ui。保留原实现卡的动态实测要求。若本卡也承担实测，请分列 [共享实测] 并确认测试入口。");
          } else if (t.unityScope) {
            // Freeze the original row numbers. A repair contract may already own the first rows.
            const rows = orderCriteria(t.completionCriteria ?? "");
            const offset = criteria.length;
            criteria.push(...rows);
            runtimeChecks.push(...rows.filter(sharedRunCriterion));
            if (offset) t.unityScope = { ...t.unityScope, visualSteps: t.unityScope.visualSteps.map(index => index + offset) };
          } else if (!t.lead && t.completionCriteria && !releaseFix && (criteria.length || plane?.sharedCheckout && sharedRunCriterion(t.completionCriteria))) {
            // An explicit shared run keeps its runtime flag across all fragments, regardless of the task title.
            const lines = plane?.sharedCheckout ? t.completionCriteria.split(/\r?\n/) : [t.completionCriteria];
            for (const line of lines) for (let start = 0; start < line.length; start += 900) {
              const condition = line.slice(start, start + 900).trim();
              if (!condition) continue;
              criteria.push(condition);
              if (plane?.sharedCheckout && sharedRunCriterion(line)) runtimeChecks.push(condition);
            }
          }
          if (plane?.sharedCheckout && !t.lead) unityRows(criteria, t.completionCriteria, runtimeChecks);
          if (plane?.sharedCheckout && !t.lead && t.executionPermission === "workspace-write" &&
              !t.unityScope && t.completionCriteria && sharedRunCriterion(t.completionCriteria))
            throw new HostError("bad_request", "可写卡承担 [共享实测] 时，请主控填写 unityScope 的 mode、reason、visualSteps。");
          freezeBrief(this.store, created, origin, criteria, runtimeChecks);
          if (manager && !plane && !t.lead) bindPractices(this.store, created, t.practiceRefs);
          if (!plan.planePlanHash) saveAssignment(this.store, created.id, t.firstMessage || this.startInstruction(created));
          if (t.leadBotId) this.appointPlannedLead!(created, t.leadBotId, plan.id, t.key, run);
          else if (t.routeKey) setTaskDispatchRoute(this.store, created.id, t.routeKey, t.routeBotDeclined ? t.holderReason : undefined);
          const holder = holders.get(t.key);
          if (holder) {
            const bot = enabledExecutorBot(this.store, holder.bot.id);
            const refusal = workspaceBotRefusal(this.store, created.workspaceId, holder.bot.id, bot.name);
            if (refusal) throw new HostError("bad_request", refusal);
            if (bot.profileId !== holder.profileId) throw new HostError("conflict", "持卡 Bot 的渠道已变化，请重新派工。");
            assertHolderOffChain(this.store, manager?.id, holder.bot.id);
            saveTaskExecutor(this.store, created.id, holder);
          }
        }, plane?.planHash, run && t.profileId && !t.leadBotId ? plannedModel(t.profileId, t.options) : undefined);
        if (t.networkAccess && manager) setTaskExecutionNetworkAccess(this.store, task.id, manager.id);
        setTaskOwnership(this.store, task.id, t);
        if (t.contextBasis) this.f.sharedContext.apply(plan.fromSessionId, { ...t.contextBasis, taskIds: [task.id] });
        if (topicId) this.f.canvases.canvasPlaceTask(task.id, groups.get(t.workspaceId) ?? null);
        made.push({ key: t.key, task });
      }
      const taskIdFor = (key: Id) => made.find((m) => m.key === key)?.task.id ?? key;
      const shared = manager && plane?.sharedTree;
      if (shared && kept.some((task) => !task.lead)) {
        sparseAdded = this.worktrees.assignShared(manager.id, plane, kept.flatMap(requestedPaths));
      }
      for (const t of kept) if (!shared && t.execution?.kind === "worktree") {
        const task = made.find((m) => m.key === t.key)!.task;
        this.worktrees.assign(task, t.execution.baseCommit, (t.execution.integrateFrom ?? []).map(taskIdFor), t.execution.branch, t.execution.sparsePaths);
      }
      if (leadRoot) for (const [workspaceId, base] of leadBases) this.worktrees.assignLeadTree(leadRoot.id, workspaceId, base);
      // A checkout can be reclaimed and recreated at exactly the same path. Bind to the
      // allocation after it was recorded, so replacement invalidates the old grant.
      for (const t of kept) if (t.executionRule) {
        const runtime = t.profileId ? this.requireProfile(t.profileId).runtime : "codex";
        saveExecutionGrant(this.store, this.requireTask(taskIdFor(t.key)), { ...t.executionRule, profileId: t.profileId, ...(runtime !== "codex" ? { runtime } : {}) });
      }
      if (!shared) for (const t of kept) if (t.requiredPaths && !(t.execution?.kind === "worktree" && t.execution.sparsePaths)) {
        this.worktrees.requirePaths(made.find(m => m.key === t.key)!.task, t.requiredPaths);
      }
      if (manager && topicId) this.f.canvases.layoutNewManagedCards(made.map((m) => m.task.id));
      if (topicId) {
        for (const t of kept) {
          const to = made.find((m) => m.key === t.key)!.task.id;
          // A key of this plan, or a task the topic has already (2026-11-17).
          for (const dep of t.dependsOn) this.f.canvases.canvasAddDependency(taskIdFor(dep), to);
        }
      }
      const saved = this.save({ ...plan, topicId, tasks: kept, state: "accepted", decidedAt: new Date().toISOString(), created: made.map((m) => ({ key: m.key, taskId: m.task.id })) });
      bindCreated?.(saved.created!);
      if (run) {
        const pending = this.pending();
        for (const t of kept) {
          if (!t.profileId || t.leadBotId) continue;
          const taskId = made.find((m) => m.key === t.key)!.task.id;
          const task = this.requireTask(taskId);
            const checklist = plane?.sharedCheckout && !t.lead
              ? unityChecklist(task, t.completionCriteria, t.executionPermission === "read-only", t.unityScope) : "";
          pending[taskId] = { taskId, planId: plan.id, managerTaskId: manager?.id ?? null, rootTaskId: managementRoot(id => this.store.getTask(id), taskId)?.id ?? null, dependsOn: t.dependsOn.map(taskIdFor), profileId: t.profileId, text: this.startInstruction(task) + checklist, ...(t.lead ? { localLead: true } : {}), ...(t.options ? { options: t.options } : {}) };
        }
        this.store.setKv(STARTS_KEY, JSON.stringify(pending));
      }
      return saved;
    });
    if (!made.length) return accepted;
    if (manager) this.host.dispatchTiming.log("proposal-committed", { planId: plan.id, taskId: manager.id, termId: term?.termId, sessionId: plan.fromSessionId, taskCount: made.length });
    const finish = async () => {
      // Paths this dispatch added to the job's sparse tree: prepare applies them (and every card's start retries a failure).
      if (manager && sparseAdded.length) await this.worktrees.prepare(manager.id).catch((error: unknown) => this.log(`worktree paths for ${manager.id}: ${String(error)}`));
      // Ready leads and workers prepare their own checkout in their respective start queues.
      if (run) await this.startTasks(made.map(m => m.task.id));
      else for (const { task } of made) {
        if (this.stopped) return;
        await this.worktrees.prepare(task.id).catch((error: unknown) => this.log(`worktree for ${task.id}: ${String(error)}`));
      }
      if (this.stopped) return;
      const lines = made.map((m) => `- ${m.task.title}（${m.task.id}）`);
      const dropped = plan.tasks.length - made.length;
      const warnings = this.dispatchWarnings(accepted);
      const warningBlock = warnings.length ? `\n${warnings.map((warning) => `注意：${warning}`).join("\n")}` : "";
      this.tellLead(
        plan,
        `${manager ? "已按你的分工" : "人确认了你的拆任务提案"}「${firstLine(plan.summary)}」，建了 ${made.length} 个任务${dropped ? `（${dropped} 个没有采用）` : ""}，${run ? "满足派工和接入条件的任务自动启动，等待项以画布为准" : "放在待办里，等人开始"}：\n${lines.join("\n")}${topicId ? "\n它们已经在专题画布上，依赖也连好了。" : ""}${warningBlock}`,
        !returnedToCaller,
      );
    };
    if (deferStart) setImmediate(() => {
      if (!this.stopped) void finish().catch((error: unknown) => this.log(`task plan ${plan.id} preparation: ${String(error)}`));
    }).unref();
    else await finish();
    return accepted;
  }

  /** Non-blocking reminders for a committed plan: missing shared context, direct-card sprawl, or patch-card overlap. */
  dispatchWarnings(plan: TaskPlan): string[] {
    if (plan.state !== "accepted" || !plan.fromTaskId || !plan.created?.length) return [];
    const manager = this.store.getTask(plan.fromTaskId);
    if (!manager || !manager.lead || manager.archivedAt) return [];
    const allTasks = this.store.listTasks();
    const byId = new Map(allTasks.map((task) => [task.id, task]));
    const byKey = new Map(plan.tasks.map((task) => [task.key, task]));
    const created = plan.created.map(({ key, taskId }) => ({ key, taskId, planned: byKey.get(key), task: byId.get(taskId) }))
      .filter((entry): entry is { key: string; taskId: Id; planned: PlannedTask; task: Task } => !!entry.planned && !!entry.task);
    if (!created.length) return [];

    const warnings: string[] = [];
    for (const { planned, task } of created) if (planned.requiredPaths) {
      const missing = this.worktrees.missingInputs(task, planned.requiredPaths);
      if (missing.length) warnings.push(`任务「${task.title}」在当前目录没有找到 ${missing.slice(0, 5).join("、")} 等 ${missing.length} 项输入。请核对路径或确认是否要新建，现有检出方式保持不变。`);
    }
    const root = managementRoot(allTasks, manager.id);
    const rootContext = root ? this.f.sharedContext.get(root.id).context : null;
    if (rootContext?.currentVersion) {
      const unbound = created.filter(({ planned }) => !planned.contextBasis);
      if (unbound.length) {
        warnings.push(`管理根已发布共同需求 v${rootContext.currentVersion}（${rootContext.id}），但以下任务未绑定 contextBasis：${unbound.map((m) => `${m.task.title}（${m.task.id}）`).join("、")}。如它们须遵守统一知识库或策划版本，请用 context_apply 显式绑定。`);
      }
    }

    const activeDirectWorkers = allTasks.filter((t) => !t.archivedAt && !t.lead && !t.remote && t.managerTaskId === manager.id && t.column !== "done");
    if (created.some(({ planned }) => !planned.lead) && activeDirectWorkers.length > DIRECT_WORKER_SPRAWL_THRESHOLD) {
      warnings.push(`当前直属活跃执行卡已有 ${activeDirectWorkers.length} 张，请确认存在单一主实现负责人对完整版本和整合收口，避免把同一交付横切拆成过多零散小卡。`);
    }

    const createdIds = new Set(created.map(({ taskId }) => taskId));
    const existingDirectWorkers = activeDirectWorkers.filter((t) => !createdIds.has(t.id));
    let overlapCount = 0;
    for (const { planned, task } of created) {
      if (overlapCount >= OVERLAP_WARNING_LIMIT) break;
      if (planned.lead || planned.phase === "review" || planned.executionPermission === "read-only" || !planned.ownedPaths?.length) continue;
      for (const other of existingDirectWorkers) {
        if (other.workspaceId !== task.workspaceId) continue;
        const otherPaths = taskOwnership(this.store, other.id)?.ownedPaths;
        if (!otherPaths?.length) continue;
        const hits = findOverlappingPaths(planned.ownedPaths, otherPaths);
        if (!hits.length) continue;
        warnings.push(`新建任务「${task.title}」（${task.id}）的写入路径（${hits.join("、")}）与已有未完成直属卡「${other.title}」（${other.id}，${other.column}）重叠；若是修复、补测或同模块续做，优先用 task_review_result 退回或在原卡 task_message 续派，避免另开补丁卡。`);
        overlapCount += 1;
        break;
      }
    }
    return warnings;
  }

  dismiss(id: Id, input: { note?: unknown }): TaskPlan {
    const plan = this.requirePlan(id);
    if (plan.state !== "open") throw new HostError("conflict", "this proposal was decided already");
    const note = optionalText(input.note, "note", SUMMARY_MAX);
    const dismissed = this.save({ ...plan, state: "dismissed", decidedAt: new Date().toISOString(), ...(note ? { note } : {}) });
    this.tellLead(plan, `人没有采用你的拆任务提案「${firstLine(plan.summary)}」${note ? `：${note}` : "。"}`);
    return dismissed;
  }

  /** Keep the audit mail and automatically continue the lead through the durable inbox. */
  private tellLead(plan: TaskPlan, text: string, notify = true): void {
    try {
      const term = plan.fromTaskId ? this.currentTerm?.(plan.fromTaskId) : null;
      const target = term ? term.sessionId : plan.fromSessionId;
      if (!target) return;
      this.f.collab.sendMail(null, { kind: "session", sessionId: target }, text,undefined,"dispatch");
      if (notify && plan.fromTaskId && (!term || (term.state === "active" && term.runState !== "paused"))) void this.f.sessions.inbox.put(target, text, undefined, `i-taskplan-${plan.id}-${createHash("sha256").update(text).digest("hex").slice(0, 20)}`, { purpose: "notification", rebaseOnContextUpgrade: true }).catch((error: unknown) => this.log(`task plan notification: ${String(error)}`));
    } catch {
      // The 主控's session is gone: the proposal still records the decision.
    }
  }

  private pending(): Record<Id, PendingStart> {
    return JSON.parse(this.store.getKv(STARTS_KEY)?.value ?? "{}");
  }

  legacyLeadStartText(taskId: Id): string | undefined { return this.pending()[taskId]?.text; }

  pendingProfileId(taskId: Id): Id | undefined { return this.pending()[taskId]?.profileId; }

  /** Read the shared launch queue once per board snapshot, only for cards without a holder snapshot. */
  projectPendingModels(tasks: Task[]): Task[] {
    const pending = this.pending();
    return tasks.map(task => this.projectPendingModel(task, pending));
  }

  projectPendingModel(task: Task, pending?: Record<Id, PendingStart>): Task {
    if (task.plannedModel || task.holderBot || task.column !== "todo" || task.remote || task.archivedAt) return task;
    const entry = (pending ?? this.pending())[task.id];
    if (!entry || entry.taskId !== task.id || typeof entry.profileId !== "string" || !entry.profileId || entry.managerTaskId !== (task.managerTaskId ?? null) || !!entry.localLead !== !!task.lead) return task;
    return { ...task, plannedModel: plannedModel(entry.profileId, entry.options) };
  }

  startInstruction(task: Task): string {
    if (task.firstMessage) return task.firstMessage;
    if (!task.description) return task.title;
    // The role card already carries the contract preview. Never abbreviate an explicit opening message.
    return task.description.length <= 180 ? task.description : `开工前用 task_get({taskId:"${task.id}",section:"description"}) 读取本卡的要求和完成条件。`;
  }

  private reference(result: TaskResult) {
    return { taskId: result.taskId, resultId: result.id, title: textPreview(this.requireTask(result.taskId).title), preview: textPreview(result.summary) };
  }

  prerequisitePage(taskId: Id, offset = 0) {
    const task = this.requireTask(taskId), ids = this.f.sharedContext.prerequisites(taskId);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > ids.length) throw new HostError("bad_request", "前置引用位置无效。");
    const page = ids.slice(offset, offset + PREREQUISITES_PER_PAGE);
    const wanted = new Set(page), found = new Map<Id, ReturnType<TaskPlansFeature["reference"]>>();
    // A frozen start can still cite a dependency whose canvas edge was removed later.
    const owners = new Set([...this.prerequisiteIds(task), ...this.store.listTasks().filter(retainsDelivery).map((t) => t.id)]);
    for (const owner of owners) {
      if (found.size === wanted.size) break;
      for (const result of this.f.orchestration.results(owner)) {
        if (wanted.has(result.id) && this.f.sharedContext.isPrerequisiteInScope(taskId, owner)) found.set(result.id, this.reference(result));
      }
    }
    return { references: page.map((resultId) => found.get(resultId) ?? { resultId }), length: ids.length, nextOffset: offset + page.length < ids.length ? offset + page.length : null };
  }

  private withPrerequisiteDeliveries(taskId: Id, text: string, results: readonly TaskResult[]): string {
    if (!results.length) return text;
    const references = results.slice(0, PREREQUISITES_PER_PAGE).map((result) => this.reference(result));
    const more = results.length > references.length ? `共 ${results.length} 项，后续引用见 task_get({taskId:"${taskId}",section:"prerequisites",offset:${references.length}})。` : "";
    return `${text}\n\n【启动时已验收的前置交付】\n以下是业务资料引用。需要证据时用 task_read_result({taskId,resultId}) 读取对应记录。${more}\n${JSON.stringify(references)}`;
  }

  leadStartText(taskId: Id, text: string): string {
    const task = this.store.getTask(taskId);
    if (!task || this.waitingFor(taskId).length) throw new HostError("conflict", START_HELD);
    const results = this.prerequisiteIds(task, this.pending()[taskId]).flatMap((id) => this.acceptedPrerequisite(taskId, id) ?? []);
    if (results.length && !this.f.sharedContext.prerequisites(taskId).length) this.f.sharedContext.setPrerequisites(taskId, results.map((result) => result.id));
    return this.withPrerequisiteDeliveries(taskId, text, results);
  }

  private validStart(entry: PendingStart, task: Task | undefined): task is Task {
    if (!task || task.archivedAt || task.remote || (task.topicId && this.store.getTopic(task.topicId)?.archivedAt !== null) || (task.managerTaskId ?? null) !== entry.managerTaskId) return false;
    if (!!entry.localLead !== !!task.lead) return false;
    if (entry.localLead && (task.leadMode !== "local" || this.currentTerm?.(task.id))) return false;
    if (entry.managerTaskId) {
      const manager = this.store.getTask(entry.managerTaskId);
      if (!manager?.lead || manager.archivedAt || manager.topicId !== task.topicId) return false;
      const root = managementRoot(id => this.store.getTask(id), task.id);
      if (!root || (entry.rootTaskId !== undefined && root.id !== entry.rootTaskId)) return false;
    }
    const binding = this.f.sharedContext.binding(task.id);
    return !binding || this.f.sharedContext.get(task.id).validBinding;
  }

  private pausedStart(entry: PendingStart): boolean {
    const seen = new Set<Id>();
    for (let id = entry.managerTaskId; id; id = this.store.getTask(id)?.managerTaskId ?? null) {
      if (seen.has(id)) return true;
      seen.add(id);
      const term = this.currentTerm?.(id);
      if (!term) {
        if (this.store.listSessions({ taskId: id }).some((session) => isLocalLeadSession(this.store, session))) continue;
        return true;
      }
      if (!term.sessionId || !this.assertManagementSession) return true;
      try { this.assertManagementSession(term.sessionId, term); } catch { return true; }
    }
    return false;
  }

  private verifyDispatch(entry: PendingStart, expected: readonly TaskResult[]): void {
    const task = this.store.getTask(entry.taskId);
    if (this.pending()[entry.taskId]?.planId !== entry.planId || !this.validStart(entry, task) || this.pausedStart(entry)) throw new HostError("conflict", START_HELD);
    if (task.capabilityBots?.length && task.managerTaskId) {
      const automatic = task.capabilityBots.filter(b=>b.delegated);
      if (automatic.length) collaborators(this.store, task.managerTaskId, task.workspaceId, automatic.map(b => b.id));
    }
    if (task.holderBot && task.managerTaskId && task.holderSource !== "person") assertAutoMember(this.store, task.managerTaskId, task.workspaceId, task.holderBot.id);
    const deps = this.prerequisiteIds(task, entry).map((id) => this.store.getTask(id));
    if (deps.some((dep) => !dep || !this.finished(dep, task))) throw new HostError("conflict", START_HELD);
    const results = deps.flatMap((dep) => this.acceptedPrerequisite(task.id, dep!.id)?.id ?? []);
    if (JSON.stringify(results) !== JSON.stringify(expected.map((result) => result.id))) throw new HostError("conflict", START_HELD);
  }

  /** An explicit full scan waits for all current work. Accepting a plan waits only for the cards it created. */
  startReady(): Promise<void> {
    this.clearScheduledStart();
    if (this.stopped || !this.store.db.isOpen) return this.starts.drain();
    try { return this.startTasks(Object.keys(this.pending())); }
    catch (error) { this.log(`task plan starts: ${String(error)}`); return Promise.resolve(); }
  }

  private async startTasks(ids: Id[]): Promise<void> {
    if (this.stopped || !this.store.db.isOpen) return;
    await Promise.all(ids.map(id => this.starts.run(id, async () => {
      if (this.stopped || !this.store.db.isOpen) return;
      try {
        const entry = this.pending()[id];
        if (entry) await this.startPending(entry);
      } catch (error) { this.log(`task plan start ${id}: ${String(error)}`); }
    })));
  }

  private async startPending(queued: PendingStart): Promise<void> {
    const { taskId, planId } = queued;
    if (this.host.platformUnavailable(taskId) || this.host.platformUnavailable(queued.rootTaskId)) return;
    // A relay or explicit session creation can precede this scan without having saved a row yet.
    while (!this.stopped && this.f.tasks.hasStartingSession(taskId)) await this.f.tasks.waitForSessionStarts(taskId);
    const initial = this.pending()[taskId];
    if (this.stopped || !initial || initial.planId !== planId) return;
    let entry = initial;
    let task = this.store.getTask(taskId);
    // DispatchQueue serialises each card. A persisted start flag here belongs to an
    // interrupted attempt. Reconcile it even if a handover or a batch is waiting for it.
    if (!entry.starting && (this.store.getKv(executionWaitKey(taskId)) || task?.holderSwitch?.state === "waiting")) return;
    const existing = this.store.listSessions({ taskId });
    // Historic anonymous leads can still use their saved instructions when someone appoints a Bot.
    if (task?.lead && !entry.localLead) return;
    if (!this.validStart(entry, task)) { this.dropPending(taskId, task); return; }
    if (existing.some((s) => this.store.hasWorkInput(s.id))) {
      this.host.transaction(() => {
        if (task?.firstMessage) this.f.tasks.updateTask(taskId, { firstMessage: "" });
        this.dropPending(taskId, task);
      });
      return;
    }
    if (entry.starting) {
      if (!entry.error) this.startFailed(entry, "上次启动尚无已确认的工作回执，需核对实际会话后恢复。");
      else this.setPending({ ...entry, starting: undefined });
      this.publish({ type: "task.upserted", task: this.requireTask(taskId) });
      return;
    }
    if (entry.error || task.column !== "todo" || this.pausedStart(entry)) return;
    if (this.releaseReady?.(taskId) === false) return;
    let stopTiming: (() => void) | undefined;
    let dispatchText: string | undefined;
    let dispatchSessionId: Id | undefined;
    let dispatchBaseline = existing;
    try {
      const treeStart = performance.now();
      const paths = !task.lead && entry.rootTaskId ? taskOwnership(this.store, taskId)?.ownedPaths : undefined;
      const order = paths?.length && taskExecutionPermission(this.store, taskId) === "workspace-write" ? workOrder(this.store, taskId) : undefined;
      const sources = paths && order?.sharedCheckout && order.approved && order.hasMember(taskId) ? assignedUnitySources(order, paths) : "";
      const checkout = await this.worktrees.prepare(taskId);
      const sourceIndex = await sources;
      // Changing holder keeps the plan id. Use the channel and options committed while Git was preparing the checkout.
      const current = this.pending()[taskId];
      if (this.stopped || !current || current.planId !== planId || current.starting || current.error || this.store.getKv(executionWaitKey(taskId))) return;
      entry = current;
      const checkoutReadyAt = new Date().toISOString(), checkoutMs = Math.round(performance.now() - treeStart);
      task = this.store.getTask(taskId);
      if (task?.holderSwitch?.state === "waiting") return;
      if (!this.validStart(entry, task)) { this.dropPending(taskId, task); return; }
      if (this.pausedStart(entry) || task.column !== "todo" || this.f.tasks.hasStartingSession(taskId)) return;
      const sessions = this.store.listSessions({ taskId });
      dispatchBaseline = sessions;
      if (sessions.some((s) => this.store.hasWorkInput(s.id))) {
        this.host.transaction(() => {
          if (task!.firstMessage) this.f.tasks.updateTask(taskId, { firstMessage: "" });
          this.dropPending(taskId, task);
        });
        return;
      }
      const prior = sessions.find((s) => s.kind === "main" && !s.archivedAt && s.writer !== "archived" &&
        (!entry.localLead || isLocalLeadSession(this.store, s, { allowPaused: true })) &&
        (!checkout || s.cwd === checkout.cwd) && s.profileId === entry.profileId &&
        (!entry.options?.model || s.options.model === entry.options.model) &&
        (!entry.options?.effort || s.options.effort === entry.options.effort) &&
        s.options.fast === entry.options?.fast &&
        (!entry.options?.permission || s.options.permission === entry.options.permission));
      if (prior && (sessionMoving(prior) || this.f.sessions.inbox.isPaused(prior.id))) return;
      const dependencies = this.prerequisiteIds(task, entry).map((id) => this.store.getTask(id));
      if (dependencies.some((dep) => !dep || !this.finished(dep, task!)) || (checkout && this.worktrees.view(taskId).waiting.length)) return;
      this.requireDispatchProfile(entry.profileId, entry.localLead);
      if (this.waitingOnLead(taskId) || this.store.getKv(executionWaitKey(taskId))) return;
      if (checkout) this.worktrees.assertStartable(taskId, checkout.cwd);
      const results = dependencies.flatMap((dep) => this.acceptedPrerequisite(taskId, dep!.id) ?? []);
      this.host.transaction(() => {
        this.f.sharedContext.setPrerequisites(taskId, results.map((result) => result.id));
        this.setPending({ ...entry, starting: true });
        this.f.tasks.updateTask(taskId, { column: "doing" });
      });
      const index = !task.lead && entry.rootTaskId && this.host.teamTasksEnabled() ? this.workerItemIndex?.(taskId, entry.rootTaskId) ?? "" : "";
      // A channel without a native role card must also see the evidence requirement before starting.
      const ownership = taskOwnership(this.store, taskId);
      const scope = ownership?.testScope;
      const review = !task.lead && ownership?.phase === "review";
      const evidence = scope && `本卡 testScope=${scope}。调用 task_submit_result 时，在对应的 acceptanceChecks 条目内填写 testEvidence.isolation（如何隔离数据）和 testEvidence.diffReview（实际核对的文件和结论），只读复核也需要。` +
        (scope === "dynamic-ui" ? "动态项另填 testEvidence.binding.entry 与 samples，每组包含 input、expected、display。非绑定项填 nonBindingReason。" : "") +
        (review ? "本卡要求但未实测的项目标为 unverified，说明原因。" : "未实测的部分标为 unverified，说明原因。") +
        "工作树由系统登记，项目原目录不要填 worktrees。具体要求见 amo_whoami。";
      const assignment = [entry.text, sourceIndex, review && REVIEW_QUESTIONS + REVIEW_GUIDANCE, evidence, index].filter(Boolean).join("\n\n");
      const text = this.withPrerequisiteDeliveries(taskId, assignment, results);
      dispatchText = text;
      dispatchSessionId = prior?.id;
      const beforeDispatch = () => {
        if (this.store.getKv(executionWaitKey(taskId))) throw new HostError("conflict", START_HELD);
        this.verifyDispatch(entry, results);
        if (this.releaseReady?.(taskId) === false) throw new HostError("conflict","发布协作的授权或前置结果已变化。");
        this.requireDispatchProfile(entry.profileId, entry.localLead);
      };
      // TasksFeature records the first start of a local lead. A reused main session only sends the saved instruction.
      if (!entry.localLead || prior) {
        if (!entry.localLead) this.host.dispatchTiming.log("worker-checkout-ready", { planId, taskId, checkoutReadyAt, hasWorktree: !!checkout, elapsedMs: checkoutMs });
        stopTiming = this.host.dispatchTiming.expectFirstWork({ kind: entry.localLead ? "lead" : "worker", taskId, planId, ...(prior ? { sessionId: prior.id } : {}) });
      }
      const collaboration = { kind: "assignment" as const, agentText: entry.text };
      if (prior) await this.f.sessions.sendMessage(prior.id, text, [], [], { purpose: "work", beforeDispatch, collaboration });
      else await this.f.tasks.addSession(taskId, { profileId: entry.profileId, text, [assignmentContext]: collaboration, ...(entry.options ? { options: entry.options } : {}) }, beforeDispatch);
      this.host.transaction(() => {
        this.f.tasks.updateTask(taskId, { firstMessage: "" });
        this.dropPending(taskId);
      });
    } catch (error) {
      stopTiming?.();
      if (this.stopped) return;
      // A failed checkout must not overwrite a concurrent retarget with its stale entry either.
      if (!dispatchText) {
        const current = this.pending()[taskId];
        if (!current || current.planId !== planId || this.store.getTask(taskId)?.holderSwitch?.state === "waiting") return;
        entry = current;
      }
      // A runtime failure can happen after the session was saved. Never silently make another one.
      if (this.store.listSessions({ taskId }).some((s) => this.store.hasWorkInput(s.id))) this.dropPending(taskId);
      else if (error instanceof Error && (error.message === START_HELD || this.store.getKv(executionWaitKey(taskId)))) {
        const current = this.store.getTask(taskId);
        if (this.pending()[taskId]?.planId === planId && this.validStart(entry, current) && current.column === "doing") this.host.transaction(() => {
          this.setPending(entry);
          this.f.tasks.updateTask(taskId, { column: "todo" });
        });
      } else if (error instanceof DeliveryToolsError && dispatchText) {
        const original = this.store.listSessions({ taskId }).find((s) => s.kind === "main" && !s.archivedAt && s.profileId === entry.profileId &&
          (dispatchSessionId ? s.id === dispatchSessionId : !dispatchBaseline.some((before) => before.id === s.id)));
        this.startFailed(entry, error.message, original && { sessionId: original.id, text: dispatchText });
      } else this.startFailed(entry, String(error));
    }
  }

  /**
   * 换持卡人 on a card still waiting in the start queue (Bot 持卡 step 2): it starts with the new holder's channel and
   * options. The dispatch permission still applies at start. False when the card is not queued or already starting.
   */
  retargetPending(taskId: Id, profileId: Id, options: PendingStart["options"]): boolean {
    const entry = this.pending()[taskId];
    if (!entry || entry.starting) return false;
    this.store.setKv(STARTS_KEY, JSON.stringify({ ...this.pending(), [taskId]: { ...entry, profileId, options } }));
    return true;
  }

  forgetPendingHolderPermission(taskId: Id): void {
    const entry = this.pending()[taskId];
    if (!entry) return;
    if (entry.starting) throw new HostError("conflict", "执行卡正在启动，请等开工结束再换持卡人。");
    const { permission: _old, ...options } = entry.options ?? {};
    this.setPending({ ...entry, options });
  }

  isPending(taskId: Id): boolean { return !!this.pending()[taskId]; }
  pendingStartError(taskId: Id): string | undefined { return this.pending()[taskId]?.error; }

  private refreshDroppedModel(task: Task): void {
    if (task.holderBot || task.column !== "todo" || task.remote || task.archivedAt) return;
    // Let the current transaction's events reach the board in sequence before publishing the correction.
    queueMicrotask(() => {
      const latest = !this.stopped && this.store.getTask(task.id);
      if (latest) this.publish({ type: "task.upserted", task: latest });
    });
  }

  private dropPending(taskId: Id, task?: Task): void {
    const pending = this.pending();
    delete pending[taskId];
    this.store.setKv(STARTS_KEY, JSON.stringify(pending));
    if (task) this.refreshDroppedModel(task);
  }

  private setPending(entry: PendingStart): void {
    const pending = this.pending();
    if (pending[entry.taskId]?.planId !== entry.planId) return;
    this.store.setKv(STARTS_KEY, JSON.stringify({ ...pending, [entry.taskId]: entry }));
  }

  private startFailed(entry: PendingStart, reason: string, retry?: { sessionId: Id; text: string }): void {
    if (this.pending()[entry.taskId]?.planId !== entry.planId) return;
    const plan = this.store.getTaskPlan(entry.planId);
    const task = this.store.getTask(entry.taskId);
    this.host.transaction(() => {
      this.setPending({ ...entry, starting: undefined, error: reason });
      if (retry) {
        const failed = this.store.findItems(retry.sessionId, "user", { delivery: "unsent", messagePurpose: "work" }, { limit: 1, newest: true })[0];
        const source = plan && entry.managerTaskId && plan.fromTaskId === entry.managerTaskId ? { relayFromSessionId: plan.fromSessionId } : {};
        const startup = this.startupContext?.(entry.taskId) ?? "";
        const ready = prepareCommunication(retry.text, { kind: "assignment", agentText: entry.text }, newId("i-dispatch"));
        const withStartup = (text: string) => startup && !text.includes(startup) ? `${text}\n\n${startup}` : text;
        if (failed?.type !== "user" || (failed.communication?.digest !== ready.communication.digest && !failed.text.startsWith(retry.text))) {
          const item = this.store.appendItem({ id: ready.communication.id, sessionId: retry.sessionId, type: "user", communication: ready.communication,
            text: this.f.sessions.withContext(retry.sessionId, withStartup(ready.text)), messagePurpose: "work", ...source,
            delivery: "unsent", deliveryReason: reason, createdAt: new Date().toISOString() });
          this.publish({ type: "item.appended", item });
        } else {
          const item = this.store.replaceItem({ ...failed, text: withStartup(failed.text), ...source, deliveryReason: reason });
          this.publish({ type: "item.updated", item });
        }
      }
      if (task) this.f.collab.addTaskNote(task.id, { text: `自动启动待核对。${reason.slice(0, 1500)} ${retry ? "恢复工具后，在原会话点「重新发送」。" : "请确认是否已创建执行会话，再从任务继续。"}` });
    });
    if (plan && task) this.tellLead(plan, `任务「${task.title}」未能确认自动启动。${reason} ${retry ? "原派工消息保留在原会话，恢复工具后可重新发送。" : "请检查实际执行会话后安排继续。"}`);
  }

  /** The task's prerequisites not finished yet (2026-11-17, plans/done/task-dependencies.md). */
  waitingFor(taskId: Id): Task[] {
    const task = this.store.getTask(taskId);
    return task ? this.waitingForTask(task, this.pending()[taskId], this.f.sharedContext.acceptedPrerequisiteCheck()) : [];
  }

  private waitingForTask(task: Task, entry: PendingStart | undefined, check: AcceptedPrerequisiteCheck): Task[] {
    return this.prerequisiteIds(task, entry).flatMap((id) => {
      const dep = this.store.getTask(id);
      return dep && !this.finished(dep, task, check) ? [dep] : [];
    });
  }

  /** Every live task still waiting for prerequisites, by id → theirs: for the board, the task page and the canvas. */
  waitingMap(): Record<Id, Id[]> {
    const pending = this.pending(), check = this.f.sharedContext.acceptedPrerequisiteCheck();
    const dependents = new Set(Object.keys(pending));
    for (const topic of this.store.listTopics()) for (const e of this.store.getCanvas(topic.id)?.edges ?? []) if (e.kind === "depends") dependents.add(e.to);
    const map: Record<Id, Id[]> = {};
    for (const id of dependents) {
      const task = this.store.getTask(id);
      if (!task || task.archivedAt) continue;
      const waiting = this.waitingForTask(task, pending[id], check);
      if (waiting.length) map[id] = waiting.map((t) => t.id);
    }
    return map;
  }

  /**
   * The person starting a task by hand (2026-11-17): with prerequisites unfinished, only once they confirmed it (the page
   * asks first). A task already started takes new sessions as before.
   */
  checkPersonStart(taskId: Id, confirmed: boolean): Task[] {
    if (!confirmed && this.store.listSessions({ taskId }).length) return [];
    const waiting = this.waitingFor(taskId);
    if (!confirmed && waiting.length) throw new HostError("conflict", `前置任务${titles(waiting)}还没完成，现在开始可能和它改到同一处。确定要提前开始，就确认后再开始一次。`);
    return waiting;
  }

  recordPersonEarlyStart(taskId: Id, sessionId: Id, waiting: readonly Task[]): void {
    if (!waiting.length) return;
    this.host.transaction(() => {
      const task = this.requireTask(taskId);
      this.store.setKv(EARLY_START_KEY + sessionId, JSON.stringify({ taskId, managerTaskId: task.managerTaskId ?? null, topicId: task.topicId, workspaceId: task.workspaceId, prerequisiteIds: waiting.map((prerequisite) => prerequisite.id) }));
      this.f.collab.addTaskNote(taskId, { text: `用户在 Studio 确认提前开始。确认时未完成的前置：${waiting.map((task) => `「${task.title}」（${task.id}）`).join("、")}。` }, sessionId);
    });
  }

  /**
   * A manager's 传话 (2026-11-17): work that would start the task, or reopen it, waits for its prerequisites. An inquiry
   * goes, and work to a task already working is not held up by a line drawn later (the user's decision 4).
   */
  checkDispatch(taskId: Id, purpose: MessagePurpose): void {
    if (keepsAcceptance(purpose)) return;
    this.worktrees.assertStartable(taskId);
    this.assertDependencyExecution(taskId, purpose);
  }

  private waitingOnLead(taskId: Id) {
    if (taskExecutionPermission(this.store, taskId) !== "workspace-write") return false;
    const task = this.store.getTask(taskId);
    const cwd = task && (this.worktrees.view(taskId).worktree?.cwd ?? this.store.getWorkspace(task.workspaceId)?.path);
    return !!cwd && leadTurnBusy(this.store, cwd);
  }

  assertDependencyExecution(taskId: Id, purpose: MessagePurpose, sessionId?: Id, confirmedEarly?: readonly Id[]): void {
    this.execution.checkNextCard(taskId, sessionId);
    if (this.store.getKv(executionWaitKey(taskId))) throw new HostError("conflict", "这张卡正在等待整批执行权限生效，请等待本轮结束或取消待生效修改。");
    if (keepsAcceptance(purpose)) return;
    if (this.waitingOnLead(taskId)) throw new HostError("conflict", "同一工作树的主控写入尚未结束，请等本轮及后台命令结束。");
    const waiting = this.waitingFor(taskId);
    if (!waiting.length) return;
    if (purpose === "work" && this.working(taskId)) return;
    const task = this.store.getTask(taskId);
    const previous = sessionId ? JSON.parse(this.store.getKv(EARLY_START_KEY + sessionId)?.value ?? "null") as (Pick<Task, "managerTaskId" | "topicId" | "workspaceId"> & { taskId: Id; prerequisiteIds: Id[] }) | null : null;
    const earlier = previous && task && previous.taskId === task.id && previous.managerTaskId === (task.managerTaskId ?? null) && previous.topicId === task.topicId && previous.workspaceId === task.workspaceId ? previous.prerequisiteIds : [];
    if (purpose === "work" && waiting.every((prerequisite) => confirmedEarly?.includes(prerequisite.id) || earlier.includes(prerequisite.id))) return;
    throw new HostError("conflict", `「${this.store.getTask(taskId)?.title ?? taskId}」的前置任务${titles(waiting)}还没完成（有直属主控的要它的主控验收），现在不能${purpose === "reopen" ? "让它重新开始" : "给它派工"}：等前置完成后再派，或者先删掉这条依赖线。只读询问（purpose: inquiry）不受影响。`);
  }

  /** Work began on the task: one of its sessions had a turn that was more than answering an inquiry or a notice. */
  private working(taskId: Id): boolean {
    return this.store.listSessions({ taskId }).some((s) => this.store.findItems(s.id, "turn", {}).some((t) => t.type === "turn" && !keepsAcceptance(t.messagePurpose ?? "work")));
  }

  /**
   * Who must finish first: the task's dependency lines on its topic's canvas, the one kind of dependency (2026-11-17) —
   * drawn by the person, `canvas_depend` or a plan's dependsOn. A plan outside any topic has no canvas: its list stays.
   */
  private prerequisiteIds(task: Task, entry?: PendingStart): Id[] {
    if (!task.topicId) return entry?.dependsOn ?? [];
    return (this.store.getCanvas(task.topicId)?.edges ?? []).filter((e) => e.kind === "depends" && e.to === task.id).map((e) => e.from);
  }

  /**
   * One standard (2026-11-17): a managed prerequisite is finished once its own direct manager accepted its latest delivery
   * and that still holds — whoever manages the dependent; one without a manager, once it is done.
   */
  private finished(dep: Task, dependent: Task, check?: AcceptedPrerequisiteCheck): boolean {
    if (!retainsDelivery(dep) || dep.column !== "done") return false;
    if (!dep.managerTaskId && !dep.lead) return true;
    const accepted = check ?? this.f.sharedContext.acceptedPrerequisiteCheck();
    return !!accepted(dependent.id, dep.id);
  }

  private acceptedPrerequisite(dependentId: Id, prerequisiteId: Id): TaskResult | undefined {
    return this.f.sharedContext.acceptedPrerequisiteCheck()(dependentId, prerequisiteId);
  }

  private checkOrderPlan(managerId: Id, planHash: string | undefined, tasks: PlannedTask[]): WorkOrder | undefined {
    const scope = dispatchOrder(this.store, managerId, planHash);
    if (!scope) return;
    const { sharedVerification, sharedCheckout, sharedTree, leadTree } = scope;
    const workers = tasks.filter((task) => !task.lead);
    if (sharedTree && workers.length) {
      this.worktrees.checkSharedDispatch(managerId, scope, workers.flatMap(requestedPaths));
    }
    scope.checkWorkerCount(workers.length);
    for (const task of tasks) {
      if (task.workspaceId !== scope.workspaceId) throw new HostError("conflict", "此执行项目不在 Plane 已批准范围内，请在原单重新批准。");
      if (task.unityScope) {
        const { visualSteps } = task.unityScope;
        const rows = orderCriteria(task.completionCriteria ?? "");
        if (!sharedCheckout || task.lead || task.executionPermission !== "workspace-write" || !rows.some(sharedRunCriterion))
          throw new HostError("bad_request", "unityScope 需要共享 Unity 可写卡和明确的 [共享实测] 条件。");
        if (visualSteps.some(index => !sharedRunCriterion(rows[index - 1] ?? "")) || task.testScope === "dynamic-ui" && !visualSteps.length)
          throw new HostError("bad_request", "visualSteps 请填写需要画面的 [共享实测] 行号，从 1 起，动态绑定须包含画面步骤。");
      }
      if (task.lead) continue;
      // In the top lead's shared tree (2026-12-02) kind "project", which lead prompts send for "no checkout of its own",
      // means that tree, as it does under a topic lead.
      const execution = leadTree && task.execution?.kind === "project" ? undefined : task.execution;
      if (scope.originalDirectory !== undefined) {
        if (execution?.kind === "worktree") throw new HostError("conflict", "此 猩球工单接单时已选定项目目录，执行任务须使用该目录。");
        continue;
      }
      if (execution && (execution.kind !== "worktree" || execution.baseCommit !== scope.baseCommit || execution.branch)) throw new HostError("conflict", "Plane 执行任务须使用批准提交上的独立工作树。");
      // Only the new shared tree refuses it; a legacy shared Unity job ("2") keeps accepting it (it needs no integration).
      if (leadTree && execution?.kind === "worktree" && execution.integrateFrom?.length) throw new HostError("bad_request", "本单的执行卡共用总主控的一棵工作树，不需要 integrateFrom，请用 dependsOn 排先后。");
      if (sharedVerification && !sharedCheckout && !requestedPaths(task).length) {
        throw new HostError("bad_request", "请在执行卡的 requiredPaths 或 execution.sparsePaths 中列出需要检出的文件或目录。");
      }
      const selected = execution ?? { kind: "worktree", baseCommit: scope.baseCommit } as const;
      task.execution = sharedVerification && !sharedTree && task.requiredPaths ? { ...selected, sparsePaths: task.requiredPaths } : selected;
    }
    return scope;
  }

  private checkOwnership(manager: Task | null, topicId: Id | null, plane: WorkOrder | undefined, tasks: readonly PlannedTask[]): void {
    const allTasks = this.store.listTasks();
    if (plane?.sharedCheckout) {
      // The root freezes one runner. Read-only runtime checks require an existing PlayMode entry.
      // Include accepted deliveries from other leads and batches, but never another approval version.
      const modes = tasks.flatMap(task => {
        if (task.lead || task.leadBotId) return [];
        if (task.unityScope) return [task.unityScope.mode];
        return task.executionPermission === "read-only" && sharedRunCriterion(task.completionCriteria ?? "") ? ["playmode" as const] : [];
      });
      if (modes.length) {
        for (const child of taskManagement(allTasks, plane.rootTaskId, { includeCompletedArchives: true }).descendants) {
          if (child.lead || !plane.hasMember(child.id)) continue;
          const scope = taskOwnership(this.store, child.id)?.unityScope;
          if (scope) modes.push(scope.mode);
          else if (child.requiredChecks?.some(check => check.runtime) && taskExecutionPermission(this.store, child.id) === "read-only") modes.push("playmode");
        }
        if (modes.includes("editmode")) {
          if (modes.includes("playmode") || approvedOrderTestScope(this.store, plane.jobId, plane.planHash).requiresPlayMode)
            throw new HostError("conflict", "同一工单只能选择一种共享验收方式，不能混用 EditMode 和 PlayMode。只读卡可单独承担静态复核。");
          if (modes.length > 1)
            throw new HostError("conflict", "同一工单只能由一张执行卡提供独立 EditMode 测试文件，请在原卡合并实测项。");
        }
      }
    }
    const rootTask = manager ? managementRoot(allTasks, manager.id) ?? manager : null;
    const rootId = rootTask?.id ?? null;
    const planeShared = !!plane?.sharedTree;
    const leadShared = !plane && !!rootId && usesLeadTree(this.store, rootId);
    const homeInPlace = leadShared && !!rootId && leadHomeInPlace(this.store, rootId);
    const inLeadSharedTree = (workspaceId: Id): boolean => leadShared && (!homeInPlace || workspaceId !== rootTask?.workspaceId);
    const directoryKeyOf = (task: PlannedTask): string => {
      if (planeShared) return `shared:plane:${plane!.rootTaskId}:${task.workspaceId}`;
      if (inLeadSharedTree(task.workspaceId)) return `shared:lead:${rootId}:${task.workspaceId}`;
      if (task.execution?.kind === "worktree") return `own:${task.key}`;
      return `project:${task.workspaceId}`;
    };
    const existingEdges = topicId
      ? (this.store.getCanvas(topicId)?.edges ?? []).filter((edge) => edge.kind === "depends").map(({ from, to }) => ({ from, to }))
      : [];
    // An explicitly writable lead has no ownedPaths. Account for that grant in both
    // proposal and acceptance checks, even when a legacy proposal omits all paths.
    const writable = tasks.filter(t => !t.lead && !t.leadBotId && t.executionPermission === "workspace-write");
    if (writable.length) for (const lead of grantedLeadSessions(this.store)) {
      const id = lead.taskId!;
      const sameRoot = !!rootId && managementRoot(allTasks, id)?.id === rootId;
      const shared = this.worktrees.sharesTree(id);
      const granted = shared && sameRoot ? (planeShared ? `shared:plane:${rootId}:${lead.workspaceId}` : `shared:lead:${rootId}:${lead.workspaceId}`)
        : !shared && !this.worktrees.hasOwnCheckout(id) ? `project:${lead.workspaceId}` : null;
      if (granted && writable.some(t => directoryKeyOf(t) === granted)) {
        throw new HostError("conflict", "同一工作树的主控仍有写权限，请先切回只读再派可写执行卡。只读核查可以继续。");
      }
    }
    const activeTasks: ActiveWriteTask[] = [];
    for (const other of allTasks) {
      if (other.archivedAt || other.lead || other.remote || other.column === "done") continue;
      const otherRootId = managementRoot(allTasks, other.id)?.id ?? null;
      const sameScope = (!!topicId && other.topicId === topicId) || (!!rootId && otherRootId === rootId);
      if (!sameScope) continue;
      let directoryKey: string;
      if (this.worktrees.hasOwnCheckout(other.id)) {
        directoryKey = `own:${other.id}`;
      } else if (planeShared && this.worktrees.sharesTree(other.id) && otherRootId === rootId) {
        directoryKey = `shared:plane:${plane!.rootTaskId}:${other.workspaceId}`;
      } else if (otherRootId === rootId && inLeadSharedTree(other.workspaceId) && !keptInPlace(this.store, other.id)) {
        directoryKey = `shared:lead:${rootId}:${other.workspaceId}`;
      } else if (this.worktrees.sharesTree(other.id) && !keptInPlace(this.store, other.id)) {
        directoryKey = `shared:other:${otherRootId ?? other.id}:${other.workspaceId}`;
      } else {
        directoryKey = `project:${other.workspaceId}`;
      }
      const ownership = taskOwnership(this.store, other.id);
      const executionPermission = taskExecutionPermission(this.store, other.id);
      activeTasks.push({
        id: other.id,
        title: other.title,
        directoryKey,
        ...(ownership?.phase ? { phase: ownership.phase } : {}),
        ...(ownership?.ownedPaths?.length ? { ownedPaths: ownership.ownedPaths } : {}),
        ...(executionPermission ? { executionPermission } : {}),
      });
    }
    validateTaskOwnership(tasks, { directoryKeyOf, existingEdges, activeTasks });
  }

  private requireDispatchProfile(id: Id, localLead = false): void {
    const profile = this.requireProfile(id);
    if (profile.hidden || profile.unavailable) {
      throw new HostError("bad_request", `执行渠道「${profile.label}」当前不可用${profile.unavailable ? `：${profile.unavailable}` : ""}。请用 task_plan_models 核对可用的执行渠道。`);
    }
    if (localLead && !supportsLeadRuntime(profile.runtime)) throw new HostError("bad_request", `渠道「${profile.label}」不支持启动本地只读主控，请选择其他渠道。`);
  }

  /** A new plan can depend on an already archived, accepted delivery in its topic. */
  private topicPrerequisites(topicId: Id | null): Set<Id> {
    return new Set(topicId ? this.store.listTasks().filter((t) => t.topicId === topicId && retainsDelivery(t)).map((t) => t.id) : []);
  }

  private workspaceByRef(ref: string): Id {
    const live = this.store.listWorkspaces().filter((w) => !w.archivedAt);
    const named = live.filter((w) => w.name === ref);
    const ws = live.find((w) => w.id === ref) ?? (named.length === 1 ? named[0] : undefined);
    if (!ws) throw new HostError("bad_request", `project ${ref} not found (give its id or name; project_context lists them)`);
    return ws.id;
  }

  worktreeIntegrations(taskId: Id) { return this.worktrees.view(taskId); }
  verifyWorktrees(task: Task, session: Session, input: unknown) { return this.worktrees.verifyDelivery(task, session, input); }
}

// A Unity folder's sidecar is a sibling. Grant it only to the owner of that exact approved fixture root.
function includeFixtureMeta(order: WorkOrder, tasks: PlannedTask[]) {
  const owners = tasks.filter(t => !t.lead && !t.leadBotId && t.phase !== "review" && t.executionPermission === "workspace-write" &&
    t.ownedPaths?.some((p, _, paths) => /(?:^|\/)Assets\//.test(p) && !p.endsWith(".meta") && !paths.includes(p + ".meta")));
  if (!owners.length) return;
  const project = resolveUnityLayout(order.projectPath, order.baseCommit);
  if (!project) return;
  const { ownership } = fixturePolicy(order.projectPath, order.baseCommit, project.directory, [], true);
  for (const owner of owners) {
    const paths = owner.ownedPaths!;
    const missing = ownership.flatMap(({ path, meta }) => meta && paths.includes(path) && !paths.includes(meta) ? [meta] : []);
    // The 100-path input cap was enforced above. Validate generated paths separately, before the final conflict check.
    if (missing.length) owner.ownedPaths = [...paths, ...normalizeOwnedPaths(missing)!].sort();
  }
}

function optionalText(v: unknown, what: string, max: number): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") throw new HostError("bad_request", `${what} must be text`);
  const t = v.trim();
  if (t.length > max) throw new HostError("bad_request", `${what} is limited to ${max} characters`);
  return t || undefined;
}

function proposedExecutionPermission(value: unknown): TaskPlanExecutionPermission {
  if (value === undefined) return "read-only";
  const permission = TASK_PLAN_EXECUTION_PERMISSIONS.find((scope) => scope === value);
  if (!permission) throw new HostError("bad_request", "主控派工权限须为 read-only（只读）或 workspace-write（工作区可写）。");
  return permission;
}

function plannedBasis(value: unknown): PlannedTask["contextBasis"] {
  if (value === undefined || value === null) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HostError("bad_request", "contextBasis 必须包含 contextId 和 version。");
  const { contextId, version } = value as Record<string, unknown>;
  if (typeof contextId !== "string" || !contextId.trim() || typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) throw new HostError("bad_request", "contextBasis 需要有效 contextId 和正整数 version。");
  return { contextId, version };
}

function plannedPaths(value: unknown, execution: PlannedTask["execution"]): string[] | undefined {
  if (value === undefined) return;
  const paths = normalizeSparsePaths(value);
  if (execution?.kind === "worktree" && execution.sparsePaths && JSON.stringify(paths) !== JSON.stringify(execution.sparsePaths)) {
    throw new HostError("bad_request", "requiredPaths 与 execution.sparsePaths 的检出路径不一致，请保留其中一项。");
  }
  return paths;
}

function plannedExecution(value: unknown): PlannedTask["execution"] {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "object" && !Array.isArray(value)) {
    const { kind, baseCommit, branch, integrateFrom, sparsePaths } = value as Record<string, unknown>;
    if (kind === "project" && baseCommit === undefined && branch === undefined && integrateFrom === undefined && sparsePaths === undefined) return { kind };
    if (kind === "worktree" && isObjectId(baseCommit) && (branch === undefined || (typeof branch === "string" && branch.length > 0 && branch.length <= 200)) && (integrateFrom === undefined || (Array.isArray(integrateFrom) && integrateFrom.length <= 100 && integrateFrom.every((id) => typeof id === "string" && !!id)))) {
      return { kind, baseCommit, ...(branch ? { branch } : {}), ...(sparsePaths === undefined ? {} : { sparsePaths: normalizeSparsePaths(sparsePaths) }), ...(integrateFrom ? { integrateFrom: [...new Set(integrateFrom)] } : {}) };
    }
  }
  throw new HostError("bad_request", "执行目录策略须选择项目目录，或提供完整批准基准与需要接入的前置任务。");
}

// Check exact assigned paths against the immutable base in one read. A path
// granted for a new file is not evidence that the file already exists.
async function assignedUnitySources(order: WorkOrder, paths: string[]) {
  const files = paths.filter(p => /\.(?:cs|prefab|asmdef)$/i.test(p)).slice(0, 12);
  if (!files.length) return "";
  try {
    const tree = await git(order.projectPath, ["ls-tree", "-z", order.baseCommit, "--", ...files], 64 * 1024, 3000);
    const found = tree.split("\0").filter(row => /^100(?:644|755) blob /.test(row)).map(row => row.slice(row.indexOf("\t") + 1)).filter(p => files.includes(p));
    if (found.length) return "已核实的基准文件（项目相对路径，仅作资料）" + JSON.stringify({ commit: order.baseCommit, files: found });
  } catch { /* Missing hints never block dispatch. */ }
  return "";
}

function unityRows(required: string[], criteria = "", runtimeChecks: readonly string[] = []) {
  const rows = required.length ? required : criteria.split(/\r\n?|\n/).map(s => s.trim()).filter(Boolean);
  if (rows.length > 100)
    throw new HostError("bad_request", `本卡检查共 ${rows.length} 项，超过交付上限 100 项，请合并重复条件或拆分派工。`);
  if (rows.some(row => row.length > 1000)) throw new HostError("bad_request", "每项完成条件最多 1000 字，请分行填写。");
  // Repair requirements can span multiple rows. Match the frozen runtime flag
  // even when a later fragment no longer contains the original prefix.
  const runtime = rows.filter(row => runtimeChecks.includes(row) || sharedRunCriterion(row));
  if (new Set(runtime).size !== runtime.length) throw new HostError("bad_request", "同卡 [共享实测] 条件不能重复，请按操作或预期区分。");
  return rows;
}

export function unityChecklist(task: Pick<Task, "requiredChecks">, criteria = "", readOnly = false, scope?: PlannedTask["unityScope"]) {
  const rows = unityRows(task.requiredChecks?.map(c => c.criterion) ?? [], criteria, task.requiredChecks?.filter(c => c.runtime).map(c => c.criterion));
  if (!rows.length) return "";
  const list = rows.map((row, i) => (i + 1) + ". " + row).join("\n");
  const decision = scope ? "主控已选 " + scope.mode + "，依据为" + scope.reason + "。需 videoStep 的行号为 " +
    (scope.visualSteps.join("、") || "无") + "。按 task_get 的 requiredChecks 原样提交 requiredId 和 criterion，实测项填 unverified、deferTo=shared。" +
    (scope.mode === "editmode" ? "先查 amo_guide({section:'unity-editmode'})，按需复用工具。" : "") : "";
  const action = readOnly
    ? "只提交本卡 requiredId 与原文对应的证据。" + (rows.some(sharedRunCriterion)
      ? "本卡 [共享实测] 填 unverified 和 deferTo=shared，同时填本卡树中已核实的 playModeFile、playModeMethod。缺入口用 decision_request 交主控，禁止用静态结论替代。"
      : "只核对静态证据，不添加卡外运行项或 PlayMode 参数。")
    : "按入口批量读相关文件，定向补缺，优先复用夹具。局部逻辑、界面和动画优先用独立 unityEditModeTest，只交授权的测试 .cs，程序集和 .meta 由 Host 生成。游戏启动、场景切换、跨系统实测或真实运行时生命周期用 PlayMode，核对配套 .meta、playModeFile、playModeMethod 和 playModeCheckCount。两种模式均按 acceptanceChecks 顺序逐项输出真实 CHECK，含静态项。界面交互保留本版画面。";
  return `\n\n派工检查清单（${rows.length} 项）。` + decision + action +
    (list.length <= 3000 ? "\n" + list : "完整条目见本卡完成标准和 requiredChecks。");
}

function taskDescription(task: PlannedTask): string {
  return [task.description, task.completionCriteria && `完成标准\n${task.completionCriteria}`].filter(Boolean).join("\n\n");
}

/**
 * Keys are unique; dependencies name other planned tasks, or (2026-11-17) live tasks of the topic (`existing`), and make no
 * cycle — a task there cannot depend on one not made yet.
 */
function checkKeys(tasks: readonly PlannedTask[], existing: ReadonlySet<Id> = new Set()): void {
  const keys = new Set<string>();
  for (const t of tasks) {
    if (t.lead && t.requiredPaths) throw new HostError("bad_request", "requiredPaths 仅用于执行卡。");
    if (keys.has(t.key)) throw new HostError("bad_request", `two tasks share the key ${t.key}`);
    keys.add(t.key);
  }
  const edges: Array<{ from: string; to: string }> = [];
  for (const t of tasks) {
    if (t.execution?.kind === "worktree" && t.execution.integrateFrom?.some((item) => !t.dependsOn.includes(item))) throw new HostError("bad_request", `任务 ${t.key} 的工作树接入项必须是它的前置依赖。`);
    for (const d of t.dependsOn) {
      if (!keys.has(d)) {
        if (!existing.has(d)) throw new HostError("bad_request", `task ${t.key} depends on ${d}, which is neither in the proposal nor an available prerequisite in this topic`);
        continue;
      }
      if (wouldCycle(edges, d, t.key)) throw new HostError("bad_request", `the dependencies of ${t.key} make a cycle`);
      edges.push({ from: d, to: t.key });
    }
  }
}

const firstLine = (text: string) => text.split(/\r?\n/)[0]!.slice(0, 80);
const titles = (tasks: readonly Task[]) => tasks.map((t) => `「${t.title}」`).join("");
