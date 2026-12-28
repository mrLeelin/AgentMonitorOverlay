import type { Id, SessionRuntime, Workspace } from "./entities.js";

// The task's read/write responsibility stays separate from the execution environment.
export const EXECUTION_MODES = ["read-only", "standard", "full", "limited"] as const;
export type ExecutionMode = typeof EXECUTION_MODES[number];
export const EXECUTION_LABELS: Record<ExecutionMode, string> = {
  "read-only": "只读", standard: "标准开发", full: "完全访问", limited: "仅限工作目录",
};
export const EXECUTION_HINTS: Record<ExecutionMode, string> = {
  "read-only": "只能查看，不能改文件。适合分析和审核。",
  standard: "可修改工作目录。启动 Chrome 等操作受限时，可申请单次批准。",
  full: "命令直接执行，可联网并修改项目外的文件。只用于信任的项目。",
  limited: "只能在工作目录写入，超出范围直接拒绝。",
};
export interface ExecutionPolicy {
  /** An absent rule preserves pre-existing channel and dispatch choices. */
  defaultMode?: ExecutionMode;
  projects: Array<{ workspaceId: Id; path: string; mode: ExecutionMode; leadFollows?: boolean }>;
}
export function executionRule(policy: ExecutionPolicy | undefined, workspace: Pick<Workspace, "id" | "path" | "builtin"> | undefined) {
  if (!policy || !workspace || workspace.builtin) return;
  const rule = policy.projects.find(p => p.workspaceId === workspace.id);
  if (rule) return rule.path === workspace.path ? { mode: rule.mode, source: "project" as const, leadFollows: !!rule.leadFollows } : undefined;
  if (policy.defaultMode) return { mode: policy.defaultMode, source: "default" as const, leadFollows: false };
}

/** Only return an exact native mapping. A different provider must never silently widen a project grant. */
export function executionPermissionId(mode: ExecutionMode, runtime: SessionRuntime): string | undefined {
  if (runtime === "codex") return mode === "full" ? "full-auto" : mode === "read-only" ? "read-only" : "workspace-write";
  if (runtime === "remote") return;
  if (mode === "full") return runtime === "claude" ? "bypassPermissions" : "full-access";
  if (mode === "read-only" && runtime === "deepseek") return "read-only";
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
export interface SessionExecutionStatus {
  automatic: boolean;
  reserved: boolean;
  fixed?: boolean;
  full?: boolean;
  managed?: boolean;
  source?: string;
  network?: boolean;
  pending?: boolean;
}
export interface ExecutionBatch {
  scopeId: Id;
  revision: string;
  cards: ExecutionCard[];
  future?: ExecutionMode;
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
