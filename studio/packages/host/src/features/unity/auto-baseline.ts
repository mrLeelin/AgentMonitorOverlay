import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { z } from "zod";
import type { UnityBaselineStatus, UnityRefsVolume } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import type { Store } from "../../store/store.js";
import { hasGolden, runUnityCacheTool, UnityCacheInterrupted, unityProjects, type UnityProject } from "../checkout/unity-worktree.js";
import { git } from "../repository/git.js";
import { gitConfig } from "../repository/review-repository.js";
import { editorInstance, projectVersionFile } from "../unityproject/unity-project.js";
import { checkUnityVolume, prepareUnityVolume } from "./refs-storage.js";
import type { UnityReviewRun as Run } from "./shared-review.js";
import { checkLiveTree } from "./live-checkout.js";
import { sourceUnityBuildTarget } from "./build-target.js";

const registryKey = "unity.acceptance.baselines";
const hash = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const record = z.strictObject({
  generation: z.string().uuid(), volume: z.string().regex(/^[a-f0-9]{64}$/), commit: hash, tree: hash,
  prefix: z.string(), version: z.string().min(1), target: z.string(), createdAt: z.number().int().positive(),
});
const registry = z.record(z.string().regex(/^[a-f0-9]{24}$/), record);
type Baseline = z.infer<typeof record>;
export type BaselineTree = { directory: string; checkout: string; cwd: string; source: string; unityDirectory: string };
type Cache = { path: string; commit: string; version: string };
const conflict = (message: string) => new HostError("conflict", message);
const present = (path: string) => lstat(path).catch((e: NodeJS.ErrnoException) => {
  if (e.code !== "ENOENT") throw e;
});
const location = (dir: string, row: Baseline) => join(dir, "baseline-" + row.generation);
const marker = (row: Baseline) => JSON.stringify(record.parse(row));
const safeDir = async (path: string) => !!(await present(path))?.isDirectory() && !relative(path, await realpath(path));
const safeFile = async (path: string, max = Infinity) => {
  const stat = await present(path);
  return !!stat?.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= max && !relative(path, await realpath(path));
};

function records(store: Store) {
  try { return registry.parse(JSON.parse(store.getKv(registryKey)?.value ?? "{}")); }
  catch { throw conflict("基准快照登记损坏，已停用快照并保留原文件。"); }
}

export function baselineInventory(store: Store) {
  let saved: Record<string, Baseline>;
  try { saved = records(store); } catch { saved = {}; }
  return (directory: string, key: string, volume: string) => {
    const row = saved[key];
    if (row?.volume === volume) return location(directory, row);
  };
}

async function intact(cache: string, row: Baseline, repo: string) {
  const owner = join(cache, ".amo-baseline"), index = join(cache, "golden.index");
  const golden = join(cache, "golden"), library = join(golden, "Library"), version = join(golden, projectVersionFile);
  try {
    if (!await safeDir(cache) || !await safeFile(owner, 8192) || await readFile(owner, "utf8") !== marker(row) ||
        !await safeDir(golden) || !await safeDir(library) || await present(join(golden, ".git")) ||
        !await safeFile(join(cache, "golden.txt"), 65536) || !await safeFile(index) || !await safeFile(version, 16384) ||
        !await safeFile(join(library, "ArtifactDB")) || await present(join(library, "EditorInstance.json")) ||
        !await hasGolden(repo, row, cache, row.commit)) return false;
    const dataStore = join(library, "DataStore"), settings = join(library, "EditorUserBuildSettings.asset");
    if (await present(dataStore) && (!await safeDir(dataStore) || !await safeFile(join(dataStore, "uds.db"))) ||
        await present(settings) && !await safeFile(settings)) return false;
    const target = sourceUnityBuildTarget(golden);
    if (row.target && target && target !== row.target) return false;
    const sourceVersion = await git(repo, [...gitConfig, "show", row.commit + ":" + [row.prefix, projectVersionFile].filter(Boolean).join("/")], 16384);
    if (sourceVersion.replaceAll("\r\n", "\n") !== (await readFile(version, "utf8")).replaceAll("\r\n", "\n") ||
        (await git(repo, [...gitConfig, "rev-parse", row.commit + "^{tree}"])).trim() !== row.tree) return false;
    // UWT installs this index into a new checkout. A non-empty file alone does not prove it belongs to this tree.
    await git(repo, [...gitConfig, "diff-index", "--cached", "--quiet", "--no-ext-diff", row.commit, "--"], 16384, 60_000,
      { ...process.env, GIT_INDEX_FILE: index });
    return true;
  } catch { return false; }
}

// No untrusted cache path is stored. A cache is always a direct child of a verified AMO project directory.
async function discard(directory: string, refs: UnityRefsVolume, row: Baseline) {
  checkUnityVolume(directory, refs);
  const cache = location(directory, row), owner = join(cache, ".amo-baseline");
  if (!await present(cache)) return;
  if (row.volume !== refs.id || !await safeDir(cache) || !await safeFile(owner, 8192) || await readFile(owner, "utf8") !== marker(row))
    throw conflict("原快照归属无法核实，已保留目录。");
  for (const child of await readdir(cache, { withFileTypes: true })) {
    if (child.isDirectory() && /^golden(?:\.new)?$/.test(child.name)) continue;
    if (child.isFile() && /^(?:\.amo-baseline|golden(?:\.new)?\.(?:txt|index))$/.test(child.name)) continue;
    throw conflict("快照目录另有内容，已保留现场。");
  }
  checkUnityVolume(directory, refs);
  await rm(cache, { recursive: true, force: false });
}

export function latestBaselineSources(rows: Run[], volume: string) {
  const latest = new Map<string, Run>();
  for (const run of rows) {
    if (run.refs?.id !== volume || !run.started || run.reusedFrom) continue;
    if ((latest.get(run.key)?.started ?? 0) <= run.started) latest.set(run.key, run);
  }
  // A later failure or private snapshot supersedes the previous checkout even when it cannot seed one.
  return [...latest.values()].filter(run => run.state === "ready" && run.automated && run.project && run.tree &&
    !run.snapshot && !run.cleanup && !run.interrupted && !run.invalidatedAt && !run.canceled && !run.expired);
}

// Check before git clean. A previous interrupted hydration may have left the only copy of a Library.
export async function checkHydration(tree: Pick<BaselineTree, "directory" | "cwd">) {
  if (await present(join(tree.directory, ".amo-hydrating")) || await present(join(tree.cwd, "Library.uwt-new")) ||
      await present(join(tree.cwd, "Library.uwt-old"))) throw conflict("上次还原 Library 未完成，请先核对验收目录中的恢复文件。已保留现场。");
}

export async function hydrateBaseline(tree: BaselineTree, cache: Cache, verify: () => void) {
  const { directory, cwd } = tree, library = join(cwd, "Library"), pending = join(directory, ".amo-hydrating");
  const id = randomUUID();
  await checkHydration(tree);
  if (await present(library)) throw conflict("工程已出现 Library，已停止自动恢复。");
  verify();
  await writeFile(pending, id, { flag: "wx" });
  try {
    await runUnityCacheTool(cwd, cache.path, "hydrate");
  } catch (error) {
    // With no files written, e.g. an unavailable block clone tool, allow a normal import.
    verify();
    if (error instanceof UnityCacheInterrupted || await present(library) || await present(join(cwd, "Library.uwt-new")) ||
        await present(join(cwd, "Library.uwt-old"))) throw error;
  }
  verify();
  if (await present(library)) {
    const receipt = join(library, ".uwt-hydration.txt");
    const lines = await safeFile(receipt, 8192) ? (await readFile(receipt, "utf8")).split(/\r?\n/) : [];
    if (!await safeFile(join(library, "ArtifactDB")) || !lines.includes("golden_commit=" + cache.commit) || !lines.includes("golden_unity=" + cache.version))
      throw conflict("无法核对还原的 Library，请检查快照和验收目录。");
  }
  if (!await safeFile(pending, 64) || await readFile(pending, "utf8") !== id) throw conflict("还原记录已变化，已保留现场。");
  await unlink(pending);
}

async function verifySource(tree: BaselineTree, run: Run, authorize: () => void): Promise<UnityProject> {
  authorize();
  const { checkout, cwd, unityDirectory } = tree;
  checkUnityVolume(tree.directory, run.refs!, unityDirectory, run.id);
  await checkHydration(tree);
  if (relative(run.project!, cwd) || !await safeDir(join(cwd, "Library")) || editorInstance(cwd) !== undefined || await present(join(cwd, "Temp", "UnityLockfile")) ||
      !await safeFile(join(cwd, "Library", "ArtifactDB"))) throw conflict("请等待 Editor 正常退出，并确认 Library 已完整导入。");
  try { await checkLiveTree(checkout, cwd, run.commit); }
  catch { throw conflict("验收工程有额外修改，或当前检出与验收提交不符，已跳过生成。"); }
  const read = (...args: string[]) => git(checkout, [...gitConfig, ...args], 32 * 1024 * 1024, 60_000);
  if ((await read("rev-parse", "HEAD^{tree}")).trim() !== run.tree ||
      (await read("status", "--porcelain=v1", "--untracked-files=no")).trim() ||
      /(?:^|\0)[a-zS] /.test(await read("ls-files", "-v", "-z")))
    throw conflict("验收工程有修改、隐藏文件或提交不匹配，已跳过生成。");
  const projects = await unityProjects(checkout, cwd, run.commit);
  if (projects.length !== 1 || projects[0]!.prefix !== unityDirectory.replaceAll("\\", "/"))
    throw conflict("无法确认验收工程目录和 Unity 版本。");
  return projects[0]!;
}

export class UnityBaselines {
  private readonly states = new Map<string, UnityBaselineStatus>();
  private readonly attempted = new Map<string, string>();
  private readonly forced = new Set<string>();
  constructor(private readonly getStore: () => Store) {}

  retry(key: string) {
    this.attempted.delete(key);
    this.forced.add(key);
  }
  status(rows: Run[], volume: string): UnityBaselineStatus[] {
    const names = new Map<string, string>();
    const eligible = new Set(latestBaselineSources(rows, volume).map(row => row.key));
    for (const row of rows) if (row.refs?.id === volume) names.set(row.key, basename(row.unityDirectory || row.path));
    let saved: Record<string, Baseline>;
    try { saved = records(this.getStore()); }
    catch { return [...names].map(([key, name]) => ({ key, name, phase: "invalid", canRebuild: false, message: "基准快照登记损坏，已停用快照并保留原文件。" })); }
    return [...names].map(([key, name]) => {
      const last = saved[key], state = this.states.get(key);
      const info = last?.volume === volume ? { createdAt: last.createdAt, version: last.version, commit: last.commit } : undefined;
      const canRebuild = eligible.has(key) && state?.phase !== "waiting";
      if (state && (state.phase !== "waiting" || eligible.has(key))) return { ...info, ...state, canRebuild };
      return { key, name, ...info, canRebuild, phase: info ? "ready" : "waiting", message: info ? "已登记，使用前会重新校验。" : "等待干净提交通过后台验收。" };
    });
  }
  next(rows: Run[], volume: string) {
    return latestBaselineSources(rows, volume).find(row => this.attempted.get(row.key) !== row.id);
  }
  waiting(run: Run) {
    this.states.set(run.key, { key: run.key, name: basename(run.unityDirectory || run.path), phase: "waiting", message: "等待后台 Editor 正常退出，现有实例可继续使用。" });
  }
  failed(run: Run) {
    this.attempted.set(run.key, run.id);
    this.states.set(run.key, { key: run.key, name: basename(run.unityDirectory || run.path), phase: "failed", message: "未能获得后台验收使用权，请稍后重试。" });
  }
  async maintain(run: Run, resolveTree: () => BaselineTree, authorize: () => void) {
    const { key, refs } = run;
    if (!refs || !latestBaselineSources([run], refs.id).length) return;
    this.attempted.set(key, run.id);
    const force = this.forced.delete(key);
    const state = (phase: UnityBaselineStatus["phase"], message: string) =>
      this.states.set(key, { key, name: basename(run.unityDirectory || run.path), phase, message });
    state("building", "正在核对验收工程并生成快照。");
    try {
      const tree = resolveTree(), { directory, cwd, checkout } = tree;
      await prepareUnityVolume(directory, refs, false);
      const project = await verifySource(tree, run, authorize);
      const old = records(this.getStore())[key];
      if (!force && old?.volume === refs.id && old.tree === run.tree && old.prefix === project.prefix &&
          old.version === project.version && old.target === (run.buildTarget ?? "") && await intact(location(directory, old), old, checkout)) {
        authorize();
        state("ready", "已核对，工程内容没有变化。");
        return;
      }
      const entry = record.parse({ ...project, generation: randomUUID(), volume: refs.id, commit: run.commit,
        tree: run.tree, target: run.buildTarget ?? "", createdAt: Date.now() });
      const cache = location(directory, entry);
      authorize();
      await mkdir(cache);
      if (!await safeDir(cache)) throw conflict("快照目录已重定向。");
      await writeFile(join(cache, ".amo-baseline"), marker(entry), { flag: "wx" });
      // Seed a private generation. Only switch the durable pointer once the snapshot and source agree.
      try {
        authorize();
        await runUnityCacheTool(cwd, cache, "seed");
        await prepareUnityVolume(directory, refs, false);
        const checked = resolveTree();
        const after = await verifySource(checked, run, authorize);
        if (relative(checked.directory, directory) || after.version !== entry.version || after.prefix !== entry.prefix ||
            !await intact(cache, entry, checkout)) throw conflict("生成后快照与原提交不匹配。");
        authorize();
        const all = records(this.getStore());
        if (all[key]?.generation !== old?.generation) throw conflict("已有其他快照更新，请重新核对。");
        this.getStore().setKv(registryKey, JSON.stringify({ ...all, [key]: entry }));
      } catch (error) {
        if (!(error instanceof UnityCacheInterrupted)) await discard(directory, refs, entry).catch(() => {});
        throw error;
      }
      state("ready", "已校验，可用于重建验收工程和恢复缺失的 Library。");
      if (old) await discard(directory, refs, old).catch(() => state("ready", "新快照已就绪，旧目录未能清理。"));
    } catch (error) {
      state("failed", error instanceof HostError ? error.message : "快照未更新，请检查磁盘、工程归属和 Git 状态。");
    }
  }

  async cache(run: Run, tree: BaselineTree): Promise<Cache | undefined> {
    if (!run.refs) return;
    const { directory, source, unityDirectory } = tree;
    try {
      const row = records(this.getStore())[run.key];
      if (!row) return;
      checkUnityVolume(directory, run.refs);
      const cache = location(directory, row);
      const projects = await unityProjects(source, join(source, unityDirectory), run.commit);
      if (row.volume === run.refs.id && projects.length === 1 && row.version === projects[0]!.version &&
          row.prefix === projects[0]!.prefix && row.prefix === unityDirectory.replaceAll("\\", "/") &&
          row.target === (run.buildTarget ?? "") && await intact(cache, row, source)) return { path: cache, commit: row.commit, version: row.version };
    } catch { /* A stale or inaccessible snapshot does not invalidate the request. */ }
    this.states.set(run.key, { key: run.key, name: basename(unityDirectory || source), phase: "invalid",
      message: "快照缺失、已损坏或版本与平台不匹配，已跳过。下一次合格验收后更新。" });
  }
}
