import { workOrder } from "../../store/work-order.js";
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
import { enabledExecutorBot, saveTaskExecutor, taskExecutor, type TaskExecutor } from "../botdata/data.js";
import { directTaskCwd, recordedWorktrees, worktreePathKey } from "../checkout/registry.js";

/** What 换持卡人 borrows from the lead handover: when a card is idle, and how its handoff is written. */
export interface HolderSwitchDeps {
  stopped(): boolean;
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
  assignmentApproved?: (receiptKey: string, taskId: Id, botId: Id) => boolean;

  constructor(host: FeatureHost<"sessions" | "tasks" | "taskPlans">, private readonly deps: HolderSwitchDeps) { super(host); }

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
        (actor.by !== "person" || actor.gorilla || (!executor.assignment && !enabledExecutorBot(this.store, input.botId).assignmentPolicy))) throw new HostError("bad_request", "这个 Bot 已经持有这张卡。");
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
  async advance(): Promise<void> {
    for (const record of pendingHolderSwitches(this.store)) {
      if (this.deps.stopped()) return;
      const pending = record.pending!;
      if (pending.state === "failed" || this.host.platformUnavailable(record.taskId) || pending.gorilla && !pluginEnabled(this.store, "chat")) continue;
      try {
        if (pending.state === "waiting") await this.switchWhenIdle(record);
        else await this.startNewHolder(record);
      } catch (error) {
        if (this.deps.stopped()) return;
        const current = holderSwitch(this.store, record.taskId);
        if (current?.pending?.operationId !== pending.operationId) continue;
        saveHolderSwitch(this.store, { ...current, pending: { ...current.pending, state: "failed", error: error instanceof Error ? error.message : String(error) } });
        this.changed(record.taskId);
      }
    }
  }

  private async switchWhenIdle(record: HolderSwitchRecord): Promise<void> {
    const pending = record.pending!;
    const task = this.store.getTask(record.taskId);
    if (!task || task.archivedAt) {
      if (task) saveHolderSwitch(this.store, { ...record, pending: undefined });
      return;
    }
    const idle = () => !this.deps.stopped() && !this.f.tasks.hasStartingSession(task.id) && !this.deps.blockers(task.id).length;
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
    const archived = this.host.transaction(() => {
      // Previously archived sessions also belonged to the outgoing holder. archiveSubtree returns only changed rows.
      const retiring = this.store.listSessions({ taskId: current.id }).filter((s) => !s.holderRetired);
      const old = before.filter((s) => !s.parentId).flatMap((s) => this.store.archiveSubtree(s.id));
      if (next) {
        saveTaskExecutor(this.store, current.id, next);
        this.f.taskPlans.retargetPending(current.id, next.profileId, next.options);
      } else this.store.deleteKv(TASK_EXECUTOR_PREFIX + current.id);
      saveHolderSwitch(this.store, {
        taskId: current.id, generation, retired: [...record.retired, ...retiring.map((s) => s.id)],
        pending: text ? { ...pending, state: "starting", handoff: text, cwd: cwd ?? null } : undefined, done: pending.operationId,
      });
      // Published after the record lists them as retired, so the pushed rows carry holderRetired (step 3b, 2026-12-11).
      for (const s of retiring) this.publish({ type: "session.upserted", session: this.store.getSession(s.id)! });
      this.changed(current.id);
      return old;
    });
    if (archived.length) void this.runtime.finishArchive?.(archived).catch((error: unknown) => this.log(`holder switch archive: ${String(error)}`));
    if (text && !this.deps.stopped()) await this.startNewHolder(holderSwitch(this.store, current.id)!);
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
    if (!executor || !pending.handoff || executor.bot.id !== pending.botId) throw new HostError("conflict", "持卡人或交接记录已变化，请核对任务。");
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
        { profileId: executor.profileId, options: executor.options }, cwd, check);
      check();
      if (session.archivedAt || session.taskId !== task.id || session.workspaceId !== workspace.id || session.profileId !== executor.profileId ||
          (cwd && (!session.cwd || worktreePathKey(session.cwd) !== worktreePathKey(cwd)))) {
        throw new HostError("conflict", "交接会话已失效，请核对工作目录和模型渠道。");
      }
      // Older Hosts sent the handoff as the first input without reserving an inbox ID.
      if (!pending.sessionId && existing && this.store.findItems(session.id, "user").some((item) => item.type === "user" && item.text.includes(handoff) && !item.delivery)) {
        this.finish(record);
        return;
      }
      if (!pending.sessionId) saveHolderSwitch(this.store, { ...record, pending: { ...pending, sessionId: session.id } });
      await this.f.sessions.inbox.put(session.id, handoff, undefined, messageId, { purpose: "work" });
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
    if (task.botId) throw new HostError("bad_request", "Bot 的聊天不能作为执行卡指派或换持卡人。");
    if (task.archivedAt) throw new HostError("read_only", "已归档的卡不能换持卡人。");
    if (task.remote) throw new HostError("bad_request", "远程任务的副本不能换持卡人。");
    if (task.lead) throw new HostError("bad_request", "主控卡请用主控换任来换 Bot。");
    // The delivery's submitter has to match its holder (decision 3): return it or reopen the card first.
    if (task.column === "review" || task.column === "done") throw new HostError("conflict", "待验收或已完成的卡不能换持卡人。请先退回或重新开工，再换。");
  }

  /** The shared 持卡人硬检查 (taskPlans.holderExecutor): the same rules as a lead's dispatch with holderBotId. */
  private target(task: Task, botId: Id, by: "person" | "lead", generation = 1): Promise<TaskExecutor> {
    const executionPermission = task.managerTaskId ? taskExecutionPermission(this.store, task.id) : undefined;
    return this.f.taskPlans.holderExecutor(botId, { workspaceId: task.workspaceId, managerTaskId: task.managerTaskId ?? null, executionPermission, networkAccess: taskExecutionNetworkAccess(this.store, task.id) }, by, generation);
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
