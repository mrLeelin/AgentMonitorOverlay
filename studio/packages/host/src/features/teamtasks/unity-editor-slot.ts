import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { inTurn, isCommon, type Id, type ResourceQueueEntry, type SessionItem } from "@amo-studio/protocol";
import type { FeatureHost } from "../../core/feature.js";
import { HostError } from "../../core/shared.js";
import { currentMessagePurpose, keepsAcceptance } from "../../runtime/message-purpose.js";
import { planeManagedScope, planeSelfTestOwner } from "../../store/plane-bot.js";
import type { Store } from "../../store/store.js";
import { isManagedPeer, taskExecutionPermission } from "../../store/task-execution-permission.js";
import { withinReviewPath } from "./plane-original-review-git.js";
import { checkAdvice, DIAGNOSIS_MS, editorResourceId, holdAdvice, HOLD_REPORT_MS, HOLD_WARNING_MS, recordEditorUsage, STAGE_LABEL, type EditorCheck, type EditorProgress, type EditorStage, type EditorUsage, type TestOutcome } from "./editor-usage.js";
import { editModeCommands } from "./unity-editmode.js";
import { taskOwnership } from "../../store/task-ownership.js";

const QUEUE = "unity-editor-slots";
const RECOVERY = "unity-editor-recovery";
const WAKE = "i-unity-editor-slot-";
const OFFER_MS = 120_000;
type ReuseScope = { entry: string; sampleVersion: string; environment: string };
type Preparation = { testMethod?: string; purpose?: "compile" | "inspect"; reuseScope?: ReuseScope };
type Run = { id: string; version?: string; context?: string; passed?: boolean; samples?: Sample[] };
type Sample = { input: string; expected: string; display: string };
const sameScope = (a: ReuseScope | undefined, b: ReuseScope | undefined) =>
  !!a && !!b && a.entry === b.entry && a.sampleVersion === b.sampleVersion && a.environment === b.environment;
type Receipt = { project: string; assignment: string; method: string; scope: ReuseScope; run: Run; sessionId: Id };
const receiptKey = (taskId: Id) => `editor-receipts:${taskId}`;
type Ticket = {
  run?: Run;
  sessionId: Id; taskId?: Id; attemptId?: string; assignment: string; project: string; acquired: boolean; turnId?: Id;
  offeredAt?: number; messageId?: Id; since?: number; failure?: ResourceQueueEntry["failure"];
  // Keep the original wait and offer when 'since' changes to the start of the current hold.
  queuedAt?: number; notifiedAt?: number; check?: EditorCheck; reminded?: boolean;
  holdWarning?: boolean; holdReport?: boolean; yieldWarning?: boolean; progress?: EditorProgress;
} & Preparation;
type Action = "status" | "acquire" | "progress" | "result" | "retest" | "release" | "cancel" | "confirm" | "reuse";
type Reminder = { ticket: Ticket; message: string; active: boolean };

function nextReminder(t: Ticket): number {
  if (!t.acquired) return Infinity;
  const hold = t.since === undefined || t.holdReport ? Infinity : t.since + (t.holdWarning ? HOLD_REPORT_MS : HOLD_WARNING_MS);
  return Math.min(hold, t.check && !t.reminded ? t.check.resultAt + DIAGNOSIS_MS : Infinity);
}

export const UNITY_EDITOR_GUIDANCE = [
  "原项目验证直接用 Test 驱动。可重复验证必须先离线编写或复用 EditMode 测试，使用测试数据直接调用被测代码，批量断言、取证并清理。能预编译就先检查，别人测试时别往 Assets 写入半成品。",
  "不启动游戏、不切换 PlayMode、不登录真实账号、不逐步点击或反复 eval 探查。未覆盖的运行时行为标明未验证，不自动改用真实运行。正式验收仍走原流程。",
  "准备好后由原项目可写执行主会话用 unity_editor_slot({action:\"acquire\",projectPath,testMethod}) 排队，testMethod 填完整方法名。queued 时做独立工作或结束本轮等唤醒，再次 acquire。放弃用 cancel。",
  "仅 acquired 后核对工程、版本、已打开的实例和场景。可使用回执中 editMode.powershell 一次跑测，不另启 Unity。仅编译或短时只读核查用 purpose=compile 或 inspect。",
  "若 inspectionOnly=true，只读核对差异、未保存场景、测试和弹窗，确认安全才用 confirm 携带 inspectionId 并再次 acquire。无法确认时交还并报告。",
  "同卡复查可用 reuse 携带 testMethod 和 reuseScope（entry、sampleVersion、environment 含编辑器版本及构建目标）。首次 acquire 附同样参数，按脚本输出的 runId 与 testMethod 回报通过，动态绑定同时报 samples（input、expected、display）。正常交还后才能引用 testEvidence.editModeRunId，换版或换入口须复测。",
  "拿到测试结果立即用 result 回报 outcome。通过填 passed，业务失败填 failed，先存证、恢复后 release，再离线排查。现场不安全填 blocked。入口小错或缺证填 retryable，申请 retest，仅 retestGranted=true 时复测一次并再次回报 result。额外排查限 2 分钟，有人等待优先交还。",
  "status 查占用和等待数。占用满 5 分钟检查进展，满 10 分钟用 progress 回报 stage，有人等优先交还。不中断编译或测试，保护未保存现场，不代点弹窗。恢复后 release，本轮结束占用失效。",
].join("");

/** Only coordinate direct use of the original project. Sparse/isolated verification has its own queue. */
function caller(store: Store, sessionId: Id) {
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

export function canUseUnityEditorSlot(store: Store, sessionId: Id): boolean {
  return !!caller(store, sessionId);
}

/** An alias of the same Editor project must not get a second lane, even under another registered workspace. */
function editorProject(path: string, projectPath?: string): string {
  try {
    const root = realpathSync.native(path);
    const candidates = projectPath ? [resolve(root, projectPath)] : [root, join(root, basename(root))];
    for (const candidate of candidates) {
      if (!withinReviewPath(root, candidate) || !existsSync(candidate)) continue;
      const project = realpathSync.native(candidate);
      if (withinReviewPath(root, project) && existsSync(join(project, "ProjectSettings", "ProjectVersion.txt")) && existsSync(join(project, "Packages", "manifest.json"))) {
        return process.platform === "win32" ? project.toLowerCase() : project;
      }
    }
  } catch { /* Keep missing and inaccessible directories local to this workspace. */ }
  throw new HostError("bad_request", "请用 projectPath 指定当前登记目录内的实际 Unity 工程目录（含 ProjectSettings 和 Packages）。");
}

/** Keep the Unity playbook out of unrelated projects. Nonstandard layouts can still supply projectPath. */
export function hasUnityEditorProject(path: string): boolean {
  return [path, join(path, basename(path))].some(dir =>
    existsSync(join(dir, "ProjectSettings", "ProjectVersion.txt")) && existsSync(join(dir, "Packages", "manifest.json")));
}

/** Cooperative FIFO among ready sessions. No editor commands are executed here. A notice is never a grant. */
export class UnityEditorSlots {
  version?: (project: string) => string | undefined;
  basis?: (taskId: Id) => string;

  private context(taskId: Id): string {
    const latest = this.host.orchestration.results(taskId).at(-1);
    const task = this.host.store.getTask(taskId);
    return JSON.stringify([this.basis?.(taskId), taskOwnership(this.host.store, taskId)?.testScope,
      latest?.id, latest?.state, latest?.reopened, task?.title, task?.description, task?.requiredChecks]);
  }

  private receipts(taskId: Id): Receipt[] {
    return JSON.parse(this.host.store.getKv(receiptKey(taskId))?.value ?? "[]") as Receipt[];
  }

  private needsInspection(project: string): boolean {
    const pending: string[] = JSON.parse(this.host.store.getKv(RECOVERY)?.value ?? "[]");
    return pending.includes(editorResourceId(project)) || this.tickets().some(t => t.project === project && t.acquired && !this.eligible(t));
  }

  checkReceipt(taskId: Id, sessionId: Id, runId: string, entry?: string): Receipt {
    const source = this.receipts(taskId).find(r => r.run.id === runId);
    const owner = caller(this.host.store, sessionId);
    if (!source || !source.run.passed || source.sessionId !== sessionId || !owner || owner.task.id !== taskId ||
        source.assignment !== owner.assignment || (entry && entry !== source.scope.entry) || !source.run.version ||
        source.run.context !== this.context(taskId) || editorProject(owner.path, source.project) !== source.project ||
        this.needsInspection(source.project) || this.version?.(source.project) !== source.run.version) {
      throw new HostError("conflict", "EditMode 回执已失效或版本、入口、任务依据不一致，请重新验证。");
    }
    return source;
  }
  readonly provider = "unity-editor";
  private pending = false;
  private timer?: NodeJS.Timeout;
  private active = new Set<Id>();

  constructor(private readonly host: FeatureHost<"sessions" | "orchestration">) {}

  watch(): void {
    this.host.on("event", (e) => {
      if (e.type === "item.updated" && e.item.type === "user" && e.item.id.startsWith(WAKE) && e.item.delivery === "unsent") this.schedule();
      if (this.active.size && ((e.type === "session.upserted" && this.active.has(e.session.id)) || e.type === "task.upserted" || e.type === "topic.upserted" || e.type === "workspace.upserted" || e.type === "workspace.removed" || e.type === "data.purged")) this.schedule();
    });
    if (this.host.store.getKv(QUEUE)) this.schedule();
  }

  private schedule(): void {
    if (this.pending) return;
    this.pending = true;
    queueMicrotask(() => {
      this.pending = false;
      if (this.host.store.db.isOpen) this.reconcile();
    });
  }

  private tickets(): Ticket[] {
    return JSON.parse(this.host.store.getKv(QUEUE)?.value ?? "[]") as Ticket[];
  }

  private eligible(ticket: Ticket): boolean {
    const { store, sessions } = this.host;
    const context = caller(store, ticket.sessionId);
    if (!context || context.assignment !== ticket.assignment || sessions.inbox.isPaused(ticket.sessionId)) return false;
    const { status } = context.session;
    if (status === "interrupted" || status === "error") return false;
    if (ticket.acquired) return inTurn(status) && !keepsAcceptance(currentMessagePurpose(store, ticket.sessionId)) &&
      (!ticket.turnId || store.findItems(ticket.sessionId, "turn", { state: "running" }, { newest: true, limit: 1 })[0]?.id === ticket.turnId);
    if (context.task.column === "review" && this.host.orchestration.results(context.task.id).at(-1)?.state === "submitted") return false;
    return true;
  }

  private expired(t: Ticket): boolean {
    return t.offeredAt !== undefined && Date.now() >= t.offeredAt + OFFER_MS;
  }

  private failed(t: Ticket, reason: string): Ticket {
    return { sessionId: t.sessionId, assignment: t.assignment, project: t.project, testMethod: t.testMethod, purpose: t.purpose, reuseScope: t.reuseScope, acquired: false, since: Date.now(), failure: { id: randomUUID(), reason } };
  }

  private current(rows: Ticket[]): Ticket[] {
    return rows.filter(t => this.eligible(t)).map(t => {
      // Inbox can record a dispatch rejection on the item while put() itself resolves.
      const message = t.messageId && this.host.store.getItem(t.messageId);
      if (message && message.type === "user" && message.delivery === "unsent") return this.failed(t, "唤醒通知未送达");
      return this.expired(t) ? this.failed(t, "唤醒超时，已超过 2 分钟") : t;
    });
  }

  holdsTask(taskId: Id): boolean {
    return this.tickets().some(t => !t.acquired && this.host.store.getSession(t.sessionId)?.taskId === taskId && this.eligible(t));
  }

  entries(): ResourceQueueEntry[] {
    const positions = new Map<string, number>();
    const entries: ResourceQueueEntry[] = [];
    for (const t of this.tickets()) {
      const ctx = caller(this.host.store, t.sessionId);
      if (!ctx || ctx.assignment !== t.assignment) continue;
      const state = t.failure ? "failed" : t.acquired ? "acquired" : t.messageId ? "offered" : "queued";
      const position = (positions.get(t.project) ?? 0) + 1;
      if (state === "queued") positions.set(t.project, position);
      const since = t.offeredAt ?? t.since;
      entries.push({
        provider: this.provider, resourceId: editorResourceId(t.project), label: "Unity",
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
    const ctx = failed && caller(this.host.store, failed.sessionId);
    if (!failed || !ctx || !failed.failure || editorProject(ctx.path, failed.project) !== failed.project) {
      throw new HostError("conflict", "排队记录已变化，请查看最新状态。");
    }
    this.reconcile(rows, [...queue.filter(t => t !== failed), {
      sessionId: failed.sessionId, taskId: ctx.task.id, attemptId: randomUUID(), assignment: failed.assignment, project: failed.project, testMethod: failed.testMethod, purpose: failed.purpose, reuseScope: failed.reuseScope, acquired: false, since: Date.now(),
    }]);
  }

  validateMessage(item: SessionItem): void {
    if (item.type !== "user" || !item.id.startsWith(WAKE)) return;
    const row = this.tickets().find(t => t.sessionId === item.sessionId && t.messageId === item.id);
    if (!row || row.acquired || this.expired(row) || !this.eligible(row)) throw new HostError("conflict", "Unity Editor 排队已取消或过期，请按需重新申请。");
  }

  private waitingCount(holder: Ticket, rows: Ticket[]): number {
    // A busy waiter may be ahead of us. Count distinct other cards on this resource.
    const taskId = (t: Ticket) => t.taskId ?? this.host.store.getSession(t.sessionId)?.taskId;
    const waiting = new Set(rows.filter(t => t.project === holder.project && !t.failure && !t.acquired && t.sessionId !== holder.sessionId).map(taskId));
    waiting.delete(taskId(holder));
    return waiting.size;
  }

  request(sessionId: Id, action: Action, projectPath?: string, options: Preparation & { outcome?: TestOutcome; stage?: EditorStage; inspectionId?: string; runId?: string; samples?: Sample[] } = {}) {
    const { outcome, testMethod, stage, purpose } = options;
    const { store, sessions } = this.host;
    const context = caller(store, sessionId);
    if (!context || keepsAcceptance(currentMessagePurpose(store, sessionId)) || !inTurn(context.session.status) || sessions.inbox.isPaused(sessionId)) {
      throw new HostError("read_only", "请从原项目可写执行主会话的工作回合协调 Unity Editor。隔离验收沿用原验收队列。");
    }
    const rows = this.tickets();
    const current = this.current(rows);
    const prior = current.find(t => t.sessionId === sessionId);
    const queue = current.filter(t => !(action === "acquire" && t.failure && t.sessionId === sessionId));
    const existing = queue.find(t => !t.failure && t.sessionId === sessionId);
    if (action === "reuse") {
      if (!options.reuseScope || !testMethod) throw new HostError("bad_request", "请填写同一用例 testMethod 和 reuseScope。");
      const project = editorProject(context.path, projectPath);
      const found = this.receipts(context.task.id).find(r => r.project === project && r.method === testMethod &&
        sameScope(r.scope, options.reuseScope));
      if (!found) return { state: "miss", note: "没有相同环境、样本和入口的测试回执，请按需排队。" };
      try { this.checkReceipt(context.task.id, sessionId, found.run.id, options.reuseScope.entry); }
      catch (error) {
        if (error instanceof HostError && error.code === "conflict") return { state: "miss", note: error.message };
        throw error;
      }
      return { state: "reused", mode: "EditMode", testMethod, runId: found.run.id, version: found.run.version, scope: found.scope, samples: found.run.samples };
    }
    if (action === "cancel" || action === "release") {
      this.reconcile(rows, queue.filter(t => t.sessionId !== sessionId), prior ? { sessionId, action } : undefined);
      return { state: "released" };
    }
    if ((action === "result" || action === "retest" || action === "progress" || action === "confirm") && !existing?.acquired) {
      throw new HostError("conflict", "只有本轮取得使用权的会话可以说明阶段、回报实测结果或申请原地复测。");
    }
    const project = editorProject(context.path, projectPath ?? prior?.project);
    if (existing && existing.project !== project) throw new HostError("conflict", "请先释放已占用的 Editor 或取消原排队。");
    const now = Date.now();
    if (action === "acquire" && testMethod && purpose) throw new HostError("bad_request", "测试填 testMethod，单独编译或核查才填 purpose。");
    if (action === "acquire" && !existing) {
      const prepared = !testMethod && !purpose && prior?.project === project ? prior : options;
      if (!prepared.testMethod && !prepared.purpose) {
        throw new HostError("bad_request", "请先离线准备 EditMode 用例，填写完整 testMethod 再排队。仅编译或短时只读核查可填 purpose=compile 或 inspect。请勿启动游戏。");
      }
      queue.push({ sessionId, taskId: context.task.id, attemptId: randomUUID(), assignment: context.assignment, project,
        testMethod: prepared.testMethod, purpose: prepared.purpose, reuseScope: prepared.reuseScope, acquired: false, since: now });
    } else if (action === "acquire" && existing && (testMethod || purpose)) {
      if (existing.testMethod && existing.testMethod !== testMethod || existing.purpose && existing.purpose !== purpose ||
          options.reuseScope && !sameScope(existing.reuseScope, options.reuseScope)) {
        throw new HostError("conflict", "本次排队已绑定其他用例或用途。请先恢复并交还编辑器或取消原排队。");
      }
      existing.testMethod = testMethod;
      existing.purpose = purpose;
    }
    const lane = queue.filter(t => !t.failure && t.project === project);
    // A busy waiter has continued other work; do not block a ready requester behind it.
    const first = lane.find(t => t.acquired || t.messageId) ?? lane.find(t => t.sessionId === sessionId || !inTurn(store.getSession(t.sessionId)!.status));
    if (action === "acquire" && first?.sessionId === sessionId && !first.acquired) {
      queue[queue.indexOf(first)] = { sessionId, taskId: context.task.id, attemptId: first.attemptId ?? randomUUID(), assignment: context.assignment, project, acquired: true, since: now,
        queuedAt: existing?.since, notifiedAt: first.offeredAt, testMethod: first.testMethod, purpose: first.purpose, reuseScope: first.reuseScope,
        turnId: store.findItems(sessionId, "turn", { state: "running" }, { newest: true, limit: 1 })[0]?.id };
      // Even an unversioned rerun can fail and invalidate the earlier pass.
      const saved = this.receipts(context.task.id);
      const keep = saved.filter(r => r.method !== first.testMethod || r.project !== project);
      if (keep.length !== saved.length) store.setKv(receiptKey(context.task.id), JSON.stringify(keep));
    }
    const holder = queue.find(t => t.sessionId === sessionId && t.acquired);
    if (holder) {
      const waitingCount = this.waitingCount(holder, queue);
      // The previous holder may have been invalidated in this very request, before reconciliation.
      const interrupted = rows.some(t => t.acquired && t.project === project && t.attemptId !== holder.attemptId);
      const recovery: string[] = JSON.parse(store.getKv(RECOVERY)?.value ?? "[]");
      const resource = editorResourceId(project);
      if (action === "confirm") {
        if (!recovery.includes(resource) || !holder.attemptId || options.inspectionId !== holder.attemptId) {
          throw new HostError("conflict", "现场核对编号已失效，请重新查询本轮状态。");
        }
        const pending = recovery.filter(id => id !== resource);
        if (pending.length) store.setKv(RECOVERY, JSON.stringify(pending));
        else store.deleteKv(RECOVERY);
        return { state: "acquired", project, inspectionOnly: false, note: "现场已确认。再次 acquire 获取本轮测试脚本。" };
      }
      if (interrupted || recovery.includes(resource)) {
        if (action === "result" || action === "retest") throw new HostError("conflict", "请先核对上次异常交还的现场。");
        this.reconcile(rows, queue);
        return { state: "acquired", project, waitingCount, inspectionOnly: true, inspectionId: holder.attemptId,
          note: "上次占用异常结束。本轮仅可只读检查工程差异、未保存场景、测试状态和弹窗，不得编译或跑测。确认安全后用 confirm 携带 inspectionId，不安全时交还并报告，不替他人清理。" };
      }
      let reported: Reminder | undefined;
      if (action === "progress") {
        if (!stage) throw new HostError("bad_request", "请用 stage 说明当前阶段。");
        if (holder.progress?.stage !== stage || holdAdvice(holder.since, holder.progress, waitingCount, now).stageRequired) {
          holder.progress = { stage, at: now };
          if (holder.since !== undefined && now - holder.since >= HOLD_REPORT_MS) {
            reported = { ticket: holder, active: false, message: `编辑器已占用 ${Math.floor((now - holder.since) / 60_000)} 分钟，当前阶段为${STAGE_LABEL[stage]}。另有 ${waitingCount} 张卡等待。` };
          }
        }
      }
      const hold = holdAdvice(holder.since, holder.progress, waitingCount, now);
      if (action === "result") {
        if (!outcome) throw new HostError("bad_request", "请填写本次实测结果。");
        if (!holder.testMethod && (outcome === "passed" || outcome === "retryable")) throw new HostError("bad_request", "仅编译或核查不能记作测试通过或复测。请交还后携带 EditMode 用例重新申请。");
        const check = holder.check;
        if (outcome === "passed" && holder.reuseScope && (!holder.run || options.runId !== holder.run.id || testMethod !== holder.testMethod)) {
          throw new HostError("conflict", "请使用本次 EditMode 实测脚本输出的 runId 和 testMethod 回报结果。");
        }
        if (outcome === "passed" && holder.reuseScope && options.samples &&
            (new Set(options.samples.map(s => s.input)).size < 2 || options.samples.some(s => s.expected !== s.display))) {
          throw new HostError("bad_request", "请核对两组不同输入和完整显示值。实际与预期不符应回报 failed。");
        }
        if (!check) holder.check = { resultAt: now, outcome };
        else if (check.retestAt !== undefined && check.retestResultAt === undefined) {
          check.retestResultAt = now;
          check.retestOutcome = outcome;
        } else if ((check.retestOutcome ?? check.outcome) !== outcome) {
          throw new HostError("conflict", "本次结果已记录。请保留原始结果，只有获准复测后才能回报第二次结果。");
        }
      }
      let retestGranted = false;
      if (action === "retest" && holder.check && !hold.stageRequired && checkAdvice(holder.check, waitingCount, now).canRetest) {
        holder.check.retestAt = now;
        retestGranted = true;
      }
      const taskId = context.task.id;
      if (holder.testMethod && holder.reuseScope) {
        if ((!holder.run && action === "acquire" && !holder.check && !hold.stageRequired && !hold.shouldYield) || retestGranted) {
          holder.run = { id: randomUUID(), version: this.version?.(project), context: this.context(taskId) };
        }
        if (action === "result" && outcome === "passed" && holder.run && holder.run.passed === undefined) {
          holder.run.passed = !!holder.run.version && holder.run.context === this.context(taskId) && holder.run.version === this.version?.(project);
          if (holder.run.passed) holder.run.samples = options.samples;
        }
      }
      this.reconcile(rows, queue, undefined, reported);
      const advice = checkAdvice(holder.check, waitingCount, now);
      if (!holder.testMethod && !holder.check) {
        advice.next = holder.purpose ?? "inspect";
        advice.note = "本次仅限" + (holder.purpose === "compile" ? "编译" : "短时只读核查") + "，不启动游戏或逐步探查，完成后立即恢复并交还。功能验证先准备 EditMode 用例。";
      }
      if (!holder.check && holder.progress && holder.progress.stage !== "compiling") {
        advice.next = holder.progress.stage === "blocked" ? "protect" : "finish";
        advice.note = "当前阶段为" + STAGE_LABEL[holder.progress.stage] + "。请勿重复启动，完成已有测试并取证，保护用户现场，安全后交还。";
      }
      if (hold.stageRequired || hold.shouldYield) {
        advice.canRetest = false;
        if (hold.stageRequired) {
          advice.next = "progress";
          advice.note = "已占用满 10 分钟。请用 progress 和 stage 说明当前阶段，已完成可直接回报结果并安全交还。";
        } else if (!holder.check && advice.next !== "protect") {
          advice.next = "finish";
          advice.note = "仅完成已在进行的编译或测试，保存证据并恢复现场。";
        }
        if (hold.shouldYield) advice.note += "有其他卡等待，请优先安全交还，不再开始新测试。";
      }
      return { state: "acquired", project, ...hold, ...advice, ...(action === "retest" && { retestGranted }),
        ...(holder.reuseScope && { reusableAfterRelease: !!holder.run?.passed }),
        ...(holder.testMethod && !hold.stageRequired && !hold.shouldYield && (advice.next === "run" && action === "acquire" || retestGranted) && {
          editMode: editModeCommands(project, holder.testMethod, holder.check && holder.check.resultAt + DIAGNOSIS_MS, holder.run?.id),
        }) };
    }
    this.reconcile(rows, queue);
    const position = lane.findIndex(t => t.sessionId === sessionId) + 1;
    if (!position) return { state: lane.length ? "busy" : "available", project };
    return { state: "queued", project, position, note: "仅做独立准备，避免改动共享工程触发重新编译。可结束本轮等自动唤醒，收到通知后重新 acquire，返回 acquired 前不要操作 Editor。不再需要请 cancel。" };
  }

  private ended(previous: Ticket[], rows: Ticket[], closed?: { sessionId: Id; action: "release" | "cancel" }): EditorUsage[] {
    const { store } = this.host;
    const ended: EditorUsage[] = [];
    for (const old of previous) {
      if (old.failure || rows.some(t => t.sessionId === old.sessionId && t.attemptId === old.attemptId && !t.failure)) continue;
      const taskId = old.taskId ?? store.getSession(old.sessionId)?.taskId;
      if (!taskId) continue;
      const message = old.messageId && store.getItem(old.messageId);
      const rejected = message && message.type === "user" && message.delivery === "unsent" ||
        rows.some(t => t.sessionId === old.sessionId && t.failure && !this.expired(old));
      const endReason = rejected ? "undelivered"
        : this.expired(old) ? "timeout" : closed?.sessionId === old.sessionId ? closed.action : "invalidated";
      ended.push({
        provider: this.provider, resourceId: editorResourceId(old.project), sessionId: old.sessionId, taskId,
        queuedAt: old.acquired ? old.queuedAt : old.since, offeredAt: old.notifiedAt ?? old.offeredAt,
        acquiredAt: old.acquired ? old.since : undefined, progress: old.progress, check: old.check, endedAt: Date.now(), endReason,
      });
    }
    return ended;
  }

  private reminders(rows: Ticket[]): Reminder[] {
    const reminders: Reminder[] = [];
    const now = Date.now();
    for (const t of rows) {
      if (!t.acquired) continue;
      const waiting = this.waitingCount(t, rows);
      const hold = holdAdvice(t.since, t.progress, waiting, now);
      const messages: string[] = [];
      if (hold.heldMs !== null && hold.heldMs >= HOLD_REPORT_MS && !t.holdReport) {
        t.holdWarning = t.holdReport = true;
        if (hold.stageRequired) messages.push("已占用编辑器 10 分钟。请立即用 unity_editor_slot(action=progress,stage=当前阶段) 说明进度，可填 compiling、testing、collecting、restoring 或 blocked。");
      } else if (hold.heldMs !== null && hold.heldMs >= HOLD_WARNING_MS && !t.holdWarning) {
        t.holdWarning = true;
        messages.push("已占用编辑器 5 分钟。请检查测试进度，仍在编译或测试时等它完成，分析和改代码放到交还后。");
      }
      if (hold.shouldYield && !t.yieldWarning) {
        t.yieldWarning = true;
        messages.push("已有其他卡等待。请完成正在进行的编译或测试，优先安全交还，不再启动新测试。");
      }
      if (t.check && !t.reminded && now >= t.check.resultAt + DIAGNOSIS_MS) {
        t.reminded = true;
        messages.push("收到首次实测结果已满 2 分钟。请完成正在运行的测试，勿继续现场排查。");
      }
      if (messages.length) reminders.push({ ticket: t, active: true, message: messages.join("") +
        `当前有 ${waiting} 张其他卡等待。保存证据、恢复本次改动后 release，勿强行停止或处理用户未保存的场景。` });
    }
    return reminders;
  }

  private reconcile(previous = this.tickets(), rows = this.current(previous), closed?: { sessionId: Id; action: "release" | "cancel" }, reported?: Reminder): void {
    const { store, sessions } = this.host;
    const seen = new Set(rows.filter(t => t.acquired || t.messageId).map(t => t.project)), notify: Ticket[] = [];
    for (const row of rows) {
      if (row.failure || seen.has(row.project)) continue;
      // A queued worker may still be doing unrelated work. Its two minutes to claim begin when it can receive the message.
      if (inTurn(store.getSession(row.sessionId)!.status)) continue;
      seen.add(row.project);
      row.offeredAt = Date.now();
      row.messageId = WAKE + randomUUID();
      notify.push(row);
    }
    const reminders = this.reminders(rows);
    if (reported) reminders.push(reported);
    const next = JSON.stringify(rows);
    if (next !== (store.getKv(QUEUE)?.value ?? "[]")) {
      const ended = this.ended(previous, rows, closed);
      const notices = store.transaction(() => {
        const done = closed?.action === "release" && previous.find(t => t.sessionId === closed.sessionId && t.acquired && this.eligible(t));
        if (done && done.taskId && done.run?.passed && done.testMethod && done.reuseScope && done.run.version === this.version?.(done.project)) {
          const receipt: Receipt = { project: done.project, method: done.testMethod, sessionId: done.sessionId, assignment: done.assignment, run: done.run, scope: done.reuseScope };
          store.setKv(receiptKey(done.taskId), JSON.stringify([receipt, ...this.receipts(done.taskId)].slice(0, 16)));
        }
        const unsafe = ended.filter(t => t.acquiredAt !== undefined && t.endReason !== "release");
        if (unsafe.length) {
          const pending: string[] = JSON.parse(store.getKv(RECOVERY)?.value ?? "[]");
          store.setKv(RECOVERY, JSON.stringify([...new Set([...pending, ...unsafe.map(t => t.resourceId)])]));
        }
        if (rows.length) store.setKv(QUEUE, next);
        else store.deleteKv(QUEUE);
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
      const untilReminder = rows.map(t => nextReminder(t) - Date.now());
      this.timer = setTimeout(() => this.schedule(), Math.max(1, Math.min(15_000, ...untilOffer, ...untilReminder))).unref();
    }
    for (const old of previous) if (old.messageId && !rows.some(row => row.messageId === old.messageId)) {
      sessions.inbox.expire(old.messageId, "Unity Editor 排队已结束。");
    }
    for (const row of notify) {
      const text = "【Unity Editor 排队】已轮到本会话，请在 2 分钟内重新调用 unity_editor_slot(action=acquire) 核实。只有收到 acquired 后才可继续原授权范围的操作，结束恢复后 release。不再需要请 cancel。";
      void sessions.inbox.put(row.sessionId, text, undefined, row.messageId, { purpose: "work" }).catch(error => {
        if (!store.db.isOpen) return;
        this.host.log(`Unity Editor 排队通知未送达：${String(error)}`);
        const now = this.tickets();
        if (now.some(r => r.messageId === row.messageId)) this.reconcile(now, this.current(now).map(r =>
          r.messageId === row.messageId ? this.failed(r, "唤醒通知未送达") : r));
      });
    }
  }
}
