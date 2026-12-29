import { workOrder } from "../../store/work-order.js";
import { executionOwner } from "../../store/execution-owner.js";
import { pluginEnabled } from "../../plugins/ports.js";
import { statSync } from "node:fs";
import type { BotLeadHandoffBlocker, Id, Session, Task, TaskHolderSwitchInput, TaskHolderView } from "@amo-studio/protocol";
import { Feature, type FeatureHost } from "../../core/feature.js";
import { HostError } from "../../core/shared.js";
import { leadFingerprint } from "../../store/bot-leads.js";
import { holderSwitch, holderSwitchView, pendingHolderSwitches, saveHolderSwitch, type GorillaAssignment, type HolderSwitchPending, type HolderSwitchRecord } from "../../store/holder-switch.js";
import { dispatchPermissionId } from "../../runtime/permissions.js";
import { TASK_EXECUTOR_PREFIX } from "../../store/kv-keys.js";
import { orderWorkerWorkspaceId } from "../../store/work-order-identity.js";
import { taskExecutionNetworkAccess, taskExecutionPermission } from "../../store/task-execution-permission.js";
import { dispatchExecutionRule, executionGrant, saveExecutionGrant } from "../../store/execution-policy.js";
import { enabledExecutorBot, saveTaskExecutor, taskExecutor, type TaskExecutor } from "../botdata/data.js";
import { directTaskCwd, recordedWorktrees, worktreePathKey } from "../checkout/registry.js";

/** What 换持卡人 borrows from the lead handover: when a card is idle, and how its handoff is written. */
export interface HolderSwitchDeps {
  stopped(): boolean;
  activeTerm(id: Id): Id | undefined;
  blockers(taskId: Id): BotLeadHandoffBlocker[];
  handoff(task: Task, sessions: Session[], summary: string): Promise<string>;
  records(task: Task, sessions: Session[], text: string, heading: string): string;
  schedule(): void;
}

/**
 * Who asks for the switch (step 3, 2026-12-11): the person in Studio, or the card's direct lead through task_holder_set,
 * which must give a reason (shown on the card, like a lead's dispatch reason).
 */
export type HolderSwitchActor = { by: "person"; gorilla?: GorillaAssignment } | { by: "lead"; managerTaskId: Id };

const REASON_MAX = 500;
const SUMMARY_MAX = 8000;
const DEFAULT_SUMMARY = "这张卡换了持卡人。先读原会话证据和最近交付，核对未提交改动，再接着做。";

/**
 * 换持卡人 on an execution card (Bot 持卡 step 2, 2026-12-11, plans/bot-card-holder.md). Like the lead handover: it
 * waits for the card's turn and open requests to end, then in one transaction archives the card's sessions, rewrites
 * the holder record with the next generation and retargets a queued start. A card that was in progress starts again
 * with the new holder; one in 待办 or the start queue just changes hands. Lead cards keep the lead handover.
 */
export class HolderSwitches extends Feature<"sessions" | "tasks" | "taskPlans"> {
  private readonly starting = new Set<Id>();
  private readonly refreshing = new Set<Id>();
  assignmentApproved?: (receiptKey: string, taskId: Id, botId: Id) => boolean;

  constructor(host: FeatureHost<"sessions" | "tasks" | "taskPlans">, private readonly deps: HolderSwitchDeps) { super(host); }

  /** A refresh is narrower than changing holders. Never dispatch from a timeout or a stop request alone. */
  async refreshWorker(task: Task, original: Session, turnItemId: Id, termId: Id, planHash: string, summary: string, unchanged: (before: boolean) => boolean): Promise<void | "busy"> {
    const taskId = task.id, managerTaskId = task.managerTaskId;
    const operationId = `refresh-${taskId}-${planHash}`;
    const turn = this.store.getItem(turnItemId);
    if (!managerTaskId || turn?.type !== "turn" || !turn.turnId?.trim() || turn.retry ||
        turn.messagePurpose === "inquiry" || turn.messagePurpose === "notification" || turn.sessionId !== original.id || !original.cwd ||
        !["codex", "claude"].includes(original.runtime)) throw new HostError("conflict", "当前会话无法校验指定回合，保留原卡。");
    const waiting = task.holderSwitch;
    if (this.refreshing.has(taskId) || !waiting && holderSwitch(this.store, taskId)?.done === operationId)
      throw new HostError("conflict", "本计划已尝试过新上下文，请直属主控核对职责和可用持卡人后调整分工。");
    const networkAccess = taskExecutionNetworkAccess(this.store, taskId);
    const refresh = { from: original.id, planHash, termId, networkAccess, appointed: !!waiting };
    let lastSeq = this.store.listLastItems(original.id, 1)[0]?.seq ?? turn.seq;
    const request = holderSwitch(this.store, taskId);
    const requested = request?.pending;
    const safe = (before: boolean) => {
      const current = this.requireTask(taskId), session = executionOwner(this.store, taskId);
      const order = workOrder(this.store, taskId);
      const pending = holderSwitch(this.store, taskId)?.pending;
      const sameRequest = waiting ? pending?.operationId === waiting.operationId && pending.state === "waiting" &&
        pending.by === "lead" && pending.managerTaskId === managerTaskId && !!pending.botId &&
        pending.botId === waiting.to?.id && pending.requestedAt === waiting.requestedAt && !pending.gorilla &&
        pending.stoppingTurn === (before && !stopping ? undefined : turnItemId) : !pending;
      const [latest] = this.store.findItems(original.id, "turn", {}, { newest: true, limit: 1 });
      if (this.deps.stopped() || this.host.platformUnavailable(taskId) || this.deps.activeTerm(managerTaskId) !== termId ||
          !order?.approved || !order.sharedCheckout || order.planHash !== planHash || !order.hasMember(taskId) ||
          current.column !== "doing" || current.managerTaskId !== managerTaskId || current.workspaceId !== task.workspaceId ||
          !sameRequest || this.f.taskPlans.isPending(taskId) || this.f.tasks.hasStartingSession(taskId) ||
          this.liveSessions(taskId).length !== 1 || session?.id !== original.id || session.writer !== "workbench" ||
          session.cwd !== original.cwd || session.profileId !== original.profileId || session.runtimeRef !== original.runtimeRef ||
          session.runtime !== original.runtime || session.options.permission !== dispatchPermissionId(session.runtime, "workspace-write") ||
          taskExecutionNetworkAccess(this.store, taskId) !== networkAccess ||
          leadFingerprint(session.options) !== leadFingerprint(original.options) || session.goal?.status === "active" || session.wake?.loop || session.wake?.limit ||
          this.f.sessions.inbox.isPaused(session.id) || this.f.sessions.isInterrupting(session.id) || this.f.sessions.inbox.isDispatching(session.id) ||
          this.runtime.hasPendingDispatch?.(session.id) || this.runtime.exclusiveTurn?.(session.id) ||
          this.store.listItems(session.id, lastSeq).some(item => item.type !== "notice" && item.type !== "reasoning" &&
            // Some runtimes flush the outgoing turn's text with the interrupt. The turn id and
            // persisted interrupted state below still have to agree. Never ignore new work.
            (before || item.type !== "agent")) ||
          latest?.type !== "turn" || latest.id !== turnItemId || latest.turnId !== turn.turnId || latest.retry || latest.interruptedByRestart ||
          latest.state !== (before ? "running" : "interrupted") ||
          (before ? session.status !== "running" : !["idle", "interrupted"].includes(session.status)) ||
          this.deps.blockers(taskId).some(b => !before || b.kind !== "turn") ||
          this.store.findItems(session.id, "tool", { status: "running" }).some(row => row.seq > turn.seq) ||
          this.store.findItems(session.id, "compaction", { state: "running" }).some(row => row.seq > turn.seq) ||
          this.store.listDecisions({ state: "open" }).some(d => d.taskId === taskId || d.routedToTaskId === taskId) ||
          this.f.tasks.resourceQueues.some(q => q.holdsTask(taskId) || q.entries().some(e => e.sessionId === session.id && e.state !== "failed")) ||
          taskExecutionPermission(this.store, taskId) !== "workspace-write" || !unchanged(before))
        throw new HostError("conflict", "回合、任务归属、工作树或在途操作已变化，未启动第二个执行会话。");
      this.assertSwitchable(current);
    };
    this.refreshing.add(taskId);
    let stopping = false;
    try {
      // A queued appointment owns the successor and its handoff. Validate it before stopping
      // the old turn, then leave the original request for switchWhenIdle to recheck and run.
      if (waiting?.to) {
        this.f.taskPlans.assertTeamHolder(task, waiting.to.id);
        await this.target(task, waiting.to.id, "lead");
      }
      const status = waiting ? "" : await this.deps.handoff(task, [original], summary);
      // Commands and MCP tools can settle while we resolve the incoming holder. Freeze the sequence
      // again immediately before interruption. Anything arriving afterwards still blocks retirement.
      if (this.store.findItems(original.id, "tool", { status: "running" }).some(row => row.seq > turn.seq) ||
          this.store.findItems(original.id, "compaction", { state: "running" }).some(row => row.seq > turn.seq)) return "busy";
      const arrivals = this.store.listItems(original.id, lastSeq);
      if (arrivals.every(row => row.type === "notice" || row.type === "reasoning" || row.type === "tool" && row.status !== "running" &&
          row.kind !== "edit" && !row.files?.length && !row.scriptWrites?.some(file => file.result !== "unchanged")))
        lastSeq = arrivals.at(-1)?.seq ?? lastSeq;
      safe(true);
      if (waiting && request && requested) saveHolderSwitch(this.store, { ...request, pending: { ...requested, stoppingTurn: turnItemId } });
      stopping = true;
      // Require both transport acknowledgement and a durable terminal state, in either order.
      await new Promise<void>((resolve, reject) => {
        let acknowledged = false, settled = false;
        const finish = (error?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          this.host.off("event", inspect);
          if (error) reject(error); else resolve();
        };
        const inspect = () => {
          if (this.deps.stopped() || !this.store.db.isOpen) return finish(new Error("工作台已关闭"));
          if (!acknowledged) return;
          const item = this.store.getItem(turnItemId);
          if (item?.type !== "turn" || item.state !== "running" && this.store.getSession(original.id)?.status !== "running") finish();
        };
        const timer = setTimeout(() => finish(new Error("停止回合未获确认，保留原执行会话。")), 30_000).unref();
        this.host.on("event", inspect);
        try {
          void this.runtime.interrupt(original.id, { expectedTurnId: turn.turnId, beforeHandoff: () => {
            if (settled) throw new HostError("conflict", "本次交接检查已经结束。");
            safe(true);
          } })
            .then(() => { acknowledged = true; inspect(); }, error => finish(new Error(String(error))));
        } catch (error) { finish(new Error(String(error))); }
      });
      safe(false);
      if (waiting) {
        // Revalidate after both asynchronous handoff steps, immediately before retiring the owner.
        const current = holderSwitch(this.store, taskId)!;
        await this.switchWhenIdle({ ...current, pending: { ...current.pending!, summary: [current.pending!.summary, summary].filter(Boolean).join("\n") } },
          { refresh, check: () => safe(false) });
        if (holderSwitch(this.store, taskId)?.done !== waiting.operationId)
          throw new HostError("conflict", "原换人请求或交接条件已变化，保留原执行会话。");
        return;
      }
      const record = holderSwitch(this.store, taskId), executor = taskExecutor(this.store, taskId);
      const handoff = this.deps.records(task, [original], status, "原卡更换执行上下文");
      const handoffBrief = status.length > summary.length ? this.deps.records(task, [original], summary, "原卡更换执行上下文") : undefined;
      const archived = this.host.transaction(() => {
        const rows = this.store.archiveSubtree(original.id);
        saveHolderSwitch(this.store, { taskId, generation: (record?.generation ?? executor?.generation ?? 1) + 1,
          retired: [...record?.retired ?? [], original.id], done: operationId,
          pending: { operationId, state: "starting", managerTaskId, requestedAt: new Date().toISOString(), handoff, handoffBrief,
            refresh, botId: executor?.bot.id ?? null, to: executor?.bot ?? null,
            reason: "直属主控已核对进展并要求保留原模型和工作树，改用新上下文。" } });
        for (const row of rows) this.publish({ type: "session.upserted", session: this.requireSession(row.id) });
        this.changed(taskId);
        return rows;
      });
      void this.runtime.finishArchive?.(archived).catch(error => this.log(`worker refresh archive: ${String(error)}`));
    } catch (error) {
      if (waiting && stopping && !this.deps.stopped() && this.store.db.isOpen) {
        const record = holderSwitch(this.store, taskId), latest = this.store.getItem(turnItemId);
        if (record?.pending?.operationId === waiting.operationId && record.pending.stoppingTurn === turnItemId) {
          const completed = latest?.type === "turn" && latest.state === "completed";
          saveHolderSwitch(this.store, { ...record, pending: { ...record.pending, stoppingTurn: undefined,
            ...(!completed && { state: "failed", error: "未确认安全停止或交接条件已变化。请核对原卡，取消旧换人请求后再继续或重新申请。" }) } });
          this.changed(taskId);
        }
      }
      throw error;
    } finally {
      this.refreshing.delete(taskId);
      if (!this.deps.stopped()) this.deps.schedule();
    }
  }

  view(taskId: Id): TaskHolderView {
    const task = this.requireTask(taskId);
    const record = holderSwitch(this.store, taskId);
    const executor = taskExecutor(this.store, taskId);
    const pending = record?.pending;
    return {
      taskId, generation: record?.generation ?? executor?.generation ?? 1,
      ...(executor && !task.lead ? { holderBot: executor.bot } : {}),
      ...(pending ? { switch: holderSwitchView(pending) } : {}),
      blockers: pending?.state === "waiting" ? this.deps.blockers(taskId) : [],
    };
  }

  gorillaAssignment(task: Task, botId: Id): GorillaAssignment["execution"] {
    if (!this.f.taskPlans.isPending(task.id) && (task.column !== "doing" || !this.liveSessions(task.id).length)) return null;
    const executor = this.f.tasks.botExecutor(botId);
    const grant = taskExecutionPermission(this.store, task.id);
    const permission = grant ? dispatchPermissionId(this.requireProfile(executor.profileId).runtime, grant) : executor.options.permission;
    if (!permission) throw new HostError("conflict", "无法确认目标 Bot 的执行权限。");
    return { profileId: executor.profileId, permission, networkAccess: taskExecutionNetworkAccess(this.store, task.id) };
  }

  private checkGorillaAssignment(task: Task, approval: GorillaAssignment, target?: TaskExecutor): void {
    if (!target || task.workspaceId !== approval.workspaceId) throw new HostError("conflict", "指派项目或目标已变化，请重新发起指派。");
    const current = this.gorillaAssignment(task, target.bot.id);
    const expected = approval.execution;
    if (current?.profileId !== expected?.profileId || current?.permission !== expected?.permission || current?.networkAccess !== expected?.networkAccess ||
        (expected && (target.profileId !== expected.profileId || target.options.permission !== expected.permission))) {
      throw new HostError("conflict", "指派后的启动方式或执行权限已变化，请重新发起指派。");
    }
  }

  async request(taskId: Id, raw: unknown, actor: HolderSwitchActor = { by: "person" }, beforeSave?: () => void): Promise<TaskHolderView> {
    this.host.assertPlatformAvailable(taskId);
    const input = switchInput(raw);
    const task = this.requireTask(taskId);
    const record = holderSwitch(this.store, taskId);
    if (record?.pending?.operationId === input.operationId || record?.done === input.operationId) return this.view(taskId);
    this.assertActor(task, actor);
    if (actor.by === "lead" && !input.reason) throw new HostError("bad_request", "主控换持卡人要写 reason：为什么换，会显示在卡上。");
    this.assertSwitchable(task);
    if (record?.pending && record.pending.state !== "failed") throw new HostError("conflict", "这张卡已有一次换持卡人没有完成，请先取消它。");
    const executor = taskExecutor(this.store, taskId);
    if (input.botId === null && !executor) throw new HostError("bad_request", "这张卡没有持卡 Bot。");
    if (input.botId !== null && input.botId === executor?.bot.id &&
        (actor.by !== "person" || actor.gorilla || (!enabledExecutorBot(this.store, input.botId).assignmentPolicy && (!executor.assignment || executor.options.executionMode === enabledExecutorBot(this.store, input.botId).executionMode)))) throw new HostError("bad_request", "这个 Bot 已经持有这张卡。");
    this.f.taskPlans.assertTeamHolder(task,input.botId);
    const next = input.botId === null ? undefined : await this.target(task, input.botId, actor.by);
    // The check awaited the channel's choices: another request or the card may have moved meanwhile.
    const latest = holderSwitch(this.store, taskId);
    if (latest?.pending?.operationId === input.operationId || latest?.done === input.operationId) return this.view(taskId);
    if (latest?.pending && latest.pending.state !== "failed") throw new HostError("conflict", "这张卡已有一次换持卡人没有完成，请先取消它。");
    const current = this.requireTask(taskId);
    this.assertActor(current, actor);
    this.assertSwitchable(current);
    if (actor.by === "person" && actor.gorilla) this.checkGorillaAssignment(current, actor.gorilla, next);
    if (latest?.generation !== record?.generation) throw new HostError("conflict", "持卡人已变化，请刷新后重试。");
    const pending: HolderSwitchPending = {
      operationId: input.operationId, botId: input.botId, to: next?.bot ?? null, state: "waiting", requestedAt: new Date().toISOString(),
      ...(input.reason ? { reason: input.reason } : {}), ...(input.summary ? { summary: input.summary } : {}), ...(actor.by === "lead" ? actor : { gorilla: actor.gorilla }),
    };
    this.host.transaction(() => {
      beforeSave?.();
      saveHolderSwitch(this.store, { taskId, generation: latest?.generation ?? executor?.generation ?? 1, retired: latest?.retired ?? [], pending });
    });
    this.changed(taskId);
    this.deps.schedule();
    return this.view(taskId);
  }

  /** The person cancels by the operation id; the direct lead (task_holder_set with cancel) cancels whichever one waits. */
  cancel(taskId: Id, raw: unknown, actor: HolderSwitchActor = { by: "person" }): TaskHolderView {
    this.host.assertPlatformAvailable(taskId);
    const operationId = raw && typeof raw === "object" ? (raw as { operationId?: unknown }).operationId : undefined;
    const record = holderSwitch(this.store, taskId);
    if (actor.by === "lead") this.assertActor(this.requireTask(taskId), actor);
    if (!record?.pending || (operationId !== undefined || actor.by === "person") && record.pending.operationId !== operationId) return this.view(taskId);
    if (record.pending.state === "starting") throw new HostError("conflict", "已经换好持卡人，正在开新会话，不能再取消。");
    saveHolderSwitch(this.store, { ...record, pending: undefined });
    this.changed(taskId);
    return this.view(taskId);
  }

  /** Cold recovery and event-driven progress: called from the lead handover's flush. */
  pendingTaskIds(): Id[] { return pendingHolderSwitches(this.store).map(row => row.taskId); }

  async advance(): Promise<void> {
    for (const id of this.pendingTaskIds()) await this.advanceTask(id);
  }

  async advanceTask(id: Id): Promise<void> {
    if (this.deps.stopped()) return;
    const record = holderSwitch(this.store, id), pending = record?.pending;
    if (!pending || this.refreshing.has(id) || pending.state === "failed" || this.host.platformUnavailable(id) || pending.gorilla && !pluginEnabled(this.store, "chat")) return;
    try {
      if (pending.stoppingTurn) throw new HostError("conflict", "未确认旧回合停止，请核对原会话后重试换人。");
      if (pending.state === "waiting") await this.switchWhenIdle(record);
      else await this.startNewHolder(record);
    } catch (error) {
      if (this.deps.stopped()) return;
      const current = holderSwitch(this.store, id);
      if (current?.pending?.operationId !== pending.operationId) return;
      saveHolderSwitch(this.store, { ...current, pending: { ...current.pending, state: "failed", error: error instanceof Error ? error.message : String(error) } });
      this.changed(id);
    }
  }

  private async switchWhenIdle(record: HolderSwitchRecord, takeover?: { refresh: NonNullable<HolderSwitchPending["refresh"]>; check(): void }): Promise<void> {
    const pending = record.pending!;
    const task = this.store.getTask(record.taskId);
    if (!task || task.archivedAt) {
      if (task) saveHolderSwitch(this.store, { ...record, pending: undefined });
      return;
    }
    const idle = () => !this.deps.stopped() && (!!takeover || !this.refreshing.has(task.id)) &&
      !this.f.tasks.hasStartingSession(task.id) && !this.deps.blockers(task.id).length;
    if (!idle()) return;
    const before = this.liveSessions(task.id);
    const handoff = before.length ? await this.deps.handoff(task, before, pending.summary ?? DEFAULT_SUMMARY) : "";
    const current = this.requireTask(task.id);
    if (holderSwitch(this.store, task.id)?.pending?.operationId !== pending.operationId || !idle() ||
        leadFingerprint(before) !== leadFingerprint(this.liveSessions(task.id))) return;
    this.assertSwitchable(current);
    const generation = record.generation + 1;
    const next = pending.botId === null ? undefined : { ...await this.target(current, pending.botId, pending.by ?? "person", generation), ...(pending.reason ? { reason: pending.reason } : {}) };
    // The check awaited too: the same conditions as before it.
    if (holderSwitch(this.store, task.id)?.pending?.operationId !== pending.operationId || !idle() ||
        leadFingerprint(before) !== leadFingerprint(this.liveSessions(task.id))) return;
    // Starts again only where work was going on: a card in 待办 or the start queue just changes hands (decision 1).
    const latest = this.requireTask(task.id);
    takeover?.check();
    this.assertSwitchable(latest);
    this.f.taskPlans.assertTeamHolder(latest,pending.botId);
    if (pending.gorilla) {
      this.checkGorillaAssignment(latest, pending.gorilla, next);
      if (!next || !this.assignmentApproved?.(pending.gorilla.receiptKey, latest.id, next.bot.id)) {
        throw new HostError("conflict", "猩球指派授权已变化，请重新发起指派。");
      }
    } else if (/^gorilla-[a-f0-9]{64}$/u.test(pending.operationId) && next && this.gorillaAssignment(latest, next.bot.id)) {
      // Older pending requests did not record an approval for automatic execution.
      throw new HostError("conflict", "旧猩球指派没有自动开工的确认记录，请重新发起指派。");
    }
    if (pending.managerTaskId) this.assertActor(latest, { by: "lead", managerTaskId: pending.managerTaskId });
    if (latest.workspaceId !== current.workspaceId || latest.managerTaskId !== current.managerTaskId) {
      throw new HostError("conflict", "任务项目或直属主控已变化，请重新申请交接。");
    }
    const restart = !!next && latest.column === "doing" && before.length > 0 && !this.f.taskPlans.isPending(current.id);
    const cwd = restart ? this.directCwd(latest, before) : undefined;
    const text = restart ? this.deps.records(latest, before, handoff, "换持卡人交接") : undefined;
    const brief = restart && handoff.length > (pending.summary ?? DEFAULT_SUMMARY).length
      ? this.deps.records(latest, before, pending.summary ?? DEFAULT_SUMMARY, "换持卡人交接") : undefined;
    const archived = this.host.transaction(() => {
      const oldGrant = executionGrant(this.store, current.id);
      // Previously archived sessions also belonged to the outgoing holder. archiveSubtree returns only changed rows.
      const retiring = this.store.listSessions({ taskId: current.id }).filter((s) => !s.holderRetired);
      const old = before.filter((s) => !s.parentId).flatMap((s) => this.store.archiveSubtree(s.id));
      if (next) {
        saveTaskExecutor(this.store, current.id, next);
        this.f.taskPlans.retargetPending(current.id, next.profileId, next.options);
      } else {
        this.store.deleteKv(TASK_EXECUTOR_PREFIX + current.id);
        this.f.taskPlans.forgetPendingHolderPermission(current.id);
      }
      saveHolderSwitch(this.store, {
        taskId: current.id, generation, retired: [...record.retired, ...retiring.map((s) => s.id)],
        pending: text ? { ...pending, stoppingTurn: undefined, refresh: takeover?.refresh, state: "starting", handoff: text, handoffBrief: brief, cwd: cwd ?? null } : undefined, done: pending.operationId,
      });
      if (oldGrant) saveExecutionGrant(this.store, this.requireTask(current.id), next?.assignment?.mode === "project"
        ? { source: "default", mode: next.options.executionMode === "standard" ? "standard" : oldGrant.mode, profileId: next.profileId, runtime: next.runtime } : undefined);
      // Published after the record lists them as retired, so the pushed rows carry holderRetired (step 3b, 2026-12-11).
      for (const s of retiring) this.publish({ type: "session.upserted", session: this.store.getSession(s.id)! });
      this.changed(current.id);
      return old;
    });
    if (archived.length) void this.runtime.finishArchive?.(archived).catch((error: unknown) => this.log(`holder switch archive: ${String(error)}`));
    if (text && !takeover && !this.deps.stopped()) await this.startNewHolder(holderSwitch(this.store, current.id)!);
  }

  private directCwd(task: Task, sessions: Session[]): string | undefined {
    // Managed cards get their own checkout from the normal session start path. A direct checkout is tied to
    // the original main session, so never silently fall back to the project if its registration has disappeared.
    const trees = this.f.taskPlans.worktrees;
    if (trees.sharesTree(task.id) || trees.hasOwnCheckout(task.id) || workOrder(this.store, task.id) || orderWorkerWorkspaceId(this.store, task.id)) return;
    return directTaskCwd(this.store, task.id, this.requireLiveWorkspace(task.workspaceId), sessions);
  }

  private async startNewHolder(record: HolderSwitchRecord): Promise<void> {
    const pending = record.pending!;
    const executor = taskExecutor(this.store, record.taskId);
    if (this.starting.has(record.taskId)) return;
    const previous = pending.refresh && this.requireSession(pending.refresh.from);
    const target = pending.refresh?.appointed ? executor : previous ?? executor;
    if (!target || !pending.handoff || (executor?.bot.id ?? null) !== pending.botId) throw new HostError("conflict", "持卡人或交接记录已变化，请核对任务。");
    const task = this.requireTask(record.taskId);
    const handoff = pending.handoff;
    const messageId = `holder-handoff-${task.id}-${record.generation}`;
    const existing = pending.sessionId ? this.requireSession(pending.sessionId) : this.liveSessions(task.id).find((s) => !s.parentId && s.kind === "main");
    const workspace = this.requireLiveWorkspace(task.workspaceId);
    // Older pending records did not keep a directory. Recover it only from the last switch's outgoing sessions.
    const cwd = pending.cwd === undefined ? this.directCwd(task, this.store.listSessions({ taskId: task.id })
      .filter((s) => s.archivedAt && s.archivedAt >= pending.requestedAt && record.retired.includes(s.id))) : pending.cwd ?? undefined;
    const check = () => {
      if (this.deps.stopped()) throw new HostError("conflict", "工作台正在关闭。");
      if (pending.refresh) {
        const current = this.requireTask(task.id), order = workOrder(this.store, task.id);
        if (!previous?.archivedAt || !previous.holderRetired || !previous.cwd || previous.taskId !== task.id ||
            current.column !== "doing" || !current.managerTaskId || current.managerTaskId !== pending.managerTaskId ||
            current.workspaceId !== previous.workspaceId || this.deps.activeTerm(current.managerTaskId) !== pending.refresh.termId ||
            !order?.approved || !order.sharedCheckout || order.planHash !== pending.refresh.planHash || !order.hasMember(task.id) ||
            taskExecutionPermission(this.store, task.id) !== "workspace-write" || this.f.sessions.inbox.isPaused(previous.id) ||
            taskExecutionNetworkAccess(this.store, task.id) !== !!pending.refresh.networkAccess ||
            target.options.permission !== dispatchPermissionId(this.requireProfile(target.profileId).runtime, "workspace-write"))
          throw new HostError("conflict", "原卡授权或批准版本变化，已暂停接手。");
        this.assertSwitchable(current);
      }
      if (cwd && (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory() || !recordedWorktrees(this.store).some(({ record: tree }) =>
          tree.taskId === task.id && tree.workspaceId === task.workspaceId && worktreePathKey(tree.cwd) === worktreePathKey(cwd)))) {
        throw new HostError("conflict", "原执行会话的独立工作树不可用，请先恢复原目录。");
      }
      if (holderSwitch(this.store, task.id)?.pending?.operationId !== pending.operationId) throw new HostError("conflict", "交接记录已变化，请核对任务。");
    };
    check();
    this.starting.add(record.taskId);
    try {
      // A crash can leave an empty session, or an inbox item already in flight. Reuse both by durable identity.
      const session = existing ?? await this.f.tasks.startSession({ taskId: task.id, topicId: null }, workspace,
        { profileId: target.profileId, options: target.options }, cwd, check);
      check();
      if (session.archivedAt || session.taskId !== task.id || session.workspaceId !== workspace.id || session.profileId !== target.profileId ||
          (previous && (session.cwd !== previous.cwd || session.options.permission !== target.options.permission || session.options.model !== target.options.model)) ||
          (cwd && (!session.cwd || worktreePathKey(session.cwd) !== worktreePathKey(cwd)))) {
        throw new HostError("conflict", "交接会话已失效，请核对工作目录和模型渠道。");
      }
      // Older Hosts sent the handoff as the first input without reserving an inbox ID.
      if (!pending.sessionId && existing && this.store.findItems(session.id, "user").some((item) => item.type === "user" && item.text.includes(handoff) && !item.delivery)) {
        this.finish(record);
        return;
      }
      if (!pending.sessionId) saveHolderSwitch(this.store, { ...record, pending: { ...pending, sessionId: session.id } });
      const compact = pending.handoffBrief ? { summary: pending.handoffBrief + "\n原工作目录及 Git 状态见原文，接手前核对未提交改动。" } : undefined;
      await this.f.sessions.inbox.put(session.id, handoff, undefined, messageId, { purpose: "work", communication: { kind: "handoff", compact } });
      if (this.deps.stopped()) return;
      const item = this.store.getItem(messageId);
      if (item?.type !== "user" || item.delivery === "unsent" || item.delivery === "expired") throw new HostError("conflict", "交接消息未送达，请在新会话中核对后重新发送。");
      if (item.delivery) return;
    } finally { this.starting.delete(record.taskId); }
    this.finish(holderSwitch(this.store, record.taskId) ?? record);
  }

  private finish(record: HolderSwitchRecord): void {
    if (!record.pending) return;
    saveHolderSwitch(this.store, { ...record, pending: undefined });
    this.changed(record.taskId);
  }

  private assertSwitchable(task: Task): void {
    if (this.store.getKv("execution.wait:" + task.id)) throw new HostError("conflict", "请先完成或取消执行权限调整，再换持卡人。");
    if (task.botId) throw new HostError("bad_request", "Bot 的聊天不能作为执行卡指派或换持卡人。");
    if (task.archivedAt) throw new HostError("read_only", "已归档的卡不能换持卡人。");
    if (task.remote) throw new HostError("bad_request", "远程任务的副本不能换持卡人。");
    if (task.lead) throw new HostError("bad_request", "主控卡请用主控换任来换 Bot。");
    // The delivery's submitter has to match its holder (decision 3): return it or reopen the card first.
    if (task.column === "review" || task.column === "done") throw new HostError("conflict", "待验收或已完成的卡不能换持卡人。请先退回或重新开工，再换。");
  }

  /** The shared 持卡人硬检查 (taskPlans.holderExecutor): the same rules as a lead's dispatch with holderBotId. */
  private async target(task: Task, botId: Id, by: "person" | "lead", generation = 1): Promise<TaskExecutor> {
    const executionPermission = task.managerTaskId ? taskExecutionPermission(this.store, task.id) : undefined;
    const next = await this.f.taskPlans.holderExecutor(botId, { workspaceId: task.workspaceId, managerTaskId: task.managerTaskId ?? null, executionPermission, networkAccess: taskExecutionNetworkAccess(this.store, task.id) }, by, generation);
    const grant = executionGrant(this.store, task.id);
    if (executionPermission === "workspace-write" && workOrder(this.store, task.id)) {
      if (next.options.executionMode === "read-only" || next.options.executionMode === "standard")
        throw new HostError("read_only", "当前机器人无法在工单的独立执行环境中自主写入。");
      // The approved order owns the sandbox, even for a Bot with full access elsewhere.
      if (next.runtime === "codex") next.options = { ...next.options, permission: "workspace-write" };
      return next;
    }
    if (next.assignment?.mode === "project" && executionPermission === "workspace-write") {
      const manager = task.managerTaskId && this.store.getTask(task.managerTaskId);
      const policy = manager && dispatchExecutionRule(this.store, manager, task.workspaceId, next.options.executionMode);
      if (!policy || !grant || policy.mode === "read-only" || next.options.executionMode !== policy.mode ||
          grant.mode === "limited" && policy.mode !== "limited" || grant.mode === "standard" && policy.mode === "full") {
        throw new HostError("conflict", "换持卡人不能放宽原卡的权限，请先核对本卡和机器人的执行权限。");
      }
    } else if (grant && next.options.permission !== "workspace-write" && next.options.permission !== "read-only") {
      throw new HostError("conflict", "换持卡人会改变此卡的执行授权，请选择权限兼容的机器人。");
    }
    return next;
  }

  /** A lead switches only its direct cards (step 3 decision 4): a lead higher up goes through that card's own lead. */
  private assertActor(task: Task, actor: HolderSwitchActor): void {
    if (actor.by === "lead" && task.managerTaskId !== actor.managerTaskId) throw new HostError("read_only", "只有这张卡的直属主控能换它的持卡人。");
  }

  private liveSessions(taskId: Id): Session[] {
    return this.store.listSessions({ taskId }).filter((session) => !session.archivedAt);
  }

  private changed(taskId: Id): void {
    const task = this.store.getTask(taskId);
    if (task) this.publish({ type: "task.upserted", task });
  }
}

function switchInput(raw: unknown): TaskHolderSwitchInput {
  const input = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const { operationId, botId, reason, summary } = input;
  if (typeof operationId !== "string" || !operationId.trim() || operationId.length > 200) throw new HostError("bad_request", "缺少有效的 operationId。");
  if (botId !== null && (typeof botId !== "string" || !botId.trim() || botId.length > 200)) throw new HostError("bad_request", "请选择有效的 Bot，或传 null 取下 Bot。");
  if (reason !== undefined && reason !== null && (typeof reason !== "string" || reason.length > REASON_MAX)) throw new HostError("bad_request", `理由最多 ${REASON_MAX} 字。`);
  if (summary !== undefined && summary !== null && (typeof summary !== "string" || summary.length > SUMMARY_MAX)) throw new HostError("bad_request", `交接说明最多 ${SUMMARY_MAX} 字。`);
  const text = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : undefined;
  return { operationId: operationId.trim(), botId: botId as Id | null, ...(text(reason) ? { reason: text(reason) } : {}), ...(text(summary) ? { summary: text(summary) } : {}) };
}
