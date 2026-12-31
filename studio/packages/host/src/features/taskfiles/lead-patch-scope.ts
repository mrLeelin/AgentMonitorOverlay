import { realpathSync } from "node:fs";
import { relative, sep } from "node:path";
import { botCanSeeProject, inTurn, modelExecution, narrowerExecutionMode, sessionExecutionMode, leadFileRule, managementRoot, readOnlyBotPermission, sessionKeepsBusy, type Session, type SessionExecutionStatus, type Task } from "@amo-studio/protocol";
import { readLeadPolicy } from "../../store/lead-policy.js";
import { codexTaskWorkPermission, effectiveTaskExecution, executionGrant, isTaskEffectivelyReadOnly, leadFixedKey, projectExecutionRule, taskTighteningStatus } from "../../store/execution-policy.js";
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
export function requireQuietTree(service: LeadPatchHost, tasks: Task[], lead: Session, cwd: string) {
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
  throw new HostError("read_only", "主控只负责管理与验收，不能直接修改项目文件。");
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

export function leadFileStatus(service: LeadPatchHost, sessionId: string): SessionExecutionStatus {
  const { store } = service;
  const s = store.getSession(sessionId);
  if (!s || !s.taskId) return { automatic: false, reserved: false };
  const eff = effectiveTaskExecution(store, s.taskId, s.runtime === "codex" ? s : undefined, null);
  const tight = taskTighteningStatus(store, s.taskId);
  const task = store.getTask(s.taskId);
  const managed = !!taskExecutionPermission(store, s.taskId) || isManagedPeer(store, s);
  const peer = isManagedPeer(store, s);
  const grant = managed && !peer ? executionGrant(store, s.taskId) : undefined;
  const workPermission = managed || task?.lead ? undefined : codexTaskWorkPermission(store, s);
  const readOnly = isTaskEffectivelyReadOnly(store, s.taskId);
  const native = (managed || task?.lead) && s.options.permission === "workspace-write" && !s.options.executionMode ? "limited"
    : workPermission ? sessionExecutionMode({ permission: workPermission }) : sessionExecutionMode(s.options);
  const pin = narrowerExecutionMode(s.options.executionPin, s.options.standardPermissionPinned ? "standard" : undefined);
  const predicted = narrowerExecutionMode(pin, narrowerExecutionMode(eff.mode, native));
  const next = readOnly || peer || native === "read-only" && !workPermission ? "read-only" as const : grant?.mode ?? predicted;
  const mapped = next && modelExecution(next, s.runtime);
  const unavailable = !!next && !mapped && !task?.lead && !s.botLeadTerm && !s.startedBy;
  const workMode = unavailable ? undefined : mapped?.executionMode ?? next;
  // A running turn's accepted request is immutable. Missing evidence cannot be filled in with a preview.
  const active = inTurn(s.status);
  const turn = active ? store.findItems(s.id, "turn", {}, { newest: true, limit: 1 })[0] : undefined;
  const receipt = turn?.type === "turn" && turn.state === "running" ? turn.request?.execution : undefined;
  const taskMeta = {
    ...(managed && !peer ? { managed: true, cardControl: service.taskPlans.execution.cardControl(s) } : {}),
    ...(unavailable ? { unavailable: "当前渠道不支持此权限，请换用兼容渠道" } : {}),
    ...(active ? { currentVerified: !!receipt?.verified, ...(receipt?.verified ? { currentMode: receipt.mode, currentApproval: receipt.approval, currentReviewer: receipt.reviewer } : {}) } : {}),
    ...(workMode ? { workMode } : {}),
    ...(eff.mode ? { effectiveMode: eff.mode } : {}),
    ...(eff.source ? { effectiveSource: eff.source } : {}),
    isException: eff.isException,
    needsReconfirm: eff.needsReconfirm,
    tightening: tight.tightening,
    ...(tight.reasons.length ? { tighteningReasons: tight.reasons } : {}),
    lockedByAncestor: !!eff.lockedByAncestor,
    taskReadOnly: readOnly,
  };
  if (s.runtime !== "codex") return { automatic: false, reserved: false, ...taskMeta };
  if (!store.getTask(s.taskId)?.lead) {
    const record = grant;
    const sources = { default: "全局默认", project: "项目设置", person: "本卡单独设置", tree: "本次任务设置", batch: "批量调整" };
    return { automatic: false, reserved: false, managed, workPermission, ...(managed ? {
      source: record ? sources[record.source] : "主控派工",
      network: s.options.permission !== "read-only" && service.tasks.networkAccess(s.taskId).enabled,
      pending: !!store.getKv("execution.wait:" + s.taskId),
    } : {}), ...taskMeta };
  }
  return { automatic: false, reserved: false, fixed: true, ...taskMeta, workMode: "read-only" };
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
export function reserveAutomaticLeadWrite(_service: LeadPatchHost, _session: Session, _itemId?: string): boolean {
  return false;
}
