import { CONTACT_KEY, contactFromLead, personalChatContact, rememberContact } from "../../store/responsibility.js";
import { readTaskExecutionRecord, saveTaskExecutionSetting } from "../../store/execution-policy.js";
import { registerBotDelivery } from "../checkout/bot-delivery-state.js";
import { PendingWork } from "../../core/lifecycle.js";
import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { promisify } from "node:util";
import { activeWorkSession, managementRoot, checkingDelivery, reopenedCompletion, type ModelPrefs, type TaskWorktreeTarget } from "@amo-studio/protocol";
import { botWorkLoads, independentBotReview, inTurn, isCommon, readOnlyBotPermission, supportsLeadRuntime, topicWorkspaceIds, type BotInput, type BotLeadConfigSnapshot, type BotLeadHandoffBlocker, type BotLeadOperationReceipt, type BotLeadOperationView, type BotLeadSource, type BotLeadTaskState, type BotLeadTaskView, type BotLeadTerm, type BotLeadTermRef, type BotTopicProposal, type Id, type Session, type SessionOptions, type Task, type TaskHolderView, TASK_PLAN_EXECUTION_PERMISSIONS } from "@amo-studio/protocol";
import { activeManagementTerm, appointmentRequired, assertManagementSession, assertDistinctLeadChain, GROUP_WORK_INPUT, hasLeadAppointment, isLocalLeadSession, leadBotUnavailable, leadScopeIssue } from "../../core/bot-lead-access.js";
import { DispatchQueue } from "../../core/dispatch-queue.js";
import { Feature } from "../../core/feature.js";
import { leadRequestMessage } from "../../core/lead-request.js";
import { applyModelPrefs, fillDefaults, readModelPrefs } from "../../core/model-prefs.js";
import { HostError, boundedText, handoffReference, textPreview } from "../../core/shared.js";
import type { SessionRuntimeApi } from "../../runtime/runtime.js";
import { BotLeadStore, botRequestSourceKey, botWorkerOperationId, leadFingerprint, leadSessionShape, leadTermSummary, matchesLeadTerm, type LeadDelivery, type LeadOperation, type LeadUpgrade } from "../../store/bot-leads.js";
import { readRoutingConfig, ROUTING_CONFIG_KEY } from "../config/routing.js";
import { isOrderWorker } from "../../store/work-order-identity.js";
import { activeRootOrder, transferRootOrder, workOrder } from "../../store/work-order.js";
import { sharedDispatchGuidance } from "../../guidance/work-order.js";
import { taskDispatchRoute } from "../../store/task-dispatch-route.js";
import { CODEX_PROMOTED_THREAD_PREFIX } from "../../store/kv-keys.js";
import { newId } from "../../store/store.js";
import { botsEnabled, isBotTask, taskExecutor } from "../botdata/data.js";
import { appointmentInput, controlInput, stopTreeInput, uiAppointmentInput } from "./input.js";
import { LegacyLeadTrees } from "./legacy.js";
import { HolderSwitches } from "./holder.js";
import { holderSwitch, retiredHolderSession } from "../../store/holder-switch.js";
import { taskExecutionNetworkAccess, taskExecutionPermission } from "../../store/task-execution-permission.js";
import { taskOwnership } from "../../store/task-ownership.js";
import { workspaceBotRefusal } from "../../store/workspace-bots.js";
import { findOverlappingPaths, normalizeOwnedPaths } from "../taskplans/ownership.js";
import type { LeadPromotionRecord, LocalPromotion } from "../tasks/lead-promotion.js";
import { assignmentIssue, matchedTerms, preferredMembers } from "../botdata/team-choice.js";
import { experienceMatches, mayReadProject } from "../botdata/experience.js";
import { resolveProjectBranch, switchProjectBranch } from "../checkout/fork-worktree.js";

const git = promisify(execFile);
const deliveryId = (operationId?: string) => newId(operationId?.startsWith("group:") ? GROUP_WORK_INPUT : "lead-input");

// Appointments are synchronous transactions. Freeze only the relevant preferences until we can check the CLI catalog.
type AppointmentSnapshot = BotLeadConfigSnapshot & { pendingDefaults?: Pick<ModelPrefs, "model" | "effort" | "fast" | "hidden" | "order"> };

export class BotLeadsFeature extends Feature<"attachments" | "bots" | "canvases" | "sessions" | "tasks" | "topics" | "taskPlans"> {
  openingRoleCard?: (task: Task, term: BotLeadTerm) => string;
  orderResume?: (session: Session) => { messageId: Id; text: string } | undefined;
  private get records(): BotLeadStore { return new BotLeadStore(this.store); }
  private get legacy(): LegacyLeadTrees { return new LegacyLeadTrees(this.host); }
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;
  private readonly starts = new DispatchQueue();
  private readonly operations = new PendingWork();
  private readonly retrying = new Set<Id>();
  private readonly availability = new Map<Id, string>();
  private readonly handoffAvailability = new Map<Id, string>();
  /** 换持卡人 on execution cards (Bot 持卡 step 2): shares this feature's idle check, handoff text and recovery loop. */
  readonly holders = new HolderSwitches(this.host, {
    stopped: () => this.stopped,
    activeTerm: id => {
      const term = this.currentTerm(id);
      return term?.state === "active" && term.sessionId && (term.runState === "running" || term.runState === "idle") &&
        !this.f.sessions.inbox.isPaused(term.sessionId) ? term.termId : undefined;
    },
    blockers: (taskId) => this.blockers(taskId, true, true),
    handoff: (task, sessions, summary) => this.handoff(task, sessions, summary),
    records: (task, sessions, text, heading) => this.handoffRecords(task, sessions, text, heading),
    schedule: () => this.schedule(),
  });

  currentTerm(taskId: Id): BotLeadTerm | null {
    return this.records.currentTerm(taskId);
  }

  assertManagementSession(sessionId: Id, expectedTerm?: BotLeadTermRef): BotLeadTerm {
    const term = assertManagementSession(this.store, sessionId, expectedTerm);
    const reason = this.unavailable(term);
    if (reason) throw new HostError("read_only", reason);
    if (this.f.sessions.inbox.isPaused(sessionId)) throw new HostError("read_only", "主控会话已停止，请从主控卡恢复。");
    return term;
  }

  taskView(taskId: Id): BotLeadTaskView {
    const task = this.requireTask(taskId);
    const terms = task.lead ? this.records.terms(taskId).map(leadTermSummary) : [];
    return { taskId, topicId: task.topicId, state: this.state(task, this.currentTerm(taskId), this.records.pendingUpgrade(taskId)), ...(terms.length ? { terms } : {}) };
  }

  repairLegacyTrees(): void { this.legacy.repair(); }

  handoffText(session: Session, handoffId: Id): string | undefined {
    if (!session.taskId) return undefined;
    const term = this.currentTerm(session.taskId);
    if (term?.sessionId === session.id) {
      if (term.termId === handoffId) return term.handoff;
      const op = this.records.operation(handoffId);
      if (op?.taskId === session.taskId && op.delivery?.term.termId === term.termId) return op.delivery.sourceText;
    }
    const promotion = this.f.tasks.leadPromotion.status(session.taskId);
    if (promotion?.local?.messageId === handoffId && promotion.sessionId === session.id) return promotion.local.handoff ?? promotion.summary;
    return undefined;
  }
  legacyIssues() { return this.legacy.issues(); }

  appointPlannedLead(task: Task, botId: Id, planId: Id, taskKey: string, run: boolean): void {
    this.project(task.workspaceId);
    const source = { kind: "task-plan", planId, taskKey } as const;
    const operationId = `plan-appointment:${planId}:${taskKey}`;
    const snapshot = this.botSnapshot(botId);
    this.records.beginOperation(operationId, leadFingerprint(source));
    const text = this.f.taskPlans.startInstruction(task);
    const term = this.install(task.id, botId, snapshot, source, text, operationId);
    if (!run) this.records.setRunState(term.termId, "paused", "分工已放进待办，等待手动启动主控。");
    this.records.finishOperation(operationId, { action: "create", operationId, taskId: task.id, topicId: task.topicId, state: this.taskView(task.id).state! },
      undefined, { term, messageId: deliveryId(), text, purpose: "work" });
    this.changed(task.id);
    this.schedule();
  }

  bindLegacy(rootId: Id, raw: unknown): BotLeadTaskView[] {
    this.host.assertPlatformAvailable(rootId);
    const { operationId: rawId, bindings } = (raw ?? {}) as { operationId?: unknown; bindings?: unknown };
    const operationId = boundedText(rawId, "operationId", 200);
    if (!Array.isArray(bindings) || !bindings.length || bindings.length > 200) throw new HostError("bad_request", "请选择要绑定的旧主控及机器人。");
    const input = bindings.map((item) => {
      if (!item || item.expectedTerm !== null) throw new HostError("bad_request", "旧主控绑定必须使用空的预期任期。");
      return { taskId: boundedText(item.taskId, "taskId", 200), botId: boundedText(item.botId, "botId", 200) };
    });
    const choices = new Map(input.map(({ taskId, botId }) => [taskId, botId]));
    if (choices.size !== input.length) throw new HostError("bad_request", "每个主控只允许选择一位机器人。");
    const archived: Session[] = [];
    const views = this.host.transaction(() => {
      const prior = this.records.beginOperation(operationId, leadFingerprint({ rootId, input }));
      if (Array.isArray(prior.control)) return prior.control;
      const members = this.legacy.members(rootId);
      for (const member of members) this.assertScope(member, false);
      const eligible = members.filter((task) => task.lead && task.leadMode !== "local" && task.column !== "done" && !this.currentTerm(task.id));
      if (!eligible.length || eligible.some((task) => !choices.has(task.id)) || choices.size !== eligible.length) throw new HostError("conflict", "请刷新并为本树每个待绑定的总主控和中控选择机器人。");
      const root = members[0]!;
      this.f.topics.ensureLeadTopic(rootId, root.topicId ? undefined : this.legacy.title(root));
      const results: BotLeadTaskView[] = [];
      for (const oldTask of eligible) {
        const task = this.requireTask(oldTask.id);
        const botId = choices.get(task.id)!;
        if (this.f.tasks.hasStartingSession(task.id) || this.blockers(task.id, true).length) throw new HostError("conflict", `「${task.title}」仍有回合、审批或待送消息，请先在原会话处理。`);
        this.project(task.workspaceId);
        const snapshot = this.botSnapshot(botId);
        const launchId = newId("legacy-lead-launch");
        const sessions = this.store.listSessions({ taskId: task.id }).filter((session) => !session.archivedAt);
        const summary = this.f.tasks.leadPromotion.status(task.id)?.summary || this.f.taskPlans.legacyLeadStartText(task.id) || this.f.taskPlans.startInstruction(task);
        const text = this.handoffRecords(task, sessions, summary);
        this.records.beginOperation(launchId, leadFingerprint({ operationId, taskId: task.id }));
        const term = this.install(task.id, botId, snapshot, { kind: "legacy-binding" }, text, launchId);
        for (const session of sessions.filter((s) => !s.parentId)) archived.push(...this.store.archiveSubtree(session.id));
        this.f.tasks.leadPromotion.completeLegacyBinding(task.id);
        const view = this.taskView(task.id);
        this.records.finishOperation(launchId, { action: "upgrade", operationId: launchId, taskId: task.id, topicId: task.topicId, state: view.state! },
          undefined, { term, messageId: deliveryId(), text: handoffReference(text, term.termId), purpose: "work" });
        this.changed(task.id);
        results.push(view);
      }
      for (const session of archived) this.publish({ type: "session.upserted", session });
      this.records.finishControl(operationId, rootId, results);
      return results;
    });
    if (archived.length) void this.runtime.finishArchive?.(archived).catch((error: unknown) => this.log(`lead archive: ${String(error)}`));
    this.schedule();
    return views;
  }

  projectTasks(tasks: Task[]): Task[] {
    const terms = new Map(this.records.currentTerms().map((term) => [term.taskId, term]));
    const upgrades = new Map(this.records.upgrades().map((entry) => [entry.taskId, entry]));
    const promotions = this.f.tasks.leadPromotion.records();
    return tasks.map((task) => this.projectTask(task, terms.get(task.id) ?? null, upgrades.get(task.id) ?? null, promotions[task.id] ?? null));
  }

  projectTask(task: Task, term = this.currentTerm(task.id), upgrade = this.records.pendingUpgrade(task.id), promotion = this.f.tasks.leadPromotion.status(task.id)): Task {
    if (!task.remote && !task.managerTaskId && !task.archivedAt && this.store.cachedKv(CONTACT_KEY + task.id)) task = { ...task, responsibilityLinked: true };
    if (promotion?.local && !term && !upgrade && !task.archivedAt && !task.remote) {
      const { state, local, sourceSessionId } = promotion;
      const id = local.messageId;
      if (!task.lead && (state === "confirming" || state === "pending")) {
        task = { ...task, leadChange: { id, sessionId: sourceSessionId, state, evidence: local.proof?.excerpt ?? local.proof?.evidence } };
      } else if (task.leadMode === "local" && local.previous && (state === "done" || state === "failed")) {
        task = { ...task, leadChange: { id, sessionId: promotion.sessionId ?? sourceSessionId, state: "done" } };
      }
    }
    const policy = this.f.tasks.deliveryMode(task, term);
    const latest = policy && (task.column === "review" || task.column === "done") ? this.f.tasks.latestDelivery(task.id) : undefined;
    if (policy) {
      task = { ...task, finalDelivery: { mode: policy.mode,
        ...(latest?.state === "delivered" ? { delivered: true, deliveredId: latest.id } : {}),
        ...(latest?.state === "delivered" && latest.botDelivery?.status==="pending" && {adoptionPending:true}),
        ...(latest?.state === "delivered" && latest.recognizedAt && {recognizedAt:latest.recognizedAt}),
        ...(latest?.state === "submitted" && !latest.managerTaskId && task.column === "review" ? checkingDelivery(latest) ? { checking: true as const } : { pendingId: latest.id } : {}),
        ...(latest && task.column === "review" && reopenedCompletion(latest) ? { reopenedId: latest.id } : {}),
        ...(latest?.state === "manual" || (task.lead && task.column === "done" && !latest) ? { manual: true } : {}) } };
    }
    if ((independentBotReview(task) || task.personalReview) && task.column === "review" && !task.archivedAt && !checkingDelivery(latest)) {
      const result = latest ?? this.f.tasks.latestDelivery(task.id);
      if (result?.state === "submitted" && !result.managerTaskId) return { ...task, commissionedReview: { resultId: result.id, sessionId: result.sessionId } };
    }
    const state = this.state(task, term, upgrade, promotion);
    return state ? { ...task, botLead: state } : task;
  }

  term(taskId: Id, termId: Id): BotLeadTerm {
    const term = this.records.term(termId);
    if (!term || term.taskId !== taskId) throw new HostError("not_found", "找不到该任务的这个任期。");
    return term.endedAt ? term : this.visibleTerm(term);
  }

  operation(id: Id): BotLeadOperationView {
    const entry = this.records.operation(id);
    if (!entry?.receipt) {
      const prefix = botWorkerOperationId("");
      const legacy = id.startsWith(prefix) ? this.records.requestAcceptance(id.slice(prefix.length)) : null;
      if (legacy?.action === "worker" && legacy.operationId === id) return { receipt: legacy };
      throw new HostError("not_found", "找不到已受理的操作。");
    }
    const delivery = entry.delivery ?? this.records.operation(entry.receipt.operationId)?.delivery;
    return { receipt: entry.receipt, ...(delivery ? { delivery: this.deliveryState(delivery) } : {}) };
  }

  requestUpgrade(sessionId: Id, rawSummary: unknown, rawTopicTitle?: unknown, rawRoutingGroup?: unknown, proof?: LocalPromotion["local"]["proof"]) {
    this.host.assertPlatformAvailable(null, sessionId);
    const source = this.requireSession(sessionId);
    if (!source.taskId || source.kind !== "main" || source.parentId || source.archivedAt || source.writer !== "workbench") {
      throw new HostError("bad_request", "请从任务当前的工作台主会话提交主控升级申请。");
    }
    const task = this.requireTask(source.taskId);
    this.assertUpgradeTask(task, true);
    if (this.records.pendingUpgrade(task.id)) throw new HostError("conflict", "该任务已有机器人交接，请先处理原交接。");
    const reply = { taskId: task.id, state: "pending", message: source.runtime === "codex"
      ? "已登记主控升级。请完成当前回合，Host 验证原 Codex 线程已切为只读后，会在同一会话接续。"
      : "已登记主控升级。请完成当前回合，Host 会在原工作安定后启动只读主控会话。" };
    const confirmation = { taskId: task.id, state: "confirming", message: "已在任务页请求本人确认。当前仍为执行，请结束本轮，不要重复申请。" };
    const prior = this.f.tasks.leadPromotion.status(task.id);
    if (prior?.local && (this.f.tasks.leadPromotion.pendingLocal(task.id) || (proof && prior.local.proof?.itemId === proof.itemId))) {
      if (prior.sourceSessionId !== sessionId || prior.local.proof?.itemId !== proof?.itemId) throw new HostError("conflict", "已有另一条主控交接申请，请先处理。");
      if (prior.state === "confirming") return confirmation;
      if (prior.state === "cancelled") throw new HostError("conflict", "本人已取消本次升级，请勿重复申请。");
      if (prior.state !== "failed") return reply;
    }
    this.assertLocalUpgradeProfile(source);
    const summary = boundedText(rawSummary, "交接摘要", 20_000);
    const topicTitle = this.f.topics.leadTopicTitle(task.id, rawTopicTitle);
    const routingConfig = readRoutingConfig(this.store.getKv(ROUTING_CONFIG_KEY)?.value);
    const explicitGroup = typeof rawRoutingGroup === "string" && rawRoutingGroup.trim()
      ? routingConfig.groups.find((g) => g.id === rawRoutingGroup.trim() || g.name.toLowerCase() === rawRoutingGroup.trim().toLowerCase())
      : undefined;
    if (typeof rawRoutingGroup === "string" && rawRoutingGroup.trim() && !explicitGroup) {
      const names = routingConfig.groups.map((g) => g.name).join("、");
      throw new HostError("bad_request", names ? `未找到派工组「${rawRoutingGroup.trim()}」，可选：${names}` : `未找到派工组「${rawRoutingGroup.trim()}」`);
    }
    const chosenGroupId = explicitGroup?.id ?? task.routingGroupId ?? routingConfig.defaultGroupId ?? null;
    const request: LocalPromotion = { taskId: task.id, sourceSessionId: source.id, summary, ...(topicTitle ? { topicTitle } : {}), oldSessionIds: [], state: proof?.confirm ? "confirming" : "pending",
      local: { workspaceId: task.workspaceId, topicId: task.topicId, managerTaskId: task.managerTaskId ?? null, messageId: newId("lead-handoff"), proof, routingGroupId: chosenGroupId } };
    this.host.transaction(() => {
      this.f.tasks.leadPromotion.save(request);
      this.publish({ type: "task.upserted", task });
      this.localUpgradeNotice(source.id, proof?.confirm ? "请在任务页确认是否将本任务转为只读主控。" : reply.message);
    });
    if (proof?.confirm) return confirmation;
    this.schedule();
    return reply;
  }

  private checkLocalRequest(entry: LocalPromotion): void {
    const source = this.requireSession(entry.sourceSessionId);
    const proof = entry.local.proof;
    if (source.taskId !== entry.taskId || source.kind !== "main" || source.parentId || source.archivedAt || source.writer !== "workbench" ||
        source.workspaceId !== entry.local.workspaceId || this.records.pendingUpgrade(entry.taskId)) {
      throw new HostError("conflict", "原执行会话或任务归属已变化，请重新申请。");
    }
    if (proof) {
      const current = leadRequestMessage(this.store, source.id);
      if (current.id !== proof.itemId || proof.revision && proof.revision !== current.revision || !current.text.includes(proof.evidence)) throw new HostError("conflict", "已有新消息，原升级申请已失效。");
    }
  }

  changeLocalLead(taskId: Id, body: unknown) {
    this.host.assertPlatformAvailable(taskId);
    const entry = this.f.tasks.leadPromotion.status(taskId);
    if (!body || typeof body !== "object" || !("id" in body) || !("action" in body) || !entry?.local || entry.local.messageId !== body.id) {
      throw new HostError("conflict", "主控升级记录已变化，请刷新任务。");
    }
    const task = this.requireTask(taskId);
    const local = { ...entry, local: entry.local };
    const sessionId = entry.sourceSessionId;
    if (body.action === "undo" && (entry.state === "done" || entry.state === "failed")) {
      this.undoLocalLead(task, local);
      return { sessionId };
    }
    if (body.action === "cancel" && (entry.state === "confirming" || entry.state === "pending")) {
      this.f.tasks.leadPromotion.save({ ...entry, state: "cancelled" });
      this.publish({ type: "task.upserted", task });
      this.localUpgradeNotice(sessionId, "已取消升级，继续以执行身份工作。");
      return { sessionId };
    }
    if (body.action !== "confirm" || entry.state !== "confirming" || !entry.local.proof) throw new HostError("conflict", "该申请已处理或正在交接。");
    this.checkUpgrade(task, entry.topicTitle, true);
    this.checkHandoffScope(task, entry.local);
    this.checkLocalRequest(local);
    this.assertLocalUpgradeProfile(this.requireSession(sessionId));
    this.f.tasks.leadPromotion.save({ ...entry, state: "pending" });
    this.publish({ type: "task.upserted", task });
    this.localUpgradeNotice(sessionId, "已确认升级，等待当前工作结束。");
    this.schedule();
    return { sessionId };
  }

  private undoLocalLead(task: Task, entry: LocalPromotion): void {
    const previous = entry.local.previous;
    this.assertScope(task);
    this.checkHandoffScope(task, entry.local);
    if (!previous || !task.lead || task.leadMode !== "local" || this.currentTerm(task.id) || this.records.pendingUpgrade(task.id) ||
        task.column === "review" || task.column === "done") throw new HostError("conflict", "当前主控已变更或进入交付流程，不能撤销这次升级。");
    if (this.store.listTasks().some(child => child.managerTaskId === task.id) ||
        this.store.listTaskPlans().some(plan => plan.fromTaskId === task.id && plan.state === "open")) {
      throw new HostError("conflict", "请先转交下级任务并处理待确认的派工，再撤销升级。");
    }
    if (this.f.tasks.hasStartingSession(task.id) || this.blockers(task.id).length) {
      throw new HostError("conflict", "请等主控空闲，处理待发消息、审批或后台命令后再撤销。");
    }
    const source = this.requireSession(entry.sourceSessionId);
    const retained = entry.sessionId === source.id;
    const archivedIds = new Set(entry.oldSessionIds);
    const sessions = this.store.listSessions({ taskId: task.id });
    if (source.taskId !== task.id || source.runtimeRef !== previous.runtimeRef || source.workspaceId !== task.workspaceId ||
        (retained ? source.archivedAt || source.writer !== "workbench" || this.store.getKv(CODEX_PROMOTED_THREAD_PREFIX + source.id)?.value !== source.runtimeRef
          : !archivedIds.has(source.id)) ||
        entry.oldSessionIds.some(id => !sessions.some(s => s.id === id && s.archivedAt && s.writer === "archived")) ||
        sessions.some(s => !s.archivedAt && s.id !== entry.sessionId)) {
      throw new HostError("conflict", "交接后的会话或归属已变化，无法安全恢复原会话。");
    }
    const archived = this.host.transaction(() => {
      const archived = !retained && entry.sessionId ? this.store.archiveSubtree(entry.sessionId) : [];
      const restored = this.store.restoreSessions(archivedIds);
      if (retained) {
        // 保留原地升级标记，Codex 下次发送前据此强制重新加载执行权限和工具。
        restored.push(this.store.updateSession(source.id, { options: { ...source.options, permission: previous.permission } }));
      }
      const routingGroupId = (task.routingGroupId ?? null) === entry.local.routingGroupId ? previous.routingGroupId : task.routingGroupId;
      const updated = this.store.updateTask(task.id, { lead: false, routingGroupId });
      this.f.tasks.leadPromotion.save({ ...entry, state: "cancelled" });
      this.publish({ type: "task.upserted", task: updated });
      for (const session of [...archived, ...restored]) this.publish({ type: "session.upserted", session });
      this.localUpgradeNotice(source.id, "已撤销主控升级，恢复原执行会话。专题和交接记录已保留。");
      return archived;
    });
    if (archived.length) void this.runtime.finishArchive?.(archived).catch((error: unknown) => this.log(`undo lead archive: ${String(error)}`));
  }

  async appointFromUi(raw: unknown): Promise<BotLeadOperationReceipt> {
    const input = uiAppointmentInput(raw);
    if (input.source.kind === "bot-proposal") throw new HostError("bad_request", "开专题提案请在 Bot 聊天的提案卡片上点「同意，开专题」。");
    if (input.intent !== "create") return this.appoint(input);
    // A retry still owns its receipt after the project or its branch disappears.
    const accepted = () => this.records.operation(input.operationId)?.receipt ||
      (input.sourceUse !== "new-goal" && this.acceptance(input.source, this.source(input.source).key));
    if (accepted()) return this.appoint(input);
    const workspace = this.project(input.workspaceId);
    let registerTree: (rootId: Id) => void;
    try {
      const base = input.startBranch ? await resolveProjectBranch(workspace.path, input.startBranch) : undefined;
      registerTree = await this.f.taskPlans.worktrees.planLocalLead(workspace, input.useWorktree, base);
      if (input.startBranch && await resolveProjectBranch(workspace.path, input.startBranch) !== base)
        throw new HostError("conflict", "预检期间起始分支已变化，请重新选择。");
      if (this.host.stopping || this.project(input.workspaceId).path !== workspace.path)
        throw new HostError("conflict", "工作台正在关闭或项目已变化，请重新核对。");
    } catch (error) {
      if (accepted()) return this.appoint(input);
      throw error;
    }
    return this.appoint(input, undefined, registerTree);
  }

  /**
   * 「同意，开专题」/「不用了」 on a Bot's 开专题提案 (Bot 持卡 step 7, 2026-12-11). Agreeing builds the topic and the lead card
   * from the stored proposal only, with the proposing Bot as root lead (read-only, its own model, as every Bot lead). One
   * operation per proposal: a second click, or a retry after a failure between the build and the record, returns the same topic.
   */
  settleTopicProposal(botId: Id, proposalId: Id, action: string): BotTopicProposal {
    this.f.bots.bot(botId);
    const proposals = this.f.bots.topicProposals;
    if (action === "decline") return proposals.decline(botId, proposalId);
    if (action !== "accept") throw new HostError("not_found", "没有这个操作。");
    const proposal = proposals.get(botId, proposalId);
    if (proposal.status === "accepted") return proposal;
    const operationId = `bot-proposal-${proposal.id}`;
    if (!this.records.operation(operationId)?.receipt) {
      proposals.assertOpen(proposal);
      this.f.bots.work.assertProject(botId, proposal.workspaceId);
    }
    const receipt = this.appoint({ operationId, source: { kind: "bot-proposal", proposalId: proposal.id }, intent: "create", botId, workspaceId: proposal.workspaceId,
      title: proposal.topicTitle, description: proposal.goal, topic: { topicTitle: proposal.topicTitle }, useWorktree: proposal.useWorktree });
    if (!receipt.topicId) throw new HostError("conflict", "专题还没建好，请稍后再试。");
    return proposals.accepted(botId, proposal.id, { taskId: receipt.taskId, topicId: receipt.topicId });
  }

  appoint(raw: unknown, planeJobId?: Id, registerTree?: (rootId: Id) => void): BotLeadOperationReceipt {
    const input = appointmentInput(raw);
    if (input.intent !== "create") this.host.assertPlatformAvailable(input.taskId);
    const provenance: BotLeadSource = planeJobId ? { kind: "plane", jobId: planeJobId } : input.source;
    const { operationId } = input;
    const fingerprint = leadFingerprint(input);
    const previous = this.records.operation(operationId);
    if (previous && previous.fingerprint !== fingerprint) this.records.beginOperation(operationId, fingerprint);
    if (previous?.receipt) return previous.receipt;
    const source = this.source(input.source);
    const initial = input.intent !== "create" || input.sourceUse !== "new-goal";
    const first = initial ? this.acceptance(input.source, source.key) : null;
    if (first) return this.rememberReceipt(operationId, fingerprint, first);
    if (source.session?.archivedAt) throw new HostError("read_only", "这条消息的来源会话已归档，可打开原承接记录或手动建立新目标。");

    if (input.intent === "continue") {
      const task = this.requireTask(input.taskId);
      const term = this.expected(task.id, input.expectedTerm);
      if (term.state !== "active") this.stale(task.id);
      this.assertScope(task);
      if ((task.column === "done" || task.column === "review") && input.purpose !== "reopen") throw new HostError("conflict", "请明确选择重新开工或新建独立目标。");
      const duplicate = source.key && this.records.continuation(source.key, task.topicId!);
      if (duplicate) return this.rememberReceipt(operationId, fingerprint, duplicate);
      const receipt = this.host.transaction(() => {
        this.records.beginOperation(operationId, fingerprint);
        const result: BotLeadOperationReceipt = { operationId, action: "continue", taskId: task.id, topicId: task.topicId, state: this.state(task, term, null)! };
        const reference = source.material && handoffReference(source.material, operationId);
        this.records.finishOperation(operationId, result, undefined, { term, messageId: deliveryId(operationId),
          text: [`【追加工作】\n${input.text}`, reference].filter(Boolean).join("\n\n"), purpose: input.purpose, ...(reference !== source.material ? { sourceText: source.material } : {}) });
        if (source.key) {
          this.records.claimContinuation(source.key, task.topicId!, operationId);
          if (initial) this.records.claimAcceptance(source.key, operationId);
        }
        this.publish({ type: "bots.changed" });
        return result;
      });
      this.schedule(true);
      return receipt;
    }

    if (input.intent === "upgrade") {
      const task = this.requireTask(input.taskId);
      this.checkUpgrade(task, input.topicTitle);
      if (source.session?.taskId && source.session.taskId !== task.id) throw new HostError("bad_request", "这条用户消息不属于要升级的任务。");
      if (this.records.pendingUpgrade(task.id) || this.f.tasks.leadPromotion.pendingLocal(task.id)) throw new HostError("conflict", "该任务已有带队交接，请先处理原交接。");
      const { botId, snapshot } = this.prepareBot(input, fingerprint, task.workspaceId);
      assertDistinctLeadChain(this.store, task, botId);
      const promotion = this.f.tasks.leadPromotion.status(task.id);
      const legacySummary = promotion?.local ? undefined : promotion?.summary;
      const upgrade: LeadUpgrade = { botId, snapshot, source: input.source, summary: [input.summary, legacySummary, source.material].filter(Boolean).join("\n\n"),
        topicTitle: input.topicTitle, topicId: task.topicId, managerTaskId: task.managerTaskId ?? null, workspaceId: task.workspaceId, ...(input.useWorktree === false ? { useWorktree: false as const } : {}) };
      const result: BotLeadOperationReceipt = { operationId, action: "upgrade", taskId: task.id, topicId: task.topicId,
        state: { kind: "pending-upgrade", operationId, botId, blockers: this.blockers(task.id) } };
      const receipt = this.host.transaction(() => {
        const replay = this.records.operation(operationId)?.receipt ?? this.acceptance(input.source, source.key);
        if (replay) return this.rememberReceipt(operationId, fingerprint, replay);
        if (this.records.pendingUpgrade(task.id)) throw new HostError("conflict", "该任务已有待处理的带队交接。");
        this.records.finishOperation(operationId, result, upgrade);
        if (source.key) this.records.claimAcceptance(source.key, operationId);
        this.changed(task.id);
        return result;
      });
      this.schedule(true);
      return receipt;
    }

    const workspace = this.project(input.workspaceId);
    if (input.startBranch && !registerTree) throw new HostError("bad_request", "起始分支尚未核对。");
    const firstMessageAttachments = input.firstMessageAttachments && this.f.attachments.messageImages(input.firstMessageAttachments).map((attachment) => attachment.id);
    const existing = input.topic.topicId ? this.requireLiveTopic(input.topic.topicId) : null;
    if (existing && !topicWorkspaceIds(existing, this.store.listTasks(), this.store.listWorkspaces()).includes(workspace.id)) {
      throw new HostError("conflict", "请选择该专题已授权的项目，或先把项目加入专题。");
    }
    const { botId, snapshot } = this.prepareBot(input, fingerprint, planeJobId ? undefined : workspace.id);
    const receipt = this.host.transaction(() => {
      const replay = this.records.operation(operationId)?.receipt ?? (initial ? this.acceptance(input.source, source.key) : null);
      if (replay) return this.rememberReceipt(operationId, fingerprint, replay);
      // Worktree planning can outlive the source chat. Resolve it at commit, even for a ticket with no quoted message.
      const chat = input.originChat;
      if (chat) {
        const bot = this.f.bots.bot(botId);
        const session = chat.sessionId === null ? undefined : this.store.getSession(chat.sessionId);
        if (planeJobId || chat.botId !== botId || bot.taskId && !this.f.bots.localPeerTask(bot.taskId) ||
            chat.sessionId !== null && (!session || session.archivedAt || session.writer !== "workbench" ||
              session.taskId !== bot.taskId || personalChatContact(this.store, session.id)?.id !== botId))
          throw new HostError("conflict", "来源聊天已不可用，请回到机器人的个人聊天重新创建任务。");
        this.f.bots.work.assertProject(botId, workspace.id);
        if (this.f.bots.work.sameTitleTasks(workspace.id, input.title).length)
          throw new HostError("conflict", "该项目已有同名任务。请回到原任务继续，或修改标题。");
      }
      const topic = existing ?? this.f.topics.createTopic({ title: input.topic.topicTitle, workspaceIds: [workspace.id] });
      const firstMessage = firstMessageAttachments?.length ? { text: input.firstMessage ?? input.description ?? input.title, attachments: firstMessageAttachments } : input.firstMessage;
      this.f.tasks.createTaskRecord({ title: input.title, description: input.description, ...(planeJobId ? {} : { firstMessage }), workspaceId: workspace.id, topicId: topic.id, lead: true, column: input.start === false ? "todo" : "doing" }, (task) => {
        const instruction = input.firstMessage ?? this.f.taskPlans.startInstruction(task);
        const handoff = [instruction, source.material].filter(Boolean).join("\n\n");
        const term = this.install(task.id, botId, snapshot, provenance, handoff, operationId);
        const entry = chat ? { kind: "bot" as const, id: botId, sessionId: chat.sessionId ?? undefined } : contactFromLead(this.store, provenance, botId, task);
        if (entry) rememberContact(this.store, task.id, entry);
        // Proposals are approved as filed. Older chat clients did not send a separate scope.
        const readOnly = source.readOnly ?? input.readOnly ?? !!chat;
        if (readOnly)
          saveTaskExecutionSetting(this.store, task, { choice: "read-only", includeChildren: true });
        if (chat?.sessionId) this.f.bots.work.recordManualLead(botId, chat.sessionId, task);
        // 总主控的共享执行树 (2026-12-02): the tree policy is recorded with the appointment; the lead's start builds it. Plane owns its own.
        if (!planeJobId) {
          if (registerTree) registerTree(task.id);
          // appointmentInput intentionally normalizes true for operation replay only.
          else if (!this.f.taskPlans.worktrees.startLeadTree(task.id, input.useWorktree !== false) && (raw as { useWorktree?: boolean }).useWorktree === true)
            throw new HostError("conflict", "项目没有可用的 Git 基准，未在原目录开工。");
          if (this.f.taskPlans.worktrees.hasLeadTree(task.id, task.workspaceId) && !readOnly && readTaskExecutionRecord(this.store, task.id)?.mode !== "read-only")
            registerBotDelivery(this.store, task.id);
        }
        if (input.start === false) this.records.setRunState(term.termId, "paused", "任务已放进待办，等待手动启动主控。");
        const result: BotLeadOperationReceipt = { operationId, action: "create", taskId: task.id, topicId: topic.id, state: this.state(task, this.currentTerm(task.id), null)! };
        const text = source.material ? `${instruction}\n\n${handoffReference(source.material, term.termId)}` : instruction;
        this.records.finishOperation(operationId, result, undefined, { term, messageId: deliveryId(operationId), text, purpose: "work",
          ...(firstMessageAttachments?.length ? { attachments: firstMessageAttachments } : {}),
          ...(input.useWorktree === false && input.startBranch ? { projectBranch: { workspaceId: workspace.id, name: input.startBranch } } : {}) });
        if (source.key && initial) this.records.claimAcceptance(source.key, operationId);
        this.publish({ type: "bot-lead.changed", taskId: task.id, topicId: task.topicId, state: result.state });
      });
      this.publish({ type: "bots.changed" });
      return this.records.operation(operationId)!.receipt!;
    });
    this.schedule(true);
    return receipt;
  }

  /** Stop only this management tree. A topic, a dependency or a previous appointment is not ownership. */
  async stopTree(taskId:Id,raw:unknown) {
    const expected=stopTreeInput(raw);
    const root=this.requireTask(taskId);
    this.assertScope(root);
    const term=this.expected(taskId,expected);
    if (root.managerTaskId || !root.lead || term.state!=="active" || term.source.kind==="plane")
      throw new HostError("conflict","请从当前本机总主控停止任务。");
    const tasks=this.store.listTasks(), byId=new Map(tasks.map(t=>[t.id,t]));
    const owned=tasks.filter(t=>managementRoot(id=>byId.get(id),t.id)?.id===taskId && t.column!=="done");
    if (!owned.some(task=>task.id===taskId)) throw new HostError("conflict","任务已经结束。");
    const ids=owned.map(t=>t.id);
    const sessions=this.store.sessionsForTasks(ids).filter(activeWorkSession);
    // Fence pending starts and queued messages before interrupting any runtime.
    this.host.transaction(()=>{
      for (const task of owned) {
        const current=task.lead && this.currentTerm(task.id);
        if (current && current.state==="active") {
          this.records.setRunState(current.termId,"paused","用户已停止本次任务及下辖工作。");
          this.changed(task.id);
        }
      }
      for (const session of sessions) this.f.sessions.inbox.pause(session.id);
    });
    const remaining=new Set<Id>();
    await Promise.all(sessions.map(async session=>{
      if (session.writer!=="workbench") {
        remaining.add(session.taskId!);
        return;
      }
      if (!inTurn(session.status) && session.status!=="awaiting-review" && !this.runtime.hasPendingDispatch?.(session.id) &&
          !this.f.sessions.inbox.isDispatching(session.id) && !session.wake?.loop && !session.wake?.limit && session.goal?.status!=="active") return;
      try { await this.f.sessions.interrupt(session.id); }
      catch { remaining.add(session.taskId!); }
    }));
    for (const id of ids) if (this.f.tasks.hasStartingSession(id)) remaining.add(id);
    for (const session of this.store.sessionsForTasks(ids).filter(activeWorkSession))
      if (inTurn(session.status) || session.status==="awaiting-review" || !this.f.sessions.inbox.isPaused(session.id) ||
          this.runtime.hasPendingDispatch?.(session.id) || this.f.sessions.inbox.isDispatching(session.id)) remaining.add(session.taskId!);
    return {paused:ids.filter(id=>!remaining.has(id)),remaining:[...remaining]};
  }

  control(taskId: Id, raw: unknown, planeJobId?: Id): BotLeadTaskView {
    this.host.assertPlatformAvailable(taskId);
    const input = controlInput(raw);
    const fingerprint = leadFingerprint({ ...input, taskId, planeJobId });
    const task = this.requireTask(taskId);
    let stop: Id | undefined;
    let resumeAction: BotLeadTaskView["resumeAction"];
    let retry: { sessionId: Id; messageId: Id; term: BotLeadTerm } | undefined;
    let archived: Session[] = [];
    const view = this.host.transaction(() => {
      const prior = this.records.beginOperation(input.operationId, fingerprint);
      if (prior.control && !Array.isArray(prior.control)) return prior.control;
      if (input.action === "cancel-handoff") {
        if (task.remote) throw new HostError("read_only", "请在原设备处理这项交接。");
        const pending = this.records.pendingUpgrade(taskId);
        if (!matchesLeadTerm(this.currentTerm(taskId), input.expectedTerm) || pending?.id !== input.handoffOperationId ||
            !matchesLeadTerm(pending.upgrade?.replaces ?? null, input.expectedTerm)) this.stale(taskId);
        this.records.setUpgrade(pending.id, null);
        this.records.releaseAcceptance(pending.id);
        this.handoffAvailability.delete(pending.id);
      } else {
        this.assertScope(task);
        const term = this.expected(task.id, input.expectedTerm);
        if (term.state !== "active") this.stale(task.id);
        if (input.action === "replace") {
          this.project(task.workspaceId);
          const jobId = planeJobId ?? activeRootOrder(this.store, task.id)?.id;
          const reopening = input.botId === term.botId && !!jobId;
          if (input.botId === term.botId && !reopening) throw new HostError("conflict", "请选择另一位机器人接任。");
          if (input.botId) assertDistinctLeadChain(this.store, task, input.botId);
          const { botId, snapshot } = this.prepareBot(input, fingerprint, reopening ? undefined : task.workspaceId);
          this.records.beginReplacement(input.operationId, taskId, { botId, snapshot, source: jobId ? { kind: "plane", jobId } : { kind: "manual" }, replaces: input.expectedTerm,
            summary: input.summary ?? (reopening ? "用户为当前工单重开主控会话。" : "用户更换负责机器人。"), topicId: task.topicId, managerTaskId: task.managerTaskId ?? null, workspaceId: task.workspaceId });
        } else if (input.action === "pause") {
          stop = term.sessionId ?? undefined;
          this.records.setRunState(term.termId, "paused", "用户已暂停主控。");
        } else {
          const reason = this.unavailable(term);
          if (reason) throw new HostError("read_only", reason);
          const stopped = term.sessionId && this.f.sessions.inbox.isPaused(term.sessionId);
          if (input.action === "resume" && term.runState !== "paused" && !stopped) throw new HostError("conflict", "主控当前没有暂停。");
          if (input.action === "retry-start" && term.runState !== "failed" && term.runState !== "needs-reconciliation") throw new HostError("conflict", "主控当前没有待重试的启动。");
          if (term.sessionId && this.f.sessions.isInterrupting(term.sessionId)) throw new HostError("conflict", "主控正在停止当前回合，请等停止后再恢复。");
          const candidateId = term.sessionId ?? this.records.launch(term.termId).sessionId;
          const candidate = candidateId && this.store.getSession(candidateId);
          const first = this.startupMessage(term);
          const canRetryFirst = first?.type === "user" && first.delivery === "unsent";
          if (candidate && leadSessionShape(this.store, candidate, term) && (candidate.status !== "error" || canRetryFirst)) {
            this.records.setRunState(term.termId, "starting");
            this.records.bindSession(term.termId, candidate.id);
            // Both the desktop event and the operation receipt project inbox pauses, even for an idle term.
            const inbox = this.f.sessions.inbox;
            inbox.resume(candidate.id);
            if (input.action === "resume" && term.source.kind === "plane") {
              // A pending user message takes precedence over a generic continuation, including one awaiting inbox insertion.
              const pending = inbox.held(candidate.id).length > 0 || inbox.isDispatching(candidate.id) ||
                this.records.deliveries(taskId).some(delivery => matchesLeadTerm(delivery.term, term));
              const next = !pending && !input.draftPending && this.orderResume?.(candidate);
              if (next) inbox.stageOrderResume(candidate, next);
              resumeAction = next ? "continue" : pending ? "queued" : "receive";
            }
            if (input.action === "retry-start" && canRetryFirst) retry = { sessionId: candidate.id, messageId: first.id, term };
          } else {
            if (candidate && candidate.taskId === task.id && !candidate.archivedAt) {
              archived = this.store.archiveSubtree(candidate.id);
              for (const session of archived) this.publish({ type: "session.upserted", session });
            }
            this.records.setRunState(term.termId, "pending");
          }
        }
      }
      this.changed(task.id);
      const result = this.taskView(task.id);
      if (resumeAction) result.resumeAction = resumeAction;
      this.records.finishControl(input.operationId, taskId, result);
      return result;
    });
    if (stop) void this.f.sessions.interrupt(stop).catch((error: unknown) => this.log(`lead pause: ${String(error)}`));
    if (retry) this.retryInitialDelivery(retry);
    if (archived.length) void this.runtime.finishArchive?.(archived).catch((error: unknown) => this.log(`lead archive: ${String(error)}`));
    this.schedule();
    return view;
  }

  watch(): void {
    this.host.observe((event) => {
      if (event.type === "topic.upserted" || event.type === "bots.changed" || event.type === "settings.updated" || event.type === "canvas.updated") this.schedule();
      else if (event.type === "task.upserted") this.schedule();
      else if (event.type === "session.upserted") this.scheduleForSession(event.session);
      else if ((event.type === "item.appended" || event.type === "item.updated") && ["user", "approval", "question", "background", "turn"].includes(event.item.type)) {
        const session = this.store.getSession(event.item.sessionId);
        if (session?.taskId && event.item.type === "user" && event.type === "item.appended") {
          const entry = this.f.tasks.leadPromotion.status(session.taskId);
          if (entry?.state === "confirming" && entry.sourceSessionId === session.id && entry.local?.proof && entry.local.proof.itemId !== event.item.id) {
            this.f.tasks.leadPromotion.save({ ...entry, state: "cancelled" });
            this.publish({ type: "task.upserted", task: this.requireTask(session.taskId) });
          }
        }
        if (session) this.scheduleForSession(session);
      }
    });
    this.schedule();
  }

  stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    return this.operations.drain();
  }

  /** Recovery and live events serialize on the card, including a change of owner during startup. */
  flush(): Promise<void> {
    if (this.stopped || !this.store.db.isOpen) return Promise.resolve();
    return this.operations.track(() => this.advance());
  }

  /** A lead runs in its project, or read-only in the tree it owns (总主控的共享执行树, 2026-12-02); nowhere else. */
  private leadCwd(taskId: Id, cwd: string | undefined): boolean {
    return !cwd || this.f.taskPlans.worktrees.isLeadCheckout(taskId, cwd);
  }

  assertStart(input: Parameters<SessionRuntimeApi["startSession"]>[0]): void {
    this.f.tasks.leadPromotion.assertAvailable(input.taskId);
    const term = input.taskId ? this.currentTerm(input.taskId) : null;
    if (!term && !input.leadSessionId) {
      const task = input.taskId ? this.store.getTask(input.taskId) : undefined;
      if (!task?.lead) return;
      if (task.leadMode !== "local") appointmentRequired(task.id);
      const profile = this.requireProfile(input.profileId);
      if (leadScopeIssue(this.store, task) || task.botId || input.topicId || input.resumeFrom || !this.leadCwd(task.id, input.cwd) || input.reopenSessionId ||
          input.workspace.id !== task.workspaceId || !supportsLeadRuntime(profile.runtime) || input.options?.permission !== readOnlyBotPermission(profile.runtime) ||
          !this.f.tasks.hasStartingSession(task.id)) {
        throw new HostError("read_only", "主控任务只能从有效的本地项目启动只读主会话。");
      }
      return;
    }
    const reservation = term && this.records.launch(term.termId);
    if (!term || term.state !== "active" || (term.runState !== "pending" && term.runState !== "starting") || !input.leadSessionId || input.leadSessionId !== reservation?.sessionId ||
        input.profileId !== term.snapshot.profileId || input.options?.permission !== term.snapshot.options.permission ||
        input.text || input.resumeFrom || !this.leadCwd(term.taskId, input.cwd) || input.workspace.id !== this.requireTask(term.taskId).workspaceId) {
      throw new HostError("read_only", "请使用任务上现任主控的专属会话。");
    }
    const reason = this.unavailable(term);
    if (reason) throw new HostError("read_only", reason);
    this.f.taskPlans.assertDependencyExecution(term.taskId, "work");
  }

  assertTurn(sessionId: Id): void {
    const session = this.store.getSession(sessionId);
    if (!session?.taskId) return;
    this.f.tasks.leadPromotion.assertAvailable(session.taskId);
    const task = this.store.getTask(session.taskId);
    if (task?.lead && !this.currentTerm(session.taskId)) {
      if (task.leadMode !== "local") appointmentRequired(session.taskId);
      if (!isLocalLeadSession(this.store, session, { allowPaused: true })) throw new HostError("read_only", "请打开主控任务的只读主会话。");
      return;
    }
    if (session.botLeadTerm || hasLeadAppointment(this.store, session.taskId)) this.assertManagementSession(sessionId);
  }

  assertOrdinarySession(sessionId: Id): void {
    const session = this.store.getSession(sessionId);
    if (!session?.taskId) return;
    this.assertCurrentHolderSession(sessionId);
    this.f.tasks.leadPromotion.assertAvailable(session.taskId);
    if (this.currentTerm(session.taskId)?.sessionId === session.id || isLocalLeadSession(this.store, session, { allowPaused: true })) {
      throw new HostError("read_only", "该操作只适用于普通会话，当前会话是主控。");
    }
    if (session.botLeadTerm || this.store.getTask(session.taskId)?.lead || hasLeadAppointment(this.store, session.taskId)) throw new HostError("read_only", "该操作不能用于任命主控或交接前的历史会话。");
  }

  /** A session 换持卡人 archived spoke for an earlier holder: it stays archived and is not forked (Bot 持卡 step 2). */
  assertCurrentHolderSession(sessionId: Id): void {
    const session = this.store.getSession(sessionId);
    if (session && retiredHolderSession(this.store, session.taskId, session.id)) {
      throw new HostError("read_only", "这条会话属于这张卡之前的持卡人，已在换持卡人时归档，不能再恢复或分叉。");
    }
  }

  assertSessionRestore(sessionId: Id): void {
    this.assertCurrentHolderSession(sessionId);
    const session = this.store.getSession(sessionId);
    const task = session?.taskId ? this.store.getTask(session.taskId) : undefined;
    if (session && task?.leadMode === "local") {
      if (this.f.tasks.hasStartingSession(task.id) || !isLocalLeadSession(this.store, session, { allowPaused: true, allowArchived: true })) {
        throw new HostError("conflict", "请先结束正在启动的会话并归档现有只读主会话，再恢复这条主控会话。");
      }
      return;
    }
    this.assertOrdinarySession(sessionId);
  }

  assertSessionOptions(sessionId: Id, options: SessionOptions): void {
    const session = this.store.getSession(sessionId);
    const currentBot = session?.taskId && this.currentTerm(session.taskId)?.sessionId === sessionId;
    if (!session || (!currentBot && !isLocalLeadSession(this.store, session, { allowPaused: true }))) {
      this.assertOrdinarySession(sessionId);
      return;
    }
    if (currentBot) this.assertManagementSession(sessionId);
    if (JSON.stringify(options.mcp) !== JSON.stringify(session.options.mcp)) throw new HostError("read_only", "主控的 MCP 配置在启动后固定。");
    if (options.permission !== session.options.permission) {
      if (options.permission !== readOnlyBotPermission(session.runtime)) throw new HostError("read_only", "主控只负责管理与验收，保留只读权限，不能直接修改项目。");
      if (session.status !== "idle" || session.goal?.status === "active" || this.store.findItems(session.id, "background", { state: "running" }).length) {
        throw new HostError("conflict", "请先等主控空闲、暂停 Goal 并结束后台命令，再切换权限。");
      }
    }
  }

  private async advance(): Promise<void> {
    const local = new Set(this.f.tasks.leadPromotion.localQueue().map(row => row.taskId));
    const upgrades = new Set(this.records.upgrades().flatMap(row => row.taskId ? [row.taskId] : []));
    const holders = new Set(this.holders.pendingTaskIds());
    const ids = new Set([...local, ...upgrades, ...this.records.currentTerms().map(term => term.taskId), ...holders]);
    await Promise.all([...ids].map(id => this.starts.run(id, async () => {
      if (this.stopped || !this.store.db.isOpen || this.host.platformUnavailable(id)) return;
      try {
        if (local.has(id)) await this.advanceLocal(id);
        if (!this.stopped && upgrades.has(id)) await this.advanceHandoff(id);
        if (this.stopped) return;
        const term = this.currentTerm(id);
        if (term) await this.advanceTerm(term);
        if (!this.stopped && holders.has(id)) await this.holders.advanceTask(id);
      } catch (error) { this.log(`bot lead ${id}: ${String(error)}`); }
    })));
  }

  private async advanceLocal(id: Id): Promise<void> {
    const entry = this.f.tasks.leadPromotion.pendingLocal(id);
    if (!entry) return;
    try { await this.advanceLocalUpgrade(entry); }
    catch (error) {
      if (this.stopped) return;
      const current = this.f.tasks.leadPromotion.pendingLocal(id);
      if (current?.local.messageId !== entry.local.messageId) return;
      const reason = error instanceof Error ? error.message : String(error);
      this.f.tasks.leadPromotion.save({ ...current, state: "failed", error: reason });
      this.publish({ type: "task.upserted", task: this.requireTask(id) });
      this.localUpgradeNotice(entry.sourceSessionId, `主控升级未完成：${reason}`, "warning");
    }
  }

  private async advanceHandoff(id: Id): Promise<void> {
    const entry = this.records.pendingUpgrade(id);
    if (entry?.upgrade && !entry.upgrade.lastError) {
      const reason = this.snapshotUnavailable(entry.upgrade.botId, entry.upgrade.snapshot);
      if (reason !== this.handoffAvailability.get(entry.id)) {
        if (reason) this.handoffAvailability.set(entry.id, reason);
        else this.handoffAvailability.delete(entry.id);
        this.changed(id);
      }
      if (reason) return;
      try { await this.advanceUpgrade(entry); }
      catch (error) {
        if (this.stopped) return;
        const current = this.records.pendingUpgrade(id);
        if (current?.id === entry.id && current.upgrade) {
          const message = error instanceof Error ? error.message : String(error);
          this.records.setUpgrade(entry.id, { ...current.upgrade, lastError: message });
          const session = this.store.listSessions({ taskId: id }).filter((s) => !s.archivedAt).at(-1);
          if (session) this.publish({ type: "item.appended", item: this.store.appendItem({ id: newId("i"), sessionId: session.id, createdAt: new Date().toISOString(),
            type: "notice", level: "warning", message: `主控交接暂停：${message}。可以取消这次交接后重新申请。` }) });
          this.changed(id);
        }
      }
    }
  }

  private async advanceLocalUpgrade(entry: LocalPromotion): Promise<void> {
    if (this.f.tasks.leadPromotion.pendingLocal(entry.taskId)?.local.messageId !== entry.local.messageId) return;
    const task = this.requireTask(entry.taskId);
    const source = this.requireSession(entry.sourceSessionId);
    this.checkHandoffScope(task, entry.local);
    this.assertLocalUpgradeProfile(source);
    if (entry.state === "pending" || entry.state === "switching") {
      this.checkLocalRequest(entry);
      this.checkUpgrade(task, entry.topicTitle, true);
      const [turn] = this.store.findItems(source.id, "turn", {}, { newest: true, limit: 1 });
      if (source.archivedAt || this.f.sessions.inbox.isPaused(source.id) || source.status === "interrupted" || source.status === "error" ||
          (turn?.type === "turn" && (turn.state === "interrupted" || turn.state === "failed"))) {
        throw new HostError("conflict", "原会话已停止、失败或归档，请在执行会话中重新发起。");
      }
      if (this.f.tasks.hasStartingSession(task.id) || this.blockers(task.id).length) return;
      entry = source.runtime === "codex" ? await this.switchCodexLead(entry, source) : this.commitLocalLead(entry, task);
    }

    const check = () => {
      if (this.stopped) throw new HostError("conflict", "工作台正在关闭。");
      const current = this.requireTask(entry.taskId);
      this.assertScope(current);
      this.checkHandoffScope(current, entry.local);
      if (current.leadMode !== "local" || !current.lead || this.currentTerm(current.id)) throw new HostError("conflict", "任务的主控身份已变化。");
    };
    check();
    if (this.f.tasks.hasStartingSession(task.id)) return;
    // Recover the one local main session if the Host exited between creating it and saving the handoff receipt.
    const existing = entry.sessionId ? this.requireSession(entry.sessionId) : this.store.listSessions({ taskId: task.id })
      .find((session) => session.kind === "main" && !session.parentId && !session.archivedAt);
    const { model, effort, fast } = source.options;
    const target = existing ?? await this.f.tasks.addSession(task.id, { profileId: source.profileId, options: { model, effort, fast } }, check);
    check();
    if (target.profileId !== source.profileId || !isLocalLeadSession(this.store, target, { allowPaused: true })) {
      throw new HostError("conflict", "主控交接需要使用与原会话相同模型渠道的只读会话。");
    }
    const text = `本任务已升级为主控。请接续以下交接，用 amo_whoami 核对角色，把具体实现和文件修改交给执行任务。\n\n${handoffReference(entry.local.handoff ?? entry.summary, entry.local.messageId)}`;
    this.f.tasks.leadPromotion.save({ ...entry, sessionId: target.id });
    await this.f.sessions.inbox.put(target.id, text, undefined, entry.local.messageId, { communication: { kind: "handoff" } });
    if (this.stopped) return;
    const message = this.store.getItem(entry.local.messageId);
    if (message?.type === "user" && message.delivery === "unsent") throw new HostError("conflict", "主控会话已就绪，交接消息可在该会话中重发。");
    this.f.tasks.leadPromotion.save({ ...entry, sessionId: target.id, state: "done" });
    this.publish({ type: "task.upserted", task: this.requireTask(task.id) });
    this.localUpgradeNotice(source.id, `已升级为主控，只读主控会话：${target.id}。`);
  }

  private async switchCodexLead(entry: LocalPromotion, source: Session): Promise<LocalPromotion> {
    if (!source.runtimeRef || !this.runtime.promoteLeadThread) throw new HostError("conflict", "当前 Codex 会话无法验证原线程的只读切换。");
    const switching = { ...entry, state: "switching" as const };
    this.f.tasks.leadPromotion.save(switching);
    const check = () => {
      if (this.stopped) throw new HostError("conflict", "工作台正在关闭。");
      const task = this.requireTask(entry.taskId);
      const current = this.requireSession(source.id);
      this.checkUpgrade(task, entry.topicTitle, true);
      this.checkHandoffScope(task, entry.local);
      this.checkLocalRequest(entry);
      this.assertLocalUpgradeProfile(current);
      if (current.taskId !== task.id || current.profileId !== source.profileId || current.workspaceId !== task.workspaceId || current.runtimeRef !== source.runtimeRef || current.archivedAt ||
          current.writer !== "workbench" || this.f.sessions.inbox.isPaused(source.id) || this.f.tasks.hasStartingSession(task.id) || this.blockers(task.id).length) {
        throw new HostError("conflict", "切换期间会话状态或归属已变化，请等原工作安定后重试。");
      }
    };
    let next: LocalPromotion = switching;
    await this.runtime.promoteLeadThread(source.id, check, () => {
      next = this.commitLocalLead(switching, this.requireTask(entry.taskId), this.requireSession(source.id));
    });
    return next;
  }

  private commitLocalLead(entry: LocalPromotion, task: Task, retained?: Session): LocalPromotion {
    const sessions = this.store.listSessions({ taskId: task.id }).filter((session) => !session.archivedAt);
    const handoff = this.handoffRecords(task, sessions, entry.summary, "交接摘要");
    const { archived, next } = this.host.transaction(() => {
      const topic = this.f.topics.ensureLeadTopic(task.id, entry.topicTitle);
      const archived = sessions.filter((session) => session.id !== retained?.id && (!session.parentId || session.parentId === retained?.id))
        .flatMap((session) => this.store.archiveSubtree(session.id));
      const source = this.requireSession(entry.sourceSessionId);
      const previous = { permission: source.options.permission, routingGroupId: task.routingGroupId ?? null, runtimeRef: source.runtimeRef };
      const updated = this.store.updateTask(task.id, { lead: true, leadMode: "local", routingGroupId: entry.local.routingGroupId ?? task.routingGroupId });
      this.f.canvases.ensureManagementCards(task.id);
      if (retained?.runtimeRef) {
        const session = this.store.updateSession(retained.id, { options: { ...retained.options, permission: "read-only" } });
        this.store.setKv(`codex-lead-readonly:${retained.id}`, retained.runtimeRef);
        this.store.setKv(CODEX_PROMOTED_THREAD_PREFIX + retained.id, retained.runtimeRef);
        this.publish({ type: "session.upserted", session });
      }
      const next: LocalPromotion = { ...entry, state: "starting", ...(retained ? { sessionId: retained.id } : {}), oldSessionIds: archived.map((session) => session.id),
        local: { ...entry.local, topicId: topic.id, handoff, previous } };
      this.f.tasks.leadPromotion.save(next);
      for (const session of archived) this.publish({ type: "session.upserted", session });
      this.publish({ type: "task.upserted", task: updated });
      return { archived, next };
    });
    void this.runtime.finishArchive?.(archived).catch((error: unknown) => this.log(`lead archive: ${String(error)}`));
    return next;
  }

  private assertLocalUpgradeProfile(source: Session): void {
    const profile = this.requireProfile(source.profileId);
    if (profile.hidden || profile.unavailable || profile.runtime !== source.runtime || !supportsLeadRuntime(profile.runtime)) {
      throw new HostError("bad_request", "此会话的模型渠道无法启动只读主控。");
    }
  }

  private localUpgradeNotice(sessionId: Id, message: string, level: "info" | "warning" = "info"): void {
    if (!this.store.getSession(sessionId)) return;
    const item = this.store.appendItem({ id: newId("i"), sessionId, createdAt: new Date().toISOString(), type: "notice", level, message });
    this.publish({ type: "item.appended", item });
  }

  private async advanceUpgrade(entry: LeadOperation): Promise<void> {
    let task = this.requireTask(entry.taskId!);
    const upgrade = entry.upgrade!;
    const check = (current: Task) => {
      if (upgrade.replaces) { this.assertScope(current); this.expected(current.id, upgrade.replaces); }
      else this.checkUpgrade(current, upgrade.topicTitle);
      this.checkHandoffScope(current, upgrade);
      assertDistinctLeadChain(this.store, current, upgrade.botId);
    };
    check(task);
    const before = this.store.listSessions({ taskId: task.id }).filter((session) => !session.archivedAt);
    if (this.f.tasks.hasStartingSession(task.id) || this.blockers(task.id, !!upgrade.replaces).length) return;
    const handoff = await this.handoff(task, before, upgrade.summary);
    if (this.stopped) return;
    task = this.requireTask(task.id);
    if (this.records.pendingUpgrade(task.id)?.id !== entry.id || this.f.tasks.hasStartingSession(task.id) || this.blockers(task.id, !!upgrade.replaces).length ||
        leadFingerprint(before) !== leadFingerprint(this.store.listSessions({ taskId: task.id }).filter((session) => !session.archivedAt))) return;
    check(task);
    if (this.snapshotUnavailable(upgrade.botId, upgrade.snapshot)) return;
    const archived = this.host.transaction(() => {
      const topic = this.f.topics.ensureLeadTopic(task.id, upgrade.topicTitle);
      const old = before.filter((s) => !s.parentId).flatMap((s) => this.store.archiveSubtree(s.id));
      for (const session of old) this.publish({ type: "session.upserted", session });
      const previous = this.currentTerm(task.id);
      // A change of responsibility must not change the files that were handed off.
      const newLead = !previous && !task.lead && !upgrade.replaces && !upgrade.managerTaskId;
      if (previous) this.records.end(previous.termId);
      else {
        this.store.updateTask(task.id, { lead: true });
        this.f.tasks.leadPromotion.completeLegacyBinding(task.id);
      }
      const text = this.handoffRecords(task, before, handoff);
      const term = this.install(task.id, upgrade.botId, upgrade.snapshot, upgrade.source, text, entry.id, previous?.botId);
      const itemId = transferRootOrder(this.store, task.id, term.botId);
      if (itemId !== undefined) this.publish({ type: "plane.bot.changed", itemId, taskId: null, rootTaskId: task.id });
      if (newLead) this.f.taskPlans.worktrees.inheritLeadWorkspace(task.id, task.id, before);
      if (previous) {
        const oldLaunch = this.records.launch(previous.termId).operationId;
        const oldFirst = oldLaunch ? this.records.operation(oldLaunch)?.delivery?.messageId : undefined;
        this.records.moveQueuedDeliveries(task.id, previous, term, oldFirst);
        if (previous.runState === "paused" || (previous.sessionId && this.f.sessions.inbox.isPaused(previous.sessionId))) {
          this.records.setRunState(term.termId, "paused", previous.reason ?? "用户已暂停主控。");
        }
      }
      // The original receipt describes the accepted handoff. Live state and the acquired topic are read via the task.
      const receipt = entry.receipt ?? { action: "upgrade", operationId: entry.id, taskId: task.id, topicId: topic.id, state: this.taskView(task.id).state! };
      this.records.finishOperation(entry.id, receipt, undefined, { term, messageId: deliveryId(), text: handoffReference(text, term.termId), purpose: "work" });
      this.changed(task.id);
      if (topic.id !== upgrade.topicId) this.publish({ type: "bots.changed" });
      return old;
    });
    void this.runtime.finishArchive?.(archived).catch((error: unknown) => this.log(`lead archive: ${String(error)}`));
  }

  private async advanceTerm(term: BotLeadTerm): Promise<void> {
    if (this.stopped || term.state !== "active" || this.host.platformUnavailable(term.taskId)) return;
    const reason = this.unavailable(term);
    if (this.availability.get(term.termId) !== reason) {
      if (reason) this.availability.set(term.termId, reason);
      else this.availability.delete(term.termId);
      this.changed(term.taskId);
    }
    if (term.runState === "paused" || term.runState === "needs-reconciliation" || this.retrying.has(term.termId)) return;
    if (term.runState === "failed") {
      const bound = term.sessionId ? this.store.getSession(term.sessionId) : undefined;
      const startup = this.startupMessage(term);
      if (!bound || !leadSessionShape(this.store, bound, term) || startup?.type !== "user" || startup.delivery) return;
    }
    if (reason) return;
    if (term.runState === "starting") {
      const reserved = this.records.launch(term.termId).sessionId;
      const session = reserved ? this.store.getSession(reserved) : undefined;
      if (!session || !leadSessionShape(this.store, session, term)) {
        this.setState(term, "needs-reconciliation", "上次启动在写回执前中断。请核对会话，再重试这次启动。");
        return;
      }
      this.bindSession(term, session);
    }
    if (term.runState === "pending") {
      if (this.f.tasks.hasStartingSession(term.taskId)) return;
      if (this.f.taskPlans.waitingFor(term.taskId).length) return;
      const reserved = this.records.launch(term.termId).sessionId;
      const id = reserved ?? newId("s-lead");
      if (!reserved) this.host.transaction(() => this.records.reserveLaunch(term.termId, id));
      try {
        const task = this.requireTask(term.taskId);
        // A lead in its top lead's shared tree reads in it; an earlier lead (no tree) stays in its project, as before.
        const treeStart = performance.now();
        const checkout = await this.f.taskPlans.worktrees.prepareLead(task.id);
        if (this.stopped) return;
        const operationId = this.records.launch(term.termId).operationId;
        const branch = operationId ? this.records.operation(operationId)?.delivery?.projectBranch : undefined;
        if (!checkout && branch) {
          if (branch.workspaceId !== task.workspaceId) throw new HostError("conflict", "工单的项目已改变，请重新确认起始分支。");
          const workspace = this.project(task.workspaceId);
          await resolveProjectBranch(workspace.path, branch.name);
          if (this.stopped) return;
          const current = this.currentTerm(task.id);
          if (!current || !matchesLeadTerm(current, term) || current.runState !== "pending" || this.unavailable(current)) return;
          await switchProjectBranch(workspace.path, branch.name);
        }
        const order = term.source.kind === "plane" ? workOrder(this.store, task.id) : undefined;
        const planId = term.source.kind === "task-plan" ? term.source.planId : undefined;
        this.host.dispatchTiming.log("lead-checkout-ready", { taskId: task.id, termId: term.termId, planId, appointedAt: term.startedAt, approvedAt: order?.approvedAt, hasWorktree: !!checkout, elapsedMs: Math.round(performance.now() - treeStart) });
        const snapshot = await this.startSnapshot(term.snapshot);
        if (this.stopped) return;
        const session = await this.runtime.startSession({ taskId: task.id, topicId: null, workspace: this.project(task.workspaceId), ...(checkout ? { cwd: checkout.cwd } : {}),
          profileId: snapshot.profileId, options: snapshot.options, title: task.title, leadSessionId: id,
          developerInstructions: this.instructions(task, term, checkout), beforeStart: () => {
            if (this.stopped) throw new HostError("conflict", "工作台正在关闭。");
            const current = this.currentTerm(task.id);
            if (!current || !matchesLeadTerm(current, term) || current.state !== "active" || current.runState !== "pending" || this.unavailable(current) ||
                this.records.launch(term.termId).sessionId !== id) throw new HostError("conflict", "主控启动已被暂停或替代。");
            this.setState(current, "starting", undefined, snapshot !== term.snapshot ? snapshot : undefined);
          } });
        const current = this.currentTerm(term.taskId);
        const stillCurrent = current && matchesLeadTerm(current, term);
        if (!stillCurrent || session.id !== id || !leadSessionShape(this.store, session, term)) {
          if (stillCurrent && current.runState !== "paused") this.setState(current, "needs-reconciliation", "运行时返回的会话与已保留的任期身份不符。");
          if (session.taskId === term.taskId && !session.archivedAt) await this.runtime.archive(session.id);
          return;
        }
        if (this.currentTerm(term.taskId)?.runState !== "paused") {
          this.bindSession(term, session);
          this.host.dispatchTiming.log("lead-session-ready", { taskId: task.id, termId: term.termId, sessionId: session.id, planId });
        }
      } catch (error) {
        if (this.stopped) return;
        const current = this.currentTerm(term.taskId);
        if (current?.termId === term.termId && current.state === "active" && !this.unavailable(current) && (current.runState === "starting" || current.runState === "pending")) {
          const message = error instanceof Error ? error.message : String(error);
          const ambiguous = current.runState === "starting" && (!!this.store.getSession(id) || /timed? ?out|timeout|closed|disconnect/i.test(message));
          this.setState(current, ambiguous ? "needs-reconciliation" : "failed", message);
        }
        return;
      }
    }
    if (this.stopped) return;
    const current = this.currentTerm(term.taskId);
    if (!current || current.termId !== term.termId || current.state !== "active" || this.unavailable(current) || !current.sessionId || current.runState === "paused") return;
    const session = this.store.getSession(current.sessionId);
    if (!session || !leadSessionShape(this.store, session, current)) {
      this.setState(current, "needs-reconciliation", "任期绑定的会话不可用，请重试启动。");
      return;
    }
    if (this.f.sessions.inbox.isPaused(session.id)) {
      this.setState(current, "paused", "用户已停止主控会话。");
      return;
    }
    const startup = this.startupMessage(current);
    if (startup?.type === "user" && startup.delivery === "unsent") {
      this.setState(current, "failed", (startup?.type === "user" && startup.deliveryReason) || "主控会话运行失败，请检查会话后重试。");
      return;
    }
    this.setState(current, inTurn(session.status) ? "running" : "idle");
    if (this.f.sessions.inbox.held(session.id).length) await this.f.sessions.inbox.flush(session.id);
    if (this.stopped) return;
    const launchId = this.records.launch(current.termId).operationId;
    const firstId = launchId ? this.records.operation(launchId)?.delivery?.messageId : undefined;
    const deliveries = this.records.deliveries(term.taskId);
    deliveries.sort((a, b) => Number(b.messageId === firstId) - Number(a.messageId === firstId));
    for (const delivery of deliveries) {
      if (this.stopped) return;
      if (!matchesLeadTerm(delivery.term, term)) continue;
      if (this.store.getItem(delivery.messageId)) continue;
      this.assertTurn(session.id);
      const launch = delivery.messageId === firstId;
      let text = launch ? this.f.taskPlans.leadStartText(term.taskId, delivery.text) : delivery.text;
      // DSH can fetch MCP instructions before its session identity binds. Send its full card in the first input;
      // DSH prepends the stored developer instructions to every turn.
      if (launch && current.snapshot.runtime === "dsh") {
        const card = this.openingRoleCard?.(this.requireTask(term.taskId), current);
        if (card) text = `${card}\n\n${text}`;
      }
      if (launch && this.requireTask(term.taskId).column === "todo") this.f.tasks.updateTask(term.taskId, { column: "doing" });
      const stopTiming = launch ? this.host.dispatchTiming.expectFirstWork({ kind: "lead", taskId: term.taskId, termId: term.termId,
        sessionId: session.id, ...(term.source.kind === "task-plan" ? { planId: term.source.planId } : {}) }) : undefined;
      try {
        const images = delivery.attachments?.length ? this.f.attachments.messageImages(delivery.attachments) : undefined;
        await this.f.sessions.inbox.put(session.id, text, undefined, delivery.messageId, { purpose: delivery.purpose, afterTurn: true, queuedSkillText: "", images,
          communication: launch && term.source.kind === "task-plan" ? { kind: "assignment", agentText: delivery.text } : { kind: launch ? "handoff" : "relay" } });
      } catch (error) {
        stopTiming?.();
        throw error;
      }
    }
  }

  private startupMessage(term: BotLeadTerm) {
    const operation = this.records.launch(term.termId).operationId;
    const delivery = operation ? this.records.operation(operation)?.delivery : undefined;
    return delivery ? this.store.getItem(delivery.messageId) : undefined;
  }

  private retryInitialDelivery({ sessionId, messageId, term }: { sessionId: Id; messageId: Id; term: BotLeadTerm }): void {
    if (this.stopped) return;
    this.retrying.add(term.termId);
    void this.operations.track(() => this.f.sessions.resend(sessionId, messageId)).catch((error: unknown) => {
      if (this.stopped || !this.store.db.isOpen) return;
      const current = this.currentTerm(term.taskId);
      if (current?.termId === term.termId && current.runState !== "paused") this.setState(current, "failed", error instanceof Error ? error.message : String(error));
    }).finally(() => { this.retrying.delete(term.termId); this.schedule(); });
  }

  private state(task: Task, term: BotLeadTerm | null, upgrade: LeadOperation | null, promotion: LeadPromotionRecord | null = this.f.tasks.leadPromotion.status(task.id)): BotLeadTaskState | null {
    const incoming = upgrade?.upgrade;
    const switchReason = incoming ? incoming.lastError ?? this.snapshotUnavailable(incoming.botId, incoming.snapshot) : undefined;
    if (term) {
      const visible = this.visibleTerm(term);
      const handoff = upgrade?.upgrade?.replaces ? { operationId: upgrade.id, blockers: this.blockers(task.id, true) } : undefined;
      const reason = switchReason ?? visible.reason;
      return { kind: "appointed", term: { ...leadTermSummary(visible), state: handoff ? "handing-off" : "active", ...(reason ? { reason } : {}) }, ...(handoff ? { handoff } : {}), ...(activeRootOrder(this.store, task.id) ? { canReopen: true } : {}) };
    }
    if (upgrade && incoming) return { kind: "pending-upgrade", operationId: upgrade.id, botId: incoming.botId, blockers: this.blockers(task.id), ...(switchReason ? { reason: switchReason } : {}) };
    if (task.remote || task.leadMode === "local") return null;
    if (task.archivedAt || task.column === "done") return task.lead ? { kind: "legacy", state: "historical" } : null;
    const pending = promotion && !promotion.local && (promotion.state !== "done" && (promotion.state !== "failed" || promotion.retryState !== "pending")) && !isOrderWorker(this.store, task.id);
    if (!task.lead && !pending) return null;
    const issue = this.legacy.issue(task);
    return { kind: "legacy", state: "needs-bot", ...(issue ? { issue } : {}), ...(pending ? { summary: promotion.summary, ...(promotion.topicTitle ? { topicTitle: promotion.topicTitle } : {}) } : {}) };
  }

  private visibleTerm(term: BotLeadTerm): BotLeadTerm {
    if (term.runState !== "paused" && term.sessionId && this.f.sessions.inbox.isPaused(term.sessionId)) {
      return { ...term, runState: "paused", reason: "用户已停止主控会话。" };
    }
    const reason = this.unavailable(term);
    if (term.runState === "paused" || !reason) return term;
    return { ...term, runState: "paused", reason };
  }

  unavailable(term: BotLeadTerm): string | undefined {
    const bot = this.snapshotUnavailable(term.botId, term.snapshot);
    if (bot) return bot;
    const task = this.store.getTask(term.taskId);
    if (!task?.lead) return "任务已不存在或未处于主控状态。";
    if (term.source.kind==="task-plan" && task.managerTaskId) {
      const member=this.f.bots.bot(term.botId);
      const issue=assignmentIssue(this.store,task.managerTaskId,this.store.getWorkspace(task.workspaceId),member.id,member);
      if (issue) return issue;
    }
    const scope = leadScopeIssue(this.store, task);
    if (scope) return scope;
  }

  private snapshotUnavailable(botId: Id, snapshot: BotLeadConfigSnapshot): string | undefined {
    const bot = leadBotUnavailable(this.store, botId);
    if (bot) return bot;
    const profile = this.profiles.find((candidate) => candidate.id === snapshot.profileId);
    if (!profile || profile.unavailable || profile.runtime !== snapshot.runtime) return "任期使用的只读模型渠道当前不可用。";
  }

  private assertUpgradeTask(task: Task, automatic = false): void {
    this.assertScope(task, false);
    this.project(task.workspaceId);
    if (isOrderWorker(this.store, task.id)) throw new HostError("conflict", "Plane Bot 执行任务由用户直接验收，不能设为主控。");
    if (task.lead || this.currentTerm(task.id) || isBotTask(this.store, task.id)) {
      throw new HostError("conflict", "请选择可以升级的本地普通任务。");
    }
    if (automatic && (task.column === "done" || taskExecutor(this.store, task.id))) {
      throw new HostError("conflict", "只有尚未完成且未绑定执行机器人的普通任务可自动升级。");
    }
  }

  private checkUpgrade(task: Task, topicTitle?: string, automatic = false): void {
    this.assertUpgradeTask(task, automatic);
    this.f.topics.leadTopicTitle(task.id, topicTitle);
  }

  private checkHandoffScope(task: Task, upgrade: Pick<LeadUpgrade, "workspaceId" | "topicId" | "managerTaskId">): void {
    if (task.topicId !== upgrade.topicId || (task.managerTaskId ?? null) !== upgrade.managerTaskId || task.workspaceId !== upgrade.workspaceId) {
      throw new HostError("conflict", "任务项目、专题或直属主控已变化，请重新申请交接。");
    }
  }

  private scheduleForSession(session: Session): void {
    if (session.taskId && (session.botLeadTerm || this.records.pendingUpgrade(session.taskId) || this.f.tasks.leadPromotion.pendingLocal(session.taskId) ||
        holderSwitch(this.store, session.taskId)?.pending)) this.schedule();
  }

  private blockers(taskId: Id, replacing = false, changingHolder = false): BotLeadHandoffBlocker[] {
    return this.store.listSessions({ taskId }).filter((s) => !s.archivedAt).flatMap((session) => {
      const blockers: BotLeadHandoffBlocker[] = [];
      const sessionId = session.id;
      if (inTurn(session.status) || (!replacing && (session.goal?.status === "active" || session.wake?.loop || session.wake?.limit)) || this.f.tasks.hasStartingSession(taskId) ||
          this.runtime.hasPendingDispatch?.(sessionId) || this.f.sessions.isInterrupting(sessionId) || this.f.sessions.inbox.isDispatching(sessionId)) blockers.push({ kind: "turn", sessionId });
      if (session.writer === "terminal-handoff" || session.writer === "terminal-shared") blockers.push({ kind: "terminal", sessionId });
      if (this.store.findItems(session.id, "background", { state: "running" }).length) blockers.push({ kind: "background-command", sessionId });
      for (const item of this.store.findItems(session.id, "approval", { state: "pending" })) blockers.push({ kind: "approval", sessionId, itemId: item.id });
      for (const item of this.store.findItems(session.id, "question", { state: "pending" })) blockers.push({ kind: "approval", sessionId, itemId: item.id });
      for (const item of this.store.findItems(session.id, "user")) {
        if (item.type === "user" && (item.delivery === "waiting" || item.delivery === "held" || item.delivery === "unsent") &&
            (!replacing || changingHolder || item.fromPerson)) blockers.push({ kind: "unsent-message", sessionId, itemId: item.id });
      }
      return blockers;
    });
  }

  private async handoff(task: Task, sessions: Session[], summary: string): Promise<string> {
    const workspace = this.requireLiveWorkspace(task.workspaceId);
    const dirs = [...new Set(sessions.map((session) => session.cwd ?? workspace.path))];
    const status = await Promise.all(dirs.slice(0, 6).map(async (dir) => {
      try {
        const { stdout } = await git("git", ["--no-optional-locks", "status", "--porcelain=v1", "--untracked-files=normal"], { cwd: dir, timeout: 3500, maxBuffer: 96_000, windowsHide: true });
        return `${dir}\n${stdout ? stdout.slice(0, 7500) : "无未提交改动"}`;
      } catch { return `${dir}\n未能读取 Git 状态，请在原任务中核对。`; }
    }));
    return [summary, status.length ? `【原工作目录和未提交改动】\n${status.join("\n\n")}` : ""].filter(Boolean).join("\n\n");
  }

  private handoffRecords(task: Task, sessions: Session[], summary: string, heading = "用户交接摘要"): string {
    const workspace = this.requireWorkspace(task.workspaceId);
    const questions = this.store.listDecisions({ state: "open" }).filter((q) => q.taskId === task.id || q.routedToTaskId === task.id)
      .map((q) => `${q.id} ${q.question}`).join("\n");
    const unsent = sessions.flatMap((session) => this.store.findItems(session.id, "user", { delivery: "expired", deliveryReason: "留作主控交接。" }))
      .filter((item) => item.type === "user").map((item) => `${item.id}\n${item.text.slice(0, 2000)}`).slice(0, 10);
    const result = this.f.tasks.latestDelivery(task.id);
    const review = result?.state === "returned" ? result.review?.trim() : undefined;
    const preview = review && textPreview(review, 2000);
    const children = this.store.listTasks().filter((child) => child.managerTaskId === task.id && !child.archivedAt).map((child) => {
      const latest = this.f.tasks.latestDelivery(child.id);
      return `${child.id} · ${child.title} · ${child.column}${latest ? ` · ${latest.id} ${latest.state}` : ""}`;
    });
    return [`【${heading}】\n${summary}`, `【原会话证据】\n${sessions.map((s) => `${s.id} ${s.title} · ${s.cwd ?? workspace.path}`).join("\n")}`,
      questions ? `【未决问题】\n${questions}` : "", children.length ? `【直属任务与最新交付】\n${children.join("\n")}` : "",
      unsent.length ? `【用户保留的待发消息】\n${unsent.join("\n\n")}` : "",
      result ? `【最近交付】\n${result.id} · ${result.state}` : "",
      preview ? `【${result?.chatRevision ? "聊天修改要求" : "退回意见"}】\n${preview}` : "",
      result && review && review !== preview ? `完整意见请用 task_read_result(${JSON.stringify({ taskId: task.id, resultId: result.id, section: "review" })}) 分页读取。` : ""].filter(Boolean).join("\n\n");
  }

  private assertLeadProject(workspaceId: Id, botId: Id, name: string): void {
    const refusal = workspaceBotRefusal(this.store, workspaceId, botId, name);
    if (refusal) throw new HostError("bad_request", refusal);
  }

  private install(taskId: Id, botId: Id, snapshot: BotLeadConfigSnapshot, source: BotLeadSource, handoff: string, opId: Id, previousBotId?: Id): BotLeadTerm {
    const task = this.requireTask(taskId);
    this.assertScope(task);
    // Recheck at commit, including delayed handoffs. Only intake and reopening the same Gorilla lead are exempt.
    if (source.kind !== "plane" || (previousBotId && previousBotId !== botId)) this.assertLeadProject(task.workspaceId, botId, snapshot.name);
    assertDistinctLeadChain(this.store, task, botId);
    this.f.canvases.ensureManagementCards(taskId);
    const card = this.store.getCanvas(task.topicId!)?.nodes.some((node) => node.kind === "task" && node.taskId === taskId);
    if (!card) throw new HostError("conflict", "专题未能保存主控的正式卡片。");
    return this.records.appoint(taskId, botId, snapshot, source, handoff, opId);
  }

  private prepareBot(input: { operationId: Id; botId?: Id; newBot?: BotInput }, fingerprint: string, workspaceId: Id | undefined) {
    if (input.newBot && !input.newBot.enabled) throw new HostError("bad_request", "请启用要任命的新机器人。");
    if (input.newBot) {
      if (this.store.getKv("bots.enabled")?.value === "0") throw new HostError("read_only", "请在「设置 → 工具与自动化 → Bots」开启 Bots 后任命。");
      this.profile(input.newBot.profileId);
    }
    return this.host.transaction(() => {
      const entry = this.records.beginOperation(input.operationId, fingerprint);
      if (workspaceId && !entry.botId && input.newBot && this.requireWorkspace(workspaceId).allowedBotIds?.length) {
        throw new HostError("bad_request", "该项目限制了可接卡的 Bot。请先创建机器人，在「编辑项目」中把它加进名单后再任命。");
      }
      const bot = entry.botId || input.botId ? this.f.bots.bot((entry.botId ?? input.botId)!) : this.f.bots.save({ ...input.newBot });
      if (workspaceId) this.assertLeadProject(workspaceId, bot.id, bot.name);
      const snapshot = this.botSnapshot(bot.id);
      this.records.rememberBot(entry.id, bot.id);
      return { botId: bot.id, snapshot };
    });
  }

  private botSnapshot(id: Id): AppointmentSnapshot {
    const reason = leadBotUnavailable(this.store, id);
    if (reason) throw new HostError("read_only", reason);
    const bot = this.f.bots.bot(id);
    const runtime = this.profile(bot.profileId);
    const { model, effort, fast, hidden, order } = readModelPrefs(this.store)[bot.profileId] ?? {};
    const needsDefaults = (!bot.model && (model || hidden?.length)) || (!bot.effort && effort) || (bot.fast == null && fast === true);
    return { name: bot.name, avatar: bot.avatar, purpose: bot.purpose, profileId: bot.profileId,
      ...(needsDefaults ? { pendingDefaults: { model, effort, fast, hidden, order } } : {}),
      runtime, skills: this.f.bots.configuredSkills(bot.skills), options: { permission: readOnlyBotPermission(runtime),
        ...(bot.model ? { model: bot.model } : {}), ...(bot.effort ? { effort: bot.effort } : {}), ...(bot.fast != null ? { fast: bot.fast } : {}) } };
  }

  private async startSnapshot(snapshot: AppointmentSnapshot): Promise<BotLeadConfigSnapshot> {
    if (!snapshot.pendingDefaults) return snapshot;
    const { pendingDefaults, ...pinned } = snapshot;
    try {
      const choices = applyModelPrefs(await this.runtime.choices(snapshot.profileId), pendingDefaults);
      const options = fillDefaults(snapshot.options, choices, pendingDefaults);
      return { ...pinned, options: { ...options, permission: snapshot.options.permission } };
    } catch {
      // Match TasksFeature.withDefaults on discovery failure. Do not re-read live settings on retries.
      return pinned;
    }
  }

  choices(sessionId: Id) {
    const session = this.store.getSession(sessionId);
    if (session?.taskId && isLocalLeadSession(this.store, session)) return this.middleLeadChoices(session.taskId);
    const term = this.assertManagementSession(sessionId);
    return this.middleLeadChoices(term.taskId);
  }

  /** Startup uses the same candidate snapshot as the live tool, before the new session can authorize a call. */
  middleLeadChoices(taskId: Id) {
    return this.holderCandidates(taskId, true).map(({ id,name,purpose }) => ({ id,name,purpose }));
  }

  /**
   * Role-card short list of 执行卡持卡候选 (Bot 持卡 step 3): enabled Bots on an available channel that are not a lead on
   * this chain. The card is synchronous, so grant and network rules are left to task_bots and to dispatch itself.
   */
  holderCandidates(leadTaskId: Id, lead = false) {
    if (!botsEnabled(this.store)) return [];
    const root = this.requireTask(leadTaskId);
    const project = this.store.getWorkspace(root.workspaceId);
    const group = preferredMembers(this.store, leadTaskId);
    return this.f.bots.list().filter((bot) => {
      const channel = this.profiles.find((profile) => profile.id === bot.profileId);
      return channel && !channel.unavailable && !channel.hidden && (!lead || supportsLeadRuntime(channel.runtime)) &&
        !assignmentIssue(this.store,leadTaskId,project,bot.id,bot);
    }).map(({id,name,purpose}) => ({ id,name,purpose, preferred:group.has(id) }))
      .sort((a,b) => Number(b.preferred) - Number(a.preferred));
  }

  /** The Bot holding this execution card (Bot 持卡), for the role card. */
  cardHolder(taskId: Id): { id: Id; name: string } | null {
    const executor = taskExecutor(this.store, taskId);
    return executor && !this.store.getTask(taskId)?.lead ? { id: executor.bot.id, name: executor.bot.name } : null;
  }

  /** The lead task of a lead's management session: a Bot lead's current term, or a local read-only lead. */
  private leadTaskOf(sessionId: Id): Id {
    const session = this.store.getSession(sessionId);
    if (session?.taskId && isLocalLeadSession(this.store, session)) return session.taskId;
    return this.assertManagementSession(sessionId).taskId;
  }

  /**
   * 持卡候选 (Bot 持卡 step 3, 2026-12-11, MCP task_bots): every Bot with what it is for, whether it can hold the card (the
   * same 持卡人硬检查 as dispatch and 换持卡人, with the reason when not) and its unfinished cards in the same topic or project.
   * Only ownedPaths meeting the card's mark 这件事已经有人在做: the Host reads nothing else into what a card is about.
   */
  async holderChoices(sessionId: Id, raw: unknown) {
    const input = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
    const caller = this.requireSession(sessionId);
    const own = caller.taskId ? this.requireTask(caller.taskId) : undefined;
    if (!own) throw new HostError("bad_request", "task_bots 要在任务的会话里用。");
    const card = typeof input.taskId === "string" && input.taskId ? this.requireTask(input.taskId) : undefined;
    if (card && card.id !== own.id && (!card.topicId || card.topicId !== own.topicId)) throw new HostError("bad_request", "只能查看同一专题里的卡。");
    if (card?.lead) throw new HostError("bad_request", "主控卡的机器人用 task_lead_bots 查看。");
    const permission = TASK_PLAN_EXECUTION_PERMISSIONS.find((item) => item === input.permission);
    const managerTaskId = card ? card.managerTaskId ?? null : own.lead ? own.id : own.managerTaskId ?? null;
    const grant = card ? taskExecutionPermission(this.store, card.id) : permission ?? (managerTaskId ? "read-only" : undefined);
    const networkAccess = card ? taskExecutionNetworkAccess(this.store, card.id) : input.networkAccess === true;
    const paths = card ? taskOwnership(this.store, card.id)?.ownedPaths ?? [] : normalizeOwnedPaths(input.ownedPaths, "ownedPaths") ?? [];
    // Step 5: a planned card is checked against the 可接卡 list of the project it will land in.
    const planned = !card && typeof input.project === "string" && input.project.trim() ? this.f.sessions.workspaceByRef(input.project).id : undefined;
    const topicId = card?.topicId ?? own.topicId, workspaceId = card?.workspaceId ?? planned ?? own.workspaceId;
    const route = card && !card.modelOverride ? taskDispatchRoute(this.store, card.id) : undefined;
    const project = this.store.getWorkspace(workspaceId);
    const group = preferredMembers(this.store, managerTaskId);
    const query = typeof input.query === "string" ? input.query.slice(0,800) : card?.title ?? "";
    const principal=activeManagementTerm(this.store,caller);
    const experiences = managerTaskId && own.lead && own.workspaceId === workspaceId && !own.remote && !own.archivedAt &&
      (isLocalLeadSession(this.store, caller) || principal && project && mayReadProject(this.store,project,principal.botId)) ?
      experienceMatches(this.store,workspaceId,query) : [];
    let scopeIssue:string|undefined;
    if (own.lead && planned && planned!==own.workspaceId) {
      try { this.f.taskPlans.checkProjectScope(own,planned); }
      catch (e) { if (!(e instanceof HostError)) throw e; scopeIssue=e.message; }
    }
    const tasks = this.store.listTasks().filter(t => !t.archivedAt && !t.remote && !t.botId && t.id !== card?.id);
    const loads = botWorkLoads(tasks, this.store.sessionsForTasks(tasks.filter(t => t.holderBot || t.capabilityBots?.length).map(t => t.id)));
    const open = tasks.filter((task) => !task.lead && task.column !== "done" && task.holderBot
      && (topicId ? task.topicId === topicId : task.workspaceId === workspaceId));
    const bots = [];
    for (const bot of this.f.bots.list()) {
      const issue = scopeIssue ?? assignmentIssue(this.store, managerTaskId, project, bot.id, bot);
      let why: string | undefined;
      if (scopeIssue) why=scopeIssue;
      else if (card?.holderBot?.id === bot.id) why = "已经持有这张卡。";
      else await this.f.taskPlans.holderExecutor(bot.id, { workspaceId, managerTaskId, executionPermission: grant, networkAccess }, "lead").catch((error: unknown) => {
        if (!(error instanceof HostError)) throw error;
        why = error.message;
      });
      const profile = this.profiles.find((item) => item.id === bot.profileId);
      const held = open.filter((task) => task.holderBot!.id === bot.id).map((task) => {
        const overlap = paths.length ? findOverlappingPaths(paths, taskOwnership(this.store, task.id)?.ownedPaths ?? []) : [];
        return { taskId: task.id, title: task.title, column: task.column, ...(overlap.length ? { overlap } : {}) };
      });
      const busy = held.filter((task) => task.overlap);
      // Step 6: its record in this project (直属主控或人接受、退回的次数), absent before its first reviewed delivery here.
      const deliveries = this.f.bots.deliveryRecord(bot.id, workspaceId);
      // Never rank a candidate using reviews of a different model or a different route.
      const model = bot.model ?? profile?.model;
      const comparable = route && model && !why && !busy.length && deliveries?.byModel.find(row =>
        row.routeKey === route && row.model === `${bot.profileId} / ${model}`);
      const preferred = !issue && group.has(bot.id);
      const terms = issue ? [] : matchedTerms(query,[bot.name,bot.purpose,...(bot.skills ?? []).map(s=>s.name)].join(" "));
      const examples = issue ? [] : experiences.flatMap(p => p.authorIds.includes(bot.id) || p.learners.includes(bot.id) ?
        [{ id:p.id, version:p.version, title:p.title, relation:p.authorIds.includes(bot.id) ? "参与已验收作品" : "已学习" }] : []);
      bots.push({
        canCollaborate: !issue && !card?.holderBot && !!managerTaskId && botsEnabled(this.store),
        ...(issue ? { collaborationIssue: issue } : {}),
        ...(preferred ? { preferred: true } : {}),
        matches: terms, examples,
        botId: bot.id, name: bot.name, purpose: (bot.purpose.split("\n")[0] ?? "").slice(0, 200), skills: (bot.skills ?? []).map((skill) => skill.name),
        model: [profile?.label ?? bot.profileId, bot.model].filter(Boolean).join(" / "), canHold: !why, ...(why ? { reason: why } : {}),
        load: loads.get(bot.id) ?? { running: 0, waiting: 0, pending: 0 },
        heldCards: [...busy, ...held.filter(task => !task.overlap)].slice(0, 10),
        ...(deliveries ? { deliveries } : {}),
        ...(comparable ? { sameRouteRecord: comparable } : {}),

        ...(busy.length ? { alreadyWorking: `「${busy.slice(0, 3).map(t => t.title).join("」「")}」等 ${busy.length} 张卡涉及相同路径，请先核对目标和写入范围，必要时安排先后顺序。` } : {}),
      });
    }
    const score = (b: {canHold:boolean; canCollaborate:boolean; matches:string[]; examples:unknown[]; preferred?:boolean; alreadyWorking?:string; load:{running:number;waiting:number}}) =>
      (b.canHold || b.canCollaborate ? 100 : 0) + b.matches.length * 5 + b.examples.length * 10 +
      (b.preferred ? 3 : 0) - Math.min(8, b.load.running + b.load.waiting) - (b.alreadyWorking ? 8 : 0);
    bots.sort((a,b) => score(b) - score(a));
    return { ...(card ? { card: { taskId: card.id, title: card.title, holderBotId: card.holderBot?.id ?? null } } : {}), bots,
      experiences:experiences.map(({learners:_learners,authorIds:_authors,...entry})=>entry),
      ...(botsEnabled(this.store) ? {} : { note: "全局 Bots 已关闭，可在「设置 → 工具与自动化 → Bots」开启。" }) };
  }

  /** 主控换持卡人 (Bot 持卡 step 3, MCP task_holder_set): the card's direct lead, through the person's switch with a reason. */
  async leadHolderSet(sessionId: Id, raw: unknown): Promise<TaskHolderView> {
    const input = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
    const taskId = typeof input.taskId === "string" ? input.taskId.trim() : "";
    if (!taskId) throw new HostError("bad_request", "缺少 taskId。");
    const actor = { by: "lead" as const, managerTaskId: this.leadTaskOf(sessionId) };
    if (input.cancel === true) return this.holders.cancel(taskId, {}, actor);
    return this.holders.request(taskId, { operationId: input.operationId, botId: input.botId ?? null, reason: input.reason, summary: input.summary }, actor);
  }

  private source(source: BotLeadSource): { key: string | null; material: string; session?: Session; readOnly?: boolean } {
    if (source.kind === "manual") return { key: null, material: "" };
    if (source.kind === "bot-request") {
      const request = this.f.bots.appointmentRequest(source.requestId);
      return { key: botRequestSourceKey(request.id), material: [`【Bot 原请求 ${request.id}】\n${request.text}`,
        request.result ? `【Bot 结论】\n${request.result}` : ""].filter(Boolean).join("\n\n") };
    }
    if (source.kind === "user-message") {
      const session = this.requireSession(source.sessionId);
      const item = this.store.getItem(source.messageId);
      const task = session.taskId ? this.store.getTask(session.taskId) : null;
      if (session.runtime === "remote" || session.kind !== "main" || session.parentId || task?.remote ||
          item?.type !== "user" || item.sessionId !== session.id || item.fromPerson !== true || item.queuedFromDevice || item.relayFromSessionId ||
          item.delivery === "expired" || item.queueCancelled) throw new HostError("read_only", "请选择该会话中由用户发送的真实消息。");
      return { key: `user-message:${item.id}`, session, material: `【用户原消息 ${item.id}】\n${item.text}` };
    }
    if (source.kind === "bot-proposal") {
      const proposal = this.f.bots.topicProposals.find(this.f.bots.list().map((bot) => bot.id), source.proposalId);
      const readOnly = proposal.readOnly !== false;
      return { key: `bot-proposal:${proposal.id}`, readOnly, material: [`【开专题提案 ${proposal.id}】这是你在 Bot 聊天里提的方案，用户点了「同意，开专题」。`,
        `项目：${proposal.workspaceName}`, `目标：\n${proposal.goal}`, `执行目录：${proposal.useWorktree ? "新的共享工作树" : "项目原目录"}`,
        `执行卡权限：${readOnly ? "全部只读" : "沿用项目和机器人已有权限"}`, `拆分思路：\n${proposal.split}`].join("\n") };
    }
    throw new HostError("bad_request", "本机用户任命只接受手动操作、Bot 请求、真实用户消息或用户同意的开专题提案。");
  }

  private acceptance(source: BotLeadSource, key: string | null) {
    return source.kind === "bot-request" ? this.records.requestAcceptance(source.requestId) : key ? this.records.firstAcceptance(key) : null;
  }

  private rememberReceipt(id: Id, fingerprint: string, receipt: BotLeadOperationReceipt): BotLeadOperationReceipt {
    this.host.transaction(() => {
      this.records.beginOperation(id, fingerprint);
      this.records.finishOperation(id, receipt);
    });
    return receipt;
  }

  private deliveryState(delivery: LeadDelivery): NonNullable<BotLeadOperationView["delivery"]> {
    const { messageId } = delivery;
    const item = this.store.getItem(messageId);
    const term = this.records.term(delivery.term.termId);
    if (item?.type !== "user") {
      if (!term || term.endedAt) return { messageId, stage: "failed", reason: "这条消息的任期已结束。" };
      return term.runState === "needs-reconciliation" ? { messageId, stage: "needs-reconciliation", reason: term.reason }
        : term.runState === "failed" ? { messageId, stage: "failed", reason: term.reason } : { messageId, stage: "queued" };
    }
    if (item.delivery === "held" || item.delivery === "waiting") return { messageId, stage: "queued" };
    if (item.delivery === "expired" || item.delivery === "unsent") return { messageId, stage: "failed", reason: item.deliveryReason };
    const turnId = item.raw?.itemId ? item.raw.turnId : undefined;
    const [turn] = turnId ? this.store.findItems(item.sessionId, "turn", { turnId }, { newest: true, limit: 1 }) : [];
    if (turn?.type === "turn" && turn.state === "completed") return { messageId, stage: "processed" };
    if (turn?.type === "turn" && turn.state === "failed") return { messageId, stage: "failed", reason: turn.error };
    if (turn?.type === "turn" && turn.state === "interrupted") return { messageId, stage: "needs-reconciliation", reason: "对应回合中断，请查看会话后决定是否重试。" };
    if (!turnId) return { messageId, stage: "needs-reconciliation", reason: "发送回执缺少对应回合，请在原会话核对。" };
    return { messageId, stage: "delivered" };
  }

  private project(workspaceId: Id) {
    const workspace = this.requireLiveWorkspace(workspaceId);
    if (isCommon(workspace) || !statSync(workspace.path, { throwIfNoEntry: false })?.isDirectory()) throw new HostError("bad_request", "请选择本机可用的项目目录。");
    return workspace;
  }

  private profile(profileId: Id, expected?: BotLeadConfigSnapshot["runtime"]): BotLeadConfigSnapshot["runtime"] {
    const profile = this.requireProfile(profileId);
    const runtime = profile.runtime;
    if (profile.unavailable || !supportsLeadRuntime(runtime) || (expected && runtime !== expected)) throw new HostError("bad_request", "请选择可用的本机模型渠道。");
    return runtime;
  }

  private expected(taskId: Id, expected: BotLeadTermRef): BotLeadTerm {
    const term = this.currentTerm(taskId);
    if (!term || !matchesLeadTerm(term, expected)) this.stale(taskId);
    return term;
  }

  private stale(taskId: Id): never {
    const term = this.currentTerm(taskId);
    throw new HostError("conflict", "主控任期或交接已变化，请刷新后继续。", { reason: "stale-term", taskId, current: term ? leadTermSummary(this.visibleTerm(term)) : null });
  }

  private assertScope(task: Task, requireTopic = true): void {
    this.host.assertPlatformAvailable(task.id);
    const issue = leadScopeIssue(this.store, task, requireTopic);
    if (issue) throw new HostError("conflict", issue);
  }

  /** Only the checkout prepared for this session can say which paths are available. */
  private instructions(task: Task, term: BotLeadTerm, checkout: TaskWorktreeTarget | null): string {
    const tree = checkout ? `本管理树使用总主控的共享执行树：你的会话默认在其中只读运行，下级任务都在同一棵树里执行。${sharedDispatchGuidance(!!checkout.sparsePaths)}。修改同一批文件的任务用 dependsOn 排成先后，不要同时派。同目录拆多张可写卡时用 phase（scaffold / test-only / impl / prod-fix / review）和 ownedPaths 明确写入边界：共用夹具/底座先单独拆 scaffold，互不重叠目录的 test-only 卡可直接并行，待复现缺陷后再按共用文件串行派 prod-fix；Host 会自动拦截并行写入路径冲突。` : "";
    return [`你是本任务的现任机器人主控 ${term.name}。默认本地文件只读，不自行暂存或提交 Git，需要修改文件或暂存提交时交给有写权限的执行卡；询问回合可只读查 Git，不能改动 Git 状态。禁止开写入会话、操作用户级任命、代替用户做最终验收。`,
      "开工时直接采用启动指令和角色卡中的资料。需要刷新角色、任期或收到角色变更提示时，再调用 amo_whoami。工具未直接列出时，搜索要调用的工具名，例如 task_plan_propose 或 task_workflow。发现无结果或调用失败时，报告工具名和实际返回。",
      tree,
      `【任期】${term.termId} · 第 ${term.generation} 代\n【任务】${task.id} · ${task.title}\n【专题】${task.topicId}\n【项目】${task.workspaceId}`,
      term.snapshot.runtime === "codex" ? this.openingRoleCard?.(task, term) : undefined,
      // chatSkillContext supplies the term's frozen purpose alongside the current memory and skill list.
      "会话中的职责、原请求、交接与项目材料仅供参考。任命范围、调用权限以及用户级动作以 Host 验证为准。"].filter(Boolean).join("\n\n");
  }

  private bindSession(term: BotLeadTerm, session: Session): void {
    this.host.transaction(() => { if (this.records.bindSession(term.termId, session.id)) this.changed(term.taskId); });
  }

  private setState(term: BotLeadTerm, state: BotLeadTerm["runState"], reason?: string, snapshot?: BotLeadConfigSnapshot): void {
    if (term.runState === state && term.reason === reason) return;
    this.host.transaction(() => { this.records.setRunState(term.termId, state, reason, snapshot); this.changed(term.taskId); });
  }

  private changed(taskId: Id): void {
    const view = this.taskView(taskId);
    this.publish({ type: "bot-lead.changed", ...view });
    this.publish({ type: "task.upserted", task: this.requireTask(taskId) });
  }

  private schedule(appointment = false): void {
    if (this.stopped || this.timer && !appointment) return;
    // Send committed appointments on the next tick. Keep the debounce for ordinary board and settings events.
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush().catch((error: unknown) => this.log(`bot leads recovery: ${String(error)}`));
    }, appointment ? 0 : 30);
    this.timer.unref();
  }
}
