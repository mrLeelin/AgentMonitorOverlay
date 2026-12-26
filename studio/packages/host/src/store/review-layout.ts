import { lstatSync } from "node:fs";
import { resolve } from "node:path";

// Also read directly from source by the standalone precompile CLI, before any Host build exists.
export const REVIEW_RUNS_KEY = "plane-unity.runs";
export const REVIEW_ROOT_KEY = "unity.acceptance.storage";

// Store a layout, never an arbitrary absolute path. Relocating the entire AMO data directory must still work.
export function unityStorageRoot(data: string, layout?: string, hasLegacyRuns = false) {
  const legacy = resolve(data, "plane-unity"), plugin = resolve(data, "plugins", "unity");
  if (layout === "legacy") return legacy;
  if (layout === "plugin") return plugin;
  if (layout !== undefined) throw new Error("Unity 验收目录登记无法识别，请先核实数据目录。");
  // Older Hosts did not register a layout. Even a temporarily unavailable tree still owns its evidence.
  return hasLegacyRuns || lstatSync(legacy, { throwIfNoEntry: false }) ? legacy : plugin;
}
