import { homedir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { isAbsolute, resolve } from "node:path";
import {
  DEFAULT_WORKTREE_CLEANUP_SETTINGS,
  DEFAULT_WORKTREE_SETTINGS,
  WORKTREE_BRANCH_NAMINGS,
  WORKTREE_CHECKOUT_MODES,
  WORKTREE_DIRTY_POLICIES,
  WORKTREE_PROJECT_CLEANUP_MODES,
  WORKTREE_SUBMODULE_MODES,
  resolveWorktreeSettings,
  type Id,
  type ResolvedWorktreeSettings,
  type SparseCheckoutPolicy,
  type WorktreeBranchNaming,
  type WorktreeCleanupSettings,
  type WorktreeDirtyPolicy,
  type WorktreeProjectCleanupMode,
  type WorktreeProjectOverride,
  type WorktreeSettings,
  type WorktreeSubmoduleMode,
} from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import type { Store } from "../../store/store.js";
import { guardSparseDirectories, normalizeSparsePaths } from "./sparse-input.js";

export const WORKTREE_SETTINGS_KEY = "settings:worktrees";

const MAX_LOCATION_LENGTH = 500;
const MAX_PREFIX_LENGTH = 64;
const MAX_DAYS = 365;

/** Expand leading `~` or `~/` / `~\` to the current user's home directory. */
export function expandWorktreeLocation(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) return resolve(homedir(), trimmed.slice(2));
  return resolve(trimmed);
}

/** Validate a Git branch prefix (may be empty, or segments separated by `/`). */
export function normalizeBranchPrefix(raw: string): string {
  const trimmed = raw.trim().replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  if (!trimmed) return "";
  if (trimmed.length > MAX_PREFIX_LENGTH) throw new HostError("bad_request", `分支前缀最多 ${MAX_PREFIX_LENGTH} 个字符。`);
  if (/[\s~^:?*[\]\\@{}\u0000-\u001f\u007f]/.test(trimmed) || trimmed.includes("..") || trimmed.includes("//") || trimmed.endsWith(".lock")) {
    throw new HostError("bad_request", "分支前缀包含 Git 不允许的字符。");
  }
  const segments = trimmed.split("/");
  if (segments.some((part) => !part || part.startsWith(".") || part.endsWith("."))) {
    throw new HostError("bad_request", "分支前缀各段不能以点号开头或结尾。");
  }
  return trimmed;
}

function checkLocation(raw: unknown): string {
  if (typeof raw !== "string") throw new HostError("bad_request", "工作树位置必须是路径字符串。");
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.length > MAX_LOCATION_LENGTH || /[\u0000-\u001f]/.test(trimmed)) {
    throw new HostError("bad_request", "工作树位置路径无效。");
  }
  const tilde = trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\");
  if (!tilde && !isAbsolute(trimmed)) throw new HostError("bad_request", "工作树位置请填写绝对路径（如 D:\\worktrees 或 ~/worktrees）。");
  const expanded = expandWorktreeLocation(trimmed);
  if (!isAbsolute(expanded)) throw new HostError("bad_request", "工作树位置请填写绝对路径（如 D:\\worktrees 或 ~/worktrees）。");
  return trimmed;
}

function checkBoolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new HostError("bad_request", `${label} 必须是布尔值。`);
  return value;
}

function checkDays(value: unknown, label: string, min: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > MAX_DAYS) {
    throw new HostError("bad_request", `${label} 必须是 ${min} 到 ${MAX_DAYS} 之间的整数。`);
  }
  return value;
}

function checkEnum<T extends string>(value: unknown, allowed: readonly T[], label: string): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw new HostError("bad_request", `${label} 必须是以下值之一：${allowed.join(", ")}。`);
  }
  return value as T;
}

function checkCleanup(raw: unknown): WorktreeCleanupSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new HostError("bad_request", "工作树清理设置格式无效。");
  const o = raw as Record<string, unknown>;
  return {
    deleteOnSessionDelete: checkBoolean(o.deleteOnSessionDelete ?? DEFAULT_WORKTREE_CLEANUP_SETTINGS.deleteOnSessionDelete, "deleteOnSessionDelete"),
    deleteMerged: checkBoolean(o.deleteMerged ?? DEFAULT_WORKTREE_CLEANUP_SETTINGS.deleteMerged, "deleteMerged"),
    deleteInactive: checkBoolean(o.deleteInactive ?? DEFAULT_WORKTREE_CLEANUP_SETTINGS.deleteInactive, "deleteInactive"),
    inactiveDays: checkDays(o.inactiveDays ?? DEFAULT_WORKTREE_CLEANUP_SETTINGS.inactiveDays, "不活跃天数", 1),
    deleteCompleted: checkBoolean(o.deleteCompleted ?? DEFAULT_WORKTREE_CLEANUP_SETTINGS.deleteCompleted, "deleteCompleted"),
    completedDays: checkDays(o.completedDays ?? DEFAULT_WORKTREE_CLEANUP_SETTINGS.completedDays, "已搞定保留天数", 0),
    deleteUnchanged: checkBoolean(o.deleteUnchanged ?? DEFAULT_WORKTREE_CLEANUP_SETTINGS.deleteUnchanged, "deleteUnchanged"),
    keepDirty: checkEnum<WorktreeDirtyPolicy>(o.keepDirty ?? DEFAULT_WORKTREE_CLEANUP_SETTINGS.keepDirty, WORKTREE_DIRTY_POLICIES, "keepDirty"),
  };
}

function checkSparsePolicy(raw: unknown): SparseCheckoutPolicy | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new HostError("bad_request", "按需检出规则格式无效。");
  const o = raw as Record<string, unknown>;
  const policy: SparseCheckoutPolicy = {};
  for (const key of ["alwaysInclude", "preventWholeDirectory"] as const) {
    const paths = o[key];
    if (paths !== undefined && !(Array.isArray(paths) && !paths.length)) policy[key] = normalizeSparsePaths(paths);
  }
  if (o.groups !== undefined) {
    if (!o.groups || typeof o.groups !== "object" || Array.isArray(o.groups)) throw new HostError("bad_request", "工作树文件组格式无效。");
    const entries = Object.entries(o.groups);
    if (entries.length > 32) throw new HostError("bad_request", "每个项目最多设置 32 个文件组。");
    const names = new Set<string>();
    const groups: Record<string, string[]> = {};
    for (const [rawName, paths] of entries) {
      const name = rawName.trim();
      if (!name || name.length > 64 || /[\u0000-\u001f]/.test(rawName) || Object.hasOwn(Object.prototype, name) || name === "prototype") {
        throw new HostError("bad_request", "请使用 1 至 64 个字符的文件组名称，不能使用保留名称或换行。");
      }
      const key = name.normalize("NFC").toLowerCase();
      if (names.has(key)) throw new HostError("bad_request", "文件组名称不能重复。");
      names.add(key);
      groups[name] = normalizeSparsePaths(paths);
    }
    if (entries.length) policy.groups = groups;
  }
  if (policy.preventWholeDirectory) {
    guardSparseDirectories([...(policy.alwaysInclude ?? []), ...Object.values(policy.groups ?? {}).flat()], policy.preventWholeDirectory);
  }
  for (const [key, label, max] of [["maxFiles", "文件数上限", 10_000_000], ["maxMiB", "体积上限（MiB）", 10_485_760]] as const) {
    const value = o[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > max) {
      throw new HostError("bad_request", label + "必须是 1 至 " + max + " 之间的整数。");
    }
    policy[key] = value;
  }
  return Object.keys(policy).length ? policy : undefined;
}

function checkProjectOverride(raw: unknown): WorktreeProjectOverride | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new HostError("bad_request", "项目工作树覆盖设置格式无效。");
  const o = raw as Record<string, unknown>;
  const out: WorktreeProjectOverride = {};
  if (o.checkoutMode !== undefined) out.checkoutMode = checkEnum(o.checkoutMode, WORKTREE_CHECKOUT_MODES, "检出方式");
  if (o.sparsePolicy !== undefined) {
    const policy = checkSparsePolicy(o.sparsePolicy);
    if (policy) out.sparsePolicy = policy;
  }
  if (o.startFromRemote !== undefined) out.startFromRemote = checkBoolean(o.startFromRemote, "startFromRemote");
  if (o.submodules !== undefined) out.submodules = checkEnum<WorktreeSubmoduleMode>(o.submodules, WORKTREE_SUBMODULE_MODES, "submodules");
  if (o.branchNaming !== undefined) out.branchNaming = checkEnum<WorktreeBranchNaming>(o.branchNaming, WORKTREE_BRANCH_NAMINGS, "branchNaming");
  if (o.branchPrefix !== undefined) {
    if (typeof o.branchPrefix !== "string") throw new HostError("bad_request", "分支前缀必须是字符串。");
    out.branchPrefix = normalizeBranchPrefix(o.branchPrefix);
  }
  if (o.autoCleanup !== undefined) out.autoCleanup = checkEnum<WorktreeProjectCleanupMode>(o.autoCleanup, WORKTREE_PROJECT_CLEANUP_MODES, "autoCleanup");
  return Object.keys(out).length ? out : null;
}

export function checkWorktreeSettings(raw: unknown, knownWorkspaceIds?: ReadonlySet<Id>): WorktreeSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new HostError("bad_request", "工作树设置格式无效。");
  const o = raw as Record<string, unknown>;
  const location = checkLocation(o.location ?? DEFAULT_WORKTREE_SETTINGS.location);
  const startFromRemote = checkBoolean(o.startFromRemote ?? DEFAULT_WORKTREE_SETTINGS.startFromRemote, "startFromRemote");
  const submodules = checkEnum<WorktreeSubmoduleMode>(o.submodules ?? DEFAULT_WORKTREE_SETTINGS.submodules, WORKTREE_SUBMODULE_MODES, "submodules");
  const branchNaming = checkEnum<WorktreeBranchNaming>(o.branchNaming ?? DEFAULT_WORKTREE_SETTINGS.branchNaming, WORKTREE_BRANCH_NAMINGS, "branchNaming");
  const prefixRaw = o.branchPrefix ?? DEFAULT_WORKTREE_SETTINGS.branchPrefix;
  if (typeof prefixRaw !== "string") throw new HostError("bad_request", "分支前缀必须是字符串。");
  const branchPrefix = normalizeBranchPrefix(prefixRaw);
  const cleanup = o.cleanup === undefined ? { ...DEFAULT_WORKTREE_CLEANUP_SETTINGS } : checkCleanup(o.cleanup);

  const projects: Record<Id, WorktreeProjectOverride> = {};
  if (o.projects !== undefined) {
    if (!o.projects || typeof o.projects !== "object" || Array.isArray(o.projects)) {
      throw new HostError("bad_request", "项目覆盖设置必须是对象。");
    }
    for (const [workspaceId, value] of Object.entries(o.projects as Record<string, unknown>)) {
      if (!workspaceId || value === null || value === undefined) continue;
      if (knownWorkspaceIds && !knownWorkspaceIds.has(workspaceId)) continue;
      const checked = checkProjectOverride(value);
      if (checked) projects[workspaceId] = checked;
    }
  }

  const checkoutMode = o.checkoutMode === undefined ? DEFAULT_WORKTREE_SETTINGS.checkoutMode : checkEnum(o.checkoutMode, WORKTREE_CHECKOUT_MODES, "检出方式");
  return { checkoutMode, location, startFromRemote, submodules, branchNaming, branchPrefix, cleanup, projects };
}

export function checkCheckoutMode(value: unknown, useTree: boolean) {
  if (value === undefined) return undefined;
  if (!useTree) throw new HostError("bad_request", "只有新建独立工作树时才能指定检出方式。");
  return checkEnum(value, WORKTREE_CHECKOUT_MODES, "检出方式");
}

export function readWorktreeSettings(store: Store): WorktreeSettings {
  const raw = store.getKv(WORKTREE_SETTINGS_KEY)?.value;
  if (!raw) return { ...DEFAULT_WORKTREE_SETTINGS, cleanup: { ...DEFAULT_WORKTREE_CLEANUP_SETTINGS }, projects: {} };
  try {
    return checkWorktreeSettings(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_WORKTREE_SETTINGS, cleanup: { ...DEFAULT_WORKTREE_CLEANUP_SETTINGS }, projects: {} };
  }
}

export function assertWorktreeSettingsCurrent(store: Store, expected: unknown): void {
  if (!isDeepStrictEqual(readWorktreeSettings(store), checkWorktreeSettings(expected))) {
    throw new HostError("conflict", "工作树设置已在其他窗口更改，请核对最新设置后重试。");
  }
}

export function writeWorktreeSettings(store: Store, raw: unknown): WorktreeSettings {
  const known = new Set(store.listWorkspaces().map((w) => w.id));
  const checked = checkWorktreeSettings(raw, known);
  // Older clients post a complete settings object without this field, even for cleanup-only edits.
  if ((raw as WorktreeSettings).checkoutMode === undefined) checked.checkoutMode = readWorktreeSettings(store).checkoutMode;
  store.setKv(WORKTREE_SETTINGS_KEY, JSON.stringify(checked));
  return checked;
}

export function resolveProjectWorktreeSettings(store: Store, workspaceId?: Id): ResolvedWorktreeSettings {
  return resolveWorktreeSettings(readWorktreeSettings(store), workspaceId);
}
