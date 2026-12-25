import { assignmentOf, recordDispatch } from "../../store/task-dispatch-route.js";
import { PendingWork } from "../../core/lifecycle.js";
import type { Id, RecoveryIssue, RecoveryRecord, RecoverySnapshot, Session, SessionItem, Task, TaskResult } from "@amo-studio/protocol";
import type { FeatureHost } from "../../core/feature.js";
import { HostError, sessionMoving } from "../../core/shared.js";
import { newId } from "../../store/store.js";
import type { CommandWatch } from "./service.js";

const KEY = "orchestration.recoveryCenter";
const TRANSIENT = /\b(?:ECONNRESET|EAI_AGAIN|ETIMEDOUT|ECONNREFUSED|ENETUNREACH|EPIPE|UND_ERR_SOCKET)\b|stream disconnected|connection (?:closed|reset|lost)|socket hang up|network (?:error|timeout)|(?:http|status)(?: code)?[ :]+50[234]\b|网络连接中断|连接超时/i;
const MAX_HISTORY = 100;
type Receipt = { issueId: Id; messageId: Id; attempts: number; ignored: boolean; at: string };
type State = { enabledSince: string | null; history: RecoveryRecord[]; receipts: Record<string, Receipt> };
type Source = {
  owner(taskId: Id, allowPaused: boolean): Session | undefined;
  latest(taskId: Id): TaskResult | undefined;
  watches(): CommandWatch[];
  cancel(id: Id): void;
};
type Candidate = RecoveryIssue & { purpose: "notification" | "work"; attempts: number };
const keyOf = (row: Pick<RecoveryIssue, "sessionId" | "kind">) => row.sessionId + (row.kind === "review" ? "/review" : "/turn");
const label = (s: string) => s.replace(/\s+/g, " ").slice(0, 240);

/** Recheck local main sessions, never replay a person's prompt or switch checkout, model or holder. */
export class TaskRecoveryCenter {
  private running = false;
  private stopped = false;
  private readonly operations = new PendingWork();
  private timer?: ReturnType<typeof setTimeout>;
  constructor(private host: FeatureHost<"sessions">, private source: Source) {}
  private get store() { return this.host.store; }
  private get inbox() { return this.host.sessions.inbox; }
  private read(): State {
    return JSON.parse(this.store.cachedKv(KEY)?.value ?? '{"enabledSince":null,"history":[],"receipts":{}}');
  }
  private save(state: State) {
    this.store.setKv(KEY, JSON.stringify(state));
  }
  private record(row: RecoveryRecord, attempts: number) {
    const state = this.read();
    state.history = [row, ...state.history].slice(0, MAX_HISTORY);
    if (row.kind !== "command") state.receipts[keyOf(row)] =
      { issueId: row.issueId, messageId: row.id, attempts, ignored: row.outcome === "ignored", at: row.at };
    this.save(state);
  }
  purge(tasks: Id[], sessions: Id[]) {
    const state = this.read();
    state.history = state.history.filter(h => !tasks.includes(h.taskId) && !sessions.includes(h.sessionId));
    for (const key of Object.keys(state.receipts)) if (sessions.includes(key.split("/")[0]!)) delete state.receipts[key];
    this.save(state);
  }
  /** The inbox owns delivery status even across restarts. A lost receipt must never cause a second send. */
  private project(row: RecoveryRecord): RecoveryRecord {
    if (row.outcome !== "sending" && row.outcome !== "queued") return row;
    const item = this.store.getItem(row.id);
    if (item?.type !== "user") return { ...row, outcome: "unknown", detail: "尚无送达回执，请核对原会话。" };
    if (item.delivery === "unsent" || item.delivery === "expired") return { ...row, outcome: "failed", detail: label(item.deliveryReason || "消息未送达，请在原会话核对。") };
    if (item.delivery === "held" || item.delivery === "waiting") return { ...row, outcome: "queued", detail: "已进入原会话的消息队列。" };
    return { ...row, outcome: "sent", detail: row.kind === "review" || row.kind === "command" ? "复查提醒已送达主控，验收结果请看原任务。" : "继续请求已送达，执行结果请看原会话。" };
  }
  commandNotified(watch: CommandWatch) {
    this.record({ id: watch.id, issueId: watch.id, sessionId: watch.sessionId, taskId: watch.managerId, kind: "command",
      automatic: true, at: new Date().toISOString(), outcome: "sending", detail: "检测到命令成功，正在通知主控。" }, 0);
  }
  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    return this.operations.drain();
  }
  start() {
    if (this.stopped || !this.read().enabledSince || this.timer) return;
    const tick = async () => {
      if (!this.store.db.isOpen) return;
      try { await this.tick(); }
      catch (error) { this.host.log("[任务恢复] " + String(error)); }
      finally {
        this.timer = undefined;
        if (!this.stopped && this.store.db.isOpen && this.read().enabledSince) {
          this.timer = setTimeout(tick, 30_000);
          this.timer.unref?.();
        }
      }
    };
    this.timer = setTimeout(tick, 15_000);
    this.timer.unref?.();
  }
  tick() {
    if (this.stopped) return Promise.resolve();
    return this.operations.track(() => this.sweep());
  }
  private async sweep() {
    if (this.running || !this.read().enabledSince) return;
    this.running = true;
    try {
      // One at a time so a restart cannot turn a provider outage into a burst of requests.
      const due = this.candidates().find(i => i.automaticAt && Date.parse(i.automaticAt) <= Date.now());
      if (due) await this.dispatch(due, true);
    } finally { this.running = false; }
  }
  private newest<K extends SessionItem["type"]>(sessionId: Id, kind: K) {
    return this.store.findItems(sessionId, kind, {}, { newest: true, limit: 1 })[0] as Extract<SessionItem, { type: K }> | undefined;
  }

  private candidates(): Candidate[] {
    const state = this.read(), tasks = this.store.listTasks().filter(t => !t.archivedAt && !t.remote && (t.column === "doing" || t.column === "review"));
    const byId = new Map(tasks.map(t => [t.id, t]));
    const children = new Map<Id, Task[]>(), sessions = new Map<Id, Session[]>();
    for (const t of tasks) if (t.managerTaskId && t.column === "review") {
      const group = children.get(t.managerTaskId) ?? [];
      group.push(t);
      children.set(t.managerTaskId, group);
    }
    for (const s of this.store.sessionsForTasks([...byId.keys()])) if (s.taskId) {
      const group = sessions.get(s.taskId) ?? [];
      group.push(s);
      sessions.set(s.taskId, group);
    }
    const watches = this.source.watches();
    const questions = new Set(this.store.listDecisions({ state: "open" }).flatMap(d => [d.taskId, d.routedToTaskId]));
    const rows: Candidate[] = [];
    for (const task of tasks) {
      if (task.botId || task.holderBot || task.holderSwitch || task.commissionedWork || task.column !== "doing") continue;
      const group = sessions.get(task.id) ?? [];
      if (group.some(sessionMoving)) continue;
      const pending = watches.filter(w => w.managerId === task.id);
      const reviews = children.get(task.id) ?? [];
      if (!pending.length && !reviews.length && !group.some(s => s.status === "error" || s.status === "interrupted" || this.inbox.isPaused(s.id))) continue;
      const session = task.lead || task.managerTaskId ? this.source.owner(task.id, true) :
        group.find(s => s.kind === "main" && !s.parentId && !s.startedBy);
      if (!session || session.archivedAt || session.botLeadTerm || session.botConversation || session.writer !== "workbench" ||
          session.runtime === "remote" || session.workspaceId !== task.workspaceId || session.pendingHandoff) continue;
      const sessionId = session.id, taskId = task.id;
      if (this.store.getWorkspace(task.workspaceId)?.archivedAt || task.topicId && this.store.getTopic(task.topicId)?.archivedAt) continue;
      const stopped = this.inbox.isPaused(sessionId);
      const since = session.endedAt ?? session.updatedAt;
      const last = this.newest(sessionId, "user");
      const guard = () => {
        if (stopped) return this.inbox.systemPauseReason(sessionId) ?? "你已停止该会话，请在原会话中继续。";
        if (!session.runtimeRef) return "原会话尚未建立，请先核对首条消息是否送达。";
        if (task.lead && this.source.owner(taskId, false)?.id !== sessionId) return "主控已暂停或负责人已变化。";
        if (questions.has(taskId)) return "有待回答的问题，请先在任务里处理。";
        if (session.goal && session.goal.status !== "complete") return "该会话有独立的目标运行状态，请在原会话核对。";
        if (last?.delivery && last.delivery !== "expired" || this.inbox.held(sessionId).length) return "有消息尚未送达，请先核对原会话。";
        if (this.host.sessions.startingTaskSession(taskId) || !this.inbox.canAutoDispatch(sessionId)) return "原会话暂不可用，请检查任务权限或切换状态。";
        const seen = new Set([taskId]);
        for (let parent = task.managerTaskId; parent;) {
          const manager = byId.get(parent);
          if (!manager || seen.has(parent) || manager.archivedAt || manager.column !== "doing" || manager.remote) return "上级任务不在执行中。";
          seen.add(parent);
          const owner = this.source.owner(parent, false);
          if (!owner || this.inbox.isPaused(owner.id)) return "上级主控已暂停或不可用。";
          parent = manager.managerTaskId;
        }
        return undefined;
      };
      const blocked = guard();
      const base = { sessionId, taskId, since, blocked, attempts: 0, purpose: "notification" as const };
      if (stopped) {
        rows.push({ ...base, id: "stopped/" + sessionId, kind: "stopped", detail: blocked! });
        continue;
      }
      const turn = this.newest(sessionId, "turn");
      if (turn?.state === "running") continue;
      if (session.status === "error" || session.status === "interrupted") {
        const restart = turn?.state === "interrupted" && turn.interruptedByRestart;
        const failure = this.newest(sessionId, "error");
        const error = turn?.error || (failure && (!turn || failure.seq > turn.seq) ? failure.message : "");
        const network = turn?.state === "failed" && TRANSIENT.test(error) && !/401|403|429|quota|authenticat|额度|限流|证书|取消|aborted/i.test(error);
        const kind = restart ? "restart" : network ? "network" : "error";
        const purpose = turn?.messagePurpose ?? last?.messagePurpose ?? "work";
        const detail = restart ? "重启时上一轮被中断。" : label(error) || "未确认中断原因，请查看原会话。";
        const row: Candidate = { ...base, id: sessionId + "/" + (turn?.id ?? since), kind, detail,
          purpose: purpose === "work" || purpose === "reopen" ? "work" : "notification" };
        const previous = state.receipts[keyOf(row)];
        if (previous && last?.id === previous.messageId) row.attempts = previous.attempts;
        if (!turn || !last || last.seq > turn.seq || last.delivery === "expired" || turn.state === "completed") row.blocked ??= "无法确认上一轮消息的执行状态，请在原会话核对。";
        if (kind === "error") row.manualReason = "请先检查错误，确认可以继续。";
        else if (row.attempts >= 2) row.manualReason = "已连续自动尝试两次，请检查连接后手动继续。";
        rows.push(row);
        continue;
      }
      if (!task.lead) continue;
      for (const w of pending) {
        const child = byId.get(w.workerId);
        if (w.sessionId !== sessionId || !child || child.archivedAt || child.column === "done" || child.managerTaskId !== taskId || child.workspaceId !== w.workspaceId) continue;
        rows.push({ ...base, kind: "command", id: w.id, since: w.after, detail: label(w.reason), relatedTaskIds: [w.workerId] });
      }
      const childrenToCheck = reviews.filter(t => !pending.some(w => w.workerId === t.id) && !sessions.get(t.id)?.some(sessionMoving));
      if (!childrenToCheck.length) continue;
      const submitted = childrenToCheck.map(t => this.source.latest(t.id));
      const current = submitted.every(r => r?.state === "submitted" && r.managerTaskId === taskId);
      const entered = childrenToCheck.map(t => t.reviewEnteredAt ?? t.updatedAt).sort().at(-1)!;
      const id = sessionId + "/review/" + childrenToCheck.map((t, i) => submitted[i]?.id ?? t.id + "-" + t.reviewEnteredAt).sort().join(",");
      const lastHuman = current && this.store.findItems(sessionId, "user", { fromPerson: true }, { newest: true, limit: 1 })[0];
      const manualReason = !current ? "部分卡没有待验收的正式交付，请主控核对。" :
        lastHuman && lastHuman.createdAt >= entered ? "交付后你已发出新指示。" :
        childrenToCheck.some(t => sessions.get(t.id)?.some(s => this.inbox.isPaused(s.id))) ? "下级会话已暂停，需人工复查。" : undefined;
      rows.push({ ...base, id, kind: "review", since: entered, manualReason, relatedTaskIds: childrenToCheck.map(t => t.id),
        detail: "主控空闲，" + childrenToCheck.length + " 张直属卡仍在待审阅。" });
    }
    for (const row of rows) {
      const receipt = row.kind === "command" ? undefined : state.receipts[keyOf(row)];
      if (receipt && (receipt.issueId === row.id || row.kind === "review" && receipt.at >= row.since)) {
        if (receipt.ignored) row.ignored = true;
        else row.blocked ??= "本次已尝试恢复，请查看记录和原会话。";
      }
      if (row.blocked || row.ignored || row.manualReason || row.kind === "command" || !state.enabledSince) continue;
      if (row.since <= state.enabledSince) { row.manualReason = "开启前的异常仅可手动处理。"; continue; }
      const ended = this.store.getSession(row.sessionId)?.endedAt ?? row.since;
      const delay = row.kind === "review" ? 300_000 : row.attempts ? 180_000 : 60_000;
      row.automaticAt = new Date(Math.max(Date.parse(row.since), Date.parse(ended)) + delay).toISOString();
    }
    return rows.sort((a, b) => b.since.localeCompare(a.since));
  }

  snapshot(): RecoverySnapshot {
    const state = this.read();
    return { enabledSince: state.enabledSince, checkedAt: new Date().toISOString(),
      issues: this.candidates().map(({ purpose, attempts, ...row }) => row), history: state.history.map(row => this.project(row)) };
  }
  act(body: Record<string, unknown>) {
    if (this.stopped) return Promise.reject(new HostError("conflict", "工作台正在关闭。"));
    return this.operations.track(() => this.perform(body));
  }
  private async perform(body: Record<string, unknown>) {
    if (body.action === "configure" && typeof body.enabled === "boolean") {
      const state = this.read();
      state.enabledSince = body.enabled ? state.enabledSince ?? new Date().toISOString() : null;
      this.save(state);
      if (body.enabled) this.start();
    } else if ((body.action === "recover" || body.action === "ignore") && typeof body.issueId === "string") {
      const row = this.candidates().find(r => r.id === body.issueId);
      if (!row || row.blocked || row.ignored) throw new HostError("conflict", row?.blocked ?? "任务状态已变化，请刷新后再试。");
      if (body.action === "recover") await this.dispatch(row, false);
      else {
        if (row.kind === "command") this.source.cancel(row.id);
        this.record({ id: newId("i"), issueId: row.id, sessionId: row.sessionId, taskId: row.taskId, kind: row.kind, at: new Date().toISOString(),
          automatic: false, outcome: "ignored", detail: row.kind === "command" ? "已取消等待命令恢复。" : "已忽略本次异常。" }, row.attempts);
      }
    } else throw new HostError("bad_request", "恢复操作或参数无效。");
    return this.snapshot();
  }
  private async dispatch(row: Candidate, automatic: boolean) {
    const { sessionId, taskId, kind } = row;
    const record: RecoveryRecord = { id: newId("i"), issueId: row.id, sessionId, taskId, kind, automatic,
      at: new Date().toISOString(), outcome: "sending", detail: "正在投递到原会话。" };
    // Claim synchronously before the first await. A crash with an uncertain receipt requires manual inspection.
    this.host.transaction(() => {
      if (kind === "command") this.source.cancel(row.id);
      this.record(record, row.attempts + 1);
      if (row.purpose === "work" && assignmentOf(this.store, taskId))
        recordDispatch(this.store, taskId, { id: record.id, kind: "retry", sessionId, at: record.at, attempt: row.attempts + 1 });
    });
    const text = kind === "review" || kind === "command"
      ? "【任务恢复中心】请用 task_workflow 核对直属卡、用户最新指示和当前工作树。检查阻塞和待验收项，按原授权继续处理。未确认环境恢复，不得自动通过验收或重复派工。"
      : "【任务恢复中心】上一轮未正常结束。先核对用户最新指示、已执行的操作、当前工作树和权限。若任务仍需继续，从已确认的进度继续原请求。不要重复提交、发送或执行结果不明的操作。如果用户要求暂停或任务已经完成，请停止。";
    try {
      await this.inbox.put(sessionId, text, undefined, record.id, { purpose: row.purpose });
    } catch (error) {
      const state = this.read(), saved = state.history.find(r => r.id === record.id);
      if (saved) {
        saved.outcome = "failed";
        saved.detail = label(error instanceof Error ? error.message : String(error));
        this.save(state);
      }
    }
  }
}
