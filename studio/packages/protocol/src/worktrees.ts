import type { Id, Timestamp } from "./entities.js";

export type StudioWorktreeKind = "task" | "fork" | "lead" | "plane" | "unity" | "baseline";
export type StudioWorktreeState = "using" | "ready" | "dirty" | "unmerged" | "blocked";
export type StudioWorktreeRemoval = { id: Id; error?: string };

export const WORKTREE_SUBMODULE_MODES = ["none", "shallow", "recursive"] as const;
export type WorktreeSubmoduleMode = (typeof WORKTREE_SUBMODULE_MODES)[number];

export const WORKTREE_BRANCH_NAMINGS = ["prefix", "bare", "detached"] as const;
export type WorktreeBranchNaming = (typeof WORKTREE_BRANCH_NAMINGS)[number];

export const WORKTREE_DIRTY_POLICIES = ["any", "uncommitted", "tracked"] as const;
export type WorktreeDirtyPolicy = (typeof WORKTREE_DIRTY_POLICIES)[number];

export const WORKTREE_PROJECT_CLEANUP_MODES = ["inherit", "enabled", "disabled"] as const;
export type WorktreeProjectCleanupMode = (typeof WORKTREE_PROJECT_CLEANUP_MODES)[number];

export const WORKTREE_CHECKOUT_MODES = ["sparse", "full"] as const;
export type WorktreeCheckoutMode = (typeof WORKTREE_CHECKOUT_MODES)[number];

/** Paths are literal and relative to this project, even when the workspace is a subdirectory of the Git repository. */
export interface SparseCheckoutPolicy {
  alwaysInclude?: string[];
  preventWholeDirectory?: string[];
  groups?: Record<string, string[]>;
  maxFiles?: number;
  maxMiB?: number;
}

export interface WorktreeCleanupSettings {
  /** 删除会话或任务时移除不再使用的工作树（保留有本地改动的工作树）。 */
  deleteOnSessionDelete: boolean;
  /** 移除提交已包含在默认分支（或其他分支）中的工作树。 */
  deleteMerged: boolean;
  /** 会话闲置达到设定天数后移除其工作树，保留分支和会话历史。 */
  deleteInactive: boolean;
  inactiveDays: number;
  /** 任务完成/归档或会话归档后经过设定天数移除其工作树；0 天表示下次清理即移除。 */
  deleteCompleted: boolean;
  completedDays: number;
  /** 移除相较于默认分支没有新增提交的工作树。 */
  deleteUnchanged: boolean;
  /** 本地改动保护口径：any 含已忽略文件；uncommitted 保留未提交和未跟踪；tracked 仅保留已跟踪修改。 */
  keepDirty: WorktreeDirtyPolicy;
}

export interface WorktreeProjectOverride {
  /** Leave unset to inherit the global checkout mode. */
  checkoutMode?: WorktreeCheckoutMode;
  sparsePolicy?: SparseCheckoutPolicy;
  startFromRemote?: boolean;
  submodules?: WorktreeSubmoduleMode;
  branchNaming?: WorktreeBranchNaming;
  branchPrefix?: string;
  autoCleanup?: WorktreeProjectCleanupMode;
}

export interface WorktreeSettings {
  /** Older settings and clients may omit this field. Only affects newly allocated worktrees. */
  checkoutMode?: WorktreeCheckoutMode;
  /** 未分配 ReFS 工作树卷时使用的自定义根目录。留空使用项目同级目录。已有工作树不搬迁。 */
  location: string;
  /** 优先使用基准分支跟踪的远程分支最新提交；未跟踪时尝试 origin 同名分支；不存在时退回本地分支。 */
  startFromRemote: boolean;
  /** 新工作树如何初始化 Git 子模块。 */
  submodules: WorktreeSubmoduleMode;
  /** 新工作树的分支命名策略：固定前缀、无前缀（按首句命名）、或分离 HEAD。 */
  branchNaming: WorktreeBranchNaming;
  /** 固定前缀，例如 amo 或 amo/ -> amo/add-search；留空则不加前缀。 */
  branchPrefix: string;
  cleanup: WorktreeCleanupSettings;
  projects: Record<Id, WorktreeProjectOverride>;
}

export interface ResolvedWorktreeSettings {
  location: string;
  checkoutMode?: WorktreeCheckoutMode;
  sparsePolicy?: SparseCheckoutPolicy;
  startFromRemote: boolean;
  submodules: WorktreeSubmoduleMode;
  branchNaming: WorktreeBranchNaming;
  branchPrefix: string;
  cleanup: WorktreeCleanupSettings;
  autoCleanupEnabled: boolean;
}

export const DEFAULT_WORKTREE_CLEANUP_SETTINGS: WorktreeCleanupSettings = {
  deleteOnSessionDelete: false,
  deleteMerged: false,
  deleteInactive: false,
  inactiveDays: 8,
  deleteCompleted: false,
  completedDays: 8,
  deleteUnchanged: false,
  keepDirty: "uncommitted",
};

export const DEFAULT_WORKTREE_SETTINGS: WorktreeSettings & { checkoutMode: WorktreeCheckoutMode } = {
  checkoutMode: "full",
  location: "",
  startFromRemote: true,
  submodules: "none",
  branchNaming: "prefix",
  branchPrefix: "amo",
  cleanup: { ...DEFAULT_WORKTREE_CLEANUP_SETTINGS },
  projects: {},
};

export function resolveWorktreeSettings(settings: WorktreeSettings | undefined, workspaceId?: Id): ResolvedWorktreeSettings {
  const base = settings ?? DEFAULT_WORKTREE_SETTINGS;
  const override = workspaceId ? base.projects[workspaceId] : undefined;
  const cleanup = { ...DEFAULT_WORKTREE_CLEANUP_SETTINGS, ...base.cleanup };
  const anyRule = cleanup.deleteMerged || cleanup.deleteInactive || cleanup.deleteCompleted || cleanup.deleteUnchanged;
  const mode = override?.autoCleanup ?? "inherit";
  return {
    location: base.location,
    checkoutMode: override?.checkoutMode ?? base.checkoutMode ?? DEFAULT_WORKTREE_SETTINGS.checkoutMode,
    ...(override?.sparsePolicy && { sparsePolicy: override.sparsePolicy }),
    startFromRemote: override?.startFromRemote ?? base.startFromRemote,
    submodules: override?.submodules ?? base.submodules,
    branchNaming: override?.branchNaming ?? base.branchNaming,
    branchPrefix: override?.branchPrefix ?? base.branchPrefix,
    cleanup,
    autoCleanupEnabled: mode === "disabled" ? false : mode === "enabled" ? true : anyRule,
  };
}

export interface WorktreeCleanupResult {
  checked: number;
  removed: Array<{ id: Id; name: string; path: string; reason: string }>;
  skipped: number;
  errors: Array<{ id: Id; name: string; error: string }>;
}

export interface StudioWorktreeBot {
  id: Id;
  name: string;
  avatar?: string | null;
}

export interface StudioWorktreeEntry {
  baseline?: { syncedAt: Timestamp; bytes: number; sharedBytes?: number; unavailable: boolean };
  checkoutReceipt?: import("./internal-plugins.js").GitCheckoutReceipt;
  id: Id;
  kind: StudioWorktreeKind;
  name: string;
  workspaceId: Id;
  workspace: string;
  repoPath?: string;
  remoteUrl?: string | null;
  defaultBranch?: string | null;
  owner: string;
  taskId?: Id;
  sessionId?: Id;
  bot?: StudioWorktreeBot | null;
  path: string;
  branch: string | null;
  head: string;
  state: StudioWorktreeState;
  reason: string;
  occupants: { name: string; status: string }[];
  createdAt?: Timestamp | null;
  releasedAt: Timestamp | null;
  reclaimAt: Timestamp | null;
  removal?: StudioWorktreeRemoval;
  /** Present only for managed, on-demand development trees. */
  sparse?: { pending: boolean; shared: boolean };
}

export interface SparseWorktreeSelection {
  head: string;
  paths?: string[];
  groups?: string[];
}

export interface SparseWorktreePreview {
  paths: string[];
  appliedPaths: string[];
  pending: string[];
  groups: string[];
  /** Includes ancestor guidance, relative to the repository rather than the project. */
  automatic: string[];
  existing: string[];
  missing: string[];
  files: number;
  bytes: number;
  totalFiles: number;
  totalBytes: number;
  unknown: boolean;
  blocked?: string;
  maxFiles?: number;
  maxMiB?: number;
  revision: string;
}

export interface SparseWorktreeSearch {
  source: "HEAD";
  head: string;
  kind: "path" | "text";
  matches: Array<{ path: string; state: "sparse" | "present" | "modified" | "deleted" | "unverified" }>;
  truncated: boolean;
}

/** A topic can span several checkouts of the same project. Only materialized trees count. */
export interface TopicWorktree {
  id: Id;
  workspaceId: Id;
  kind: "tree" | "project" | "pending" | "unavailable";
  taskIds: Id[];
  path?: string;
  branch?: string | null;
  head?: string;
  mode?: WorktreeCheckoutMode;
  changes?: { total: number; conflicts: number; files: string[] } | null;
}

export interface WorktreeSizes {
  scanning: boolean;
  /** Logical file bytes by worktree id. A missing result is pending while scanning, otherwise unavailable. */
  sizes: Record<Id, { bytes: number; partial: boolean } | null>;
}

export interface WorktreeRoutes {
  "GET /api/topics/:id/worktrees": { req: void; res: TopicWorktree[] };
  "GET /api/worktrees": { req: void; res: StudioWorktreeEntry[] };
  "GET /api/worktrees/sizes": { req: void; res: WorktreeSizes };
  "GET /api/worktrees/removals": { req: void; res: StudioWorktreeRemoval[] };
  "DELETE /api/worktrees/:id": { req: void; res: { ok: true; queued?: true } };
  "POST /api/worktrees/cleanup": { req: void; res: WorktreeCleanupResult };
  "POST /api/worktrees/:id/sparse-preview": { req: SparseWorktreeSelection; res: SparseWorktreePreview };
  "POST /api/worktrees/:id/sparse-expand": { req: SparseWorktreeSelection & { revision: string }; res: { ok: true } };
  "POST /api/worktrees/:id/sparse-search": { req: { head: string; query: string; kind?: "path" | "text"; path?: string; limit?: number }; res: SparseWorktreeSearch };
}
