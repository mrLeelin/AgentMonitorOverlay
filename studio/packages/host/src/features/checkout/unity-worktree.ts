import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { isObjectId } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { projectVersionFile as versionFile } from "../unityproject/unity-project.js";
import { git } from "../repository/git.js";

const run = promisify(execFile);
// Installed Studio stages .agents in resources/app; source development finds it at the repository root.
const skillScript = ".agents/skills/unity-worktree-cow/scripts/unity-worktree-cow.sh";
const packagedSkill = fileURLToPath(new URL(`../../../../../${skillScript}`, import.meta.url));
const sourceSkill = fileURLToPath(new URL(`../../../../../../${skillScript}`, import.meta.url));
const windowsPathForBash = (path: string) => path.replaceAll("\\", "/");

export type UnityProject = { prefix: string; version: string };

/** AMO projects may point at either the Unity directory or its containing Git repository. */
export async function unityProjects(root: string, workspace: string, commit: string): Promise<UnityProject[]> {
  if (process.platform !== "win32") return [];
  const project = await realpath(workspace), repository = await realpath(root);
  const readVersion = async (directory: string): Promise<UnityProject | null> => {
    if (!(await stat(join(directory, versionFile)).catch(() => null))?.isFile()) return null;
    const prefix = windowsPathForBash(relative(repository, directory));
    const versionText = await git(root, ["show", `${commit}:${prefix ? `${prefix}/` : ""}${versionFile}`], 16_384).catch(() => "");
    const version = (/^m_EditorVersionWithRevision:\s*(.+)$/m.exec(versionText) ?? /^m_EditorVersion:\s*(.+)$/m.exec(versionText))?.[1]?.trim();
    return version ? { prefix, version } : null;
  };
  const direct = await readVersion(project);
  if (direct) return [direct];
  const entries = await readdir(project, { withFileTypes: true });
  const nested: UnityProject[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const item = await readVersion(join(project, entry.name));
    if (item) nested.push(item);
  }
  return nested;
}

function tempBranch(checkout: string): string {
  return `amo/uwt/${createHash("sha256").update(checkout.toLowerCase()).digest("hex").slice(0, 24)}`;
}

const isFile = async (path: string) => (await stat(path).catch(() => null))?.isFile() === true;

export async function unityCacheRoot(cwd: string): Promise<string> {
  const local = (await git(cwd, ["config", "--local", "--get", "amo.unityCacheRoot"]).catch(() => "")).trim();
  const configured = local || process.env.UWT_CACHE_ROOT?.trim();
  if (configured && isAbsolute(configured)) return configured;
  const common = (await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim();
  return join(common, "uwt");
}

export async function hasGolden(cwd: string, project: UnityProject, cache: string, expectedCommit?: string): Promise<boolean> {
  const metadata = await readFile(join(cache, "golden.txt"), "utf8").catch(() => "");
  const lines = metadata.split(/\r?\n/);
  const field = (key: string) => lines.find((line) => line.startsWith(`${key}=`))?.slice(key.length + 1);
  const commit = field("commit");
  if (expectedCommit && commit !== expectedCommit) return false;
  if (field("vcs") !== "git" || field("prefix") !== project.prefix || field("unity_version") !== project.version || !commit || !isObjectId(commit)) return false;
  if (!await isFile(join(cache, "golden.index")) || !await isFile(join(cache, "golden", "Library", "ArtifactDB"))) return false;
  // A configured cache can be an imported baseline for this repository or another project's snapshot.
  return git(cwd, ["cat-file", "-e", `${commit}^{commit}`]).then(() => true, () => false);
}

/** `uwt new` needs a branch; AMO task worktrees are detached at the exact approved commit. */
export async function finishUnityClone(source: string, checkout: string, base: string, projects: readonly UnityProject[]): Promise<void> {
  const branch = `refs/heads/${tempBranch(checkout)}`;
  const ref = (await git(checkout, ["symbolic-ref", "--quiet", "HEAD"]).catch(() => "")).trim();
  if (ref && ref !== branch) return;
  const branchHead = (await git(source, ["show-ref", "--verify", "--hash", branch]).catch(() => "")).trim();
  if (!branchHead && !ref) return;
  const project = projects[0];
  const head = (await git(checkout, ["rev-parse", "HEAD"])).trim();
  if (!project || projects.length !== 1 || head !== base || branchHead !== base || !await isFile(join(checkout, project.prefix, "Library", ".uwt-hydration.txt")) ||
      (await git(checkout, ["status", "--porcelain=v1", "--untracked-files=no"])).trim()) {
    throw new HostError("conflict", "Unity 工作树的写时复制未完成，请检查原工作树目录后重试。");
  }
  if (ref) await git(checkout, ["update-ref", "--no-deref", "HEAD", base, base]);
  await git(source, ["update-ref", "-d", branch, base]);
}

async function unityTool(sourceRoot: string) {
  const execPath = (await git(sourceRoot, ["--exec-path"])).trim();
  const bash = join(execPath, "..", "..", "..", "bin", "bash.exe");
  if (!await isFile(bash)) return;
  const override = process.env.AMO_STUDIO_UWT_SCRIPT?.trim();
  if (override && (!isAbsolute(override) || !await isFile(override))) return;
  const script = override || (await isFile(packagedSkill) ? packagedSkill : await isFile(sourceSkill) ? sourceSkill : undefined);
  return { bash, script };
}

async function runUnityTool(tool: { bash: string; script?: string }, cwd: string, cache: string, args: string[], acceptance: boolean) {
  const { bash, script } = tool;
  // The official probe expects fsutil's English Ref field. Only this hidden console changes encoding.
  const command = ["-c", 'chcp.com 65001 >/dev/null 2>&1; exec "$@"', "uwt", script ? "/usr/bin/bash" : "uwt", ...(script ? [windowsPathForBash(script)] : []), ...args];
  await run(bash, command, {
    cwd, env: { ...process.env, UWT_CACHE_ROOT: windowsPathForBash(cache), GIT_TERMINAL_PROMPT: "0",
      ...(acceptance && { GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: "/dev/null",
        GIT_CONFIG_KEY_1: "core.fsmonitor", GIT_CONFIG_VALUE_1: "false" }) },
    timeout: 10 * 60_000, maxBuffer: 1024 * 1024, windowsHide: true,
  });
}

// Killing Git Bash does not guarantee that its child process has stopped writing.
export class UnityCacheInterrupted extends HostError {}

/** The caller allocates a new cache for seed and an empty destination for hydrate. Never replace in place. */
export async function runUnityCacheTool(cwd: string, cache: string, action: "seed" | "hydrate") {
  const tool = await unityTool(cwd);
  if (!tool?.script) throw new HostError("conflict", "找不到内置 Unity 工作树工具或 Git Bash，请检查安装。");
  try { await runUnityTool(tool, cwd, cache, [action], true); }
  catch (error) {
    const failure = error as { killed?: boolean; code?: string | number };
    if (failure.killed || typeof failure.code !== "number")
      throw new UnityCacheInterrupted("conflict", "快照工具中断，无法确认写入结束，已保留临时目录。请检查后台进程和磁盘状态。");
    throw new HostError("conflict", action === "seed" ? "生成基准快照失败，请检查 Editor 占用、块克隆支持和磁盘空间。" : "还原基准快照失败，请核对 Library 和磁盘空间。");
  }
}

export async function tryUnityClone(sourceRoot: string, checkout: string, base: string, projects: readonly UnityProject[], cache: string, acceptance = false): Promise<boolean> {
  const project = projects[0];
  if (!project || projects.length !== 1 || !await hasGolden(sourceRoot, project, cache)) return false;
  const cwd = join(sourceRoot, project.prefix);
  const tool = await unityTool(sourceRoot);
  if (!tool || acceptance && !tool.script) return false;
  const branch = tempBranch(checkout), ref = `refs/heads/${branch}`;
  const branchExists = async () => (await git(sourceRoot, ["for-each-ref", "--format=%(refname)", ref])).split(/\r?\n/).includes(ref);
  if (await branchExists()) throw new HostError("conflict", "本次写时复制使用的临时分支已经存在，请检查上一次创建结果。");
  const args = ["new", branch, "--base", base, "--path", windowsPathForBash(checkout), "--verify", "--json"];
  try {
    await runUnityTool(tool, cwd, cache, args, acceptance);
  } catch (error) {
    // A refusal (for example a missing tool or cache on another volume) may fall back only before any checkout survives.
    const absent = await lstat(checkout).then(() => false, (err: NodeJS.ErrnoException) => err.code === "ENOENT");
    const failure = error as { killed?: boolean; code?: string | number };
    if (!failure.killed && typeof failure.code === "number" && absent && !await branchExists()) return false;
    throw new HostError("conflict", "Unity 写时复制创建中断，请检查这个工作树的目录和临时分支后重试。");
  }
  const head = (await git(checkout, ["rev-parse", "HEAD"])).trim();
  const current = (await git(checkout, ["symbolic-ref", "HEAD"])).trim();
  if (head !== base || current !== ref) throw new HostError("conflict", "Unity 写时复制返回的工作树与批准的 Git 基准不符。");
  await finishUnityClone(sourceRoot, checkout, base, projects);
  return true;
}
