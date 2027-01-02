import { assignmentOf, recordDispatch } from "../../store/task-dispatch-route.js";
import { PendingWork } from "../../core/lifecycle.js";
import { inTurn, managementRoot, splitAnnotationRefs, splitFileRefItems, splitRoleUpdate, type DecisionRequest, type DelegationReport, type Id, type MessageImage, type MessagePurpose, type Session, type SessionItem } from "@amo-studio/protocol";
import { newId, type SessionItemInput } from "../../store/store.js";
import { currentMessagePurpose, keepsAcceptance } from "../../runtime/message-purpose.js";
import { personsMessage } from "../../runtime/items.js";
import { Feature, type FeatureHost } from "../../core/feature.js";
import type { SessionsFeature } from "./service.js";
import { HostError, isRemoteCopy } from "../../core/shared.js";
import { managesTask } from "../../core/role.js";
import { activeManagementTerm, GROUP_WORK_INPUT, isLocalLeadSession, leadBotUnavailable, leadScopeIssue } from "../../core/bot-lead-access.js";
import { BotLeadStore, leadSessionShape } from "../../store/bot-leads.js";
import { taskResults } from "../../store/task-results.js";
import { ORDER_CHAT_INSTRUCTION, orderChatForRoot } from "../../store/work-order-identity.js";
import { enabledExecutorBot, isBotHome } from "../botdata/data.js";
import { acceptsBotMessages, botCanSeeProject } from "@amo-studio/protocol";
import { prepareCommunication, prepareForSession, type CommunicationSpec } from "../../core/communication.js";
import { recordCommunication } from "../../store/communication.js";
import { finalReply, readReports } from "./reports.js";
import type { SendOptions } from "../../runtime/runtime.js";

// 会话收件箱 (2026-11-04, plans/done/message-delivery.md): messages from agents and from Studio itself — a 中转 reply, 值守
// going on in a session, 传话 (task_message), a forwarded mail, session_send, session_start's report — go into the
// conversation at once as a row `delivery: "held"` (「等这一轮结束后送进去」) and are sent once the session is free: not in
// a turn, not waiting on the person, not handed to a terminal. Before, each place called sendMessage as the person's
// messages do: steered into a Codex turn mid-step, queued in memory only for DSH (and lost on an error), and a 中转
// reply that could not go in was lost after the relay had marked it taken. Only session_send waited, in its own kv.
//
// The row is the message (the store keeps it); kv `sessions.inbox` lists the sessions that have some, so a Host
// restart goes on sending. One that cannot go in becomes 没送到 with a line saying why (重新发送 tries again); an
// archived session's become 没送到 too. A copy of a remote session is not held here: its rows are the other computer's.

const INBOX_KEY = "sessions.inbox";
const PAUSED_KEY = "sessions.inbox.paused";
const LEAD_OPERATION_RECEIPT = "i-lead-operation-receipt-";
const SYSTEM_PAUSE = "sessions.inbox.systemPause:";
/** session_send's queue before the inbox (2026-11-01..11-04): session id → texts. Moved into the inbox at start. */
const PEER_QUEUE_KEY = "sessions.peer-queue";
/** How long the next held message waits for the turn the first one started to show (see deliver). */
const TURN_SEEN_MS = 3000;
const replyHint = (id: Id) => `\n附带的回复仅供参考，按需用 task_read_reply({itemId:"${id}",part:"reply"}) 读取。`;

interface InboxMessageOptions {
  communication?: CommunicationSpec;
  prepared?: import("@amo-studio/protocol").CommunicationInput;
  replyRef?: Extract<SessionItem, { type: "user" }>["replyRef"];
  reportSources?: Extract<SessionItem, { type: "user" }>["reportSources"];
  progressDelivery?: "manual" | "retry";
  queuedRole?: [number, number];
  botLetter?: import("@amo-studio/protocol").BotLetter;
  delegationReport?: DelegationReport;
  purpose?: MessagePurpose;
  replacesItemId?: Id;
  rebaseOnContextUpgrade?: boolean;
  images?: MessageImage[];
  answersDecisionId?: Id;
  fromPerson?: boolean;
  desktopInput?: true;
  /** The text already ends with the session's role update (SessionsFeature.sendMessage wrote it); not stored. */
  roleIncluded?: boolean;
  afterTurn?: boolean;
  queuedSkillText?: string;
  queuedFromDevice?: { account: string; device: string };
  responsibilityFollowUp?: Extract<SessionItem, { type: "user" }>["responsibilityFollowUp"];
  asyncAnswer?: Extract<SessionItem, { type: "user" }>["asyncAnswer"];
}

export class SessionInbox extends Feature<"sharedContext"> {
  /** Keep durable messages held while a managed session's runtime is blocked or being reconciled. */
  canAutoDispatch: (sessionId: Id) => boolean = () => true;
  /** Durable producers recheck ownership/state immediately before dispatch or manual retry. */
  validateProducerMessage: (item: SessionItem) => void = () => undefined;
  workerProgress: (item: SessionItem, decision?: DecisionRequest) => string | undefined = () => undefined;
  constructor(
    host: FeatureHost<"sharedContext">,
    /** The feature the inbox is part of (it sends through it). */
    private readonly sessions: SessionsFeature,
  ) {
    super(host);
  }

  private known: Set<Id> | null = null;
  private stopped = false;
  private readonly pending = new PendingWork();

  async stop(): Promise<void> {
    this.stopped = true;
    this.again.clear();
    await Promise.allSettled([this.pending.drain(), ...this.flushing.values()]);
  }
  /** One delivery at a time per session; `again`: something came meanwhile, look once more after it. */
  private readonly flushing = new Map<Id, Promise<void>>();
  private readonly dispatchingItems = new Set<Id>();
  get keepsHostAlive(): boolean { return this.flushing.size > 0 || this.dispatchingItems.size > 0; }
  private readonly again = new Set<Id>();
  /**
   * Sessions the person stopped (2026-11-04, the user): what is held waits for their next message, and goes in with it,
   * or for 立即发送 — a session stopped on purpose is not started again by a reply arriving, including after restart.
   */
  private paused: Set<Id> | null = null;
  private readonly contextQueueing = new Set<Id>();
  /**
   * Sessions whose running turn refused a message joining it (2026-11-17: a review or a compaction takes none): the rest
   * waits for that turn to end. Cleared once the session is free.
   */
  private readonly refused = new Set<Id>();

  private pauses(): Set<Id> {
    if (this.paused) return this.paused;
    let paused: Set<Id>;
    try {
      const value: unknown = JSON.parse(this.store.getKv(PAUSED_KEY)?.value ?? "[]");
      paused = new Set(Array.isArray(value) ? value.filter((x): x is string => typeof x === "string") : []);
    } catch { paused = new Set(); }
    // A control transaction may still roll back. Do not cache a provisional resume.
    if (!this.store.db.isTransaction) this.paused = paused;
    return paused;
  }
  // Pending in-memory decisions must not survive a pause followed by a quick resume.
  private readonly pauseVersions = new Map<Id, number>();
  pauseVersion(sessionId: Id): number { return this.pauseVersions.get(sessionId) ?? 0; }

  /** Paused sessions already told so in a notice. */
  private readonly told = new Set<Id>();

  isPaused(sessionId: Id): boolean {
    return this.pauses().has(sessionId);
  }

  systemPauseReason(sessionId: Id): string | undefined {
    return this.isPaused(sessionId) ? this.store.getKv(SYSTEM_PAUSE + sessionId)?.value : undefined;
  }

  /** A manual stop takes precedence even if a pending worktree change fails afterwards. */
  pause(sessionId: Id, systemReason?: string): void {
    if (systemReason && this.isPaused(sessionId) && !this.systemPauseReason(sessionId)) return;
    if (systemReason) this.store.setKv(SYSTEM_PAUSE + sessionId, systemReason);
    else this.store.deleteKv(SYSTEM_PAUSE + sessionId);
    this.pauseVersions.set(sessionId, this.pauseVersion(sessionId) + 1);
    const paused = new Set(this.pauses()).add(sessionId);
    this.store.setKv(PAUSED_KEY, JSON.stringify([...paused]));
    this.paused = this.store.db.isTransaction ? null : paused;
    if (systemReason) {
      this.told.add(sessionId);
      return;
    }
    this.told.delete(sessionId);
    if (this.held(sessionId).length) this.tellPaused(sessionId);
  }

  /** The person wrote again: what is held goes in now, with their message (queued or steered as theirs would be). */
  resume(sessionId: Id): void {
    const paused = this.pauses();
    if (!paused.has(sessionId)) return;
    this.store.deleteKv(SYSTEM_PAUSE + sessionId);
    this.store.setKv(PAUSED_KEY, JSON.stringify([...paused].filter(id => id !== sessionId)));
    this.paused = null;
    this.told.delete(sessionId);
    const deliver = () => { void this.flush(sessionId, true).catch(() => undefined); };
    // Dispatch only after the lead state and its control receipt have committed. flush rechecks the pause.
    if (this.store.db.isTransaction) queueMicrotask(deliver);
    else deliver();
  }

  private tellPaused(sessionId: Id): void {
    const s = this.store.getSession(sessionId);
    if (!s || this.told.has(sessionId)) return;
    this.told.add(sessionId);
    const message = s.botLeadTerm ? "主控已暂停。点击输入框上方的「恢复主控」后，排队的消息会自动发送。"
      : "你停下了这个会话：排队的消息会等你恢复会话后再送。想现在送某一条，可以点它旁边的「立即发送」。";
    this.publish({ type: "item.appended", item: this.store.appendItem(this.row(s, { type: "notice", level: "info", message }, "inbox/paused")) });
  }

  /**
   * A message from an agent or from Studio into `sessionId`: shown at once, sent now when the session is free, else
   * when it is. `delivered`: it went in now; `waiting`: how many of the session's are still held.
   */
  put(sessionId: Id, text: string, relayFromSessionId?: Id, messageId?: Id, options: InboxMessageOptions = {}): Promise<{ delivered: boolean; waiting: number }> {
    return this.pending.track(() => this.enqueue(sessionId, text, relayFromSessionId, messageId, options));
  }

  /** A visible receipt only. Never bind it to the current turn, enqueue it or acknowledge a role/context update. */
  recordBotProgress(sessionId: Id, id: Id, letter: Extract<import("@amo-studio/protocol").BotLetter, { heading: string }>): void {
    const session = this.requireSession(sessionId);
    if (session.archivedAt || isRemoteCopy(session) || letter.kind !== "reply" || !letter.peerRequestId ||
        (letter.peerStage !== "accepted" && letter.peerStage !== "progress")) throw new HostError("bad_request", "只能记录本机会话的接单和进度。");
    const item = this.store.transaction(() => {
      const saved = this.store.appendItem({ id, sessionId, type: "user", text: `【Bot 协作回报】${letter.heading}`, messagePurpose: "notification",
        communication: prepareCommunication(letter.text, { kind: "progress" }, id).communication,
        createdAt: new Date().toISOString(), raw: { runtime: session.runtime, method: "user/inbox" }, botLetter: { ...letter, recordOnly: true } });
      if (saved.type === "user") recordCommunication(this.store, saved);
      return saved;
    });
    this.publish({ type: "item.appended", item });
  }

  private async enqueue(sessionId: Id, text: string, relayFromSessionId: Id | undefined, messageId: Id | undefined, options: InboxMessageOptions) {
    const s = this.requireSession(sessionId);
    if (s.archivedAt || s.writer === "archived") throw new HostError("read_only", "这个会话已归档，不能再往里发消息");
    if (s.kind === "sub") throw new HostError("read_only", "子 agent 不能单独接收消息");
    if (!text.trim() && !options.images?.length) throw new HostError("bad_request", "text is required");
    if (isRemoteCopy(s)) {
      await this.sessions.sendMessage(sessionId, text);
      return { delivered: true, waiting: 0 };
    }
    const item = this.stage(s, text, relayFromSessionId, messageId, options);
    // Only a fresh blocker report may retry its failed attempt. Respect archive and manual cancellation.
    if (item.type === "user" && item.id.startsWith("i-blocker-") && item.delivery === "unsent" &&
        !item.queueCancelled && item.deliveryReason !== "会话已归档，消息未发送。" && !this.dispatchingItems.has(item.id)) this.hold(item.id);
    if (this.pauses().has(sessionId)) this.tellPaused(sessionId);
    await this.flush(sessionId);
    const now = this.store.getItem(item.id);
    return { delivered: now?.type === "user" && (now.delivery === undefined || now.delivery === "waiting"), waiting: this.held(sessionId).length };
  }

  /** The control transaction owns the resume receipt and the message. resume() flushes after commit. */
  stageOrderResume(session: Session, next: { messageId: Id; text: string }) {
    this.stage(session, next.text, undefined, next.messageId, {
      purpose: "work", afterTurn: true, queuedSkillText: "", communication: { kind: "continuation" },
    });
  }

  /** Commit the link and held message together. The group work handler flushes only after commit. */
  stageGroupWork(sessionId: Id, text: string, operationId: Id): Id {
    const s = this.requireSession(sessionId);
    if (!isLocalLeadSession(this.store, s)) throw new HostError("conflict", "本地主控已变化，请重新选择。");
    return this.stage(s, text, undefined, GROUP_WORK_INPUT + "-local-" + operationId, {
      purpose: "work", afterTurn: true, queuedSkillText: "", communication: { kind: "relay" },
    }).id;
  }

  private operationReceiver(row: SessionItem | undefined) {
    if (row?.type !== "notice" || !row.leadOperation || !["completed", "rejected", "failed", "expired"].includes(row.leadOperation.state)) return;
    const session = this.store.getSession(row.sessionId);
    const task = this.store.getTask(row.leadOperation.taskId);
    if (!task?.lead || task.remote || task.archivedAt || task.holderSwitch || session?.taskId !== task.id ||
        session.archivedAt || session.holderRetired || session.writer !== "workbench" || session.kind !== "main" ||
        session.workspaceId !== task.workspaceId || this.host.platformUnavailable(task.id)) return;
    if (task.column !== "doing") {
      // A report can be filed before its own request finishes. Only that exact report may receive the late receipt.
      const report = task.column === "review" ? taskResults(this.store, task.id).at(-1) : undefined;
      if (report?.state !== "submitted" || report.sessionId !== session.id || !report.submissionBasis?.operationIds?.includes(row.id)) return;
    }
    if (isLocalLeadSession(this.store, session, { allowPaused: true })) return session;
    const term = new BotLeadStore(this.store).currentTerm(task.id);
    if (term?.state === "active" && term.sessionId === session.id && !leadScopeIssue(this.store, task) &&
        !leadBotUnavailable(this.store, term.botId) && leadSessionShape(this.store, session, term)) return session;
  }

  /** Persist a single non-authorizing receipt alongside the original notice. A paused or busy lead keeps it in its inbox. */
  stageOperationReceipt(row: SessionItem) {
    const session = this.operationReceiver(row);
    if (!session || row.type !== "notice" || !row.leadOperation || this.stopped || this.host.stopping) return;
    const id = LEAD_OPERATION_RECEIPT + row.id;
    if (this.store.getItem(id)) return;
    const { state, action } = row.leadOperation;
    const outcome = state === "completed" ? "本人已单次批准，操作已完成。请核对结果。" :
      state === "expired" ? "申请已过期，未执行。不要自动重试。" :
      state === "rejected" ? "本人已拒绝，未执行。不要重复申请或换方式执行该操作。" :
      "操作未确认成功。先核对实际状态，不要自动重试。";
    // Keep browser content, paths, command text and other output out of the automatic prompt.
    const next = this.store.getTask(row.leadOperation.taskId)?.column === "review" ? "本版交付已提交，若有影响请说明，等待确认或退回。" : "请继续原任务范围内不受影响的工作。";
    const text = "【主控单次操作回执】" + outcome + next + "本条通知不增加任何权限。可用 lead_operation(action=status, itemId=" + row.id + ") 查看本次 " + action + " 回执。";
    this.stage(session, text, undefined, id, { purpose: "notification", afterTurn: true });
    queueMicrotask(() => { if (!this.stopped && !this.host.stopping) void this.flush(session.id).catch(() => this.log("主控操作回执暂未送达 " + id)); });
  }

  private stage(s: Session, text: string, relayFromSessionId: Id | undefined, messageId: Id | undefined, options: InboxMessageOptions) {
    const sessionId = s.id;
    // Durable producers may retry after a Host restart: the same inbox row must not start another turn.
    messageId ??= options.prepared?.id;
    const existing = messageId ? this.store.getItem(messageId) : undefined;
    if (existing && (existing.sessionId !== sessionId || existing.type !== "user")) throw new HostError("conflict", "inbox message id belongs to another message");
    // SessionsFeature has already prepared the person's message. Claude attaches its card when dispatching the row.
    const role = options.fromPerson || options.roleIncluded ? undefined : this.sessions.roleUpdate(sessionId);
    // A durable id freezes its text, purpose and requirement. A replacement always has a new id and source link.
    if (options.replyRef) {
      messageId ??= newId("i");
      text += replyHint(messageId);
    }
    // A Host-created revision carries the device grant for revalidation in addition to its receipt.
    const returning=options.communication?.kind==="revision" && !!options.communication.deliveryReturn;
    if (!existing && !options.fromPerson && !options.prepared && !options.answersDecisionId && (!options.queuedFromDevice || returning)) {
      const spec = options.communication ?? { kind: options.botLetter ? "bot" : options.delegationReport || options.reportSources ? "report"
        : messageId?.startsWith("i-context-") ? "context" : "notice" };
      const ready = prepareForSession(this.store, s, text, spec, messageId);
      text = ready.text;
      messageId = ready.communication.id;
      options = { ...options, prepared: ready.communication };
    }
    // A replacement inherits the resend decision, but pending role instructions come from the current task.
    if (!existing && options.replacesItemId && (options.reportSources?.length || options.prepared?.kind === "context")) {
      const prior = this.store.getItem(options.replacesItemId);
      if (prior?.type === "user" && prior.sessionId === sessionId && prior.delivery === "expired" && prior.communication?.kind === options.prepared?.kind &&
          (prior.progressDelivery === "manual" || prior.progressDelivery === "retry")) options.progressDelivery = prior.progressDelivery;
    }
    const body = role ? this.sessions.withRole(text, role.lines) : text;
    if (role?.lines.length && (options.answersDecisionId || options.prepared?.kind === "context" || options.prepared?.kind === "report"))
      options.queuedRole = [text.trimEnd().length, body.length];
    const item = existing ?? this.append(s, this.sessions.withContext(sessionId, body), relayFromSessionId, messageId, options);
    if (!existing && !options.queuedRole) role?.told();
    this.remember(sessionId);
    return item;
  }

  /** A paused notification may be overtaken by a direct message, or rebuilt for a newer requirement. */
  private refreshRole(item: Extract<SessionItem, { type: "user" }>) {
    if (!item.queuedRole) return;
    const [start, end] = item.queuedRole;
    if (start < 0 || end < start || end > item.text.length) return;
    const role = this.sessions.roleUpdate(item.sessionId);
    const body = this.sessions.withRole(item.text.slice(0, start), role.lines);
    const text = body + item.text.slice(end);
    if (text !== item.text)
      this.publish({ type: "item.updated", item: this.store.replaceItem({ ...item, text, queuedRole: [start, body.length] }) });
    return text;
  }

  /** Starting or steering a turn can still be interrupted before the adapter consumes the input. */
  acknowledgeRole(item: SessionItem): void {
    if (item.type !== "user" || !item.queuedRole) return;
    const [start, end] = item.queuedRole;
    const role = this.sessions.roleUpdate(item.sessionId);
    if (role.lines.length && this.sessions.withRole(item.text.slice(0, start), role.lines) === item.text.slice(0, end)) role.told();
  }

  private async dispatch(sessionId: Id, item: Extract<SessionItem, { type: "user" }>, options: Pick<SendOptions, "now" | "progressForAnswer"> = {}) {
    const rt = this.runtime;
    if (!rt.resend) throw new HostError("bad_request", "this Host cannot send a held message");
    const originalText = this.refreshRole(item) ?? item.text;
    let handoff: Session["pendingHandoff"];
    if (isBotHome(this.store, sessionId)) {
      const home = await this.sessions.syncHomeModel(sessionId);
      handoff = home.pendingHandoff;
      if (handoff) {
        const text = await this.sessions.prepareHandoff(home, originalText);
        this.publish({ type: "item.updated", item: this.store.replaceItem({ ...item, text, queuedRole: undefined }) });
      }
    }
    try { return await rt.resend(sessionId, item.id, this.sessions.retainedImages(item), options); }
    catch (error) {
      if (handoff && !this.store.getSession(sessionId)?.runtimeRef) {
        const latest = this.store.getItem(item.id);
        if (latest?.type === "user" && latest.text !== originalText) {
          this.publish({ type: "item.updated", item: this.store.replaceItem({ ...latest, text: originalText }) });
        }
        const restored = this.store.updateSession(sessionId, { pendingHandoff: handoff });
        this.publish({ type: "session.upserted", session: restored });
      }
      throw error;
    }
  }

  /** A boundary change can leave a manual send held. Keep that intent with the original receipt. */
  private requested(item: Extract<SessionItem, { type: "user" }>) {
    if ((item.reportSources?.length && item.communication?.kind === "report" || item.communication?.kind === "context") && !item.progressDelivery) {
      const next = { ...item, progressDelivery: "manual" as const };
      this.publish({ type: "item.updated", item: this.store.replaceItem(next) });
      return next;
    }
    if (!item.delegationReport?.replyItemId || item.delegationReport.manual) return item;
    const next = { ...item, delegationReport: { ...item.delegationReport, manual: true as const } };
    this.publish({ type: "item.updated", item: this.store.replaceItem(next) });
    return next;
  }

  /** 立即发送 on a held row: it goes now — into the running turn as the person's would, which then gives way to it. */
  async sendNow(sessionId: Id, itemId: Id): Promise<void> {
    const item = this.store.getItem(itemId);
    if (item?.type !== "user" || item.sessionId !== sessionId || item.delivery !== "held") return;
    this.checkSource(item);
    if (this.dispatchingItems.has(itemId)) throw new HostError("conflict", "这条消息正在发送，请稍后再试。");
    this.dispatchingItems.add(itemId);
    try { await this.wrap(() => this.dispatch(sessionId, this.requested(item), { now: true })); }
    finally { this.dispatchingItems.delete(itemId); }
  }

  async resend(sessionId: Id, itemId: Id) {
    const item = this.store.getItem(itemId);
    if (item?.type !== "user" || item.sessionId !== sessionId) throw new HostError("not_found", `message ${itemId} not found`);
    this.checkSource(item);
    if (this.dispatchingItems.has(itemId)) throw new HostError("conflict", "这条消息正在发送，请稍后再试。");
    this.dispatchingItems.add(itemId);
    try {
      const taskId = this.store.getSession(sessionId)?.taskId;
      if (item.delivery === "unsent" && taskId && (item.messagePurpose === "work" || item.messagePurpose === "reopen") && assignmentOf(this.store, taskId))
        recordDispatch(this.store, taskId, { id: newId("resend"), sessionId, kind: "resend", at: new Date().toISOString() });
      return await this.dispatch(sessionId, this.requested(item));
    }
    finally { this.dispatchingItems.delete(itemId); }
  }

  changeQueued(sessionId: Id, itemId: Id, edit?: { text: string; originalText: string }): void {
    const session = this.requireSession(sessionId);
    const item = this.store.getItem(itemId);
    if (session.archivedAt || session.writer === "archived" || session.writer === "terminal-handoff") throw new HostError("read_only", "会话当前不可修改。");
    if (item?.type !== "user" || item.sessionId !== sessionId || item.delivery !== "held" || !item.fromPerson || !item.afterTurn || this.dispatchingItems.has(itemId)) throw new HostError("conflict", "消息已不在排队中，请刷新后重试。");
    if (!edit) {
      this.publish({ type: "item.updated", item: this.store.replaceItem({ ...item, delivery: "expired", queueCancelled: true, deliveryReason: "已删除排队消息", deliveryEndedAt: new Date().toISOString() }) });
      return;
    }
    const own = splitRoleUpdate(item.text).text;
    if (item.text !== edit.originalText) throw new HostError("conflict", "消息已变化，请重新打开编辑。");
    if (item.asyncAnswer) throw new HostError("bad_request", "已排队的答复请先删除，再回到原问题重新回答。");
    if (!edit.text.trim()) throw new HostError("bad_request", "消息不能为空。");
    if (item.images?.length || item.queuedSkillText || splitAnnotationRefs(own).refs.length || splitFileRefItems(own).refs.length || /\n\n(?:提到的(?:任务|会话|项目)：|子会话的(?:开法|设定)（|「@快速提交」)|\[AMO_SHARED_CONTEXT:/u.test(own) || !item.text.startsWith(own)) throw new HostError("bad_request", "含附件或特殊引用的排队消息暂不支持编辑。");
    this.publish({ type: "item.updated", item: this.store.replaceItem({ ...item, text: edit.text + item.text.slice(own.length) }) });
  }

  retainForLeadHandoff(sessionId: Id, itemId: Id): void {
    const session = this.requireSession(sessionId);
    const task = session.taskId ? this.store.getTask(session.taskId) : undefined;
    const terms = new BotLeadStore(this.store);
    if (!task || task.archivedAt || session.archivedAt || session.writer !== "workbench" ||
        (!terms.pendingUpgrade(task.id) && (!task.lead || terms.currentTerm(task.id)))) {
      throw new HostError("conflict", "该会话当前没有待交接的主控。");
    }
    const item = this.store.getItem(itemId);
    if (item?.type !== "user" || item.sessionId !== sessionId || !item.fromPerson || (item.delivery !== "held" && item.delivery !== "unsent") || this.dispatchingItems.has(itemId)) {
      throw new HostError("conflict", "请选择尚未送出的用户消息。");
    }
    this.expire(itemId, "留作主控交接。");
  }

  cancelBotRequest(sessionId: Id, itemId: Id): void {
    const item = this.store.getItem(itemId);
    if (!itemId.startsWith("bot-request:") || item?.type !== "user" || item.sessionId !== sessionId || item.delivery !== "held" || this.dispatchingItems.has(itemId)) {
      throw new HostError("conflict", "这条消息正在发送，请稍后再试。");
    }
    this.publish({ type: "item.updated", item: this.store.replaceItem({ ...item, delivery: "expired", queueCancelled: true, deliveryReason: "已停止团队回复", deliveryEndedAt: new Date().toISOString() }) });
  }

  isDispatching(sessionId: Id): boolean {
    return [...this.dispatchingItems].some((id) => this.store.getItem(id)?.sessionId === sessionId);
  }

  /** Watches sessions get free; sends what the last Host left held, and moves session_send's old queue in. */
  watch(): void {
    this.migratePeerQueue();
    // New sessions get the frozen context in their first runtime input. Queuing a second automatic input during
    // session creation can race that first turn; task changes still enqueue notices for every existing session.
    const resumed = new Set(this.store.listSessions().map((s) => s.id));
    this.host.observe((e) => {
      if (e.type === "decision.upserted" && e.decision.state === "withdrawn" && this.ids().has(e.decision.sessionId)) void this.flush(e.decision.sessionId).catch(() => undefined);
      if (e.type === "session.upserted" && this.ids().has(e.session.id)) void this.flush(e.session.id).catch(() => undefined);
      if (e.type === "item.updated" && e.item.type === "user" && e.item.delivery === "held") this.heldAgain(e.item.sessionId);
      if (e.type === "session.upserted" && resumed.has(e.session.id)) this.queueContext(e.session);
      if (e.type === "task.upserted") for (const session of this.store.listSessions()) { this.reconcile(session.id); if (session.taskId === e.task.id) this.queueContext(session); }
    });
    for (const session of this.store.listSessions()) {
      this.reconcile(session.id);
      // Held again by a runtime starting up (what the last Host's turns took in and never read), before this listened.
      if (!isRemoteCopy(session) && this.held(session.id).length) this.remember(session.id);
    }
    for (const id of this.ids()) void this.flush(id).catch(() => undefined);
    for (const session of this.store.listSessions()) this.queueContext(session);
  }

  /**
   * A message back in the inbox (2026-11-17): a runtime took it in and it was never read — 停止, a restart, a dropped
   * app-server — so it goes again by the inbox's rules, not started again by the runtime nor left 没送到.
   */
  private heldAgain(sessionId: Id): void {
    const s = this.store.getSession(sessionId);
    if (!s || isRemoteCopy(s)) return;
    this.remember(sessionId);
    void this.flush(sessionId).catch(() => undefined);
  }

  private queueContext(session: Session): void {
    if (this.stopped || session.kind !== "main" || session.archivedAt || session.writer === "archived" || isRemoteCopy(session) || this.sessions.startingTaskSession(session.taskId) || this.contextQueueing.has(session.id) || !this.canAutoDispatch(session.id)) return;
    const notices = this.f.sharedContext.pendingNotifications(session.id);
    if (!notices.length) return;
    // The first work input can carry the same frozen context while its native echo is still on the way.
    if (inTurn(session.status) || this.runtime.hasPendingDispatch?.(session.id)) {
      const [first] = this.store.findItems(session.id, "user", {}, { limit: 1 });
      if (first?.type === "user" && (first.delivery === undefined || first.delivery === "waiting") &&
          !first.id.startsWith("i-context-") && notices.every((notice) => first.text.includes(notice.text))) return;
    }
    this.contextQueueing.add(session.id);
    void this.pending.track(async () => {
      for (const notice of notices) {
        if (this.stopped) return;
        this.f.sharedContext.markQueued(session.id, notice.id);
        await this.put(session.id, notice.text, undefined, notice.id, { purpose: "notification" });
      }
    }).catch((error: unknown) => this.log(`shared context inbox: ${String(error)}`)).finally(() => {
      this.contextQueueing.delete(session.id);
      if (this.stopped) return;
      // apply can arrive while put awaits a runtime. Replay only a newly selected requirement, never the same held row.
      const current = this.store.getSession(session.id);
      if (current && this.f.sharedContext.pendingNotifications(session.id).some((n) => !notices.some((old) => old.id === n.id))) this.queueContext(current);
    });
  }

  /** Swap only personal follow-up slots. Transcript seq, automatic notifications and row identities stay intact. */
  reorderQueued(sessionId: Id, original: Id[], order: Id[]): void {
    const session = this.requireSession(sessionId);
    if (isRemoteCopy(session) || session.archivedAt || session.writer === "archived" || session.writer === "terminal-handoff") throw new HostError("read_only", "会话当前不可修改。");
    const rows = this.held(sessionId).filter((item): item is Extract<SessionItem, { type: "user" }> => item.type === "user" && !!item.fromPerson && !!item.afterTurn);
    const byId = new Map(rows.map(item => [item.id, item]));
    if (this.flushing.has(sessionId) || rows.length !== original.length || rows.some((row, i) => row.id !== original[i] || this.dispatchingItems.has(row.id))) {
      throw new HostError("conflict", "排队消息已变化或正在投递，请核对后重试。");
    }
    if (order.length !== rows.length || new Set(order).size !== rows.length || order.some(id => !byId.has(id))) throw new HostError("bad_request", "排队消息顺序无效。");
    const updates = this.store.transaction(() => order.flatMap((id, i) => {
      const slot = rows[i]!;
      return id === slot.id ? [] : [this.store.replaceItem({ ...byId.get(id)!, queueOrder: slot.queueOrder ?? slot.seq })];
    }));
    for (const item of updates) this.publish({ type: "item.updated", item });
  }

  held(sessionId: Id): SessionItem[] {
    const slot = (item: SessionItem) => item.type === "user" ? item.queueOrder ?? item.seq : item.seq;
    return this.store.findItems(sessionId, "user", { delivery: "held" }).sort((a, b) => slot(a) - slot(b));
  }

  /** `withTurn`: also into a turn already running (the person's message that ended a pause). */
  flush(sessionId: Id, withTurn = false): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const running = this.flushing.get(sessionId);
    if (running) {
      this.again.add(sessionId);
      return running;
    }
    // Reconcile and runtime dispatch can publish events synchronously that trigger another flush.
    let start!: () => void;
    const delivery = new Promise<void>((resolve, reject) => {
      start = () => { void this.deliver(sessionId, withTurn).then(resolve, reject); };
    });
    const p = delivery.finally(() => {
      this.flushing.delete(sessionId);
      if (this.again.delete(sessionId)) void this.flush(sessionId).catch(() => undefined);
    });
    this.flushing.set(sessionId, p);
    start();
    return p;
  }

  /** A failed or interrupted answer leaves each original progress notification available independently. */
  hasFinalReply(turn: Extract<SessionItem, { type: "turn" }>) {
    return !!finalReply(this.store, turn);
  }

  private finishProgress(row: SessionItem) {
    if (row.type !== "user" || !row.progressAnswerTurnId || this.dispatchingItems.has(row.id)) return;
    const turn = this.store.getItem(row.progressAnswerTurnId);
    if (!turn || turn.type !== "turn" || turn.sessionId !== row.sessionId || turn.messagePurpose !== "work" || !finalReply(this.store, turn)) return;
    const current = this.store.getItem(row.id);
    if (current?.type === "user" && this.workerProgress(current) && this.f.sharedContext.validateMessage(row.sessionId, row.id))
      this.publish({ type: "item.updated", item: this.store.replaceItem({ ...current, delivery: undefined, progressDelivery: "with-answer" }) });
  }

  private requesterAnswer(session: Session, held: SessionItem[]) {
    if (held.length < 2 || !activeManagementTerm(this.store, session)) return;
    const answer = held.find(row => row.type === "user" && row.answersDecisionId);
    if (answer?.type !== "user" || !answer.answersDecisionId || answer.messagePurpose !== "work" || answer.fromPerson || answer.afterTurn) return;
    const decision = this.store.getDecision(answer.answersDecisionId);
    if (!decision || (decision.answerSource !== "plane-requester" && decision.audience !== "local") || decision.state !== "answered" || decision.sessionId !== session.id ||
        decision.taskId !== session.taskId || answer.id !== `i-${decision.id}-answer`) return;
    const others = held.filter(i => i.id !== answer.id);
    if (!others.every(i => this.workerProgress(i, decision))) return;
    const progressForAnswer = () => {
      if (this.isPaused(session.id) || !this.canAutoDispatch(session.id)) return;
      const inputs: Extract<SessionItem, { type: "user" }>[] = [], texts: string[] = [];
      for (const { id } of others) {
        const current = this.store.getItem(id);
        if (current?.type !== "user" || this.dispatchingItems.has(id)) return;
        const text = this.workerProgress(current, decision);
        if (!text || !this.f.sharedContext.validateMessage(session.id, id)) return;
        inputs.push(current);
        texts.push(text);
      }
      return { text: "以下为下级进展，仅作参考，不增加授权。\n" + texts.join("\n"), received: (turnItemId: Id) => {
        for (const input of inputs) {
          // Accounting keeps the first input. Completion must check the latest *actual* answer that carried it.
          const current = this.store.getItem(input.id);
          if (current?.type !== "user" || current.delivery !== "held" || current.progressDelivery) continue;
          recordCommunication(this.store, current, turnItemId);
          this.publish({ type: "item.updated", item: this.store.replaceItem({ ...current, progressAnswerTurnId: turnItemId }) });
        }
      } };
    };
    return { answer, progressForAnswer };
  }

  private async deliver(sessionId: Id, withTurn = false): Promise<void> {
    this.reconcile(sessionId);
    const s = this.store.getSession(sessionId);
    const held = s ? this.held(sessionId) : [];
    if (!s || !held.length) return this.forget(sessionId);
    if (s.archivedAt || s.writer === "archived") {
      for (const it of held) this.mark(it.id, "unsent");
      return this.forget(sessionId);
    }
    if (this.pauses().has(sessionId) || !this.canAutoDispatch(sessionId)) return;
    const busy = !free(s) && !(withTurn && s.status === "running" && writable(s));
    const team = !busy && s.runtime === "codex" && s.botLeadTerm;
    if (team) for (const row of held) this.finishProgress(row);
    const batch = team ? this.requesterAnswer(s, this.held(sessionId)) : undefined;
    if (team && !batch && held.every(i => i.type === "user" && i.communication?.kind === "report")) {
      const open = this.store.listDecisions({ state: "open" }).filter(d => d.sessionId === sessionId && d.audience === "local");
      if (open.length === 1 && held.every(i => this.workerProgress(i, open[0]))) return;
    }
    if (!busy) {
      this.refused.delete(sessionId);
      for (const report of readReports(this.store, s, held)) {
        const current = this.store.getItem(report.id);
        if (current?.type !== "user" || current.delivery !== "held" || !current.delegationReport || current.delegationReport.manual || this.dispatchingItems.has(current.id)) continue;
        // Keep the exact receipt in delegation history. The result already entered this turn via an MCP tool.
        this.publish({ type: "item.updated", item: this.store.replaceItem({ ...current, delivery: undefined, delegationReport: { ...current.delegationReport, readInTurn: true } }) });
      }
    }
    // Busy: only the direct manager's work 传话 and answers go in, into a running work turn the runtime can steer
    // (2026-11-17, plans/done/lead-instructions-mid-turn.md); and while only the person's answer is awaited (Codex's
    // 等待回答 with no turn running), the person's own messages, which answer it (2026-11-17: one they wrote during the
    // turn that asked waited behind the card). The rest still waits for the session to be free.
    const joining = busy && this.joinsRunningTurn(s);
    const answering = busy && !joining && writable(s) && this.runtime.betweenTurns?.(s.id) === true;
    if (busy && !joining && !answering) return;
    const goes = (row: SessionItem | undefined): row is Extract<SessionItem, { type: "user" }> => row?.type === "user" && row.delivery === "held" && (!joining || this.fromDirectManager(s, row)) && (!answering || personsMessage(row));
    // The first starts a turn; the others follow it at once (queued at the CLI, steered in, or DSH's next turn) — once
    // the turn is seen to run: Codex tells it (turn/started) only after its turn/start, and a second turn/start before
    // that would not be a steer.
    let before: number | null = null;
    for (const it of batch ? [batch.answer] : held) {
      if (!goes(this.store.getItem(it.id))) continue; // without waiting for the last one's turn (2026-11-17)
      if (before !== null) await this.turnSeen(sessionId, before);
      if (this.stopped || this.isPaused(sessionId) || !this.canAutoDispatch(sessionId)) break;
      const current = this.store.getItem(it.id);
      if (!goes(current)) continue;
      const latest = this.store.getSession(sessionId) ?? s;
      // A queued follow-up waits for each native turn, including the turn started by the previous inbox row.
      if (current.afterTurn && (this.pauses().has(sessionId) || (inTurn(latest.status) && !this.runtime.betweenTurns?.(sessionId)))) continue;
      // Joining: rechecked for each, as the person may have stopped the session, or its turn ended, meanwhile.
      if (joining && !this.joinsRunningTurn(this.store.getSession(sessionId) ?? s)) break;
      // A native Goal can start its next work turn by itself. Keep read-only questions/notifications held until
      // it pauses or ends, instead of changing that autonomous work's purpose or marking the message as failed.
      if (this.store.getSession(sessionId)?.goal?.status === "active" && (current.messagePurpose === "inquiry" || current.messagePurpose === "notification")) continue;
      before = current.seq;
      try {
        this.checkSource(current);
        if (this.dispatchingItems.has(it.id)) continue;
        this.dispatchingItems.add(it.id);
        try { await this.dispatch(sessionId, current, batch && { progressForAnswer: batch.progressForAnswer }); }
        finally { this.dispatchingItems.delete(it.id); }
      } catch (err) {
        if (this.stopped) return; // A pre-dispatch shutdown leaves this durable row for the next Host.
        before = null; // No turn was started by a failed dispatch; do not delay the next independent message.
        const why = err instanceof Error ? err.message : String(err);
        if (this.store.getItem(it.id)?.type === "user" && (this.store.getItem(it.id) as Extract<SessionItem, { type: "user" }>).delivery === "expired") continue;
        // Joining only brings a message in sooner (2026-11-17): refused by that turn, it waits for the turn to end as
        // before, instead of becoming 没送到 — and nothing more tries that turn.
        if (joining) { this.refused.add(sessionId); this.hold(it.id); continue; }
        this.mark(it.id, "unsent", why);
        if (batch) this.again.add(sessionId);
        this.publish({ type: "item.appended", item: this.store.appendItem(this.row(s, { type: "notice", level: "warning", message: `这条消息没能送进会话：${why}。可以点它下面的「重新发送」再试。` }, "inbox/failed")) });
      }
    }
    if (!this.held(sessionId).length) this.forget(sessionId);
  }

  /**
   * A running turn the direct manager's work 传话 and answers may join (2026-11-17, plans/done/lead-instructions-mid-turn.md):
   * the runtime can steer into it (Codex), the person did not stop the session, no Goal runs on, the turn may write
   * (not an inquiry or a notification), and it did not refuse one already.
   */
  joinsRunningTurn(s: Session): boolean {
    return s.status === "running" && writable(s) && !this.pauses().has(s.id) && !this.refused.has(s.id) && s.goal?.status !== "active" && !keepsAcceptance(currentMessagePurpose(this.store, s.id)) && this.runtime.steerable?.(s.id) === true;
  }

  /** A timed notice expires with its originating turn. Never enqueue, resume or start a turn for it. */
  remindCurrentTurn(item: SessionItem, turnItemId: Id): void {
    if (item.type !== "notice" || !item.id.startsWith("i-turn-reminder-")) return;
    const session = this.store.getSession(item.sessionId), turn = this.store.getItem(turnItemId);
    if (!session || !this.joinsRunningTurn(session) || !this.canAutoDispatch(session.id) ||
        turn?.type !== "turn" || turn.sessionId !== session.id || turn.state !== "running") return;
    void this.runtime.remindTurn?.(session.id, turn.turnId, item.id).catch(error => this.log(`Turn reminder skipped: ${String(error)}`));
  }

  /** The direct manager's answer to the session's decision, which can join its running turn now (collab, 2026-11-17). */
  joinsWithAnswer(s: Session, decision: DecisionRequest): boolean {
    return this.managerAnswer(s, decision) && this.joinsRunningTurn(s);
  }

  /** The direct manager's work 传话 to this session, or its answer to this session's decision. */
  private fromDirectManager(s: Session, item: Extract<SessionItem, { type: "user" }>): boolean {
    const managerTaskId = s.taskId ? this.store.getTask(s.taskId)?.managerTaskId : undefined;
    if (!managerTaskId || keepsAcceptance(item.messagePurpose ?? "work")) return false;
    if (item.relayFromSessionId) return this.store.getSession(item.relayFromSessionId)?.taskId === managerTaskId;
    const decision = item.answersDecisionId ? this.store.getDecision(item.answersDecisionId) : undefined;
    return !!decision && this.managerAnswer(s, decision);
  }

  private managerAnswer(s: Session, decision: DecisionRequest): boolean {
    const managerTaskId = s.taskId ? this.store.getTask(s.taskId)?.managerTaskId : undefined;
    return !!managerTaskId && decision.state === "answered" && decision.routedToTaskId === managerTaskId;
  }

  /** Back to held: a message a running turn refused, to go in once the turn is over. */
  private hold(itemId: Id): void {
    const it = this.store.getItem(itemId);
    if (it?.type !== "user" || (it.delivery !== "unsent" && it.delivery !== "waiting")) return;
    const { deliveryReason: _why, ...rest } = it;
    this.publish({ type: "item.updated", item: this.store.replaceItem({ ...rest, delivery: "held" }) });
  }

  /**
   * Until the turn the message at `afterSeq` started shows: the session in a turn, or a turn row after the message (a
   * short turn may be over already) — or TURN_SEEN_MS passed (none started).
   */
  async turnSeen(sessionId: Id, afterSeq: number): Promise<void> {
    const end = Date.now() + TURN_SEEN_MS;
    while (!this.stopped && Date.now() < end) {
      const s = this.store.getSession(sessionId);
      if (!s || inTurn(s.status)) return;
      const [turn] = this.store.findItems(sessionId, "turn", {}, { newest: true, limit: 1 });
      if (turn && turn.seq > afterSeq) return;
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  private relaySourceError(item: Extract<SessionItem, { type: "user" }>, taskId?: Id | null): string | undefined {
    if (item.id.startsWith(ORDER_CHAT_INSTRUCTION)) {
      // The ticket chat relays the person's request to its own lead. It never manages the execution tree.
      const invalid = "工单聊天或主控已变更，或工单已停止执行。请在当前工单中重新发送。";
      if (!taskId || this.store.getTask(taskId)?.column !== "doing" || item.messagePurpose !== "work" || !item.afterTurn) return invalid;
      const chat = orderChatForRoot(this.store, taskId);
      if (!chat || chat.archivedAt || chat.id !== item.relayFromSessionId) return invalid;
      const term = new BotLeadStore(this.store).currentTerm(taskId);
      if (term?.state !== "active" || term.sessionId !== item.sessionId) return invalid;
      return;
    }
    if (item.relayFromSessionId && (!taskId || !managesTask(this.host, item.relayFromSessionId, taskId))) return "原主控已不在此任务的管理范围，这条待送传话已失效；请由当前主控重新发送。";
  }

  /** Rechecked at actual dispatch, including held messages surviving a Host restart or manual retry. */
  checkSource(item: SessionItem): void {
    this.validateProducerMessage(item);
    if (item.type === "user" && item.messagePurpose === "notification" && item.communication?.kind === "mail" && item.communication.sender) {
      const sender = this.store.getSession(item.communication.sender);
      const source = sender?.taskId && this.store.getTask(sender.taskId);
      const lead = this.store.getSession(item.sessionId);
      if (!source || !source.managerTaskId || source.managerTaskId !== lead?.taskId ||
          !managementRoot(id => this.store.getTask(id), source.id) ||
          !(isLocalLeadSession(this.store, lead, { allowPaused: true }) || activeManagementTerm(this.store, lead))) {
        const reason = "直属主控已变化，原留言保留在信箱。";
        this.expire(item.id, reason);
        throw new HostError("conflict", reason);
      }
    }
    if (item.type === "user" && item.asyncAnswer) {
      const q = this.store.getItem(item.asyncAnswer.itemId);
      const session = this.store.getSession(item.sessionId);
      if (q?.type !== "question" || q.sessionId !== item.sessionId || q.state !== "pending" || q.source !== "codex-async" ||
          session?.runtime !== "codex" || !session.runtimeRef || session.runtimeRef !== item.asyncAnswer.threadId) {
        const reason = "原异步问题已处理或会话已变更，未重复发送。";
        this.expire(item.id, reason);
        throw new HostError("conflict", reason);
      }
    }
    if (item.id.startsWith(LEAD_OPERATION_RECEIPT)) {
      const source = this.store.getItem(item.id.slice(LEAD_OPERATION_RECEIPT.length));
      if (item.type !== "user" || item.messagePurpose !== "notification" || this.operationReceiver(source)?.id !== item.sessionId) {
        const reason = "申请会话已失效或主控已变化，操作记录保留在原会话。";
        this.expire(item.id, reason);
        throw new HostError("read_only", reason);
      }
    }
    if (item.id.startsWith(GROUP_WORK_INPUT + "-")) {
      const s = this.store.getSession(item.sessionId);
      const task = s?.taskId && this.store.getTask(s.taskId);
      const local = item.id.startsWith(GROUP_WORK_INPUT + "-local-");
      const term = !local && s && activeManagementTerm(this.store, s);
      let valid = !!s && !!task && !task.managerTaskId && task.column === "doing" && (local ? isLocalLeadSession(this.store, s) : !!term);
      if (term && task && valid) {
        const project = this.store.getWorkspace(task.workspaceId);
        const bot = enabledExecutorBot(this.store, term.botId);
        valid = !!project && acceptsBotMessages(bot) && botCanSeeProject({ id: term.botId, preferences: bot.preferences }, project);
      }
      if (!valid) {
        const reason = "原主控、工作范围或任务状态已变化，请回原卡核对要求。";
        this.expire(item.id, reason);
        throw new HostError("read_only", reason);
      }
    }
    if (item.type === "user" && item.delivery === "expired") throw new HostError("read_only", item.deliveryReason ?? "这条通知已过期，不能重新发送。");
    if (!this.f.sharedContext.validateMessage(item.sessionId, item.id)) { this.expire(item.id, "共同需求通知已失效，请读取当前任务的共同需求。"); throw new HostError("read_only", "共同需求通知已失效，请读取当前任务的共同需求。"); }
    if (item.type !== "user") return;
    if (item.id.startsWith(ORDER_CHAT_INSTRUCTION)) this.host.requireTeamTasks();
    else if (!item.relayFromSessionId) return;
    const error = this.relaySourceError(item, this.store.getSession(item.sessionId)?.taskId);
    if (error) { this.expire(item.id, error); throw new HostError("read_only", error); }
  }

  /** Permanent transport terminal state; frozen historical text remains inspectable. */
  expire(itemId: Id, reason: string): void {
    const item = this.store.getItem(itemId);
    if (item?.type !== "user" || item.delivery === "expired" || (item.delivery !== "held" && item.delivery !== "unsent")) return;
    this.publish({ type: "item.updated", item: this.store.replaceItem({ ...item, delivery: "expired", deliveryReason: reason, deliveryEndedAt: new Date().toISOString() }) });
  }

  /** The previous Host's exact system representation is already a permanent revocation, not reissuable work. */
  expireLegacy(item: SessionItem): boolean {
    if (item.type !== "user" || item.raw?.method !== "user/inbox" || !["held", "unsent", "expired"].includes(item.delivery ?? "") || (item.text !== "【管理通知已失效】任务归属或问题状态已变化，请以 task_workflow 最新内容为准。" && item.text !== "【管理通知已转交新会话】旧会话已归档，以任务当前主会话中的通知为准。")) return false;
    this.expire(item.id, "旧管理通知已作废或转交，保留历史且禁止重新发送。");
    return true;
  }

  /** Validate even while paused/busy. Only an explicit same-tree upgrade can replace still-authorised relay work. */
  reconcile(sessionId: Id): void {
    const session = this.store.getSession(sessionId);
    if (!session) return;
    for (const item of [...this.store.findItems(sessionId, "user", { delivery: "held" }), ...this.store.findItems(sessionId, "user", { delivery: "unsent" })]) {
      if (item.type !== "user" || (item.delivery !== "held" && item.delivery !== "unsent")) continue;
      if (this.expireLegacy(item)) continue;
      // Recognise durable system producers before validating the version, including same-version old rows.
      const automatic = !item.relayFromSessionId && (item.rebaseOnContextUpgrade || this.store.listTaskPlans().some((p) => p.fromSessionId === sessionId && p.fromTaskId === session.taskId && item.id.startsWith(`i-taskplan-${p.id}-`)) || this.store.listRelays().some((r) => r.fromSessionId === sessionId && r.fromTaskId === session.taskId && item.id.startsWith(`i-relay-receipt-${r.id}`)));
      if (!item.messagePurpose && (automatic || item.id.startsWith("i-context-") && this.f.sharedContext.validateMessage(sessionId, item.id))) this.store.replaceItem({ ...item, messagePurpose: "notification", ...(automatic ? { rebaseOnContextUpgrade: true } : {}) });
      const token = [...item.text.matchAll(/^\[AMO_SHARED_CONTEXT:([^\]]+)\]\r?$/gm)].map((m) => m[1]);
      const sourceError = this.relaySourceError(item, session.taskId);
      const validSource = !sourceError;
      const contextNotice = item.communication?.kind === "context" && item.messagePurpose === "notification";
      if (validSource && this.f.sharedContext.validateMessage(sessionId, item.id)) {
        // Keep historical delivery batches intact. Only a context notice can be settled here before dispatch.
        const refreshed = contextNotice && !this.dispatchingItems.has(item.id) ? this.refreshRole(item) : undefined;
        // On resume the answer can carry this reference while a separate notice is already queued.
        // A native receipt for this binding is required. Preserve any additional role instructions.
        if (item.delivery === "held" && contextNotice && item.progressDelivery !== "manual" && !splitRoleUpdate(refreshed ?? item.text).update && !this.dispatchingItems.has(item.id) &&
            this.f.sharedContext.receipts(sessionId).some(r => r.notifiedAt && item.id === `i-context-${r.requirementId}-${sessionId}`))
          this.expire(item.id, "本会话已收到同版共同需求引用。");
        continue;
      }
      const view = session.taskId ? this.f.sharedContext.get(session.taskId) : null;
      const old = this.f.sharedContext.receipts(sessionId).find((r) => token.includes(r.requirementId));
      const root = session.taskId ? managementRoot(id => this.store.getTask(id), session.taskId)?.id : undefined;
      const independent = contextNotice && (item.progressDelivery === "manual" || !!splitRoleUpdate(item.text).update);
      // Legacy receipt rows can be recognised by their persisted producer, never by guessing message intent.
      const replace = (!!item.relayFromSessionId || automatic || independent) && validSource && view?.validBinding && view.binding && !!old && old.rootTaskId === root && view.binding.rootTaskId === root && old.requirementId !== view.binding.id;
      this.store.transaction(() => {
        this.expire(item.id, sourceError ?? "共同需求已升级或原绑定已失效；此通知保留为历史。");
        if (replace && !session.archivedAt && session.writer !== "archived") {
          if (independent) {
            const id = `i-context-${view.binding!.id}-${sessionId}`;
            this.f.sharedContext.markQueued(sessionId, id);
            void this.put(sessionId, this.f.sharedContext.sessionContext(sessionId), undefined, id,
              { purpose: "notification", replacesItemId: item.id }).catch((error: unknown) => this.log(`replacement context: ${String(error)}`));
            return;
          }
          const start = item.text.search(/^\[AMO_SHARED_CONTEXT:/m);
          const original = item.queuedRole ? item.text.slice(0, item.queuedRole[0]) : start < 0 ? item.text : item.text.slice(0, start).trimEnd();
          const replacementId = `${item.id}-context-${view.binding!.id}`;
          const body = item.replyRef ? original.replace(replyHint(item.id), "") : original;
          const business = item.communication?.original ? body.replaceAll(`itemId:"${item.id}"`, `itemId:"${replacementId}"`) : body;
          const prepared = item.communication && { ...item.communication, id: replacementId };
          void this.put(sessionId, business, item.relayFromSessionId, replacementId, { purpose: automatic ? "notification" : item.messagePurpose, replacesItemId: item.id, afterTurn: item.afterTurn, images: item.images, delegationReport: item.delegationReport, replyRef: item.replyRef, prepared, ...(automatic ? { rebaseOnContextUpgrade: true } : {}) }).catch((error: unknown) => this.log(`replacement inbox: ${String(error)}`));
        }
      });
    }
  }

  private append(s: Session, text: string, relayFromSessionId?: Id, messageId?: Id, options: InboxMessageOptions = {}): SessionItem {
    const { images, replacesItemId, rebaseOnContextUpgrade, answersDecisionId, fromPerson, afterTurn, queuedSkillText, queuedFromDevice, delegationReport } = options;
    const row = this.row(s, { type: "user", text, delivery: "held", messagePurpose: options.purpose ?? "work", images: images?.length ? images : undefined, replacesItemId, rebaseOnContextUpgrade, relayFromSessionId, answersDecisionId, fromPerson, ...(options.desktopInput ? { desktopInput: true } : {}), afterTurn, queuedSkillText, queuedFromDevice, delegationReport, reportSources: options.reportSources, ...(options.botLetter ? { botLetter: options.botLetter } : {}) }, "user/inbox");
    const item = this.store.appendItem({ ...row, ...(messageId ? { id: messageId } : {}), ...(options.progressDelivery ? { progressDelivery: options.progressDelivery } : {}), ...(options.replyRef ? { replyRef: options.replyRef } : {}), ...(options.prepared ? { communication: options.prepared } : {}),
      ...(options.queuedRole ? { queuedRole: options.queuedRole } : {}), ...(options.responsibilityFollowUp ? { responsibilityFollowUp: options.responsibilityFollowUp } : {}), ...(options.asyncAnswer ? { asyncAnswer: options.asyncAnswer } : {}) });
    this.publish({ type: "item.appended", item });
    return item;
  }

  /** A row of Studio's own in the session; in the turn running now, if one is (the transcript groups rows by turn). */
  private row(s: Session, body: Record<string, unknown>, method: string): SessionItemInput {
    const [turn] = this.store.findItems(s.id, "turn", { state: "running" }, { newest: true, limit: 1 });
    const turnId = turn?.type === "turn" ? turn.turnId : undefined;
    return { ...body, id: newId("i"), sessionId: s.id, createdAt: new Date().toISOString(), raw: { runtime: s.runtime, method, ...(turnId ? { turnId } : {}) } } as SessionItemInput;
  }

  private mark(itemId: Id, delivery: "unsent", reason = "会话已归档，消息未发送。"): void {
    const it = this.store.getItem(itemId);
    if (it?.type !== "user" || it.delivery !== "held") return;
    this.publish({ type: "item.updated", item: this.store.replaceItem({ ...it, delivery, deliveryReason: reason }) });
  }

  private ids(): Set<Id> {
    if (!this.known) {
      try {
        const list = JSON.parse(this.store.getKv(INBOX_KEY)?.value ?? "[]") as unknown;
        this.known = new Set(Array.isArray(list) ? list.filter((x): x is string => typeof x === "string") : []);
      } catch {
        this.known = new Set();
      }
    }
    return this.known;
  }

  private remember(sessionId: Id): void {
    const ids = this.ids();
    if (ids.has(sessionId)) return;
    ids.add(sessionId);
    this.store.setKv(INBOX_KEY, JSON.stringify([...ids]));
  }

  private forget(sessionId: Id): void {
    const ids = this.ids();
    if (!ids.delete(sessionId)) return;
    this.store.setKv(INBOX_KEY, JSON.stringify([...ids]));
  }

  /** session_send's own queue (kv `sessions.peer-queue`), left by a Host before the inbox: its texts become held rows. */
  private migratePeerQueue(): void {
    const kv = this.store.getKv(PEER_QUEUE_KEY);
    if (!kv?.value) return;
    let queue: Record<Id, string[]> = {};
    try {
      queue = JSON.parse(kv.value) as Record<Id, string[]>;
    } catch {
      // Unreadable: nothing to move.
    }
    for (const [sessionId, texts] of Object.entries(queue)) {
      const s = this.store.getSession(sessionId);
      if (!s || s.archivedAt || !Array.isArray(texts)) continue;
      for (const text of texts) if (typeof text === "string" && text.trim()) this.append(s, text);
      this.remember(sessionId);
    }
    this.store.setKv(PEER_QUEUE_KEY, "");
  }
}

/** Free for a message of an agent's: not in a turn or waiting on the person, and Studio may write to it. */
function free(s: Session): boolean {
  return !inTurn(s.status) && writable(s);
}

function writable(s: Session): boolean {
  return s.writer === "workbench" || s.writer === "terminal-shared";
}
