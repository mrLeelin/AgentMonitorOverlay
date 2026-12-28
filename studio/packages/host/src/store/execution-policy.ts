import { isDeepStrictEqual } from "node:util";
import { realpathSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { EXECUTION_LABELS, EXECUTION_MODES, TASK_EXECUTION_CHOICES, executionModeRank, executionRule, isElevatedExecutionMode, modelExecution, type ExecutionImpactEntry, type ExecutionMode, type ExecutionPolicy, type ExecutionPolicyPreview, type Id, type Session, type SessionRuntime, type Task, type TaskExecutionChoice, type TaskExecutionMode, type TaskExecutionSource, type TaskExecutionUpdate, type TaskExecutionView } from "@amo-studio/protocol";
import { HostError } from "../core/shared.js";
import type { Store } from "./store.js";
import { isWorkOrderTask } from "./work-order.js";
import { taskExecutionPermission } from "./task-execution-permission.js";
import { TASK_EXECUTOR_PREFIX } from "./kv-keys.js";
import { TASK_WORKTREE_PREFIX, taskWorktreeOwner } from "./task-worktree.js";
import { grantedLeadSessions } from "./bot-leads.js";

const key = "execution.policy";
const grantKey = (id: Id, tree: boolean) => tree ? `execution.tree:${id}` : `execution.card:${id}`;
export const TASK_EXECUTION_PREFIX = "execution.task:";
const taskExecutionKey = (taskId: Id) => TASK_EXECUTION_PREFIX + taskId;
const TIGHTEN_EPOCH_PREFIX = "execution.tighten-epoch:";
const GLOBAL_TIGHTEN_EPOCH_KEY = TIGHTEN_EPOCH_PREFIX + "global";
export const leadFixedKey = (sessionId: Id) => `execution.lead-fixed:${sessionId}`;
export type WriteMode = Exclude<ExecutionMode, "read-only">;
export type ExecutionSource = "project" | "default" | "tree" | "person" | "batch";
export interface ExecutionGrant {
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
  "本人改回「跟随项目」或「只读」",
  "任务完成归档后自动失效（归档后重开不沿用）",
  "任务转交或跨项目派工不沿用原授权",
  "项目重新切换为只读时阻断新写入，须本人再次确认",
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

export function saveExecutionPolicy(store: Store, input: unknown): ExecutionPolicy {
  const p = input as { expected: unknown; value: unknown };
  if (!p || !valid(p.expected) || !valid(p.value)) throw new HostError("bad_request", "请检查执行权限设置。");
  const prior = readExecutionPolicy(store);
  if (!isDeepStrictEqual(prior, p.expected)) throw new HostError("conflict", "其他窗口已修改执行权限，请刷新后重试。");
  for (const row of p.value.projects) {
    const w = store.getWorkspace(row.workspaceId);
    if ((!w || w.builtin || w.archivedAt || w.path !== row.path) && !p.expected.projects.some(r => isDeepStrictEqual(r, row))) {
      throw new HostError("conflict", "项目目录发生变化，请重新选择项目。");
    }
  }
  store.setKv(key, JSON.stringify(p.value));
  // 2026-12-28: Switching global or any project to read-only invalidates prior write exceptions until reconfirmed.
  if (p.value.defaultMode === "read-only" && prior.defaultMode !== "read-only") {
    bumpTightenEpoch(store, GLOBAL_TIGHTEN_EPOCH_KEY);
  }
  for (const ws of store.listWorkspaces()) {
    if (ws.archivedAt) continue;
    const before = executionRule(prior, ws)?.mode;
    const after = executionRule(p.value, ws)?.mode;
    if (after === "read-only" && before !== "read-only") {
      bumpTightenEpoch(store, TIGHTEN_EPOCH_PREFIX + ws.id);
    }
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
    if (!record || (record.mode !== "read-only" && record.mode !== "standard" && record.mode !== "full")) return;
    return record;
  } catch { return; }
}

/** Single source of truth for a task's effective execution permission (2026-12-28).
 * Ancestor read-only locks all descendants; writable exceptions cover only the project default and auto-expire on scope change or re-tightening. */
export function effectiveTaskExecution(store: Store, taskId: Id | null): EffectiveTaskExecution {
  const task = taskId ? store.getTask(taskId) : undefined;
  if (!task) return { choice: "inherit", isException: false, needsReconfirm: false, includeChildren: false };
  const proj = projectExecutionRule(store, task.workspaceId);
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
    const ancProj = projectExecutionRule(store, anc.workspaceId);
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
    const ancNeedsReconfirm = ancScopeValid && ancProj?.mode === "read-only" && ancOwn.tightenEpoch < ancEpoch;
    const ancHasActiveWrite = ancScopeValid && !ancNeedsReconfirm;
    if (!ancHasActiveWrite && !(inheritedException && inheritedException.workspaceId === anc.workspaceId) && ancProj?.mode === "read-only") {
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
      const needsReconfirm = proj?.mode === "read-only" && own.tightenEpoch < epoch;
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

export function isTaskEffectivelyReadOnly(store: Store, taskId: Id | null): boolean {
  if (!taskId) return false;
  if (taskExecutionPermission(store, taskId) === "read-only") return true;
  return effectiveTaskExecution(store, taskId).mode === "read-only";
}

export function saveTaskExecutionSetting(store: Store, task: Task, update: TaskExecutionUpdate): EffectiveTaskExecution {
  if (!update || !isTaskExecutionChoice(update.choice)) throw new HostError("bad_request", "请选择有效的任务执行权限。");
  if (task.archivedAt || task.remote) throw new HostError("conflict", "已归档或远程任务不能调整本地执行权限。");
  const current = effectiveTaskExecution(store, task.id);
  if (update.choice === "inherit") {
    store.deleteKv(taskExecutionKey(task.id));
    return effectiveTaskExecution(store, task.id);
  }
  if (update.choice === "read-only") {
    const record: TaskExecutionRecord = {
      mode: "read-only", includeChildren: true, tightenEpoch: currentTightenEpoch(store, task.workspaceId), confirmedAt: new Date().toISOString(),
    };
    store.setKv(taskExecutionKey(task.id), JSON.stringify(record));
    return effectiveTaskExecution(store, task.id);
  }
  if (current.lockedByAncestor) {
    throw new HostError("read_only", `上级任务「${current.lockedByAncestor.title}」当前为只读，子任务不能放宽执行权限。`);
  }
  const proj = projectExecutionRule(store, task.workspaceId);
  const elevated = isElevatedExecutionMode(update.choice, proj?.mode) || proj?.mode === "read-only";
  if (elevated && update.confirmElevation !== true && update.reconfirm !== true) {
    throw new HostError("bad_request", "提高任务执行权限须由本人明确确认范围和结束条件。");
  }
  const scope = taskWritableScope(store, task);
  if (!scope) throw new HostError("conflict", "当前任务不在可单独授权的本地任务范围内。");
  const record: TaskExecutionRecord = {
    mode: update.choice, includeChildren: !!update.includeChildren, scope,
    tightenEpoch: currentTightenEpoch(store, task.workspaceId), confirmedAt: new Date().toISOString(),
  };
  store.setKv(taskExecutionKey(task.id), JSON.stringify(record));
  return effectiveTaskExecution(store, task.id);
}

/** Collect descendants of a task (including the task itself). */
export function taskSubtreeIds(store: Store, rootId: Id): Id[] {
  const tasks = store.listTasks();
  const children = new Map<Id, Id[]>();
  for (const t of tasks) {
    if (!t.managerTaskId || t.archivedAt) continue;
    const list = children.get(t.managerTaskId) ?? [];
    list.push(t.id);
    children.set(t.managerTaskId, list);
  }
  const out: Id[] = [];
  const queue = [rootId];
  const seen = new Set<Id>();
  while (queue.length) {
    const id = queue.shift()!;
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
      const isReadOnlyOpt = s.options.permission === "read-only" || s.options.permission === "plan";
      if (s.status === "running" && !isReadOnlyOpt) {
        entries.push({ kind: "running-turn", taskId: id, title, sessionId: s.id, detail: "仍有可写工作回合正在运行" });
      }
      if (s.status === "awaiting-approval") {
        entries.push({ kind: "pending-approval", taskId: id, title, sessionId: s.id, detail: "存在待处理的命令或写入审批（收紧后将直接失效）" });
      }
      if (pendingExecutionCommand(store, s.id)) {
        entries.push({ kind: "background", taskId: id, title, sessionId: s.id, detail: "存在未结束的后台命令" });
      }
      if (s.writer === "terminal-handoff" || s.writer === "terminal-shared") {
        entries.push({ kind: "terminal", taskId: id, title, sessionId: s.id, detail: "已接管本地终端，尚未收回" });
      }
      if (s.goal?.status === "active" || s.wake?.loop || s.wake?.limit) {
        entries.push({ kind: "auto-wake", taskId: id, title, sessionId: s.id, detail: "已开启自动续跑或循环唤醒" });
      }
    }
  }
  return entries;
}

export function taskTighteningStatus(store: Store, taskId: Id): { tightening: boolean; reasons: string[]; inFlight: ExecutionImpactEntry[] } {
  const ids = taskSubtreeIds(store, taskId);
  const inFlight = collectInFlightWrites(store, ids);
  if (!isTaskEffectivelyReadOnly(store, taskId)) return { tightening: false, reasons: [], inFlight };
  const blocking = inFlight.filter(e => e.kind === "running-turn" || e.kind === "background" || e.kind === "terminal");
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
  return {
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

export function previewExecutionPolicyChange(store: Store, nextPolicy: ExecutionPolicy): ExecutionPolicyPreview {
  if (!valid(nextPolicy)) throw new HostError("bad_request", "请检查执行权限设置。");
  const current = readExecutionPolicy(store);
  const affectedWorkspaces = new Set<Id>();
  for (const ws of store.listWorkspaces()) {
    if (ws.archivedAt) continue;
    const before = executionRule(current, ws)?.mode;
    const after = executionRule(nextPolicy, ws)?.mode;
    if (after === "read-only" && before !== "read-only") affectedWorkspaces.add(ws.id);
  }
  if (!affectedWorkspaces.size) return { tighteningToReadOnly: false, exceptions: [], inFlight: [] };

  const exceptions: ExecutionImpactEntry[] = [];
  const affectedTasks = store.listTasks().filter(t => !t.archivedAt && !t.remote && t.column !== "done" && affectedWorkspaces.has(t.workspaceId));
  const taskIds = affectedTasks.map(t => t.id);

  for (const t of affectedTasks) {
    const title = t.title || "未命名任务";
    const rec = readTaskExecutionRecord(store, t.id);
    if (rec && rec.mode !== "read-only" && rec.scope && rec.scope === taskWritableScope(store, t)) {
      exceptions.push({ kind: "task", taskId: t.id, title, mode: rec.mode, detail: `任务单独授权：${EXECUTION_LABELS[rec.mode]}${rec.includeChildren ? "（含下级）" : ""}`, needsReconfirm: true });
    }
    const tree = rawExecutionGrant(store, t.id, true);
    if (tree) {
      exceptions.push({ kind: "tree", taskId: t.id, title, mode: tree.mode, detail: `任务树后续派工规则：${EXECUTION_LABELS[tree.mode]}`, needsReconfirm: true });
    }
    const card = rawExecutionGrant(store, t.id, false);
    if (card && card.source === "person") {
      exceptions.push({ kind: "card", taskId: t.id, title, mode: card.mode, detail: `单卡固定授权：${EXECUTION_LABELS[card.mode]}`, needsReconfirm: true });
    }
    const batchRaw = store.getKv(`execution.batch:${t.id}`)?.value;
    if (batchRaw) {
      try {
        const batch = JSON.parse(batchRaw) as { pending?: { summary?: string } };
        if (batch?.pending) {
          exceptions.push({ kind: "pending-batch", taskId: t.id, title, detail: `待生效的排队调权批次：${batch.pending.summary || "权限调整"}（将暂停并按新规则复核）`, needsReconfirm: true });
        }
      } catch { /* ignore malformed batch */ }
    }
    const holderRaw = store.getKv(TASK_EXECUTOR_PREFIX + t.id)?.value;
    if (holderRaw) {
      try {
        const holder = JSON.parse(holderRaw) as { bot?: { name?: string }; assignment?: { mode?: string } };
        if (holder?.assignment?.mode === "project") {
          exceptions.push({ kind: "bot-card", taskId: t.id, title, detail: `跟随项目的机器人持卡：${holder.bot?.name ?? "机器人"}` });
        }
      } catch { /* ignore */ }
    }
  }
  for (const s of grantedLeadSessions(store)) {
    if (!s.taskId || !affectedWorkspaces.has(s.workspaceId)) continue;
    const t = store.getTask(s.taskId);
    if (!t || t.archivedAt || t.column === "done") continue;
    exceptions.push({ kind: "lead-manual", taskId: t.id, title: t.title || "未命名主控", sessionId: s.id, detail: "主控手动持续授权（收紧后须重新确认）", needsReconfirm: true });
  }
  const inFlight = collectInFlightWrites(store, taskIds);
  return { tighteningToReadOnly: true, exceptions, inFlight };
}

/** Model defaults are for personal desktop sessions. A Bot, delegated work or an
 * external order has its own authority and may not inherit a desktop full-access grant. */
export function personalExecutionLimit(store: Store, session: Pick<Session, "taskId" | "workspaceId" | "startedBy" | "botLeadTerm" | "runtime">) {
  if (!session.taskId || session.startedBy || session.botLeadTerm || session.runtime === "remote") return;
  const task = store.getTask(session.taskId);
  if (!task || task.lead || task.remote || task.botId || task.holderBot ||
      taskExecutionPermission(store, task.id) || isWorkOrderTask(store, task.id)) return;
  return effectiveTaskExecution(store, task.id).mode;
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
  // Task-level or ancestor read-only always overrides existing writable grants.
  if (effectiveTaskExecution(store, task.id).mode === "read-only") return;
  // A project switched to read-only blocks older tree/card grants until reconfirmed.
  const proj = projectExecutionRule(store, task.workspaceId);
  if (proj?.mode === "read-only" && (record.tightenEpoch ?? 0) < currentTightenEpoch(store, task.workspaceId)) return;
  return record;
}

export function saveExecutionGrant(store: Store, task: Task, value: Omit<ExecutionGrant, "scope"> | undefined) {
  const target = grantKey(task.id, !!task.lead);
  if (!value) { store.deleteKv(target); return; }
  const scope = executionScope(store, task);
  if (!scope) throw new HostError("conflict", "当前任务不在本人授权的本地任务范围内。");
  store.setKv(target, JSON.stringify({ ...value, scope, tightenEpoch: currentTightenEpoch(store, task.workspaceId) }));
}

export function dispatchExecutionRule(store: Store, manager: Task, workspaceId: Id) {
  const eff = effectiveTaskExecution(store, manager.id);
  if (eff.mode === "read-only") return { mode: "read-only" as const, source: (eff.source === "task" || eff.source === "ancestor" ? "tree" : eff.projectSource ?? "project") as "tree" | "project" | "default" };
  // Cross-project dispatch never inherits a single-task exception from another workspace.
  if (manager.workspaceId !== workspaceId) return projectExecutionRule(store, workspaceId);
  if (!executionScope(store, manager)) {
    if (eff.mode && eff.source === "task" && eff.includeChildren) return { mode: eff.mode, source: "tree" as const };
    return projectExecutionRule(store, workspaceId);
  }
  for (let ancestor: Task | undefined = manager; ancestor; ancestor = ancestor.managerTaskId ? store.getTask(ancestor.managerTaskId) : undefined) {
    const grant = executionGrant(store, ancestor.id, true);
    if (grant) return { mode: grant.mode, source: "tree" as const };
  }
  if (eff.mode && (eff.source === "task" || eff.source === "ancestor") && (eff.includeChildren || eff.source === "ancestor")) {
    return { mode: eff.mode, source: "tree" as const };
  }
  return projectExecutionRule(store, workspaceId);
}

/** A device or a scheduled job must not pick up an authorization later given
 * to an existing card on the desktop, including when opening a second session. */
export function usesDesktopExecution(store: Store, task: Task): boolean {
  if (store.getKv("execution.wait:" + task.id) || executionGrant(store, task.id, !!task.lead)) return true;
  const own = readTaskExecutionRecord(store, task.id);
  if (own && own.mode !== "read-only") return true;
  if (task.lead && projectExecutionRule(store, task.workspaceId)) return true;
  const holder = store.getKv(TASK_EXECUTOR_PREFIX + task.id)?.value;
  if (holder && JSON.parse(holder).assignment?.mode === "project") return true;
  return store.listSessions({ taskId: task.id }).some(s => !s.archivedAt && !s.holderRetired &&
    (s.options.executionMode || task.lead && s.options.permission === "full-auto"));
}

export function pendingExecutionCommand(store: Store, sessionId: Id): boolean {
  return !!store.getKv("execution.stopping:" + sessionId) ||
    !!store.findItems(sessionId, "background", { state: "running" }, { limit: 1 }).length ||
    !!store.findItems(sessionId, "background", { state: "pending" }, { limit: 1 }).length;
}
