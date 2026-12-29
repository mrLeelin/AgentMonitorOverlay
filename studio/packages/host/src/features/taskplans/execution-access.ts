import { EXECUTION_LABELS, executionModeRank, executionPermissionId, inTurn, managementRoot, type CardModeControl, type ExecutionBatch, type ExecutionCard, type ExecutionChange, type Id, type Session, type Task, type TaskExecutionMode } from "@amo-studio/protocol";
import type { FeatureHost } from "../../core/feature.js";
import { HostError, sessionMoving } from "../../core/shared.js";
import { cardModeCeiling, restrictCardWrites, taskExecutionView, canReauthorizeCard, futureRevoked, rawExecutionGrant, currentTightenEpoch, effectiveTaskExecution, executionDigest, executionGrant, executionScope, isExecutionMode, isTaskEffectivelyReadOnly, pendingExecutionCommand, projectExecutionRule, relayExecutionStamp, saveExecutionGrant, type ExecutionGrant, type WriteMode } from "../../store/execution-policy.js";
import { isManagedPeer, taskExecutionNetworkAccess, taskExecutionPermission } from "../../store/task-execution-permission.js";
import { assertProjectAssignment, assignmentPermission, taskExecutor } from "../botdata/data.js";

type Host = FeatureHost<"tasks">;
type Snapshot = { id: Id; grant?: ExecutionGrant; permission: string };
type Change = { rows: Snapshot[]; tree?: { grant?: ExecutionGrant }; expected: string; summary: string; undo?: true; reason?: string };
type Receipt = { at: string; summary: string; revert?: Change };
type Batch = { pending?: Change; last?: Receipt; notice?: string; history?: ExecutionBatch["history"] };
type Target = { card: ExecutionCard; task: Task; sessions: Session[]; profileId?: string; scope?: string; grant?: ExecutionGrant };
type View = { root: Task; targets: Target[]; store: Batch; tree?: ExecutionGrant; revision: string };
const batchKey = (id: Id) => `execution.batch:${id}`;
const nextCardPrefix = "execution.next-card:";
type NextCard = { sessionId: Id; mode: TaskExecutionMode; scope: string };
export const executionWaitKey = (id: Id) => "execution.wait:" + id;
const conflict = (message: string) => new HostError("conflict", message);
const invalid = (message: string) => new HostError("bad_request", message);
const sourceText = { project: "项目设置", default: "全局默认", tree: "本次任务", person: "单独设置", batch: "批量调整" };
const scopeChanged = "任务归属、会话或授权已变化，未调整权限。请重新核对。";

/** A change concerns the whole selected set, never a partially applied list. The desktop
 * receives a revision, not a reusable grant. No agent tool can submit these changes. */
export class ExecutionAccess {
  private readonly nextCards = new Set<Id>();
  private checkingCards = false;
  private readonly waiting = new Set<Id>();
  private scheduled?: NodeJS.Immediate;
  constructor(private readonly host: Host, private readonly queue: {
    profile(id: Id): Id | undefined;
    starting(id: Id): boolean;
    update(id: Id, permission: string): void;
  }) {}

  cardControl(s: Session): CardModeControl | undefined {
    return this.cardChoice(s)?.control;
  }

  private cardChoice(s: Session) {
    const { store, tasks, runtime } = this.host;
    if (!s.taskId || s.kind !== "main" || s.parentId || s.startedBy || s.holderRetired || s.archivedAt ||
        s.status === "completed" || s.writer !== "workbench" || s.pendingHandoff || s.runtime === "remote") return;
    const task = store.getTask(s.taskId);
    const owner = task && executionScope(store, task);
    if (!task || task.lead || !task.managerTaskId || task.holderSwitch || task.column === "done" ||
        task.workspaceId !== s.workspaceId || taskExecutionPermission(store, task.id) !== "workspace-write" ||
        !owner || tasks.hasStartingSession(task.id) || this.queue.starting(task.id) ||
        store.getKv(executionWaitKey(task.id))) return;
    const ceiling = cardModeCeiling(store, task);
    if (ceiling === "read-only") return;
    const holder = taskExecutor(store, task.id);
    if (holder && (holder.profileId !== s.profileId || holder.assignment?.mode !== "project")) return;
    const sessions = store.listSessions({ taskId: task.id }).filter(x => !x.archivedAt && !x.holderRetired);
    if (sessions.some(x => x.writer !== "workbench" || x.pendingHandoff || x.goal?.status === "active" || x.wake?.loop || x.wake?.limit ||
        (!x.startedBy && x.kind !== "sub" && (x.runtime !== s.runtime || x.profileId !== s.profileId || x.workspaceId !== task.workspaceId)))) return;
    if (holder) {
      try { assignmentPermission(store, task.id); } catch { return; }
    }
    const modes = (["read-only", "standard", "full"] as const).filter(mode =>
      executionModeRank(mode) <= executionModeRank(ceiling) && !!executionPermissionId(mode, s.runtime));
    if (modes.length < 2) return;
    const view = taskExecutionView(store, task.id);
    if (view.tightening || !view.revision || view.inFlight.some(x => x.taskId !== task.id)) return;
    const deferred = sessions.some(x => (inTurn(x.status) && !runtime.betweenTurns?.(x.id)) || pendingExecutionCommand(store, x.id) || runtime.hasPendingDispatch?.(x.id));
    // The turn, approval and background command ids change while waiting. Bind the
    // choice to the actual authorization and participating threads instead.
    const scope = executionDigest([owner, relayExecutionStamp(store, task.id), s.id, modes, holder?.assignment,
      sessions.map(x => [x.id, x.runtimeRef, x.profileId, x.runtime, x.cwd, x.options.permission, x.options.executionMode, x.options.executionPin])]);
    const saved = store.getKv(nextCardPrefix + task.id)?.value;
    const next: NextCard | undefined = saved && JSON.parse(saved);
    const pending = next?.scope === scope ? next.mode : undefined;
    const control: CardModeControl = { modes, revision: executionDigest([scope, view.revision, saved]), deferred, pending };
    return { control, scope };
  }

  setCardMode(s: Session, input: { mode?: unknown; revision?: unknown }) {
    const { store } = this.host;
    this.host.transaction(() => {
      const live = store.getSession(s.id);
      const choice = live && this.cardChoice(live);
      if (!live?.taskId || !choice || choice.control.revision !== input.revision) throw conflict(scopeChanged);
      const { control, scope } = choice;
      const mode = control.modes.find(m => m === input.mode);
      if (!mode) throw invalid("当前渠道或执行者不允许此权限。");
      const task = this.host.requireTask(live.taskId);
      if (control.deferred) {
        // Batch waits also block approval replies. Keep a single-card choice separate
        // so that the current turn can finish under exactly its original grant.
        const active = isTaskEffectivelyReadOnly(store, task.id) ? "read-only" : executionGrant(store, task.id)?.mode;
        if (active === mode) {
          store.deleteKv(nextCardPrefix + task.id);
          this.nextCards.delete(task.id);
        } else {
          store.setKv(nextCardPrefix + task.id, JSON.stringify({ sessionId: live.id, mode, scope } satisfies NextCard));
          this.nextCards.add(task.id);
        }
        this.host.publish({ type: "task.upserted", task: store.updateTask(task.id, {}) });
        return;
      }
      if (mode === "read-only") {
        restrictCardWrites(store, task);
      } else {
        const permission = executionPermissionId(mode, live.runtime)!;
        const holder = taskExecutor(store, task.id);
        const override = holder?.options.executionMode === "standard" && mode === "full";
        if (holder) assertProjectAssignment(holder, override ? "standard" : mode);
        saveExecutionGrant(store, task, { source: "person", runtime: live.runtime, profileId: live.profileId, mode, ...(override ? { overrideBotDefault: true } : {}) });
        if (holder) assignmentPermission(store, task.id);
        this.queue.update(task.id, permission);
        for (const thread of store.listSessions({ taskId: task.id })) {
          if (thread.archivedAt || thread.holderRetired || thread.startedBy || thread.kind === "sub" ||
              thread.options.permission === "read-only" || thread.options.permission === "plan") continue;
          const options = { ...thread.options, permission, executionMode: mode };
          this.host.publish({ type: "session.upserted", session: store.updateSession(thread.id, { options }) });
        }
      }
      store.deleteKv(nextCardPrefix + task.id);
      this.nextCards.delete(task.id);
      this.host.publish({ type: "task.upserted", task: store.updateTask(task.id, {}) });
    });
  }

  private applyNextCard(id: Id) {
    const { store } = this.host;
    const saved = store.getKv(nextCardPrefix + id)?.value;
    if (!saved) { this.nextCards.delete(id); return; }
    const next = JSON.parse(saved) as NextCard;
    const session = store.getSession(next.sessionId);
    const choice = session?.taskId === id && this.cardChoice(session);
    if (session && choice && choice.scope === next.scope && choice.control.modes.includes(next.mode)) {
      if (choice.control.deferred) return;
      try {
        this.setCardMode(session, { mode: next.mode, revision: choice.control.revision });
        return;
      } catch (error) {
        if (!(error instanceof HostError)) throw error;
      }
    }
    this.nextCards.delete(id);
    store.deleteKv(nextCardPrefix + id);
    const task = store.getTask(id);
    if (task) this.host.publish({ type: "task.upserted", task });
  }

  checkNextCard(id: Id, sessionId?: Id) {
    if (!this.nextCards.has(id)) return;
    const session = sessionId && this.host.store.getSession(sessionId);
    if (session && inTurn(session.status) && !this.host.runtime.betweenTurns?.(session.id)) return;
    this.applyNextCard(id);
    if (this.nextCards.has(id)) throw conflict("本卡权限将在当前回合和后台命令结束后生效，请稍后再开始。");
  }

  private scheduleCards() {
    if (this.checkingCards || !this.nextCards.size) return;
    this.checkingCards = true;
    queueMicrotask(() => {
      this.checkingCards = false;
      if (this.host.stopping || !this.host.store.db.isOpen) return;
      for (const id of this.nextCards) this.applyNextCard(id);
    });
  }

  private target(task: Task): Target {
    const { store, tasks, runtime } = this.host;
    // A fork can keep running independently of its parent. Never elevate a read-only
    // helper or a fork inheriting the helper's read-only options.
    const live = store.listSessions({ taskId: task.id }).filter(s => !s.archivedAt && !s.holderRetired);
    const sessions = live.filter(s => s.kind !== "sub" && !isManagedPeer(store, s) && s.options.permission !== "read-only" && s.options.permission !== "plan");
    const grant = executionGrant(store, task.id);
    const holder = taskExecutor(store, task.id);
    const scope = executionScope(store, task);
    const profileId = this.queue.profile(task.id) ?? sessions[0]?.profileId ?? holder?.profileId;
    const assigned = holder?.assignment?.permission;
    const canRestore = canReauthorizeCard(store, task);
    const held = !grant && isTaskEffectivelyReadOnly(store, task.id);
    const previous = held && rawExecutionGrant(store, task.id);
    let holderProblem: string | undefined;
    if (holder) {
      if ((!grant && !canRestore) || holder.assignment?.mode !== "project") holderProblem = "按机器人接单授权执行，请在机器人设置中核对";
      else if (!canRestore) try { assignmentPermission(store, task.id); }
      catch { holderProblem = "机器人授权已变化，请重新核对持卡人"; }
    }
    const readOnly = taskExecutionPermission(store, task.id) === "read-only" || assigned === "read-only";
    const mode = readOnly || held ? "read-only" : grant?.mode ?? (assigned === "full-auto" ? "full" : "limited");
    const busy = tasks.hasStartingSession(task.id) || this.queue.starting(task.id) || live.some(s =>
      sessionMoving(s) || pendingExecutionCommand(store, s.id) || !!runtime.hasPendingDispatch?.(s.id));
    const blocked = readOnly ? "只读审核不能改为开发卡" :
      held && !canRestore ? "当前任务或上级任务生效为只读，请先在任务执行权限中调整" :
      !scope || task.lead || taskExecutionPermission(store, task.id) !== "workspace-write" ? "仅支持本人本地派出的可写卡" :
      task.holderSwitch ? "请先完成交接" :
      holderProblem ? holderProblem :
      !store.getKv(executionWaitKey(task.id)) && live.some(s => s.status === "awaiting-approval" || s.status === "awaiting-answer") ? "请先处理本轮审批或提问" :
      !profileId || !this.host.profiles.some(p => p.id === profileId && p.runtime === "codex" && !p.unavailable) ||
        sessions.some(s => s.runtime !== "codex" || s.profileId !== profileId || s.workspaceId !== task.workspaceId || s.pendingHandoff) ? "需要使用同一 Codex 渠道" :
      sessions.some(s => s.writer !== "workbench" || s.goal?.status === "active" || s.wake?.loop || s.wake?.limit) ? "请先收回终端并暂停自动续跑" : undefined;
    const card: ExecutionCard = { id: task.id, title: task.title, mode, source: held ? "写入授权已撤回" : grant ? holder && grant.source === "default" ? "机器人设置" : sourceText[grant.source] : holder ? "机器人接单" : "原派工",
      ...(holder ? { holder: holder.bot, ceiling: holder.options.executionMode } : {}),
      network: mode === "full" || (!readOnly && taskExecutionNetworkAccess(store, task.id)), sandboxNetwork: taskExecutionNetworkAccess(store, task.id),
      fixed: grant?.source === "person" || !!previous && previous.source === "person", busy, ...(blocked ? { blocked } : {}) };
    return { card, task, profileId, sessions, scope, grant };
  }

  private read(id: Id): View {
    const { store } = this.host;
    const tasks = store.listTasks(), task = this.host.requireTask(id);
    const byId = new Map(tasks.map(t => [t.id, t]));
    const lookup = (taskId: Id) => byId.get(taskId);
    const root = managementRoot(lookup, id);
    if (!root?.lead || !executionScope(store, root) || task.archivedAt || task.remote || root.workspaceId !== task.workspaceId) {
      throw new HostError("read_only", "这个任务不属于可调整执行权限的本地任务。");
    }
    const targets = tasks.filter(t => !t.lead && !t.archivedAt && !t.remote && t.column !== "done" && t.workspaceId === root.workspaceId &&
      t.managerTaskId && managementRoot(lookup, t.id)?.id === root.id).map(t => this.target(t));
    const batch: Batch = JSON.parse(store.getKv(batchKey(root.id))?.value ?? "{}");
    const tree = executionGrant(store, root.id, true);
    const view = { root, targets, tree, store: batch, revision: "" };
    view.revision = executionDigest([this.fingerprint(view, targets.map(t => t.card.id)), projectExecutionRule(store, root.workspaceId), batch]);
    return view;
  }

  private fingerprint(view: View, ids: Id[], undo = false, restoresProject = false) {
    // 2026-12-28: Always pin the latest project rule, tighten epoch, and task effective policy so a queued batch can never bypass a switch to read-only.
    return executionDigest([
      executionScope(this.host.store, view.root),
      view.tree, futureRevoked(this.host.store, view.root.id),
      projectExecutionRule(this.host.store, view.root.workspaceId),
      currentTightenEpoch(this.host.store, view.root.workspaceId),
      effectiveTaskExecution(this.host.store, view.root.id),
      restoresProject,
      ids.map(id => {
        const t = view.targets.find(c => c.card.id === id);
        return t && [id, t.scope, t.grant, t.profileId, t.card.mode, t.card.network, t.card.sandboxNetwork, t.card.ceiling, t.task.holderGeneration,
          !undo && t.sessions.map(s => [s.id, s.runtimeRef, s.cwd, s.options.permission])];
      }),
    ]);
  }

  view(id: Id): ExecutionBatch {
    const v = this.read(id), { pending, last } = v.store;
    const root = v.root.id === id;
    const cards = v.targets.filter(({ task }) => root || task.id === id).map(({ card }) => {
      const row = pending?.rows.find(t => t.id === card.id);
      return row ? { ...card, pending: row.grant?.mode ?? "limited" as const } : card;
    });
    return { scopeId: v.root.id, revision: v.revision, cards, future: v.tree?.mode, futureRevoked: futureRevoked(this.host.store, v.root.id), project: projectExecutionRule(this.host.store, v.root.workspaceId)?.mode,
      notice: root ? v.store.notice : undefined, history: root ? v.store.history : undefined,
      ...(pending ? { pending: { ids: pending.rows.map(r => r.id), summary: pending.summary, reason: pending.reason,
        rootOnly: !root && !this.onlyCard(pending, id) } } : {}),
      ...(last && (root || this.onlyCard(last.revert, id)) ? { last: { at: last.at, summary: last.summary,
        canUndo: !pending && !!last.revert && last.revert.expected === this.fingerprint(v, last.revert.rows.map(r => r.id), true, !!last.revert.tree && !last.revert.tree.grant),
        restore: last.revert?.rows.map(r => ({ id: r.id, mode: r.grant?.mode ?? "limited" })) ?? [],
        ...(last.revert?.tree ? { future: last.revert.tree.grant?.mode ?? null } : {}) } } : {}) };
  }

  private onlyCard(change: Change | undefined, id: Id) {
    return !!change && !change.tree && change.rows.length === 1 && change.rows[0]!.id === id;
  }

  change(id: Id, input: ExecutionChange): ExecutionBatch {
    const v = this.read(id);
    if (!input || input.revision !== v.revision) throw conflict(scopeChanged);
    if (id !== v.root.id) {
      const single = input.action === "apply" ? !input.future && input.ids?.length === 1 && input.ids[0] === id :
        input.action === "cancel" ? this.onlyCard(v.store.pending, id) : input.action === "undo" && this.onlyCard(v.store.last?.revert, id);
      if (!single) throw invalid("此处只调整本卡。批量调整请从总主控打开。");
    }
    if (input.action === "cancel" && v.store.pending) {
      this.cancel(v.root.id, v.store.pending, "已取消整批待生效修改，原卡和后续派工规则均未变更。");
    } else {
      if (v.store.pending) throw conflict("有一批权限调整尚未生效，请先等待或取消。");
      let change: Change;
      if (input.action === "undo" && v.store.last?.revert) change = v.store.last.revert;
      else if (input.action === "clearFuture" && v.tree) change = {
        expected: this.fingerprint(v, [], false, true), rows: [], tree: {}, summary: "后续派工恢复执行者默认权限",
      };
      else if (input.action === "apply") {
        if (!isExecutionMode(input.mode) || input.mode === "read-only" || !Array.isArray(input.ids) || input.ids.length > 200 ||
            new Set(input.ids).size !== input.ids.length || (!input.ids.length && input.future !== true)) throw invalid("请检查要调整的执行卡和权限。");
        const mode: WriteMode = input.mode;
        const rows: Snapshot[] = [];
        for (const taskId of input.ids) {
          const t = v.targets.find(target => target.task.id === taskId);
          if (!t || t.card.blocked) throw invalid(t?.card.blocked ?? "请选择本任务的可写执行卡。");
          if (t.card.fixed && (input.ids.length !== 1 || input.replaceFixed !== true || input.future)) throw invalid("固定卡只能单独修改。");
          if (t.card.mode === mode && input.ids.length > 1) continue;
          rows.push({ id: taskId, grant: { mode, source: input.ids.length === 1 ? "person" : "batch", scope: t.scope!, profileId: t.profileId }, permission: executionPermissionId(mode, "codex")! });
        }
        if (!rows.length && !input.future) throw invalid("所选卡片已是这个权限。");
        change = { rows, expected: this.fingerprint(v, rows.map(r => r.id)), ...(input.future === true ? { tree: { grant: { mode, source: "tree", scope: executionScope(this.host.store, v.root)! } } } : {}),
          summary: [rows.length ? rows.length + " 张执行卡" : "", input.future === true ? "本任务后续开发卡" : ""].filter(Boolean).join("与") + "调整为" + EXECUTION_LABELS[mode] };
      } else throw invalid("没有对应的权限变更可处理。");
      this.apply(v, change);
    }
    return this.view(id);
  }

  private remember(root: Task, batch: Batch) {
    this.host.store.setKv(batchKey(root.id), JSON.stringify(batch));
    this.host.publish({ type: "task.upserted", task: this.host.store.updateTask(root.id, {}) });
  }

  private apply(v: View, change: Change) {
    const { store } = this.host;
    if (isTaskEffectivelyReadOnly(store, v.root.id)) {
      throw conflict("任务已收紧为只读，原排队权限调整已暂停，须按最新规则重新确认。");
    }
    if (change.expected !== this.fingerprint(v, change.rows.map(r => r.id), change.undo, !!change.tree && !change.tree.grant)) throw conflict(scopeChanged);
    const targets = change.rows.map(row => {
      const t = v.targets.find(c => c.task.id === row.id);
      if (!t || t.card.blocked || (row.grant && row.grant.scope !== t.scope)) throw conflict(t?.card.blocked ?? scopeChanged);
      const holder = taskExecutor(store, t.task.id);
      if (holder && row.grant) assertProjectAssignment(holder, row.grant.mode);
      return t;
    });
    if (targets.some(t => t.card.busy)) {
      if (v.store.pending) return;
      this.host.transaction(() => {
        for (const row of change.rows) store.setKv(executionWaitKey(row.id), v.root.id);
        this.remember(v.root, { ...v.store, pending: change });
      });
      this.waiting.add(v.root.id);
      this.schedule();
      return;
    }
    this.host.transaction(() => {
      const restoringRevoked = targets.some(t => t.card.mode === "read-only") || !!change.tree && futureRevoked(store, v.root.id);
      const prior = targets.map(({ card, grant }) => ({ id: card.id, grant, permission: executionPermissionId(card.mode, "codex")! }));
      if (change.tree) saveExecutionGrant(store, v.root, change.tree.grant);
      for (const [index, target] of targets.entries()) {
        const { id, permission, grant } = change.rows[index]!;
        store.deleteKv(executionWaitKey(id));
        saveExecutionGrant(store, target.task, grant);
        this.queue.update(id, permission);
        for (const s of target.sessions) {
          const options = { ...s.options, permission };
          if (grant) options.executionMode = grant.mode;
          else delete options.executionMode;
          this.host.publish({ type: "session.upserted", session: store.updateSession(s.id, { options }) });
        }
        this.host.publish({ type: "task.upserted", task: store.updateTask(id, {}) });
      }
      const applied = this.read(v.root.id);
      const lines = targets.map((t, index) => {
        const now = applied.targets.find(row => row.card.id === change.rows[index]!.id)!.card;
        const describe = (card: ExecutionCard) => EXECUTION_LABELS[card.mode] + (card.network ? "（联网）" : "（断网）");
        return t.card.title + " · " + describe(t.card) + " → " + describe(now) + (now.fixed ? " · 已固定" : "");
      });
      if (change.tree) lines.push("后续开发卡 · " + (applied.tree ? EXECUTION_LABELS[applied.tree.mode] : "按执行者默认权限"));
      const at = new Date().toISOString();
      const history = [{ at, summary: change.summary, lines }, ...v.store.history ?? []].slice(0, 12);
      this.remember(v.root, { history, last: { at, summary: change.summary, revert: change.undo || restoringRevoked ? undefined : {
        expected: this.fingerprint(applied, prior.map(r => r.id), true, !!change.tree && !v.tree), rows: prior, ...(change.tree ? { tree: { grant: v.tree } } : {}),
        undo: true, summary: "恢复上次调整前的权限",
      } } });
    });
    this.waiting.delete(v.root.id);
  }

  private cancel(id: Id, change: Change, summary: string) {
    const { store } = this.host;
    this.host.transaction(() => {
      for (const row of change.rows) if (store.getKv(executionWaitKey(row.id))?.value === id) store.deleteKv(executionWaitKey(row.id));
      const task = store.getTask(id);
      const previous: Batch = JSON.parse(store.getKv(batchKey(id))?.value ?? "{}");
      if (task) this.remember(task, { last: previous.last, notice: summary, history: previous.history });
      else store.deleteKv(batchKey(id));
    });
    this.waiting.delete(id);
  }

  watch() {
    for (const row of this.host.store.listKv(nextCardPrefix)) this.nextCards.add(row.key.slice(nextCardPrefix.length));
    this.scheduleCards();
    for (const row of this.host.store.listKv("execution.wait:")) this.waiting.add(row.value);
    this.host.observe(e => {
      if (e.type === "session.upserted" && e.session.taskId && this.nextCards.has(e.session.taskId) ||
          e.type === "task.upserted" || e.type === "settings.updated" || e.type === "bots.changed" ||
          e.type === "item.updated" && e.item.type === "background") this.scheduleCards();
      if (e.type === "settings.updated" || e.type === "task.upserted" || e.type === "session.upserted" || (e.type === "item.updated" && e.item.type === "background")) this.schedule();
    });
    this.schedule();
  }

  /** Re-validate queued execution batches immediately after project or task rules tighten to read-only. */
  recheckPending() {
    for (const row of this.host.store.listKv("execution.wait:")) this.waiting.add(row.value);
    const store = this.host.store;
    for (const id of [...this.waiting]) {
      const pending = (JSON.parse(store.getKv(batchKey(id))?.value ?? "{}") as Batch).pending;
      if (!pending || pending.reason) continue;
      const root = store.getTask(id);
      if (!root || !root.lead || root.archivedAt || !executionScope(store, root)) {
        this.cancel(id, pending, scopeChanged);
        continue;
      }
      try {
        const v = this.read(id);
        if (!pending.undo && isTaskEffectivelyReadOnly(store, v.root.id)) {
          throw conflict("任务已收紧为只读，原排队权限调整已暂停，须按最新规则重新确认。");
        }
        if (pending.expected !== this.fingerprint(v, pending.rows.map(r => r.id), pending.undo, !!pending.tree && !pending.tree.grant)) {
          throw conflict(scopeChanged);
        }
      } catch (error) {
        const previous: Batch = JSON.parse(store.getKv(batchKey(id))!.value);
        this.remember(root, { ...previous, pending: { ...pending, reason: (error instanceof HostError ? error.message : scopeChanged) + "请取消本批后重新选择。" } });
      }
    }
  }

  private schedule() {
    if (this.scheduled || !this.waiting.size || this.host.stopping) return;
    this.scheduled = setImmediate(() => {
      this.scheduled = undefined;
      const store = this.host.store;
      if (!store.db.isOpen || this.host.stopping) return;
      for (const id of this.waiting) {
        const pending = (JSON.parse(store.getKv(batchKey(id))?.value ?? "{}") as Batch).pending;
        if (!pending) {
          for (const row of store.listKv("execution.wait:")) if (row.value === id) store.deleteKv(row.key);
          this.waiting.delete(id);
          continue;
        }
        const owner = store.getTask(id);
        if (!owner?.lead || owner.archivedAt || !executionScope(store, owner) ||
            pending.rows.some(row => managementRoot(t => store.getTask(t), row.id)?.id !== id)) {
          this.cancel(id, pending, scopeChanged);
          continue;
        }
        if (pending.reason) continue;
        try { this.apply(this.read(id), pending); }
        catch (error) {
          const root = store.getTask(id);
          if (!root || !root.lead || root.archivedAt || !executionScope(store, root)) this.cancel(id, pending, scopeChanged);
          else {
            const previous: Batch = JSON.parse(store.getKv(batchKey(id))!.value);
            this.remember(root, { ...previous, pending: { ...pending, reason: (error instanceof HostError ? error.message : scopeChanged) + "请取消本批后重新选择。" } });
          }
        }
      }
    }).unref();
  }
}
