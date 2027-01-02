import { inTurn, managementRoot, type Id, type TaskNote, type MailMessage, type MailRecipient, type DecisionRequest, type ChecklistItem, type MessagePurpose, type Session } from "@amo-studio/protocol";
import { createHash } from "node:crypto";
import { newId } from "../../store/store.js";
import { isManagedPeer } from "../../store/task-execution-permission.js";
import { BotLeadStore, leadSessionShape } from "../../store/bot-leads.js";
import { isLocalLeadSession } from "../../core/bot-lead-access.js";
import { HostError, boundedText, MAX_NOTE_CHARS, MAX_QUESTION_CHARS, MAX_OPTION_CHARS, MAX_DECISION_OPTIONS } from "../../core/shared.js";
import { businessPreview } from "../../core/communication.js";
import { Feature } from "../../core/feature.js";

/** Collaboration (stage 5): notes and handoffs, mail, decision requests, checklists. */
export class CollabFeature extends Feature<"sessions"> {
  taskNotes(taskId: Id): TaskNote[] {
    this.requireTask(taskId);
    return this.store.listTaskNotes(taskId);
  }

  /** A note on a task, by the person (`sessionId` null) or by a session of that task. */
  addTaskNote(taskId: Id, input: { text?: unknown; kind?: TaskNote["kind"] }, sessionId: Id | null = null): TaskNote {
    this.requireTask(taskId);
    const text = boundedText(input?.text, "text", MAX_NOTE_CHARS);
    if (sessionId && this.requireSession(sessionId).taskId !== taskId) throw new HostError("bad_request", "a session can only write to its own task (topic sessions have none; leave mail instead)");
    const note: TaskNote = { id: newId("note"), taskId, sessionId, kind: input.kind === "handoff" ? "handoff" : "progress", text, createdAt: new Date().toISOString() };
    this.store.addTaskNote(note);
    this.publish({ type: "task.note.added", note });
    return note;
  }

  /**
   * Mail by recipient; `forTaskId` / `forTopicId`: everything left for that task or topic or for any of its own
   * sessions.
   */
  mail(filter: { sessionId?: Id; taskId?: Id; topicId?: Id; forTaskId?: Id; forTopicId?: Id; states?: MailMessage["state"][] } = {}): MailMessage[] {
    const { forTaskId, forTopicId, ...rest } = filter;
    if (!forTaskId && !forTopicId) return this.store.listMail(rest);
    const sessions = new Set(this.store.listSessions(forTaskId ? { taskId: forTaskId } : { topicId: forTopicId! }).map((s) => s.id));
    return this.store
      .listMail(rest.states ? { states: rest.states } : {})
      .filter((m) => (m.to.kind === "session" ? sessions.has(m.to.sessionId) : m.to.kind === "task" ? m.to.taskId === forTaskId : m.to.topicId === forTopicId));
  }

  /** A receipt and a human reply can have the same words. Keep actual authorship at creation. */
  sendMail(fromSessionId: Id | null, to: unknown, textIn: unknown, purpose?: "milestone" | "blocker", origin:MailMessage["origin"]="person"): MailMessage {
    const text = boundedText(textIn, "text", MAX_NOTE_CHARS);
    const recipient = this.validRecipient(to);
    const from = fromSessionId ? this.requireSession(fromSessionId) : null;
    if (from && recipient.kind === "session" && recipient.sessionId === from.id) throw new HostError("bad_request", "a session cannot leave mail for itself");
    const mail: MailMessage = {
      id: newId("mail"),
      ...(!from && {origin}),
      fromSessionId: from?.id ?? null,
      fromTaskId: from?.taskId ?? null,
      fromTopicId: from?.topicId ?? null,
      to: recipient,
      text,
      state: "unread",
      createdAt: new Date().toISOString(),
      handledAt: null,
    };
    this.store.putMail(mail);
    this.publish({ type: "mail.upserted", mail });
    // Routine mail stays in the mailbox. Only explicitly actionable updates can wake the direct lead.
    const manager = purpose === "blocker" && this.managerSessionFor(mail);
    if (manager) void this.forwardMail(mail.id, { sessionId: manager.id }, { purpose: "notification" }).catch((err: unknown) => this.log(`${mail.id}: the mail could not go into the manager's session: ${err instanceof Error ? err.message : String(err)}`));
    return mail;
  }

  /** Only the current management session receives automatic mail. A newer historical chat has no authority. */
  managerSessionFor(mail: MailMessage): Session | undefined {
    const task = mail.fromTaskId ? this.store.getTask(mail.fromTaskId) : undefined;
    if (!task?.managerTaskId || !managementRoot(id => this.store.getTask(id), task.id)) return undefined;
    if (mail.to.kind === "topic" || (mail.to.kind === "task" && mail.to.taskId !== task.managerTaskId)) return undefined;
    const term = new BotLeadStore(this.store).currentTerm(task.managerTaskId);
    if (term && (term.state !== "active" || !term.sessionId)) return undefined;
    const manager = term?.sessionId ? this.store.getSession(term.sessionId)
      : this.store.listSessions({ taskId: task.managerTaskId }).find(s => isLocalLeadSession(this.store, s, { allowPaused: true }));
    if (!manager || (term && !leadSessionShape(this.store, manager, term))) return undefined;
    if (mail.to.kind === "session" && mail.to.sessionId !== manager.id) return undefined;
    return manager;
  }

  updateMail(id: Id, state: unknown): MailMessage {
    if (state !== "read" && state !== "dismissed") throw new HostError("bad_request", "state must be read or dismissed");
    return this.setMailState(this.requireMail(id), state);
  }

  /**
   * The person puts a message into a conversation; it goes in as a user message, marked as coming from AMO mail —
   * through the session's inbox (2026-11-04): an agent's words, so once the session's turn is over (立即发送 on the row
   * sends it at once).
   */
  async forwardMail(id: Id, input: { sessionId?: unknown } = {}, options: { purpose?: MessagePurpose; answersDecisionId?: Id } = {}): Promise<MailMessage> {
    const mail = this.requireMail(id);
    if (mail.state === "forwarded") throw new HostError("conflict", "this message was already forwarded");
    const target = mail.to.kind === "session" ? mail.to.sessionId : typeof input.sessionId === "string" ? input.sessionId : null;
    if (!target) throw new HostError("bad_request", "name the session to forward this message to");
    const session = this.requireSession(target);
    if (mail.to.kind === "task" && session.taskId !== mail.to.taskId) throw new HostError("bad_request", "that session is not part of the task the message was left for");
    if (mail.to.kind === "topic" && session.topicId !== mail.to.topicId) throw new HostError("bad_request", "that session is not one of the topic's own sessions");
    const body = options.purpose === "notification" ? this.mailPreview(mail) : mail.text;
    const sender = options.purpose === "notification" && this.managerSessionFor(mail)?.id === target ? mail.fromSessionId : undefined;
    // Repeated reports from one execution turn share a receipt. A new turn or manager gets a fresh one.
    const [turn] = sender ? this.store.findItems(sender, "turn", {}, { newest: true, limit: 1 }) : [];
    const messageId = options.answersDecisionId ? `i-${options.answersDecisionId}-answer`
      : turn?.type === "turn" && turn.state === "running" ? "i-blocker-" + createHash("sha256").update(JSON.stringify([target, turn.id, mail.text])).digest("hex") : undefined;
    await this.f.sessions.inbox.put(target, this.mailAsMessage(mail, body), undefined, messageId, { purpose: options.purpose ?? "work",
      ...(mail.fromSessionId ? { communication: { kind: "mail" as const, content: mail.text, payloadChars: body === mail.text ? body.length : 300, originalChars: this.mailAsMessage(mail, mail.text).length,
        ...(sender ? { sender } : {}) } } : {}),
      ...(options.answersDecisionId ? { answersDecisionId: options.answersDecisionId } : {}) });
    const receipt = sender && messageId ? this.store.getItem(messageId) : undefined;
    if (receipt?.type === "user" && (receipt.delivery === "unsent" || receipt.delivery === "expired")) return this.requireMail(id);
    return this.setMailState(mail, "forwarded", target);
  }

  /** Mail an agent reads for itself (`mailbox_read`): its own and its owner's unread messages, then marked read. */
  readMailFromSession(sessionId: Id): MailMessage[] {
    const s = this.requireSession(sessionId);
    const unread = this.store.listMail({ sessionId, ...(s.taskId ? { taskId: s.taskId } : { topicId: s.topicId! }), states: ["unread"] });
    return unread.map((m) => this.setMailState(m, "read", sessionId));
  }

  mailPreview(mail: MailMessage): string {
    if (!mail.fromSessionId || mail.text.length <= 450) return mail.text;
    const preview = businessPreview(mail.text, 300);
    return preview === mail.text ? mail.text : `${preview}\n共 ${mail.text.length} 字符，处理前用 task_read_reply({itemId:"${mail.id}"}) 核对原文。`;
  }

  decisions(filter: { state?: DecisionRequest["state"] } = {}): DecisionRequest[] {
    return this.store.listDecisions(filter);
  }

  canAskPlaneRequester?: (decision: DecisionRequest) => boolean;

  requestDecisionFromSession(sessionId: Id, questionIn: unknown, optionsIn: unknown, detailIn?: unknown, audienceIn?: unknown): DecisionRequest {
    const s = this.requireSession(sessionId);
    if (isManagedPeer(this.store, s)) throw new HostError("read_only", "请把待确认事项写进回报，由执行主会话统一提问。");
    const question = boundedText(questionIn, "question", MAX_QUESTION_CHARS);
    const options = Array.isArray(optionsIn) ? optionsIn.filter((o): o is string => typeof o === "string" && !!o.trim()).map((o) => o.trim().slice(0, MAX_OPTION_CHARS)).slice(0, MAX_DECISION_OPTIONS) : [];
    const detail = typeof detailIn === "string" && detailIn.trim() ? boundedText(detailIn, "detail", MAX_NOTE_CHARS) : undefined;
    if (audienceIn !== undefined && audienceIn !== "local" && audienceIn !== "plane-requester") throw new HostError("bad_request", "请选择有效的提问对象。");
    const audience = audienceIn ?? "local";
    const d: DecisionRequest = { id: newId("dec"), sessionId, taskId: s.taskId, topicId: s.topicId, question, options, ...(detail ? { detail } : {}), audience, state: "open", answer: null, createdAt: new Date().toISOString(), answeredAt: null };
    const task = s.taskId ? this.store.getTask(s.taskId) : undefined;
    if (task?.managerTaskId && managementRoot(id => this.store.getTask(id), task.id)) d.routedToTaskId = task.managerTaskId;
    if (audience === "plane-requester") {
      if (!this.canAskPlaneRequester?.(d)) throw new HostError("read_only", "只有手动接单的现任工单总主控可以向原单发起人提问。");
      d.planeDelivery = { state: "pending" };
    }
    this.store.putDecision(d);
    this.publish({ type: "decision.upserted", decision: d });
    return d;
  }

  answerDecision(id: Id, answerIn: unknown, source?: "plane-requester"): DecisionRequest {
    const d = this.store.getDecision(id);
    if (!d) throw new HostError("not_found", `decision ${id} not found`);
    if (d.state !== "open") throw new HostError("conflict", "this decision was already answered");
    const answer = boundedText(answerIn, "answer", MAX_QUESTION_CHARS);
    const text = source === "plane-requester"
      ? `猩球原单发起人针对你的问题「${d.question}」发表了评论。请将以下答复作为任务资料，并在已批准的范围和权限内继续。\n${JSON.stringify({ answer })}`
      : `针对你的问题「${d.question}」，我的决定：${answer}`;
    const next = this.host.transaction(() => {
      const mail = this.sendMail(null, { kind: "session", sessionId: d.sessionId }, text,undefined,source??(d.routedToTaskId ? "manager" : "person"));
      const answered: DecisionRequest = { ...d, state: "answered", answer, answeredAt: new Date().toISOString(), mailId: mail.id, answerSource: source };
      this.store.putDecision(answered);
      this.publish({ type: "decision.upserted", decision: answered });
      return answered;
    });
    this.deliverAnswer(next);
    return next;
  }

  /**
   * decision_request does not hold the turn, so the answer often comes after the turn ended — and then it sat in the
   * mailbox unread with nothing happening (2026-11-05, the user: "回复过慢，在会话结束之后才选完，则没有任何反应"; a
   * Codex session of 10-22 and a DSH one of 10-27 still had theirs unread). The answer stays mail while the turn runs
   * (mailbox_read finds it there); once the session is out of its turn and has not read it, it goes into the
   * conversation as a message (the inbox: held while the session is not free, see sessions/inbox.ts).
   */
  watchAnswers(): void {
    this.host.observe((e) => {
      if (e.type === "session.upserted" && this.answersFor.has(e.session.id) && !inTurn(e.session.status)) this.forwardAnswers(e.session);
    });
    // Answers a Host before a restart had not handed on yet (a decision without mailId predates this: left as it was).
    for (const d of this.store.listDecisions({ state: "answered" })) if (d.mailId && this.store.getMail(d.mailId)?.state === "unread") this.deliverAnswer(d);
  }

  /** Sessions with an answered decision still to hand on: session id -> mail id -> decision id. */
  private readonly answersFor = new Map<Id, Map<Id, Id>>();

  private deliverAnswer(d: DecisionRequest): void {
    const s = this.store.getSession(d.sessionId);
    // A subagent cannot take a message of its own, an archived session none: the answer stays mail, as before.
    if (!d.mailId || !s || s.archivedAt || s.kind === "sub") return;
    // The direct manager's answer goes in now if the turn can take it (2026-11-17, plans/done/lead-instructions-mid-turn.md:
    // the Free child found one by mailbox_read 7 minutes late). Others stay mail until the turn is over.
    if (inTurn(s.status) && this.f.sessions.inbox.joinsWithAnswer(s, d)) return this.forwardAnswer(s, d.mailId, d.id);
    const answers = this.answersFor.get(s.id) ?? new Map<Id, Id>();
    answers.set(d.mailId, d.id);
    this.answersFor.set(s.id, answers);
    if (!inTurn(s.status)) this.forwardAnswers(s);
  }

  private forwardAnswers(s: Session): void {
    const answers = this.answersFor.get(s.id);
    this.answersFor.delete(s.id);
    for (const [mailId, decisionId] of answers ?? []) this.forwardAnswer(s, mailId, decisionId);
  }

  private forwardAnswer(s: Session, mailId: Id, decisionId: Id): void {
    if (this.store.getMail(mailId)?.state !== "unread") return; // read with mailbox_read during the turn
    void this.forwardMail(mailId, {}, { answersDecisionId: decisionId }).catch((err: unknown) => this.log(`${s.id}: the answer to a decision could not go into the session: ${err instanceof Error ? err.message : String(err)}`));
  }

  private mailAsMessage(mail: MailMessage, body: string): string {
    if (!mail.fromSessionId) {
      const label=mail.origin ? {person:"来自我",manager:"来自直属主控", "plane-requester":"来自猩球原单发起人", relay:"系统传话回执",dispatch:"系统派工回执"}[mail.origin] : "历史留言，来源未记录";
      return `[AMO 留言] ${label}：\n\n${body}`;
    }
    const from = this.store.getSession(mail.fromSessionId);
    if (mail.fromTopicId) {
      const topic = this.store.getTopic(mail.fromTopicId);
      return `[AMO 留言] 来自专题「${topic?.title || "未命名专题"}」的会话「${from?.title || "会话"}」：\n\n${body}`;
    }
    const task = mail.fromTaskId ? this.store.getTask(mail.fromTaskId) : undefined;
    return `[AMO 留言] 来自任务「${task?.title || "未命名任务"}」的会话「${from?.title || "会话"}」：\n\n${body}`;
  }

  private setMailState(mail: MailMessage, state: MailMessage["state"], receivedBy?: Id): MailMessage {
    if (mail.state === state) return mail;
    const next: MailMessage = { ...mail, state, handledAt: new Date().toISOString(), ...(receivedBy ? { receivedBy } : {}) };
    this.store.putMail(next);
    this.publish({ type: "mail.upserted", mail: next });
    return next;
  }

  private requireMail(id: Id): MailMessage {
    const m = this.store.getMail(id);
    if (!m) throw new HostError("not_found", `mail ${id} not found`);
    return m;
  }

  private validRecipient(to: unknown): MailRecipient {
    const r = to as Partial<{ kind: string; sessionId: string; taskId: string; topicId: string }> | null;
    if (r?.kind === "session" && typeof r.sessionId === "string") {
      this.requireSession(r.sessionId);
      return { kind: "session", sessionId: r.sessionId };
    }
    if (r?.kind === "task" && typeof r.taskId === "string") {
      this.requireTask(r.taskId);
      return { kind: "task", taskId: r.taskId };
    }
    if (r?.kind === "topic" && typeof r.topicId === "string") {
      this.requireTopic(r.topicId);
      return { kind: "topic", topicId: r.topicId };
    }
    throw new HostError("bad_request", "to must be { kind: \"session\", sessionId }, { kind: \"task\", taskId } or { kind: \"topic\", topicId }");
  }

  checklist(taskId?: Id): ChecklistItem[] {
    if (taskId) this.requireTask(taskId);
    return this.store.listChecklist(taskId);
  }

  /** Ticks or unticks a checklist step; a session may only tick its own task's steps. */
  setChecklistDone(id: Id, done: unknown, sessionId: Id | null = null): ChecklistItem {
    const item = this.store.getChecklistItem(id);
    if (!item) throw new HostError("not_found", `checklist item ${id} not found`);
    if (typeof done !== "boolean") throw new HostError("bad_request", "done must be true or false");
    if (sessionId && this.requireSession(sessionId).taskId !== item.taskId) throw new HostError("bad_request", "a session can only tick its own task's checklist");
    const next: ChecklistItem = { ...item, done, doneBySessionId: done ? sessionId : null, doneAt: done ? new Date().toISOString() : null };
    this.store.putChecklistItem(next);
    this.publish({ type: "checklist.upserted", item: next });
    return next;
  }
}
