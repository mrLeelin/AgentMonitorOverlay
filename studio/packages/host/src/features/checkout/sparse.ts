import type { SparseCheckoutPolicy, SparseWorktreePreview } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { guardSparseDirectories, normalizeSparsePaths } from "./sparse-input.js";
import { pathBatches, sparseGit, visitSparseTree, type SparseEntry } from "./sparse-git.js";
import { checkRepositoryPath, checkSparseFiles, included, sparseState, writeSparseRules, type SparseState } from "./sparse-state.js";
import { resolveSparseRules } from "./sparse-rules.js";

const guidance = ["AGENTS.md", "CLAUDE.md", ".gitattributes", ".gitignore"];
const normalized = (values: string[]) => values.length ? normalizeSparsePaths(values, values.length) : [];
const projectPrefix = (within: string) => within ? normalizeSparsePaths([within])[0]! + "/" : "";

export type SparsePreview = Pick<SparseWorktreePreview, "paths" | "automatic" | "existing" | "missing" | "files" | "bytes" | "totalFiles" | "totalBytes" | "unknown" | "blocked">;

export function rulesFor(checkout: string, prefix: string, paths: string[], tree: string, policy: SparseCheckoutPolicy, includeGitmodules: boolean, previous: string[]) {
  const direct = normalized(paths);
  const selected = new Set(direct.map(path => prefix + path));
  const requested = new Set([...selected, ...normalized(policy.alwaysInclude ?? []).map(path => prefix + path)]);
  const allowed = new Set([".gitmodules"]);
  const ancestors = (path: string, into: Set<string>) => {
    for (const file of guidance) into.add(file);
    for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) {
      for (const file of guidance) into.add(path.slice(0, i + 1) + file);
    }
  };
  ancestors(prefix, allowed);
  const automatic = new Set(allowed);
  if (!includeGitmodules) automatic.delete(".gitmodules");
  const rules = resolveSparseRules(checkout, tree, [...requested], previous);
  for (const rule of rules) {
    for (const path of rule.relatedPaths) requested.add(path);
    for (const path of rule.filesOnly) if (path.startsWith(prefix)) automatic.add(path);
  }
  for (const path of requested) ancestors(path, automatic);
  const all = [...new Set([...requested, ...automatic, ...previous])].sort();
  for (const rule of rules) rule.validate(all);
  guardSparseDirectories(all, normalized(policy.preventWholeDirectory ?? []).map(dir => prefix + dir));
  for (const path of all) {
    checkRepositoryPath(path);
    if (!path.startsWith(prefix) && !allowed.has(path)) throw new HostError("conflict", "已有稀疏规则涉及项目外路径，请先核对：" + path);
  }
  return { direct, selected, requested, automatic, all };
}

/** Cheap dispatch validation. Full estimates use the immutable commit, outside the dispatch transaction. */
export function guardSparseRequest(checkout: string, within: string, paths: string[], tree = "HEAD", policy: SparseCheckoutPolicy = {}) {
  rulesFor(checkout, projectPrefix(within), paths, tree, policy, false, []);
}

// A path that Git did not list might be new, or it might descend through a hidden file, symlink
// or gitlink. Check only those ancestors, without listing a whole subtree for a new file.
async function checkMissingParents(state: SparseState, requested: Set<string>, matched: Set<string>) {
  const parents = new Set<string>();
  for (const path of requested) {
    if (matched.has(path)) continue;
    for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) parents.add(path.slice(0, i));
  }
  for (const batch of pathBatches(parents)) {
    const rows = await sparseGit(state.root, ["--literal-pathspecs", "ls-tree", "-z", state.head, "--", ...batch]);
    for (const row of rows.split("\0")) {
      const path = row.slice(row.indexOf("\t") + 1);
      if (parents.has(path) && !row.startsWith("040000 ")) throw new HostError("conflict", "检出路径经过仓库中的文件、链接或子模块：" + path);
    }
  }
}

async function plan(state: SparseState, within: string, paths: string[], includeGitmodules: boolean, policy: SparseCheckoutPolicy) {
  const prefix = state.prefix + projectPrefix(within);
  const { direct, selected, requested, all } = rulesFor(state.root, prefix, paths, state.head, policy, includeGitmodules, state.oldRules);
  const old = new Set(state.oldRules), entries = new Map<string, SparseEntry>();
  const matched = new Set<string>(), folded = new Map<string, string>();
  const preview: SparsePreview = { paths: direct, automatic: [], existing: [], missing: [], files: 0, bytes: 0, totalFiles: 0, totalBytes: 0, unknown: false };
  const complete = await visitSparseTree(state.root, state.head, all, (path, entry) => {
    if (entries.has(path)) return true;
    const key = path.toLowerCase();
    if (folded.has(key)) throw new HostError("conflict", "仓库中有大小写冲突的文件：" + path);
    folded.set(key, path);
    if (entry.mode === "120000") throw new HostError("conflict", "请将符号链接排除在检出范围外：" + path);
    if (entry.bytes === null) {
      preview.unknown = true;
      if (entry.mode !== "160000") preview.blocked = "本地缺少 Git 对象，无法安全估算检出大小：" + path;
    }
    entries.set(path, entry);
    matched.add(path);
    for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) matched.add(path.slice(0, i));
    if (!included(old, path)) {
      preview.files++;
      preview.bytes += entry.bytes ?? 0;
    }
    preview.totalFiles++;
    preview.totalBytes += entry.bytes ?? 0;
    if (policy.maxFiles !== undefined && preview.totalFiles > policy.maxFiles) preview.blocked = "检出后将超过项目文件数上限 " + policy.maxFiles + "，请缩小范围。";
    if (policy.maxMiB !== undefined && preview.totalBytes > policy.maxMiB * 1024 * 1024) preview.blocked = "检出后将超过项目文件大小上限 " + policy.maxMiB + " MiB，请缩小范围。";
    return !preview.blocked;
  });
  const rules = new Set(state.oldRules);
  if (!complete) {
    preview.unknown = true;
    return { preview, rules, entries };
  }
  await checkMissingParents(state, requested, matched);
  for (const path of all) {
    // Explicit new paths must be stageable, but an automatic file rule must never expand a directory.
    if (!requested.has(path) && !old.has(path) && matched.has(path) && !entries.has(path)) throw new HostError("conflict", "自动补齐路径指向目录，请核对：" + path);
    if (requested.has(path) || matched.has(path)) rules.add(path);
    if (!selected.has(path) && !old.has(path) && matched.has(path)) preview.automatic.push(path);
  }
  for (const path of direct) {
    if (!matched.has(prefix + path)) preview.missing.push(path);
    else if (included(old, prefix + path)) preview.existing.push(path);
  }
  return { preview, rules, entries };
}

export async function previewSparsePaths(checkout: string, within: string, paths: string[], includeGitmodules = false, policy: SparseCheckoutPolicy = {}, treeRef?: string): Promise<SparsePreview> {
  const state = await sparseState(checkout, treeRef);
  const { preview, entries } = await plan(state, within, paths, includeGitmodules, policy);
  // LFS pointers have a small, known Git size. Their download cost is a separate, unknown value.
  if (!preview.unknown) {
    const small = [...entries].filter(([, entry]) => entry.bytes !== null && entry.bytes <= 1024).map(([path]) => path);
    for (const batch of pathBatches(small)) {
      const attrs = await sparseGit(state.root, ["check-attr", "--source=" + state.head, "-z", "--stdin", "filter"], batch.join("\0") + "\0");
      if (attrs.split("\0").some((value, i) => i % 3 === 2 && value === "lfs")) {
        preview.unknown = true;
        break;
      }
    }
  }
  return preview;
}

export async function setSparsePaths(checkout: string, within: string, paths: string[], includeGitmodules = false, policy: SparseCheckoutPolicy = {}, initial = false, beforeApply?: () => void): Promise<void> {
  const state = await sparseState(checkout, undefined, true, initial);
  const { preview, rules, entries } = await plan(state, within, paths, includeGitmodules, policy);
  if (preview.blocked) throw new HostError("bad_request", preview.blocked);
  const before = await checkSparseFiles(state, rules, entries);
  const finish = await writeSparseRules(state, rules, beforeApply);
  if (!finish) return;
  await checkSparseFiles(state, rules, entries, before);
  await finish();
}
