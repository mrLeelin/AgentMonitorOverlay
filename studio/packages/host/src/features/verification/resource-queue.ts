import { randomUUID } from "node:crypto";
import { basename, relative } from "node:path";
import { inTurn, isCommon, type Id, type ResourceQueueEntry, type SessionItem } from "@amo-studio/protocol";
import type { FeatureHost } from "../../core/feature.js";
import { HostError } from "../../core/shared.js";
import { currentMessagePurpose, keepsAcceptance } from "../../runtime/message-purpose.js";
import { planeManagedScope, planeSelfTestOwner } from "../../store/plane-bot.js";
import type { Store } from "../../store/store.js";
import { isManagedPeer, taskExecutionPermission } from "../../store/task-execution-permission.js";
import { taskOwnership } from "../../store/task-ownership.js";
import { editorResourceId, recordEditorUsage, type EditorUsage } from "./editor-usage.js";
import { ResourceReceipts, type Receipt } from "./resource-receipts.js";

const OFFER_MS = 120_000;
export type QueueHost = FeatureHost<"sessions" | "orchestration">;
export type QueueTicket = {
  sessionId: Id; taskId?: Id; attemptId?: string; assignment: string; project: string; acquired: boolean; turnId?: Id;
  offeredAt?: number; messageId?: Id; since?: number; failure?: ResourceQueueEntry["failure"];
  queuedAt?: number; notifiedAt?: number;
};
export interface ResourceEndpoint {
  readonly provider: string;
  readonly wakePrefix: string;
  readonly policy: ResourcePolicy;
  version?: (project: string) => string | undefined;
  basis?: (taskId: Id) => string;
  watch(): void;
  validateMessage(item: SessionItem): void;
  holdsTask(taskId: Id): boolean;
  entries(): ResourceQueueEntry[];
  retry(failureId: string): void;
  checkReceipt(taskId: Id, sessionId: Id, runId: string, entry?: string): Receipt;
}

type Ticket<P> = QueueTicket & P;
type Reminder<P> = { ticket: Ticket<P>; message: string; active: boolean };
type Close = { ticket: QueueTicket; action: "release" | "cancel" };
export type ResourcePolicy = {
  guide?: import("../../core/verification-guides.js").VerificationGuide;
  provider: string; label: string; activity?: ResourceQueueEntry["activity"]; queueKey: string; recoveryKey?: string; wakePrefix?: string;
  lifetime: "turn" | "session"; legacyReceipts?: boolean;
  resolve(root: string, hint?: string): string;
  wake(projectName: string): string;
  queued?: string;
};

/** Only coordinate direct use of the original project. Isolated candidate verification runs separately. */
export function resourceCaller(store: Store, sessionId: Id) {
  const session = store.getSession(sessionId);
  const task = session?.taskId && store.getTask(session.taskId);
  if (!session || !task || session.kind !== "main" || session.writer !== "workbench" || session.runtime === "remote" ||
      session.botLeadTerm || session.archivedAt || session.holderRetired || task.holderSwitch || task.lead || task.archivedAt ||
      task.column === "done" || task.remote || session.workspaceId !== task.workspaceId || isManagedPeer(store, session) ||
      session.options.permission === "plan" || session.options.permission === "read-only" ||
      taskExecutionPermission(store, task.id) === "read-only" || planeSelfTestOwner(store, task.id)) return;
  const workspace = store.getWorkspace(task.workspaceId);
  if (!workspace || workspace.archivedAt || isCommon(workspace) || (session.cwd && relative(workspace.path, session.cwd)) ||
      (task.topicId && store.getTopic(task.topicId)?.archivedAt !== null) || planeManagedScope(store, task.id)?.use_worktree) return;
  const manager = task.managerTaskId && store.getTask(task.managerTaskId);
  if (task.managerTaskId && (!manager || !manager.lead || manager.archivedAt)) return;
  return { session, task, path: workspace.path, assignment: JSON.stringify([workspace.id, workspace.path, task.id, task.managerTaskId, task.holderGeneration, task.topicId]) };
}


// All mutations for a provider use the same Host queue, including compatibility entry points.
// No task, session or adapter may supply its own grant. A wake only reserves a place.
export abstract class ResourceQueue<P extends object, Options extends object> implements ResourceEndpoint {
  readonly provider: string;
  readonly wakePrefix: string;
  // Feature instances are constructed before Host attaches its Store.
  protected get receipts() { return new ResourceReceipts(this.host.store, this.provider, !!this.policy.legacyReceipts); }
  private pending = false;
  private timer?: NodeJS.Timeout;
  private active = new Set<Id>();
  version?: (project: string) => string | undefined;
  basis?: (taskId: Id) => string;

  constructor(protected readonly host: QueueHost, readonly policy: ResourcePolicy) {
    this.provider = policy.provider;
    this.wakePrefix = policy.wakePrefix ?? "i-resource-" + this.provider + "-";
  }

  protected abstract prepare(options: Options, previous?: Ticket<P>): P;
  protected grant(_holder: Ticket<P>): void {}
  protected released(_holder: Ticket<P>): Receipt | undefined { return; }
  protected endedTicket(_holder: Ticket<P>): void {}
  protected usage(_holder: Ticket<P>): Pick<EditorUsage, "progress" | "check"> { return {}; }
  protected reminder(_holder: Ticket<P>, _waiting: number, _now: number): string | undefined { return; }
  protected nextReminder(_holder: Ticket<P>): number { return Infinity; }

  protected owner(sessionId: Id) {
    const context = resourceCaller(this.host.store, sessionId);
    if (!context || keepsAcceptance(currentMessagePurpose(this.host.store, sessionId)) || !inTurn(context.session.status) || this.host.sessions.inbox.isPaused(sessionId)) {
      throw new HostError("read_only", "请从原项目可写执行主会话的工作回合申请资源。隔离验收沿用原验收队列。");
    }
    return context;
  }

  protected context(taskId: Id): string {
    const latest = this.host.orchestration.results(taskId).at(-1);
    const task = this.host.store.getTask(taskId);
    return JSON.stringify([this.basis?.(taskId), taskOwnership(this.host.store, taskId)?.testScope,
      latest?.id, latest?.state, latest?.reopened, task?.title, task?.description, task?.requiredChecks]);
  }

  private recovery(): string[] {
    return this.policy.recoveryKey ? JSON.parse(this.host.store.getKv(this.policy.recoveryKey)?.value ?? "[]") : [];
  }

  private needsInspection(project: string): boolean {
    return !!this.policy.recoveryKey && (this.recovery().includes(editorResourceId(project)) ||
      this.tickets().some(t => t.project === project && t.acquired && !this.eligible(t)));
  }

  protected confirm(holder: Ticket<P>, id?: string): void {
    const key = this.policy.recoveryKey, recovery = this.recovery(), resource = editorResourceId(holder.project);
    if (!key || !recovery.includes(resource) || !holder.attemptId || id !== holder.attemptId) {
      throw new HostError("conflict", "现场核对编号已失效，请重新查询本轮状态。");
    }
    const pending = recovery.filter(value => value !== resource);
    if (pending.length) this.host.store.setKv(key, JSON.stringify(pending));
    else this.host.store.deleteKv(key);
  }

  checkReceipt(taskId: Id, sessionId: Id, runId: string, entry?: string): Receipt {
    const source = this.receipts.find(taskId, r => r.run.id === runId);
    const owner = resourceCaller(this.host.store, sessionId);
    if (!source || !source.run.passed || source.sessionId !== sessionId || !owner || owner.task.id !== taskId ||
        source.assignment !== owner.assignment || (entry && entry !== source.scope.entry) || !source.run.version ||
        source.run.context !== this.context(taskId) || this.policy.resolve(owner.path, source.project) !== source.project ||
        source.resourceId && source.resourceId !== editorResourceId(source.project) || this.needsInspection(source.project) || this.version?.(source.project) !== source.run.version) {
      throw new HostError("conflict", "测试回执已失效或版本、入口、任务依据不一致，请重新验证。");
    }
    return source;
  }

  watch(): void {
    this.host.on("event", (e) => {
      if (e.type === "item.updated" && e.item.type === "user" && e.item.id.startsWith(this.wakePrefix) && e.item.delivery === "unsent") this.schedule();
      if (this.active.size && ((e.type === "session.upserted" && this.active.has(e.session.id)) || e.type === "task.upserted" || e.type === "topic.upserted" || e.type === "workspace.upserted" || e.type === "workspace.removed" || e.type === "data.purged")) this.schedule();
    });
    if (this.host.store.getKv(this.policy.queueKey)) {
      // A persisted turn-bound hold with no verifiable turn cannot authorize the next process.
      const saved = this.tickets();
      const valid = this.current(saved).filter(t => !t.acquired || this.policy.lifetime !== "turn" || !!t.turnId);
      this.reconcile(saved, valid);
    }
  }

  private schedule(): void {
    if (this.pending) return;
    this.pending = true;
    queueMicrotask(() => {
      this.pending = false;
      if (this.host.store.db.isOpen) this.reconcile();
    });
  }

  private tickets(): Ticket<P>[] {
    return JSON.parse(this.host.store.getKv(this.policy.queueKey)?.value ?? "[]") as Ticket<P>[];
  }

  protected isCurrentHolder(attempt: string): boolean {
    return this.tickets().some(row => row.acquired && row.attemptId === attempt && this.eligible(row) && !this.needsInspection(row.project));
  }

  private eligible(ticket: Ticket<P>): boolean {
    const { store, sessions } = this.host;
    const context = resourceCaller(store, ticket.sessionId);
    if (!context || context.assignment !== ticket.assignment || sessions.inbox.isPaused(ticket.sessionId)) return false;
    const { status } = context.session;
    if (status === "interrupted" || status === "error") return false;
    if (ticket.acquired) return this.policy.lifetime === "session" || inTurn(status) && !keepsAcceptance(currentMessagePurpose(store, ticket.sessionId)) &&
      (!ticket.turnId || store.findItems(ticket.sessionId, "turn", { state: "running" }, { newest: true, limit: 1 })[0]?.id === ticket.turnId);
    if (context.task.column === "review" && this.host.orchestration.results(context.task.id).at(-1)?.state === "submitted") return false;
    return true;
  }

  private expired(t: Ticket<P>): boolean {
    return t.offeredAt !== undefined && Date.now() >= t.offeredAt + OFFER_MS;
  }

  private failed(t: Ticket<P>, reason: string): Ticket<P> {
    return { ...t, attemptId: undefined, messageId: undefined, offeredAt: undefined, acquired: false, since: Date.now(), failure: { id: randomUUID(), reason } };
  }

  private current(rows: Ticket<P>[]): Ticket<P>[] {
    return rows.filter(t => this.eligible(t)).map(t => {
      // Inbox can record a dispatch rejection on the item while put() itself resolves.
      const message = t.messageId && this.host.store.getItem(t.messageId);
      if (message && message.type === "user" && message.delivery === "unsent") return this.failed(t, "唤醒通知未送达");
      return this.expired(t) ? this.failed(t, "唤醒超时，已超过 2 分钟") : t;
    });
  }

  hasTicket(sessionId: Id): boolean {
    return this.active.has(sessionId);
  }

  holdsTask(taskId: Id): boolean {
    return this.tickets().some(t => !t.acquired && this.host.store.getSession(t.sessionId)?.taskId === taskId && this.eligible(t));
  }

  entries(): ResourceQueueEntry[] {
    const positions = new Map<string, number>();
    const entries: ResourceQueueEntry[] = [];
    for (const t of this.tickets()) {
      const ctx = resourceCaller(this.host.store, t.sessionId);
      if (!ctx || ctx.assignment !== t.assignment) continue;
      const state = t.failure ? "failed" : t.acquired ? "acquired" : t.messageId ? "offered" : "queued";
      const position = (positions.get(t.project) ?? 0) + 1;
      if (state === "queued") positions.set(t.project, position);
      const since = t.offeredAt ?? t.since;
      entries.push({
        provider: this.provider, resourceId: editorResourceId(t.project), label: this.policy.label, activity: this.policy.activity ?? "resource",
        projectName: basename(t.project), taskId: ctx.task.id, taskTitle: ctx.task.title || "未命名任务", sessionId: t.sessionId, state,
        ...(state === "queued" ? { position } : {}), ...(since !== undefined ? { since } : {}),
        ...(t.offeredAt !== undefined ? { expiresAt: t.offeredAt + OFFER_MS } : {}), ...(t.failure ? { failure: t.failure } : {}),
      });
    }
    return entries;
  }

  /** The UI can only restore an existing failed ticket. The original session must claim it in a work turn. */
  retry(failureId: string): void {
    const rows = this.tickets(), queue = this.current(rows);
    const failed = queue.find(t => t.failure?.id === failureId);
    const ctx = failed && resourceCaller(this.host.store, failed.sessionId);
    if (!failed || !ctx || !failed.failure || this.policy.resolve(ctx.path, failed.project) !== failed.project) {
      throw new HostError("conflict", "排队记录已变化，请查看最新状态。");
    }
    this.reconcile(rows, [...queue.filter(t => t !== failed), {
      ...failed, taskId: ctx.task.id, attemptId: randomUUID(), failure: undefined, acquired: false, since: Date.now(),
    }]);
  }

  validateMessage(item: SessionItem): void {
    if (item.type !== "user" || !item.id.startsWith(this.wakePrefix)) return;
    const row = this.tickets().find(t => t.sessionId === item.sessionId && t.messageId === item.id);
    if (!row || row.acquired || this.expired(row) || !this.eligible(row)) throw new HostError("conflict", "资源排队已取消或过期，请按需重新申请。");
  }

  private waitingCount(holder: Ticket<P>, rows: Ticket<P>[]): number {
    // A busy waiter may be ahead of us. Count distinct other cards on this resource.
    const taskId = (t: Ticket<P>) => t.taskId ?? this.host.store.getSession(t.sessionId)?.taskId;
    const waiting = new Set(rows.filter(t => t.project === holder.project && !t.failure && !t.acquired && t.sessionId !== holder.sessionId).map(taskId));
    waiting.delete(taskId(holder));
    return waiting.size;
  }

  protected operate<R extends object>(sessionId: Id, action: string, projectPath: string | undefined, options: Options,
    use: (holder: Ticket<P>, waitingCount: number, inspect: boolean, report: (message: string) => void) => R) {
    const context = this.owner(sessionId), { store } = this.host;
    const rows = this.tickets(), current = this.current(rows);
    const own = current.filter(t => t.sessionId === sessionId);
    if (!projectPath && own.length > 1) throw new HostError("conflict", "本会话有多个资源，请指定实际工程目录。");
    // An omitted target can release a sole ticket even if the project was moved or deleted.
    const closing = action === "release" || action === "cancel";
    const project = closing && !projectPath ? own[0]?.project : this.policy.resolve(context.path, projectPath ?? own[0]?.project);
    const prior = own.find(t => t.project === project);
    if (closing) {
      if (!prior && own.length) throw new HostError("conflict", "该资源不在本会话的排队或占用记录中，请核对工程目录。");
      this.reconcile(rows, current.filter(t => t !== prior), prior ? { ticket: prior, action } : undefined);
      return { state: "released" as const };
    }
    if (!project) throw new HostError("bad_request", "缺少资源目录。");
    const queue = current.filter(t => !(action === "acquire" && t === prior && t.failure));
    const existing = prior && !prior.failure ? prior : undefined;
    if (action !== "acquire" && action !== "status" && !existing?.acquired) {
      throw new HostError("conflict", "只有本轮取得使用权的会话可以回报进展或结果。");
    }
    const now = Date.now();
    if (action === "acquire") {
      const prepared = this.prepare(options, prior);
      if (!existing) queue.push({ ...prepared, sessionId, taskId: context.task.id, attemptId: randomUUID(), assignment: context.assignment, project, acquired: false, since: now });
      else Object.assign(existing, prepared);
    }
    const lane = queue.filter(t => !t.failure && t.project === project);
    // A busy waiter may keep working without blocking the first ready worker.
    const first = lane.find(t => t.acquired || t.messageId) ?? lane.find(t => t.sessionId === sessionId || !inTurn(store.getSession(t.sessionId)!.status));
    if (action === "acquire" && first?.sessionId === sessionId && !first.acquired) {
      const grant = { ...first, taskId: context.task.id, attemptId: first.attemptId ?? randomUUID(), acquired: true, since: now,
        messageId: undefined, offeredAt: undefined, queuedAt: existing?.since, notifiedAt: first.offeredAt,
        turnId: this.policy.lifetime === "turn" ? store.findItems(sessionId, "turn", { state: "running" }, { newest: true, limit: 1 })[0]?.id : undefined };
      queue[queue.indexOf(first)] = grant;
      this.grant(grant);
    }
    const holder = queue.find(t => t.sessionId === sessionId && t.project === project && t.acquired);
    if (holder) {
      const interrupted = !!this.policy.recoveryKey && (this.recovery().includes(editorResourceId(project)) ||
        rows.some(t => t.acquired && t.project === project && t.attemptId !== holder.attemptId));
      let reported: Reminder<P> | undefined;
      const reply = use(holder, this.waitingCount(holder, queue), interrupted, message => { reported = { ticket: holder, active: false, message }; });
      this.reconcile(rows, queue, undefined, reported);
      return { state: "acquired" as const, project, ...reply };
    }
    this.reconcile(rows, queue);
    const position = lane.findIndex(t => t.sessionId === sessionId) + 1;
    if (!position) return { state: lane.length ? "busy" as const : "available" as const, project };
    return { state: "queued" as const, project, position, note: this.policy.queued ?? "收到通知后重新申请，取得使用权后方可操作。" };
  }

  private ended(previous: Ticket<P>[], rows: Ticket<P>[], closed?: Close): EditorUsage[] {
    const { store } = this.host;
    const ended: EditorUsage[] = [];
    for (const old of previous) {
      if (old.failure || rows.some(t => t.sessionId === old.sessionId && t.project === old.project && t.attemptId === old.attemptId && !t.failure)) continue;
      const taskId = old.taskId ?? store.getSession(old.sessionId)?.taskId;
      if (!taskId) continue;
      const message = old.messageId && store.getItem(old.messageId);
      const rejected = message && message.type === "user" && message.delivery === "unsent" ||
        rows.some(t => t.sessionId === old.sessionId && t.project === old.project && t.failure && !this.expired(old));
      const endReason = rejected ? "undelivered"
        : this.expired(old) ? "timeout" : closed?.ticket === old ? closed.action : "invalidated";
      if (old.acquired) this.endedTicket(old);
      ended.push({
        provider: this.provider, resourceId: editorResourceId(old.project), sessionId: old.sessionId, taskId,
        queuedAt: old.acquired ? old.queuedAt : old.since, offeredAt: old.notifiedAt ?? old.offeredAt,
        acquiredAt: old.acquired ? old.since : undefined, ...this.usage(old), endedAt: Date.now(), endReason,
      });
    }
    return ended;
  }

  private reminders(rows: Ticket<P>[]): Reminder<P>[] {
    const reminders: Reminder<P>[] = [];
    const now = Date.now();
    for (const t of rows) {
      if (!t.acquired) continue;
      const message = this.reminder(t, this.waitingCount(t, rows), now);
      if (message) reminders.push({ ticket: t, active: true, message });
    }
    return reminders;
  }

  private reconcile(previous = this.tickets(), rows = this.current(previous), closed?: Close, reported?: Reminder<P>): void {
    const { store, sessions } = this.host;
    const seen = new Set(rows.filter(t => t.acquired || t.messageId).map(t => t.project)), notify: Ticket<P>[] = [];
    for (const row of rows) {
      if (row.failure || seen.has(row.project)) continue;
      // A queued worker may still be doing unrelated work. Its two minutes to claim begin when it can receive the message.
      if (inTurn(store.getSession(row.sessionId)!.status)) continue;
      seen.add(row.project);
      row.offeredAt = Date.now();
      row.messageId = this.wakePrefix + randomUUID();
      notify.push(row);
    }
    const reminders = this.reminders(rows);
    if (reported) reminders.push(reported);
    const next = JSON.stringify(rows);
    if (next !== (store.getKv(this.policy.queueKey)?.value ?? "[]")) {
      const ended = this.ended(previous, rows, closed);
      const notices = store.transaction(() => {
        const done = closed?.action === "release" && previous.find(t => t === closed.ticket && t.acquired && this.eligible(t));
        if (done && done.taskId && !this.needsInspection(done.project)) {
          const receipt = this.released(done);
          if (receipt) this.receipts.save(done.taskId, receipt);
        }
        const key = this.policy.recoveryKey;
        if (key) {
          const unsafe = previous.filter(t => t.acquired && t !== done && !rows.some(r => r === t && r.acquired));
          if (unsafe.length) store.setKv(key, JSON.stringify([...new Set([...this.recovery(), ...unsafe.map(t => editorResourceId(t.project))])]));
        }
        if (rows.length) store.setKv(this.policy.queueKey, next);
        else store.deleteKv(this.policy.queueKey);
        recordEditorUsage(store, ended);
        return reminders.map(({ ticket, message, active }) => ({
          turnId: active ? ticket.turnId : undefined,
          item: store.appendItem({
            id: "i-turn-reminder-" + randomUUID(), sessionId: ticket.sessionId, type: "notice",
            level: active ? "warning" : "info", createdAt: new Date().toISOString(), message,
          }),
        }));
      });
      for (const { item, turnId } of notices) {
        this.host.publish({ type: "item.appended", item });
        if (turnId) sessions.inbox.remindCurrentTurn(item, turnId);
      }
      this.host.publish({ type: "resource-queues.changed" });
    }
    this.active = new Set(rows.map(row => row.sessionId));
    clearTimeout(this.timer);
    if (rows.some(t => !t.failure)) {
      const untilOffer = rows.flatMap(t => t.offeredAt === undefined ? [] : [t.offeredAt + OFFER_MS - Date.now()]);
      const untilReminder = rows.map(t => this.nextReminder(t) - Date.now());
      this.timer = setTimeout(() => this.schedule(), Math.max(1, Math.min(15_000, ...untilOffer, ...untilReminder))).unref();
    }
    for (const old of previous) if (old.messageId && !rows.some(row => row.messageId === old.messageId)) {
      sessions.inbox.expire(old.messageId, "资源排队已结束。");
    }
    for (const row of notify) {
      const text = this.policy.wake(basename(row.project));
      void sessions.inbox.put(row.sessionId, text, undefined, row.messageId, { purpose: "work" }).catch(error => {
        if (!store.db.isOpen) return;
        this.host.log(`资源排队通知未送达：${String(error)}`);
        const now = this.tickets();
        if (now.some(r => r.messageId === row.messageId)) this.reconcile(now, this.current(now).map(r =>
          r.messageId === row.messageId ? this.failed(r, "唤醒通知未送达") : r));
      });
    }
  }
}
