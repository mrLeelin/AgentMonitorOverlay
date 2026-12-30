import { isDeepStrictEqual } from "node:util";
import { codexAnswers, elicitationForm, formContent, storedAnswers, type ApprovalDecision, type Id, type QuestionReply, type Session, type SessionItem } from "@amo-studio/protocol";
import type { RuntimePolicy } from "../policy.js";
import { newId } from "../../store/store.js";
import type { ServerRequest } from "./rpc-client.js";
import type { CodexServerHandle } from "./server-manager.js";
import { inputQuestions } from "./describe.js";
import { clockFor } from "./turn-clock.js";
import { approvalKey, ELICITATION, isApprovalMethod, USER_INPUT, type CodexCore, type PendingApproval, type PendingQuestion } from "./state.js";

import { currentTightenEpoch, executionGrant, withdrawalVersion } from "../../store/execution-policy.js";
import { codexLimit } from "./execution.js";
import { isManagedPeer, taskExecutionPermission } from "../../store/task-execution-permission.js";
import { currentMessagePurpose } from "../message-purpose.js";

export interface KeptAsks {
  approvals: [string, Omit<PendingApproval, "client">][];
  questions: [Id, Omit<PendingQuestion, "client">][];
}

// What waits for the person in a Codex session (stage 16 split out of codex-runtime.ts): approvals (broadcast, first
// answer wins), request_user_input and MCP forms (question items), request_user_input_async (a card; the answer is the
// next message), and the session's status while they wait.

export class CodexAsks {
  private readonly approvals = new Map<string, PendingApproval>();
  /** question item id -> the server request waiting for its answer */
  private readonly questions = new Map<Id, PendingQuestion>();

  constructor(private readonly core: CodexCore, private readonly agentCommandProblem: RuntimePolicy["agentCommandProblem"],
    private readonly checkAssignment: RuntimePolicy["assignmentPermission"]) {}

  // Only a handover of the *same* live RPC connection can reuse an approval receipt.
  // A newly spawned server can reuse request numbers and must take cancelStale instead.
  checkpoint(): KeptAsks {
    return {
      approvals: [...this.approvals].map(([key, { client: _connection, ...a }]) => [key, a]),
      questions: [...this.questions].map(([key, { client: _connection, ...q }]) => [key, q]),
    };
  }

  restore(snapshot: KeptAsks, handles: Map<string, CodexServerHandle>): void {
    for (const [key, a] of snapshot.approvals) {
      const session = this.core.store.getSession(a.sessionId);
      const item = this.core.store.getItem(a.itemId);
      const handle = handles.get(a.profileId);
      if (!handle || session?.profileId !== a.profileId || session.runtimeRef !== a.threadId ||
          item?.type !== "approval" || item.sessionId !== a.sessionId || item.approvalId !== a.approvalId) throw new Error("接管时审批身份不匹配。");
      this.approvals.set(key, { ...a, client: handle.client });
    }
    for (const [key, q] of snapshot.questions) {
      const item = this.core.store.getItem(q.itemId);
      const handle = handles.get(q.profileId), session = this.core.store.getSession(q.sessionId);
      // A pre-upgrade snapshot has no thread id, but still needs the same retained connection.
      if (!handle || !session?.runtimeRef || session.profileId !== q.profileId || q.threadId && session.runtimeRef !== q.threadId ||
          key !== q.itemId || item?.type !== "question" || item.sessionId !== q.sessionId || item.state !== "pending") throw new Error("接管时提问身份不匹配。");
      this.questions.set(key, { ...q, threadId: session.runtimeRef, client: handle.client });
    }
  }

  private commandBoundary(session: Session, turnId?: string) {
    const { store } = this.core;
    const { id, taskId, workspaceId } = session;
    const state = this.core.sessionState(id);
    const itemId = turnId && state.turns.get(turnId);
    const item = itemId && store.getItem(itemId);
    const execution = item && item.type === "turn" && item.sessionId === id && item.turnId === turnId ? item.request?.execution : undefined;
    const grant = executionGrant(store, taskId);
    // A thread that followed a read-only default can now have one confirmed desktop work request at standard.
    // An early approval callback can precede turn/start's reply. Acceptance below still requires the original receipt.
    const followsStandard = session.options.followsTask && session.options.executionMode === "read-only" &&
      (!execution || (execution.mode === "standard" && execution.purpose === "work"));
    const limit = codexLimit(store, taskId, followsStandard ? { ...session.options, permission: "workspace-write", executionMode: "standard" } : session.options);
    const scoped = !!grant || !!session.options.executionMode || limit === "standard" || execution?.mode === "standard";
    const blocked = isManagedPeer(store, session) || limit === "read-only" || limit === "limited" || grant?.mode === "limited" ||
      (taskExecutionPermission(store, taskId) && !grant) || currentMessagePurpose(store, id) === "inquiry" ||
      (taskId && store.getKv("execution.wait:" + taskId)) || store.getKv("execution.stopping:" + id) ||
      (execution && (!execution.verified || execution.approval === "never" || execution.purpose === "inquiry" ||
        (scoped && (execution.mode !== "standard" || execution.reviewer !== "user"))));
    // Widening defaults never approves or invalidates a pending standard command. Revocation does, even after reopening.
    const scope = JSON.stringify([taskId, workspaceId, session.cwd, currentTightenEpoch(store, workspaceId), withdrawalVersion(store, taskId), taskId && store.getKv("execution.epoch:" + taskId)?.value]);
    return { blocked, scoped, scope, grant, execution, active: !!turnId && state.activeTurnId === turnId };
  }

  onServerRequest(handle: CodexServerHandle, r: ServerRequest): void {
    const scope = r.params as { threadId?: string; serverName?: string };
    const owner = scope.threadId ? this.core.findByThread(scope.threadId) : undefined;
    // A permission profile lasts for a turn or a whole thread. A single-command
    // confirmation must never be translated to that wider, differently shaped response.
    if (r.method === "item/permissions/requestApproval") {
      handle.client.respond(r.id, { permissions: {}, scope: "turn" });
      if (owner) this.core.appendItem(owner.id, { type: "notice", level: "warning", message: "没有授予整轮或整会话权限。请针对需要的命令申请单次批准。" }, { method: r.method });
      return;
    }
    if (owner?.taskId && this.core.store.getTask(owner.taskId)?.lead && isApprovalMethod(r.method) && (r.method !== ELICITATION || scope.serverName !== "amo")) {
      // A stale turn can still ask after its task becomes 主控. Never turn this into a writable approval.
      handle.client.respond(r.id, r.method === ELICITATION ? { action: "decline", content: null, _meta: null } : { decision: "decline" });
      return;
    }
    if (r.method === USER_INPUT || (r.method === ELICITATION && elicitationForm((r.params as { requestedSchema?: unknown }).requestedSchema))) return this.onQuestion(handle, r);
    if (!isApprovalMethod(r.method)) return;
    const params = r.params as { threadId?: string; turnId?: string; itemId?: string; command?: string | null; reason?: string | null; cwd?: string; message?: string; serverName?: string };
    const threadId = params.threadId;
    const s = threadId ? this.core.findByThread(threadId) : undefined;
    if (!s || !threadId) return;
    const key = approvalKey(s.id, String(r.id));
    if (this.approvals.has(key)) return; // replayed on resubscribe
    // The server may reuse an RPC id after reconnecting. The UI receipt names this exact pending item.
    const approvalId = newId("approval");
    const elicitation = r.method === ELICITATION;
    const kind = elicitation ? "permissions" : r.method.includes("fileChange") || r.method === "applyPatchApproval" ? "fileChange" : r.method.includes("permissions") ? "permissions" : "command";
    // The tool row the approval is for already has a readable summary (the command without its shell wrapper, the files).
    const toolItemId = params.itemId ? this.core.sessionState(s.id).items.get(params.itemId) : undefined;
    const tool = toolItemId ? this.core.store.getItem(toolItemId) : undefined;
    const toolSummary = tool?.type === "tool" ? (kind === "command" ? tool.input : tool.summary) || undefined : undefined;
    const details = r.params as { kind?: string; networkApprovalContext?: unknown; environmentId?: string };
    const command = Array.isArray(params.command) ? params.command.join(" ") : params.command;
    const { blocked, scoped, scope: commandScope, grant, active } = this.commandBoundary(s, params.turnId);
    if (!elicitation && (blocked || (scoped && (r.method !== "item/commandExecution/requestApproval" ||
          !command?.trim() || !active || (details.kind && details.kind !== "command") || details.networkApprovalContext)))) {
      handle.client.respond(r.id, { decision: "decline" });
      this.core.appendItem(s.id, { type: "notice", level: "warning", message: "当前执行权限不允许这项申请。标准开发仅支持明确的单条命令审批。" }, { method: r.method });
      return;
    }
    const problem = kind === "command" && this.agentCommandProblem(this.core.store, params.cwd ?? s.cwd, command || toolSummary);
    if (problem) {
      handle.client.respond(r.id, { decision: "decline" });
      this.core.appendItem(s.id, { type: "notice", level: "warning", message: problem }, { method: r.method });
      return;
    }
    const item = this.core.appendItem(s.id, {
      type: "approval",
      approvalId,
      kind,
      summary: elicitation ? (params.message ?? `MCP 服务 ${params.serverName ?? ""} 请求批准`) : (command || toolSummary || params.reason || r.method),
      ...(elicitation ? (params.serverName ? { detail: `MCP：${params.serverName}` } : {}) : scoped ? {
        detail: [params.cwd, details.environmentId, params.reason, "仅批准本次命令及其子进程，可能访问项目外文件和网络。"].filter(Boolean).join(" · "),
      } : params.cwd ? { detail: params.cwd } : {}),
      state: "pending",
    }, { method: r.method, ...(params.itemId ? { itemId: params.itemId } : {}), ...(params.turnId ? { turnId: params.turnId } : {}) });
    this.approvals.set(key, { kind: elicitation ? "elicitation" : "approval", sessionId: s.id, itemId: item.id, approvalId, profileId: handle.profileId, requestId: r.id, threadId, client: handle.client,
      ...(!elicitation ? { turnId: params.turnId, commandScope, executionScope: grant?.scope } : {}) });
    clockFor(this.core.sessionState(s.id), params.turnId)?.wait(item.id, true);
    this.core.setStatus(s.id, "awaiting-approval");
  }

  /** request_user_input, or an MCP form with fields to fill in: a question item instead of an approval. */
  private onQuestion(handle: CodexServerHandle, r: ServerRequest): void {
    const params = r.params as { threadId?: string; turnId?: string | null; itemId?: string; questions?: unknown; message?: string; serverName?: string; requestedSchema?: unknown };
    const s = params.threadId ? this.core.findByThread(params.threadId) : undefined;
    if (!s || !params.threadId) return;
    // Replayed on resubscribe: the item already stands for it.
    if ([...this.questions.values()].some((q) => q.profileId === handle.profileId && String(q.requestId) === String(r.id))) return;
    const raw = { method: r.method, ...(params.itemId ? { itemId: params.itemId } : {}), ...(params.turnId ? { turnId: params.turnId } : {}) };
    const questions = r.method === USER_INPUT ? inputQuestions(params.questions) : [];
    const item =
      r.method === USER_INPUT
        ? this.core.appendItem(s.id, { type: "question", source: "codex-input", questions, state: "pending" }, raw)
        : this.core.appendItem(
            s.id,
            { type: "question", source: "mcp-form", message: params.message ?? "", form: elicitationForm(params.requestedSchema)!, ...(params.serverName ? { serverName: params.serverName } : {}), state: "pending" },
            raw,
          );
    this.questions.set(item.id, { kind: r.method === USER_INPUT ? "input" : "form", sessionId: s.id, itemId: item.id,
      profileId: handle.profileId, requestId: r.id, threadId: params.threadId, client: handle.client, questions });
    clockFor(this.core.sessionState(s.id), params.turnId)?.wait(item.id, true);
    this.core.setStatus(s.id, "awaiting-answer");
  }

  /** Answers a pending approval. Throws if it was already answered here or elsewhere. */
  async respondApproval(sessionId: Id, approvalId: string, decision: ApprovalDecision): Promise<void> {
    const pending = [...this.approvals.values()].find((approval) => approval.sessionId === sessionId && approval.approvalId === approvalId);
    const conflict = (message: string) => Object.assign(new Error(message), { code: "conflict" });
    const stale = () => {
      const [item] = this.core.store.findItems(sessionId, "approval", { approvalId }, { newest: true, limit: 1 });
      const state = item?.type === "approval" ? item.state : undefined;
      const status = state === "accepted" ? "审批已通过" : state === "declined" ? "审批已拒绝" : "审批已过期或由其他入口处理";
      return conflict(`${status}，请刷新会话（approval ${approvalId} is not pending）。`);
    };
    if (!pending || pending.claimed) throw stale();
    const key = approvalKey(sessionId, String(pending.requestId));
    const handle = await this.core.handleFor(pending.profileId, sessionId).catch((error: unknown) => {
      if (this.approvals.get(key) !== pending || pending.claimed) throw stale();
      throw error;
    });
    const session = this.core.store.getSession(sessionId);
    const item = this.core.store.getItem(pending.itemId);
    if (this.approvals.get(key) !== pending || pending.claimed || item?.type !== "approval" || item.sessionId !== sessionId || item.approvalId !== approvalId || item.state !== "pending") throw stale();
    if (!session || session.archivedAt || session.writer === "archived" || session.profileId !== pending.profileId || session.runtimeRef !== pending.threadId || this.core.findByThread(pending.threadId)?.id !== sessionId || handle.client !== pending.client) {
      this.approvals.delete(key);
      this.core.knownState(sessionId)?.clock?.wait(pending.itemId, false);
      this.core.updateItem(item.id, () => ({ ...item, state: "resolved-elsewhere" }));
      throw conflict("审批原会话或 Codex 连接已变更，请刷新并处理仍有效的请求。");
    }
    if (!handle.client.isOpen) throw conflict("Codex 连接当前不可用，审批尚未发送，请刷新后重试。");
    if (session.taskId && this.core.store.getTask(session.taskId)?.lead) {
      if (pending.kind !== "elicitation" || item.detail !== "MCP：amo") decision = "decline";
    }
    if (pending.kind === "approval" && decision === "accept") {
      this.checkAssignment(this.core.store, session.taskId);
      const { blocked, scoped, scope, grant, active, execution } = this.commandBoundary(session, pending.turnId);
      if (blocked || pending.commandScope !== scope || grant?.scope !== pending.executionScope || (pending.turnId && !active) ||
          (scoped && (!active || !execution?.verified || item.kind !== "command" || item.raw?.method !== "item/commandExecution/requestApproval"))) {
        throw conflict("本次执行权限已变化或正在收回。请拒绝旧请求，或取消待生效的权限修改后再核对。");
      }
    }
    // Keep the native identity until resolution or disconnect so a replay cannot reopen this approval.
    pending.claimed = true;
    this.core.knownState(sessionId)?.clock?.wait(pending.itemId, false);
    try {
      handle.client.respond(
        pending.requestId,
        pending.kind === "elicitation" ? { action: decision === "accept" ? "accept" : "decline", content: decision === "accept" ? {} : null, _meta: null } : { decision },
      );
    } catch {
      this.core.updateItem(pending.itemId, (current) => current.type === "approval" && current.state === "pending" ? { ...current, state: "resolved-elsewhere" } : current);
      this.afterAnswer(sessionId);
      throw conflict("无法确认 Codex 是否收到审批答复。请刷新原会话核对请求状态。");
    }
    this.core.updateItem(pending.itemId, (current) => current.type === "approval" && current.state === "pending" ? { ...current, state: decision === "accept" ? "accepted" : "declined" } : current);
    this.afterAnswer(sessionId);
  }

  /**
   * Answers request_user_input (answers by question id; dismissing answers none) or an MCP form (accept with the
   * values, or decline). Secret answers go to Codex only; the item keeps them masked.
   */
  async answerQuestion(sessionId: Id, itemId: Id, reply: QuestionReply): Promise<void> {
    const asked = this.core.store.getItem(itemId);
    const stale = () => Object.assign(new Error(`问题已处理或已失效，请刷新原会话（question ${itemId} is not pending）。`), { code: "conflict" });
    if (asked?.type !== "question" || asked.sessionId !== sessionId || asked.state !== "pending") throw stale();
    if (asked.source === "codex-async") {
      // A dismissal needs no message. SessionsFeature sends a card answer through the normal message path.
      if (reply.action !== "answer" && reply.action !== "dismiss") throw new Error(`questions take an answer, not ${reply.action}`);
      this.core.updateItem(itemId, (it) =>
        it.type === "question" && it.state === "pending"
          ? { ...it, state: reply.action === "answer" ? "answered" : "dismissed", ...(reply.action === "answer" ? { answers: storedAnswers(it.questions ?? [], reply.answers) } : {}) }
          : it,
      );
      // Asked mid-turn (stage 13: the session waits for the person at once): the turn may still be going.
      if (this.core.sessionState(sessionId).activeTurnId) this.afterAnswer(sessionId);
      else if (reply.action === "dismiss" && this.core.store.getSession(sessionId)?.status === "awaiting-answer" && !this.openAsync(sessionId).length) this.core.setStatus(sessionId, "idle");
      return;
    }
    const pending = this.questions.get(itemId);
    if (!pending || pending.sessionId !== sessionId) throw stale();
    const handle = await this.core.handleFor(pending.profileId, sessionId);
    const item = this.core.store.getItem(itemId);
    const session = this.core.store.getSession(sessionId);
    // A native resolution, interrupt or reconnect may have won while the RPC connection was being prepared.
    if (this.questions.get(itemId) !== pending || item?.type !== "question" || !isDeepStrictEqual(asked, item) ||
        item.source !== (pending.kind === "form" ? "mcp-form" : "codex-input")) throw stale();
    if (!session || session.archivedAt || session.holderRetired || session.writer === "archived" || session.profileId !== pending.profileId ||
        session.runtimeRef !== pending.threadId || this.core.findByThread(pending.threadId)?.id !== sessionId || handle.client !== pending.client) {
      this.closeQuestion(pending, "cancelled");
      throw stale();
    }
    if (!handle.client.isOpen) throw Object.assign(new Error("Codex 连接当前不可用，答复尚未发送，请刷新后重试。"), { code: "conflict" });
    if (pending.kind === "form" && session.taskId && this.core.store.getTask(session.taskId)?.lead && item.serverName !== "amo") {
      handle.client.respond(pending.requestId, { action: "decline", content: null, _meta: null });
      this.closeQuestion(pending, "dismissed");
      this.afterAnswer(sessionId);
      return;
    }
    if (pending.kind === "input") {
      if (reply.action !== "answer" && reply.action !== "dismiss") throw new Error(`questions take an answer, not ${reply.action}`);
      const answers = reply.action === "answer" ? reply.answers : [];
      handle.client.respond(pending.requestId, codexAnswers(pending.questions, answers));
      this.closeQuestion(pending, reply.action === "answer" ? "answered" : "dismissed", reply.action === "answer" ? { answers: storedAnswers(pending.questions, answers) } : {});
    } else {
      if (reply.action === "submit") {
        const form = item.form ?? [];
        const checked = formContent(form, reply.values);
        if ("error" in checked) throw new Error(checked.error);
        handle.client.respond(pending.requestId, { action: "accept", content: checked.content, _meta: null });
        this.closeQuestion(pending, "answered", { values: checked.content });
      } else if (reply.action === "dismiss") {
        handle.client.respond(pending.requestId, { action: "decline", content: null, _meta: null });
        this.closeQuestion(pending, "dismissed");
      } else throw new Error(`a form takes its values, not ${reply.action}`);
    }
    this.afterAnswer(sessionId);
  }

  /** After an answer: still waiting for another question or approval (an open async question too), or back to running. */
  afterAnswer(sessionId: Id): void {
    if ([...this.questions.values()].some((q) => q.sessionId === sessionId)) this.core.setStatus(sessionId, "awaiting-answer");
    else if ([...this.approvals.values()].some((a) => a.sessionId === sessionId && !a.claimed)) this.core.setStatus(sessionId, "awaiting-approval");
    else if (this.core.sessionState(sessionId).activeTurnId) this.core.setStatus(sessionId, this.openAsync(sessionId).length ? "awaiting-answer" : "running");
  }

  private closeQuestion(q: PendingQuestion, state: "answered" | "dismissed" | "cancelled", patch: Partial<Extract<SessionItem, { type: "question" }>> = {}): void {
    this.questions.delete(q.itemId);
    this.core.knownState(q.sessionId)?.clock?.wait(q.itemId, false);
    this.core.updateItem(q.itemId, (it) => (it.type === "question" && it.state === "pending" ? { ...it, ...patch, state } : it));
  }

  /** The session's turn ended or was interrupted: its questions can no longer be answered. */
  cancelQuestionsOf(sessionId: Id): void {
    for (const q of [...this.questions.values()]) if (q.sessionId === sessionId) this.closeQuestion(q, "cancelled");
  }

  /** Close the previous Host's UI receipts. Servers replay requests that are still live. */
  cancelStale(): void {
    for (const s of this.core.store.listSessions()) {
      if (s.runtime !== "codex") continue;
      for (const item of this.core.store.findItems(s.id, "approval", { state: "pending" })) {
        this.core.updateItem(item.id, (it) => it.type === "approval" && it.state === "pending" ? { ...it, state: "resolved-elsewhere" } : it);
      }
      for (const item of this.core.store.findItems(s.id, "question", { state: "pending" })) {
        if (item.type !== "question" || item.state !== "pending") continue;
        if (item.source !== "codex-async") {
          this.core.updateItem(item.id, it => it.type === "question" ? { ...it, state: "cancelled" } : it);
          continue;
        }
        // A crash can separate the durable userMessage echo from the question update. Never replay it.
        const reply = this.asyncReply(s.id, item.id);
        if (reply?.asyncAnswer && !reply.delivery && reply.raw?.itemId) this.deliveredAsync(s.id, reply.asyncAnswer);
      }
    }
  }

  /** request_user_input_async questions still open in a session. */
  openAsync(sessionId: Id): SessionItem[] {
    return this.core.store.findItems(sessionId, "question", { source: "codex-async", state: "pending" });
  }

  private asyncReply(sessionId: Id, itemId: Id) {
    const [reply] = this.core.store.findItems(sessionId, "user", { "asyncAnswer.itemId": itemId }, { newest: true, limit: 1 });
    return reply?.type === "user" ? reply : undefined;
  }

  /** Only the matching native userMessage echo confirms a card reply, including one held over a restart. */
  deliveredAsync(sessionId: Id, reply: NonNullable<Extract<SessionItem, { type: "user" }>["asyncAnswer"]>): void {
    const question = this.core.store.getItem(reply.itemId);
    if (question?.type !== "question" || question.sessionId !== sessionId || question.source !== "codex-async" || question.state !== "pending") return;
    this.core.updateItem(question.id, it => it.type === "question" && it.state === "pending" ? { ...it, state: "answered", answers: reply.answers } : it);
    if (this.core.sessionState(sessionId).activeTurnId) this.afterAnswer(sessionId);
    else if (this.core.store.getSession(sessionId)?.status === "awaiting-answer" && !this.waiting(sessionId) && !this.openAsync(sessionId).length &&
        !this.core.store.findItems(sessionId, "turn", { state: "running" }, { limit: 1 }).length) this.core.setStatus(sessionId, "idle");
  }

  /** A typed message answers open async questions except those with a card reply already on its way. */
  closeAsync(sessionId: Id): void {
    for (const q of this.openAsync(sessionId)) {
      const reply = this.asyncReply(sessionId, q.id);
      if (reply?.delivery === "held" || reply?.delivery === "waiting") continue;
      this.core.updateItem(q.id, (it) => (it.type === "question" && it.state === "pending" ? { ...it, state: "answered" } : it));
    }
  }

  /** A request_user_input, MCP form or approval of the session's turn waits for the person. */
  waiting(sessionId: Id): boolean {
    return [...this.questions.values()].some((q) => q.sessionId === sessionId) || [...this.approvals.values()].some((a) => a.sessionId === sessionId && !a.claimed);
  }

  /** The person's 停止 (2026-11-17): open async questions close unanswered. */
  dismissAsync(sessionId: Id): void {
    for (const q of this.openAsync(sessionId)) this.core.updateItem(q.id, (it) => (it.type === "question" && it.state === "pending" ? { ...it, state: "dismissed" } : it));
  }

  /** 停止 between turns (2026-11-17): the person stops waiting; open async questions close unanswered. */
  endAsyncWait(sessionId: Id): void {
    this.dismissAsync(sessionId);
    this.core.setStatus(sessionId, "idle");
  }

  /**
   * The connection to a server dropped (crash or restart). Answers can no longer reach pending approvals, so they are
   * closed here; if the turn is still waiting, the server replays the request after resubscribing.
   */
  onConnectionLost(profileId: Id): void {
    for (const [key, a] of this.approvals) {
      if (a.profileId !== profileId) continue;
      this.approvals.delete(key);
      this.core.updateItem(a.itemId, (item) => (item.type === "approval" && item.state === "pending" ? { ...item, state: "resolved-elsewhere" } : item));
    }
    for (const q of [...this.questions.values()]) if (q.profileId === profileId) this.closeQuestion(q, "cancelled");
  }

  /** serverRequest/resolved: answered elsewhere (an attached terminal), or no longer wanted. */
  onResolved(profileId: Id, requestId: string): void {
    for (const [key, a] of this.approvals) {
      if (a.profileId !== profileId || String(a.requestId) !== requestId) continue;
      this.approvals.delete(key);
      this.core.knownState(a.sessionId)?.clock?.wait(a.itemId, false);
      this.core.updateItem(a.itemId, (item) => (item.type === "approval" && item.state === "pending" ? { ...item, state: "resolved-elsewhere" } : item));
      if (this.core.sessionState(a.sessionId).activeTurnId) this.afterAnswer(a.sessionId);
    }
    for (const q of [...this.questions.values()]) {
      if (q.profileId !== profileId || String(q.requestId) !== requestId) continue;
      // Answered in an attached terminal (what it answered is not known here) — or, with no terminal, dropped by Codex:
      // app-server aborts a turn's pending requests when the turn ends or is interrupted and sends this before
      // turn/completed (bespoke_event_handling.rs abort_pending_server_requests, 2026-11-05). Before, that showed
      // 「已在别处回答」 for a question nobody answered.
      this.closeQuestion(q, this.core.store.getSession(q.sessionId)?.writer === "terminal-shared" ? "answered" : "cancelled");
      this.afterAnswer(q.sessionId);
    }
  }

  pendingApprovals(sessionId: Id): string[] {
    return [...this.approvals.values()].filter((a) => a.sessionId === sessionId && !a.claimed).map((a) => String(a.requestId));
  }
}
