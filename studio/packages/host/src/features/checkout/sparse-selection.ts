import { createHash } from "node:crypto";
import type { SparseCheckoutPolicy, SparseWorktreePreview } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { mergeSparsePaths, normalizeSparsePaths } from "./sparse-input.js";
import { previewSparsePaths } from "./sparse.js";

export interface SparseScope {
  checkout: string;
  within: string;
  /** The inventory id alone is a hash of a directory and can outlive a task assignment. */
  binding?: { tree: string; workspace: string; task?: string };
  paths: string[];
  appliedPaths: string[];
  policy?: SparseCheckoutPolicy;
  includeGitmodules: boolean;
  cumulativeLimit?: number;
  needsCheck?: boolean;
}

export function requestedSparsePaths(args: Record<string, unknown>, policy?: SparseCheckoutPolicy) {
  const paths = new Set(args.paths === undefined ? [] : normalizeSparsePaths(args.paths));
  if (args.groups !== undefined) {
    if (!Array.isArray(args.groups) || !args.groups.length || args.groups.length > 32) throw new HostError("bad_request", "请提供 1 至 32 个工作树文件组。");
    for (const name of args.groups) {
      if (typeof name !== "string" || !policy?.groups || !Object.hasOwn(policy.groups, name)) throw new HostError("bad_request", "工作树没有这个文件组，请先预览可用的文件组。");
      for (const path of policy.groups[name]!) paths.add(path);
    }
  }
  return paths.size ? normalizeSparsePaths([...paths]) : [];
}

/** Both Studio and the agent must see the same budget, including paths requested but not yet verified. */
export async function previewSelection(info: SparseScope, added: string[], head?: string): Promise<SparseWorktreePreview> {
  const paths = mergeSparsePaths(info.paths, added, info.cumulativeLimit);
  const plan = await previewSparsePaths(info.checkout, info.within, paths, info.includeGitmodules, info.policy);
  const applied = new Set(info.appliedPaths);
  const pending = info.paths.filter(path => !applied.has(path));
  const revision = createHash("sha256").update(JSON.stringify([head, info, added, plan])).digest("hex");
  return { ...plan, revision, appliedPaths: info.appliedPaths, groups: Object.keys(info.policy?.groups ?? {}),
    pending: info.needsCheck && !pending.length ? info.paths : pending, maxFiles: info.policy?.maxFiles, maxMiB: info.policy?.maxMiB };
}
