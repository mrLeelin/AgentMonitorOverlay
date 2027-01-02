import { isDeepStrictEqual } from "node:util";
import { realpathSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { EXECUTION_LABELS, EXECUTION_MODES, TASK_EXECUTION_CHOICES, botCanSeeProject, isCommon, executionPermissionId, sessionExecutionMode, executionModeRank, executionRule, isElevatedExecutionMode, modelExecution, narrowerExecutionMode, type BotInput, type ExecutionImpactEntry, type ExecutionMode, type ExecutionPolicy, type ExecutionPolicyPreview, type Id, type Session, type SessionRuntime, type Task, type TaskExecutionChoice, type TaskExecutionMode, type TaskExecutionSource, type TaskExecutionUpdate, type TaskExecutionView } from "@amo-studio/protocol";
import { HostError } from "../core/shared.js";
import type { Store } from "./store.js";
import { isWorkOrderTask } from "./work-order.js";
import { currentOrderChat } from "./work-order-identity.js";
import { taskExecutionPermission } from "./task-execution-permission.js";
import { TASK_EXECUTOR_PREFIX } from "./kv-keys.js";
import { TASK_WORKTREE_PREFIX, taskWorktreeOwner } from "./task-worktree.js";
import { leadTurnFull } from "./lead-turn.js";
import { pendingLeadPatches } from "./lead-patches.js";

const key = "execution.policy";
const POLICY_VERSION_KEY = "execution.policy-version";
export function executionPolicyRevision(store: Store) {
  return executionDigest([store.getKv(POLICY_VERSION_KEY)?.value, store.getKv(key)?.value]);
}
const withdrawalKey = (taskId: Id) => `execution.withdrawn:${taskId}`;
export function withdrawalVersion(store: Store, taskId: Id | null) {
  return taskId ? store.getKv(withdrawalKey(taskId))?.value : undefined;
}
const grantKey = (id: Id, tree: boolean) => tree ? `execution.tree:${id}` : `execution.card:${id}`;
export const TASK_EXECUTION_PREFIX = "execution.task:";
const taskExecutionKey = (taskId: Id) => TASK_EXECUTION_PREFIX + taskId;
const TIGHTEN_EPOCH_PREFIX = "execution.tighten-epoch:";
const GLOBAL_TIGHTEN_EPOCH_KEY = TIGHTEN_EPOCH_PREFIX + "global";
export const leadFixedKey = (sessionId: Id) => `execution.lead-fixed:${sessionId}`;
export type WriteMode = Exclude<ExecutionMode, "read-only">;
export type ExecutionSource = "project" | "default" | "tree" | "person" | "batch";
export interface ExecutionGrant {
  overrideBotDefault?: true;
  runtime?: SessionRuntime;
  scope: string;
  mode: WriteMode;
  source: ExecutionSource;
  profileId?: Id;
  tightenEpoch?: number;
}
export interface TaskExecutionRecord {
  mode: TaskExecutionMode;
  includeChildren?: boolean;
  scope?: string;
  tightenEpoch: number;
  confirmedAt: string;
}
export interface EffectiveTaskExecution {
  mode?: ExecutionMode;
  source?: TaskExecutionSource;
  choice: TaskExecutionChoice;
  isException: boolean;
  needsReconfirm: boolean;
  lockedByAncestor?: { taskId: Id; title: string };
  includeChildren: boolean;
  projectMode?: ExecutionMode;
  projectSource?: "project" | "default";
}
export const TASK_EXCEPTION_ENDING_CONDITIONS = [
  "本人恢复初始权限或改为只读",
  "任务完成归档后自动失效（归档后重开不沿用）",
  "任务转交或跨项目派工不沿用原授权",
  "上级任务或接力来源收紧时，按更严格的限制执行",
];

export function isExecutionMode(v: unknown): v is ExecutionMode {
  return EXECUTION_MODES.some(m => m === v);
}

export function isTaskExecutionChoice(v: unknown): v is TaskExecutionChoice {
  return TASK_EXECUTION_CHOICES.some(c => c === v);
}

export function currentTightenEpoch(store: Store, workspaceId: Id): number {
  const proj = Number(store.getKv(TIGHTEN_EPOCH_PREFIX + workspaceId)?.value ?? 0) || 0;
  const global = Number(store.getKv(GLOBAL_TIGHTEN_EPOCH_KEY)?.value ?? 0) || 0;
  return proj + global;
}

function bumpTightenEpoch(store: Store, kvKey: string): void {
  const next = (Number(store.getKv(kvKey)?.value ?? 0) || 0) + 1;
  store.setKv(kvKey, String(next));
}

export function bumpTaskExecutionEpoch(store: Store, taskId: Id): void {
  const kvKey = "execution.epoch:" + taskId;
  const next = (Number(store.getKv(kvKey)?.value ?? 0) || 0) + 1;
  store.setKv(kvKey, String(next));
}

function valid(policy: unknown): policy is ExecutionPolicy {
  const p = policy as ExecutionPolicy;
  return !!p && (p.defaultMode === undefined || isExecutionMode(p.defaultMode)) &&
    Array.isArray(p.projects) && p.projects.length <= 2000 &&
    p.projects.every(r => r && typeof r.workspaceId === "string" && typeof r.path === "string" && !!r.path && isExecutionMode(r.mode) &&
      (r.leadFollows === undefined || typeof r.leadFollows === "boolean" && (!r.leadFollows || r.mode === "full"))) &&
    new Set(p.projects.map(r => r.workspaceId)).size === p.projects.length;
}

export function readExecutionPolicy(store: Store): ExecutionPolicy {
  const raw = store.getKv(key)?.value;
  if (!raw) return { projects: [] };
  try {
    const policy: unknown = JSON.parse(raw);
    if (valid(policy)) return policy;
  } catch { /* A damaged record must not expose the provider's unrestricted default. */ }
  return { defaultMode: "read-only", projects: [] };
}

const initialKey = (id: Id) => "execution.initial:" + id;
export function initializeOwnerPolicy(store: Store) {
  const policy = readExecutionPolicy(store);
  if (policy.ownerBased) return;
  // Freeze prior ceilings before retiring workspace rules. Never turn a project's grant into a Bot default.
  store.transaction(() => {
    for (const task of store.listTasks()) {
      if (task.remote) continue;
      const ws = store.getWorkspace(task.workspaceId);
      const rule = executionRule(policy, ws);
      const old = rule?.mode ?? (policy.projects.some(p => p.workspaceId === task.workspaceId) ? "read-only" : undefined);
      store.setKv(initialKey(task.id), old ?? "legacy");
    }
    // A legacy assignment inherited a per-project ceiling. Require a fresh choice instead of copying it across all work.
    for (const row of store.db.prepare("SELECT id, data FROM studio_bots").all() as Array<{ id: Id; data: string }>) {
      const bot = JSON.parse(row.data);
      if (bot.deletedAt || bot.executionMode) continue;
      const explicit = sessionExecutionMode({ permission: bot.permission });
      const mode = bot.assignmentPolicy || !explicit || explicit === "limited" ? "read-only" : explicit;
      if (bot.assignmentPolicy) bot.permission = "read-only";
      store.db.prepare("UPDATE studio_bots SET data = ? WHERE id = ?").run(JSON.stringify({ ...bot, executionMode: mode }), row.id);
    }
    const defaultMode = policy.defaultMode === "limited" ? "read-only" : policy.defaultMode ?? "full";
    store.setKv(key, JSON.stringify({ ownerBased: true, defaultMode, projects: [] }));
    bumpTightenEpoch(store, POLICY_VERSION_KEY);
  });
}

export function rememberInitialMode(store: Store, task: Task) {
  const policy = readExecutionPolicy(store);
  if (!task.remote && policy.ownerBased) store.setKv(initialKey(task.id), task.lead ? "coordinator" : task.managerTaskId ? policy.defaultMode ?? "full" : "session");
}

function botMode(store: Store, id: Id): ExecutionMode | undefined {
  const row = store.db.prepare("SELECT data FROM studio_bots WHERE id = ?").get(id) as { data: string } | undefined;
  const bot = row && JSON.parse(row.data);
  if (!bot || !bot.enabled || bot.deletedAt) return "read-only";
  if (bot.executionMode) return isExecutionMode(bot.executionMode) ? bot.executionMode : "read-only";
  return sessionExecutionMode({ permission: bot.permission });
}

// null explicitly previews the next desktop message. A missing runtime item never proves desktop input.
type WorkItem = Id | null;

function desktopWork(store: Store, session: Session, workItemId?: WorkItem) {
  if (workItemId === null) return true;
  const item = workItemId && store.getItem(workItemId);
  return !!item && item.type === "user" && item.sessionId === session.id && item.messagePurpose === "work" &&
    !!item.fromPerson && !!item.desktopInput && !item.queuedFromDevice && !item.replacesItemId && !item.relayFromSessionId && !item.botLetter;
}

/** A ticket chat shares the Bot task with its home but runs in the ticket's project.
 * Patrols may only use the grant for the Host-created request itself. */
function hasFullBotGrant(store: Store, task: Task, session: Session, workItemId?: WorkItem) {
  if (!task.botId || task.lead || task.managerTaskId || task.holderBot || task.remote || task.archivedAt ||
      session.taskId !== task.id || session.kind !== "main" || session.parentId || session.startedBy || session.botLeadTerm ||
      session.archivedAt || session.pendingHandoff || session.writer !== "workbench" || session.runtime === "remote" ||
      taskExecutionPermission(store, task.id) || isWorkOrderTask(store, task.id) || !readExecutionPolicy(store).ownerBased) return false;
  const permission = executionPermissionId("full", session.runtime);
  if (!permission || session.options.permission !== permission) return false;
  const owner = store.db.prepare("SELECT data, home_session_id FROM studio_bots WHERE id = ? AND task_id = ?")
    .get(task.botId, task.id) as { data: string; home_session_id: Id | null } | undefined;
  if (!owner) return false;
  const bot = JSON.parse(owner.data) as BotInput & { deletedAt?: string };
  if (bot.enabled !== true || bot.deletedAt || bot.profileId !== session.profileId ||
      bot.executionMode !== "full" || bot.permission !== permission) return false;
  if (owner.home_session_id === session.id) return true;
  if (currentOrderChat(store, session, task.botId)) {
    const workspace = store.getWorkspace(session.workspaceId);
    if (!workspace || !botCanSeeProject({ id: task.botId, preferences: bot.preferences }, workspace)) return false;
    return desktopWork(store, session, workItemId);
  }
  if (session.cwd) return false;
  const workspace = store.getWorkspace(session.workspaceId);
  if (!workspace || workspace.archivedAt || (bot.workspaceId
    ? bot.workspaceId !== workspace.id || !botCanSeeProject({ id: task.botId, preferences: bot.preferences }, workspace)
    : !isCommon(workspace))) return false;
  // Only the creating request distinguishes a temporary chat from an old home, fork or patrol.
  // Older chats lack an origin marker. Require fresh desktop input even there.
  if (desktopWork(store, session, workItemId)) {
    return !!store.db.prepare(`SELECT 1 FROM studio_bot_requests
      WHERE bot_id = ? AND session_id = ? AND source_session_id IS NULL
        AND json_extract(data, '$.destination') = 'new' AND json_extract(data, '$.direct') = 1
        AND (json_extract(data, '$.directOrigin') IS NULL OR json_extract(data, '$.directOrigin') = 'desktop')
        AND json_extract(data, '$.status') IN ('queued','completed')
        AND json_extract(data, '$.duty') IS NULL AND json_extract(data, '$.group') IS NULL
        AND json_extract(data, '$.peer') IS NULL AND json_extract(data, '$.planningWorkspace') IS NULL`).get(task.botId, session.id);
  }
  if (!workItemId?.startsWith("bot-request:") || bot.preferences?.autonomousWork === false) return false;
  return !!store.db.prepare(`SELECT 1 FROM studio_bot_requests
    WHERE id = ? AND bot_id = ? AND session_id = ? AND source_session_id IS NULL
      AND json_extract(data, '$.duty') = 1 AND json_extract(data, '$.destination') = 'new'
      AND json_extract(data, '$.status') = 'queued'`).get(workItemId.slice("bot-request:".length), task.botId, session.id);
}

function initialRule(store: Store, task: Task, session?: Session, workItemId?: WorkItem) {
  const saved = store.getKv(initialKey(task.id))?.value;
  if (!saved) return projectExecutionRule(store, task.workspaceId);
  // A chat reloads its own native profile after checking the thread. Do not apply a new
  // chat mode before that reload. Assigned work cannot outgrow the holder's launch grant.
  if (task.holderBot && !task.lead) {
    const raw = store.getKv(TASK_EXECUTOR_PREFIX + task.id)?.value;
    const initial = raw ? sessionExecutionMode(JSON.parse(raw).options ?? {}) : undefined;
    const current = botMode(store, task.holderBot.id);
    // Only a scoped, personal card choice may replace the Bot's approval default.
    // A revoked, transferred or read-only assignment never inherits this exception.
    if (initial === "standard" && current === "standard" && !store.getKv(holdKey(task.id))) {
      const grant = rawExecutionGrant(store, task.id);
      if (grant?.overrideBotDefault && grant.source === "person" && grant.mode === "full" &&
          (grant.tightenEpoch ?? 0) >= currentTightenEpoch(store, task.workspaceId)) return { mode: "full" as const, source: "default" as const };
    }
    return { mode: narrowerExecutionMode(initial, current), source: "default" as const };
  }
  if (saved === "coordinator" || saved === "session" || saved === "legacy") return;
  if (saved === "standard" && session && hasFullBotGrant(store, task, session, workItemId)) return;
  return { mode: isExecutionMode(saved) ? saved : "read-only" as const, source: "default" as const };
}

/** Older installations may have only a channel restriction. Do this once before model
 * preferences are edited, so removing that field cannot turn a read-only project into
 * an unrestricted CLI session. Never infer a global full-access grant from a channel. */
export function preserveLegacyModelLimits(store: Store): void {
  if (store.getKv(key)) return; // Includes an explicit "restore defaults".
  const raw = store.getKv("settings:model-prefs")?.value;
  if (!raw) return;
  let legacy: unknown;
  try { legacy = JSON.parse(raw); } catch { return; }
  if (!legacy || typeof legacy !== "object" || Array.isArray(legacy)) return;
  const ids = Object.values(legacy).map(row => row?.permission);
  const mode = ids.some(id => id === "read-only" || id === "plan") ? "read-only"
    : ids.some(id => id === "workspace-write" || id === "auto-review" || id === "sandbox") ? "standard" : undefined;
  if (mode) store.setKv(key, JSON.stringify({ defaultMode: mode, projects: [] }));
}

/** Include cross-project descendants and separate relay managers. A parent's read-only
 * constraint reaches those tasks even when their own project did not change. */
function narrowingTargets(store: Store, prior: ExecutionPolicy, policy: ExecutionPolicy) {
  const projects = new Map<Id, "read-only" | "standard">();
  if (prior.ownerBased) return { projects, targets: new Map<Id, "read-only" | "standard">() };
  for (const ws of store.listWorkspaces()) {
    if (ws.archivedAt) continue;
    const before = executionRule(prior, ws)?.mode;
    const after = executionRule(policy, ws)?.mode;
    if (after === "read-only" && before !== "read-only" ||
        after === "standard" && (before === "full" || before === undefined)) projects.set(ws.id, after);
  }
  const targets = new Map<Id, "read-only" | "standard">();
  if (projects.size) {
    const tasks = store.listTasks().filter(t => !t.archivedAt && !t.remote);
    const roots: Id[] = [];
    for (const task of tasks) {
      const scope = projects.get(task.workspaceId);
      if (scope) targets.set(task.id, scope);
      if (scope === "read-only") roots.push(task.id);
    }
    if (roots.length) for (const id of descendantIds(store, tasks, roots)) targets.set(id, "read-only");
  }
  return { projects, targets };
}

export function saveExecutionPolicy(store: Store, input: unknown): ExecutionPolicy {
  const p = input as { expected: unknown; value: unknown };
  if (!p || !valid(p.expected) || !valid(p.value)) throw new HostError("bad_request", "请检查执行权限设置。");
  const prior = readExecutionPolicy(store);
  if (prior.ownerBased && (!p.value.ownerBased || p.value.projects.length || !p.value.defaultMode || p.value.defaultMode === "limited"))
    throw new HostError("bad_request", "请更新客户端，只能设置新会话和新机器人的默认权限。");
  if (!isDeepStrictEqual(prior, p.expected)) throw new HostError("conflict", "其他窗口已修改执行权限，请刷新后重试。");
  for (const row of p.value.projects) {
    const w = store.getWorkspace(row.workspaceId);
    if ((!w || w.builtin || w.archivedAt || w.path !== row.path) && !p.expected.projects.some(r => isDeepStrictEqual(r, row))) {
      throw new HostError("conflict", "项目目录发生变化，请重新选择项目。");
    }
  }
  const { projects, targets } = narrowingTargets(store, prior, p.value);
  store.setKv(key, JSON.stringify(p.value));
  if (!isDeepStrictEqual(prior, p.value)) bumpTightenEpoch(store, POLICY_VERSION_KEY);
  for (const [id, scope] of projects) if (scope === "read-only") bumpTightenEpoch(store, TIGHTEN_EPOCH_PREFIX + id);
  for (const [id, scope] of targets) {
    const task = store.getTask(id);
    if (task && !task.archivedAt && !task.remote) withdrawExecution(store, task, scope, true, true);
  }
  return p.value;
}

export function projectExecutionRule(store: Store, workspaceId: Id) {
  const policy = readExecutionPolicy(store);
  const ws = store.getWorkspace(workspaceId);
  if (!ws || ws.archivedAt) return;
  const setting = executionRule(policy, ws);
  if (!setting && policy.projects.some(r => r.workspaceId === workspaceId)) throw new HostError("conflict", "项目目录已变更，请重新确认执行权限。");
  return setting;
}

/** Scope binding for a writable single-task exception. Archiving/reopening, handover, or project change invalidates it. */
export function taskWritableScope(store: Store, task: Task): string | undefined {
  if (task.archivedAt || task.remote) return;
  const ws = store.getWorkspace(task.workspaceId);
  if (!ws || ws.archivedAt) return;
  let pathIdentity: unknown = [ws.id, ws.path];
  if (!ws.builtin) {
    try {
      const path = realpathSync.native(ws.path);
      const stat = statSync(path, { bigint: true });
      pathIdentity = [ws.id, path, String(stat.dev), String(stat.ino)];
    } catch { return; }
  }
  return executionDigest([
    task.id,
    pathIdentity,
    task.managerTaskId ?? null,
    task.holderBot?.id ?? null,
    task.holderGeneration ?? 0,
    store.getKv("execution.epoch:" + task.id)?.value ?? null,
  ]);
}

export function readTaskExecutionRecord(store: Store, taskId: Id | null): TaskExecutionRecord | undefined {
  if (!taskId) return;
  const raw = store.getKv(taskExecutionKey(taskId))?.value;
  if (!raw) return;
  try {
    const record = JSON.parse(raw) as TaskExecutionRecord;
    if (record?.mode === "read-only") return record;
    if ((record?.mode === "standard" || record?.mode === "full") && record.scope && Number.isInteger(record.tightenEpoch) &&
        typeof record.confirmedAt === "string" && Number.isFinite(Date.parse(record.confirmedAt))) return record;
  } catch { /* Keep the damaged record untouched. Never take a missing scope as authority. */ }
  return { mode: "read-only", tightenEpoch: -1, includeChildren: true, confirmedAt: "" };
}

/** Single source of truth for a task's effective execution permission (2026-12-28).
 * Ancestor read-only locks all descendants; writable exceptions cover only the project default and auto-expire on scope change or re-tightening. */
function localTaskExecution(store: Store, taskId: Id | null, session?: Session, workItemId?: WorkItem): EffectiveTaskExecution {
  const task = taskId ? store.getTask(taskId) : undefined;
  if (!task) return { choice: "inherit", isException: false, needsReconfirm: false, includeChildren: false };
  const proj = initialRule(store, task, session, workItemId);
  const epoch = currentTightenEpoch(store, task.workspaceId);
  const own = readTaskExecutionRecord(store, task.id);

  // Walk ancestor chain from root down to direct parent (cycle-safe).
  const ancestors: Task[] = [];
  const seen = new Set<Id>([task.id]);
  for (let parentId = task.managerTaskId; parentId; ) {
    if (seen.has(parentId)) break;
    seen.add(parentId);
    const parent = store.getTask(parentId);
    if (!parent) break;
    ancestors.unshift(parent);
    parentId = parent.managerTaskId;
  }

  let inheritedException: { mode: WriteMode; workspaceId: Id } | undefined;
  for (const anc of ancestors) {
    const ancProj = initialRule(store, anc);
    const ancEpoch = currentTightenEpoch(store, anc.workspaceId);
    const ancOwn = readTaskExecutionRecord(store, anc.id);
    if (ancOwn?.mode === "read-only") {
      return {
        mode: "read-only", source: "ancestor", choice: own?.mode ?? "inherit", isException: false, needsReconfirm: false,
        lockedByAncestor: { taskId: anc.id, title: anc.title || "上级任务" },
        includeChildren: own?.mode === "read-only" ? true : !!own?.includeChildren,
        projectMode: proj?.mode, projectSource: proj?.source,
      };
    }
    const ancScopeValid = !!ancOwn && !!ancOwn.scope && ancOwn.scope === taskWritableScope(store, anc);
    const ancNeedsReconfirm = ancScopeValid && ancOwn.tightenEpoch < ancEpoch;
    const ancHasActiveWrite = ancScopeValid && !ancNeedsReconfirm;
    if (ancNeedsReconfirm || !ancHasActiveWrite && !(inheritedException && inheritedException.workspaceId === anc.workspaceId) && ancProj?.mode === "read-only") {
      return {
        mode: "read-only", source: "ancestor", choice: own?.mode ?? "inherit", isException: false, needsReconfirm: false,
        lockedByAncestor: { taskId: anc.id, title: anc.title || "上级任务" },
        includeChildren: own?.mode === "read-only" ? true : !!own?.includeChildren,
        projectMode: proj?.mode, projectSource: proj?.source,
      };
    }
    if (ancHasActiveWrite && ancOwn.includeChildren) {
      inheritedException = { mode: ancOwn.mode as WriteMode, workspaceId: anc.workspaceId };
    }
  }

  if (own?.mode === "read-only") {
    return {
      mode: "read-only", source: "task", choice: "read-only", isException: false, needsReconfirm: false,
      includeChildren: true, projectMode: proj?.mode, projectSource: proj?.source,
    };
  }

  if (own) {
    const scopeValid = !!own.scope && own.scope === taskWritableScope(store, task);
    if (scopeValid) {
      const needsReconfirm = own.tightenEpoch < epoch;
      if (needsReconfirm) {
        return {
          mode: "read-only", source: proj?.source ?? "project", choice: own.mode, isException: false, needsReconfirm: true,
          includeChildren: !!own.includeChildren, projectMode: proj?.mode, projectSource: proj?.source,
        };
      }
      const isException = !proj || executionModeRank(own.mode) > executionModeRank(proj.mode) || proj.mode === "read-only";
      return {
        mode: own.mode, source: "task", choice: own.mode, isException, needsReconfirm: false,
        includeChildren: !!own.includeChildren, projectMode: proj?.mode, projectSource: proj?.source,
      };
    }
  }

  if (inheritedException && inheritedException.workspaceId === task.workspaceId) {
    const isException = !proj || executionModeRank(inheritedException.mode) > executionModeRank(proj.mode) || proj.mode === "read-only";
    return {
      mode: inheritedException.mode, source: "ancestor", choice: "inherit", isException, needsReconfirm: false,
      includeChildren: false, projectMode: proj?.mode, projectSource: proj?.source,
    };
  }

  return {
    mode: proj?.mode, source: proj?.source, choice: "inherit", isException: false, needsReconfirm: false,
    includeChildren: false, projectMode: proj?.mode, projectSource: proj?.source,
  };
}

/** Relay managers are created alongside the original task. Their management parents
 * alone cannot express the work's source or its original ceiling. */
const relayPrefix = "execution.relay:";
const holdKey = (id: Id) => `execution.revoked:${id}`;
const changeKey = (id: Id) => `execution.revision:${id}`;
type RelayBinding = { sourceId: Id; scope: string; mode?: ExecutionMode; sessionId?: Id };

export function originatingLimit(store: Store, source: Task, sessionId?: Id) {
  if (!sessionId || source.lead || source.botId || source.holderBot) return;
  const session = store.getSession(sessionId);
  if (!session || session.taskId !== source.id || session.archivedAt || session.writer !== "workbench") return "read-only" as const;
  return narrowerExecutionMode(session.options.executionPin, sessionExecutionMode(session.options));
}

function readRelay(store: Store, id: Id): RelayBinding | undefined {
  const raw = store.getKv(relayPrefix + id)?.value;
  if (!raw) return;
  try {
    const binding = JSON.parse(raw) as RelayBinding;
    if (binding.sourceId && binding.scope && (binding.mode == null || isExecutionMode(binding.mode))) return binding;
  } catch { /* A damaged source must never become an unbounded root. */ }
  throw new HostError("conflict", "接力来源记录异常，请从原任务重新安排。");
}

export function relayExecutionStamp(store: Store, sourceId: Id): string {
  const inputs: unknown[] = [];
  const seen = new Set<Id>();
  const pending = [sourceId];
  while (pending.length) {
    const id = pending.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const task = store.getTask(id);
    if (!task || task.archivedAt || task.remote) return "";
    const binding = readRelay(store, id);
    inputs.push([id, taskWritableScope(store, task), task.lead, task.managerTaskId, taskExecutionPermission(store, id),
      currentTightenEpoch(store, task.workspaceId), initialRule(store, task), readTaskExecutionRecord(store, id),
      store.getKv(changeKey(id))?.value, store.getKv(holdKey(id))?.value, store.getKv(grantKey(id, !!task.lead))?.value, binding]);
    if (task.managerTaskId) pending.push(task.managerTaskId);
    if (binding) pending.push(binding.sourceId);
  }
  return executionDigest(inputs);
}

export function relayExecutionLimit(store: Store, sourceId: Id): ExecutionMode | undefined {
  const task = store.getTask(sourceId);
  if (!task || task.archivedAt || task.remote || taskExecutionPermission(store, sourceId) === "read-only") return "read-only";
  const eff = effectiveTaskExecution(store, sourceId);
  if (eff.mode === "read-only") return "read-only";
  if (task.botId) return narrowerExecutionMode(eff.mode, botMode(store, task.botId));
  if (task.lead) return dispatchExecutionRule(store, task, task.workspaceId)?.mode;
  const card = executionGrant(store, sourceId);
  if (card) return card.overrideBotDefault ? narrowerExecutionMode(card.mode, "standard") : card.mode;
  if (taskExecutionPermission(store, sourceId) === "workspace-write") return narrowerExecutionMode(eff.mode, "limited");
  // A single-card exception cannot silently become an exception for the new team.
  return narrowerExecutionMode(eff.mode, eff.projectMode);
}

export function bindRelayExecution(store: Store, sourceId: Id, targetId: Id, transfer?: "attach-original", sessionId?: Id): void {
  if (sourceId === targetId) return;
  const source = store.getTask(sourceId), target = store.getTask(targetId);
  const scope = source && taskWritableScope(store, source);
  if (!target || !scope || !source || source.workspaceId !== target.workspaceId && !source.botId)
    throw new HostError("conflict", "接力来源或项目已变化，请重新确认原任务。");
  const prior = readRelay(store, targetId);
  // A release may move the original card *under* the freshly created manager.
  // Only the checked, synchronous attach step may refresh that single edge.
  const attaching = transfer === "attach-original" && prior?.sourceId === sourceId && target.lead && source.managerTaskId === targetId;
  if (prior && (prior.sourceId !== sourceId || prior.scope !== scope && !attaching)) throw new HostError("conflict", "接力来源已改变，不能沿用旧的派工授权。");
  const limit = attaching ? localTaskExecution(store, sourceId).mode : relayExecutionLimit(store, sourceId);
  const mode = narrowerExecutionMode(prior?.mode, narrowerExecutionMode(limit, originatingLimit(store, source, sessionId)));
  store.setKv(relayPrefix + targetId, JSON.stringify({ sourceId, scope, mode, sessionId }));
}

function sourceCeiling(store: Store, task: Task): { mode?: ExecutionMode; lock?: Task } {
  let mode: ExecutionMode | undefined;
  const pending: Task[] = [task];
  const seen = new Set<Id>();
  while (pending.length) {
    const item = pending.pop()!;
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    const parent = item.managerTaskId && store.getTask(item.managerTaskId);
    if (parent) pending.push(parent);
    const binding = readRelay(store, item.id);
    if (!binding) continue;
    const origin = store.getTask(binding.sourceId);
    if (!origin || binding.scope !== taskWritableScope(store, origin)) return { mode: "read-only", lock: origin ?? item };
    mode = narrowerExecutionMode(mode, originatingLimit(store, origin, binding.sessionId));
    if (mode === "read-only") return { mode, lock: origin };
    if (origin.id === task.id && origin.managerTaskId === item.id) {
      mode = narrowerExecutionMode(mode, binding.mode);
      continue;
    }
    if (origin.botId) mode = narrowerExecutionMode(mode, botMode(store, origin.botId));
    const base = localTaskExecution(store, origin.id);
    const grant = rawExecutionGrant(store, origin.id, !!origin.lead);
    const stale = grant && (grant.tightenEpoch ?? 0) < currentTightenEpoch(store, origin.workspaceId);
    const restricted = base.mode === "read-only" || taskExecutionPermission(store, origin.id) === "read-only" || !!store.getKv(holdKey(origin.id)) || stale;
    const active = restricted ? "read-only" : grant?.overrideBotDefault ? narrowerExecutionMode(grant.mode, "standard")
      : grant?.mode ?? narrowerExecutionMode(base.mode, base.projectMode);
    mode = narrowerExecutionMode(mode, narrowerExecutionMode(binding.mode, active));
    if (mode === "read-only") return { mode, lock: origin };
    pending.push(origin);
  }
  return { mode };
}

export function effectiveTaskExecution(store: Store, taskId: Id | null, session?: Session, workItemId?: WorkItem): EffectiveTaskExecution {
  const base = localTaskExecution(store, taskId, session, workItemId);
  const task = taskId && store.getTask(taskId);
  if (!task || base.lockedByAncestor) return base;
  const { mode, lock } = sourceCeiling(store, task);
  if (lock) return { ...base, mode: "read-only", source: "ancestor", lockedByAncestor: { taskId: lock.id, title: lock.title || "原任务" }, isException: false };
  const hold = !task.lead && store.getKv(holdKey(task.id))?.value;
  if (hold) return { ...base, mode: "read-only", isException: false, needsReconfirm: hold !== "manual" };
  if (!task.lead && taskExecutionPermission(store, task.id) === "read-only") return { ...base, mode: "read-only", isException: false };
  return mode ? { ...base, mode: narrowerExecutionMode(base.mode, mode) } : base;
}

export function isTaskEffectivelyReadOnly(store: Store, taskId: Id | null): boolean {
  if (!taskId) return false;
  if (taskExecutionPermission(store, taskId) === "read-only") return true;
  return effectiveTaskExecution(store, taskId).mode === "read-only";
}

/** Narrowing applies to work already assigned, including work started by a separate
 * relay manager. A later relaxation only changes tasks explicitly confirmed again. */
function withdrawExecution(store: Store, task: Task, scope: "read-only" | "standard", includeTask: boolean, projectChange = false) {
  const id = task.id;
  bumpTightenEpoch(store, withdrawalKey(id));
  const record = readTaskExecutionRecord(store, id);
  if (includeTask && record && record.mode !== "read-only") {
    if (scope === "read-only") store.setKv(taskExecutionKey(id), JSON.stringify({ ...record, tightenEpoch: -1 }));
    else if (record.mode === "full") store.setKv(taskExecutionKey(id), JSON.stringify({ ...record, mode: scope }));
  }
  if (task.lead || taskExecutionPermission(store, id) === "workspace-write") {
    if (scope === "read-only") store.setKv(holdKey(id), task.lead ? "future" : "card");
    else {
      const grant = rawExecutionGrant(store, id, !!task.lead);
      if (grant?.mode === "full") store.setKv(grantKey(id, !!task.lead), JSON.stringify({ ...grant, mode: scope }));
    }
  }
  const relay = readRelay(store, id);
  if (relay) store.setKv(relayPrefix + id, JSON.stringify({ ...relay, mode: narrowerExecutionMode(relay.mode, scope) }));
  for (const session of store.listSessions({ taskId: id })) {
    if (session.archivedAt || session.runtime === "remote") continue;
    // A grant for a specific native thread must not survive the re-opening of its task.
    const leadKey = "codex-lead-grant:" + session.id;
    if (task.lead && store.getKv(leadKey) && (scope === "read-only" || session.options.permission === "full-auto")) {
      store.deleteKv(leadKey);
      store.updateSession(session.id, { options: { ...session.options, permission: "read-only" } });
    } else if (scope === "standard" && session.runtime === "codex" && session.options.permission === "full-auto" &&
        taskExecutionPermission(store, id) === "workspace-write" && rawExecutionGrant(store, id)?.mode === "standard") {
      store.updateSession(session.id, { options: { ...session.options, permission: "workspace-write", executionMode: "standard" } });
    } else if (projectChange && !task.lead && !task.botId && !task.holderBot && !taskExecutionPermission(store, id)) {
      // Remember the reduced ceiling without rewriting the user's native approval preference.
      // A subsequent change to the project default must not revive an old conversation's full access.
      const prior = sessionExecutionMode(session.options);
      if (!prior || executionModeRank(scope) < executionModeRank(prior))
        store.updateSession(session.id, { options: { ...session.options, executionMode: scope } });
    }
  }
}

/** A desktop restriction on a development card leaves its duty and its original thread bindings intact.
 * The person's next explicit choice may lift this restriction, but never an upstream lock. */
export function cardModeCeiling(store: Store, task: Task): ExecutionMode {
  const local = localTaskExecution(store, task.id);
  const held = store.getKv(holdKey(task.id))?.value;
  if (task.lead || taskExecutionPermission(store, task.id) !== "workspace-write" ||
      local.lockedByAncestor || local.needsReconfirm || local.mode === "read-only" ||
      (held && held !== "manual" && !canReauthorizeCard(store, task))) return "read-only";
  const personalChoice = task.holderBot && local.source === "default" && local.mode === "standard" &&
    botMode(store, task.holderBot.id) === "standard" && readExecutionPolicy(store).ownerBased;
  const limit = local.source === "task" || local.source === "ancestor" || task.holderBot && !personalChoice ? local.mode : undefined;
  return narrowerExecutionMode(limit, sourceCeiling(store, task).mode) ?? "full";
}

export function restrictCardWrites(store: Store, task: Task) {
  if (cardModeCeiling(store, task) === "read-only") throw new HostError("read_only", "这张卡已限制写入。");
  store.setKv(holdKey(task.id), "manual");
  bumpTightenEpoch(store, withdrawalKey(task.id));
}

export function futureRevoked(store: Store, id: Id) {
  return store.getKv(holdKey(id))?.value === "future";
}

/** A suspended writable card can be reauthorized independently once all upstream
 * restrictions are cleared. A read-only review can never turn into a writer. */
export function canReauthorizeCard(store: Store, task: Task) {
  if (store.getKv(holdKey(task.id))?.value !== "card" || taskExecutionPermission(store, task.id) !== "workspace-write") return false;
  const base = localTaskExecution(store, task.id);
  return !base.lockedByAncestor && base.mode !== "read-only" && sourceCeiling(store, task).mode !== "read-only";
}

function taskSettingRevision(store: Store, taskId: Id, inFlight: ExecutionImpactEntry[]) {
  return executionDigest([store.getKv(POLICY_VERSION_KEY)?.value, relayExecutionStamp(store, taskId), taskSubtreeIds(store, taskId).sort().map(id => {
    const t = store.getTask(id);
    return [id, t?.holderGeneration, t?.managerTaskId, t?.workspaceId, t?.title, t?.column, store.getKv(changeKey(id))?.value,
      store.getKv(holdKey(id))?.value, store.getKv(grantKey(id, !!t?.lead))?.value, withdrawalVersion(store, id),
      store.getKv("execution.batch:" + id)?.value, store.getKv(TASK_WORKTREE_PREFIX + taskWorktreeOwner(store, id))?.value,
      store.listSessions({ taskId: id }).filter(s => !s.archivedAt).map(s =>
        [s.id, s.profileId, s.runtimeRef, s.cwd, s.writer, s.options.permission, s.options.executionPin, s.options.executionMode])];
  }), inFlight]);
}

export function saveTaskExecutionSetting(store: Store, task: Task, update: TaskExecutionUpdate, fromSettings = false): EffectiveTaskExecution {
  if (!update || !isTaskExecutionChoice(update.choice)) throw new HostError("bad_request", "请选择有效的任务执行权限。");
  if (task.archivedAt || task.remote) throw new HostError("conflict", "已归档或远程任务不能调整本地执行权限。");
  const current = effectiveTaskExecution(store, task.id);
  const proj = initialRule(store, task);
  const next = update.choice === "inherit" ? proj?.mode : update.choice;
  if (task.holderBot && !task.lead && next && proj && executionModeRank(next) > executionModeRank(proj.mode))
    throw new HostError("read_only", "不能通过任务设置提高机器人的权限。");
  const higher = next !== "read-only" && (current.needsReconfirm || (current.mode !== undefined &&
    (!next || executionModeRank(next) > executionModeRank(current.mode))) ||
    update.choice !== "inherit" && isElevatedExecutionMode(update.choice, proj?.mode) ||
    !!update.includeChildren && !current.includeChildren);
  if (current.lockedByAncestor && update.choice !== "read-only") {
    throw new HostError("read_only", `上级任务「${current.lockedByAncestor.title}」当前为只读，子任务不能放宽执行权限。`);
  }
  if (higher && update.confirmElevation !== true && !(current.needsReconfirm && update.reconfirm === true)) {
    throw new HostError("bad_request", "提高任务执行权限须由本人明确确认范围和结束条件。");
  }
  if (fromSettings) {
    const preview = taskExecutionView(store, task.id);
    if ((higher || update.revision !== undefined || preview.inFlight.length || preview.affected?.length) && update.revision !== preview.revision) {
      throw new HostError("conflict", "权限、任务范围或运行状态已变化，请刷新后重新确认。");
    }
    if (higher && preview.tightening) throw new HostError("conflict", "原有工作尚未确认停止，请先完成收紧再放宽权限。");
  }
  if (fromSettings && update.includeChildren && update.choice !== "read-only" && !(current.includeChildren && current.mode !== "read-only" && update.choice === current.choice)) {
    throw new HostError("bad_request", "请在主控的下级执行卡中分别确认已有卡和后续派工范围。");
  }
  if (update.choice === "inherit") {
    store.deleteKv(taskExecutionKey(task.id));
  } else {
    const scope = update.choice === "read-only" ? undefined : taskWritableScope(store, task);
    if (update.choice !== "read-only" && !scope) throw new HostError("conflict", "当前任务不在可单独授权的本地任务范围内。");
    const record: TaskExecutionRecord = {
      mode: update.choice, includeChildren: update.choice === "read-only" || !!update.includeChildren, scope,
      tightenEpoch: currentTightenEpoch(store, task.workspaceId), confirmedAt: new Date().toISOString(),
    };
    store.setKv(taskExecutionKey(task.id), JSON.stringify(record));
  }
  bumpTightenEpoch(store, changeKey(task.id));
  if (next === "read-only" || next === "standard" && current.mode === "full") {
    for (const id of taskSubtreeIds(store, task.id)) {
      const member = store.getTask(id);
      if (member && !member.archivedAt && !member.remote) withdrawExecution(store, member, next, id !== task.id);
    }
  }
  return effectiveTaskExecution(store, task.id);
}

/** Collect descendants of a task (including the task itself). */
export function taskSubtreeIds(store: Store, rootId: Id): Id[] {
  // Used when an active turn updates. Do not project every unrelated task and its bot metadata.
  const links = store.db.prepare("SELECT id, manager_task_id AS managerTaskId FROM tasks WHERE manager_task_id IS NOT NULL AND archived_at IS NULL").all() as Array<{ id: string; managerTaskId: string }>;
  return descendantIds(store, links, [rootId]);
}

function descendantIds(store: Store, tasks: readonly { id: Id; managerTaskId?: Id | null }[], roots: Id[]): Id[] {
  const children = new Map<Id, Id[]>();
  for (const t of tasks) {
    if (!t.managerTaskId) continue;
    const list = children.get(t.managerTaskId) ?? [];
    list.push(t.id);
    children.set(t.managerTaskId, list);
  }
  for (const row of store.listKv(relayPrefix)) {
    const id = row.key.slice(relayPrefix.length);
    const binding = readRelay(store, id);
    if (binding) children.set(binding.sourceId, [...(children.get(binding.sourceId) ?? []), id]);
  }
  const out: Id[] = [];
  const queue = [...roots];
  const seen = new Set<Id>();
  for (const id of queue) {
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    for (const child of children.get(id) ?? []) queue.push(child);
  }
  return out;
}

export function collectInFlightWrites(store: Store, taskIds: readonly Id[]): ExecutionImpactEntry[] {
  const entries: ExecutionImpactEntry[] = [];
  for (const id of taskIds) {
    const task = store.getTask(id);
    if (!task || task.archivedAt || task.remote) continue;
    const title = task.title || "未命名任务";
    for (const s of store.listSessions({ taskId: id })) {
      if (s.archivedAt || s.holderRetired || s.runtime === "remote") continue;
      if (s.status === "running" || s.status === "awaiting-answer" || s.status === "awaiting-approval") {
        const turn = store.findItems(s.id, "turn", {}, { newest: true, limit: 1 })[0];
        const active = turn?.type === "turn" && turn.state === "running" ? turn : undefined;
        const receipt = active?.request?.execution;
        const mode = receipt?.verified ? receipt.mode : leadTurnFull(store, s) ? "full" : active ? undefined : sessionExecutionMode(s.options);
        if (mode !== "read-only") entries.push({ kind: "running-turn", taskId: id, title, sessionId: s.id, reference: active?.turnId, mode,
          detail: mode ? "正在执行，将请求停止超出新权限的工作" : "本轮权限尚未核实，将请求停止" });
      }
      if (s.status === "awaiting-approval") {
        const ids = store.findItems(s.id, "approval", { state: "pending" }).map(item => item.id);
        entries.push({ kind: "pending-approval", taskId: id, title, sessionId: s.id, reference: executionDigest(ids), detail: "待处理的写入审批将失效" });
      }
      if (pendingExecutionCommand(store, s.id)) {
        entries.push({ kind: "background", taskId: id, title, sessionId: s.id, reference: store.getKv("execution.stopping:" + s.id)?.value ??
          executionDigest(["running", "pending"].flatMap(state => store.findItems(s.id, "background", { state }).map(item => item.id))), detail: "存在尚未确认停止的命令" });
      }
      if (s.writer === "terminal-handoff" || s.writer === "terminal-shared") {
        entries.push({ kind: "terminal", taskId: id, title, sessionId: s.id, detail: "已接管本地终端，尚未收回" });
      }
      if (s.goal?.status === "active" || s.wake?.loop || s.wake?.limit?.autoContinue) {
        entries.push({ kind: "auto-wake", taskId: id, title, sessionId: s.id, detail: "已开启自动续跑或循环唤醒" });
      }
    }
  }
  return entries;
}

export function taskTighteningStatus(store: Store, taskId: Id): { tightening: boolean; reasons: string[]; inFlight: ExecutionImpactEntry[] } {
  const ids = taskSubtreeIds(store, taskId);
  const inFlight = collectInFlightWrites(store, ids);
  const mode = effectiveTaskExecution(store, taskId).mode;
  const blocking = inFlight.filter(e => {
    const revoked = withdrawalVersion(store, e.taskId);
    if (e.kind === "background" && e.sessionId && store.getKv("execution.stopping:" + e.sessionId)) return true;
    if (mode !== "read-only" && !(revoked && mode === "standard")) return false;
    return e.kind === "running-turn" ? mode === "read-only" || e.mode === "full" || !e.mode
      : e.kind === "background" || e.kind === "terminal" || e.kind === "auto-wake";
  });
  const reasons = [...new Set(blocking.map(e => e.detail))];
  return { tightening: reasons.length > 0, reasons, inFlight };
}

export function taskExecutionView(store: Store, taskId: Id): TaskExecutionView {
  const task = store.getTask(taskId);
  if (!task || task.archivedAt || task.remote) throw new HostError("not_found", "找不到对应的本地任务。");
  const ws = store.getWorkspace(task.workspaceId);
  const eff = effectiveTaskExecution(store, task.id);
  const tight = taskTighteningStatus(store, task.id);
  const hasChildren = store.listTasks().some(t => t.managerTaskId === task.id && !t.archivedAt && !t.remote);
  const affected = executionImpacts(store, taskSubtreeIds(store, task.id)).filter(e => e.taskId !== task.id || e.kind !== "task");
  return {
    revision: taskSettingRevision(store, task.id, [...tight.inFlight, ...affected]),
    affected,
    taskId: task.id,
    workspaceId: task.workspaceId,
    workspaceName: ws?.name ?? "公共目录",
    choice: eff.choice,
    effectiveMode: eff.mode,
    source: eff.source,
    isException: eff.isException,
    needsReconfirm: eff.needsReconfirm,
    lockedByAncestor: eff.lockedByAncestor,
    tightening: tight.tightening,
    tighteningReasons: tight.reasons,
    includeChildren: eff.includeChildren,
    hasChildren,
    isLead: !!task.lead,
    projectMode: eff.projectMode,
    projectSource: eff.projectSource,
    endingConditions: TASK_EXCEPTION_ENDING_CONDITIONS,
    inFlight: tight.inFlight,
  };
}

function executionImpacts(store: Store, taskIds: readonly Id[]): ExecutionImpactEntry[] {
  const exceptions: ExecutionImpactEntry[] = [];
  for (const id of taskIds) {
    const t = store.getTask(id);
    if (!t || t.archivedAt || t.remote) continue;
    const title = t.title || "未命名任务";
    const rec = readTaskExecutionRecord(store, t.id);
    if (rec && rec.mode !== "read-only" && rec.scope && rec.scope === taskWritableScope(store, t) && rec.tightenEpoch >= currentTightenEpoch(store, t.workspaceId)) {
      exceptions.push({ kind: "task", taskId: id, title, mode: rec.mode, detail: `任务单独授权 · ${EXECUTION_LABELS[rec.mode]}${rec.includeChildren ? "（含下级）" : ""}`, needsReconfirm: true });
    }
    if (t.lead) {
      const tree = rawExecutionGrant(store, id, true);
      if (!futureRevoked(store, id)) exceptions.push({ kind: "tree", taskId: id, title, mode: tree?.mode,
        detail: "后续开发卡 · " + (tree ? EXECUTION_LABELS[tree.mode] : "跟随项目"), needsReconfirm: true });
      for (const item of pendingLeadPatches(store, id)) {
        exceptions.push({ kind: "lead-patch", taskId: id, title, sessionId: item.sessionId, reference: item.id, detail: "待确认的文档修改将失效 · " + item.leadPatch.path });
      }
      for (const s of store.listSessions({ taskId: id })) {
        if (!s.archivedAt && store.getKv("codex-lead-grant:" + s.id))
          exceptions.push({ kind: "lead-manual", taskId: id, title, sessionId: s.id, mode: sessionExecutionMode(s.options), detail: "主控持续写入授权", needsReconfirm: true });
      }
    } else if (taskExecutionPermission(store, id) === "workspace-write" && !store.getKv(holdKey(id))) {
      const card = rawExecutionGrant(store, id);
      exceptions.push({ kind: "card", taskId: id, title, mode: card?.mode, detail: (card?.source === "person" ? "固定开发卡" : "已有开发卡") +
        (card ? " · " + EXECUTION_LABELS[card.mode] : ""), needsReconfirm: true });
    }
    const batchRaw = store.getKv("execution.batch:" + id)?.value;
    if (batchRaw) {
      const batch = JSON.parse(batchRaw) as { pending?: { summary?: string } };
      if (batch.pending) exceptions.push({ kind: "pending-batch", taskId: id, title, reference: executionDigest(batch.pending),
        detail: "将暂停排队调整 · " + (batch.pending.summary || "权限调整"), needsReconfirm: true });
    }
    const holderRaw = store.getKv(TASK_EXECUTOR_PREFIX + id)?.value;
    if (holderRaw) {
      const holder = JSON.parse(holderRaw) as { assignment?: { mode?: string } };
      if (holder.assignment?.mode === "project")
        exceptions.push({ kind: "bot-card", taskId: id, title, reference: executionDigest(holder.assignment), detail: "机器人持卡 · 按项目收紧" });
    }
  }
  return exceptions;
}

/** The same snapshot drives the confirmation and the withdrawal. Never interrupt an
 * unrelated read-only project just because another project's setting changed. */
export function policyChangePlan(store: Store, next: ExecutionPolicy) {
  if (!valid(next)) throw new HostError("bad_request", "请检查执行权限设置。");
  const prior = readExecutionPolicy(store);
  const { projects, targets } = narrowingTargets(store, prior, next);
  const ids = [...targets.keys()].sort();
  const exceptions = executionImpacts(store, ids).filter(e => targets.get(e.taskId) === "read-only" ||
    e.mode === "full" || e.kind === "pending-batch" || e.kind === "lead-patch");
  const inFlight = collectInFlightWrites(store, ids).filter(e => targets.get(e.taskId) === "read-only" || !e.mode || e.mode === "full");
  // The project may stay at full while the person withdraws only automatic lead access.
  // In that case keep all manual grants and worker cards intact.
  const stoppedLeads = new Map<Id, Id>();
  const removed = new Set(prior.projects.filter(row => row.leadFollows &&
    !next.projects.some(p => p.workspaceId === row.workspaceId && p.path === row.path && p.leadFollows)).map(row => row.workspaceId));
  if (removed.size) for (const task of store.listTasks()) {
    if (!task.lead || task.remote || task.archivedAt || targets.has(task.id) || !removed.has(task.workspaceId)) continue;
    for (const s of store.listSessions({ taskId: task.id })) {
      if (s.archivedAt || !leadTurnFull(store, s)) continue;
      stoppedLeads.set(s.id, task.id);
      const current = collectInFlightWrites(store, [task.id]).find(e => e.sessionId === s.id && e.kind === "running-turn");
      inFlight.push({ ...current, taskId: task.id, sessionId: s.id, kind: "running-turn", title: task.title,
        detail: "将停止主控正在使用完全访问的工作，已派出的卡不变" });
    }
  }
  const revision = executionDigest([store.getKv(POLICY_VERSION_KEY)?.value, prior, next, exceptions, inFlight,
    ids.map(id => [id, store.getKv(changeKey(id))?.value, store.getKv("execution.epoch:" + id)?.value, store.getKv(grantKey(id, false))?.value]),
    [...projects.keys()].sort().map(id => [id, store.getWorkspace(id)?.path])]);
  const preview: ExecutionPolicyPreview = {
    revision, exceptions, inFlight, tighteningToReadOnly: [...projects.values()].includes("read-only"),
    tighteningToStandard: [...projects.values()].includes("standard"), stopsLeadFullAccess: stoppedLeads.size > 0,
  };
  const widens = (from: ExecutionMode | undefined, to: ExecutionMode | undefined) =>
    from ? !to || executionModeRank(to) > executionModeRank(from) : to === "full";
  const requirePreview = !!exceptions.length || !!inFlight.length || widens(prior.defaultMode, next.defaultMode) ||
    store.listWorkspaces().some(ws => !ws.archivedAt && (widens(executionRule(prior, ws)?.mode, executionRule(next, ws)?.mode) ||
      (!executionRule(prior, ws)?.leadFollows && executionRule(next, ws)?.leadFollows)));
  return { preview, targets, requirePreview, stoppedLeads };
}

export function previewExecutionPolicyChange(store: Store, nextPolicy: ExecutionPolicy): ExecutionPolicyPreview {
  return policyChangePlan(store, nextPolicy).preview;
}

/** Model defaults are for personal desktop sessions. A Bot, delegated work or an
 * external order has its own authority and may not inherit a desktop full-access grant. */
type PersonalSession = Pick<Session, "taskId" | "workspaceId" | "startedBy" | "botLeadTerm" | "runtime">;
function personalExecutionTask(store: Store, session: PersonalSession) {
  if (!session.taskId || session.startedBy || session.botLeadTerm || session.runtime === "remote") return;
  const task = store.getTask(session.taskId);
  if (!task || task.lead || task.remote || task.botId || task.holderBot ||
      taskExecutionPermission(store, task.id) || isWorkOrderTask(store, task.id)) return;
  return task;
}

export function personalExecutionLimit(store: Store, session: PersonalSession) {
  const task = personalExecutionTask(store, session);
  if (!task) return;
  return effectiveTaskExecution(store, task.id).mode ?? (store.getKv(initialKey(task.id))?.value === "session" ? "full" : undefined);
}

/** Apply the confirmed exception at dispatch, without copying a revocable grant into the thread's permanent defaults. */
export function codexTaskWorkPermission(store: Store, s: Session, sentAt?: string) {
  if (s.runtime !== "codex" || s.kind !== "main" || s.parentId || s.archivedAt || s.writer !== "workbench" || s.options.standardPermissionPinned || s.options.executionPin) return;
  const task = personalExecutionTask(store, s);
  if (!task || task.managerTaskId || task.workspaceId !== s.workspaceId || task.archivedAt || store.getKv(TASK_EXECUTOR_PREFIX + task.id)) return;
  const effective = effectiveTaskExecution(store, task.id);
  if (effective.mode === "standard" && s.options.permission === "full-auto" && s.options.executionMode !== "read-only" && s.options.executionMode !== "limited") return "workspace-write";
  if (!effective.mode || effective.source !== "task" || effective.mode === "read-only" || s.options.executionMode === "limited") return;
  const record = readTaskExecutionRecord(store, task.id);
  // A legacy read-only thread may have been explicitly locked. Only follow a later desktop
  // choice when we know it started with the task or the old standard default.
  if (!s.options.followsTask && !(s.options.executionMode === "standard" && s.options.permission === "workspace-write")) return;
  if (record?.mode !== effective.mode || !record.confirmedAt || record.confirmedAt < s.createdAt || (sentAt && sentAt < record.confirmedAt)) return;
  if (sessionExecutionMode(s.options) === effective.mode) return;
  return executionPermissionId(effective.mode, "codex");
}

export function requireModelExecution(limit: ExecutionMode, runtime: SessionRuntime, requested?: string) {
  const resolved = modelExecution(limit, runtime, requested);
  if (!resolved) throw new HostError("read_only", requested && modelExecution(limit, runtime)
    ? "本次选择超出了「" + EXECUTION_LABELS[limit] + "」的范围。请跟随执行权限，或前往「执行权限」统一调整。"
    : "该渠道不支持「" + EXECUTION_LABELS[limit] + "」的限制。请换用兼容渠道，或前往「执行权限」统一调整。");
  return resolved;
}

export function executionDigest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** Only a local personal lead chain can use the desktop's execution defaults.
 * Pin every ancestor, including changes which leave the direct manager unchanged. */
export function executionScope(store: Store, card: Task): string | undefined {
  if (card.archivedAt || card.remote || (!card.lead && !card.managerTaskId)) return;
  const project = store.getWorkspace(card.workspaceId);
  if (!project || project.archivedAt || project.builtin) return;
  const chain: unknown[] = [];
  const seen = new Set<Id>();
  for (let current: Task | undefined = card; current; ) {
    if (seen.has(current.id) || current.remote || current.archivedAt || current.workspaceId !== card.workspaceId || isWorkOrderTask(store, current.id)) return;
    seen.add(current.id);
    const term = current.lead ? store.db.prepare("SELECT id, source FROM studio_bot_lead_terms WHERE task_id=? AND ended_at IS NULL").get(current.id) as { id: string; source: string } | undefined : undefined;
    chain.push([current.id, current.topicId, current.holderBot?.id, current.holderGeneration, current.leadMode, term?.id, store.getKv("execution.epoch:" + current.id)?.value]);
    if (!current.managerTaskId) {
      if (!current.lead || (current.leadMode !== "local" && (!term || !["manual", "user-message", "bot-request", "bot-proposal"].includes(JSON.parse(term.source).kind)))) return;
      break;
    }
    current = store.getTask(current.managerTaskId);
    if (!current?.lead) return;
  }
  try {
    const path = realpathSync.native(project.path);
    const stat = statSync(path, { bigint: true });
    const owner = taskWorktreeOwner(store, card.id);
    const checkout = store.getKv(TASK_WORKTREE_PREFIX + owner)?.value;
    const allocation = checkout && JSON.parse(checkout) as { id: string; baseCommit: string };
    return executionDigest([project.id, path, String(stat.dev), String(stat.ino), chain, owner,
      allocation && [allocation.id, allocation.baseCommit]]);
  } catch { return; }
}

export function rawExecutionGrant(store: Store, id: Id | null, tree = false): ExecutionGrant | undefined {
  const raw = id && store.getKv(grantKey(id, tree))?.value;
  if (!id || !raw) return;
  const task = store.getTask(id);
  if (!task || !!task.lead !== tree || (!tree && taskExecutionPermission(store, id) !== "workspace-write")) return;
  const record: ExecutionGrant = JSON.parse(raw);
  if (!record?.scope || record.scope !== executionScope(store, task)) return;
  if (record.mode !== "standard" && record.mode !== "limited" && record.mode !== "full") throw new HostError("conflict", "执行授权记录异常，请重新确认。");
  return record;
}

export function executionGrant(store: Store, id: Id | null, tree = false): ExecutionGrant | undefined {
  const record = rawExecutionGrant(store, id, tree);
  if (!record || !id) return;
  const task = store.getTask(id)!;
  if (store.getKv(holdKey(id)) || effectiveTaskExecution(store, id).mode === "read-only") return;
  if ((record.tightenEpoch ?? 0) < currentTightenEpoch(store, task.workspaceId)) return;
  const ceiling = sourceCeiling(store, task).mode;
  if (ceiling === "read-only") return;
  if (ceiling && executionModeRank(ceiling) < executionModeRank(record.mode)) return { ...record, mode: ceiling };
  return record;
}

export function saveExecutionGrant(store: Store, task: Task, value: Omit<ExecutionGrant, "scope"> | undefined) {
  const target = grantKey(task.id, !!task.lead);
  if (!value) { store.deleteKv(target); return; }
  const scope = executionScope(store, task);
  if (!scope) throw new HostError("conflict", "当前任务不在本人授权的本地任务范围内。");
  if (["tree", "person", "batch"].includes(value.source)) store.deleteKv(holdKey(task.id));
  store.setKv(target, JSON.stringify({ ...value, scope, tightenEpoch: currentTightenEpoch(store, task.workspaceId) }));
}

export function dispatchExecutionRule(store: Store, manager: Task, workspaceId: Id, holderMode?: ExecutionMode) {
  const eff = effectiveTaskExecution(store, manager.id);
  if (eff.mode === "read-only" || futureRevoked(store, manager.id)) return { mode: "read-only" as const, source: (eff.source === "task" || eff.source === "ancestor" ? "tree" : eff.projectSource ?? "project") as "tree" | "project" | "default" };
  // Cross-project dispatch never inherits a single-task exception from another workspace.
  const target = holderMode ? { mode: holderMode, source: "default" as const } : projectExecutionRule(store, workspaceId);
  const ceiling = sourceCeiling(store, manager).mode;
  const limitedDefault = () => {
    const localLimit = eff.source === "task" && !eff.includeChildren && (eff.mode === "standard" || eff.mode === "limited") ? eff.mode : undefined;
    const cap = narrowerExecutionMode(ceiling, localLimit);
    if (cap && (!target || executionModeRank(cap) < executionModeRank(target.mode))) return { mode: cap, source: "tree" as const };
    return target;
  };
  if (manager.workspaceId !== workspaceId) return limitedDefault();
  if (!executionScope(store, manager)) {
    if (eff.mode && eff.source === "task" && eff.includeChildren) return { mode: eff.mode, source: "tree" as const };
    return limitedDefault();
  }
  for (let ancestor: Task | undefined = manager; ancestor; ancestor = ancestor.managerTaskId ? store.getTask(ancestor.managerTaskId) : undefined) {
    const grant = executionGrant(store, ancestor.id, true);
    if (futureRevoked(store, ancestor.id)) return { mode: "read-only" as const, source: "tree" as const };
    if (grant) return { mode: narrowerExecutionMode(grant.mode, narrowerExecutionMode(holderMode, ceiling))!, source: "tree" as const };
  }
  if (eff.mode && (eff.source === "task" || eff.source === "ancestor") && (eff.includeChildren || eff.source === "ancestor")) {
    return { mode: eff.mode, source: "tree" as const };
  }
  return limitedDefault();
}

/** A device or a scheduled job must not pick up an authorization later given
 * to an existing card on the desktop, including when opening a second session. */
export function usesDesktopExecution(store: Store, task: Task, paired?: {
  device: Id; grant: string;
  initial: { device: Id; grant: string; taskId: Id; botId: Id; generation: number; sessionId: Id; mode: ExecutionMode;
    scope: string; policy: string; withdrawn?: string };
}): boolean {
  if (store.getKv("execution.wait:" + task.id) || executionGrant(store, task.id, !!task.lead)) return true;
  const own = readTaskExecutionRecord(store, task.id);
  if (own && own.mode !== "read-only") return true;
  if (task.lead && readTaskExecutionRecord(store, task.id)) return true;
  const holder = store.getKv(TASK_EXECUTOR_PREFIX + task.id)?.value;
  if (!paired && holder && JSON.parse(holder).assignment?.mode === "project") return true;
  const sessions = store.listSessions({ taskId: task.id }).filter(s => !s.archivedAt && !s.holderRetired);
  if (paired) {
    // Only the host's original, confirmed device assignment can carry its own unchanged Bot grant.
    // A later desktop setting, even a temporary relaxation that has since been removed, invalidates it.
    const first=paired.initial;
    const s=sessions.find(row=>row.id===first.sessionId);
    const executor=holder && JSON.parse(holder);
    // assignedExecutor records "project" for an explicit Bot mode too. Check the original Bot setting,
    // not only this compatibility field, before distinguishing it from desktop project-following access.
    const row=store.db.prepare("SELECT data FROM studio_bots WHERE id=?").get(first.botId);
    const bot=row && JSON.parse(String(row.data)) as BotInput;
    if (!paired.device || !paired.grant || first.device!==paired.device || first.grant!==paired.grant ||
        first.taskId!==task.id || !first.botId || task.holderBot?.id!==first.botId || task.holderGeneration!==first.generation ||
        task.lead || task.managerTaskId || task.holderSwitch || task.archivedAt || task.remote ||
        !s || s.kind!=="main" || s.parentId || s.startedBy || s.workspaceId!==task.workspaceId || s.writer!=="workbench" ||
        !executor || executor.bot.id!==first.botId || executor.generation!==first.generation || executor.profileId!==s.profileId ||
        !bot || bot.assignmentPolicy?.mode==="project" || bot.executionMode!==first.mode || botMode(store,first.botId)!==first.mode ||
        executor.assignment?.workspaceId!==task.workspaceId || executor.assignment?.mode!=="project" ||
        executor.options.executionMode!==first.mode || s.options.executionMode!==first.mode ||
        !first.scope || first.scope!==relayExecutionStamp(store,task.id) || first.policy!==executionPolicyRevision(store) ||
        first.withdrawn!==withdrawalVersion(store,task.id) || own || store.getKv(holdKey(task.id)) || store.getKv(changeKey(task.id)) ||
        store.getKv(grantKey(task.id,true)) || store.getKv(grantKey(task.id,false))) return true;
  }
  return sessions.some(s => s.id!==paired?.initial.sessionId && (s.options.executionMode || task.lead && s.options.permission === "full-auto"));
}

export function pendingExecutionCommand(store: Store, sessionId: Id): boolean {
  return !!store.getKv("execution.stopping:" + sessionId) ||
    !!store.findItems(sessionId, "background", { state: "running" }, { limit: 1 }).length ||
    !!store.findItems(sessionId, "background", { state: "pending" }, { limit: 1 }).length;
}
