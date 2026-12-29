import type { Id, SessionRuntime, Workspace } from "./entities.js";

// The task's read/write responsibility stays separate from the execution environment.
export const EXECUTION_MODES = ["read-only", "standard", "full", "limited"] as const;
export type ExecutionMode = typeof EXECUTION_MODES[number];
export const TASK_EXECUTION_CHOICES = ["inherit", "read-only", "standard", "full"] as const;
export type TaskExecutionChoice = typeof TASK_EXECUTION_CHOICES[number];
export type TaskExecutionMode = Exclude<TaskExecutionChoice, "inherit">;
export type TaskExecutionSource = "default" | "project" | "task" | "ancestor" | "tree" | "person" | "batch";
export const EXECUTION_LABELS: Record<ExecutionMode, string> = {
  "read-only": "只读", standard: "需要审批", full: "完全访问", limited: "仅限工作目录",
};
export const TASK_EXECUTION_CHOICE_LABELS: Record<TaskExecutionChoice, string> = {
  inherit: "使用初始权限", "read-only": "只读", standard: "需要审批", full: "完全访问",
};
export const EXECUTION_HINTS: Record<ExecutionMode, string> = {
  "read-only": "只能查看，不能改文件。适合分析和审核。",
  standard: "修改文件或执行受限命令前由你审批。渠道不支持时收紧为只读或停止。",
  full: "命令直接执行，可联网并修改项目外的文件。仅交给你信任的执行者。",
  limited: "只能在工作目录写入，超出范围直接拒绝。",
};
export interface NewTaskExecutionSetting {
  revision?: string;
  workspaceId?: Id;
  projectMode?: ExecutionMode;
  mode: TaskExecutionMode;
  includeChildren?: boolean;
  confirmElevation?: boolean;
}
export interface ExecutionImpactEntry {
  kind: "task" | "tree" | "card" | "pending-batch" | "lead-manual" | "bot-card" | "lead-patch" | "running-turn" | "pending-approval" | "background" | "terminal" | "auto-wake";
  taskId: Id;
  title: string;
  sessionId?: Id;
  reference?: string;
  mode?: ExecutionMode;
  detail: string;
  needsReconfirm?: boolean;
}
export interface ExecutionPolicyPreview {
  revision?: string;
  tighteningToReadOnly: boolean;
  tighteningToStandard?: boolean;
  stopsLeadFullAccess?: boolean;
  exceptions: ExecutionImpactEntry[];
  inFlight: ExecutionImpactEntry[];
}
export interface TaskExecutionView {
  revision?: string;
  taskId: Id;
  workspaceId: Id;
  workspaceName: string;
  choice: TaskExecutionChoice;
  effectiveMode?: ExecutionMode;
  source?: TaskExecutionSource;
  isException: boolean;
  needsReconfirm: boolean;
  lockedByAncestor?: { taskId: Id; title: string };
  tightening: boolean;
  tighteningReasons: string[];
  includeChildren: boolean;
  hasChildren: boolean;
  isLead: boolean;
  /** Assignments affected by narrowing this task, separate from the lead's own session. */
  affected?: ExecutionImpactEntry[];
  projectMode?: ExecutionMode;
  projectSource?: "project" | "default";
  endingConditions: string[];
  inFlight: ExecutionImpactEntry[];
}
export interface TaskExecutionUpdate {
  revision?: string;
  choice: TaskExecutionChoice;
  includeChildren?: boolean;
  confirmElevation?: boolean;
  reconfirm?: boolean;
}
export function executionModeRank(mode?: ExecutionMode): number {
  switch (mode) {
    case "read-only": return 0;
    case "limited": return 1;
    case "standard": return 2;
    case "full": return 3;
    default: return -1;
  }
}
export function isElevatedExecutionMode(requested: TaskExecutionMode, baseline?: ExecutionMode): boolean {
  if (requested === "read-only") return false;
  if (!baseline) return requested === "full";
  return executionModeRank(requested) > executionModeRank(baseline);
}
export interface ExecutionPolicy {
  /** Older installations retain the input shape for migration, never as a live project rule. */
  ownerBased?: boolean;
  defaultMode?: ExecutionMode;
  projects: Array<{ workspaceId: Id; path: string; mode: ExecutionMode; leadFollows?: boolean }>;
}
export function executionRule(policy: ExecutionPolicy | undefined, workspace: Pick<Workspace, "id" | "path" | "builtin"> | undefined) {
  if (!policy) return;
  if (policy.ownerBased) return { mode: policy.defaultMode ?? "full" as const, source: "default" as const, leadFollows: false };
  const rule = workspace && !workspace.builtin ? policy.projects.find(p => p.workspaceId === workspace.id) : undefined;
  if (rule && workspace) return rule.path === workspace.path ? { mode: rule.mode, source: "project" as const, leadFollows: !!rule.leadFollows } : undefined;
  if (policy.defaultMode) return { mode: policy.defaultMode, source: "default" as const, leadFollows: false };
}

/** Only return an exact native mapping. A different provider must never silently widen a project grant. */
export function executionPermissionId(mode: ExecutionMode, runtime: SessionRuntime): string | undefined {
  if (runtime === "codex") return mode === "full" ? "full-auto" : mode === "read-only" ? "read-only" : "workspace-write";
  if (runtime === "remote") return;
  if (mode === "full") return runtime === "claude" ? "bypassPermissions" : "full-access";
  if (mode === "standard" && runtime === "claude") return "default";
  if (mode === "read-only" && runtime === "claude") return "plan";
  if (mode === "read-only" && (runtime === "deepseek" || runtime === "dsh")) return "read-only";
  // DSH workspace-write allows edits without a prompt. An approval request must stay read-only.
}

/** Ordinary desktop sessions only. A project is a ceiling, never a suggestion that an
 * old client, preset or the target channel's built-in default can silently supersede. */
export function modelExecution(limit: ExecutionMode, runtime: SessionRuntime, requested?: string): { permission: string; executionMode?: ExecutionMode } | undefined {
  const native = executionPermissionId(limit, runtime);
  const read = executionPermissionId("read-only", runtime);
  if (runtime === "remote") return;
  if (requested && requested === read) return { permission: read, executionMode: "read-only" };
  if (!requested && !native && (limit === "standard" || limit === "limited") && read) return { permission: read, executionMode: "read-only" };
  if (!native) return;
  if (!requested || requested === native) return { permission: native, executionMode: limit };
  if (limit !== "full") return;
  if (requested === executionPermissionId("standard", runtime)) return { permission: requested, executionMode: "standard" };
  // With full access the person can still choose a native interactive approval mode.
  return { permission: requested };
}

export function narrowerExecutionMode(a?: ExecutionMode, b?: ExecutionMode): ExecutionMode | undefined {
  const order = ["read-only", "limited", "standard", "full"];
  return !a ? b : !b || order.indexOf(a) <= order.indexOf(b) ? a : b;
}

/** Old conversations predate executionMode. Preserve their restrictions when changing model channels. */
export function sessionExecutionMode(options: { permission?: string; executionMode?: ExecutionMode }): ExecutionMode | undefined {
  if (options.executionMode) return options.executionMode;
  switch (options.permission) {
    case "read-only": case "plan": return "read-only";
    case "default": case "workspace-write": case "auto-review": case "sandbox": return "standard";
    case "full-auto": case "full-access": case "bypassPermissions": return "full";
  }
}

export interface ExecutionCard {
  id: Id;
  title: string;
  holder?: import("./entities.js").TaskHolderBot;
  ceiling?: ExecutionMode;
  mode: ExecutionMode;
  source: string;
  network: boolean;
  sandboxNetwork: boolean;
  fixed: boolean;
  busy: boolean;
  blocked?: string;
  pending?: ExecutionMode;
}
export interface CardModeControl {
  revision: string;
  modes: TaskExecutionMode[];
  /** A desktop choice awaiting the end of the current turn and its commands. */
  pending?: TaskExecutionMode;
  deferred?: boolean;
}

export interface SessionExecutionStatus {
  cardControl?: CardModeControl;
  unavailable?: string;
  currentMode?: ExecutionMode;
  currentVerified?: boolean;
  currentApproval?: string;
  currentReviewer?: string;
  workMode?: ExecutionMode;
  /** Native permission for the next desktop work message when it differs from the saved session default. */
  workPermission?: string;
  automatic: boolean;
  reserved: boolean;
  fixed?: boolean;
  full?: boolean;
  managed?: boolean;
  source?: string;
  network?: boolean;
  pending?: boolean;
  effectiveMode?: ExecutionMode;
  effectiveSource?: TaskExecutionSource;
  isException?: boolean;
  needsReconfirm?: boolean;
  tightening?: boolean;
  tighteningReasons?: string[];
  lockedByAncestor?: boolean;
  taskReadOnly?: boolean;
}
export interface ExecutionBatch {
  scopeId: Id;
  revision: string;
  cards: ExecutionCard[];
  future?: ExecutionMode;
  futureRevoked?: boolean;
  project?: ExecutionMode;
  notice?: string;
  history?: Array<{ at: string; summary: string; lines: string[] }>;
  pending?: { ids: Id[]; summary: string; reason?: string; rootOnly: boolean };
  last?: { at: string; summary: string; canUndo: boolean; restore: Array<{ id: Id; mode: ExecutionMode }>; future?: ExecutionMode | null };
}
export type ExecutionChange = { revision: string } & (
  | { action: "apply"; ids: Id[]; mode: ExecutionMode; future?: boolean; replaceFixed?: boolean }
  | { action: "cancel" | "undo" | "clearFuture" }
);
