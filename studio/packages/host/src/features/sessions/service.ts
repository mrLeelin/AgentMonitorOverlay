import { cardPermission } from "../botdata/data.js";
import { isBotDelivery } from "../checkout/bot-delivery-state.js";
import { collectInFlightWrites, taskExecutionView, codexTaskWorkPermission, effectiveTaskExecution, executionGrant, isTaskEffectivelyReadOnly, pendingExecutionCommand, personalExecutionLimit, projectExecutionRule, requireModelExecution } from "../../store/execution-policy.js";
import { executionModeRank, executionPermissionId, modelExecution, narrowerExecutionMode, sessionExecutionMode, storedAnswers } from "@amo-studio/protocol";
import { inheritedClaudeEnv } from "../../runtime/claude/config-dir.js";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { inTurn, isCommon, isLocalRuntime, readExecutionPlan, type ModelOption, type PendingHandoff, type Workspace, asyncAnswerText, composeAnnotationRefs, composeHandoffContext, composeRoleUpdate, formContent, type Attachment, type SessionOptions, type ApprovalDecision, type Id, type QuestionAnswer, type QuestionReply, type Session, type SessionItem, type TerminalAttach } from "@amo-studio/protocol";
import type { SendMode, SendOptions } from "../../runtime/runtime.js";
import type { TerminalHandle } from "../../terminal/launcher.js";
import { HostError, isRemoteCopy, optionValue, boundedText, textPreview, sessionMoving, TERMINAL_TOKEN_ENV, MAX_SESSION_TEXT_CHARS, MAX_SESSION_TITLE_CHARS } from "../../core/shared.js";
import { Feature, type FeatureHost } from "../../core/feature.js";
import { reportTurn, type ReportFallback } from "./reports.js";
import { referencedAnnotations } from "../../core/annotation-refs.js";
import { roleUpdate } from "../../core/role.js";
import { fillDefaults, readModelPrefs } from "../../core/model-prefs.js";
import { buildHandoffDigest } from "./handoff.js";
import { SessionInbox } from "./inbox.js";
import { ToolLoopWatch } from "./tool-loop.js";
import { PeerWaits } from "./peer-wait.js";
import { assignmentContext, prepareForSession, type CommunicationSpec } from "../../core/communication.js";
import { canAutoDelegate } from "../../core/subagent-policy.js";
import { currentMessagePurpose } from "../../runtime/message-purpose.js";
import { childSelection, eligibleChildren } from "./archive-children.js";
import { resolveRouteAssignment, sessionRoutes, sessionRoutingGroup } from "../config/routing-resolve.js";
import { newId } from "../../store/store.js";
import type { ContextBreakdown, SessionContextUsage, SessionForkOptions, SessionForkRequest, SessionGoalState, SessionGoalUpdate } from "@amo-studio/protocol";
import { createForkWorktree, forkGitOptions, resolveLocalBranch } from "../checkout/fork-worktree.js";
import { DIRECT_WORKTREE_PREFIX, recordedWorktrees, releaseDirectWorktree, rememberDirectWorktree, rollbackDirectCheckout, worktreeId } from "../checkout/registry.js";
import { AUTO_ASSISTANT_PREFIX, PERSONAL_INPUT_PREFIX, SESSION_WORKTREE_SWITCH_PREFIX } from "../../store/kv-keys.js";
import { AutoAssistants, type AutoAssignment } from "./auto-assistants.js";
import { resolveProjectWorktreeSettings } from "../checkout/settings.js";
import { trackSparseOperation } from "../checkout/sparse-operations.js";
import { orderDirectory, workOrder } from "../../store/work-order.js";
import { keptInPlace, leadPolicyRoot, usesLeadTree } from "../../store/lead-tree.js";
import { assertBotTaskEnabled, homeModel, isBotHome, isBotTask, recordModelOverride, taskExecutor } from "../botdata/data.js";
import { hasLeadAppointment } from "../../core/bot-lead-access.js";
import { dispatchPermissionId, peerPermission, peerPermissionLevel, type PermissionLevel } from "../../runtime/permissions.js";
import { isManagedPeer, taskExecutionNetworkAccess, taskExecutionPermission } from "../../store/task-execution-permission.js";
import { executionOwner } from "../../store/execution-owner.js";
import { captureSessionGitBase, readSessionGitBase, recordWorktreeBoundary } from "../repository/session-changes.js";

/** A message from the person still on its way after this long is written to host.log (sendMessage). */
export const SLOW_SEND_MS = 5000;
/** A session in the middle of a turn: archiving it (closing its process) would cut the turn off (session_archive). */
const busy = (s: Session) => inTurn(s.status);

type PeerInput = { text?: unknown; model?: unknown; title?: unknown; report?: unknown; workspace?: unknown; permission?: unknown; effort?: unknown; forPerson?: unknown; route?: unknown; fast?: unknown; automatic?: unknown; newTask?: unknown };
type AutoStart = { assignment: AutoAssignment; check: () => void; registered: (id: string) => void };

type WorktreeSwitch = Pick<Session, "workspaceId" | "profileId" | "runtimeRef" | "cwd"> & {
  taskId: Id; branch: string; checkout: "sparse" | "full"; paths: string[]; allocatedWorktreeId?: Id;
};

type SessionDependencies = "attachments" | "config" | "tasks" | "sharedContext";

/** Sessions: conversation, approvals, branches, archive, names and options, terminals. */
export class SessionsFeature extends Feature<SessionDependencies> {
  constructor(host: FeatureHost<SessionDependencies>, private readonly reportFallback: ReportFallback) {
    super(host);
  }

  /** Messages from agents and from Studio: held until the session is free (inbox.ts). */
  readonly inbox = new SessionInbox(this.host, this);
  private readonly assistants = new AutoAssistants(this.host, this.inbox);
  readonly peerWaits = new PeerWaits(this.host);
  // A cold model process discovers its MCP schema before sendMessage resolves.
  // The inbox stays paused until the runtime accepts the person's work message.
  private readonly workResumes = new Set<{ sessionId: Id; pause: number }>();
  discoveringResumeTools(sessionId: Id) {
    for (const entry of this.workResumes) if (entry.sessionId === sessionId && entry.pause === this.inbox.pauseVersion(sessionId)) return true;
    return false;
  }
  leadDigest?: (session: Session) => { lines: string[]; told(): void } | undefined;

  /** Terminals that hold a Claude session (handoff); closing one gives the session back. */
  private readonly handoffs = new Map<Id, TerminalHandle>();

  /** One reclaim at a time per session, or the terminal's additions would be imported twice. */
  private readonly reclaiming = new Map<Id, Promise<Session>>();
  private readonly switchingWorktrees = new Set<Id>();

  /** 任务页侧栏 (2026-11-18): the last context breakdown read per session, shown again once its process has exited. Memory only. */
  private readonly contextSeen = new Map<Id, ContextBreakdown>();

  async contextUsage(sessionId: Id): Promise<SessionContextUsage> {
    const s = this.requireSession(sessionId);
    if (s.runtime !== "claude") return { sessionId, breakdown: null, live: false, unavailable: "这个模型不提供分项，只显示总量。" };
    try {
      const now = await this.runtime.contextUsage?.(sessionId);
      if (now) {
        this.contextSeen.set(sessionId, now);
        return { sessionId, breakdown: now, live: true };
      }
    } catch (e) {
      return { sessionId, breakdown: this.contextSeen.get(sessionId) ?? null, live: false, unavailable: `读不到分项：${e instanceof Error ? e.message : String(e)}` };
    }
    const seen = this.contextSeen.get(sessionId) ?? null;
    return { sessionId, breakdown: seen, live: false, ...(seen ? {} : { unavailable: "会话进程没开着，发一条消息后再看分项。" }) };
  }
  getGoal(sessionId: Id): Promise<SessionGoalState> {
    this.requireSession(sessionId);
    return this.wrap(() => this.runtime.getGoal?.(sessionId) ?? Promise.resolve({ goal: null, unavailable: "这个 Agent 尚未接入原生 Goal。" }));
  }

  setGoal(sessionId: Id, body: unknown): Promise<SessionGoalState> {
    const session = this.requireSession(sessionId);
    if (this.store.getKv(SESSION_WORKTREE_SWITCH_PREFIX + sessionId)) throw new HostError("conflict", "请等工作树切换完成后再设置 Goal。");
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new HostError("bad_request", "请填写 Goal 目标或状态。");
    const b = body as Record<string, unknown>, input: SessionGoalUpdate = {};
    if (Object.keys(b).some((key) => !["objective", "tokenBudget", "roundBudget", "status"].includes(key))) throw new HostError("bad_request", "Goal 参数包含不支持的字段。");
    if ("objective" in b) {
      if (typeof b.objective !== "string" || !b.objective.trim() || [...b.objective.trim()].length > 4000) throw new HostError("bad_request", "目标不能为空，且不能超过 4000 字符。");
      input.objective = b.objective.trim();
    }
    if ("tokenBudget" in b) {
      if (typeof b.tokenBudget !== "number" || !Number.isSafeInteger(b.tokenBudget) || b.tokenBudget <= 0) throw new HostError("bad_request", "Token 预算必须是正整数。");
      input.tokenBudget = b.tokenBudget;
    }
    if ("roundBudget" in b) {
      if (typeof b.roundBudget !== "number" || !Number.isSafeInteger(b.roundBudget) || b.roundBudget <= 0) throw new HostError("bad_request", "续跑轮数上限必须是正整数。");
      input.roundBudget = b.roundBudget;
    }
    if ("status" in b) {
      if (b.status !== "active" && b.status !== "paused") throw new HostError("bad_request", "Goal 状态只能是开启或暂停。");
      input.status = b.status;
    }
    if (!Object.keys(input).length) throw new HostError("bad_request", "请填写 Goal 目标或状态。");
    if (input.status !== "paused" || input.objective !== undefined) assertBotTaskEnabled(this.store, session.taskId);
    if (!this.runtime.setGoal) throw new HostError("bad_request", "这个 Agent 尚未接入原生 Goal。");
    const firstWork = input.status !== "paused" && this.f.tasks.isUnstartedTodo(session.taskId);
    return this.wrap(() => this.runtime.setGoal!(sessionId, input)).then((state) => {
      if (firstWork && session.taskId && state.goal?.status === "active") this.f.tasks.startFiledTask(session.taskId);
      return state;
    });
  }

  clearGoal(sessionId: Id): Promise<SessionGoalState> {
    this.requireSession(sessionId);
    if (!this.runtime.clearGoal) throw new HostError("bad_request", "这个 Agent 尚未接入原生 Goal。");
    return this.wrap(() => this.runtime.clearGoal!(sessionId));
  }

  /** Renames a session in its own runtime (the stored title follows the runtime's name). */
  renameSession(sessionId: Id, titleIn: unknown): Promise<Session> {
    const s = this.requireSession(sessionId);
    if (s.archivedAt) throw new HostError("read_only", "archived sessions cannot be renamed");
    const title = boundedText(titleIn, "title", 100);
    return this.wrap(() => this.runtime.rename(sessionId, title));
  }

  /** Changes some of the session's options; null (or "") clears one back to the profile's default. */
  updateSessionOptions(sessionId: Id, patch: unknown): Promise<Session> {
    const s = this.store.getSession(sessionId);
    if (!s) throw new HostError("not_found", `session ${sessionId} not found`);
    const p = patch && typeof patch === "object" ? (patch as Record<string, unknown>) : {};
    const next: SessionOptions = { ...s.options };
    for (const key of ["model", "effort", "permission"] as const) {
      if (!(key in p)) continue;
      const value = optionValue(p[key], key);
      if (value) next[key] = value;
      else delete next[key];
    }
    const granted = isManagedPeer(this.store, s) ? "read-only" : s.taskId && !this.store.getTask(s.taskId)?.lead ? taskExecutionPermission(this.store, s.taskId) : undefined;
    if (granted && next.permission !== ((!isManagedPeer(this.store, s) && cardPermission(this.store, s.taskId, s.runtime)) || dispatchPermissionId(s.runtime, granted))) {
      throw new HostError("bad_request", "此执行卡的权限由主控派工指定。");
    }
    const permissionChange = s.options.permission !== next.permission || ("permission" in p && (!!codexTaskWorkPermission(this.store, s) ||
      !!s.options.executionPin || !!s.options.standardPermissionPinned || p.executionRevision !== undefined));
    const pin = narrowerExecutionMode(s.options.executionPin, s.options.standardPermissionPinned ? "standard" : undefined);
    const desired = sessionExecutionMode({ permission: next.permission });
    if ("permission" in p && s.taskId && (p.executionRevision !== undefined || pin && (!desired || executionModeRank(desired) > executionModeRank(pin)))) {
      const view = taskExecutionView(this.store, s.taskId);
      if (p.executionRevision !== view.revision || view.tightening) throw new HostError("conflict", "会话或任务权限已变化，请重新核对后再调整。");
    }
    if (!granted && (permissionChange || s.options.model !== next.model)) {
      const project = personalExecutionLimit(this.store, s);
      const limit = permissionChange ? (!next.permission ? narrowerExecutionMode(project, s.options.executionMode) : project) : narrowerExecutionMode(project, s.options.executionMode);
      if (limit && (permissionChange || limit !== "full")) {
        const selection = permissionChange ? requireModelExecution(limit, s.runtime, next.permission)
          : s.runtime === "codex" && next.permission === "ask" && limit === "standard" ? { permission: "ask", executionMode: limit }
          : modelExecution(limit, s.runtime, next.permission) ?? requireModelExecution(limit, s.runtime);
        delete next.executionMode;
        Object.assign(next, selection);
      } else if (permissionChange) delete next.executionMode;
      if (permissionChange) {
        // Retired defaults can be stricter than the current project even without an
        // explicit session pin. A reset from an older client must not remove that cap.
        const prior = s.options.executionMode;
        if (project && prior && prior !== "full" && p.executionRevision === undefined &&
            executionModeRank(next.executionMode ?? project) > executionModeRank(prior) && !codexTaskWorkPermission(this.store, s)) {
          throw new HostError("conflict", "原会话权限更严格，请在任务权限中确认恢复跟随。");
        }
        if (s.runtime === "codex" && next.executionMode === "standard" && limit === "full") next.standardPermissionPinned = true;
        else delete next.standardPermissionPinned;
        const chosen = next.executionMode ?? desired;
        if (chosen && chosen !== "full" && (project && chosen !== project || !project && p.executionRevision !== undefined)) {
          next.executionPin = chosen;
          delete next.followsTask;
        } else {
          delete next.executionPin;
          if (project && next.executionMode === project) next.followsTask = true;
        }
      }
      if ((limit || s.options.executionMode || p.executionRevision !== undefined) && (permissionChange || s.options.executionMode !== next.executionMode) &&
          (sessionMoving(s) || pendingExecutionCommand(this.store, s.id) || this.runtime.hasPendingDispatch?.(s.id) || s.writer !== "workbench")) {
        throw new HostError("conflict", "请先处理本轮请求、结束后台命令并收回终端，再修改执行权限。");
      }
    }
    if ("fast" in p) {
      if (typeof p.fast === "boolean") next.fast = p.fast;
      else if (p.fast === null) delete next.fast;
      else throw new HostError("bad_request", "fast must be true, false or null");
    }
    const changedModel = next.model !== s.options.model || next.effort !== s.options.effort || next.fast !== s.options.fast;
    // While awaiting a cross-runtime handoff, the target runtime has not started yet; save options directly.
    if (s.pendingHandoff && !s.runtimeRef && !s.botLeadTerm && !(s.taskId && this.store.getTask(s.taskId)?.lead)) {
      const updated = this.store.updateSession(sessionId, { options: next });
      this.publish({ type: "session.upserted", session: updated });
      if (changedModel) this.rememberHolderModel(updated, s.options);
      return Promise.resolve(updated);
    }
    return this.wrap(async () => {
      const updated = await this.runtime.setOptions(sessionId, next);
      if (changedModel) this.rememberHolderModel(updated, s.options);
      return updated;
    });
  }

  /** A held card keeps the person's choice. Only a model or effort change gets the 人工改 label. */
  private rememberHolderModel(session: Session, previous: SessionOptions): void {
    if (!session.taskId || session.parentId || isManagedPeer(this.store, session) || this.store.getTask(session.taskId)?.lead) return;
    if (!recordModelOverride(this.store, session.taskId, session.options, previous)) return;
    const task = this.store.getTask(session.taskId);
    if (task) this.publish({ type: "task.upserted", task });
  }

  latestReplies(taskId: Id): Record<Id, string> {
    this.requireTask(taskId);
    return this.store.latestTaskReplies(taskId);
  }

  /** `tail`: only the last that many (0: all), plus earlier questions, approvals and one-time edits awaiting the person. */
  items(sessionId: Id, afterSeq = 0, tail = 0, includePlan = false): SessionItem[] {
    const session = this.requireSession(sessionId);
    if (tail <= 0) return this.store.listItems(sessionId, afterSeq);
    const last = this.store.listLastItems(sessionId, tail);
    const from = last[0]?.seq ?? Infinity;
    const waiting = (["question", "approval"] as const).flatMap((type) => this.store.findItems(sessionId, type, { state: "pending" })).filter((i) => i.seq < from);
    // A streaming message or pending tool can still become invalid, so retain the older fallback until it settles.
    if (includePlan && last.length === tail && from > 1 && !last.some(i =>
      ((i.type === "agent" && !i.streaming) || (i.type === "tool" && i.status === "completed")) && readExecutionPlan(i))) {
      const plan = this.store.latestExecutionPlan(sessionId, from);
      if (plan) waiting.push(plan);
    }
    if (from > 1 && session.taskId && this.store.getTask(session.taskId)?.lead) {
      waiting.push(...this.store.findItems(sessionId, "notice", { "leadOperation.state": "pending" }).filter(i => i.seq < from));
      waiting.push(...this.store.findItems(sessionId, "notice", { "leadPatch.state": "pending" }, { newest: true, limit: 1 }).filter(i => i.seq < from));
    }
    return [...waiting, ...last].sort((a, b) => a.seq - b.seq);
  }

  /** Unlike the first page, earlier pages never prepend pending items outside their window. */
  itemsBefore(sessionId: Id, beforeSeq: number, count: number): SessionItem[] {
    this.requireSession(sessionId);
    return this.store.listLastItems(sessionId, count, beforeSeq);
  }

  editItems(sessionId: Id, firstOnly: boolean): SessionItem[] {
    this.requireSession(sessionId);
    return this.store.listEditItems(sessionId, firstOnly);
  }

  workAlerts(sessionId: Id) {
    this.requireSession(sessionId);
    return this.store.workAlerts(sessionId);
  }

  itemsJson(sessionId: Id, afterSeq: number): Buffer {
    this.requireSession(sessionId);
    return this.store.listItemsJson(sessionId, afterSeq);
  }

  /**
   * `attachments`: ids of uploaded images to send along. `annotations`: annotations of this session the message refers
   * to (批注1…), written after the text (composeAnnotationRefs) and marked sent. With either, the text may be empty.
   * When the session's place in AMO changed since it was last told (its task joined a topic, was referenced on another
   * canvas, became a 主控…), a short note of what changed goes last (composeRoleUpdate).
   */
  async sendMessage(sessionId: Id, text: string, attachments: readonly Id[] = [], annotations: readonly Id[] = [], options: SendOptions & { collaboration?: CommunicationSpec } = {}): Promise<{ mode: SendMode }> {
    const pause = this.inbox.pauseVersion(sessionId);
    const session = await this.syncHomeModel(sessionId);
    assertBotTaskEnabled(this.store, session.taskId);
    // A conversation about a pending personal delivery must not invalidate the version being reviewed.
    // Explicit rework (including a return from the review dialog) still starts a work turn.
    if (options.fromPerson && options.purpose === undefined && !options.asyncAnswer && session.taskId && session.kind === "main") {
      const task = this.store.getTask(session.taskId);
      if (task?.column === "review" && !task.lead && this.f.tasks.deliveryMode(task)) {
        const report = this.f.tasks.latestDelivery(task.id);
        if (report?.state === "submitted" && !report.withdrawn && !report.reopened) options = { ...options, purpose: "inquiry" };
      }
    }
    if (options.afterTurn && session.writer === "terminal-handoff") throw new HostError("read_only", "会话已交给终端，工作台暂时只读。");
    const referenced = annotations.length ? referencedAnnotations(this.store, sessionId, annotations) : null;
    if (referenced) {
      const result = await this.sendMessage(sessionId, composeAnnotationRefs(text ?? "", referenced.refs), attachments, [], options);
      referenced.markSent((event) => this.publish(event));
      return result;
    }
    const images = this.f.attachments.messageImages(attachments);
    if (!text?.trim() && !images.length) throw new HostError("bad_request", "text is required");
    if (options.collaboration && !options.fromPerson && !options.queuedFromDevice && !options.communication && !isRemoteCopy(session)) {
      const ready = prepareForSession(this.store, session, text, options.collaboration);
      options = { ...options, communication: ready.communication, skillText: options.skillText ?? text };
      text = ready.text;
    }
    // Only backfill a pending initial baseline (or brand-new session with 0 items) before the first turn writes/commits.
    const gitBase = session.runtime !== "remote" ? readSessionGitBase(this.store, sessionId) : null;
    if (session.runtime !== "remote" && (gitBase?.state === "pending" || (!gitBase && this.store.lastItemSeq(sessionId) === 0))) {
      await captureSessionGitBase(this.store, session, { timeoutMs: 1500 });
    }
    const update = this.roleUpdate(sessionId);
    // In-place cross-runtime handoff (2026-12-07): lazily carry budgeted context into the new runtime on the next send.
    const pendingHandoff = session.runtime !== "remote" ? session.pendingHandoff ?? null : null;
    const digest = options.fromPerson && session.kind === "main" && session.runtime !== "remote" ? this.leadDigest?.(session) : undefined;
    const message = composeRoleUpdate(text ?? "", digest ? [...update.lines, ...digest.lines] : update.lines);
    const outboundText = pendingHandoff ? await this.prepareHandoff(session, message) : message;
    // 2026-11-05: a message the person sent right after 停止 (a DSH session) never came back and left no trace; the
    // composer had already cleared it. One that fails, or is still on its way after SLOW_SEND_MS, is written to host.log.
    const started = Date.now();
    const runtime = this.store.getSession(sessionId)?.runtime ?? "?";
    const slow = setTimeout(() => this.log(`${sessionId} (${runtime}): a message from the person is still on its way after ${SLOW_SEND_MS} ms`), SLOW_SEND_MS);
    slow.unref?.();
    const firstWork = options.purpose !== "inquiry" && options.purpose !== "notification" && this.f.tasks.isUnstartedTodo(session.taskId);
    const resume = options.fromPerson && options.purpose !== "inquiry" && options.purpose !== "notification" && this.inbox.isPaused(sessionId) ? { sessionId, pause } : null;
    if (resume) this.workResumes.add(resume);
    let result: { mode: SendMode };
    try {
      const resumingLead = !!resume && !!session.taskId && this.store.getTask(session.taskId)?.leadMode === "local";
      result = await this.wrap(() => this.runtime.sendMessage(sessionId, outboundText, images, { ...options, ...(resumingLead && { resumingLead }), skillText: options.skillText ?? text }));
    } catch (err) {
      if (pendingHandoff && !this.store.getSession(sessionId)?.runtimeRef) {
        const restored = this.store.updateSession(sessionId, { pendingHandoff });
        this.publish({ type: "session.upserted", session: restored });
      }
      this.log(`${sessionId} (${runtime}): a message from the person failed after ${Date.now() - started} ms: ${err instanceof Error ? err.message : String(err)}`);
      throw err;
    } finally {
      if (resume) this.workResumes.delete(resume);
      clearTimeout(slow);
    }
    if (Date.now() - started >= SLOW_SEND_MS) this.log(`${sessionId} (${runtime}): the message went in after ${Date.now() - started} ms (${result.mode})`);
    update.told();
    // A held message can still be cancelled or edited before delivery.
    if (result.mode !== "queue") digest?.told();
    // A read-only question or automatic notice does not authorize resuming work the person deliberately paused.
    if (options.purpose !== "inquiry" && options.purpose !== "notification") {
      if (pause === this.inbox.pauseVersion(sessionId)) this.inbox.resume(sessionId);
      if (session.taskId && result.mode !== "queue") {
        if (firstWork) this.f.tasks.startFiledTask(session.taskId);
      }
    }
    return result;
  }

  /** A purpose change waits durably for an independent native turn and permission boundary. */
  async deferMessage(sessionId: Id, text: string, images: readonly Attachment[], options: SendOptions): Promise<{ mode: SendMode }> {
    if (options.responsibilityFollowUp && !options.deferredItemId) options.beforeDispatch?.();
    const itemId = options.deferredItemId ?? options.communication?.id ?? newId("i");
    if (options.deferredItemId) {
      const row = this.store.getItem(itemId);
      if (row?.type !== "user" || row.sessionId !== sessionId) throw new HostError("not_found", "待送消息不存在。");
      this.inbox.checkSource(row);
      if (row.delivery === "unsent") this.publish({ type: "item.updated", item: this.store.replaceItem({ ...row, delivery: "held" }) });
    }
    // A new one comes through sendMessage, which already appended the role update. It counts as the person's only when
    // the caller says so (the composer, an answer or comments the person sent): an agent's 派工 queued here is not theirs.
    await this.inbox.put(sessionId, text, undefined, itemId, {
      purpose: options.purpose ?? "work",
      images: images.map((image) => ({ id: image.id, path: image.path })),
      ...(options.deferredItemId ? {} : {
        fromPerson: options.fromPerson, desktopInput: options.desktopInput, roleIncluded: true, afterTurn: options.afterTurn, queuedFromDevice: options.queuedFromDevice, prepared: options.communication,
        responsibilityFollowUp: options.responsibilityFollowUp, asyncAnswer: options.asyncAnswer,
        queuedSkillText: options.skillText?.includes("$") || options.skillText?.startsWith("/") ? options.skillText : undefined,
      }),
    });
    if (options.now) {
      if (!this.runtime.resend) throw new HostError("bad_request", "此运行时不支持立即发送。");
      await this.wrap(() => this.runtime.resend!(sessionId, itemId, images, { now: true }));
    }
    return { mode: "queue" };
  }

  /** 立即发送 a waiting message, crossing purpose boundaries only after the previous turn ends. */
  async sendNow(sessionId: Id, itemId: Id): Promise<void> {
    assertBotTaskEnabled(this.store, this.requireSession(sessionId).taskId);
    const item = this.store.getItem(itemId);
    // One held in the inbox (2026-11-04): it goes now, and the running turn gives way to it.
    if (item?.type === "user" && item.sessionId === sessionId && item.delivery === "held") return this.inbox.sendNow(sessionId, itemId);
    const rt = this.runtime;
    if (!rt.sendNow) throw new HostError("bad_request", "this Host cannot send a waiting message now");
    await this.wrap(() => rt.sendNow!(sessionId, itemId));
  }

  /** 重新发送 a message its process never read, with the pictures it had (those still kept here). */
  async resend(sessionId: Id, itemId: Id): Promise<{ mode: SendMode }> {
    assertBotTaskEnabled(this.store, this.requireSession(sessionId).taskId);
    return this.wrap(() => this.inbox.resend(sessionId, itemId));
  }

  /** The inbox and manual resend use the same retained attachments, including deferred purpose changes. */
  retainedImages(item: SessionItem): Attachment[] {
    if (item.type !== "user") return [];
    return (item.images ?? []).flatMap((i) => {
      if (!i.id) return [];
      try {
        return [this.f.attachments.get(i.id)];
      } catch {
        return [];
      }
    });
  }

  /** A message with what changed about the session's role written after it (composeRoleUpdate). */
  withRole(text: string, lines: string[]): string {
    return composeRoleUpdate(text, lines);
  }

  /** Capture the task's explicit version when a message is enqueued; resending never replaces that captured text. */
  withContext(sessionId: Id, text: string): string {
    const context = this.f.sharedContext.sessionContext(sessionId);
    return !context || text.includes(context) ? text : `${text}\n\n${context}`;
  }

  startingTaskSession(taskId: Id | null): boolean { return !!taskId && this.f.tasks.hasStartingSession(taskId); }

  /** What changed about the session's role since it was last told; nothing for one that cannot hear it. */
  roleUpdate(sessionId: Id): { lines: string[]; told: () => void } {
    const none = { lines: [], told: () => undefined };
    const s = this.store.getSession(sessionId);
    // A copy of a remote session (远程 step 2): its own computer tells it what changed there.
    // Claude's runtime attaches and acknowledges the exact card when the message goes to the CLI.
    if (!s || s.kind === "sub" || s.archivedAt || isRemoteCopy(s) || (s.runtime === "claude" && !isBotTask(this.store, s.taskId))) return none;
    try {
      return roleUpdate(this.host, sessionId);
    } catch {
      return none;
    }
  }

  private readonly interrupting = new Map<Id, Promise<void>>();

  isInterrupting(sessionId: Id): boolean {
    return this.interrupting.has(sessionId);
  }

  /** 停止, the person's (here or from another device): the inbox holds what comes until they write again (2026-11-04, the user). */
  async interrupt(sessionId: Id): Promise<void> {
    const session = this.requireSession(sessionId);
    const pending = this.interrupting.get(sessionId);
    if (pending) return pending;
    this.inbox.pause(sessionId);
    const stopped = Promise.allSettled([
      this.wrap(() => this.runtime.interrupt(sessionId, { person: true })),
      ...this.assistants.active(session).map(child => this.interrupt(child.id)),
    ]).then(results => {
      const failure = results.find(result => result.status === "rejected");
      if (failure) throw failure.reason;
    })
      .finally(() => this.interrupting.delete(sessionId));
    this.interrupting.set(sessionId, stopped);
    // Between turns the runtime has nothing to interrupt and may publish no session event at all.
    if (session.kind === "main" && session.taskId && !busy(session)) {
      const task = this.store.getTask(session.taskId);
      if (task && (session.botLeadTerm || task.managerTaskId)) this.publish({ type: "task.upserted", task });
    }
    return stopped;
  }

  /** Stage 15: `{ stopLoop: true }` stops the session's loop; `{ autoContinue }` switches going on after a usage limit. */
  setWakeChoice(sessionId: Id, body: unknown): Promise<Session> {
    const s = this.requireSession(sessionId);
    if (s.archivedAt) throw new HostError("read_only", "archived sessions have no loop");
    const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    const choice: { stopLoop?: boolean; autoContinue?: boolean } = {};
    if (b.stopLoop === true) choice.stopLoop = true;
    else if (typeof b.autoContinue === "boolean") choice.autoContinue = b.autoContinue;
    else throw new HostError("bad_request", "stopLoop: true or autoContinue: boolean is required");
    if (!this.runtime.setWakeChoice) throw new HostError("bad_request", "this Host has no loop");
    return this.wrap(() => this.runtime.setWakeChoice!(sessionId, choice));
  }

  async forkOptions(sessionId: Id): Promise<SessionForkOptions> {
    const s = this.requireTurnForkSession(sessionId);
    const cwd = s.cwd ?? this.store.getWorkspace(s.workspaceId)?.path;
    const locks = this.forkLocks(s);
    if (this.ownCheckoutRefusal(s.taskId)) return { ...locks, git: null };
    return { ...locks, git: cwd && !this.isLeadSession(s) ? await this.wrap(() => forkGitOptions(cwd)) : null };
  }

  private forkLocks(s: Session) {
    // A new main conversation must not step into a Bot's or a lead's role.
    const siblingLocked = this.isLeadSession(s) || isBotTask(this.store, s.taskId) || !!taskExecutor(this.store, s.taskId) || !!s.botLeadTerm || !!s.holderRetired;
    const permissionLocked = siblingLocked || !!s.options.executionMode || !!personalExecutionLimit(this.store, s) || !!taskExecutionPermission(this.store, s.taskId) || !!workOrder(this.store, s.taskId);
    return { ...(permissionLocked ? { permissionLocked: true } : {}), ...(siblingLocked ? { siblingLocked: true } : {}) };
  }

  private async forkSettings(s: Session, request: SessionForkRequest) {
    const patch = request.options ?? {};
    const limit = personalExecutionLimit(this.store, s);
    const recheck = () => {
      const current = this.requireTurnForkSession(s.id);
      if (limit !== personalExecutionLimit(this.store, current)) throw new HostError("conflict", "项目执行权限已变化，请重新创建分支。");
      if (s.runtimeRef !== current.runtimeRef || s.profileId !== current.profileId || s.cwd !== current.cwd || s.taskId !== current.taskId ||
          s.parentId !== current.parentId || !isDeepStrictEqual(current.options, s.options)) throw new HostError("conflict", "原会话已变化，请重新创建分支。");
      if (request.newWorktree) this.assertForkCheckout(current);
      const locks = this.forkLocks(current);
      if (request.placement === "sibling" && locks.siblingLocked) throw new HostError("read_only", "主控和机器人只能创建下级分支。");
      if (patch.permission && patch.permission !== current.options.permission && locks.permissionLocked) throw new HostError("read_only", "此分支须沿用原会话的权限。");
    };
    recheck();
    const options = { ...s.options, ...patch };
    if (limit && limit !== "full") Object.assign(options, requireModelExecution(limit, s.runtime, options.permission));
    if (Object.keys(patch).length) {
      const choices = await this.f.config.choices(s.profileId);
      if (patch.permission && !choices.permissions.some(p => p.id === patch.permission && !p.unavailable)) throw new HostError("bad_request", "请选择此渠道可用的权限。");
      const model = options.model ? choices.models.find(m => m.id === options.model) : choices.models.find(m => m.isDefault);
      if (patch.model && !model) throw new HostError("bad_request", "请选择此渠道可用的型号。");
      if (patch.effort && !model?.efforts.includes(patch.effort)) throw new HostError("bad_request", "此型号不支持选择的思考强度。");
      if (patch.fast && !model?.fast) throw new HostError("bad_request", "此型号不支持 Fast。");
      if (patch.model && patch.model !== s.options.model && model) {
        if (!patch.effort) {
          if (model.defaultEffort && model.efforts.includes(model.defaultEffort)) options.effort = model.defaultEffort;
          else delete options.effort;
        }
        if (!model.fast && patch.fast === undefined) delete options.fast;
      }
      recheck();
    }
    return { options, recheck, ...(request.title ? { title: request.title } : {}), ...(request.placement ? { placement: request.placement } : {}) };
  }

  /**
   * Why a task's branch may not get a checkout of its own (总主控的共享执行树, 2026-12-02): under a top lead that decided
   * where its management tree works, cards stay in its tree or the project folder, as task creation and dispatch already
   * hold them. Tasks under leads from before keep branching into new worktrees.
   */
  private ownCheckoutRefusal(taskId: Id | null, switching = false): string | null {
    if (!taskId) return null;
    const directory = orderDirectory(this.store, taskId);
    if (!switching && directory.sharedWorker) return "共享 Unity 工单的分支会话须沿用同一棵执行工作树。";
    if (!switching && directory.order?.originalDirectory !== undefined) return "此 猩球工单的执行目录已锁定为项目原目录。";
    if (directory.order?.leadTree) return "这张卡在本单的共享执行树里工作，分支会话也留在这棵树里，不能新建工作树。";
    if (directory.isolated || (switching && directory.order)) return "此工单的会话须使用工单已分配的执行目录。";
    const root = leadPolicyRoot(this.store, taskId);
    if (!root || root.id === taskId) return null;
    if (!usesLeadTree(this.store, root.id)) return "总主控选择了不用工作树，分支会话也在原项目目录，不能新建工作树。";
    return keptInPlace(this.store, taskId) ? "这张卡在执行树建好之前已经在原项目目录开工，分支会话也留在原目录，不能新建工作树。" : "这张卡在总主控的执行树里工作，分支会话也留在这棵树里，不能新建工作树。";
  }

  private assertForkCheckout(session: Session): void {
    if (this.isLeadSession(session)) throw new HostError("read_only", "主控会话只能在当前目录创建会话分支。");
    const refusal = this.ownCheckoutRefusal(session.taskId);
    if (refusal) throw new HostError("conflict", refusal);
  }

  async fork(sessionId: Id, profileId?: Id, target?: Omit<SessionForkRequest, "profileId"> & { turnItemId: Id }): Promise<Session> {
    if (target?.newWorktree && this.host.stopping) throw new HostError("conflict", "工作台正在关闭，未创建分支会话。");
    this.host.assertPlatformAvailable(null, sessionId);
    const s = this.requireSession(sessionId);
    if (isManagedPeer(this.store, s)) throw new HostError("read_only", "受管协作子会话不能创建分支，请由本卡负责会话另开只读协作。");
    assertBotTaskEnabled(this.store, s.taskId);
    if (s.archivedAt) throw new HostError("read_only", "archived sessions cannot be forked");
    if (profileId && profileId !== s.profileId && taskExecutor(this.store, s.taskId)) throw new HostError("bad_request", "机器人任务的分支须沿用原会话的模型渠道。");
    const profile = profileId ? this.requireProfile(profileId) : undefined;
    if (target?.newWorktree) {
      if (s.taskId && isTaskEffectivelyReadOnly(this.store, s.taskId)) throw new HostError("read_only", "只读任务不能切分支或新建工作树。");
      this.assertForkCheckout(s);
    }
    if (orderDirectory(this.store, s.taskId).sharedWorker) {
      if (profile && profile.runtime !== s.runtime) throw new HostError("bad_request", "原生会话分支须沿用同一运行时。要切换运行时，请在此执行卡新建会话。");
    }
    if (!target) return this.f.tasks.trackSessionStart(s.taskId, () => this.wrap(() => this.runtime.fork(sessionId, profileId)));
    if (profileId && profileId !== s.profileId) throw new HostError("bad_request", "从指定回复创建分支须沿用原渠道。");
    this.requireTurnForkSession(sessionId);
    const turn = this.store.getItem(target.turnItemId);
    if (turn?.sessionId !== sessionId || turn.type !== "turn" || turn.state !== "completed") {
      throw new HostError("conflict", "找不到这轮已完成的回复，请刷新后重试。");
    }
    const fork = () => this.f.tasks.trackSessionStart(s.taskId, () => this.wrap(async () => {
      const project = this.store.getWorkspace(s.workspaceId), projectDir = project?.path;
      const settings = await this.forkSettings(s, target);
      if (!target.newWorktree) return this.runtime.fork(sessionId, profileId, { lastTurnId: turn.turnId, ...settings });
      if (!project || !projectDir) throw new HostError("conflict", "找不到会话的项目目录。");
      settings.recheck();
      const worktree = await createForkWorktree(s.cwd ?? projectDir, projectDir, target.branch, undefined, {
        store: this.store,
        settings: resolveProjectWorktreeSettings(this.store, project.id),
        promptHint: s.title || (s.taskId ? this.store.getTask(s.taskId)?.title : undefined),
      });
      try {
        if (this.host.stopping) throw new HostError("conflict", "工作台正在关闭，未创建分支会话。");
        settings.recheck();
        // The native fork builds its instructions and starts tool discovery before it returns.
        rememberDirectWorktree(this.store, worktree, project, s.taskId ?? undefined, "fork");
        return await this.runtime.fork(sessionId, profileId, { lastTurnId: turn.turnId, cwd: worktree.cwd, ...settings });
      } catch (err) {
        throw await rollbackDirectCheckout(this.store, worktree, err);
      }
    }));
    return target.newWorktree ? trackSparseOperation(this.store, fork) : fork();
  }

  async prepareHandoff(session: Session, outboundText: string): Promise<string> {
    const { id: sessionId, pendingHandoff } = session;
    if (pendingHandoff) {
      const workspace = this.store.getWorkspace(session.workspaceId);
      const toProfile = this.profiles.find((p) => p.id === session.profileId);
      const toLabel = toProfile?.label ?? session.runtime;
      const toModel = session.options.model ?? toProfile?.model ?? undefined;
      const digest = buildHandoffDigest(this.store.listItems(sessionId).filter(item => item.type !== "user" || item.delivery !== "held"), {
        sessionId,
        fromRuntime: pendingHandoff.fromRuntime,
        fromLabel: pendingHandoff.fromLabel,
        ...(pendingHandoff.fromModel ? { fromModel: pendingHandoff.fromModel } : {}),
        toRuntime: session.runtime,
        toLabel,
        ...(toModel ? { toModel } : {}),
        cwd: session.cwd ?? workspace?.path ?? "",
        isolatedCwd: !!session.cwd,
      });
      if (digest.recentTurns > 0 || digest.editedFiles > 0 || digest.initialRequest) {
        outboundText = composeHandoffContext(outboundText, digest.text);
      }
      await this.runtime.releaseSession?.(sessionId, pendingHandoff.fromRuntime).catch(() => undefined);
      const cleared = this.store.updateSession(sessionId, { pendingHandoff: null });
      this.publish({ type: "session.upserted", session: cleared });
      const handoffItem = this.store.appendItem({
        id: newId("i"),
        sessionId,
        type: "handoff",
        fromRuntime: pendingHandoff.fromRuntime,
        fromProfileId: pendingHandoff.fromProfileId,
        fromLabel: pendingHandoff.fromLabel,
        ...(pendingHandoff.fromModel ? { fromModel: pendingHandoff.fromModel } : {}),
        toRuntime: session.runtime,
        toProfileId: session.profileId,
        toLabel,
        ...(toModel ? { toModel } : {}),
        digestChars: digest.digestChars,
        initialRequest: digest.initialRequest,
        recentTurns: digest.recentTurns,
        editedFiles: digest.editedFiles,
        omittedTurns: digest.omittedTurns,
        digestText: digest.text,
        createdAt: new Date().toISOString(),
      });
      this.publish({ type: "item.appended", item: handoffItem });
    }
    return outboundText;
  }

  async syncHomeModel(sessionId: Id): Promise<Session> {
    const session = this.requireSession(sessionId);
    const bot = homeModel(this.store, session);
    if (!bot || busy(session) || this.runtime.hasPendingDispatch?.(sessionId)) return session;
    const options = await this.f.tasks.withDefaults(bot.profileId, {
      model: bot.model ?? undefined, effort: bot.effort ?? undefined, fast: bot.fast ?? undefined, permission: bot.permission ?? undefined,
    });
    const current = this.requireSession(sessionId);
    if (!isBotHome(this.store, sessionId) || busy(current) || current.profileId !== session.profileId) return current;
    if (bot.profileId !== current.profileId) return this.switchProfile(sessionId, { profileId: bot.profileId }, options);
    if (current.options.model === options.model && current.options.effort === options.effort && current.options.fast === options.fast) return current;
    return this.updateSessionOptions(sessionId, { model: options.model ?? null, effort: options.effort ?? null, fast: options.fast ?? null });
  }

  /**
   * In-place cross-runtime handoff (2026-12-07): switches the session to another profile/runtime without splitting
   * into a second session. Context transfer is deferred until the next message is sent (or runs immediately when
   * `note` is provided). Switching back to the original profile before sending restores the original runtimeRef cleanly.
   */
  async switchProfile(sessionId: Id, input: { profileId: Id; model?: string; note?: string }, homeOptions?: SessionOptions): Promise<Session> {
    const s = this.requireSession(sessionId);
    if (this.store.getKv(SESSION_WORKTREE_SWITCH_PREFIX + sessionId)) throw new HostError("conflict", "请等工作树切换完成后再切换模型渠道。");
    assertBotTaskEnabled(this.store, s.taskId);
    if (s.archivedAt) throw new HostError("read_only", "已归档的会话不能切换模型渠道。");
    if (s.runtime === "remote" || isRemoteCopy(s)) throw new HostError("read_only", "远程会话请到原设备切换模型渠道。");
    if (busy(s) || this.runtime.hasPendingDispatch?.(sessionId)) throw new HostError("conflict", "会话正在运行，请等待本轮结束或先停止后再切换渠道。");
    if (this.isLeadSession(s)) throw new HostError("read_only", "主控会话暂不支持跨渠道接力切换。");
    if (s.writer !== "workbench" && taskExecutionPermission(this.store, s.taskId)) throw new HostError("conflict", "请先关闭终端并收回会话，再切换受管执行卡的渠道。");
    if (taskExecutor(this.store, s.taskId)) throw new HostError("bad_request", "机器人任务的会话须沿用所选机器人的模型渠道。");

    const target = this.requireProfile(input.profileId);
    if (target.unavailable) throw new HostError("bad_request", `模型渠道「${target.label}」当前不可用。`);
    if (target.runtime !== "codex" && taskExecutionNetworkAccess(this.store, s.taskId)) {
      throw new HostError("bad_request", "此执行卡的联网授权仅支持 Codex，请选择 Codex 渠道或先关闭该卡的联网授权。");
    }

    const workspace = this.store.getWorkspace(s.workspaceId);
    if (!workspace) throw new HostError("not_found", "找不到会话所属的项目目录。");
    const botHome = !!homeOptions && isBotHome(this.store, sessionId);
    const pin = narrowerExecutionMode(s.options.executionPin, s.options.standardPermissionPinned ? "standard" : undefined);
    const ask = !botHome && s.runtime === "codex" && s.options.permission === "ask";
    const keepOrigin = (options: SessionOptions) => {
      if (botHome) return;
      if (pin) options.executionPin = pin;
      if (pin === "standard" && options.executionMode === "standard") options.standardPermissionPinned = true;
      if (s.options.followsTask) options.followsTask = true;
    };

    // Switching back to the origin profile before sending cancels the queued handoff and restores the original native ref.
    if (s.pendingHandoff && target.id === s.pendingHandoff.fromProfileId) {
      const nextOptions: SessionOptions = {
        ...s.pendingHandoff.fromOptions,
        ...homeOptions,
        ...(input.model ? { model: input.model } : {}),
      };
      const limit = narrowerExecutionMode(personalExecutionLimit(this.store, s),
        narrowerExecutionMode(sessionExecutionMode(nextOptions), sessionExecutionMode(s.options)));
      if (!botHome && !taskExecutionPermission(this.store, s.taskId)) {
        if (limit && limit !== "full") {
          const restoredOptions = requireModelExecution(limit, target.runtime);
          if (target.runtime === "dsh" && s.pendingHandoff.fromRuntimeRef && restoredOptions.permission !== nextOptions.permission)
            throw new HostError("conflict", "原 DSH 会话无法收紧到当前权限。请按当前权限新开会话。");
          const restoreAsk = target.runtime === "codex" && (nextOptions.permission === "ask" || ask) && limit === "standard";
          Object.assign(nextOptions, restoredOptions);
          if (restoreAsk) nextOptions.permission = "ask";
        } else if (s.options.permission && !sessionExecutionMode(s.options) && sessionExecutionMode(nextOptions) === "full") {
          // Native interactive approval modes do not have a safe full-access equivalent.
          if (s.runtime !== target.runtime) throw new HostError("conflict", "原渠道无法保留当前审批方式。请先切为只读，或继续使用当前渠道。");
          nextOptions.permission = s.options.permission;
          delete nextOptions.executionMode;
        }
      }
      keepOrigin(nextOptions);
      const restored = this.store.updateSession(sessionId, {
        runtime: s.pendingHandoff.fromRuntime,
        profileId: s.pendingHandoff.fromProfileId,
        runtimeRef: s.pendingHandoff.fromRuntimeRef,
        options: nextOptions,
        pendingHandoff: null,
      });
      this.publish({ type: "session.upserted", session: restored });
      if (input.note?.trim()) {
        await this.sendMessage(sessionId, input.note.trim(), [], [], { fromPerson: true });
        return this.requireSession(sessionId);
      }
      return restored;
    }

    if (target.id === s.profileId) {
      if (input.model && input.model !== s.options.model) {
        return this.updateSessionOptions(sessionId, { model: input.model });
      }
      throw new HostError("bad_request", "当前已经在这个模型渠道上，直接在底部切换型号即可。");
    }

    const fromProfile = this.profiles.find((p) => p.id === s.profileId);
    const pending: PendingHandoff = s.pendingHandoff ?? {
      fromRuntime: s.runtime,
      fromProfileId: s.profileId,
      fromLabel: fromProfile?.label ?? s.runtime,
      ...(s.options.model ? { fromModel: s.options.model } : fromProfile?.model ? { fromModel: fromProfile.model } : {}),
      fromRuntimeRef: s.runtimeRef,
      fromOptions: s.options,
    };

    const baseOptions: SessionOptions = {
      ...(s.options.mcp ? { mcp: s.options.mcp } : {}),
      ...(input.model ? { model: input.model } : {}),
    };
    const targetChoices = homeOptions ? null : await this.f.config.choices(target.id).catch(() => null);
    const prefs = readModelPrefs(this.store)[target.id];
    const filled = homeOptions ? { ...baseOptions, ...homeOptions } : targetChoices ? fillDefaults(baseOptions, targetChoices, prefs) : baseOptions;
    const granted = s.taskId && !this.store.getTask(s.taskId)?.lead ? taskExecutionPermission(this.store, s.taskId) : undefined;
    const scope = isManagedPeer(this.store, s) ? "read-only" : granted;
    // Preserve the conversation's restriction even when the destination's own default
    // would grant more. A newly relaxed project never promotes an existing conversation.
    const previous = sessionExecutionMode(s.options);
    const limit = personalExecutionLimit(this.store, s);
    const ceiling = narrowerExecutionMode(pin, narrowerExecutionMode(previous, limit));
    if (ask && !scope && target.runtime !== "codex" && ceiling !== "read-only")
      throw new HostError("read_only", "目标渠道不能保留逐条询问。请先将本会话收紧为只读。");
    const pinned = !scope && !botHome && ceiling && (ceiling !== "full" || !!s.options.executionMode)
      ? requireModelExecution(ceiling, target.runtime) : undefined;
    const sameRuntime = target.runtime === s.runtime ? s.options.permission : undefined;
    const resolvedPermission = scope
      ? (!isManagedPeer(this.store, s) && cardPermission(this.store, s.taskId, target.runtime)) || await this.f.config.resolveDispatchPermission(target.id, scope)
      : ask && target.runtime === "codex" && ceiling !== "read-only" && ceiling !== "limited" ? "ask"
      : pinned?.permission ?? filled.permission ?? sameRuntime ?? (targetChoices?.defaultPermission || undefined);
    if (!scope && !botHome && previous !== "full" && sessionExecutionMode({ permission: resolvedPermission }) === "full")
      throw new HostError("read_only", "目标渠道只能完全访问，无法沿用当前会话的权限。已保留原渠道。");
    const current = this.requireSession(sessionId);
    if (current.archivedAt || busy(current) || current.profileId !== s.profileId || current.runtimeRef !== s.runtimeRef || current.pendingHandoff?.fromRuntimeRef !== s.pendingHandoff?.fromRuntimeRef
        || this.runtime.hasPendingDispatch?.(sessionId) || taskExecutionPermission(this.store, s.taskId) !== granted || this.isLeadSession(current)
        || current.options.permission !== s.options.permission || current.options.executionMode !== s.options.executionMode
        || current.options.executionPin !== s.options.executionPin || personalExecutionLimit(this.store, current) !== limit
        || (target.runtime !== "codex" && (taskExecutionNetworkAccess(this.store, s.taskId) || executionGrant(this.store, s.taskId)))) {
      throw new HostError("conflict", "会话或派工权限已变化，请刷新后再切换渠道。");
    }
    const nextOptions: SessionOptions = {
      ...filled,
      ...(pinned ? pinned : scope && s.options.executionMode ? { executionMode: s.options.executionMode } : {}),
      ...(resolvedPermission ? { permission: resolvedPermission } : {}),
    };
    keepOrigin(nextOptions);

    const updated = this.store.updateSession(sessionId, {
      runtime: target.runtime,
      profileId: target.id,
      runtimeRef: null,
      options: nextOptions,
      pendingHandoff: pending,
    });
    this.publish({ type: "session.upserted", session: updated });

    if (input.note?.trim()) {
      await this.sendMessage(sessionId, input.note.trim(), [], [], { fromPerson: true });
      return this.requireSession(sessionId);
    }
    return updated;
  }

  private requireTurnForkSession(sessionId: Id): Session {
    const s = this.requireSession(sessionId);
    if (s.runtime !== "codex" || s.kind === "sub" || !s.runtimeRef || s.archivedAt || s.writer === "terminal-handoff") {
      throw new HostError("read_only", "这个会话无法从指定回复创建分支。");
    }
    return s;
  }

  private isLeadSession(s: Session): boolean {
    return !!s.taskId && this.store.getTask(s.taskId)?.lead === true;
  }

  async archive(sessionId: Id): Promise<Session[]> {
    if (isBotHome(this.store, sessionId)) throw new HostError("conflict", "请从 Bots 设置新建主聊天，再归档旧聊天。");
    this.requireSession(sessionId);
    return this.wrap(() => this.runtime.archive(sessionId));
  }

  async unarchive(sessionId: Id): Promise<Session[]> {
    this.requireSession(sessionId);
    return this.wrap(() => this.runtime.unarchive(sessionId));
  }

  finishedChildren(taskId: Id, days = 0): Session[] {
    const task = this.requireTask(taskId);
    if (task.archivedAt || task.remote || task.column === "review" || this.f.tasks.hasStartingSession(taskId)) return [];
    return eligibleChildren(this, taskId, days);
  }

  async archiveChildren(taskId: Id, body: Record<string, unknown>): Promise<Session[]> {
    const selected = childSelection(body.selected);
    const days = body.days;
    if (typeof days !== "number" || ![0, 1, 3, 7, 14].includes(days)) throw new HostError("bad_request", "请选择闲置天数。");
    // No await between the final checks and the archive. Reject stale previews as a whole.
    const changed = this.store.transaction(() => {
      const rows = this.finishedChildren(taskId, days).filter((s) => selected.get(s.id) === s.updatedAt);
      if (rows.length !== selected.size) throw new HostError("conflict", "会话状态已变化，本次未归档。请刷新列表后重新选择。");
      return rows.flatMap((s) => this.store.archiveSubtree(s.id));
    });
    for (const session of changed) this.publish({ type: "session.upserted", session });
    await this.runtime.finishArchive?.(changed).catch((error) => this.log(`子会话已归档，关闭运行时失败：${String(error)}`));
    return changed;
  }

  async restoreChildren(taskId: Id, body: Record<string, unknown>): Promise<Session[]> {
    const restored: Session[] = [];
    for (const [id, stamp] of childSelection(body.selected)) {
      const task = this.requireTask(taskId);
      const s = this.store.getSession(id);
      const parent = s && this.store.getSession(s.parentId ?? s.startedBy ?? "");
      // A normal restore cascades. Never pull a later archive or an independently archived descendant into undo.
      if (task.archivedAt || task.remote || !s || s.taskId !== taskId || s.archivedAt !== stamp || s.updatedAt !== stamp ||
          s.holderRetired || s.botLeadTerm || isRemoteCopy(s) || !parent || parent.taskId !== taskId || parent.archivedAt ||
          (s.kind !== "sub" && !(s.kind === "main" && s.startedBy)) ||
          this.store.listSessions({ taskId }).some((child) => child.parentId === id)) continue;
      restored.push(...await this.unarchive(id));
    }
    return restored;
  }

  async respondApproval(sessionId: Id, approvalId: string, decision: ApprovalDecision): Promise<void> {
    const s = this.requireSession(sessionId);
    if (decision !== "accept" && decision !== "decline") throw new HostError("bad_request", `unknown decision ${String(decision)}`);
    // 2026-12-28: Once tightened to read-only, stale approval buttons must never execute writes.
    if (decision === "accept" && s.taskId && isTaskEffectivelyReadOnly(this.store, s.taskId)) {
      await this.runtime.respondApproval(sessionId, approvalId, "decline").catch(() => undefined);
      throw new HostError("read_only", "项目或任务已收紧为只读，原审批请求已失效，无法批准写入。");
    }
    await this.wrap(() => this.runtime.respondApproval(sessionId, approvalId, decision), "conflict");
  }

  /** The new limit is already durable. Stop only work that could exceed it. The native
   * completion event, never a declined approval or a timeout, acknowledges a running turn. */
  async enforceTightening(taskIds: readonly Id[], stoppedLeads: ReadonlyMap<Id, Id> = new Map()): Promise<void> {
    const actions: Promise<unknown>[] = [];
    const leadTasks = new Set(stoppedLeads.values());
    for (const id of taskIds) {
      const task = this.store.getTask(id);
      if (!task || task.archivedAt || task.remote) continue;
      const leadOnly = leadTasks.has(id);
      const limit = leadOnly ? "standard" : effectiveTaskExecution(this.store, id).mode;
      if (limit !== "read-only" && limit !== "standard") continue;
      const affected = collectInFlightWrites(this.store, [id]);
      for (const s of this.store.listSessions({ taskId: id })) {
        if (s.archivedAt || s.holderRetired || s.runtime === "remote") continue;
        if (leadOnly && !stoppedLeads.has(s.id)) continue;
        if (!leadOnly) this.publish({ type: "session.upserted", session: s });
        const turn = affected.find(entry => entry.sessionId === s.id && entry.kind === "running-turn");
        const stop = leadOnly || turn && (limit === "read-only" || !turn.mode || turn.mode === "full");
        const pending = this.store.findItems(s.id, "approval", { state: "pending" });
        const action = (run: () => Promise<unknown>, label: string) => {
          const report = () => {
            const notice = this.store.appendItem({ id: newId("i"), type: "notice", sessionId: s.id, level: "warning",
              createdAt: new Date().toISOString(), message: "已限制新操作，" + label + "尚未确认停止。请在原会话核对。" });
            this.publish({ type: "item.appended", item: notice });
          };
          try { actions.push(run().catch(report)); } catch { report(); }
        };
        if (stop || pending.length || this.inbox.held(s.id).length) this.inbox.pause(s.id);
        if (s.wake?.loop) action(() => this.setWakeChoice(s.id, { stopLoop: true }), "循环唤醒");
        if (s.wake?.limit?.autoContinue) action(() => this.setWakeChoice(s.id, { autoContinue: false }), "自动续跑");
        if (s.goal?.status === "active") action(() => this.setGoal(s.id, { status: "paused" }), "Goal");
        if (stop && turn?.reference && s.runtime === "codex") this.store.setKv("execution.stopping:" + s.id, turn.reference);
        if (stop) action(() => this.runtime.interrupt(s.id, turn?.reference && s.runtime === "codex" ? { expectedTurnId: turn.reference } : {}), "原工作回合");
        for (const state of ["pending", "running"]) {
          for (const item of this.store.findItems(s.id, "background", { state })) {
            if (item.type === "background" && this.runtime.stopBackground) action(() => this.runtime.stopBackground!(s.id, item.taskId), "后台命令");
          }
        }
        // A shared terminal is not a child we can safely terminate. Keep its writer visible until reclaimed.
        if (s.writer === "terminal-handoff" && this.handoffs.get(s.id)?.running) action(() => this.reclaim(s.id), "接管终端");
        for (const item of pending) {
          if (item.type !== "approval") continue;
          const decline = this.runtime.respondApproval(s.id, item.approvalId, "decline").catch(() => undefined);
          actions.push(decline.then(() => {
            const fresh = this.store.getItem(item.id);
            if (fresh?.type === "approval" && fresh.state === "pending")
              this.publish({ type: "item.updated", item: this.store.replaceItem({ ...fresh, state: "declined" }) });
          }));
        }
        if (pending.length) {
          const notice = this.store.appendItem({ id: newId("i"), type: "notice", sessionId: s.id, level: "warning", createdAt: new Date().toISOString(),
            message: "权限已收紧，原有 " + pending.length + " 条待审批请求已失效。" });
          this.publish({ type: "item.appended", item: notice });
        }
      }
    }
    await Promise.allSettled(actions);
  }

  // The conversation, work order and responsibility panel can all show the same prompt.
  private readonly answeringQuestions = new Set<Id>();

  /**
   * Answers a pending question item. The reply is checked against the item (its source, its questions, its form)
   * before the runtime sends it on.
   */
  async answerQuestion(sessionId: Id, itemId: Id, body: unknown): Promise<void> {
    const session = this.requireSession(sessionId);
    const item = this.store.getItem(itemId);
    if (!item || item.sessionId !== sessionId || item.type !== "question") throw new HostError("not_found", `question ${itemId} not found`);
    if (item.state !== "pending" || this.answeringQuestions.has(itemId)) throw new HostError("conflict", "这条问题已处理或正在答复，请核对原会话。");
    const reply = questionReply(body);
    const fits =
      reply.action === "dismiss" ||
      (reply.action === "answer" && (item.source === "claude-ask" || item.source === "codex-input" || item.source === "codex-async" || item.source === "pi-input")) ||
      (reply.action === "submit" && item.source === "mcp-form") ||
      ((reply.action === "approve" || reply.action === "revise") && item.source === "plan-review");
    if (!fits) throw new HostError("bad_request", `a ${item.source} question cannot take "${reply.action}"`);
    if (reply.action === "submit") {
      const checked = formContent(item.form ?? [], reply.values);
      if ("error" in checked) throw new HostError("bad_request", checked.error);
    }
    this.answeringQuestions.add(itemId);
    try {
      if (item.source === "codex-async" && session.runtime === "codex") {
        // The question stays pending until Codex echoes this exact user message. A held or uncertain
        // delivery owns the reply across restarts, including when the sender retries from another window.
        const previousReply = () => {
          const [row] = this.store.findItems(sessionId, "user", { "asyncAnswer.itemId": itemId }, { newest: true, limit: 1 });
          return row?.type === "user" && row.delivery !== "expired" ? row : undefined;
        };
        const notSent = "这条答复未发送，请恢复原项目和权限后在原会话重新发送原消息。";
        const prior = previousReply();
        if (prior) throw new HostError("conflict", prior.delivery !== "unsent" ? "这条答复已登记，请在原会话查看送达状态。"
          : prior.asyncAnswer?.clientId ? "这条答复未确认送达，请先在原会话核对，确认未送达后可重新发送原消息。" : notSent);
        if (reply.action === "answer") {
          const prompts = item.questions ?? [];
          if (prompts.some(q => q.secret)) throw new HostError("bad_request", "异步问题不能通过会话消息发送保密回答。");
          const threadId = session.runtimeRef;
          if (!threadId) throw new HostError("conflict", "找不到提问的 Codex 会话，请先核对原会话。");
          await this.sendMessage(sessionId, asyncAnswerText(prompts, reply.answers), [], [], {
            fromPerson: true, asyncAnswer: { itemId, threadId, answers: storedAnswers(prompts, reply.answers) },
            beforeDispatch: () => {
              const current = this.store.getSession(sessionId);
              if (current?.runtime !== "codex" || current.runtimeRef !== threadId || current.profileId !== session.profileId ||
                  current.taskId !== session.taskId || current.workspaceId !== session.workspaceId || !isDeepStrictEqual(item, this.store.getItem(itemId)))
                throw new HostError("conflict", "原问题或会话已变化，请核对原会话。");
            },
          }).catch((error: unknown) => {
            if (error instanceof HostError && error.code === "conflict") {
              const row = previousReply();
              if (row?.delivery === "unsent" && !row.asyncAnswer?.clientId) throw new HostError(error.code, error.message + notSent, error.details);
            }
            throw error;
          });
          return;
        }
      }
      await this.wrap(() => this.runtime.answerQuestion(sessionId, itemId, reply), "conflict");
    } finally { this.answeringQuestions.delete(itemId); }
  }

  /**
   * Codex: opens the real TUI on the same app-server (`codex --remote … resume`). Both sides keep writing, so the
   * session becomes "terminal-shared". With `launch: false` only the command is returned (tests, copy to clipboard).
   */
  async terminal(sessionId: Id, launch: boolean): Promise<TerminalAttach> {
    const s = this.requireSession(sessionId);
    if (isManagedPeer(this.store, s)) throw new HostError("read_only", "受管协作子会话只读，不能交给终端。");
    if (hasLeadAppointment(this.store, s.taskId)) throw new HostError("read_only", "任命主控会话不能交给终端。");
    if (isBotTask(this.store, s.taskId)) throw new HostError("read_only", "Bot 聊天由 Studio 管理，不能交给终端。");
    if (taskExecutor(this.store, s.taskId)) throw new HostError("read_only", "机器人任务的会话由 Studio 管理，不能交给终端。");
    if (s.archivedAt) throw new HostError("read_only", "archived sessions cannot be opened in a terminal");
    if (s.taskId && isTaskEffectivelyReadOnly(this.store, s.taskId)) throw new HostError("read_only", "只读任务不能接管可写终端。");
    if (s.runtime === "claude") return this.handToTerminal(s, launch);
    const info = await this.wrap(() => this.runtime.attachInfo(sessionId));
    this.f.tasks.leadPromotion.assertAvailable(s.taskId);
    if ((s.taskId && (this.store.getTask(s.taskId)?.lead || isTaskEffectivelyReadOnly(this.store, s.taskId))) || this.requireSession(sessionId).archivedAt) throw new HostError("read_only", "这条会话已归档、权限已收紧或已完成主控交接。");
    const command = `codex --remote ${info.url} --remote-auth-token-env ${TERMINAL_TOKEN_ENV} resume ${info.threadId}`;
    if (launch) {
      if (!this.options.launcher) throw new HostError("bad_request", "no terminal launcher configured");
      const ws = this.store.getWorkspace(s.workspaceId);
      this.options.launcher.launch({
        command,
        cwd: s.cwd ?? ws?.path ?? process.cwd(),
        env: { ...inheritedClaudeEnv(process.env) as Record<string, string>, [TERMINAL_TOKEN_ENV]: info.token },
        envMode: "replace",
        title: `AMO Studio · ${s.title || "会话"}`,
      });
      this.runtime.setWriter(sessionId, "terminal-shared");
    }
    return { command, envVar: TERMINAL_TOKEN_ENV, launched: launch };
  }

  /**
   * Claude: `claude --resume` in a terminal holds the session alone (two writers would lose turns), so Studio turns
   * read-only and takes the session back when the terminal closes — or at once with "立即收回", which closes it.
   */
  private async handToTerminal(s: Session, launch: boolean): Promise<TerminalAttach> {
    if (!launch) throw new HostError("bad_request", "a Claude session can only be handed to a terminal directly");
    if (s.kind === "sub") throw new HostError("read_only", "a Claude subagent cannot be opened in a terminal");
    const launcher = this.options.launcher;
    if (!launcher) throw new HostError("bad_request", "no terminal launcher configured");
    if (!this.runtime.handoff) throw new HostError("bad_request", "this Host cannot hand Claude sessions to a terminal");
    const plan = await this.wrap(() => this.runtime.handoff!(s.id), "conflict");
    let handle: TerminalHandle | undefined;
    try {
      if (s.taskId && isTaskEffectivelyReadOnly(this.store, s.taskId)) throw new HostError("read_only", "当前任务已收紧为只读，不能接管终端。");
      // The complete environment: nothing Claude-related from the Host's own environment leaks into the terminal.
      handle = launcher.launch({ command: plan.command, cwd: plan.cwd, env: plan.env, envMode: "replace", track: true, title: `AMO Studio · ${s.title || "Claude 会话"}` });
    } catch (err) {
      await this.reclaim(s.id).catch(() => undefined);
      throw err;
    }
    if (handle) {
      this.handoffs.set(s.id, handle);
      handle.onExit(() => {
        if (this.handoffs.get(s.id) !== handle) return;
        this.handoffs.delete(s.id);
        void this.reclaim(s.id).catch(() => undefined);
      });
    }
    return { command: plan.command, envVar: null, launched: true };
  }

  /**
   * Back to workbench-only writing: after closing a Codex TUI, or taking a Claude handoff back (closing its terminal
   * if it is still open, then importing what it added).
   */
  async reclaim(sessionId: Id): Promise<Session> {
    const s = this.requireSession(sessionId);
    if (s.archivedAt) throw new HostError("read_only", "archived sessions cannot be reclaimed");
    const pending = this.reclaiming.get(sessionId);
    if (pending) return pending;
    const run = (async () => {
      const handle = this.handoffs.get(sessionId);
      if (handle?.running) {
        this.handoffs.delete(sessionId);
        const exited = new Promise<void>((r) => handle.onExit(r));
        handle.kill();
        // The terminal's Claude process must be gone before Studio starts its own for the same session id.
        await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
        if (handle.running) {
          this.handoffs.set(sessionId, handle);
          throw new HostError("conflict", "接管的终端尚未确认退出，请先在终端结束工作。");
        }
      }
      return this.wrap(() => (this.runtime.reclaim ? this.runtime.reclaim(sessionId) : Promise.resolve(this.runtime.setWriter(sessionId, "workbench"))));
    })();
    this.reclaiming.set(sessionId, run);
    try {
      return await run;
    } finally {
      this.reclaiming.delete(sessionId);
    }
  }

  peerRoutes(sessionId: Id) {
    const session = this.requireSession(sessionId);
    if (!session.taskId || session.kind === "sub" || this.requireTask(session.taskId).lead) throw new HostError("read_only", "只有普通任务会话和 AMO 子会话可以按派工组开子会话。");
    if (isManagedPeer(this.store, session)) throw new HostError("read_only", "受管协作子会话不能再开会话，请交给本卡负责会话。");
    if (taskExecutor(this.store, session.taskId)) return { group: null, routes: [], note: this.requireTask(session.taskId).managerTaskId ? "本卡由 Bot 持有，协作子会话沿用持卡模型，权限只读，自动回报，不填 route。" : "本卡由 Bot 持有，session_start 沿用持卡模型和权限，不填 route。" };
    return sessionRoutes(this.host, session.id, orderDirectory(this.store, session.taskId).sharedWorker);
  }

  /**
   * 开会话 (session_start, 2026-10-22): a session of a task starts another main session in the same task, at once (the
   * person chose not to be asked: they watch the task, and can stop it). Only automatic dispatch uses the message's group or the default group. With
   * `report`, each of the new session's turns that ends goes back into the caller's conversation (watchReports).
   * 2026-10-22 (the person's wish, after a task in the common space sent its sessions into the wrong folder):
   * `workspace` runs it in another project (by name, id or path) while it stays the task's; `permission` (read-only /
   * write / full) picks its runtime's matching permission instead of the model's default.
   */
  async startPeer(fromSessionId: Id, input: PeerInput): Promise<Session> {
    if (input.newTask !== undefined && typeof input.newTask !== "boolean") throw new HostError("bad_request", "newTask 必须为布尔值。");
    if (input.newTask && (input.automatic || input.forPerson || input.report || !input.workspace || !input.title ||
        (input.permission !== "read-only" && input.permission !== "write")))
      throw new HostError("bad_request", "独立任务须指定 workspace、title、permission（read-only 或 write），不能自动派发或绑定子会话回报。");
    if (input.automatic === undefined || input.automatic === false) return this.launchPeer(fromSessionId, input);
    if (input.automatic !== true || input.forPerson || input.report === false || input.model || input.fast !== undefined ||
      input.effort || input.workspace || (input.permission && input.permission !== "read-only")) {
      throw new HostError("bad_request", "主动协作只在本项目开只读助手并自动回报。请按派工组填 route，无组时只填 text 和 automatic: true。");
    }
    const text = boundedText(input.text, "text", MAX_SESSION_TEXT_CHARS);
    return this.assistants.start(this.requireSession(fromSessionId), text, (assignment, check, registered) =>
      this.launchPeer(fromSessionId, { ...input, permission: "read-only", report: true }, { assignment, check, registered }));
  }

  private async launchPeer(fromSessionId: Id, input: PeerInput, auto?: AutoStart): Promise<Session> {
    this.host.assertPlatformAvailable(null, fromSessionId);
    const from = this.requireSession(fromSessionId);
    const [origin] = this.store.findItems(from.id, "turn", { state: "running" }, { newest: true, limit: 1 });
    if (from.kind === "sub") throw new HostError("bad_request", "子 agent 不能开 AMO 会话：交给你的主会话来开。");
    if (!from.taskId) throw new HostError("bad_request", "你是专题会话，没有自己的任务：开任务要用 task_plan_propose 提案。");
    const task = this.requireTask(from.taskId);
    const personalInput = input.newTask ? this.store.getKv(PERSONAL_INPUT_PREFIX + from.id)?.value : undefined;
    if (task.lead) throw new HostError("read_only", "主控的本地文件只读：请用 task_plan_propose 分配独立的执行任务，不能在主控任务里开执行会话。");
    if (isManagedPeer(this.store, from)) throw new HostError("read_only", "受管协作子会话不能再开会话，请交给本卡负责会话。");
    const managedPeer = task.managerTaskId && input.forPerson !== true ? { startedBy: from.id, reportTo: from.id } : undefined;
    const checkOwner = () => {
      if (managedPeer && executionOwner(this.store, task.id)?.id !== from.id) throw new HostError("read_only", "只有本卡负责会话能开只读协作子会话。");
    };
    checkOwner();
    if (task.archivedAt) throw new HostError("read_only", "这个任务已归档，不能再开会话");
    const text = boundedText(input.text, "text", MAX_SESSION_TEXT_CHARS);
    const title = input.title === undefined || input.title === null || input.title === "" ? null : boundedText(input.title, "title", MAX_SESSION_TITLE_CHARS);
    if (input.fast !== undefined && input.fast !== null && typeof input.fast !== "boolean") throw new HostError("bad_request", "fast must be true or false");
    if (input.effort !== undefined && input.effort !== null && input.effort !== "" && typeof input.effort !== "string") throw new HostError("bad_request", "effort must be text, e.g. high");
    if ("setup" in input) throw new HostError("bad_request", "旧子会话设定已停用。用户点名模型时直接填 model，否则用 session_routes 查询派工组。");
    if (input.route !== undefined && typeof input.route !== "string") throw new HostError("bad_request", "route 须填写行为标识或 fallback。");
    // The task executor locks all sessions to its own model. Never claim a model lane was applied to a held card.
    const holder = taskExecutor(this.store, task.id);
    if (holder && input.route) throw new HostError("bad_request", "本卡由 Bot 持有，须沿用持卡模型，不能按 route 改派。");
    const explicitModel = typeof input.model === "string" ? input.model.trim() : "";
    if (explicitModel && input.route) throw new HostError("bad_request", "用户点名模型时只填 model，不要指定 route。按组派工时只填 route。");
    // An explicit model is independent of even a deleted @派工组. Keep the selection intact for other peers.
    const group = holder || explicitModel ? null : sessionRoutingGroup(this.store, from.id);
    if (!group && input.route) throw new HostError("bad_request", "没有指定或默认派工组，请先 @派工组 或去掉 route 直接指定模型。");
    if (group && (input.effort || typeof input.fast === "boolean")) {
      throw new HostError("bad_request", `按派工组「${group.name}」派工时请填 route，不要指定 effort 或 fast。用户点名模型时请填 model 并省略 route。`);
    }
    const routed = group ? resolveRouteAssignment(this.host, group, input.route, { sharedUnity: orderDirectory(this.store, task.id).sharedWorker, strict: true }) : null;
    if (routed?.botId) throw new HostError("bad_request", "这条路线仅用于主控派发 Bot 持卡任务。子会话请选择模型路线或明确填写 fallback。");
    if (routed && !this.profiles.some((p) => p.id === routed.profileId && !p.hidden && !p.unavailable)) {
      throw new HostError("bad_request", `派工组「${routed.group.name}」没有可用的模型渠道，请检查派工组配置。`);
    }
    const picked: { profileId: Id; model?: string } = routed
      ? await this.modelByRef(routed.model ? `${routed.profileId}/${routed.model}` : routed.profileId, { pinDefault: true, defaultProfileId: routed.profileId })
      : explicitModel
        ? await this.modelByRef(explicitModel, { pinDefault: true })
        : { profileId: from.profileId, ...(auto && from.options.model ? { model: from.options.model } : {}) };
    // For the person (2026-10-26: 「本 task 里另起一个 session，我来处理」 came out as one hung under its starter, which
    // Focus leaves to the starter): a session of the task like one they opened, not reporting back.
    const forPerson = input.forPerson === true;
    if (forPerson && input.report === true) throw new HostError("bad_request", "forPerson 的会话是给人自己推进的，结果不回到你这里：去掉 report");
    const report = !!managedPeer || input.report === true;
    const workspace = input.workspace === undefined || input.workspace === null || input.workspace === "" ? this.requireLiveWorkspace(task.workspaceId) : this.workspaceByRef(input.workspace);
    const profileId = picked.profileId;
    if (explicitModel) {
      const profile = this.requireProfile(profileId);
      if (profile.unavailable) throw new HostError("bad_request", `指定的渠道「${profile.label}」当前不可用：${profile.unavailable}`);
    }
    const options: SessionOptions = picked.model ? { model: picked.model } : {};
    const level = peerPermissionLevel(input.permission);
    const taskReadOnly = isTaskEffectivelyReadOnly(this.store, task.id);
    if (taskReadOnly && level && level !== "read-only") {
      throw new HostError("read_only", "当前任务生效为只读，禁止开启可写子会话。请省略 permission 或填写 read-only。");
    }
    if (taskReadOnly && workspace.id !== task.workspaceId) {
      throw new HostError("read_only", "只读任务的子会话只能留在当前任务项目目录，不能切换到其他项目。");
    }
    if (managedPeer && level && level !== "read-only") throw new HostError("read_only", "受管协作子会话只读，写入和交付由本卡负责会话完成。请省略 permission 或填写 read-only。");
    if (managedPeer && workspace.id !== task.workspaceId) throw new HostError("read_only", "受管协作子会话须使用本卡项目。");
    const permission = await this.peerPermission(from, profileId, managedPeer || taskReadOnly ? "read-only" : level);
    if (permission) options.permission = permission;
    if (taskReadOnly || auto) {
      const readNative = executionPermissionId("read-only", this.requireProfile(profileId).runtime);
      if (!readNative || permission !== readNative) {
        throw new HostError("read_only", "该渠道不支持普通只读子会话，请换用支持只读的渠道。");
      }
      options.executionMode = "read-only";
    }
    if (!input.newTask && !managedPeer && !taskReadOnly && from.options.executionMode) {
      const mode = level === "read-only" ? "read-only" : from.options.executionMode;
      const native = executionPermissionId(mode, this.requireProfile(profileId).runtime);
      if (workspace.id !== from.workspaceId || !native || permission !== native) {
        throw new HostError("read_only", "协作会话需要沿用原项目和执行权限，或使用同项目的只读会话。");
      }
    }
    const effort = routed ? routed.effort : typeof input.effort === "string" ? input.effort.trim() : undefined;
    if (auto && !routed) {
      // The parent's actual model and effort may not be listed in a third-party channel's catalogue.
      if (from.options.effort) options.effort = from.options.effort;
      if (from.runtime === "codex") options.fast = false;
    } else if (effort) options.effort = await this.effortFor(profileId, picked.model, effort);
    const fast = routed ? routed.fast : typeof input.fast === "boolean" ? input.fast : undefined;
    if (fast !== undefined) {
      const runs = await this.modelOption(profileId, picked.model);
      if (runs?.fast) options.fast = fast;
      else if (fast) throw new HostError("bad_request", `${this.requireProfile(profileId).label}（${runs?.label ?? picked.model ?? "默认型号"}）没有 Fast：${routed ? "请在派工组中关闭 Fast" : "去掉 fast 再开"}`);
    }
    if (holder && !managedPeer && options.permission && holder.options.permission && options.permission !== holder.options.permission) {
      throw new HostError("bad_request", "子会话须沿用持卡机器人的权限，不能覆盖 permission。");
    }
    if (input.newTask) {
      const mode = level === "read-only" ? "read-only" : "standard";
      const native = executionPermissionId(mode, this.requireProfile(profileId).runtime);
      if (!native || native !== permission || !title || isCommon(workspace))
        throw new HostError("read_only", "独立任务需要已登记项目和支持指定执行权限的渠道。");
      if (!personalInput) throw new HostError("read_only", "仅本人发起的工作回合可以新建独立任务。");
      const request = JSON.parse(personalInput) as { id: string; seq: number };
      const check = () => {
        const parent = this.requireSession(from.id);
        const [turn, previous] = this.store.findItems(from.id, "turn", {}, { newest: true, limit: 2 });
        if (!canAutoDelegate(this.store, parent) || parent.archivedAt || parent.parentId || parent.writer !== "workbench" ||
            this.store.getKv(PERSONAL_INPUT_PREFIX + from.id)?.value !== personalInput || turn?.type !== "turn" || turn.state !== "running" ||
            turn.id !== origin?.id || previous && request.seq < previous.seq || currentMessagePurpose(this.store, from.id) !== "work" ||
            this.inbox.isPaused(from.id) || this.requireLiveWorkspace(workspace.id).path !== workspace.path)
          throw new HostError("read_only", "仅普通本地主会话可在本人发起的工作回合新建独立任务。");
        const ceiling = narrowerExecutionMode(personalExecutionLimit(this.store, parent), sessionExecutionMode(parent.options));
        const target = projectExecutionRule(this.store, workspace.id)?.mode;
        if (parent.taskId !== task.id || parent.workspaceId !== from.workspaceId || parent.options.permission !== from.options.permission ||
            parent.options.executionMode !== from.options.executionMode || isTaskEffectivelyReadOnly(this.store, task.id) ||
            ceiling && executionModeRank(ceiling) < executionModeRank(mode) || target && executionModeRank(target) < executionModeRank(mode))
          throw new HostError("read_only", "独立任务不能放宽原会话或目标项目的执行限制。");
      };
      check();
      // Bind the receipt when the card is filed, even if launching its first session later fails.
      const receipt = "session.independent:" + from.id + ":" + request.id;
      const existing = this.store.getKv(receipt)?.value;
      if (existing) throw new HostError("conflict", `本次请求已创建独立任务 ${existing}，请用 session_tree 查看，勿重复派工。`);
      let created: string | undefined;
      try {
        const result = await this.f.tasks.createTask({ workspaceId: workspace.id, title, executionSetting: { mode },
          firstSession: { profileId, text, options }, [assignmentContext]: { kind: "assignment", sender: from.id, agentText: text } },
          card => {
            check();
            if (this.store.getKv(receipt)) throw new HostError("conflict", "本次请求已有独立任务。");
            this.store.setKv(receipt, card.id);
            created = card.id;
          }, check);
        return result.session!;
      } catch (error) {
        if (created && this.store.getTask(created)) throw new HostError("conflict", `独立任务 ${created} 已建，请用 session_tree 核对启动结果。${error instanceof Error ? error.message : ""}`);
        throw error;
      }
    }
    const elsewhere = workspace.id !== task.workspaceId;
    const originTitle = from.title?.split(/\r?\n/, 1)[0] || "未命名会话";
    const message = [
      forPerson ? `【本任务的会话「${originTitle}」应人的要求开启：人会在这里和你一起推进】` : `【由本任务的会话「${originTitle}」开启】`,
      ...(elsewhere ? [`（你在项目「${isCommon(workspace) ? "公共目录" : workspace.name}」的文件夹 ${workspace.path} 里工作，和任务本身的项目不同。）`] : []),
      text,
      "",
      forPerson
        ? `（这个会话是同一任务里的另一个会话（${from.id}）替人通过 AMO Studio 开的，之后听人的。要告诉那个会话什么，用 mailbox_send 给会话 ${from.id}。）`
        : managedPeer || auto ? "本次协作只读。每轮回复会自动交给发起者，请在回复中给出结论和证据，由本卡负责会话统一修改和交付。"
        : report
          ? `每轮你最后的回复会自动转给它。结论、失败和未验证项放开头，中途留言用 mailbox_send 给会话 ${from.id}。`
          : `需要联系发起者时，用 mailbox_send 给会话 ${from.id}。`,
    ].join("\n");
    // Link a managed helper at creation. Its first turn may call tools or report before startSession resolves.
    const delegatedBy = !managedPeer && !forPerson ? { id: from.id, report, ...(auto ? { automatic: true } : {}) } : undefined;
    const collaboration = { kind: "assignment" as const, sender: from.id, agentText: text };
    const started = await this.f.tasks.startSession({ taskId: task.id, topicId: null, managedPeer, delegatedBy, ...(forPerson ? {} : { collaboration }),
      ...(auto ? { onPeerCreated: (id: Id) => {
        this.store.setKv(AUTO_ASSISTANT_PREFIX + id, JSON.stringify(auto.assignment));
        auto.registered(id);
      } } : {}),
      ...(!managedPeer && (auto || from.options.executionMode) ? { peerMode: level === "read-only" ? "read-only" as const : from.options.executionMode } : {}) }, workspace, { profileId, text: message, options }, auto ? from.cwd ?? undefined : undefined, () => {
      if (auto) {
        auto.check();
        if (!isDeepStrictEqual(sessionRoutingGroup(this.store, from.id), group)) throw new HostError("conflict", "主动协作启动前派工组已变化，请重新核对。");
      }
      const current = this.requireTask(task.id);
      if (this.requireSession(from.id).options.executionMode !== from.options.executionMode) throw new HostError("conflict", "原会话执行权限已变化。");
      if (current.managerTaskId !== task.managerTaskId) throw new HostError("conflict", "会话启动前任务管理关系已变更，请重试。");
      checkOwner();
      if (current.holderGeneration !== task.holderGeneration || current.holderBot?.id !== task.holderBot?.id) throw new HostError("conflict", "会话启动前持卡人已更换，请重新核对。");
      if (current.lead || this.requireSession(from.id).archivedAt) throw new HostError("read_only", "会话启动前任务已升级为主控或发起会话已归档。");
    });
    // 委派 (10-22): the session list shows it under the caller; otherwise it is a main session like any other. One for
    // the person stands on its own, beside the caller.
    const session = this.requireSession(started.id);
    this.publish({ type: "session.upserted", session });
    if (!forPerson) {
      const item = this.store.appendItem({
        id: newId("i"), type: "delegation", sessionId: from.id, createdAt: new Date().toISOString(), childSessionId: session.id,
        title: title || session.title, profileId: session.profileId, preview: textPreview(text, 240),
        raw: { runtime: from.runtime, method: "session/delegation", ...(origin?.type === "turn" ? { turnId: origin.turnId } : {}) },
      });
      this.publish({ type: "item.appended", item });
    }
    const named = title ? await this.renameSession(session.id, title).catch(() => session) : session;
    // Reconcile fast completions by turn id. A report already observed on the status event is not sent twice.
    if (report) reportTurn(this.store, this.inbox, this.requireSession(named.id), this.reportFallback);
    return named;
  }

  async queueWorktreeSwitch(sessionId: Id, input: { branch?: unknown; checkout?: unknown; paths?: unknown }) {
    if (this.host.stopping) throw new HostError("conflict", "工作台正在关闭，未安排工作树切换。");
    return trackSparseOperation(this.store, () => this.saveWorktreeSwitch(sessionId, input));
  }

  private async saveWorktreeSwitch(sessionId: Id, input: { branch?: unknown; checkout?: unknown; paths?: unknown }) {
    if (input.checkout !== "sparse" && input.checkout !== "full") {
      throw new HostError("bad_request", "请先在聊天中问用户要稀疏树还是全量树，等用户明确选择后再新建工作树。");
    }
    if (typeof input.branch !== "string" || !input.branch.trim()) throw new HostError("bad_request", "请先确认用哪个本地分支新建工作树。");
    const source = this.requireSession(sessionId);
    if (!source.taskId) throw new HostError("bad_request", "请在本地项目任务的 Codex 会话里新建并切换工作树。");
    const branch = input.branch.trim();
    const paths = input.paths;
    if (paths !== undefined && (!Array.isArray(paths) || paths.length > 100 || paths.some((path) => typeof path !== "string" || path.length > 4096))) {
      throw new HostError("bad_request", "请提供最多 100 条需要稀疏检出的项目路径。");
    }
    const request: WorktreeSwitch = { taskId: source.taskId, workspaceId: source.workspaceId, profileId: source.profileId, runtimeRef: source.runtimeRef, cwd: source.cwd,
      branch, checkout: input.checkout, paths: paths ?? [] };
    const workspace = this.assertWorktreeSwitch(sessionId, request);
    const key = SESSION_WORKTREE_SWITCH_PREFIX + sessionId;
    if (!this.store.getKv(key)) await this.wrap(() => resolveLocalBranch(workspace.path, branch));
    if (this.host.stopping) throw new HostError("conflict", "工作台正在关闭，未安排工作树切换。");
    this.assertWorktreeSwitch(sessionId, request);
    const saved = this.store.getKv(key)?.value;
    if (saved) {
      const previous = JSON.parse(saved) as WorktreeSwitch;
      if (previous.branch !== branch || previous.checkout !== request.checkout || JSON.stringify(previous.paths) !== JSON.stringify(request.paths)) {
        throw new HostError("conflict", "此会话已有待切换的工作树，请先等它切换完成。");
      }
    }
    if (!saved) this.store.setKv(key, JSON.stringify(request));
    this.maybeSwitchWorktree(this.requireSession(sessionId));
    return { sessionId, branch, checkout: request.checkout, status: "pending" as const,
      note: "本轮结束后 AMO 会在原会话切换工作树。请结束本轮，等会话里显示切换结果。" };
  }

  private assertWorktreeSwitch(sessionId: Id, request: WorktreeSwitch): Workspace {
    this.host.assertPlatformAvailable(request.taskId, sessionId);
    const from = this.requireSession(sessionId);
    if (isManagedPeer(this.store, from)) throw new HostError("read_only", "受管协作子会话须沿用本卡的工作目录。");
    const { taskId } = request;
    if (from.taskId !== taskId || from.runtimeRef !== request.runtimeRef || from.profileId !== request.profileId || from.workspaceId !== request.workspaceId || from.cwd !== request.cwd) {
      throw new HostError("conflict", "会话渠道或工作目录已变化，请重新选择起始分支。");
    }
    const task = this.requireTask(taskId);
    if (from.archivedAt || task.archivedAt || task.lead || hasLeadAppointment(this.store, taskId)) throw new HostError("read_only", "当前会话不能新建执行工作树。");
    if (isBotDelivery(this.store, taskId)) throw new HostError("conflict", "机器人开发任务须沿用原工作目录。");
    const refusal = this.ownCheckoutRefusal(taskId, true);
    if (refusal) throw new HostError("conflict", refusal);
    if (from.runtime === "remote" || task.remote) {
      throw new HostError("conflict", "远程任务或已授权远程使用的任务须使用原先分配的执行目录。");
    }
    if (from.runtime !== "codex" || from.kind === "sub" || from.writer !== "workbench" || !from.runtimeRef || from.pendingHandoff) {
      throw new HostError("bad_request", "请在 Studio 本机 Codex 会话中建树并原地切换。");
    }
    if (from.goal?.status === "active" || this.store.findItems(sessionId, "background", { state: "running" }, { limit: 1 }).length) {
      throw new HostError("conflict", "请先暂停 Goal 或等后台工作结束，再切换工作树。");
    }
    const workspace = this.requireLiveWorkspace(from.workspaceId);
    if (isCommon(workspace)) throw new HostError("bad_request", "从聊天新建工作树需要选择本地 Git 项目。");
    assertBotTaskEnabled(this.store, taskId);
    return workspace;
  }

  private maybeSwitchWorktree(session: Session): void {
    const { id } = session;
    if (this.host.stopping || (busy(session) && !this.runtime.betweenTurns?.(id)) || this.runtime.hasPendingDispatch?.(id) || this.switchingWorktrees.has(id)) return;
    const key = SESSION_WORKTREE_SWITCH_PREFIX + id;
    const saved = this.store.getKv(key)?.value;
    if (!saved || this.host.platformUnavailable(session.taskId, id)) return;
    this.switchingWorktrees.add(id);
    // The queued switch may begin well after the requesting turn has returned.
    void trackSparseOperation(this.store, () => this.applyWorktreeSwitch(id, saved, key)).finally(() => this.switchingWorktrees.delete(id)).catch((err) => this.log(String(err)));
  }

  private async applyWorktreeSwitch(sessionId: Id, saved: string, key: string): Promise<void> {
    let checkout: Awaited<ReturnType<typeof createForkWorktree>> | undefined;
    let cwd: string | undefined;
    let message: string;
    let level: "info" | "warning";
    try {
      const request = JSON.parse(saved) as WorktreeSwitch;
      if (!this.runtime.moveWorktreeThread) throw new HostError("conflict", "当前 Host 无法原地切换 Codex 工作目录。");
      await this.f.tasks.trackSessionStart(request.taskId, async () => {
        const workspace = this.assertWorktreeSwitch(sessionId, request);
        const tree = request.allocatedWorktreeId ? recordedWorktrees(this.store).find(({ key }) => key === DIRECT_WORKTREE_PREFIX + request.allocatedWorktreeId)?.record : undefined;
        if (request.allocatedWorktreeId && (!tree || tree.taskId !== request.taskId || tree.workspaceId !== workspace.id)) {
          throw new HostError("conflict", "待切换的工作树已不可用，请重新选择起始分支。");
        }
        if (tree) cwd = tree.cwd;
        else {
          const created = checkout = await createForkWorktree(workspace.path, workspace.path, request.branch, undefined, {
            store: this.store,
            // The person named a local branch: start from it even when the project's settings start from the remote.
            settings: { ...resolveProjectWorktreeSettings(this.store, workspace.id), startFromRemote: false },
            checkout: request.checkout === "sparse" ? { kind: "sparse", referencedPaths: request.paths } : { kind: "full" },
            promptHint: this.requireSession(sessionId).title,
          });
          if (this.host.stopping) throw new HostError("conflict", "工作台正在关闭，未切换工作树。");
          this.assertWorktreeSwitch(sessionId, request);
          this.store.transaction(() => {
            rememberDirectWorktree(this.store, created, workspace, request.taskId, "fork");
            this.store.setKv(key, JSON.stringify({ ...request, allocatedWorktreeId: worktreeId(created.checkout) }));
          });
          cwd = created.cwd;
        }
        const newCwd = cwd;
        const oldCwd = this.requireSession(sessionId).cwd;
        const prevDir = oldCwd ?? workspace.path;
        await this.runtime.moveWorktreeThread!(sessionId, newCwd, () => { this.assertWorktreeSwitch(sessionId, request); }, () => {
          this.store.transaction(() => {
            this.store.updateSession(sessionId, { cwd: newCwd });
            recordWorktreeBoundary(this.store, sessionId, prevDir, newCwd);
            this.store.deleteKv(key);
          });
          // The tree it leaves gets a release time, so 设置 → 工作树 and the inactive-cleanup rule count from now.
          if (oldCwd) releaseDirectWorktree(this.store, oldCwd, sessionId);
        });
        const moved = this.store.getSession(sessionId);
        if (moved) await captureSessionGitBase(this.store, moved, { force: true, timeoutMs: 1500 });
      });
      level = "info";
      message = `当前会话已切换到从「${request.branch}」创建的${request.checkout === "sparse" ? "稀疏树" : "全量树"}。工作目录为 ${cwd}。`;
    } catch (err) {
      if (checkout && this.store.getSession(sessionId)?.cwd !== checkout.cwd) {
        err = await rollbackDirectCheckout(this.store, checkout, err);
      }
      this.inbox.pause(sessionId, "工作树切换失败，排队消息已暂停");
      this.store.deleteKv(key);
      level = "warning";
      message = `工作树切换失败，排队消息已暂停。${err instanceof Error ? err.message : String(err)}`;
    }
    const session = this.store.getSession(sessionId);
    if (!session) return;
    this.publish({ type: "item.appended", item: this.store.appendItem({ id: newId("i"), sessionId, type: "notice", level, message, createdAt: new Date().toISOString() }) });
    this.publish({ type: "session.upserted", session });
  }

  /**
   * 收会话 (session_archive, 2026-11-01, 问题 #6 — the person took the suggestions): a session archives one it started
   * with session_start (startedBy is the caller; one opened forPerson has none, so it stays the person's), unasked, as
   * the session list's 归档 does — branches and subagents with it, and it can be unarchived there. One still in a turn
   * is refused unless `stop` is true: archiving closes its process and would cut the turn off.
   */
  async archivePeer(fromSessionId: Id, input: { sessionId?: unknown; stop?: unknown }): Promise<Session[]> {
    const from = this.requireSession(fromSessionId);
    if (typeof input.sessionId !== "string" || !input.sessionId) throw new HostError("bad_request", "sessionId is required");
    if (input.sessionId === from.id) throw new HostError("bad_request", "不能归档你自己：只能归档你用 session_start 开的会话。");
    const s = this.store.getSession(input.sessionId);
    if (!s || s.startedBy !== from.id || s.taskId !== from.taskId) throw new HostError("bad_request", `会话 ${input.sessionId} 不是你用 session_start 开的，不能归档：只能归档你自己开的会话（人开的、别的会话开的、forPerson 开给人的都不行）。`);
    if (s.archivedAt) throw new HostError("bad_request", `会话 ${s.id} 已经归档了`);
    if (busy(s) && input.stop !== true) throw new HostError("conflict", `会话「${s.title || s.id}」还在跑（${s.status}），归档会打断它这一轮：等它做完再归档，或者带 stop: true 停掉它再归档。`);
    if (busy(s)) await this.interrupt(s.id).catch(() => undefined);
    return this.archive(s.id);
  }

  /**
   * 续发 (session_send, 2026-11-01 — a session running a staged test asked for it: 交付 → 复核 → 发下一阶段 without the
   * person relaying each stage): a session sends another message into one it started with session_start (the same
   * sessions session_archive may take), unasked, marked as from it. One in a turn — running, or waiting on the person —
   * gets it once that turn is over (the session's inbox, 2026-11-04: shown there meanwhile, kept across a restart);
   * several waiting go in together. With report, the turn's report reaches the caller first.
   */
  async sendPeer(fromSessionId: Id, input: { sessionId?: unknown; text?: unknown; replyItemId?: unknown }): Promise<{ session: Session; delivered: boolean; waiting: number }> {
    const from = this.requireSession(fromSessionId);
    if (typeof input.sessionId !== "string" || !input.sessionId) throw new HostError("bad_request", "sessionId is required");
    if (input.sessionId === from.id) throw new HostError("bad_request", "不能发给你自己：只能发给你用 session_start 开的会话。");
    const s = this.store.getSession(input.sessionId);
    if (!s || s.startedBy !== from.id || s.taskId !== from.taskId) throw new HostError("bad_request", `会话 ${input.sessionId} 不是你用 session_start 开的，不能往里发：只能发给你自己开的会话（人开的、别的会话开的、forPerson 开给人的都不行）。`);
    if (s.archivedAt) throw new HostError("bad_request", `会话 ${s.id} 已经归档了：要接着做就用 session_start 开个新的。`);
    const text = boundedText(input.text, "text", MAX_SESSION_TEXT_CHARS);
    const replyRef = typeof input.replyItemId === "string" ? { fromSessionId, itemId: input.replyItemId } : undefined;
    const { delivered, waiting } = await this.inbox.put(s.id, `【开启你的会话「${from.title || "未命名会话"}」（${from.id}）发来】\n${text}`, undefined, undefined, { replyRef, communication: { kind: "relay", sender: from.id, agentText: text } });
    return { session: this.requireSession(s.id), delivered, waiting };
  }

  /**
   * 开会话's permission (2026-10-29, the person's decision after a session started with `write` asked them about every
   * read-only command): left out, the new session keeps the caller's own (on the same CLI; on another, that CLI's
   * default); and it is never wider than the caller's — a level that would be is refused, a default that would be is
   * brought down to the caller's level.
   */
  private async peerPermission(from: Session, profileId: Id, level: PermissionLevel | null): Promise<string | undefined> {
    const runtime = this.requireProfile(profileId).runtime;
    if (!isLocalRuntime(runtime)) return undefined;
    const choices = await this.f.config.choices(profileId).catch(() => null);
    const callerPermission = isLocalRuntime(from.runtime) ? from.options.permission || (await this.f.config.choices(from.profileId).catch(() => null))?.defaultPermission || "" : "";
    const caller = isLocalRuntime(from.runtime) && callerPermission ? { runtime: from.runtime, permission: callerPermission } : null;
    if (runtime === "pi" && !caller) throw new HostError("bad_request", "无法核验当前会话的权限，不能开启具有完全访问权限的 Pi 会话；请先明确设置当前会话的权限。");
    return peerPermission(caller, runtime, level, choices);
  }

  /**
   * A session an agent sets up for later (duty_save, 2026-10-31): model, permission and effort as session_start takes
   * them; the permission left out is the caller's own (an unattended session that asks would wait for nobody).
   */
  async optionsFor(fromSessionId: Id, input: { model?: unknown; permission?: unknown; effort?: unknown }): Promise<{ profileId: Id; options: SessionOptions }> {
    const from = this.requireSession(fromSessionId);
    const picked: { profileId: Id; model?: string } = typeof input.model === "string" && input.model.trim() ? await this.modelByRef(input.model.trim()) : { profileId: from.profileId };
    let options: SessionOptions = picked.model ? { model: picked.model } : {};
    const level = peerPermissionLevel(input.permission);
    const permission = await this.peerPermission(from, picked.profileId, level);
    if (permission) options = { ...options, permission };
    if (typeof input.effort === "string" && input.effort.trim()) options = { ...options, effort: await this.effortFor(picked.profileId, picked.model, input.effort.trim()) };
    return { profileId: picked.profileId, options };
  }

  /** The model a session of `profileId` would run (the chosen one, else the profile's default), as its CLI lists it. */
  async modelOption(profileId: Id, chosen: string | undefined): Promise<ModelOption | undefined> {
    const choices = await this.f.config.choices(profileId).catch(() => null);
    if (!choices?.models.length) return undefined;
    const model = chosen ?? fillDefaults({}, choices, readModelPrefs(this.store)[profileId]).model;
    return choices.models.find((m) => m.id === model) ?? choices.hiddenModels?.find((m) => m.id === model) ?? choices.models.find((m) => m.isDefault) ?? choices.models[0];
  }

  async effortFor(profileId: Id, chosen: string | undefined, want: string): Promise<string> {
    const runs = await this.modelOption(profileId, chosen);
    if (!runs) return want;
    const name = `${this.requireProfile(profileId).label}（${runs.label}）`;
    if (!runs.efforts.length) throw new HostError("bad_request", `${name} 没有思考强度可选，去掉 effort 再开`);
    const hit = runs.efforts.find((e) => e.toLowerCase() === want.toLowerCase());
    if (!hit) throw new HostError("bad_request", `${name} 的 effort 只能是：${runs.efforts.join(", ")}`);
    return hit;
  }

  /**
   * An agent's model (session_start, task_plan_propose): a model profile as amo_whoami names it; or "<profile>/<model>", one of that profile's models by id or
   * name; or a model's id or name in any profile's list (the first profile that has it).
   */
  async modelByRef(ref: string, { pinDefault = false, defaultProfileId }: { pinDefault?: boolean; defaultProfileId?: Id } = {}): Promise<{ profileId: Id; model?: string; isDefault?: true }> {
    const visible = this.profiles.filter((p) => !p.hidden);
    const byChannel = (name: string) => visible.find((p) => p.id.toLowerCase() === name || p.label.toLowerCase() === name);
    if (defaultProfileId) {
      const explicit = byChannel(ref.trim().toLowerCase());
      if (explicit) return { profileId: explicit.id };
    } else {
      try { return { profileId: this.host.profileByRef(ref).id }; } catch (error) {
        if (!(error instanceof HostError) || error.code !== "bad_request") throw error;
      }
    }
    const slash = ref.indexOf("/");
    const named = slash > 0 ? byChannel(ref.slice(0, slash).trim().toLowerCase()) : undefined;
    const current = defaultProfileId ? visible.find((p) => p.id === defaultProfileId) : undefined;
    const selected = named ?? current;
    if (defaultProfileId && selected?.unavailable) throw new HostError("bad_request", `执行渠道「${selected.label}」当前不可用：${selected.unavailable}`);
    const want = (named ? ref.slice(slash + 1) : ref).trim().toLowerCase();
    for (const p of selected ? [selected] : defaultProfileId ? [] : visible) {
      const choices = await this.f.config.choices(p.id).catch(() => null);
      const m = choices?.models.find((x) => x.id.toLowerCase() === want || x.label.toLowerCase() === want);
      if (m?.isDefault) return pinDefault ? { profileId: p.id, model: m.id, isDefault: true } : { profileId: p.id };
      if (m) return { profileId: p.id, model: m.id };
    }
    if (defaultProfileId) {
      throw new HostError("bad_request", `${selected ? `「${selected.label}」没有可用型号 ${want}` : "找不到当前派工渠道"}。请用 task_plan_models 查询符合任务的型号；指定其他渠道时使用「渠道/型号」。`);
    }
    if (named) throw new HostError("bad_request", `${named.label} 没有型号 ${ref.slice(slash + 1).trim()}`);
    return { profileId: this.host.profileByRef(ref).id };
  }

  /** A live project (or the common space) by id, name or folder path, as project_context lists them. */
  workspaceByRef(ref: unknown): Workspace {
    if (typeof ref !== "string") throw new HostError("bad_request", "workspace must be a project's name, id or path");
    const want = ref.trim();
    const norm = (p: string) => resolve(p).replace(/[\\/]+$/, "").toLowerCase();
    const live = this.store.listWorkspaces().filter((w) => !w.archivedAt);
    const found = live.find((w) => w.id === want) ?? live.find((w) => w.name.toLowerCase() === want.toLowerCase()) ?? live.find((w) => norm(w.path) === norm(want));
    if (!found) throw new HostError("bad_request", `project ${want} not found; choose one of: ${live.filter((w) => !isCommon(w)).map((w) => w.name).join(", ")}`);
    return found;
  }

  watchToolCalls(workerAlreadyNotified: (sessionId: Id) => boolean): void {
    const watch = new ToolLoopWatch((sessionId, turnItemId, reason, message) => {
      const session = this.store.getSession(sessionId), turn = this.store.getItem(turnItemId);
      if (!session || session.archivedAt || session.writer !== "workbench" || session.status !== "running" || isRemoteCopy(session) ||
          turn?.type !== "turn" || turn.state !== "running" || turn.sessionId !== sessionId || turn.retry ||
          turn.messagePurpose === "notification" || turn.messagePurpose === "inquiry" || workerAlreadyNotified(sessionId) ||
          this.isInterrupting(sessionId) || this.inbox.isPaused(sessionId) || this.runtime.exclusiveTurn?.(sessionId) ||
          !this.inbox.canAutoDispatch(sessionId)) return false;
      const id = `i-turn-reminder-tools-${turnItemId}-${reason}`;
      if (this.store.getItem(id)) return true;
      const item = this.store.appendItem({ id, sessionId, type: "notice", level: "info", createdAt: new Date().toISOString(), message });
      this.publish({ type: "item.appended", item });
      // Runtimes without in-turn delivery keep just the visible notice. Never schedule a follow-up for it.
      this.inbox.remindCurrentTurn(item, turnItemId);
      return true;
    });
    this.host.observe(event => watch.observe(event));
  }

  /** Register reports before the inbox so the caller hears of a finished turn before its next message. */
  watchReports(): void {
    this.host.observe((e) => {
      if (e.type !== "session.upserted") return;
      this.maybeSwitchWorktree(e.session);
      if (e.session.reportTo) reportTurn(this.store, this.inbox, e.session, this.reportFallback);
    });
    // The inbox (session_send's messages among them) after the reports: the caller hears of the turn first.
    this.inbox.watch();
    for (const { key } of this.store.listKv(SESSION_WORKTREE_SWITCH_PREFIX)) {
      const session = this.store.getSession(key.slice(SESSION_WORKTREE_SWITCH_PREFIX.length));
      if (session) this.maybeSwitchWorktree(session);
      else this.store.deleteKv(key);
    }
  }
}

/** Checks the shape of a question reply (the answers' sizes are bounded: they go to the model as they are). */
function questionReply(body: unknown): QuestionReply {
  const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  switch (b.action) {
    case "dismiss":
    case "approve":
      return { action: b.action };
    case "revise":
      return { action: "revise", feedback: boundedText(b.feedback, "feedback", 20_000) };
    case "submit":
      if (!b.values || typeof b.values !== "object" || Array.isArray(b.values)) throw new HostError("bad_request", "values must be an object");
      return { action: "submit", values: b.values as Record<string, unknown> };
    case "answer": {
      if (!Array.isArray(b.answers)) throw new HostError("bad_request", "answers must be a list");
      const answers: QuestionAnswer[] = b.answers.map((a: unknown) => {
        const x = a && typeof a === "object" ? (a as Record<string, unknown>) : {};
        if (typeof x.id !== "string") throw new HostError("bad_request", "every answer needs the id of its question");
        const selected = Array.isArray(x.selected) ? x.selected.filter((l): l is string => typeof l === "string") : [];
        const other = typeof x.other === "string" ? x.other : undefined;
        if (other && other.length > 20_000) throw new HostError("bad_request", "an answer is too long");
        return { id: x.id, selected, ...(other !== undefined ? { other } : {}), ...(x.skipped === true ? { skipped: true } : {}) };
      });
      return { action: "answer", answers };
    }
    default:
      throw new HostError("bad_request", `unknown action ${String(b.action)}`);
  }
}
