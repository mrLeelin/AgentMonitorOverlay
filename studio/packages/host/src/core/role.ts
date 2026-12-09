import type { Id, Session, Task, Topic } from "@amo-studio/protocol";
import { isManagedBy, supportsLeadRuntime } from "@amo-studio/protocol";
import type { Store } from "../store/store.js";
import { activeManagementTerm, isLocalLeadSession, leadScopeIssue } from "./bot-lead-access.js";
import { routingGroupSignature } from "../features/config/routing-resolve.js";

// Who a session is in AMO — 主控, 执行, a topic's own session or a branch — and what it was last told of it: the judgment
// several features make (relays, task plans, the inbox's role updates), here since 2026-11-06 (plans/host-structure.md
// 8c) so they do not reach into the guide feature for it. The card's text (roleCard) stays in features/guide/role.ts.

/** All the role needs of the Host: its store. */
export type RoleHost = { readonly store: Store };

export type AmoRole = "lead" | "worker" | "topic" | "fork";

/** What a role is worked out from: a stored session, or one about to start (its thread is told before it exists). */
export type RoleSubject = Pick<Session, "taskId" | "topicId" | "kind" | "workspaceId" | "runtime"> & Partial<Pick<Session, "id" | "title">>;

export interface RoleFacts {
  sessionId: Id | null;
  role: AmoRole;
  session: RoleSubject;
  task: Task | null;
  topic: Topic | null;
  /** Other topics whose canvases show the task as a reference card. */
  refTopics: Topic[];
}

/** What the session is: 主控 (its task is marked so, or it is a topic's own session), 执行, or a branch of one. */
export function roleFacts(host: RoleHost, sessionId: Id): RoleFacts {
  const session = host.store.getSession(sessionId);
  if (!session) throw new Error(`session ${sessionId} not found`);
  return subjectFacts(host, session);
}

/** The same for a session about to start (the role card of a thread told before it exists). */
export function subjectFacts(host: RoleHost, session: RoleSubject): RoleFacts {
  const task = session.taskId ? (host.store.getTask(session.taskId) ?? null) : null;
  const topicId = session.topicId ?? task?.topicId ?? null;
  const topic = topicId ? (host.store.getTopic(topicId) ?? null) : null;
  const stored = session.id ? host.store.getSession(session.id) : undefined;
  // Before a native thread exists this is the opening role card, never an authorization check.
  const startingLocal = !session.id && task?.leadMode === "local" && session.kind === "main" &&
    supportsLeadRuntime(session.runtime) && session.workspaceId === task.workspaceId && !leadScopeIssue(host.store, task, false);
  const lead = task?.lead && (startingLocal || !!(stored && (isLocalLeadSession(host.store, stored, { allowPaused: true }) || activeManagementTerm(host.store, stored))));
  const role: AmoRole = !task ? "topic" : session.kind === "fork" ? "fork" : lead ? "lead" : "worker";
  return { sessionId: session.id ?? null, role, session, task, topic, refTopics: task ? refTopics(host, task) : [] };
}

/** The topics, other than its own, whose canvases show the task as a reference card. */
export function refTopics(host: RoleHost, task: Task): Topic[] {
  return host.store.listTopics().filter((t) => t.id !== task.topicId && !!host.store.getCanvas(t.id)?.nodes.some((n) => n.kind === "ref" && n.taskId === task.id));
}

/** Whether the session coordinates `topicId`: a 主控 task's session there, or the topic's own session. */
export function leadsTopic(host: RoleHost, sessionId: Id, topicId: Id): boolean {
  const f = roleFacts(host, sessionId);
  return f.topic?.id === topicId && (f.role === "lead" || f.role === "topic");
}

/** Management follows stored ownership only; sharing a topic, reference or annotation never grants authority. */
export function managesTask(host: RoleHost, sessionId: Id, taskId: Id): boolean {
  const session = host.store.getSession(sessionId);
  const target = host.store.getTask(taskId);
  if (!session || session.archivedAt || !target || target.archivedAt || target.remote) return false;
  if (!session.taskId) return !!session.topicId && session.topicId === target.topicId && !host.store.getTopic(session.topicId)?.archivedAt;
  const own = host.store.getTask(session.taskId);
  if (!own || own.archivedAt || own.remote) return false;
  if ((session.botLeadTerm || own.lead) && !isLocalLeadSession(host.store, session) && !activeManagementTerm(host.store, session)) return false;
  return own.id === taskId || (!!own.lead && (!own.topicId || !host.store.getTopic(own.topicId)?.archivedAt) && isManagedBy(host.store.listTasks(), taskId, own.id));
}
export const ROLE_NAME: Record<AmoRole, string> = { lead: "主控", worker: "执行", topic: "专题会话", fork: "分支" };

const TECHNICAL_RECOVERY = "技术错误先核对实际回执和已经落盘的工作，再在当前权限内用等效入口解决并复验，避免重复提交和派工。沙箱拒绝某种运行方式时先尝试同等覆盖的当前权限路径。多次失败且没有新证据时，汇报具体卡点、已尝试的办法和下一步；只有业务决定、必要授权或最终验收才交给人。";

export const ROLE_DUTY: Record<AmoRole, string> = {
  lead:
    "你是主控：负责分工、验收和管理任务画布，本地文件只读。task_plan_propose 自动创建并启动下级任务，用 task_message 向下级直接派工。用 task_workflow 查看交付和直属待决问题，task_review_result 验收或退回直属交付，task_decision_answer 回答下级；问的是用户想要什么（需求含义、业务规则或数值）而你没有用户的明确说法时，不要替用户选，用 decision_request 往上问，总主控直接问人，纯技术取舍可以自己定。全部直属交付验收通过后，用 task_submit_result 汇总提交；有直属主控（含二级主控）时交直属主控验收，总主控交给用户，保持待审阅，等待用户在 Studio「交付与验收」明确验收或退回。不能自行验收自己的交付，不能把会话停止当成工作完成。可以管理范围内任务、画布和 Studio 专题文档。具体实现和本地文件修改交给执行任务，不能在主控里另开执行会话或子 agent 绕过只读。分支和合并仍由人决定。" + TECHNICAL_RECOVERY,
  worker:
    "你是执行：专注自己的任务，不修改其他任务的内容。有直属主控时，工作完成用 task_submit_result 提交成果和验证证据，结果自动回主控验收；退回后按意见修改重提。业务问题用 decision_request 交直属主控，只有总主控向人提问。没有直属主控时照常在回复中交付。人让你记进度时用 task_note_add，交给其他会话接手用 handoff_submit；给平级任务或会话留言用 mailbox_send（对方不会自动看到）。有直属主控时，日常进展写在本轮回复里（本轮结束自动报给主控），要拍板用 decision_request；等答复时结束本轮，不要 sleep 或反复读信箱。这些记录不代替任务交付。本任务需要并行或干净上下文时可用 session_start。" + TECHNICAL_RECOVERY,
  topic: "你是专题会话：从专题的角度看全局、回答人的问题，可以写专题文档、给任务写说明；人让你整理画布时再整理画布、标颜色。",
  fork: "你是某个会话的分支：在原会话的基础上试另一条路，原会话不受影响。身份和原任务相同。",
};


const oneLine = (s: string, max: number) => s.replace(/\s+/g, " ").slice(0, max);

// ---- what the session was last told -------------------------------------------------------------------------------

/** The parts of the card whose change the session hears about. */
interface RoleStamp {
  role: AmoRole;
  topic: { id: Id; title: string } | null;
  refs: Array<{ id: Id; title: string }>;
  description: string;
  managerTaskId?: Id | null;
  routingGroup?: { id: Id; name: string; routes: string } | null;
}

const stampKey = (sessionId: Id) => `role-stamp:${sessionId}`;

function stampOf(host: RoleHost, f: RoleFacts): RoleStamp {
  return {
    role: f.role,
    topic: f.topic ? { id: f.topic.id, title: f.topic.title } : null,
    refs: f.refTopics.map((t) => ({ id: t.id, title: t.title })),
    description: f.task?.description ?? "",
    managerTaskId: f.task?.managerTaskId ?? null,
    routingGroup: f.role === "lead" ? routingGroupSignature(host.store, f.task) : null,
  };
}

/** Notes that the session now knows its card (it was just given it: instructions, or an update). */
export function recordRole(host: RoleHost, sessionId: Id, stamp = stampOf(host, roleFacts(host, sessionId))): void {
  host.store.setKv(stampKey(sessionId), JSON.stringify(stamp));
}

/** Capture the facts sent with a card before the task or the session can change. */
export function roleReceipt(host: RoleHost, facts: RoleFacts): () => void {
  const stamp = stampOf(host, facts);
  return () => { if (facts.sessionId && host.store.getSession(facts.sessionId)) recordRole(host, facts.sessionId, stamp); };
}

/**
 * The session wrote its own task's 说明 (task_describe): it knows the new one, so its next message does not tell it
 * again (2026-10-22: it read as a change made by someone else). Other changes it was not told yet stay to tell.
 */
export function noteOwnDescription(host: RoleHost, sessionId: Id): void {
  const raw = host.store.getKv(stampKey(sessionId))?.value;
  if (!raw) return;
  try {
    const stamp = JSON.parse(raw) as RoleStamp;
    host.store.setKv(stampKey(sessionId), JSON.stringify({ ...stamp, description: stampOf(host, roleFacts(host, sessionId)).description }));
  } catch {
    // A stamp it cannot read is replaced when the session is next told.
  }
}

/**
 * What changed since the session was last told, one line each; `told()` once the message carrying them went out. A
 * session never told (one from before 2026-10-17, or a fork) is only noted: its card is what amo_whoami says.
 */
export function roleUpdate(host: RoleHost, sessionId: Id): { lines: string[]; told: () => void } {
  const raw = host.store.getKv(stampKey(sessionId))?.value;
  const now = stampOf(host, roleFacts(host, sessionId));
  let before: RoleStamp | null = null;
  try {
    before = raw ? (JSON.parse(raw) as RoleStamp) : null;
  } catch {
    before = null;
  }
  const lines = before ? changes(before, now) : [];
  const told = () => {
    if (!before || lines.length) host.store.setKv(stampKey(sessionId), JSON.stringify(now));
  };
  return { lines, told };
}

function changes(before: RoleStamp, now: RoleStamp): string[] {
  const lines: string[] = [];
  if ((before.managerTaskId ?? null) !== now.managerTaskId) lines.push(now.managerTaskId ? `直属主控已变更为 ${now.managerTaskId}；最新管理范围见 amo_whoami / task_management。` : "直属主控已解除，任务当前未分配。");
  if (before.role !== now.role) lines.push(`你现在是「${ROLE_NAME[now.role]}」（之前是「${ROLE_NAME[before.role]}」）。${ROLE_DUTY[now.role]}`);
  if (now.topic && before.topic?.id !== now.topic.id) lines.push(`任务现在在专题「${now.topic.title}」（${now.topic.id}）里：那里的主控、其他任务和专题文档见 amo_whoami。`);
  else if (!now.topic && before.topic) lines.push(`任务已移出专题「${before.topic.title}」。`);
  for (const t of now.refs.filter((r) => !before.refs.some((b) => b.id === r.id))) {
    lines.push(`任务被引用到了专题「${t.title}」（${t.id}）的画布上：那个专题的主控可能会给你传话，它的专题文档用 topic_docs（topic 填这个专题）读。`);
  }
  for (const t of before.refs.filter((b) => !now.refs.some((r) => r.id === b.id) && b.id !== now.topic?.id)) lines.push(`任务不再在专题「${t.title}」的画布上。`);
  if (before.description !== now.description) lines.push(now.description ? `任务说明改成了：${oneLine(now.description, 600)}` : "任务说明删掉了。");
  const prevRouting = before.routingGroup ?? null;
  const nextRouting = now.routingGroup ?? null;
  if (prevRouting?.id !== nextRouting?.id || prevRouting?.name !== nextRouting?.name || prevRouting?.routes !== nextRouting?.routes) {
    if (nextRouting) {
      lines.push(`主控派工组${prevRouting ? "已变更为" : "已启用"}「${nextRouting.name}」：调用 task_plan_propose 自动派工执行卡时须填写 route，不要填写 model（可选：${nextRouting.routes}；完整说明见 amo_whoami）。`);
    } else if (prevRouting && now.role === "lead") {
      lines.push(`主控派工组「${prevRouting.name}」已停用，后续派工可按模型渠道选择 model 和 effort（详见 amo_whoami）。`);
    }
  }
  return lines;
}
