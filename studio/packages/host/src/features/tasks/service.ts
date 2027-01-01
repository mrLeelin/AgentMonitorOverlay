import { createHash } from "node:crypto";
import { composeTodoOpening } from "@amo-studio/protocol";
import { mkdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { CanvasDoc, Id, NewSessionInput, NewTaskInput, OutsideSessionList, OutsideSessionPreview, Session, SessionOptions, Task, TaskColumn, TaskNetworkAccess, TaskResult, Workspace } from "@amo-studio/protocol";
import { independentBotReview, inTurn, isCommon, isManagedBy, withoutRoutingBrief, MAIN_CANVAS_ID, removeTask, splitFileRefItems, taskManagement, TASK_COLUMNS, TASK_DESCRIPTION_MAX, TASK_FIRST_MESSAGE_MAX } from "@amo-studio/protocol";
import { HostError, sessionOptions, sessionMoving, LEGACY_COMMON_WORKSPACE_KEY, COMMON_NAME, SCHEDULER_TASK_KEY } from "../../core/shared.js";
import { Feature, type FeatureHost } from "../../core/feature.js";
import { managesTask } from "../../core/role.js";
import { fillDefaults, readModelPrefs } from "../../core/model-prefs.js";
import { rememberGroup } from "../botdata/team-choice.js";
import { bindPractices, refreshPendingPractices } from "../botdata/experience.js";
import { assignedExecutor, cardPermission, assertBotTaskEnabled, botInstructions, botPermission, enabledExecutorBot, hasPendingBotReply, isBotTask, saveTaskExecutor, taskExecutor, type TaskExecutor } from "../botdata/data.js";
import { bumpTaskExecutionEpoch, effectiveTaskExecution, executionGrant, executionPolicyRevision, isTaskEffectivelyReadOnly, pendingExecutionCommand, projectExecutionRule, requireModelExecution, saveTaskExecutionSetting, taskExecutionView, taskSubtreeIds } from "../../store/execution-policy.js";
import { isElevatedExecutionMode, type TaskExecutionUpdate, type TaskExecutionView } from "@amo-studio/protocol";
import { readBotFiles } from "../botdata/files.js";
import { expireLeadPatches } from "../../store/lead-patches.js";
import { holderSwitch } from "../../store/holder-switch.js";
import { executionOwner } from "../../store/execution-owner.js";
import { configuredBotSkills } from "../botdata/skills.js";
import { isWorkOrderTask, orderForMember, workOrder } from "../../store/work-order.js";
import { isOrderWorker, orderWorkerSession, orderWorkerWorkspaceId, isolatedOrderTask, orderChatForRoot } from "../../store/work-order-identity.js";
import { CODEX_PROMOTED_THREAD_PREFIX } from "../../store/kv-keys.js";
import { setTaskExecutionNetworkAccess, taskExecutionNetworkAccess, taskExecutionPermission } from "../../store/task-execution-permission.js";
import { keepStartedInPlace, leadPolicyRoot, leadTreeRoot, underIncludingArchived, usesLeadTree } from "../../store/lead-tree.js";
import { readOnlyBotPermission, supportsBotRuntime, supportsLeadRuntime } from "@amo-studio/protocol";
import { createForkWorktree, resolveProjectBranch, switchProjectBranch } from "../checkout/fork-worktree.js";
import { directTaskCwd, personalBotCheckout, rememberDirectWorktree, rollbackDirectCheckout } from "../checkout/registry.js";
import { assertBotTreeAvailable } from "../checkout/bot-delivery-state.js";
import { checkCheckoutMode, resolveProjectWorktreeSettings } from "../checkout/settings.js";
import { trackSparseOperation } from "../checkout/sparse-operations.js";
import { TaskLeadPromotion } from "./lead-promotion.js";
import { assignmentContext, prepareCommunication, type CommunicationSpec } from "../../core/communication.js";
import { currentMessagePurpose, keepsAcceptance } from "../../runtime/message-purpose.js";
import { publicMessagePurpose } from "../../core/public-message-purpose.js";
import { BotLeadStore, leadSessionShape } from "../../store/bot-leads.js";
import { appointmentRequired, assertDistinctLeadChain, assertHolderOffChain, isLocalLeadSession } from "../../core/bot-lead-access.js";
import { workspaceBotRefusal } from "../../store/workspace-bots.js";
import { DELIVERY_MODE_PREFIX, TASK_CAPABILITIES_PREFIX } from "../../store/kv-keys.js";

const canvasCenterKey = (taskId: Id) => `task.canvas-center:${taskId}`;

type TodoMention = (sessionId: Id, images: readonly Id[], check: () => void) => Promise<void>;
type SessionOwner = { taskId: Id | null; topicId: Id | null; peerMode?: SessionOptions["executionMode"]; managedPeer?: { startedBy: Id; reportTo: Id }; delegatedBy?: { id: Id; report: boolean; automatic?: boolean }; onPeerCreated?: (id: Id) => void; todoMention?: TodoMention; collaboration?: CommunicationSpec };

type TaskDependencies = "attachments" | "canvases" | "config" | "mcp";
type CreateTaskInput = NewTaskInput & { [assignmentContext]?: CommunicationSpec; [personalBotCheckout]?: true };
// Only the trusted startup path can attest a personal first message. Never accept the full composer options here.
type FirstMessage = {
  collaboration?: CommunicationSpec;
  sessionId: Id; text: string; images: readonly Id[]; purpose: NonNullable<ReturnType<typeof publicMessagePurpose>>;
  beforeDispatch: () => void; confirmedEarly?: readonly Id[]; fromPerson?: true; desktopInput?: true;
};

/** Tasks: creating, renaming, moving, archiving, their sessions; bringing older data into structure v2. */
export class TasksFeature extends Feature<TaskDependencies> {
  constructor(host: FeatureHost<TaskDependencies>, private readonly sendFirstMessage: (message: FirstMessage) => Promise<void>) {
    super(host);
  }

  readonly resourceQueues: import("../../core/resource-endpoint.js").ResourceEndpoint[] = [];
  pendingProfileId?: (taskId: Id) => Id | undefined;
  latestDelivery: (taskId: Id) => TaskResult | undefined = () => undefined;
  hasPendingCollaboration: (taskId: Id) => boolean = () => false;

  deliveryInProgress(id: Id) {
    return this.hasStartingSession(id) || hasPendingBotReply(this.store, id) || this.hasPendingCollaboration(id) || this.resourceQueues.some(q => q.holdsTask(id));
  }

  deliveryMode(task: Task, term = task.lead ? new BotLeadStore(this.store).currentTerm(task.id) : null) {
    if (task.remote || task.botId || task.archivedAt || task.managerTaskId || (!task.lead && !independentBotReview(task) && !task.personalReview)) return;
    if (term?.source.kind === "plane" || isWorkOrderTask(this.store, task.id)) return;
    const kind = !task.lead ? task.personalReview ? "personal" : "independent" : term ? "appointed" : task.leadMode === "local" ? "local" : undefined;
    if (!kind) return;
    const key = DELIVERY_MODE_PREFIX + task.id;
    const saved = this.store.getKv(key)?.value;
    // Only old standalone commissions can retain their explicitly selected manual closing policy.
    const mode = saved === "auto" ? "auto" : kind === "independent" && saved === "independent:delivery" ? "delivery" : "strict";
    return { key, kind, mode } as const;
  }
  readonly leadPromotion = new TaskLeadPromotion(this.host);
  leadHandoffsUnblocked?: () => void;
  private readonly sessionStarts = new Map<Id, number>();
  private readonly workSessionStarts = new Map<Id, number>();
  private readonly sessionStartWaiters = new Map<Id, Set<() => void>>();
  private readonly mainSessionStarts = new Map<Id, Promise<Session>>();
  private readonly taskArchives = new Map<Id, Promise<void>>();
  /** How long a task's sessions must all have stood still before it moves to 待审阅 (a turn often follows another at once). */
  reviewSettleMs = 4000;
  private readonly movingBefore = new Map<Id, boolean>();
  private readonly purposeBefore = new Map<Id, boolean>();
  private readonly settling = new Map<Id, NodeJS.Timeout>();
  private readonly deferredReview = new Map<Id, Id>();

  /**
   * 进行中 ⇄ 待审阅 by the sessions (2026-10-26, the person asked for it; Studio moves the card, never an agent): when a
   * session of a 进行中 task stops moving and none of the task's sessions moves any more, the task goes to 待审阅; when a
   * session of a 待审阅 or 完成 task starts moving again (the person talks to it), the task goes back to 进行中. Only a
   * session starting or stopping counts for workers, so a card the person moved stays where it is until then. Leads
   * also wait for all managed descendants to deliver or finish (2026-11-16); their child changes are reevaluated.
   * 待办 is never touched, nor the scheduler's task. A root lead's own conversation preserves its final delivery;
   * explicit reopen or actual managed work restarts it (2026-11-17). Workers still reopen on a work turn.
   */
  watchColumns(): void {
    const archived = new Set<Id>();
    for (const s of this.store.listSessions()) {
      this.movingBefore.set(s.id, sessionMoving(s));
      if (s.archivedAt) archived.add(s.id);
    }
    const managers = new Map(this.store.listTasks().map((t) => [t.id, t.managerTaskId]));
    this.host.observe((e) => {
      if (e.type === "task.upserted") {
        if (e.task.column !== "doing" || e.task.archivedAt) this.deferredReview.delete(e.task.id);
        const previous = managers.get(e.task.id);
        managers.set(e.task.id, e.task.managerTaskId);
        this.refreshManagerColumns(e.task.id, previous ?? null);
        return;
      }
      if ((e.type === "item.appended" || e.type === "item.updated") && e.item.type === "background") {
        const taskId = this.store.getSession(e.item.sessionId)?.taskId;
        if (taskId) this.refreshManagerColumns(taskId);
        return;
      }
      if (e.type !== "session.upserted") return;
      const s = e.session;
      const moving = sessionMoving(s);
      const before = this.movingBefore.get(s.id) ?? false;
      this.movingBefore.set(s.id, moving);
      const purpose = currentMessagePurpose(this.store, s.id);
      const task = s.taskId ? this.store.getTask(s.taskId) : undefined;
      // Archiving or restoring a main session can change both the execution owner and its active helpers.
      if (s.kind === "main" && archived.has(s.id) !== !!s.archivedAt) {
        if (s.archivedAt) archived.add(s.id);
        else archived.delete(s.id);
        if (task?.managerTaskId && !task.lead && !task.archivedAt) this.restoreWorkerReports(task);
      }
      // Root leads only coordinate: a normal question arrives as work too. Starting that conversation is not
      // evidence of new work. Child/ownership/dependency changes still reopen the tree through their own events.
      const final = task?.lead && !task.managerTaskId ? this.latestDelivery(task.id) : undefined;
      const preserves = (keepsAcceptance(purpose) && !s.botConversation) || (purpose !== "reopen" && !!final && ["submitted", "accepted", "manual", "delivered"].includes(final.state));
      const preservedBefore = this.purposeBefore.get(s.id) ?? false;
      this.purposeBefore.set(s.id, preserves);
      if (!s.taskId) return;
      this.refreshManagerColumns(s.taskId);
      if (preserves) {
        // A notification can finish after the last child's delivery event and its settle timer.
        if (!moving) {
          this.refreshLeadColumn(s.taskId);
          // A report can outlast the work turn's settle timer. A notice alone never requests review.
          const work = this.deferredReview.get(s.taskId);
          if (before && work) this.sessionStopped(s.taskId, work);
          else if (before && preservedBefore === false && !task?.lead && !task?.managerTaskId && !task?.botId) {
            // The queue can activate the next notification before observers see the work turn go idle.
            const ended = this.store.findItems(s.id, "turn", {}, { newest: true, limit: 1 })[0];
            if (ended?.type === "turn" && ended.state === "completed" && !keepsAcceptance(ended.messagePurpose ?? "work")) this.sessionStopped(s.taskId, s.id);
          }
        }
        return;
      }
      if (moving === before) {
        if (moving && preservedBefore && (this.followsSessions(s.taskId, "done") || this.followsSessions(s.taskId, "review"))) this.sessionStarted(s.taskId);
        return;
      }
      if (moving) this.sessionStarted(s.taskId);
      else this.sessionStopped(s.taskId, s.id);
    });
  }

  /** Run after workflow listeners are installed so repairing a card also invalidates its old delivery. */
  recoverColumns(): void {
    for (const task of this.store.listTasks()) {
      if (task.lead) this.refreshLeadColumn(task.id);
      else if (task.column === "doing" && !task.archivedAt && !task.remote && !task.managerTaskId && !task.botId) {
        // Older Hosts lost the timer when a review report immediately followed work, including in the same session.
        // Require the actual overlap and no later card edit, so a manually repositioned card stays put.
        const sessions = this.store.listSessions({ taskId: task.id }).filter(s => !s.archivedAt && !s.holderRetired);
        if (!sessions.length || sessions.some(s => s.status !== "idle")) continue;
        const turns = sessions.map(s => this.store.findItems(s.id, "turn", {}, { newest: true, limit: 1 })[0])
          .filter(t => t?.type === "turn").sort((a, b) => (b.endedAt ?? "").localeCompare(a.endedAt ?? ""));
        const report = turns[0];
        if (report?.messagePurpose !== "notification" || report.state !== "completed" || !report.endedAt) continue;
        const work = turns.map(t => keepsAcceptance(t.messagePurpose ?? "work") ? this.store.latestWorkTurn(t.sessionId) : t)
          .filter(t => t !== undefined).sort((a, b) => (b.endedAt ?? "").localeCompare(a.endedAt ?? ""))[0];
        if (work?.state !== "completed" || !work.endedAt || task.updatedAt > work.endedAt) continue;
        const elapsed = Date.parse(work.endedAt) + this.reviewSettleMs;
        if (Date.parse(report.startedAt) <= elapsed && Date.parse(report.endedAt) >= elapsed) this.sessionStopped(task.id, work.sessionId);
      }
    }
  }

  /** Stopping a turn is not a delivery. Check the whole explicit tree, including nested coordinators. */
  private hasPendingManagedWork(taskId: Id, activeOnly = false): boolean {
    return taskManagement(this.store.listTasks(), taskId).descendants.some((child) => {
      if (this.workSessionStarts.has(child.id) || hasPendingBotReply(this.store, child.id)) return true;
      if (this.store.listSessions({ taskId: child.id }).some((s) => !s.archivedAt && !keepsAcceptance(currentMessagePurpose(this.store, s.id)) && (sessionMoving(s) || this.store.findItems(s.id, "background", { state: "running" }).length > 0))) return true;
      if (activeOnly || child.column === "done") return false;
      const result = this.latestDelivery(child.id);
      return child.column !== "review" || !result || result.managerTaskId !== child.managerTaskId || !["submitted", "accepted"].includes(result.state);
    });
  }

  private refreshLeadColumn(taskId: Id, allowEmpty = false, newAssignment = false): void {
    const task = this.store.getTask(taskId);
    if (!task?.lead || task.archivedAt || task.remote) return;
    // An idle child left in doing before the person moved the root is not new work on restart.
    const filed = task.column === "done" && !newAssignment && !task.managerTaskId && !!this.deliveryMode(task) && !this.latestDelivery(taskId);
    if (this.hasPendingManagedWork(taskId, filed) || (task.column === "review" && this.planeRootNeedsDelivery(taskId))) {
      clearTimeout(this.settling.get(taskId));
      this.settling.delete(taskId);
      if (this.followsSessions(taskId, "review") || this.followsSessions(taskId, "done")) this.updateTask(taskId, { column: "doing" });
    } else if (this.followsSessions(taskId, "doing") && (allowEmpty || taskManagement(this.store.listTasks(), taskId, { includeCompletedArchives: true }).descendants.length)) {
      this.sessionStopped(taskId);
    }
  }

  /** Plane roots are reviewed against a specific approved delivery, even when the lead stops before allocating work. */
  private planeRootNeedsDelivery(taskId: Id): boolean {
    const plane = workOrder(this.store, taskId);
    if (plane?.rootTaskId !== taskId || !plane.approved) return false;
    const result = this.latestDelivery(taskId);
    return result?.planePlanHash !== plane.planHash || !["submitted", "accepted"].includes(result.state);
  }

  private refreshManagerColumns(taskId: Id, previousManagerId?: Id | null): void {
    const seen = new Set<Id>();
    const current = this.store.getTask(taskId)?.managerTaskId;
    for (const manager of [current, previousManagerId]) {
      const newAssignment = manager === current && previousManagerId !== undefined && previousManagerId !== current;
      let id = manager;
      while (id && !seen.has(id)) {
        seen.add(id);
        this.refreshLeadColumn(id, true, newAssignment);
        id = this.store.getTask(id)?.managerTaskId;
      }
    }
  }

  stopColumns(): void {
    for (const timer of this.settling.values()) clearTimeout(timer);
    this.settling.clear();
  }

  private sessionStarted(taskId: Id): void {
    this.deferredReview.delete(taskId);
    clearTimeout(this.settling.get(taskId));
    this.settling.delete(taskId);
    if (this.followsSessions(taskId, "review") || this.followsSessions(taskId, "done")) this.updateTask(taskId, { column: "doing" });
  }

  private sessionStopped(taskId: Id, endedSessionId?: Id): void {
    this.deferredReview.delete(taskId);
    clearTimeout(this.settling.get(taskId));
    const timer = setTimeout(() => {
      this.settling.delete(taskId);
      try {
        if (!this.followsSessions(taskId, "doing")) return;
        const current = this.store.getTask(taskId);
        // A settle timer from the previous holder may outlive removal. No successor has delivered yet.
        if (!current || current.holderRemoved) return;
        // Stopping, including Codex returning to idle after interrupt, does not announce work as ready.
        // Managed tasks enter review through submit(), never by the end-of-turn timer.
        // Plane children also submit explicitly. An idle event can precede the confirmed
        // interrupt receipt or the successor's startup and must not close the card between them.
        if (this.deliveryMode(current) || current.managerTaskId) return;
        if (!current.lead && !current.managerTaskId && !current.botId && !isOrderWorker(this.store, taskId)) {
          const stopped = endedSessionId ? this.store.getSession(endedSessionId) : this.store.listSessions({ taskId })
            .filter(s => !s.archivedAt && !s.holderRetired).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
          const last = stopped && this.store.findItems(stopped.id, "turn", {}, { newest: true, limit: 1 })[0];
          if (stopped?.status === "interrupted" || stopped?.status === "error") return;
          // A notification may already be running (or finished) when the work timer fires.
          // Only the work can request review. A running report defers it until the session settles.
          if (last?.type === "turn" && keepsAcceptance(last.messagePurpose ?? "work") && this.store.latestWorkTurn(last.sessionId)?.state !== "completed") return;
          if (stopped && this.store.listSessions({ taskId }).some(s => sessionMoving(s) && keepsAcceptance(currentMessagePurpose(this.store, s.id)))) {
            this.deferredReview.set(taskId, stopped.id);
            return;
          }
          if (last?.type === "turn" && last.state !== "completed") return;
        }
        if (this.deliveryInProgress(taskId) || this.store.listSessions({ taskId }).some(sessionMoving) || this.hasPendingManagedWork(taskId) || this.planeRootNeedsDelivery(taskId)) return;
        this.updateTask(taskId, { column: "review" });
      } catch {
        // The Host is closing (its database already is).
      }
    }, this.reviewSettleMs);
    timer.unref?.();
    this.settling.set(taskId, timer);
  }

  /** Re-evaluate normal review gates after a pending reply or resource wait ends. */
  onPendingWorkSettled(taskId: Id): void {
    this.refreshManagerColumns(taskId);
    const task = this.store.getTask(taskId);
    if (!task || task.archivedAt || task.remote) return;
    if (task.column === "review" && this.latestDelivery(taskId)?.autoFinish) this.publish({ type: "task.upserted", task });
    if (task.lead) this.refreshLeadColumn(taskId);
    else if (this.followsSessions(taskId, "doing")) this.sessionStopped(taskId);
  }

  /** Whether the task is live, in `column`, and not the scheduler's own task (which always stays 进行中). */
  private followsSessions(taskId: Id, column: TaskColumn): boolean {
    const task = this.store.getTask(taskId);
    // A copy of a remote task (远程 step 2) has the column its own computer gives it.
    return !!task && !task.archivedAt && !task.remote && task.column === column && this.store.getKv(SCHEDULER_TASK_KEY)?.value !== taskId;
  }

  /**
   * Brings data from before structure v2 into shape, once per start (cheap when there is nothing to do): makes sure
   * the common space exists, gives tasks of the old cross-workspace area a workspace (and a topic when their sessions
   * ran in several projects), and turns the old global canvas into the first topic.
   */
  ensureStructure(): void {
    this.store.transaction(() => {
      this.ensureCommonWorkspace();
      for (const task of this.store.listTasksWithoutWorkspace()) this.resolveAreaTask(task);
      this.migrateGlobalCanvas();
    });
  }

  private ensureCommonWorkspace(): Workspace {
    const existing = this.store.listWorkspaces().find(isCommon);
    if (existing) return existing;
    const legacyId = this.store.getKv(LEGACY_COMMON_WORKSPACE_KEY)?.value;
    const legacy = legacyId ? this.store.getWorkspace(legacyId) : undefined;
    if (legacy) return this.store.setCommonWorkspace(legacy.id);
    const dbPath = this.store.path;
    const path = resolve(this.options.commonDir ?? (dbPath === ":memory:" ? join(tmpdir(), "amo-studio-common") : join(dirname(dbPath), "common")));
    mkdirSync(path, { recursive: true });
    const taken = this.store.findWorkspaceByPath(path);
    if (taken) return this.store.setCommonWorkspace(taken.id);
    return this.store.addWorkspace({ path, name: COMMON_NAME, builtin: "common" });
  }

  /**
   * A task from the old cross-workspace area: it takes the workspace of its first session (the common space when it
   * has none). When its sessions ran in several projects, a topic of the same name takes the task and the session
   * trees that ran elsewhere become that topic's sessions, so every task session runs in its task's workspace.
   */
  private resolveAreaTask(task: Task): void {
    const sessions = this.store.listSessions({ taskId: task.id });
    const roots = sessions.filter((s) => !s.parentId);
    const workspaceId = roots[0]?.workspaceId ?? sessions[0]?.workspaceId ?? this.commonWorkspace().id;
    const elsewhere = roots.filter((s) => s.workspaceId !== workspaceId);
    let topicId: Id | null = null;
    if (elsewhere.length) {
      const ids = [...new Set(roots.map((s) => s.workspaceId))].filter((id) => !isCommon(this.store.getWorkspace(id)));
      topicId = this.store.createTopic({ title: task.title || "跨项目任务", workspaceIds: ids }).id;
      for (const root of elsewhere) this.store.moveSessionTreeToTopic(root.id, topicId);
    }
    this.store.updateTask(task.id, { workspaceId, ...(topicId ? { topicId } : {}) });
  }

  /** The single canvas from before topics becomes a topic holding the tasks placed on it. */
  private migrateGlobalCanvas(): void {
    const doc = this.store.getCanvas(MAIN_CANVAS_ID);
    if (!doc) return;
    if (doc.groups.length || doc.nodes.length) {
      const topic = this.store.createTopic({ title: "专题 1" });
      const placed = doc.nodes.flatMap((n) => (n.kind === "task" ? [n.taskId] : []));
      let next: CanvasDoc = { ...doc, id: topic.id };
      for (const taskId of placed) {
        const task = this.store.getTask(taskId);
        // A task can be in one topic only; one that already got a topic above leaves this canvas.
        if (task && !task.topicId) this.store.updateTask(taskId, { topicId: topic.id });
        else next = removeTask(next, taskId);
      }
      this.store.putCanvas(next);
    }
    this.store.deleteCanvas(MAIN_CANVAS_ID);
  }

  /**
   * A task in a project (the common space when none is given), optionally in a topic. With `firstSession` its first
   * session starts at once; without, the task is only filed (待办 unless another column is given).
   */
  async createTask(input: CreateTaskInput, link?: (task: Task) => void, beforeDispatch?: () => void, fromPerson = false): Promise<{ task: Task; session: Session | null }> {
    if (input.requireUserReview !== undefined && (typeof input.requireUserReview !== "boolean" || !fromPerson || input.managerTaskId))
      throw new HostError("bad_request", "本人验收只适用于本人创建的本地独立任务或总主控。");
    // Client disconnects do not cancel Git. Keep the Store alive through registration or rollback.
    const create = () => this.createTaskAndSession(input, link, beforeDispatch, fromPerson);
    if (input.worktree === undefined && !(input.lead && !input.managerTaskId && input.leadWorktree !== false)) return create();
    if (this.host.stopping) throw new HostError("conflict", "工作台正在关闭，未创建新任务。");
    return trackSparseOperation(this.store, create);
  }

  private async createTaskAndSession(input: CreateTaskInput, link: ((task: Task) => void) | undefined, beforeDispatch: (() => void) | undefined, fromPerson: boolean) {
    const executor = this.prepareExecutor(input, fromPerson);
    if (input.capabilityBotIds !== undefined && (executor || input.firstSession?.resumeFrom)) {
      throw new HostError("bad_request", "引用机器人能力需要使用任务自己的新会话。");
    }
    const localLead = input.leadMode === "local" && input.lead === true;
    if (input.lead === true && !localLead) appointmentRequired();
    if (localLead && input.worktree !== undefined) throw new HostError("bad_request", "主控任务在项目目录中只读运行，请将独立工作树分配给执行任务。");
    if (input.leadWorktree !== undefined && typeof input.leadWorktree !== "boolean") throw new HostError("bad_request", "请明确主控是否使用独立工作树。");
    if (input.managerTaskId && workOrder(this.store, input.managerTaskId)) throw new HostError("conflict", "请在 Plane 主控的已批准计划下派工。");
    if (input.worktree !== undefined && input.managerTaskId) this.refuseOwnWorktree(input.managerTaskId);
    const workspace = input.workspaceId ? this.requireLiveWorkspace(input.workspaceId) : this.commonWorkspace();
    if (input.capabilityBotIds !== undefined) this.resolveCapabilities(input.capabilityBotIds, workspace.id);
    const topic = input.topicId ? this.requireLiveTopic(input.topicId) : null;
    // 2026-12-28: Validate optional task-level execution setting before creating any worktree or switching branches.
    const setting = input.executionSetting;
    const projectAtCreation = projectExecutionRule(this.store, workspace.id)?.mode;
    const revision = executionPolicyRevision(this.store);
    const requestedWorkspace = input.workspaceId || undefined;
    const checkCreationPolicy = () => {
      if ((setting?.projectMode !== undefined && setting.projectMode !== projectAtCreation) ||
          (setting?.revision !== undefined && (setting.revision !== revision || setting.workspaceId !== requestedWorkspace)) ||
          executionPolicyRevision(this.store) !== revision ||
          projectExecutionRule(this.store, workspace.id)?.mode !== projectAtCreation) {
        throw new HostError("conflict", "项目权限已变更，请重新核对后再创建任务。");
      }
    };
    checkCreationPolicy();
    if (setting !== undefined) {
      if (!setting || typeof setting !== "object" || (setting.mode !== "read-only" && setting.mode !== "standard" && setting.mode !== "full")) {
        throw new HostError("bad_request", "请检查任务执行权限设置。");
      }
      if (setting.mode !== "read-only") {
        if (setting.includeChildren) throw new HostError("bad_request", "请在建卡后单独选择需要授权的下级卡和后续派工。");
        if (input.managerTaskId && isTaskEffectivelyReadOnly(this.store, input.managerTaskId)) {
          throw new HostError("read_only", "上级任务当前为只读，子任务不能放宽执行权限。");
        }
        const proj = projectExecutionRule(this.store, workspace.id);
        const elevated = isElevatedExecutionMode(setting.mode, proj?.mode) || proj?.mode === "read-only";
        if (elevated && setting.confirmElevation !== true) {
          throw new HostError("bad_request", "提高任务执行权限须由本人明确确认范围和结束条件。");
        }
        if (elevated && (setting.revision !== revision || setting.workspaceId !== requestedWorkspace)) {
          throw new HostError("conflict", "请重新核对项目和这张新卡的权限。");
        }
      }
    }
    const plannedMode = setting?.mode ?? (localLead ? undefined : executor?.options.executionMode ?? (input.managerTaskId && isTaskEffectivelyReadOnly(this.store, input.managerTaskId) ? "read-only" : projectExecutionRule(this.store, workspace.id)?.mode));
    // A person can prepare a pinned checkout before a read-only Bot starts. This does not grant the Bot write access.
    const personalTree = fromPerson && executor && input[personalBotCheckout] && !input.managerTaskId && input.worktree?.commit && !input.worktree.branch;
    if (plannedMode === "read-only" && ((input.worktree !== undefined && !personalTree) || input.leadBranch !== undefined || input.leadWorktree === true)) {
      throw new HostError("read_only", "只读任务不能自行切换分支或新建工作树。");
    }
    const leadBranch = input.leadBranch;
    const planTree = localLead && !input.managerTaskId && plannedMode !== "read-only" ? this.planLocalLead : undefined;
    const leadCheckoutMode = checkCheckoutMode(input.leadCheckoutMode, !!planTree && !!topic && !isCommon(workspace) && input.leadWorktree !== false);
    if (input.leadWorktree === true && !planTree) throw new HostError("bad_request", "当前任务不能创建主控独立工作树。");
    if (leadBranch !== undefined) {
      if (!planTree || !topic || isCommon(workspace) || typeof leadBranch !== "string" || !leadBranch) {
        throw new HostError("bad_request", "选择主控起始分支需要指定 Git 项目和专题。");
      }
      if (input.leadWorktree === false && !input.firstSession) throw new HostError("bad_request", "在项目原目录切换分支需要直接开始任务。");
    }
    if (input.firstSession && typeof input.firstMessage === "object" && input.firstMessage !== null) {
      throw new HostError("bad_request", "首会话附件请放在 firstSession.attachments 中。");
    }
    if (input.firstSession) {
      const profile = this.requireProfile(input.firstSession.profileId);
      if (fromPerson && !executor && !input.lead && !input.firstSession.resumeFrom) {
        if (plannedMode) requireModelExecution(plannedMode, profile.runtime, sessionOptions(input.firstSession.options).permission);
      }
      if (localLead) this.checkLocalLeadInput(input.firstSession);
      if (input.firstSession.workspaceId && input.firstSession.workspaceId !== workspace.id) throw new HostError("bad_request", "a task's sessions run in the task's own workspace");
      this.firstImages(input.firstSession);
      const resumeFrom = this.resumeFrom(input.firstSession);
      // 接续已有会话: refused before the task is made (the session is gone, already taken on, not the subscription).
      if (resumeFrom) await this.wrap(() => this.runtime.checkResume?.(input.firstSession!.profileId, resumeFrom) ?? Promise.resolve());
    }
    if (input.column !== undefined && !TASK_COLUMNS.includes(input.column)) throw new HostError("bad_request", `unknown column ${String(input.column)}`);
    const leadBase = leadBranch === undefined ? undefined : await resolveProjectBranch(workspace.path, leadBranch);
    const startTree = planTree ? await planTree(workspace, input.leadWorktree, leadBase, leadCheckoutMode) : undefined;
    let worktree: Awaited<ReturnType<typeof createForkWorktree>> | undefined;
    if (input.worktree !== undefined) {
      if (!input.worktree || typeof input.worktree !== "object" || Array.isArray(input.worktree) || (input.worktree.branch !== undefined && typeof input.worktree.branch !== "string") || (input.worktree.commit !== undefined && typeof input.worktree.commit !== "string") || (input.worktree.sparse !== undefined && typeof input.worktree.sparse !== "boolean")) {
        throw new HostError("bad_request", "工作树设置无效。");
      }
      if (isCommon(workspace) || !input.firstSession || input.firstSession.resumeFrom) {
        throw new HostError("bad_request", "新建工作树需要选择 Git 项目，并直接开始新的会话。");
      }
      const settings = resolveProjectWorktreeSettings(this.store, workspace.id);
      const sparse = input.worktree.sparse ?? settings.checkoutMode === "sparse";
      worktree = await createForkWorktree(workspace.path, workspace.path, input.worktree.branch, input.worktree.commit, {
        store: this.store,
        settings,
        checkout: !sparse ? { kind: "full" } : {
          kind: "sparse", referencedPaths: splitFileRefItems(input.firstSession.text?.trim() || input.description || "").refs.map((ref) => ref.path),
        },
        promptHint: input.firstSession.text?.trim() || input.title?.trim(),
      });
    }
    let task: Task | undefined;
    try {
      if ((worktree || startTree) && this.host.stopping) throw new HostError("conflict", "工作台正在关闭，未创建新任务。");
      const bind = executor ? (created: Task) => {
        enabledExecutorBot(this.store, executor.bot.id);
        assertHolderOffChain(this.store, created.managerTaskId, executor.bot.id);
        // The project may have changed its list while an independent checkout was being prepared.
        const refusal = workspaceBotRefusal(this.store, created.workspaceId, executor.bot.id, executor.bot.name);
        if (refusal) throw new HostError("bad_request", refusal);
        saveTaskExecutor(this.store, created.id, executor);
        link?.(created);
      } : link;
      // 总主控的共享执行树 (2026-12-02): a top local lead records with the task where its tree works: one shared tree, or
      // (the person turned it off) everyone in the project folder.
      const record = (created: Task) => {
        checkCreationPolicy();
        bind?.(created);
        startTree?.(created.id);
        if (setting) {
          saveTaskExecutionSetting(this.store, created, {
            choice: setting.mode,
            includeChildren: setting.includeChildren,
            confirmElevation: setting.confirmElevation,
          });
        }
      };
      // Making the checkout awaited: a lead above may have recorded its policy meanwhile (the catch removes the checkout).
      if (worktree && input.managerTaskId) this.refuseOwnWorktree(input.managerTaskId);
      if (leadBranch !== undefined && input.leadWorktree === false) await switchProjectBranch(workspace.path, leadBranch);
      const create = () => this.createTaskRecord({ ...input, title: input.title?.trim() || withoutRoutingBrief(input.firstSession?.text ?? "").trim().slice(0, 60), firstMessage: input.firstSession ? "" : input.firstMessage, column: input.firstSession ? "doing" : input.column }, record, undefined, undefined, input.firstSession?.text);
      const first = input.firstSession ?? { profileId: "" };
      let session: Session | null;
      if (this.resumeFrom(first)) {
        session = await this.startPreparedSession({
          taskId: null,
          topicId: null,
          commitResume: (write) => this.host.transaction(() => {
            task = create();
            return write(task.id);
          }),
        }, workspace, first);
      } else {
        task = create();
        if (worktree) rememberDirectWorktree(this.store, worktree, workspace, task.id, "task");
        // Test-only (e2e task 01.1, 2026-12-20): the card is filed, then the first session fails to start — exercises the
        // original-card retry path without a real outage.
        if (process.env.AMO_STUDIO_TEST === "1" && process.env.AMO_STUDIO_TEST_FAIL_FIRST_SESSION === "1" && input.firstSession) {
          throw new Error("AMO_STUDIO_TEST_FAIL_FIRST_SESSION: 模拟首会话启动失败");
        }
        session = input.firstSession ? await this.startSession({ taskId: task.id, topicId: null, collaboration: input[assignmentContext] }, workspace, first, worktree?.cwd, beforeDispatch, undefined, fromPerson) : null;
      }
      return { task: this.store.getTask(task!.id)!, session };
    } catch (err) {
      if (worktree && (!task || !this.store.listSessions({ taskId: task.id }).some((s) => s.cwd === worktree?.cwd))) {
        throw await rollbackDirectCheckout(this.store, worktree, err);
      }
      throw err;
    }
  }

  /** Under a top lead that chose where its tree works (2026-12-02), only that lead's trees exist. */
  private refuseOwnWorktree(managerTaskId: Id): void {
    const policyRoot = leadPolicyRoot(this.store, managerTaskId);
    if (policyRoot) throw new HostError("conflict", usesLeadTree(this.store, policyRoot.id) ? "上级总主控已有共享工作树，下级任务在其中执行，不能另建工作树。" : "上级总主控选择了不用工作树，下级任务都在原项目目录执行，不能另建工作树。");
  }

  private resolveCapabilities(ids: unknown, workspaceId: Id) {
    if (!Array.isArray(ids) || ids.some(id => typeof id !== "string" || !id.trim())) throw new HostError("bad_request", "请选择有效的机器人能力。");
    return [...new Set<Id>(ids)].map(id => {
      const { name } = enabledExecutorBot(this.store, id);
      const refusal = workspaceBotRefusal(this.store, workspaceId, id, name);
      if (refusal) throw new HostError("bad_request", refusal);
      return { id, name };
    });
  }

  changeCapability(id: Id, patch: Record<string, unknown>): Task {
    const task = this.requireTask(id);
    if (task.archivedAt || task.remote || task.botId || task.holderSwitch) {
      throw new HostError("read_only", "当前任务暂时不能调整参与机器人。");
    }
    const botId = patch.add ?? patch.remove;
    if (typeof botId !== "string" || !botId.trim() || ("add" in patch) === ("remove" in patch)) throw new HostError("bad_request", "请指定要添加或移除的机器人。");
    // Apply a delta, so changes in another task window are not lost. Removal must work even after deletion.
    const refs = task.capabilityBots ?? [];
    if (refs.some(ref => ref.id === botId) === ("add" in patch)) return task;
    if ("add" in patch) {
      if (task.holderBot?.id === botId) throw new HostError("conflict", "这个机器人已在任务中。");
      assertHolderOffChain(this.store, task.managerTaskId, botId);
      if (task.lead && taskManagement(this.store.listTasks(), task.id).descendants.some(child => {
        const latest = this.latestDelivery(child.id);
        return child.holderBot?.id === botId || child.capabilityBots?.some(ref => ref.id === botId) ||
          child.botParticipation?.some(ref => !ref.resultId && ref.workspaceId === child.workspaceId && ref.id === botId) ||
          (latest?.state === "submitted" && latest.participatingBots?.some(ref => ref.id === botId));
      })) {
        throw new HostError("conflict", "该机器人参与了下级任务，不能同时参与上级验收。");
      }
    }
    const next = "add" in patch ? [...refs, ...this.resolveCapabilities([botId], task.workspaceId)] : refs.filter(ref => ref.id !== botId);
    const updated = this.host.transaction(() => {
      this.store.setKv(TASK_CAPABILITIES_PREFIX + id, JSON.stringify(next));
      return this.store.updateTask(id, {});
    });
    this.publish({ type: "task.upserted", task: updated });
    return updated;
  }

  private prepareExecutor(input: NewTaskInput, fromPerson: boolean): TaskExecutor | undefined {
    const id = input.executorBotId;
    if (id === undefined) return;
    if (typeof id !== "string" || !id.trim() || id.length > 200) throw new HostError("bad_request", "请选择有效的机器人。");
    const first = input.firstSession;
    if (!first || typeof first.text !== "string" || !first.text.trim() || first.resumeFrom !== undefined || input.lead || input.leadMode) {
      throw new HostError("bad_request", "机器人执行需要填写第一句话并直接开始新的任务会话。");
    }
    const workspaceId = input.workspaceId ?? this.commonWorkspace().id;
    const candidate = this.botExecutor(id);
    const refusal = workspaceBotRefusal(this.store, workspaceId, id, candidate.bot.name);
    if (refusal) throw new HostError("bad_request", refusal);
    const executor = assignedExecutor(this.store, candidate, workspaceId);
    if (executor.assignment?.mode === "project" && !fromPerson && !enabledExecutorBot(this.store, id).executionMode) throw new HostError("read_only", "跟随项目执行权限的机器人需要由本人在电脑端交办，不能转用于自动或外部派工。");
    if (first.profileId !== executor.profileId) throw new HostError("conflict", "机器人的模型渠道已变更，请刷新后重新选择。");
    return executor;
  }

  /** A card's holder record for this Bot as it is configured now: new cards and 换持卡人 (Bot 持卡 step 2) share it. */
  botExecutor(id: Id, source: TaskExecutor["source"] = "person", generation = 1): TaskExecutor {
    const bot = readBotFiles(this.store, id, enabledExecutorBot(this.store, id));
    const profile = this.requireProfile(bot.profileId);
    if (!supportsBotRuntime(profile.runtime) || profile.unavailable || profile.hidden) throw new HostError("bad_request", "这个机器人的模型渠道当前不可用，请检查机器人运行配置。");
    const claudeBaseUrl = profile.provider ? this.options.channels?.claudeProviders[profile.provider]?.baseUrl : undefined;
    return {
      bot: { id, name: bot.name, profileId: profile.id, avatar: bot.avatar }, source, generation, profileId: profile.id, runtime: profile.runtime,
      options: { model: bot.model ?? undefined, effort: bot.effort ?? undefined, fast: bot.fast ?? undefined, permission: botPermission(bot.permission, profile.runtime, claudeBaseUrl) },
      prompt: botInstructions(bot), skills: configuredBotSkills(this.store, bot.skills),
    };
  }

  fileNote({ operationId, workspaceId, action, text, attachments }: Record<string, unknown>) {
    if (typeof operationId !== "string" || !/^[a-f0-9-]{36}$/i.test(operationId) || typeof workspaceId !== "string" ||
        (action !== "check" && action !== "confirm") || typeof text !== "string" || !text.trim() || !Array.isArray(attachments) || attachments.length > 10)
      throw new HostError("bad_request", "请重新核对便签选区和目标项目。");
    if (isCommon(this.requireLiveWorkspace(workspaceId))) throw new HostError("bad_request", "请选择目标项目。");
    const firstMessage = firstMessageInput({ text, attachments });
    const prefix = "task.note-receipt:";
    const signature = operationId + ":" + createHash("sha256").update(JSON.stringify([workspaceId, firstMessage])).digest("hex");
    const prior = this.store.listKv(prefix).find(row => row.value.startsWith(operationId + ":"));
    if (prior) {
      if (prior.value !== signature) throw new HostError("conflict", "该操作已创建其他内容，请核对原任务。");
      return { taskId: prior.key.slice(prefix.length), repeated: true };
    }
    if (action === "check") return { repeated: false };
    // createTaskRecord runs the link callback in the card transaction, before publishing the task.
    const task = this.createTaskRecord({ workspaceId, firstMessage }, created => this.store.setKv(prefix + created.id, signature));
    return { taskId: task.id, repeated: false };
  }

  /** The same task creation rules, without a runtime await: plans can file their whole split atomically. */
  createTaskRecord(input: Omit<NewTaskInput, "firstSession">, link?: (task: Task) => void, planePlanHash?: string, queuedModel?: Task["plannedModel"], openingText?:string): Task {
    if (input.leadMode !== undefined && (input.leadMode !== "local" || input.lead !== true)) throw new HostError("bad_request", "主控任务设置无效。");
    const localLead = input.leadMode === "local";
    if (input.lead === true && !localLead && !link) appointmentRequired();
    if (localLead && !input.topicId) throw new HostError("bad_request", "请先选择专题，再新建主控任务。");
    const workspace = input.workspaceId ? this.requireLiveWorkspace(input.workspaceId) : this.commonWorkspace();
    const topic = input.topicId ? this.requireLiveTopic(input.topicId) : null;
    if (input.column !== undefined && !TASK_COLUMNS.includes(input.column)) throw new HostError("bad_request", `unknown column ${String(input.column)}`);
    const first = firstMessageInput(input.firstMessage);
    const firstMessage = first.text;
    const firstMessageAttachments = this.f.attachments.messageImages(first.attachments).map((a) => a.id);
    const title = input.title?.trim() || firstMessage.split("\n")[0]!.slice(0, 60) || (localLead ? "主控任务" : "");
    const column = input.column ?? "todo";
    const managerTaskId = this.checkManager({ id: "", workspaceId: workspace.id, topicId: topic?.id ?? null }, input.managerTaskId ?? null);
    const order = orderForMember(this.store, managerTaskId, workspace.id, planePlanHash);
    const description = input.description?.trim() ?? "";
    if (description.length > TASK_DESCRIPTION_MAX) throw new HostError("bad_request", "任务说明过长。");
    const routingGroupId = typeof input.routingGroupId === "string" && input.routingGroupId.trim() ? input.routingGroupId.trim() : undefined;
    const create = () => this.store.createTask({ title, workspaceId: workspace.id, topicId: topic?.id ?? null, column, lead: input.lead === true, ...(localLead ? { leadMode: "local" as const } : {}), ...(routingGroupId ? { routingGroupId } : {}), managerTaskId, description, firstMessage, firstMessageAttachments });
    const appointments = new BotLeadStore(this.store);
    let managedCard = localLead && column !== "todo";
    for (let id = managerTaskId; id && !managedCard; id = this.store.getTask(id)?.managerTaskId ?? null) {
      managedCard = !!appointments.currentTerm(id) || this.store.getTask(id)?.leadMode === "local";
    }
    const placeOnStart = !!topic && column !== "todo";
    const center = input.canvasCenter;
    if (center !== undefined && (!topic || !Number.isFinite(center?.x) || !Number.isFinite(center?.y))) throw new HostError("bad_request", "请选择有效的专题和画布位置。");
    // A plain card without a topic also needs its experience version before the first session starts.
    const task = this.host.transaction(() => {
      const created = create();
      // Existing commissions keep their contract. Only newly created local roots default to filing without human acceptance.
      if (!created.managerTaskId && !order) this.store.setKv(DELIVERY_MODE_PREFIX + created.id,
        input.requireUserReview ? created.lead ? "local:strict" : "personal:strict" : "auto");
      if (input.preferredBotGroupId !== undefined) {
        if (!localLead || typeof input.preferredBotGroupId !== "string") throw new HostError("bad_request", "仅本机总主控可指定推荐团队。");
        rememberGroup(this.store, created, input.preferredBotGroupId);
      }
      if (input.capabilityBotIds?.length) {
        const refs = this.resolveCapabilities(input.capabilityBotIds, workspace.id);
        for (const ref of refs) assertHolderOffChain(this.store, managerTaskId, ref.id);
        this.store.setKv(TASK_CAPABILITIES_PREFIX + created.id, JSON.stringify(queuedModel && managerTaskId ? refs.map(ref=>({...ref,delegated:true})) : refs));
      }
      order?.recordMember(created.id);
      link?.(created);
      if (!created.managerTaskId && !order) bindPractices(this.store, openingText ? {...created,firstMessage:openingText} : created);
      if (created.lead && !localLead && !appointments.currentTerm(created.id)) appointmentRequired(created.id);
      if (managedCard) this.f.canvases.ensureManagementCards(created.id, center);
      else if (placeOnStart) this.f.canvases.setTaskOnCanvas(created.id, { onCanvas: true }, center);
      else if (center) this.store.setKv(canvasCenterKey(created.id), JSON.stringify({ x: center.x, y: center.y }));
      return this.store.getTask(created.id)!;
    });
    // The queue is committed after all dependency ids are known. Include its model on the first board event.
    this.publish({ type: "task.upserted", task: queuedModel && !task.holderBot ? { ...task, plannedModel: queuedModel } : task });
    return task;
  }

  /**
   * Renames, moves between columns, changes the default project for new sessions or transfers the task to
   * another topic (or out of its topic): it leaves the old topic's canvas with its dependencies there, and a reference
   * card to it on the new topic's canvas becomes its own card.
   */
  /** PATCH /api/tasks/:id: a remote task's copy takes a new name, renamed on its own computer (2026-10-30). */
  patchTask(id: Id, patch: Parameters<TasksFeature["updateTask"]>[1]): Task | Promise<Task> {
    const current = this.requireTask(id);
    // Moving the card is a management action, not a recorded human acceptance of the final delivery.
    if (patch.column === "done" && current.managerTaskId && current.column !== "done") throw new HostError("conflict", "下辖任务请交直属主控验收，通过后会自动完成。");
    const final = (current.lead && !current.managerTaskId || independentBotReview(current) || current.personalReview) ? this.latestDelivery(id) : undefined;
    if (patch.column === "done" && final && final.state !== "manual" && final.state !== "delivered" && (final.state !== "accepted" || final.reviewedBy !== "user")) throw new HostError("conflict", "最终交付尚未通过用户验收，请在「交付与验收」中明确验收或退回。");
    const onlyTitle = patch.title !== undefined && Object.entries(patch).every(([k, v]) => k === "title" || v === undefined);
    if (current.remote && onlyTitle) {
      const title = String(patch.title).trim();
      if (!title) throw new HostError("bad_request", "title must not be empty");
      throw new HostError("read_only", "旧远程任务仅供查看。");
    }
    return this.updateTask(id, patch, Object.keys(patch).length === 1 && patch.column === "done");
  }

  updateTask(id: Id, patch: { title?: unknown; description?: unknown; firstMessage?: unknown; lead?: unknown; routingGroupId?: unknown; managerTaskId?: unknown; relayAuto?: unknown; column?: unknown; workspaceId?: unknown; topicId?: unknown }, personMove = false): Task {
    if ((patch.column === "done" || patch.managerTaskId || patch.lead === true) && isOrderWorker(this.store, id)) {
      if (patch.managerTaskId || patch.lead === true) throw new HostError("conflict", "Plane Bot 执行任务由用户直接验收。");
      const result = this.latestDelivery(id);
      if (result?.state !== "accepted" || result.reviewedBy !== "user") throw new HostError("conflict", "请先在「交付与验收」验收此任务。");
    }
    const current = this.requireTask(id);
    if (current.remote) throw new HostError("read_only", `这是 ${current.remote.name} 上的远程任务：状态、说明和专题跟着那台电脑走，这里不能改（名字可以改，会改到那边）`);
    if (patch.lead === true && current.leadMode !== "local" && !new BotLeadStore(this.store).currentTerm(id)) appointmentRequired(id);
    const clean: Partial<Pick<Task, "title" | "column" | "workspaceId" | "topicId" | "description" | "firstMessage" | "firstMessageAttachments" | "lead" | "routingGroupId" | "relayAuto" | "managerTaskId">> = {};
    const children = this.store.listTasks().filter((t) => t.managerTaskId === id);
    if (patch.lead === false && children.length) throw new HostError("conflict", "请先转交或解除所有直属任务，再取消主控。");
    const nextTopic = patch.topicId === undefined ? current.topicId : (patch.topicId === null || patch.topicId === "" ? null : String(patch.topicId));
    const nextWorkspace = patch.workspaceId === undefined ? current.workspaceId : (patch.workspaceId ? String(patch.workspaceId) : this.commonWorkspace().id);
    if (current.leadMode === "local" && patch.lead !== false && !nextTopic) throw new HostError("conflict", "主控任务需要保留在专题里。");
    const plane = workOrder(this.store, id);
    if (plane && (nextWorkspace !== current.workspaceId || nextTopic !== current.topicId || (patch.managerTaskId !== undefined && (patch.managerTaskId || null) !== (current.managerTaskId ?? null)))) {
      throw new HostError("conflict", "Plane 专属主控和下级的项目、专题及归属由已批准计划绑定。");
    }
    if (!plane && typeof patch.managerTaskId === "string" && workOrder(this.store, patch.managerTaskId)) throw new HostError("conflict", "猩球工单的执行任务须由主控按批准计划派工。");
    const assignments = new BotLeadStore(this.store);
    // Device and chat actions call updateTask directly. A column change must not stand in for a manager's review.
    if (patch.column === "done" && current.column !== "done" && (current.managerTaskId || patch.managerTaskId)) {
      const approved = this.latestDelivery(id);
      if (!current.managerTaskId || approved?.state !== "accepted" || approved.reviewedBy !== "manager" ||
          approved.managerTaskId !== current.managerTaskId || patch.managerTaskId !== undefined && patch.managerTaskId !== current.managerTaskId) {
        throw new HostError("conflict", "下辖任务请交直属主控验收，通过后会自动完成。");
      }
    }
    if (patch.column === "done" && (independentBotReview(current) || current.personalReview)) {
      const result = this.latestDelivery(id);
      if (result?.state !== "manual" && result?.state !== "delivered" && (result?.state !== "accepted" || result.reviewedBy !== "user")) throw new HostError("conflict", "请先验收这份交付，不能通过移动卡片代替验收。");
    }
    if (patch.column === "done" && current.lead && !current.managerTaskId && (current.leadMode === "local" || assignments.currentTerm(id))) {
      const result = this.latestDelivery(id);
      const moveOnly = personMove && !result && !plane && this.deliveryMode(current) && !this.store.getKv(DELIVERY_MODE_PREFIX + id)?.value.endsWith(":strict");
      const automatic = !personMove && plane?.rootTaskId === id && plane.approved && result?.reviewedBy === "automation" &&
        result.automaticReview?.jobId === plane.jobId && result.automaticReview.planHash === plane.planHash && result.planePlanHash === plane.planHash;
      if (!moveOnly && result?.state !== "manual" && result?.state !== "delivered" && (result?.state !== "accepted" || (result.reviewedBy !== "user" && !automatic))) throw new HostError("conflict", "请在「交付与验收」中验收当前最终交付后再完成任务。");
    }
    if (assignments.currentTerm(id) && (patch.lead === false || nextTopic !== current.topicId || nextWorkspace !== current.workspaceId)) {
      throw new HostError("conflict", "已有机器人任期，请在主控卡处理任期后再调整任务范围。");
    }
    if ((nextTopic !== current.topicId || (!nextTopic && nextWorkspace !== current.workspaceId)) && (children.length || current.managerTaskId)) throw new HostError("conflict", "请先转交或解除直属主控和直属任务，再移动专题或项目。");
    if (patch.managerTaskId !== undefined) {
      if (current.archivedAt) throw new HostError("read_only", "请先恢复任务，再设置直属主控。");
      clean.managerTaskId = this.checkManager({ ...current, topicId: nextTopic, workspaceId: nextWorkspace }, patch.managerTaskId);
    }
    // The first session took it into its composer, or the person cleared it ("").
    if (patch.firstMessage !== undefined) {
      clean.firstMessage = firstMessageOf(patch.firstMessage);
      if (!clean.firstMessage) clean.firstMessageAttachments = [];
    }
    if (patch.lead !== undefined) {
      if (typeof patch.lead !== "boolean") throw new HostError("bad_request", "lead must be true or false");
      if (patch.lead === false && current.lead && this.store.listSessions({ taskId: id }).some((s) => !s.archivedAt)) throw new HostError("conflict", "请先归档原主控会话，再取消主控。");
      clean.lead = patch.lead;
    }
    if (patch.relayAuto !== undefined) {
      if (typeof patch.relayAuto !== "boolean") throw new HostError("bad_request", "relayAuto must be true or false");
      clean.relayAuto = patch.relayAuto;
    }
    if (patch.title !== undefined) clean.title = String(patch.title).trim();
    if (patch.description !== undefined) {
      if (current.archivedAt) throw new HostError("read_only", "archived tasks cannot be changed");
      const description = String(patch.description ?? "").trim();
      if (description.length > TASK_DESCRIPTION_MAX) throw new HostError("bad_request", `a description is limited to ${TASK_DESCRIPTION_MAX} characters`);
      clean.description = description;
    }
    if (current.archivedAt && (patch.column !== undefined || patch.workspaceId !== undefined || patch.topicId !== undefined)) throw new HostError("read_only", "archived tasks cannot be moved");
    if (patch.column !== undefined) {
      if (!TASK_COLUMNS.includes(patch.column as TaskColumn)) throw new HostError("bad_request", `unknown column ${String(patch.column)}`);
      clean.column = patch.column as TaskColumn;
      if (clean.column === "review" && current.lead && (this.hasPendingManagedWork(id) || this.planeRootNeedsDelivery(id))) clean.column = "doing";
    }
    if (patch.workspaceId !== undefined) {
      const workspaceId = patch.workspaceId === null || patch.workspaceId === "" ? this.commonWorkspace().id : this.requireLiveWorkspace(String(patch.workspaceId)).id;
      if (workspaceId !== current.workspaceId) {
        const planeWorkspace = orderWorkerWorkspaceId(this.store, id);
        if (planeWorkspace && workspaceId !== planeWorkspace) throw new HostError("conflict", "Plane Bot 执行任务须保留接单时的 Git 项目。");
        if (current.leadMode === "local" && this.store.listSessions({ taskId: id }).some((session) => session.kind === "main")) throw new HostError("conflict", "已有主控会话使用当前项目，请在新项目新建主控任务。");
        if (this.hasStartingSession(id)) throw new HostError("conflict", "任务有会话正在创建，等待创建结束后再切换工作区。");
        // 总主控的共享执行树 (2026-12-02): a top lead's sessions read in its own project's tree; one that ran stays with it.
        if (usesLeadTree(this.store, id) && !current.managerTaskId && this.store.listSessions({ taskId: id }).some((session) => !session.archivedAt)) {
          throw new HostError("conflict", "总主控已在当前项目的执行树里开过会话，换项目请在新项目新建主控任务。");
        }
      }
      clean.workspaceId = workspaceId;
    }
    if (patch.topicId !== undefined) {
      const topicId = patch.topicId === null || patch.topicId === "" ? null : this.requireLiveTopic(String(patch.topicId)).id;
      if (topicId !== current.topicId) clean.topicId = topicId;
    }
    if (patch.routingGroupId !== undefined) {
      clean.routingGroupId = patch.routingGroupId === null || patch.routingGroupId === "" ? null : String(patch.routingGroupId).trim();
    }
    const reassigning = clean.managerTaskId !== undefined && clean.managerTaskId !== (current.managerTaskId ?? null);
    const startingTopicTask = !!nextTopic && current.column === "todo" && clean.column === "doing";
    if (reassigning) this.checkManagementPlacement({ ...current, ...clean });
    const treeBefore = reassigning ? leadTreeRoot(this.store, id)?.id ?? null : null;
    const movingProject = clean.workspaceId !== undefined && clean.workspaceId !== current.workspaceId;
    if ((reassigning || movingProject) && taskExecutionNetworkAccess(this.store, id)) this.assertNetworkChangeIdle(id);
    const update = () => {
      const movingLocalLead = current.leadMode === "local" && clean.topicId !== undefined;
      if (!movingLocalLead && clean.topicId !== undefined && current.topicId) this.f.canvases.leaveCanvas(current.topicId, id);
      const task = this.store.updateTask(id, clean);
      if (movingProject || clean.title !== undefined || clean.firstMessage !== undefined || clean.description !== undefined)
        refreshPendingPractices(this.store,task);
      if (movingLocalLead && current.topicId) this.f.canvases.leaveCanvas(current.topicId, id);
      // A former lead can load writable tools as a worker. Its old isolation proof must not survive another promotion.
      if (clean.lead === false && current.lead) {
        for (const session of this.store.listSessions({ taskId: id })) {
          if (supportsLeadRuntime(session.runtime) && session.runtime !== "claude") this.store.deleteKv(`${session.runtime}-lead-readonly:${session.id}`);
          if (session.runtime === "codex") this.store.deleteKv(CODEX_PROMOTED_THREAD_PREFIX + session.id);
          if (session.runtime === "codex") this.store.deleteKv(`codex-lead-grant:${session.id}`);
        }
      }
      this.publish({ type: "task.upserted", task });
      if (clean.topicId) this.f.canvases.joinCanvas(clean.topicId, id);
      // A filed task only gets its card on first start. Moving it to a different topic discards the old canvas point.
      if (clean.topicId !== undefined || startingTopicTask) {
        const pending = this.store.getKv(canvasCenterKey(id));
        if (pending) this.store.deleteKv(canvasCenterKey(id));
        const center = pending && clean.topicId === undefined ? JSON.parse(pending.value) : undefined;
        if (startingTopicTask) this.f.canvases.setTaskOnCanvas(id, { onCanvas: true }, center);
      }
      if (reassigning && task.topicId) this.f.canvases.ensureAppointedCards(task.topicId);
      // Moved under another top lead's shared tree (2026-12-02): what already ran keeps its directory (decision C). A move
      // within the same management tree changes nothing.
      const treeAfter = reassigning ? leadTreeRoot(this.store, id) : null;
      if (treeAfter && treeAfter.id !== treeBefore) keepStartedInPlace(this.store, [task, ...underIncludingArchived(this.store, id)]);
      // A top lead that has not run yet moved to another project: its own project's tree follows it.
      if (movingProject) this.moveLeadHome?.(id);
      if (reassigning && task.managerTaskId && !task.lead) this.restoreWorkerReports(task);
      return task;
    };
    return reassigning || clean.topicId !== undefined || startingTopicTask || movingProject ? this.host.transaction(update) : update();
  }

  /** Managed submissions require actual inbox delivery. Requeue just the receipt checked for each current helper. */
  private restoreWorkerReports(task: Task): void {
    const owner = executionOwner(this.store, task.id);
    if (!owner) return;
    for (const child of this.store.listSessions({ taskId: task.id })) {
      if (child.startedBy !== owner.id || child.reportTo !== owner.id || child.archivedAt || child.holderRetired) continue;
      const [turn] = this.store.findItems(child.id, "turn", {}, { newest: true, limit: 1 });
      if (turn?.type !== "turn" || turn.state !== "completed") continue;
      const item = this.store.getItem(`i-delegation-report-${child.id}-${turn.turnId}`);
      if (item?.type !== "user" || item.sessionId !== owner.id || item.delivery || !item.delegationReport?.readInTurn) continue;
      this.publish({ type: "item.updated", item: this.store.replaceItem({ ...item, delivery: "held", delegationReport: { ...item.delegationReport, readInTurn: undefined } }) });
    }
  }

  /** Archive live descendants before their managers. Session shutdown can yield to a transfer. */
  async archiveTask(id: Id, { preserveDelivery = false } = {}): Promise<Task> {
    if (this.requireTask(id).lead) {
      const children = new Map<Id, Id[]>();
      for (const task of this.management(id).descendants) {
        const parent = task.managerTaskId!;
        const group = children.get(parent) ?? [];
        group.push(task.id);
        children.set(parent, group);
      }
      const order = [id];
      for (const parent of order) order.push(...(children.get(parent) ?? []));
      for (const child of order.reverse()) {
        if (child !== id && isManagedBy(this.store.listTasks(), child, id)) await this.archiveSingleTask(child, false);
      }
    }
    return this.archiveSingleTask(id, preserveDelivery);
  }

  private async archiveSingleTask(id: Id, preserveDelivery: boolean): Promise<Task> {
    const task = this.requireTask(id);
    const pending = this.taskArchives.get(id);
    if (pending) {
      await pending;
      return this.requireTask(id);
    }
    const ticketChat = orderChatForRoot(this.store, id);
    if (task.archivedAt && !task.completionArchived && (!ticketChat || ticketChat.archivedAt)) return task;
    this.checkArchive(id);
    // A copy of a remote task (远程 step 2): it goes from this computer, the task stays where it runs.
    if (task.remote) throw new HostError("read_only", "旧远程任务仅供查看。");
    if (!task.archivedAt) this.host.transaction(() => {
      const terms = new BotLeadStore(this.store);
      const term = terms.currentTerm(id);
      if (term) terms.setRunState(term.termId, "paused", "任务归档前已暂停主控，恢复后可手动继续。");
      bumpTaskExecutionEpoch(this.store, id);
      const archived = this.store.updateTask(id, { archivedAt: new Date().toISOString(), ...(preserveDelivery ? { completionArchived: true } : {}) });
      this.publish({ type: "task.upserted", task: archived });
    });
    const sessions = this.store.listSessions({ taskId: id });
    if (ticketChat) sessions.push(ticketChat);
    const archive = this.archiveSessions(sessions);
    this.taskArchives.set(id, archive);
    try {
      await archive;
      return this.requireTask(id);
    } finally {
      this.taskArchives.delete(id);
    }
  }

  management(id: Id) {
    this.requireTask(id);
    return taskManagement(this.store.listTasks(), id);
  }

  networkAccess(id: Id): TaskNetworkAccess {
    const task = this.requireTask(id);
    if (isTaskEffectivelyReadOnly(this.store, id)) return { enabled: false, eligible: false };
    const manager = task.managerTaskId ? this.store.getTask(task.managerTaskId) : undefined;
    const sessions = this.store.listSessions({ taskId: id }).filter((session) => !session.archivedAt && session.kind !== "sub");
    const pendingProfile = this.pendingProfileId?.(id);
    const assigned = taskExecutor(this.store, id)?.assignment?.permission;
    const execution = executionGrant(this.store, id);
    if (execution?.mode === "full") return { enabled: true, eligible: false };
    // Automatic review changes who approves an exception, not the command sandbox's network grant.
    if (!execution && assigned && assigned !== "workspace-write" && assigned !== "auto-review") return { enabled: assigned !== "read-only", eligible: false };
    const eligible = !!manager?.lead && !manager.archivedAt && !task.archivedAt && !task.lead && !task.remote && !isolatedOrderTask(this.store, id)
      && taskExecutionPermission(this.store, id) === "workspace-write"
      && (!pendingProfile || this.profiles.some((profile) => profile.id === pendingProfile && profile.runtime === "codex"))
      && sessions.every((session) => session.runtime === "codex" && session.workspaceId === task.workspaceId);
    return { enabled: taskExecutionNetworkAccess(this.store, id), eligible };
  }

  setNetworkAccess(id: Id, enabled: boolean, actorSessionId?: Id): TaskNetworkAccess {
    const task = this.requireTask(id);
    if (actorSessionId) {
      const actor = this.requireSession(actorSessionId);
      const manager = actor.taskId ? this.store.getTask(actor.taskId) : undefined;
      if (!manager?.lead || manager.archivedAt || actor.kind !== "main" || actor.archivedAt || actor.writer !== "workbench" || task.managerTaskId !== manager.id) {
        throw new HostError("read_only", "此执行卡的联网授权须由用户或当前直属主控修改。");
      }
    }
    const state = this.networkAccess(id);
    if (state.enabled && !state.eligible && !enabled) throw new HostError("read_only", "完全访问包含联网，请先收紧执行权限。");
    if (task.remote || task.archivedAt || (enabled && !state.eligible)) throw new HostError("read_only", "只有工作区可写、在本项目使用 Codex 的受管执行卡可以联网。");
    if (state.enabled === enabled) return state;
    this.assertNetworkChangeIdle(id);
    return this.host.transaction(() => {
      setTaskExecutionNetworkAccess(this.store, id, enabled ? task.managerTaskId ?? null : null);
      this.publish({ type: "task.upserted", task: this.store.updateTask(id, {}) });
      return this.networkAccess(id);
    });
  }

  private assertNetworkChangeIdle(id: Id): void {
    const live = this.store.listSessions({ taskId: id }).filter((session) => !session.archivedAt);
    // An attached TUI can start its own turn with the thread's currently loaded permissions.
    if (live.some((session) => session.writer === "terminal-shared" || session.writer === "terminal-handoff")) {
      throw new HostError("conflict", "请先关闭终端并收回会话，再修改联网授权或转交任务。");
    }
    if (this.store.getKv("execution.wait:" + id) || this.hasStartingSession(id) || live.some((session) =>
        sessionMoving(session) || pendingExecutionCommand(this.store, session.id) || this.runtime.hasPendingDispatch?.(session.id))) {
      throw new HostError("conflict", "请先结束此任务正在运行的回合并暂停 Goal，再修改联网授权或转交任务。");
    }
  }

  setManager(id: Id, managerTaskId: unknown, actorSessionId?: Id): Task {
    if (actorSessionId) {
      const actor = this.requireSession(actorSessionId);
      const own = actor.taskId ? this.requireTask(actor.taskId) : null;
      if (own && (!own.lead || id === own.id)) throw new HostError("bad_request", "直属主控由上级、专题会话或用户设置，不能自行取得管理权限。");
      if (!managesTask(this.host, actorSessionId, id)) throw new HostError("bad_request", "目标任务不在你的管理范围；首次分配请由用户或专题入口处理。");
      if (managerTaskId && !managesTask(this.host, actorSessionId, String(managerTaskId))) throw new HostError("bad_request", "接收主控不在你的管理范围；跨范围转交请由用户或专题入口处理。");
    }
    return this.updateTask(id, { managerTaskId });
  }

  /** Validate before a topic archive mutates anything; archive descendants before their managers. */
  checkArchive(id: Id, together: ReadonlySet<Id> = new Set()): void {
    if (this.store.listTasks().some((t) => t.managerTaskId === id && !t.archivedAt && !together.has(t.id))) throw new HostError("conflict", "请先归档、转交或解除直属任务，再归档主控。");
  }

  private checkManager(task: Pick<Task, "id" | "workspaceId" | "topicId">, value: unknown): Id | null {
    if (value === null || value === "") return null;
    if (typeof value !== "string") throw new HostError("bad_request", "直属主控必须是任务 ID 或 null。");
    const manager = this.store.getTask(value);
    if (!manager || !manager.lead || manager.archivedAt || manager.remote || (manager.topicId && this.store.getTopic(manager.topicId)?.archivedAt)) throw new HostError("bad_request", "直属上级必须是有效的本地主控任务。");
    if (manager.topicId !== task.topicId || (!task.topicId && manager.workspaceId !== task.workspaceId)) throw new HostError("bad_request", "直属主控须在同一专题；无专题时须在同一项目。");
    const seen = new Set<Id>(task.id ? [task.id] : []);
    let next: Task | undefined = manager;
    while (next) {
      if (seen.has(next.id)) throw new HostError("bad_request", "管理关系不能自管或形成环。");
      seen.add(next.id);
      if (!next.managerTaskId) break;
      next = this.store.getTask(next.managerTaskId);
      if (!next || !next.lead || next.archivedAt || next.remote || next.topicId !== task.topicId || (!task.topicId && next.workspaceId !== task.workspaceId)) throw new HostError("bad_request", "上级管理链无效，请先修正归属。");
    }
    return manager.id;
  }

  private checkManagementPlacement(task: Task): void {
    this.f.canvases.checkManagementWait(task);
    assertDistinctLeadChain(this.store, task);
  }

  /** Preflight before the topic or any of its sessions are restored. */
  checkTopicRestore(topicId: Id, restoringTaskIds: ReadonlySet<Id>): void {
    this.f.canvases.checkManagementRestore(topicId, restoringTaskIds);
    const topicTasks = this.store.listTasks().filter((task) => task.topicId === topicId && (!task.archivedAt || restoringTaskIds.has(task.id)));
    const tasks = new Map(topicTasks.map((task) => [task.id, task]));
    const appointments = new BotLeadStore(this.store);
    const botIds = new Map(topicTasks.filter((task) => task.lead).map((task) => [task.id, appointments.currentTerm(task.id)?.botId]));
    for (const task of topicTasks) {
      if (!restoringTaskIds.has(task.id)) continue;
      const owners = new Set([task.id]), bots = new Set<Id>();
      const bot = botIds.get(task.id);
      if (bot) bots.add(bot);
      for (let id = task.managerTaskId; id; id = tasks.get(id)?.managerTaskId) {
        const manager = tasks.get(id), managerBot = botIds.get(id);
        if (!manager?.lead || manager.remote || owners.has(id)) throw new HostError("conflict", "管理链异常，请先修复或单独恢复直属主控。");
        if (managerBot && bots.has(managerBot)) throw new HostError("conflict", "恢复会让同一机器人同时担任上下级主控，请先处理相关任期。");
        owners.add(id);
        if (managerBot) bots.add(managerBot);
      }
    }
  }

  /** Restores the task and the sessions that were archived with it (not the ones archived earlier on their own). */
  async unarchiveTask(id: Id): Promise<Task> {
    const pending = this.taskArchives.get(id);
    if (pending) await pending;
    const task = this.requireTask(id);
    if (!task.archivedAt) return task;
    this.host.assertPlatformAvailable(id);
    workOrder(this.store, id)?.assertCurrentMember(id);
    if (task.managerTaskId) this.checkManager(task, task.managerTaskId);
    if (task.topicId && this.store.getTopic(task.topicId)?.archivedAt) throw new HostError("conflict", "its topic is archived; restore the topic or move the task out of it first");
    const since = task.archivedAt;
    this.checkManagementPlacement({ ...task, archivedAt: null });
    this.host.transaction(() => {
      bumpTaskExecutionEpoch(this.store, id);
      const restored = this.store.updateTask(id, { archivedAt: null });
      this.publish({ type: "task.upserted", task: restored });
      if (restored.leadMode === "local" && restored.column !== "todo") this.f.canvases.ensureManagementCards(restored.id);
      else if (restored.topicId) this.f.canvases.ensureAppointedCards(restored.topicId);
    });
    if (!task.lead || task.leadMode === "local") await this.unarchiveSessions(this.store.listSessions({ taskId: id }), since);
    const ticketChat = orderChatForRoot(this.store, id);
    if (ticketChat) await this.unarchiveSessions([ticketChat], since);
    return this.store.getTask(id)!;
  }

  async addSession(taskId: Id, input: NewSessionInput & { [assignmentContext]?: CommunicationSpec }, beforeDispatch?: () => void, confirmedEarly?: readonly Id[], fromPerson = false, todoMention?: TodoMention): Promise<Session> {
    this.leadPromotion.assertAvailable(taskId);
    const task = this.requireTask(taskId);
    if (task.archivedAt) throw new HostError("read_only", "archived tasks cannot get new sessions");
    // A session started now would be archived by the switch it waits for (Bot 持卡 step 2).
    const switching = holderSwitch(this.store, taskId)?.pending;
    if (switching && switching.state !== "failed") throw new HostError("conflict", "这张卡正在换持卡人，换好后再开新会话，或先取消这次切换。");
    // A copy of a remote task (远程 step 2): the session starts where the task runs, on a model allowed there.
    if (task.remote) throw new HostError("read_only", "旧远程任务不能再开启会话。");
    if (input.workspaceId && input.workspaceId !== task.workspaceId) throw new HostError("bad_request", "a task's sessions run in the task's own workspace");
    this.requireProfile(input.profileId);
    this.firstImages(input);
    const first = this.store.listSessions({ taskId }).length === 0 || this.isUnstartedTodo(taskId);
    const todo = fromPerson ? input.todoStart : undefined;
    if (todo !== undefined) {
      const original = task.firstMessage ?? "";
      const text = input.text ?? "";
      const images = task.firstMessageAttachments ?? [];
      const rich = todo && typeof todo === "object" && "bodyLength" in todo ? todo : undefined;
      const at = todo && typeof todo === "object" && "insertAt" in todo ? todo.insertAt : undefined;
      const context = !original && task.column === "todo" && !this.store.listSessions({ taskId }).length;
      const matches = rich
        ? (rich.bodyLength === null ? context : !!original && Number.isInteger(rich.bodyLength) && rich.bodyLength >= 0 && rich.bodyLength <= original.length) &&
          typeof rich.supplement === "string" && Number.isInteger(rich.addedImages) && rich.addedImages >= 0 &&
          text === composeTodoOpening(original, rich)
        : todo === "context"
        ? context
        : !!original && typeof at === "number" && Number.isInteger(at) && at >= 0 && at <= original.length &&
          typeof text === "string" && text.length >= original.length && text.startsWith(original.slice(0, at)) && text.endsWith(original.slice(at));
      if (!matches || this.hasStartingSession(taskId) || images.length + (rich?.addedImages ?? 0) !== (input.attachments?.length ?? 0) || images.some((id, i) => id !== input.attachments?.[i])) {
        throw new HostError("conflict", "待办说明已变更或正在启动，请核对后重试。");
      }
    }
    const start = async () => {
      const session = await this.startSession({ taskId: task.id, topicId: null, todoMention, collaboration: input[assignmentContext] }, this.requireWorkspace(task.workspaceId), input, undefined, beforeDispatch, confirmedEarly, fromPerson);
      // Keep first-turn initialization active through the column event: the same frozen requirement is already
      // in the initial input, so the inbox must not race it with another automatic notification.
      if (first && input.purpose !== "inquiry" && (input.text?.trim() || input.attachments?.length)) {
        this.startFiledTask(taskId);
      }
      if (fromPerson && input.purpose !== "inquiry" && (task.firstMessage || task.firstMessageAttachments?.length)) {
        const current = this.requireTask(taskId);
        const images = current.firstMessageAttachments ?? [];
        const filedImages = (todo !== undefined ? task.firstMessageAttachments : input.attachments) ?? [];
        if (current.firstMessage === (todo !== undefined ? task.firstMessage : input.text) && images.length === filedImages.length && images.every((id, index) => id === filedImages[index])) {
          this.updateTask(taskId, { firstMessage: "" });
        }
      }
      return session;
    };
    return task.leadMode === "local" ? start() : this.trackSessionStart(taskId, start, publicMessagePurpose(input.purpose) === "inquiry");
  }

  /** An empty session on a filed task only opens its composer. The first accepted work input starts it. */
  isUnstartedTodo(taskId: Id | null): boolean {
    const task = taskId && this.store.getTask(taskId);
    return !!task && !task.archivedAt && !task.remote && task.column === "todo" &&
      !this.store.listSessions({ taskId: task.id }).some((s) => s.goal?.status === "active" || this.store.hasWorkInput(s.id));
  }

  startFiledTask(taskId: Id): void {
    if (!this.followsSessions(taskId, "todo")) return;
    this.updateTask(taskId, { column: "doing" });
    if (!this.store.listSessions({ taskId }).some(sessionMoving)) this.sessionStopped(taskId);
  }

  /** The images the first message carries, checked before anything is created; DSH sessions take none. */
  private firstImages(input: NewSessionInput): Id[] {
    if (input.attachments === undefined) return [];
    return this.f.attachments.messageImages(input.attachments).map((a) => a.id);
  }

  /** What nothing was chosen for, from 设置 → 模型 (the CLI's own defaults when the person set none). */
  async withDefaults(profileId: Id, options: SessionOptions): Promise<SessionOptions> {
    const prefs = readModelPrefs(this.store)[profileId];
    if (!prefs || (options.model && options.effort && (prefs.fast !== true || options.fast !== undefined))) return options;
    try {
      return fillDefaults(options, await this.f.config.choices(profileId), prefs);
    } catch {
      // Without the list the choice cannot be checked; the CLI's defaults apply.
      return options;
    }
  }

  async archiveSessions(sessions: readonly Session[]): Promise<void> {
    // Archiving a root takes its forks and subagents with it.
    for (const s of sessions.filter((x) => !x.parentId && !x.archivedAt)) await this.wrap(() => this.runtime.archive(s.id));
  }

  /** Restores the sessions archived at or after `since` (by the cascade), root by root. */
  async unarchiveSessions(sessions: readonly Session[], since: string): Promise<void> {
    for (const s of sessions.filter((x) => !x.parentId && x.archivedAt && x.archivedAt >= since)) await this.wrap(() => this.runtime.unarchive(s.id));
  }

  async startSession(owner: SessionOwner, workspace: Workspace, input: NewSessionInput, cwd?: string, beforeDispatch?: () => void, confirmedEarly?: readonly Id[], fromPerson = false): Promise<Session> {
    this.host.assertPlatformAvailable(owner.taskId);
    const task = owner.taskId ? this.requireTask(owner.taskId) : undefined;
    const localLead = task?.leadMode === "local";
    if (localLead) {
      this.checkLocalLeadInput(input);
      if (cwd || this.hasStartingSession(task.id) || this.store.listSessions({ taskId: task.id }).some((session) => session.kind === "main" && !session.archivedAt)) {
        throw new HostError("conflict", "主控任务只能有一个只读主会话，请继续使用已有会话。");
      }
    }
    const selfTest = isolatedOrderTask(this.store, owner.taskId);
    if (selfTest && (cwd !== selfTest.cwd || input.resumeFrom || this.requireProfile(input.profileId).runtime !== "codex")) {
      throw new HostError("read_only", "Plane 自测只能在它的隔离验收目录启动。请从工单重跑自测。");
    }
    assertBotTaskEnabled(this.store, owner.taskId);
    const executor = taskExecutor(this.store, owner.taskId);
    if (executor && (input.profileId !== executor.profileId || input.resumeFrom !== undefined)) throw new HostError("bad_request", "这个任务的会话须使用所选机器人及其模型渠道。");
    if (isBotTask(this.store, owner.taskId) && !supportsBotRuntime(this.requireProfile(input.profileId).runtime)) throw new HostError("bad_request", "请选择支持 Bot 的模型渠道。");
    const planeWorkspace = owner.taskId ? orderWorkerWorkspaceId(this.store, owner.taskId) : undefined;
    if (owner.taskId && planeWorkspace) {
      if (workspace.id !== planeWorkspace) throw new HostError("conflict", "Plane Bot 执行会话须使用接单时的 Git 项目。");
      if (input.resumeFrom) throw new HostError("bad_request", "Plane Bot 执行任务须在独立工作树内开始新会话。");
      cwd ??= orderWorkerSession(this.store, owner.taskId, planeWorkspace)?.cwd ?? undefined;
      if (!cwd || !statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new HostError("conflict", "执行任务的独立工作树不可用，请检查原执行会话的工作目录。");
    }
    const start = () => this.startPreparedSession(owner, workspace, input, cwd, beforeDispatch, confirmedEarly, fromPerson);
    const preservesAcceptance = publicMessagePurpose(input.purpose) === "inquiry";
    return localLead ? this.trackStart(owner.taskId, start, preservesAcceptance) : this.trackSessionStart(owner.taskId, start, preservesAcceptance);
  }

  private checkLocalLeadInput(input: NewSessionInput): void {
    const profile = this.requireProfile(input.profileId);
    if (input.resumeFrom) throw new HostError("bad_request", "主控任务需要新建只读会话。");
    if (!supportsLeadRuntime(profile.runtime) || profile.unavailable || profile.hidden) throw new HostError("bad_request", "请选择可用的本机模型渠道。");
  }

  /** Includes forks: an in-flight runtime request may not have saved its session yet. */
  async trackSessionStart<T>(taskId: Id | null, start: () => Promise<T>, preservesAcceptance = false): Promise<T> {
    this.leadPromotion.assertAvailable(taskId);
    if (taskId && new BotLeadStore(this.store).currentTerm(taskId)) throw new HostError("read_only", "任命主控使用任务上指定的只读会话。");
    if (taskId) {
      const task = this.store.getTask(taskId);
      if (task?.leadMode === "local") throw new HostError("read_only", "主控任务请使用原有只读主会话。");
      if (task?.lead) appointmentRequired(taskId);
    }
    return this.trackStart(taskId, start, preservesAcceptance);
  }

  private async trackStart<T>(taskId: Id | null, start: () => Promise<T>, preservesAcceptance: boolean): Promise<T> {
    if (taskId) {
      this.sessionStarts.set(taskId, (this.sessionStarts.get(taskId) ?? 0) + 1);
      if (!preservesAcceptance) this.workSessionStarts.set(taskId, (this.workSessionStarts.get(taskId) ?? 0) + 1);
      this.refreshManagerColumns(taskId);
    }
    try {
      return await start();
    } finally {
      if (taskId) {
        if (!preservesAcceptance) {
          const workRemaining = (this.workSessionStarts.get(taskId) ?? 1) - 1;
          if (workRemaining) this.workSessionStarts.set(taskId, workRemaining);
          else this.workSessionStarts.delete(taskId);
        }
        const remaining = (this.sessionStarts.get(taskId) ?? 1) - 1;
        if (remaining) this.sessionStarts.set(taskId, remaining);
        else {
          this.sessionStarts.delete(taskId);
          const waiters = this.sessionStartWaiters.get(taskId);
          this.sessionStartWaiters.delete(taskId);
          for (const resolve of waiters ?? []) resolve();
        }
        this.refreshManagerColumns(taskId);
        this.leadHandoffsUnblocked?.();
      }
    }
  }

  hasStartingSession(taskId: Id): boolean {
    return this.sessionStarts.has(taskId);
  }

  /** Provision an empty replacement using the worker's actual execution settings; the relay commits its basis and first input. */
  startRelayReplacement<T>(previous: Session, check: () => void, installed: (session: Session) => Promise<T>, reopenSessionId?: Id): Promise<T> {
    const task = this.requireTask(previous.taskId!);
    const workspace = this.requireLiveWorkspace(previous.workspaceId);
    this.requireProfile(previous.profileId);
    check();
    return this.trackSessionStart(task.id, async () => {
      const session = await this.wrap(() => this.runtime.startSession({
        taskId: task.id, topicId: null, profileId: previous.profileId, workspace, cwd: previous.cwd ?? undefined, options: previous.options, firstMessagePurpose: "reopen",
        reopenSessionId,
      }, check));
      return installed(session);
    }, true);
  }

  /** Await starts that have not persisted their session yet, including a failed runtime request. */
  async waitForSessionStarts(taskId: Id): Promise<void> {
    while (this.hasStartingSession(taskId)) await new Promise<void>((resolve) => {
      const waiters = this.sessionStartWaiters.get(taskId) ?? new Set<() => void>();
      waiters.add(resolve);
      this.sessionStartWaiters.set(taskId, waiters);
    });
  }

  /** Automatic messages reuse the task's conversation; explicit addSession still creates a separate one. */
  ensureMainSession(taskId: Id, profileId: Id): Promise<Session> {
    const opening = this.mainSessionStarts.get(taskId);
    if (opening) return opening;
    const pending = (async () => {
      while (this.hasStartingSession(taskId)) await this.waitForSessionStarts(taskId);
      const task = this.requireTask(taskId);
      if (task.archivedAt) throw new HostError("read_only", "任务已归档，不能接收新消息。");
      const term = new BotLeadStore(this.store).currentTerm(taskId);
      if (term) {
        const session = term.sessionId ? this.store.getSession(term.sessionId) : undefined;
        if (!session || !leadSessionShape(this.store, session, term)) throw new HostError("conflict", "正在等待主控专属会话启动。");
        return session;
      }
      if (task.leadMode === "local") {
        const session = this.store.listSessions({ taskId }).find((candidate) => isLocalLeadSession(this.store, candidate, { allowPaused: true }));
        return session ?? this.addSession(taskId, { profileId });
      }
      const session = task.managerTaskId && !task.lead ? executionOwner(this.store, taskId)
        : this.store.listSessions({ taskId }).filter((s) => s.kind === "main" && !s.archivedAt && s.writer !== "archived").sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
      return session ?? this.addSession(taskId, { profileId });
    })().finally(() => this.mainSessionStarts.delete(taskId));
    this.mainSessionStarts.set(taskId, pending);
    return pending;
  }

  prepareWorktree?: (taskId: Id, beforeAllocate?: () => void) => Promise<{ cwd: string } | null>;
  /** Records a new top lead's tree policy (总主控的共享执行树, 2026-12-02); wired to taskPlans in service.ts. */
  planLocalLead?: (workspace: Workspace, useTree?: boolean, baseCommit?: string, mode?: NewTaskInput["leadCheckoutMode"]) => Promise<(rootId: Id) => void>;
  /** A top lead that has not run yet moved to another project: decides its own project's place there again (2026-12-02). */
  moveLeadHome?: (rootId: Id) => void;

  private async startPreparedSession({ commitResume, todoMention, collaboration, onPeerCreated, ...owner }: SessionOwner & { commitResume?: (write: (taskId: Id) => Session) => Session }, workspace: Workspace, input: NewSessionInput, cwd?: string, beforeDispatch?: () => void, confirmedEarly?: readonly Id[], fromPerson = false): Promise<Session> {
    const purpose = publicMessagePurpose(input.purpose);
    const original = owner.taskId ? this.requireTask(owner.taskId) : undefined;
    const binding = original && assertBotTreeAvailable(this.store, original);
    const executor = taskExecutor(this.store, owner.taskId);
    const personal = fromPerson && original && !original.lead && !executor && !original.botId &&
      !owner.managedPeer && !owner.delegatedBy && !input.resumeFrom && !taskExecutionPermission(this.store, original.id) && !isWorkOrderTask(this.store, original.id);
    const sessionDefault = () => effectiveTaskExecution(this.store, original!.id).mode ??
      (this.store.getKv("execution.initial:" + original!.id)?.value === "session" ? projectExecutionRule(this.store, workspace.id)?.mode : undefined);
    const limit = personal ? sessionDefault() : undefined;
    let directRoots: Session[] | undefined;
    const check = () => {
      if (personal && sessionDefault() !== limit) throw new HostError("conflict", "启动期间执行权限已变化，请按最新设置重新开始。");
      if (original) {
        this.host.assertPlatformAvailable(original.id);
        const current = this.requireTask(original.id);
        if (executor) assertBotTaskEnabled(this.store, current.id);
        if (!current.lead && purpose !== "inquiry") workOrder(this.store, current.id)?.assertBase();
        if (current.archivedAt || current.remote || current.workspaceId !== original.workspaceId || current.topicId !== original.topicId || current.managerTaskId !== original.managerTaskId) {
          throw new HostError("conflict", "会话启动前任务归属已变化，请刷新后重试。");
        }
        if (current.managerTaskId && taskExecutionPermission(this.store, current.id) && workspace.id !== current.workspaceId) {
          throw new HostError("bad_request", "受管执行卡的会话须使用派工指定的项目。");
        }
        if (taskExecutionNetworkAccess(this.store, current.id) && this.requireProfile(input.profileId).runtime !== "codex") {
          throw new HostError("bad_request", "此执行卡的联网授权仅支持 Codex，请选择 Codex 渠道或先关闭该卡的联网授权。");
        }
        this.requireLiveWorkspace(workspace.id);
        if (current.topicId) this.requireLiveTopic(current.topicId);
        if (new BotLeadStore(this.store).currentTerm(current.id)) throw new HostError("read_only", "任命主控使用任务上指定的只读会话。");
        if (current.leadMode !== original.leadMode) throw new HostError("conflict", "会话启动前任务职责已变化，请刷新后重试。");
        if (current.lead && current.leadMode !== "local") appointmentRequired(current.id);
        if (directRoots && directTaskCwd(this.store, current.id, workspace, directRoots) !== cwd) {
          throw new HostError("conflict", "会话启动前独立工作树已变化，请核对原目录。");
        }
      }
      beforeDispatch?.();
    };
    check();
    const grant = owner.managedPeer ? "read-only" : taskExecutionPermission(this.store, owner.taskId);
    if (grant && input.resumeFrom) throw new HostError("bad_request", "主控已指定执行卡权限，请在当前卡新建会话。");
    const requested = executor ? { ...executor.options } : sessionOptions(input.options);
    if (owner.peerMode && !executor) requested.executionMode = owner.peerMode;
    if (grant && !original?.lead) {
      const permission = (!owner.managedPeer && cardPermission(this.store, owner.taskId, this.requireProfile(input.profileId).runtime)) || await this.f.config.resolveDispatchPermission(input.profileId, grant);
      // A helper keeps the holder's model, never the holder's write grant.
      if (!owner.managedPeer && !executor && requested.permission && requested.permission !== permission) throw new HostError("bad_request", "此执行卡的权限由主控派工指定。");
      requested.permission = permission;
      const record = !owner.managedPeer && executionGrant(this.store, owner.taskId);
      if (record) requested.executionMode = record.mode;
      else delete requested.executionMode;
    }
    const requestedPermission = requested.permission;
    if (limit) {
      const explicit = personal && requestedPermission && input.executionRevision !== undefined;
      if (explicit && input.executionRevision !== taskExecutionView(this.store, original.id).revision)
        throw new HostError("conflict", "本次工作限制已变化，请核对后再开启会话。");
      const ceiling = explicit && !effectiveTaskExecution(this.store, original.id).mode ? "full" : limit;
      Object.assign(requested, requireModelExecution(ceiling, this.requireProfile(input.profileId).runtime, requestedPermission));
    }
    if (personal && !requestedPermission) requested.followsTask = true;
    else if (personal && requestedPermission && requested.executionMode && requested.executionMode !== "full" && requested.executionMode !== limit) requested.executionPin = requested.executionMode;
    if (limit === "full" && requested.executionMode === "standard" && this.requireProfile(input.profileId).runtime === "codex") requested.standardPermissionPinned = true;
    const options = await this.withDefaults(input.profileId, requested);
    if (original?.leadMode === "local") options.permission = readOnlyBotPermission(this.requireProfile(input.profileId).runtime);
    // MCP 设置 (2026-11-04): no level of its own for a task; a new session goes on with the task's latest choices.
    if (!options.mcp) {
      const inherited = this.f.mcp.inherited(owner.taskId);
      if (inherited) options.mcp = inherited;
    }
    const images = this.firstImages(input);
    // A first message with images goes as an ordinary message once the session exists (the runtimes start with text only).
    const resumeFrom = this.resumeFrom(input);
    check();
    const plane = owner.taskId ? workOrder(this.store, owner.taskId) : undefined;
    if (plane?.originalDirectory !== undefined) {
      if (resumeFrom) throw new HostError("conflict", "请在 猩球工单选定的项目目录中开启 Studio 会话。");
      cwd ??= plane.originalDirectory;
    }
    const openingLead = original?.leadMode === "local" && !this.store.listSessions({ taskId: original.id }).length ? original : undefined;
    if (owner.taskId && this.prepareWorktree) {
      const treeStart = openingLead ? performance.now() : undefined;
      const checkout = await this.prepareWorktree(owner.taskId, check);
      if (openingLead && treeStart !== undefined) this.host.dispatchTiming.log("lead-checkout-ready", { taskId: openingLead.id, appointedAt: openingLead.createdAt,
        hasWorktree: !!checkout, elapsedMs: Math.round(performance.now() - treeStart) });
      if (checkout) {
        if (resumeFrom) throw new HostError("conflict", "已分配工作树的任务须在该目录开启 Studio 会话。");
        cwd ??= checkout.cwd;
      }
    }
    // A holder change archives all former sessions, including the only evidence of a manually allocated checkout.
    // Prefer the current holder's roots. Taking the Bot off leaves only archived roots until the person starts again.
    if (!cwd && original && !original.lead && !plane && workspace.id === original.workspaceId && (binding || (holderSwitch(this.store, original.id)?.generation ?? 1) > 1)) {
      const roots = this.store.listSessions({ taskId: original.id }).filter((s) => s.workspaceId === workspace.id && s.kind === "main" && !s.parentId);
      const live = roots.filter((s) => !s.archivedAt);
      const selected = live.length ? live : roots;
      cwd = directTaskCwd(this.store, original.id, workspace, selected);
      if (cwd) {
        if (resumeFrom) throw new HostError("conflict", "已分配工作树的任务须在该目录开启 Studio 会话。");
        directRoots = selected;
      }
    }
    if (binding && (!cwd || cwd === workspace.path || workspace.id !== binding.workspaceId || binding.cwd && binding.cwd !== cwd))
      throw new HostError("conflict", "机器人开发任务须继续使用原工作目录，请核对工作树。");
    check();
    // Scheduled starts and task-plan messages also pass through here. Only the Studio route
    // attests that the first message came from the person, never a field on the request body.
    const personalFirst = fromPerson && original && !plane && (original.leadMode === "local" ? !original.managerTaskId : !original.lead && !executor && !original.botId);
    if (todoMention && (!personalFirst || (purpose && purpose !== "work"))) throw new HostError("bad_request", "当前会话不能代为派发机器人请求。");
    // A system-created lead can outlive its temporary start reservation before the provider is ready.
    // Send via the registered read-only session so late delivery checks its current role, not the expired reservation.
    const deferredFirst = original?.leadMode === "local" || !!owner.delegatedBy || personalFirst || !!commitResume || purpose === "inquiry" || purpose === "reopen" || images.length > 0;
    const firstMessagePurpose = input.text?.trim() || images.length ? purpose ?? "work" : undefined;
    const stopTiming = openingLead && firstMessagePurpose === "work" ? this.host.dispatchTiming.expectFirstWork({ kind: "lead", taskId: openingLead.id }) : undefined;
    const first = !input.text || deferredFirst ? {} : collaboration && !fromPerson
      ? { ...prepareCommunication(input.text, collaboration), skillText: input.text } : { text: input.text };
    const session = await this.wrap(() => this.runtime.startSession({ ...owner, profileId: input.profileId, workspace, cwd, ...first, options, resumeFrom, commitResume, firstMessagePurpose, beforeDispatch: check, confirmedEarly })).catch((error: unknown) => {
      stopTiming?.();
      throw error;
    });
    // The first turn can request plan review or finish before session_start returns.
    const delegatedBy = owner.delegatedBy;
    if (delegatedBy) {
      this.store.transaction(() => {
        this.store.setSessionStartedBy(session.id, delegatedBy.id, delegatedBy.report);
        onPeerCreated?.(session.id);
      });
    }
    if (todoMention) await todoMention(session.id, images, check);
    else if (deferredFirst && firstMessagePurpose) await this.sendFirstMessage({ sessionId: session.id, text: input.text ?? "", images, ...(personalFirst ? { fromPerson: true, desktopInput: true } : {}), ...(collaboration ? { collaboration } : {}), purpose: firstMessagePurpose, beforeDispatch: check, confirmedEarly });
    // The owner's updatedAt moves with its sessions so the board can sort by activity.
    if (session.taskId) this.publish({ type: "task.upserted", task: this.store.updateTask(session.taskId, {}) });
    else if (owner.topicId) this.publish({ type: "topic.upserted", topic: this.store.updateTopic(owner.topicId, {}) });
    return session;
  }

  /** 接续已有会话 (2026-11-05): Claude sessions started outside Studio that a new task can go on from. */
  outsideSessions(): Promise<OutsideSessionList> {
    return this.wrap(() => this.runtime.outsideSessions?.() ?? Promise.resolve({ sessions: [], unavailable: "这个 Studio 没有 Claude" }));
  }

  async outsidePreview(ref: string): Promise<OutsideSessionPreview> {
    const preview = await this.wrap(() => this.runtime.outsidePreview?.(ref) ?? Promise.resolve(null));
    if (!preview) throw new HostError("not_found", "找不到这个会话的对话记录");
    return preview;
  }

  executionSetting(id: Id): TaskExecutionView {
    return taskExecutionView(this.store, id);
  }

  updateExecutionSetting(id: Id, update: TaskExecutionUpdate): { view: TaskExecutionView; tightenedTaskIds: Id[] } {
    const task = this.requireTask(id);
    const before = effectiveTaskExecution(this.store, id).mode;
    this.host.transaction(() => {
      const saved = saveTaskExecutionSetting(this.store, task, update, true);
      for (const memberId of taskSubtreeIds(this.store, id)) {
        const row = this.store.getTask(memberId);
        if (row?.lead && (saved.mode === "read-only" || saved.mode === "standard" && before === "full")) {
          for (const item of expireLeadPatches(this.store, memberId)) this.publish({ type: "item.updated", item });
        }
        if (row) this.publish({ type: "task.upserted", task: this.store.updateTask(memberId, {}) });
      }
    });
    const after = effectiveTaskExecution(this.store, id).mode;
    const tightenedTaskIds = after === "read-only" || (after === "standard" && before !== "read-only" && before !== "standard")
      ? taskSubtreeIds(this.store, id) : [];
    return { view: taskExecutionView(this.store, id), tightenedTaskIds };
  }

  /** 接续已有会话 (2026-11-05): the outside Claude session a new one goes on from, checked; undefined when none. */
  private resumeFrom(input: NewSessionInput): string | undefined {
    if (input.resumeFrom === undefined || input.resumeFrom === null) return undefined;
    if (typeof input.resumeFrom !== "string" || !/^[0-9a-f-]{36}$/i.test(input.resumeFrom)) throw new HostError("bad_request", "resumeFrom must be a Claude session id");
    if (this.requireProfile(input.profileId).runtime !== "claude") throw new HostError("bad_request", "接续已有会话只能用 Claude");
    return input.resumeFrom;
  }
}

/** A filed task's first sentence, checked: text, at most TASK_FIRST_MESSAGE_MAX; "" when none. */
function firstMessageOf(v: unknown): string {
  if (v === undefined || v === null) return "";
  if (typeof v !== "string") throw new HostError("bad_request", "firstMessage must be text");
  const text = v.trim();
  if (text.length > TASK_FIRST_MESSAGE_MAX) throw new HostError("bad_request", `a first message is limited to ${TASK_FIRST_MESSAGE_MAX} characters`);
  return text;
}

/** Images can accompany a filed task's first sentence without widening Task's persisted string field. */
function firstMessageInput(value: unknown): { text: string; attachments: Id[] } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { text: firstMessageOf(value), attachments: [] };
  const input = value as { text?: unknown; attachments?: unknown };
  if (typeof input.text !== "string" || !Array.isArray(input.attachments) || input.attachments.some((id) => typeof id !== "string")) {
    throw new HostError("bad_request", "firstMessage must be text or a text-and-attachments object");
  }
  return { text: firstMessageOf(input.text), attachments: input.attachments as Id[] };
}
