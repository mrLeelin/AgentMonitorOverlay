import { PendingWork } from "../../core/lifecycle.js";
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { inTurn, type Id, type ResourceQueueEntry, type SessionItem, type TaskResult } from "@amo-studio/protocol";
import type { FeatureHost, HostCore } from "../../core/feature.js";
import { HostError } from "../../core/shared.js";
import { currentMessagePurpose, keepsAcceptance } from "../../runtime/message-purpose.js";
import { taskOwnership } from "../../store/task-ownership.js";
import { taskResults } from "../../store/task-results.js";
import { resourceCaller } from "./resource-caller.js";
import { editorResourceId, recordEditorUsage, type EditorUsage, type WaitReason, type WaitBreakdown } from "./editor-usage.js";
import { ResourceReceipts } from "./resource-receipts.js";
import type { Receipt, ResourceEndpoint, ResourcePolicy } from "../../core/resource-endpoint.js";

const OFFER_MS = 120_000;
const TURN_CLAIM_MS = 30_000;
export interface QueueHost extends Pick<HostCore, "store" | "observe" | "publish" | "log"> {
  latestResult(taskId: Id): Pick<TaskResult, "id" | "state" | "reopened"> | undefined;
  isPaused(sessionId: Id): boolean;
  remindCurrentTurn(item: SessionItem, turnId: Id): void;
  expire(itemId: Id): void;
  wake(sessionId: Id, text: string, messageId?: Id): Promise<unknown>;
}

/** Keep services on the Studio side. Resolve the current inbox and result at the point of use. */
export function queueHost(host: FeatureHost<"sessions">): QueueHost {
  return Object.freeze<QueueHost>({
    store: host.store,
    observe: listener => host.observe(listener),
    publish: event => host.publish(event),
    log: line => host.log(line),
    latestResult: taskId => taskResults(host.store, taskId).at(-1),
    isPaused: id => host.sessions.inbox.isPaused(id),
    remindCurrentTurn: (item, turnId) => host.sessions.inbox.remindCurrentTurn(item, turnId),
    expire: id => host.sessions.inbox.expire(id, "资源排队已结束。"),
    wake: (id, text, messageId) => host.sessions.inbox.put(id, text, undefined, messageId, { purpose: "work" }),
  });
}

export type QueueTicket = {
  sessionId: Id; taskId?: Id; attemptId?: string; assignment: string; project: string; acquired: boolean; turnId?: Id;
  offeredAt?: number; messageId?: Id; since?: number; failure?: ResourceQueueEntry["failure"];
  queuedAt?: number; notifiedAt?: number;
  waitReason?: WaitReason; waitSince?: number; waitMs?: WaitBreakdown; readyAt?: number; remindedTurn?: Id; claimUntil?: number; wasBlocked?: boolean;
};

function elapsedWait(t: QueueTicket, at: number): WaitBreakdown {
  const reason = t.waitReason ?? "unknown", from = t.waitSince ?? t.since ?? at;
  return { ...t.waitMs, [reason]: (t.waitMs?.[reason] ?? 0) + Math.max(0, at - from) };
}

function transition(t: QueueTicket, reason: WaitReason, now: number) {
  if (t.waitReason === reason) return;
  t.waitMs = elapsedWait(t, now);
  t.waitReason = reason;
  t.waitSince = now;
  if (["occupied", "reserved", "playing", "compiling", "refreshing", "unsaved"].includes(reason)) t.wasBlocked = true;
  if (reason === "offered" || reason === "claimable") t.readyAt ??= now;
}

type Ticket<P> = QueueTicket & P;
type Conflicts<P> = (a: Ticket<P>, b: { project: string }) => boolean;
type Reminder<P> = { ticket: Ticket<P>; message: string; active: boolean; currentTurn?: Id };
type Close = { ticket: QueueTicket; action: "release" | "cancel" };

// All mutations for a provider use the same Host queue, including compatibility entry points.
// No task, session or adapter may supply its own grant. A wake only reserves a place.
export abstract class ResourceQueue<P extends object, Options extends object> implements ResourceEndpoint {
  readonly provider: string;
  readonly wakePrefix: string;
  // Feature instances are constructed before Host attaches its Store.
  protected get receipts() { return new ResourceReceipts(this.host.store, this.provider, !!this.policy.legacyReceipts); }
  private pending = false;
  private stopped = false;
  private paused = false;
  private watching = false;
  private readonly deliveries = new PendingWork();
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
  protected operation(_holder: Ticket<P>): ResourceQueueEntry["operation"] { return; }
  // An external user can occupy a resource without an AMO ticket. Do not offer or
  // reserve it for a sleeping session until the provider has observed readiness.
  protected deferred(_ticket: Ticket<P>): { note: string; checking?: boolean; reason?: WaitReason } | undefined { return; }
  protected readyReminder(_ticket: Ticket<P>, _seconds: number): string | undefined { return; }
  protected pendingAttempt(id: string): boolean {
    return !this.stopped && !this.paused && this.host.store.db.isOpen &&
      this.tickets().some(t => t.attemptId === id && !t.acquired && !t.failure && this.eligible(t));
  }
  protected rejectPending(id: string, reason: string) {
    if (!this.pendingAttempt(id)) return;
    const previous = this.tickets();
    this.reconcile(previous, this.current(previous).map(t => t.attemptId === id ? this.failed(t, reason) : t));
  }
  // Rebuild for each scheduling decision. A provider may discover shared inputs across distinct resources.
  protected conflicts(): Conflicts<P> {
    return (a, b) => a.project === b.project;
  }
  protected released(_holder: Ticket<P>): Receipt | undefined { return; }
  protected endedTicket(_holder: Ticket<P>): void {}
  protected usage(_holder: Ticket<P>): Pick<EditorUsage, "progress" | "check"> { return {}; }
  protected reminder(_holder: Ticket<P>, _waiting: number, _now: number): string | undefined { return; }
  protected nextReminder(_holder: Ticket<P>): number { return Infinity; }

  protected owner(sessionId: Id) {
    const context = resourceCaller(this.host.store, sessionId);
    if (!context || keepsAcceptance(currentMessagePurpose(this.host.store, sessionId)) || !inTurn(context.session.status) || this.host.isPaused(sessionId)) {
      throw new HostError("read_only", "请从原项目可写执行主会话的工作回合申请资源。隔离验收沿用原验收队列。");
    }
    return context;
  }

  protected context(taskId: Id): string {
    const latest = this.host.latestResult(taskId);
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
    if (this.stopped) throw new HostError("conflict", "工作台正在关闭。");
    this.paused = false;
    if (!this.watching) this.host.observe((e) => {
      if (this.paused || this.stopped) return;
      if (e.type === "item.updated" && e.item.type === "user" && e.item.id.startsWith(this.wakePrefix) && e.item.delivery === "unsent") this.schedule();
      if (this.active.size && ((e.type === "session.upserted" && this.active.has(e.session.id)) || e.type === "task.upserted" || e.type === "topic.upserted" || e.type === "workspace.upserted" || e.type === "workspace.removed" || e.type === "data.purged")) this.schedule();
    });
    this.watching = true;
    if (this.host.store.getKv(this.policy.queueKey)) {
      // A persisted turn-bound hold with no verifiable turn cannot authorize the next process.
      const saved = this.tickets();
      const valid = this.current(saved).filter(t => !t.acquired || this.policy.lifetime !== "turn" || !!t.turnId);
      this.reconcile(saved, valid);
    }
  }

  hasLiveTickets(): boolean { return this.tickets().some(ticket => !ticket.failure); }

  pause(): void {
    this.paused = true;
    clearTimeout(this.timer);
    this.active.clear();
  }

  stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    this.active.clear();
    return this.deliveries.drain();
  }

  protected schedule(): void {
    if (this.stopped || this.paused || this.pending) return;
    this.pending = true;
    queueMicrotask(() => {
      this.pending = false;
      if (!this.stopped && !this.paused && this.host.store.db.isOpen) this.reconcile();
    });
  }

  private tickets(): Ticket<P>[] {
    return JSON.parse(this.host.store.getKv(this.policy.queueKey)?.value ?? "[]") as Ticket<P>[];
  }

  protected isCurrentHolder(attempt: string): boolean {
    const rows = this.tickets(), conflicts = this.conflicts();
    const holder = rows.find(row => row.acquired && row.attemptId === attempt);
    return !!holder && this.eligible(holder) && !this.needsInspection(holder.project) &&
      !rows.some(row => row !== holder && row.acquired && conflicts(row, holder));
  }

  private eligible(ticket: Ticket<P>): boolean {
    const { store } = this.host;
    const context = resourceCaller(store, ticket.sessionId);
    if (!context || context.assignment !== ticket.assignment || this.host.isPaused(ticket.sessionId)) return false;
    const { status } = context.session;
    if (status === "interrupted" || status === "error") return false;
    if (ticket.acquired) return this.policy.lifetime === "session" || inTurn(status) && !keepsAcceptance(currentMessagePurpose(store, ticket.sessionId)) &&
      (!ticket.turnId || store.findItems(ticket.sessionId, "turn", { state: "running" }, { newest: true, limit: 1 })[0]?.id === ticket.turnId);
    if (context.task.column === "review" && this.host.latestResult(context.task.id)?.state === "submitted") return false;
    return true;
  }

  private expired(t: Ticket<P>): boolean {
    return t.offeredAt !== undefined && Date.now() >= t.offeredAt + OFFER_MS;
  }

  private failed(t: Ticket<P>, reason: string): Ticket<P> {
    return { ...t, attemptId: undefined, messageId: undefined, offeredAt: undefined, claimUntil: undefined, acquired: false, since: Date.now(), failure: { id: randomUUID(), reason } };
  }

  private current(rows: Ticket<P>[]): Ticket<P>[] {
    return rows.filter(t => this.eligible(t)).map(t => {
      // A turn reminder is a short head start, not a failed delivery on expiry.
      if (t.claimUntil !== undefined && (Date.now() >= t.claimUntil || this.runningTurn(t) !== t.remindedTurn)) {
        t.claimUntil = undefined;
      }
      // Inbox can record a dispatch rejection on the item while put() itself resolves.
      const message = t.messageId && this.host.store.getItem(t.messageId);
      if (message && message.type === "user" && message.delivery === "unsent") return this.failed(t, "唤醒通知未送达");
      return this.expired(t) ? this.failed(t, "领取超时，发出通知后 2 分钟内未取得使用权。请重新排队。") : t;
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
        ...(state === "queued" ? { position, waitReason: t.waitReason ?? "unknown" } : {}),
        ...(state === "acquired" ? { operation: this.operation(t) } : {}),
        ...(since !== undefined ? { since } : {}),
        ...(t.offeredAt !== undefined ? { expiresAt: t.offeredAt + OFFER_MS } : {}), ...(t.failure ? { failure: t.failure } : {}),
      });
    }
    return entries;
  }

  cancelFailure(failureId: string): Id {
    if (this.paused || this.stopped) throw new HostError("conflict", "资源队列已停用。");
    const rows = this.tickets(), queue = this.current(rows);
    const failed = queue.find(t => t.failure?.id === failureId);
    const ctx = failed && resourceCaller(this.host.store, failed.sessionId);
    if (!failed || !ctx) throw new HostError("conflict", "排队记录已变化，请查看最新状态。");
    this.reconcile(rows, queue.filter(t => t !== failed));
    return ctx.task.id;
  }

  /** The UI can only restore an existing failed ticket. The original session must claim it in a work turn. */
  retry(failureId: string): void {
    if (this.paused) throw new HostError("read_only", "资源插件已停用。");
    if (this.stopped) throw new HostError("conflict", "工作台正在关闭。");
    const rows = this.tickets(), queue = this.current(rows);
    const failed = queue.find(t => t.failure?.id === failureId);
    const ctx = failed && resourceCaller(this.host.store, failed.sessionId);
    if (!failed || !ctx || !failed.failure || this.policy.resolve(ctx.path, failed.project) !== failed.project) {
      throw new HostError("conflict", "排队记录已变化，请查看最新状态。");
    }
    this.reconcile(rows, [...queue.filter(t => t !== failed), {
      ...failed, taskId: ctx.task.id, attemptId: randomUUID(), failure: undefined, acquired: false, since: Date.now(),
      waitReason: undefined, waitSince: undefined, waitMs: undefined, readyAt: undefined, remindedTurn: undefined, claimUntil: undefined, wasBlocked: undefined,
    }]);
  }

  validateMessage(item: SessionItem): void {
    if (item.type !== "user" || !item.id.startsWith(this.wakePrefix)) return;
    const row = this.tickets().find(t => t.sessionId === item.sessionId && t.messageId === item.id);
    if (!row || row.acquired || this.expired(row) || !this.eligible(row)) throw new HostError("conflict", "资源排队已取消或过期，请按需重新申请。");
  }

  private runningTurn(row: Ticket<P>) {
    const { store } = this.host;
    if (store.getSession(row.sessionId)?.status !== "running" || keepsAcceptance(currentMessagePurpose(store, row.sessionId))) return;
    return store.findItems(row.sessionId, "turn", { state: "running" }, { newest: true, limit: 1 })[0]?.id;
  }

  // Direct claims and wakes arbitrate in the same order, including overlapping projects.
  // Only a blocked worker with a live turn can get a single in-turn claim window.
  private reservations(rows: Ticket<P>[], conflicts: Conflicts<P>, before?: Ticket<P>) {
    const seen = rows.filter(t => t.acquired || t.messageId || t.claimUntil !== undefined), notify: Ticket<P>[] = [];
    const turns: Reminder<P>[] = [];
    const waiting = new Set<string>();
    for (const row of rows) {
      if (row === before) {
        // A late claimant may arrive before the expiry timer runs. Check who is due next.
        if (row.remindedTurn && row.claimUntil === undefined && row.remindedTurn === this.runningTurn(row)) continue;
        break;
      }
      if (row.failure || row.acquired || row.messageId || row.claimUntil !== undefined) continue;
      if (waiting.has(row.project) || seen.some(t => conflicts(t, row))) continue;
      const active = inTurn(this.host.store.getSession(row.sessionId)!.status);
      const message = active && row.wasBlocked && this.readyReminder(row, TURN_CLAIM_MS / 1000);
      const currentTurn = message && this.runningTurn(row);
      if (active && (!currentTurn || currentTurn === row.remindedTurn)) continue;
      const pending = this.deferred(row);
      if (pending) {
        // A fast re-acquire must not overtake the head while its idle check is in flight.
        if (pending.checking && row.wasBlocked) seen.push(row);
        waiting.add(row.project);
        continue;
      }
      seen.push(row);
      if (message && currentTurn) turns.push({ ticket: row, message, active: true, currentTurn });
      else notify.push(row);
    }
    return { seen, notify, turns };
  }

  private waitingCount(holder: Ticket<P>, rows: Ticket<P>[], conflicts: Conflicts<P>): number {
    // A busy waiter may be ahead of us. Count distinct other cards on this resource.
    const taskId = (t: Ticket<P>) => t.taskId ?? this.host.store.getSession(t.sessionId)?.taskId;
    const waiting = new Set(rows.filter(t => !t.failure && !t.acquired && t.sessionId !== holder.sessionId && conflicts(holder, t)).map(taskId));
    waiting.delete(taskId(holder));
    return waiting.size;
  }

  protected operate<R extends object>(sessionId: Id, action: string, projectPath: string | undefined, options: Options,
    use: (holder: Ticket<P>, waitingCount: number, inspect: boolean, report: (message: string) => void) => R) {
    if (this.paused) throw new HostError("read_only", "资源插件已停用。");
    if (this.stopped) throw new HostError("conflict", "工作台正在关闭。");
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
    const ticket = lane.find(t => t.sessionId === sessionId);
    const conflicts = this.conflicts();
    const blocker = !ticket?.acquired && this.reservations(queue, conflicts, ticket).seen.find(t => t !== ticket && conflicts(t, ticket ?? { project }));
    const wait = action === "acquire" && !blocker && ticket && !ticket.acquired ? this.deferred(ticket) : undefined;
    if (wait && !wait.checking && ticket?.messageId) {
      // Playback may have resumed between notification and the actual claim.
      queue[queue.indexOf(ticket)] = { ...ticket, messageId: undefined, offeredAt: undefined };
    }
    if (action === "acquire" && !blocker && !wait && ticket && !ticket.acquired) {
      const grant = { ...ticket, taskId: context.task.id, attemptId: ticket.attemptId ?? randomUUID(), acquired: true, since: now,
        waitMs: existing ? elapsedWait(ticket, now) : undefined, waitReason: undefined, waitSince: undefined,
        messageId: undefined, offeredAt: undefined, claimUntil: undefined, queuedAt: existing?.since, notifiedAt: ticket.offeredAt,
        turnId: this.policy.lifetime === "turn" ? store.findItems(sessionId, "turn", { state: "running" }, { newest: true, limit: 1 })[0]?.id : undefined };
      queue[queue.indexOf(ticket)] = grant;
      this.grant(grant);
    }
    const holder = queue.find(t => t.sessionId === sessionId && t.project === project && t.acquired);
    if (holder) {
      // Inputs can change while two editors are held. Never block cleanup or a result report.
      if (["acquire", "begin", "retest"].includes(action) &&
          queue.some(t => t !== holder && t.acquired && conflicts(t, holder)))
        throw new HostError("conflict", "占用期间工程资源发生重叠或无法核实。请安全恢复并交还，再重新申请。");
      const interrupted = !!this.policy.recoveryKey && (this.recovery().includes(editorResourceId(project)) ||
        rows.some(t => t.acquired && t.project === project && t.attemptId !== holder.attemptId));
      let reported: Reminder<P> | undefined;
      const reply = use(holder, this.waitingCount(holder, queue, conflicts), interrupted, message => { reported = { ticket: holder, active: false, message }; });
      this.reconcile(rows, queue, undefined, reported);
      return { state: "acquired" as const, project, ...reply };
    }
    this.reconcile(rows, queue);
    const position = lane.findIndex(t => t.sessionId === sessionId) + 1;
    if (!position) return { state: blocker ? "busy" as const : "available" as const, project };
    const pending = queue.find(t => t.project === project && t.sessionId === sessionId)!;
    const reason = pending.waitReason;
    const ready = reason === "claimable" || reason === "offered";
    const note = ready ? "当前可重新申请，请立即用 acquire 核实。只有 acquired 才可操作。"
      : blocker && blocker.project !== project ? "其他工程正在使用或已预留可能重叠的资源。请等待通知后重新申请。"
      : wait?.note ?? this.policy.queued ?? "收到通知后重新申请，取得使用权后方可操作。";
    return { state: "queued" as const, project, position, note, waitReason: reason, canClaim: ready,
      waitingMs: Math.max(0, now - (pending.since ?? now)), waitMs: elapsedWait(pending, now) };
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
        readyAt: old.readyAt, waitMs: old.acquired ? old.waitMs : elapsedWait(old, Date.now()),
        acquiredAt: old.acquired ? old.since : undefined, ...this.usage(old), endedAt: Date.now(), endReason,
      });
    }
    return ended;
  }

  private reminders(rows: Ticket<P>[], conflicts: Conflicts<P>): Reminder<P>[] {
    const reminders: Reminder<P>[] = [];
    const now = Date.now();
    for (const t of rows) {
      if (!t.acquired) continue;
      const message = this.reminder(t, this.waitingCount(t, rows, conflicts), now);
      if (message) reminders.push({ ticket: t, active: true, message });
    }
    return reminders;
  }

  private reconcile(previous = this.tickets(), rows = this.current(previous), closed?: Close, reported?: Reminder<P>): void {
    const { store } = this.host;
    const conflicts = this.conflicts();
    const { notify, seen, turns } = this.reservations(rows, conflicts);
    for (const row of notify) {
      row.offeredAt = Date.now();
      row.messageId = this.wakePrefix + randomUUID();
    }
    const reminders = this.reminders(rows, conflicts);
    const heads = new Set<string>();
    const now = Date.now();
    for (const reminder of turns) {
      reminder.ticket.remindedTurn = reminder.currentTurn;
      reminder.ticket.claimUntil = now + TURN_CLAIM_MS;
      reminders.push(reminder);
    }
    for (const row of rows) {
      if (row.failure || row.acquired) continue;
      if (row.messageId) { transition(row, "offered", now); continue; }
      const holder = seen.find(t => t !== row && conflicts(t, row));
      if (holder || heads.has(row.project)) {
        transition(row, holder?.acquired ? "occupied" : "reserved", now);
        continue;
      }
      heads.add(row.project);
      const active = inTurn(store.getSession(row.sessionId)!.status);
      if (active && !this.readyReminder(row, TURN_CLAIM_MS / 1000)) { transition(row, "unknown", now); continue; }
      const pending = this.deferred(row);
      if (pending) { transition(row, pending.reason ?? "checking", now); continue; }
      transition(row, "claimable", now);
    }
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
        return reminders.map(({ ticket, message, active, currentTurn }) => ({
          turnId: active ? currentTurn ?? ticket.turnId : undefined,
          item: store.appendItem({
            id: "i-turn-reminder-" + randomUUID(), sessionId: ticket.sessionId, type: "notice",
            level: active ? "warning" : "info", createdAt: new Date().toISOString(), message,
          }),
        }));
      });
      for (const { item, turnId } of notices) {
        this.host.publish({ type: "item.appended", item });
        if (turnId) this.host.remindCurrentTurn(item, turnId);
      }
      this.host.publish({ type: "resource-queues.changed" });
    }
    this.active = new Set(rows.map(row => row.sessionId));
    clearTimeout(this.timer);
    if (!this.stopped && rows.some(t => !t.failure)) {
      const untilOffer = rows.flatMap(t => t.offeredAt === undefined ? [] : [t.offeredAt + OFFER_MS - Date.now()]);
      const untilClaim = rows.flatMap(t => t.claimUntil === undefined ? [] : [t.claimUntil - Date.now()]);
      const untilReminder = rows.map(t => this.nextReminder(t) - Date.now());
      this.timer = setTimeout(() => this.schedule(), Math.max(1, Math.min(15_000, ...untilOffer, ...untilClaim, ...untilReminder))).unref();
    }
    for (const old of previous) if (old.messageId && !rows.some(row => row.messageId === old.messageId)) {
      this.host.expire(old.messageId);
    }
    for (const row of notify) {
      const text = this.policy.wake(basename(row.project));
      if (this.stopped) return;
      void this.deliveries.track(() => this.host.wake(row.sessionId, text, row.messageId)).catch(error => {
        if (this.stopped || this.paused || !store.db.isOpen) return;
        this.host.log(`资源排队通知未送达：${String(error)}`);
        const now = this.tickets();
        if (now.some(r => r.messageId === row.messageId)) this.reconcile(now, this.current(now).map(r =>
          r.messageId === row.messageId ? this.failed(r, "唤醒通知未送达") : r));
      });
    }
  }
}
