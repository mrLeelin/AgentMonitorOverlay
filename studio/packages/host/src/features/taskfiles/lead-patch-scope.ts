import { realpathSync } from "node:fs";
import { relative, sep } from "node:path";
import { botCanSeeProject, leadFileRule, managementRoot, readOnlyBotPermission, sessionKeepsBusy, type Session, type Task } from "@amo-studio/protocol";
import { readLeadPolicy } from "../../store/lead-policy.js";
import { effectiveTaskExecution, executionGrant, isTaskEffectivelyReadOnly, leadFixedKey, projectExecutionRule, taskTighteningStatus } from "../../store/execution-policy.js";
import { leadTurnBusy, leadTurnFull, leadTurnReserved, reserveLeadTurn } from "../../store/lead-turn.js";
import { activeManagementTerm, isLocalLeadSession } from "../../core/bot-lead-access.js";
import { HostError } from "../../core/shared.js";
import type { FeatureHost } from "../../core/feature.js";
import { currentMessagePurpose, keepsAcceptance } from "../../runtime/message-purpose.js";
import { orderDirectory, workOrder } from "../../store/work-order.js";
import { isManagedPeer, taskExecutionPermission, writableExecutionTaskIds } from "../../store/task-execution-permission.js";
import { BotLeadStore, grantedLeadSessions, manualLeadPermission } from "../../store/bot-leads.js";
import { worktreePathKey } from "../checkout/registry.js";
import { patchHash } from "./lead-patch-file.js";

export type LeadPatchHost = FeatureHost<"tasks" | "taskPlans" | "bots" | "botLeads" | "orchestration" | "worktrees">;
const conflict = (message: string) => new HostError("conflict", message);
const overlap = (a: string, b: string) => a === b || a.startsWith(b + sep) || b.startsWith(a + sep);

// A lead has no ownedPaths. Until it participates in the dispatcher's path reservations,
// even a non-overlapping writable card in this checkout rules out the shortcut.
function requireQuietTree(service: LeadPatchHost, tasks: Task[], lead: Session, cwd: string) {
  const { store } = service;
  if (leadTurnBusy(store, cwd)) throw conflict("同一工作树的主控尚未结束写入或后台命令。");
  const home = worktreePathKey(cwd);
  const paths = new Map<string, boolean>();
  function shares(path: string | undefined) {
    if (!path) return true;
    const cached = paths.get(path);
    if (cached !== undefined) return cached;
    let key = path;
    try { key = realpathSync.native(path); } catch { /* A queued checkout might not exist yet. */ }
    const same = overlap(home, worktreePathKey(key));
    paths.set(path, same);
    return same;
  }
  for (const other of grantedLeadSessions(store)) {
    if (other.id !== lead.id && shares(other.cwd ?? store.getWorkspace(other.workspaceId)?.path)) throw conflict("同一工作树还有其他可写主控，请先将它切回只读。");
  }
  const grants = writableExecutionTaskIds(store);
  const writers = tasks.filter(t => t.id !== lead.taskId && !t.archivedAt && !t.remote && t.column !== "done" &&
    ((!t.lead && grants.has(t.id)) || service.tasks.hasStartingSession(t.id)));
  for (const other of writers) {
    const target = service.taskPlans.worktrees.view(other.id).worktree;
    if (shares(target?.cwd ?? store.getWorkspace(other.workspaceId)?.path)) {
      throw conflict("同一工作树仍有可写任务「" + other.title + "」，请交给执行卡修改或等它结束。");
    }
  }
  // Include ordinary sessions, other leads with manual grants and terminals, even in
  // another topic. Read only live sessions, without materializing archived transcripts.
  // Match the items_unfinished partial index. A background command can outlive the turn.
  const active = store.db.prepare(`SELECT id, 0 AS background FROM sessions WHERE archived_at IS NULL AND
      (status IN ('running','awaiting-approval','awaiting-answer') OR writer IN ('terminal-handoff','terminal-shared'))
    UNION SELECT session_id AS id, 1 AS background FROM items WHERE type='background' AND json_extract(body,'$.state') IN ('pending','running')`).all() as Array<{ id: string; background: number }>;
  for (const { id, background } of active) {
    if (id === lead.id && !background) continue;
    const s = store.getSession(id);
    if (!s || s.runtime === "remote" || !shares(s.cwd ?? store.getWorkspace(s.workspaceId)?.path)) continue;
    if (background || (sessionKeepsBusy(s) && (s.writer !== "workbench" || s.options.permission !== readOnlyBotPermission(s.runtime)))) {
      throw conflict("工作树还有写入会话、终端或后台命令，请等它结束再提出修改。");
    }
  }
}

/** Called at both the human grant and the final work-turn check. Never obstruct revocation or read-only inquiries. */
export function checkManualLeadWrite(service: LeadPatchHost, sessionId: string, grant = false) {
  const session = service.store.getSession(sessionId);
  if (!session?.taskId || !service.store.getTask(session.taskId)?.lead || (!grant && !manualLeadPermission(service.store, session))) return;
  if (isTaskEffectivelyReadOnly(service.store, session.taskId)) throw new HostError("read_only", "当前任务生效为只读，请先在任务执行权限中调整。");
  if (service.store.getKv(leadFixedKey(session.id))) throw new HostError("read_only", "本会话已固定只读，请先恢复跟随设置。");
  if (!leadMayWrite(service, session)) throw new HostError("read_only", "自动接单、下级主控和工作范围外的机器人只能只读。");
  checkLeadScope(service, session, true);
}

function leadMayWrite(service: LeadPatchHost, session: Session) {
  const task = session.taskId && service.store.getTask(session.taskId);
  if (!task || !task.lead || task.managerTaskId || workOrder(service.store, task.id)) return false;
  if (!session.botLeadTerm) return isLocalLeadSession(service.store, session, { allowPaused: true });
  const term = activeManagementTerm(service.store, session);
  const project = service.store.getWorkspace(task.workspaceId);
  if (!term || !project || !["manual", "user-message", "bot-request", "bot-proposal"].includes(term.source.kind)) return false;
  try {
    const bot = service.bots.bot(term.botId);
    return bot.enabled && botCanSeeProject(bot, project);
  } catch { return false; }
}

export function leadFileStatus(service: LeadPatchHost, sessionId: string) {
  const { store } = service;
  const s = store.getSession(sessionId);
  if (!s || !s.taskId) return { automatic: false, reserved: false };
  const eff = effectiveTaskExecution(store, s.taskId);
  const tight = taskTighteningStatus(store, s.taskId);
  const taskMeta = {
    ...(eff.mode ? { effectiveMode: eff.mode } : {}),
    ...(eff.source ? { effectiveSource: eff.source } : {}),
    isException: eff.isException,
    needsReconfirm: eff.needsReconfirm,
    tightening: tight.tightening,
    ...(tight.reasons.length ? { tighteningReasons: tight.reasons } : {}),
    lockedByAncestor: !!eff.lockedByAncestor,
    taskReadOnly: isTaskEffectivelyReadOnly(store, s.taskId),
  };
  if (s.runtime !== "codex") return { automatic: false, reserved: false, ...taskMeta };
  if (!store.getTask(s.taskId)?.lead) {
    const managed = !!taskExecutionPermission(store, s.taskId) || isManagedPeer(store, s);
    const record = managed ? executionGrant(store, s.taskId) : undefined;
    const sources = { default: "全局默认", project: "项目设置", person: "本卡单独设置", tree: "本次任务设置", batch: "批量调整" };
    return { automatic: false, reserved: false, managed, ...(managed ? {
      source: record ? sources[record.source] : "主控派工",
      network: s.options.permission !== "read-only" && service.tasks.networkAccess(s.taskId).enabled,
      pending: !!store.getKv("execution.wait:" + s.taskId),
    } : {}), ...taskMeta };
  }
  const term = s.botLeadTerm && new BotLeadStore(store).currentTerm(s.taskId);
  const fixed = !!store.getKv(leadFixedKey(s.id));
  const automatic = !fixed && !taskMeta.taskReadOnly
    && leadFileRule(readLeadPolicy(store), s.workspaceId, term?.botId).mode === "autowrite"
    && store.getWorkspace(s.workspaceId)?.builtin !== "common" && leadMayWrite(service, s);
  return { automatic, reserved: leadTurnReserved(store, s), fixed, full: leadTurnFull(store, s), ...taskMeta };
}

export function leadPatchScope(service: LeadPatchHost, sessionId: string) {
  return checkLeadScope(service, service.store.getSession(sessionId), false);
}

function checkLeadScope(service: LeadPatchHost, session: Session | undefined, manual: boolean) {
  const { store } = service;
  const task = session?.taskId ? store.getTask(session.taskId) : undefined;
  const directory = orderDirectory(store, session?.taskId ?? null);
  if (!session || !task?.lead || task.remote || task.archivedAt || session.workspaceId !== task.workspaceId ||
      !session.runtimeRef || (!manual && session.options.permission !== readOnlyBotPermission(session.runtime)) || directory.isolated) {
    throw new HostError("read_only", "只有现任只读主控会话可以提出单次修改。");
  }
  // 2026-12-28: Any task effectively read-only blocks both proposing and applying lead patches (including earlier pending ones).
  if (isTaskEffectivelyReadOnly(store, task.id)) {
    throw new HostError("read_only", "当前任务生效为只读，禁止发起或应用单次文档修改提案。");
  }
  if (!isLocalLeadSession(store, session, { allowPaused: manual })) service.botLeads.assertManagementSession(session.id);
  if (!manual && keepsAcceptance(currentMessagePurpose(store, session.id))) throw new HostError("read_only", "只读询问和通知回合不能提出或应用单次修改。");
  const workspace = store.getWorkspace(task.workspaceId);
  const tasks = store.listTasks();
  const root = managementRoot(tasks, task.id);
  if (!workspace || workspace.archivedAt || !root || (task.topicId && store.getTopic(task.topicId)?.archivedAt)) throw conflict("主控、专题或项目已变化。");
  const chain = [];
  for (let owner: Task | undefined = task; owner; owner = owner.managerTaskId ? store.getTask(owner.managerTaskId) : undefined) {
    const last = service.orchestration.results(owner.id).at(-1);
    if (owner.column === "review" || owner.column === "done" || (last && !last.reopened && !last.withdrawn && (last.state === "submitted" || last.state === "accepted"))) {
      throw conflict("交付已提交或已验收。如需修改，请先退回或重开，并重新验证。");
    }
    chain.push([owner.id, last?.id, last?.state, last?.reopened, last?.withdrawn]);
  }
  const order = directory.order;
  const trees = service.taskPlans.worktrees;
  const dir = session.cwd ?? workspace.path;
  service.worktrees.assertAvailable(dir);
  if (order) trees.assertOrderLeadWrite(task.id, dir);
  else trees.assertStartable(task.id, dir);
  const target = trees.view(task.id).worktree;
  if (relative(target?.cwd ?? workspace.path, dir)) throw conflict("会话目录与主控分配的工作树不一致。");
  const cwd = realpathSync.native(dir);
  requireQuietTree(service, tasks, session, cwd);
  const scope = patchHash(JSON.stringify([session.id, session.runtimeRef, session.profileId, session.botLeadTerm, task.workspaceId, task.topicId, chain, target?.id, target?.baseCommit, order?.planHash, cwd]));
  return { taskId: task.id, cwd, scope };
}

/** Synchronous last check at the native turn boundary. Any uncertainty leaves the thread read-only. */
export function reserveAutomaticLeadWrite(service: LeadPatchHost, session: Session, itemId?: string): boolean {
  if (session.runtime !== "codex" || session.options.permission !== "read-only" || !session.taskId || session.goal?.status === "active") return false;
  const { store } = service;
  const task = store.getTask(session.taskId);
  if (!task?.lead || task.managerTaskId || workOrder(store, task.id)) return false;
  if (store.getKv(leadFixedKey(session.id)) || isTaskEffectivelyReadOnly(store, session.taskId)) return false;
  const workspace = store.getWorkspace(task.workspaceId);
  if (!workspace || workspace.builtin === "common") return false;
  const term = session.botLeadTerm ? activeManagementTerm(store, session) : null;
  if (session.botLeadTerm && !term) return false;
  if (leadFileRule(readLeadPolicy(store), workspace.id, term?.botId).mode !== "autowrite") return false;
  const item = itemId && store.getItem(itemId);
  if (!item || item.type !== "user" || item.sessionId !== session.id || (item.messagePurpose && item.messagePurpose !== "work") || item.queuedFromDevice || item.relayFromSessionId || item.answersDecisionId) return false;
  if (!item.fromPerson) {
    if (!term) return false;
    const records = new BotLeadStore(store);
    const op = records.launch(term.termId).operationId;
    if (!op || records.operation(op)?.delivery?.messageId !== item.id) return false;
  }
  try {
    if (!leadMayWrite(service, session) || (!term && !isLocalLeadSession(store, session))) return false;
    const { cwd } = checkLeadScope(service, session, true);
    reserveLeadTurn(store, session, cwd, !session.botLeadTerm && item.desktopInput === true && !!projectExecutionRule(store, session.workspaceId)?.leadFollows);
    return true;
  } catch { return false; }
}
