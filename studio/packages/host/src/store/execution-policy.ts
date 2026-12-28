import { isDeepStrictEqual } from "node:util";
import { realpathSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { EXECUTION_LABELS, EXECUTION_MODES, executionRule, modelExecution, type ExecutionMode, type ExecutionPolicy, type Id, type Session, type SessionRuntime, type Task } from "@amo-studio/protocol";
import { HostError } from "../core/shared.js";
import type { Store } from "./store.js";
import { isWorkOrderTask } from "./work-order.js";
import { taskExecutionPermission } from "./task-execution-permission.js";
import { TASK_EXECUTOR_PREFIX } from "./kv-keys.js";
import { TASK_WORKTREE_PREFIX, taskWorktreeOwner } from "./task-worktree.js";

const key = "execution.policy";
const grantKey = (id: Id, tree: boolean) => tree ? `execution.tree:${id}` : `execution.card:${id}`;
export const leadFixedKey = (sessionId: Id) => `execution.lead-fixed:${sessionId}`;
export type WriteMode = Exclude<ExecutionMode, "read-only">;
export type ExecutionSource = "project" | "default" | "tree" | "person" | "batch";
export interface ExecutionGrant {
  scope: string;
  mode: WriteMode;
  source: ExecutionSource;
  profileId?: Id;
}

export function isExecutionMode(v: unknown): v is ExecutionMode {
  return EXECUTION_MODES.some(m => m === v);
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
  if (!isDeepStrictEqual(readExecutionPolicy(store), p.expected)) throw new HostError("conflict", "其他窗口已修改执行权限，请刷新后重试。");
  for (const row of p.value.projects) {
    const w = store.getWorkspace(row.workspaceId);
    if ((!w || w.builtin || w.archivedAt || w.path !== row.path) && !p.expected.projects.some(r => isDeepStrictEqual(r, row))) {
      throw new HostError("conflict", "项目目录发生变化，请重新选择项目。");
    }
  }
  store.setKv(key, JSON.stringify(p.value));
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

/** Model defaults are for personal desktop sessions. A Bot, delegated work or an
 * external order has its own authority and may not inherit a desktop full-access grant. */
export function personalExecutionLimit(store: Store, session: Pick<Session, "taskId" | "workspaceId" | "startedBy" | "botLeadTerm" | "runtime">) {
  if (!session.taskId || session.startedBy || session.botLeadTerm || session.runtime === "remote") return;
  const task = store.getTask(session.taskId);
  if (!task || task.lead || task.remote || task.botId || task.holderBot ||
      taskExecutionPermission(store, task.id) || isWorkOrderTask(store, task.id)) return;
  return projectExecutionRule(store, session.workspaceId)?.mode;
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

export function executionGrant(store: Store, id: Id | null, tree = false): ExecutionGrant | undefined {
  const raw = id && store.getKv(grantKey(id, tree))?.value;
  if (!id || !raw) return;
  const task = store.getTask(id);
  if (!task || !!task.lead !== tree || (!tree && taskExecutionPermission(store, id) !== "workspace-write")) return;
  const record: ExecutionGrant = JSON.parse(raw);
  if (!record?.scope || record.scope !== executionScope(store, task)) return;
  if (record.mode !== "standard" && record.mode !== "limited" && record.mode !== "full") throw new HostError("conflict", "执行授权记录异常，请重新确认。");
  return record;
}

export function saveExecutionGrant(store: Store, task: Task, value: Omit<ExecutionGrant, "scope"> | undefined) {
  const target = grantKey(task.id, !!task.lead);
  if (!value) { store.deleteKv(target); return; }
  const scope = executionScope(store, task);
  if (!scope) throw new HostError("conflict", "当前任务不在本人授权的本地任务范围内。");
  store.setKv(target, JSON.stringify({ ...value, scope }));
}

export function dispatchExecutionRule(store: Store, manager: Task, workspaceId: Id) {
  if (manager.workspaceId !== workspaceId || !executionScope(store, manager)) return;
  for (let ancestor: Task | undefined = manager; ancestor; ancestor = ancestor.managerTaskId ? store.getTask(ancestor.managerTaskId) : undefined) {
    const grant = executionGrant(store, ancestor.id, true);
    if (grant) return { mode: grant.mode, source: "tree" as const };
  }
  return projectExecutionRule(store, workspaceId);
}

/** A device or a scheduled job must not pick up an authorization later given
 * to an existing card on the desktop, including when opening a second session. */
export function usesDesktopExecution(store: Store, task: Task): boolean {
  if (store.getKv("execution.wait:" + task.id) || executionGrant(store, task.id, !!task.lead)) return true;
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
