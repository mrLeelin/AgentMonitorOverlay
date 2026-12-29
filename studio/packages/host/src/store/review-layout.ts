import { lstatSync } from "node:fs";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import type { UnityRefsVolume } from "@amo-studio/protocol";

// Also read directly from source by the standalone precompile CLI, before any Host build exists.
export const REVIEW_RUNS_KEY = "plane-unity.runs";
export const REVIEW_ROOT_KEY = "unity.acceptance.storage";
export const REVIEW_SETTINGS_KEY = "unity.acceptance.settings";
export const PLACEMENTS_KEY = "unity.acceptance.placements";

export type UnityBinding = {
  local: string; revision: number; anchor: string; switchedAt: number;
  key: string; refs?: UnityRefsVolume;
  backup?: { key: string; refs?: UnityRefsVolume; commit: string };
};

export function unityProjectKey(project: string, dataRoot: string, refs?: UnityRefsVolume) {
  const source = process.platform === "win32" ? project.toLowerCase() : project;
  // Preserve existing checkouts. Separate profiles must not claim the same external tree.
  const identity = refs ? JSON.stringify([source, dataRoot.toLowerCase(), refs.id]) : source;
  return createHash("sha256").update(identity).digest("hex").slice(0, 24);
}

/** Use the last registered checkout even after the user stops or reconfigures the storage provider.
 * A request which failed before it owned a directory does not pin an otherwise unused location. */
export function unityPlacement(project: string, dataRoot: string,
  rows: readonly { key: string; refs?: UnityRefsVolume; state?: string; project?: string; cleanup?: unknown; started?: number }[],
  assigned?: UnityRefsVolume | (() => UnityRefsVolume | undefined), bindings: readonly UnityBinding[] = []) {
  const local = unityProjectKey(project, dataRoot);
  // Evidence refers to the original checkout forever. A later receipt must not undo an explicit move.
  const active = bindings.find(binding => binding.local === local);
  if (active) {
    if (active.refs) refsProjectDirectory(active.key, active.refs);
    if (active.key !== unityProjectKey(project, dataRoot, active.refs)) throw new Error("验收工程迁移登记不匹配，请核对数据目录和原卷。");
    return { key: active.key, refs: active.refs };
  }
  const keys = new Map<string, string>();
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    if (!row.project && !row.started && !row.cleanup && !["queued", "preparing", "opening", "recording", "playing"].includes(row.state ?? "")) continue;
    if (row.refs === undefined) {
      if (row.key === local) return { key: local, refs: undefined };
      continue;
    }
    const key = keys.get(row.refs.id) ?? unityProjectKey(project, dataRoot, row.refs);
    keys.set(row.refs.id, key);
    if (row.key === key) {
      refsProjectDirectory(key, row.refs);
      return { key, refs: row.refs };
    }
  }
  // Legacy Hosts could have a valid on-disk checkout with no remaining run history.
  if (assigned && lstatSync(join(dataRoot, local, "worktree"), { throwIfNoEntry: false })) return { key: local, refs: undefined };
  const refs = typeof assigned === "function" ? assigned() : assigned;
  return { key: refs ? unityProjectKey(project, dataRoot, refs) : local, refs };
}

export function refsProjectDirectory(key: string, refs: UnityRefsVolume) {
  if (!refs || typeof refs.drive !== "string" || typeof refs.id !== "string" || typeof refs.serial !== "string" ||
      !/^[A-Z]$/.test(refs.drive) || !/^[a-f0-9]{64}$/.test(refs.id) || !/^[0-9]{1,20}$/.test(refs.serial) ||
      !/^[a-f0-9]{24}$/.test(key)) throw new Error("ReFS 验收工程登记无效，已保留现场。");
  return join(refs.drive + ":\\", "AMO", "UnityAcceptance", key);
}

// Store a layout, never an arbitrary absolute path. Relocating the entire AMO data directory must still work.
export function unityStorageRoot(data: string, layout?: string, hasLegacyRuns = false) {
  const legacy = resolve(data, "plane-unity"), plugin = resolve(data, "plugins", "unity");
  if (layout === "legacy") return legacy;
  if (layout === "plugin") return plugin;
  if (layout !== undefined) throw new Error("Unity 验收目录登记无法识别，请先核实数据目录。");
  // Older Hosts did not register a layout. Even a temporarily unavailable tree still owns its evidence.
  return hasLegacyRuns || lstatSync(legacy, { throwIfNoEntry: false }) ? legacy : plugin;
}
