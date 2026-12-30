import { createHash } from "node:crypto";
import type { DecisionRequest, Id, ResponsibilityAction, ResponsibilityReceipt, ResponsibilityRequest, ResponsibilitySignal, Session, SessionItem, Task } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import type { FeatureHost } from "../../core/feature.js";
import type { taskFileActions } from "../taskfiles/actions.js";
import type { Store } from "../../store/store.js";

export const revision = (scope: unknown) => createHash("sha256").update(JSON.stringify(scope)).digest("hex");
export const changed = () => new HostError("conflict", "申请已处理，或责任关系、操作范围已变化。请核对最新记录。");

/** Lead operations and asynchronous questions can outlive a turn. The title bar needs only the active session ids. */
export function responsibilitySignals(store: Store): ResponsibilitySignal[] {
  const rows = store.db.prepare(`SELECT DISTINCT s.task_id, s.id, i.type FROM items i JOIN sessions s ON s.id=i.session_id
    JOIN tasks t ON t.id=s.task_id WHERE s.archived_at IS NULL AND t.archived_at IS NULL AND t.remote IS NULL
    AND s.writer NOT IN ('archived','terminal-handoff') AND s.runtime!='remote'
    AND (i.type='approval' OR i.type='question' OR i.type='notice') AND instr(i.body,'pending')>0
    AND (CASE WHEN i.type='notice' THEN json_extract(i.body,'$.leadOperation.state') ELSE json_extract(i.body,'$.state') END)='pending'`).all();
  return rows.map(row => ({ taskId: String(row.task_id), sessionId: String(row.id), kind: row.type === "notice" ? "operation" : row.type === "question" ? "question" : "approval" }));
}

function request(item: SessionItem): ResponsibilityRequest | undefined {
  if (item.type === "approval" && item.state === "pending") return { kind: "approval", item };
  if (item.type === "question" && item.state === "pending") return { kind: "question", item };
  if (item.type === "notice" && item.leadOperation?.state === "pending") return { kind: "operation", item };
}

/** Use the original pending items as the inbox. No copy of a command, response or question goes to the model or the group. */
export function pendingRequests(store: Store, sessions: Session[], decisions: DecisionRequest[]) {
  const bySession = new Map<Id, ResponsibilityRequest[]>();
  const add = (id: Id, req: ResponsibilityRequest) => {
    let items = bySession.get(id);
    if (!items) bySession.set(id, items = []);
    items.push(req);
  };
  const live = new Map(sessions.filter(s => s.writer !== "terminal-handoff" && !s.archivedAt && !s.holderRetired && s.writer !== "archived" && s.runtime !== "remote").map(s => [s.id, s]));
  if (!live.size) return bySession;
  // Restrict by session and type before inspecting JSON. A transcript may have thousands of unrelated tool outputs.
  const rows = store.db.prepare(`SELECT id FROM items WHERE session_id IN (SELECT value FROM json_each(?))
    AND (type='approval' OR type='question' OR type='notice') AND instr(body, 'pending') > 0 AND
    (CASE WHEN type='notice' THEN json_extract(body,'$.leadOperation.state')
      ELSE json_extract(body,'$.state') END)='pending' ORDER BY seq`).all(JSON.stringify([...live.keys()]));
  const seen = new Set<string>();
  for (const row of rows) {
    const item = store.getItem(String(row.id));
    if (!item) continue;
    const pending = request(item);
    if (!pending) continue;
    const key = JSON.stringify([item.sessionId, pending.kind, item.type === "approval" ? item.approvalId : item.id]);
    if (seen.has(key)) continue;
    seen.add(key);
    add(item.sessionId, pending);
  }
  for (const d of decisions) {
    if (d.state !== "open" || d.routedToTaskId || d.audience === "plane-requester" || live.get(d.sessionId)?.taskId !== d.taskId ||
        !d.taskId || store.getTask(d.taskId)?.managerTaskId) continue;
    const { id, sessionId, question, options, detail, createdAt } = d;
    add(d.sessionId, { kind: "decision", decision: { id, sessionId, question, options, detail, createdAt } });
  }
  return bySession;
}

/** A receipt contains no command, reply or environment data. The original session keeps the detailed record. */
export function requestHistory(store: Store, taskIds: Id[]): ResponsibilityReceipt[] {
  const result: ResponsibilityReceipt[] = [];
  const rows = store.db.prepare(`SELECT i.id, i.session_id, s.task_id, i.created_at, i.type,
    CASE WHEN i.type='notice' THEN json_extract(i.body,'$.leadOperation.state') ELSE json_extract(i.body,'$.state') END AS request_state,
    CASE WHEN i.type='notice' THEN json_extract(i.body,'$.leadOperation.action') ELSE json_extract(i.body,'$.kind') END AS operation
    FROM sessions s JOIN items i ON s.id=i.session_id
    WHERE s.task_id IN (SELECT value FROM json_each(?)) AND (i.type='notice' OR i.type='question' OR i.type='approval')
      AND (i.type!='notice' OR instr(i.body,'leadOperation')>0)
      AND request_state NOT IN ('pending','running') ORDER BY i.created_at DESC, i.id DESC LIMIT 50`).all(JSON.stringify(taskIds));
  const labels: Record<string, string> = { command: "执行命令", fileChange: "修改文件", permissions: "权限申请", stage: "暂存", commit: "本地提交", merge: "快进合并", push: "推送", browser: "浏览器验收" };
  const states: Record<string, string> = { accepted: "已批准", declined: "已拒绝", "resolved-elsewhere": "已失效或在其他入口处理", rejected: "已拒绝",
    completed: "已完成", failed: "未确认成功", expired: "已过期", withdrawn: "已撤回", answered: "已回答", dismissed: "已跳过", cancelled: "已取消" };
  for (const row of rows) {
    const kind = row.type === "notice" ? "operation" : row.type === "approval" ? "approval" : "question";
    result.push({ id: String(row.id), taskId: String(row.task_id), sessionId: String(row.session_id), at: String(row.created_at), kind,
      label: kind === "question" ? "会话提问" : labels[String(row.operation)] ?? "单次操作", status: states[String(row.request_state)] ?? "请核对原会话" });
  }
  const decisions = store.db.prepare(`SELECT id, session_id, task_id, state, created_at FROM decisions
    WHERE task_id IN (SELECT value FROM json_each(?)) AND state IN ('answered','withdrawn')
      AND json_extract(body,'$.routedToTaskId') IS NULL AND json_extract(body,'$.audience') IS NOT 'plane-requester'
    ORDER BY created_at DESC, id DESC LIMIT 50`).all(JSON.stringify(taskIds));
  for (const row of decisions) result.push({ id: String(row.id), taskId: String(row.task_id), sessionId: String(row.session_id), at: String(row.created_at),
    kind: "decision", label: "业务决定", status: row.state === "answered" ? "已回答" : "已撤回" });
  return result.sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id)).slice(0, 50);
}

export function bindAction(task: Task, s: Session, path: string, request: ResponsibilityRequest): ResponsibilityAction {
  const model = { profileId: s.profileId, options: { model: s.options.model, effort: s.options.effort, fast: s.options.fast } };
  return { taskId: task.id, request, model, revision: revision([path, s.id, s.taskId, s.workspaceId, s.runtime, s.runtimeRef, s.profileId, s.writer, s.cwd, s.options, request]) };
}

export type ResponseHost = FeatureHost<"orchestration" | "sessions"> & { taskFiles: Pick<ReturnType<typeof taskFileActions>, "operation"> };
export async function respond(host: ResponseHost, action: ResponsibilityAction, input: Record<string, unknown>) {
  const request = action.request;
  if (input.kind !== request.kind) throw changed();
  if (request.kind === "decision") return host.orchestration.answerDecisionByUser(request.decision.id, input.answer);
  const { item } = request;
  if (request.kind === "question") return host.sessions.answerQuestion(item.sessionId, item.id, input.reply);
  const answer = input.decision;
  if (answer !== "accept" && answer !== "decline") throw new HostError("bad_request", "请选择批准或拒绝。");
  if (request.kind === "approval") return host.sessions.respondApproval(item.sessionId, request.item.approvalId, answer);
  if (request.kind === "operation" && request.item.leadOperation) {
    const result = await host.taskFiles.operation(item.sessionId, item.id, { version: request.item.leadOperation.version, decision: answer === "accept" ? "approve" : "reject" });
    if (result.type === "notice" && result.leadOperation?.state === "failed") throw new HostError("conflict", result.leadOperation.result || "操作未完成，请查看原申请。");
    return;
  }
  throw changed();
}
