import { gitConfig, gitEnv, repository, reviewBranch, reviewGit, reviewRef, reviewRoot, withinReviewPath } from "../repository/review-repository.js";
import { git } from "../repository/git.js";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync } from "node:fs";
import { chmod, mkdir, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fixturePolicy, isFixtureFile } from "../unityproject/fixture-policy.js";
import { editorTestMeta, editModeAssembly, projectEditorTest } from "../verification/editor-test.js";
import { EDITMODE_KIT_SOURCE, EDITMODE_KIT_VERSION } from "../verification/editmode-kit.js";
import { FixtureMetaError, verifyFixtureMetas } from "../unityproject/fixture-meta.js";
import { resolveUnityLayout } from "../unityproject/unity-layout.js";
export { fixturePolicy, isFixtureFile };
import { isAbsolute, join, posix, relative, sep } from "node:path";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import { UNITY_PLAYMODE_TEST_NAME, type TaskWorktreeEvidence } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { withoutComments } from "../../core/unity-declaration.js";

const conflict = (message: string) => new HostError("conflict", message);
const run = promisify(execFile);

async function removeScratch(dir: string): Promise<void> {
  if (process.platform === "win32") {
    // Git for Windows marks the new loose objects read-only. The shared clone borrows originals through alternates.
    const objects = join(dir, "merge.git", "objects");
    for (const entry of await readdir(objects, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isDirectory() || !/^[a-f0-9]{2}$/.test(entry.name)) continue;
      const bucket = join(objects, entry.name);
      for (const object of await readdir(bucket, { withFileTypes: true })) {
        if (object.isFile()) await chmod(join(bucket, object.name), 0o600);
      }
    }
  }
  await rm(dir, { force: true, recursive: true, maxRetries: 8, retryDelay: 200 });
}

async function asyncGit(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await run("git", [...gitConfig, ...args], { cwd, encoding: "utf8", windowsHide: true, timeout: 60_000, maxBuffer: 32 * 1024 * 1024, env: gitEnv(env) });
  return stdout;
}

/** Older and manually selected entries have no source preflight at submission. Inspect
 * the actual frozen tree: an ignored file on disk is not a runnable test in that commit. */
export async function checkManualPlayMode(cwd: string, commit: string, method: string) {
  const prefix = "UnityTests.PlayMode.";
  if (!method.startsWith(prefix)) return;
  const name = method.slice(prefix.length), parts = name.split(".");
  if (name.length > 230 || !UNITY_PLAYMODE_TEST_NAME.test(name)) throw conflict("请提供完整的 PlayMode 测试名。");
  try {
    await asyncGit(cwd, ["grep", "--threads=1", "-Il", "-F", "-w", "--all-match", "-e", parts.at(-2)!, "-e", parts.at(-1)!, commit, "--", "*.cs"]);
  } catch (error) {
    if ((error as { code?: number }).code === 1)
      throw conflict(`冻结版本中未找到 PlayMode 测试类和方法 ${name}。请保留验收专用测试和 .meta，重新提交含完整测试入口的候选。Studio 正式接入时会剔除已确认的验收专用改动。`);
    throw conflict("无法读取冻结版本核对 PlayMode 测试，请检查本地 Git 和验收版本后再试。");
  }
}


/** No origin is valid for a local project. A missing branch or unavailable configured origin is not a local project. */
export async function reviewOrigin(cwd: string, branch: string): Promise<string | null> {
  const ref = `refs/heads/${branch}`;
  const remote = `origin/${branch}`;
  const env = { GCM_INTERACTIVE: "never" };
  try {
    if (!(await asyncGit(cwd, ["remote"])).trim().split(/\r?\n/).includes("origin")) return null;
    await asyncGit(cwd, ["check-ref-format", ref]);
    const urls = (await asyncGit(cwd, ["remote", "get-url", "--push", "--all", "origin"])).trim().split(/\r?\n/);
    if (urls.length !== 1 || urls[0] !== (await asyncGit(cwd, ["remote", "get-url", "origin"])).trim()) {
      throw conflict("origin 的拉取和推送地址不一致，请核对后重试。工单未回写。");
    }
    const output = await asyncGit(cwd, ["ls-remote", "--heads", "origin", ref], env);
    const [sha, name] = output.trim().split("\t");
    if (!sha || name !== ref || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) throw conflict(`找不到 ${remote}，无法确认推送目标，不会自动创建分支。`);
    // Fetch objects only. Never update a local branch, FETCH_HEAD or a user's remote-tracking refs.
    if (reviewRef(cwd, sha) !== sha) {
      await asyncGit(cwd, ["fetch", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "--refmap=", "origin", ref], env);
      if (reviewRef(cwd, sha) !== sha) throw conflict(`${remote} 已变化，无法固定远端版本，请重试。`);
    }
    return sha;
  } catch (error) {
    if (error instanceof HostError) throw error;
    throw conflict(`无法核对 ${remote}，请检查网络和读取权限。工单未回写。`);
  }
}

export class ReviewBaseChanged extends HostError {
  constructor(branch: string) {
    super("conflict", `origin/${branch} 已变化，旧版未推送。正在按远端最新版本重新准备验收，原有提交和本地修改保留。`);
  }
}

/** Publish exactly the reviewed change. The local checkout may move only after verifying the destination. */
export async function pushReview(cwd: string, branch: string, target: string, landing: string, check: EvidenceCheck, manualHead?: string,
  beforeLanding?: EvidenceCheck): Promise<string> {
  const ref = `refs/heads/${branch}`, remote = `origin/${branch}`;
  const opts = { cwd, encoding: "utf8" as const, windowsHide: true, timeout: 120_000, env: gitEnv({ GCM_INTERACTIVE: "never" }) };
  try {
    const head = await reviewOrigin(cwd, branch);
    if (!head) throw conflict("没有配置 origin，无法推送。已保留本地分支。");
    if (manualHead) {
      if (head !== manualHead) throw conflict("请先推送已手动合并的开发分支，再核对并继续。");
      return head;
    }
    if (head === landing) { await beforeLanding?.(); return landing; }
    let tip = landing;
    if (head !== target) {
      if (beforeLanding) {
        const landed = await asyncGit(cwd, ["merge-base", "--is-ancestor", landing, head]).then(() => true, () => false);
        if (!landed) throw new ReviewBaseChanged(branch);
        await beforeLanding();
        return landing;
      }
      const contains = async (ancestor: string) => (await asyncGit(cwd, ["merge-base", ancestor, head])).trim() === ancestor;
      if (await contains(landing)) return landing;
      if (!await contains(target)) throw conflict(`${remote} 缺少本地基线提交，已阻止推送其他改动。请核对分支后重试。`);
      // Preserve both histories only when the full set of old/new blobs and file modes is identical.
      const delta = (base: string, tree: string) => asyncGit(cwd, ["diff-tree", "--no-commit-id", "--raw", "--no-abbrev", "--no-renames", "-r", base, tree]);
      const tree = (await asyncGit(cwd, ["merge-tree", "--write-tree", head, landing]).catch(() => "")).split(/\r?\n/)[0];
      if (!tree || await delta(head, tree) !== await delta(target, landing)) {
        throw conflict(`${remote} 的新提交与交付有冲突。请在本地处理并复测后再继续，工单未回写。`);
      }
      tip = (await asyncGit(cwd, ["-c", "user.name=AMO Studio", "-c", "user.email=review@amo.invalid", "-c", "commit.gpgSign=false",
        "commit-tree", tree, "-p", head, "-p", landing, "-m", `Merge reviewed delivery into ${branch}`])).trim();
    }
    await beforeLanding?.();
    await check();
    // Keep pre-push hooks (including Git LFS). A concurrent update must reject this normal push.
    await run("git", ["-c", "push.followTags=false", "push", "--no-force", "--recurse-submodules=no", "origin", `${tip}:${ref}`], opts);
    const confirmed = await reviewOrigin(cwd, branch).catch(() => null);
    if (confirmed !== tip) throw conflict(`已发送推送，但未能在 ${remote} 确认提交 ${tip.slice(0, 10)}。继续接入时将先核对远端，工单未回写。`);
    return tip;
  } catch (error) {
    if (error instanceof HostError) throw error;
    // Transport errors can include credentials in remote URLs.
    throw conflict(`未能确认推送到 ${remote}，工单未回写。请检查网络、分支和推送权限后重试。`);
  }
}

export async function cloneReviewCandidate(project: string, dir: string, candidate: string): Promise<string> {
  const root = reviewRoot(project);
  const relativeProject = relative(root, await realpath(project));
  await mkdir(dir, { recursive: true });
  await asyncGit(dir, ["init", "--quiet"]);
  // Fetch copies the objects. The test checkout has its own index and refs and no configured remote.
  await asyncGit(dir, ["-c", "protocol.file.allow=always", "fetch", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "--", root, candidate]);
  await asyncGit(dir, ["switch", "--quiet", "--detach", candidate]);
  const cwd = await realpath(join(dir, relativeProject));
  if (!withinReviewPath(dir, cwd) || reviewRef(cwd) !== candidate) throw conflict("隔离目录没能切到指定的验收提交。");
  return cwd;
}

function paths(value: string): string[] { return value.split("\0").filter(Boolean); }

// Leave room for executable/config arguments and quoting on Windows. Each batch is
// still a list of literal leaves, never a directory containing unrelated Unity caches.
function* pathBatches(values: Iterable<string>, extra = 0) {
  let batch: string[] = [], length = 0;
  for (const value of values) {
    const size = value.length + extra + 3;
    if (batch.length && length + size > 12000) {
      yield batch;
      batch = [];
      length = 0;
    }
    batch.push(value);
    length += size;
  }
  if (batch.length) yield batch;
}

// Only the frozen target defines what may be omitted. Shared verification specifies its actual project,
// including the empty prefix for an engine project occupying the repository root.
export function fixturePaths(cwd: string, target: string, sharedProject?: string, changes: readonly string[] = []): string[] {
  return fixturePolicy(cwd, target, sharedProject, changes).fixturePaths;
}

// The private index must not accidentally include a force-added, ignored input as ordinary production data.
function checkIgnoredAdditions(cwd: string, baseline: string, tree: string | undefined, dirs: string[]) {
  const added = paths(reviewGit(cwd, ["diff", "--diff-filter=A", "--no-renames", "--name-only", "-z", baseline, ...(tree ? [tree] : []), "--"]));
  const unknown = added.filter(file => !isFixtureFile(file, dirs));
  if (!unknown.length) return added;
  let ignored: string;
  try {
    ignored = execFileSync("git", [...gitConfig, "check-ignore", "--no-index", "--stdin", "-z"], {
      cwd, env: gitEnv(), encoding: "utf8", input: unknown.join("\0") + "\0", windowsHide: true, timeout: 30_000,
      maxBuffer: 32 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (error) {
    if ((error as { status?: number }).status === 1) return added;
    throw conflict("无法核对被忽略的交付文件。");
  }
  if (ignored) throw conflict("新增的被忽略文件未在目标版本 fixturePaths 中声明，无法确认隔离范围：" + paths(ignored)[0]);
  return added;
}

// Match concrete relative or repo-root imports only. Computed and aliased references require project tests.
function checkSourceImports(root: string, candidate: string, dirs: string[]) {
  let lines: string;
  try {
    const needles = [...new Set(dirs.map(dir => "/" + posix.basename(dir)))];
    lines = reviewGit(root, ["grep", "-IzF", ...needles.flatMap(word => ["-e", word]), candidate, "--",
      "*.js", "*.jsx", "*.mjs", "*.cjs", "*.ts", "*.tsx", "*.mts", "*.cts", "*.css", "*.vue", "*.svelte"]);
  } catch (error) {
    if ((error as { status?: number }).status === 1) return;
    throw conflict("无法核对验收文件引用，请检查候选版本。");
  }
  for (const line of lines.split("\n")) {
    const split = line.indexOf("\0");
    if (split < 0) continue;
    const file = line.slice(candidate.length + 1, split);
    if (isFixtureFile(file, dirs)) continue;
    for (const match of line.slice(split + 1).matchAll(/(?:\bfrom|\bimport|\brequire|@import)\s*\(?\s*["']([./][^"']*)["']/g)) {
      const path = posix.resolve("/", posix.dirname(file), match[1]!).slice(1);
      if (dirs.includes(path) || isFixtureFile(path, dirs)) throw conflict("正式代码引用了验收专用文件，请移除引用并复测：" + file);
    }
  }
}

// The Host names the generated definition after the assembly. A reference can come
// from the merged target too, so inspect the frozen tree, not just edited files.
function checkEditorTestReferences(root: string, candidate: string, dirs: string[], added: string[], ids: Set<string>) {
  const names = new Set(added.flatMap(file => {
    const match = /\/AmoEditMode\/(Amo\.EditMode\.Tests\.[a-f0-9]{16})\.asmdef$/.exec(file);
    return match && isFixtureFile(file, dirs) ? [match[1]!.toLowerCase()] : [];
  }));
  if (!names.size && !ids.size) return;
  let matches: string;
  try {
    // A Unicode escape can split any part of the reference, including the GUID prefix and its colon.
    // Send variable-length GUID lists through stdin to keep the Windows command line bounded.
    matches = execFileSync("git", [...gitConfig, "--no-replace-objects", "grep", "--no-textconv", "-alziF", "-f", "-",
      candidate, "--", ":(icase)*.asmdef", ":(icase)*.asmref"],
      { cwd: root, input: ["\\u", ...names, ...ids].join("\n") + "\n", encoding: "utf8", windowsHide: true, timeout: 30_000, maxBuffer: 8 * 1024 * 1024, env: gitEnv() });
  } catch (error) {
    if ((error as { status?: number }).status === 1) return;
    throw new HostError("runtime_error", "无法读取冻结版本的程序集引用，请检查 Git 后重试。");
  }
  for (const match of paths(matches)) {
    const file = match.slice(candidate.length + 1);
    if (isFixtureFile(file, dirs)) continue;
    const source = reviewGit(root, ["--no-replace-objects", "cat-file", "blob", candidate + ":" + file]);
    let refs: unknown;
    try {
      const data = JSON.parse(withoutComments(source.replace(/^\uFEFF/, ""), true));
      refs = /\.asmref$/i.test(file) ? [data.reference] : data.references;
    } catch { throw conflict("无法核对程序集引用，请检查 JSON：" + file); }
    if (Array.isArray(refs) && refs.some(ref => {
      if (typeof ref !== "string") return false;
      const value = ref.trim().toLowerCase();
      return names.has(value) || value.startsWith("guid:") && ids.has(value.slice(5).trim());
    }))
      throw conflict("正式程序集引用了仅供验收的测试程序集，请移除引用并复测：" + file);
  }
}

// Only check concrete serialized references to excluded assets. Business constants are not evidence of pollution.
function checkFixtureReferences(root: string, candidate: string, dirs: string[], added: string[]): void {
  if (!dirs.length) return;
  let metadata = "";
  try {
    metadata = reviewGit(root, ["--no-replace-objects", "--literal-pathspecs", "grep", "--no-textconv", "-IHzi", "^guid:", candidate, "--", ...dirs, ...dirs.map(d => d + ".meta")]);
  } catch (error) {
    if ((error as { status?: number }).status !== 1) throw conflict("无法核对验收目录的资源标识，请检查候选版本。");
  }
  const ids = new Set([...metadata.matchAll(/\.meta\0guid:[ \t]*([\da-f]{32})[ \t]*\r?$/gim)].map(match => match[1]!.toLowerCase()));
  checkEditorTestReferences(root, candidate, dirs, added, ids);
  if (!ids.size) return;
  let matches: string;
  try {
    matches = execFileSync("git", [...gitConfig, "--no-replace-objects", "grep", "--no-textconv", "-Ilzi", "-F", "-f", "-", candidate, "--", "*.prefab", "*.unity", "*.asset", "*.mat", "*.anim", "*.controller", "*.meta"],
      { cwd: root, input: [...ids].flatMap(id => ["guid: " + id, "GUID:" + id]).join("\n") + "\n", encoding: "utf8", windowsHide: true, timeout: 30_000, maxBuffer: 8 * 1024 * 1024, env: gitEnv() });
  } catch (error) {
    if ((error as { status?: number }).status === 1) return;
    throw conflict("无法核对测试资源引用，请检查候选版本。");
  }
  const leaked = paths(matches).map(file => file.slice(candidate.length + 1)).find(file => !isFixtureFile(file, dirs));
  if (leaked) throw conflict("正式资源引用了仅供验收的测试资源，请移除引用并复测：" + leaked);
}

export function integrationCommit(cwd: string, target: string, candidate: string, dirs = fixturePaths(cwd, target)): string {
  const root = reviewRoot(cwd);
  const delta = paths(reviewGit(root, ["diff", "--name-only", "--no-renames", "-z", target, candidate, "--"]));
  const omitted = delta.filter(path => isFixtureFile(path, dirs));
  const added = checkIgnoredAdditions(root, target, candidate, dirs);
  if (dirs.length) {
    checkSourceImports(root, candidate, dirs);
    checkFixtureReferences(root, candidate, dirs, added);
  }
  if (!omitted.length) return candidate;
  if (omitted.length === delta.length) return target;
  const scratch = mkdtempSync(join(tmpdir(), "amo-business-"));
  const env = { GIT_INDEX_FILE: join(scratch, "index") };
  try {
    // Restore the target's test subtree, including deletions. The tested commit remains pinned for evidence.
    reviewGit(root, ["read-tree", candidate], env);
    const selected = dirs.flatMap(dir => [dir, dir + ".meta"]).filter(dir => omitted.some(file => file === dir || file.startsWith(dir + "/")));
    reviewGit(root, ["--literal-pathspecs", "restore", "--staged", "--source", target, "--", ...selected], env);
    const tree = reviewGit(root, ["write-tree"], env).trim();
    const changed = paths(reviewGit(root, ["diff", "--no-renames", "--name-only", "-z", candidate, tree, "--"]));
    if (changed.some((path) => !isFixtureFile(path, dirs)) ||
        reviewGit(root, ["--literal-pathspecs", "diff", "--name-only", "-z", target, tree, "--", ...selected])) {
      throw conflict("业务版本与验收版本不一致，已停止接入。");
    }
    return reviewGit(root, ["-c", "user.name=AMO Studio", "-c", "user.email=review@amo.invalid", "-c", "commit.gpgSign=false",
      "commit-tree", tree, "-p", target, "-m", "AMO 业务交付", "-m", "AMO review " + candidate]).trim();
  } finally { void removeScratch(scratch).catch(() => {}); }
}

function commit(cwd: string, tree: string, parent: string, text: string): Promise<string> {
  return asyncGit(cwd, ["-c", "user.name=AMO Studio", "-c", "user.email=review@amo.invalid", "-c", "commit.gpgSign=false", "commit-tree", tree, "-p", parent, "-m", text]).then((value) => value.trim());
}

type EvidenceCheck = () => void | Promise<void>;

async function snapshotDelivery(root: string, worker: string, evidence: TaskWorktreeEvidence, target: string, scratch: string, indexName: string, assertEvidence: EvidenceCheck, dirs: string[], remote: boolean): Promise<string> {
  if (!relative(root, worker) || relative(repository(root, "--git-common-dir"), repository(worker, "--git-common-dir"))) {
    throw conflict("交付没有来自这个项目的独立工作树，请退回并补交集成工作树。");
  }
  // A verified remote may lack local-only commits. Use the approved base for the three-way diff
  // and the remote as the sole parent. Never transplant onto an unrelated history.
  try { if (evidence.baseCommit !== target) await asyncGit(root, ["merge-base", ...(remote ? [] : ["--is-ancestor"]), evidence.baseCommit, target]); }
  catch { throw conflict("开发分支已改写历史，找不到开工基准。请确认目标分支后重新安排交付。"); }
  await assertEvidence();
  // Copy the final filesystem through a private index. The worker's index and original checkout stay in use.
  const index = { GIT_INDEX_FILE: join(scratch, indexName) };
  const [edited, untracked] = await Promise.all([
    asyncGit(worker, ["diff", "--name-only", "--no-renames", "-z", "HEAD", "--"]),
    asyncGit(worker, ["ls-files", "--others", "--exclude-standard", "-z"]),
  ]);
  const dirty = [...new Set([...paths(edited), ...paths(untracked)])];
  checkIgnoredAdditions(worker, evidence.baseCommit, undefined, dirs);
  await asyncGit(worker, ["read-tree", "HEAD"], index);
  // A later sparse-checkout reapply can evict even a staged addition. Git still counts
  // its staged blob in the worker's diff. Only reuse an absent, stage-zero skip-worktree
  // entry. Ordinary deletions and partially staged files must follow the filesystem.
  const hidden = new Map<string, string>();
  const absent = dirty.filter(file => !lstatSync(join(worker, file), { throwIfNoEntry: false }));
  for (const batch of pathBatches(absent)) {
    const requested = new Set(batch);
    const entries = await asyncGit(worker, ["--literal-pathspecs", "ls-files", "-t", "--stage", "-z", "--", ...batch]);
    for (const entry of paths(entries)) {
      const match = /^S (100644|100755|120000) ([a-f0-9]{40,64}) 0\t([^\0]+)$/.exec(entry);
      if (match && requested.has(match[3]!)) hidden.set(match[3]!, [match[1], match[2], match[3]].join(","));
    }
  }
  for (const batch of pathBatches(hidden.values(), "--cacheinfo ".length)) {
    await asyncGit(worker, ["update-index", "--add", ...batch.flatMap(spec => ["--cacheinfo", spec])], index);
  }
  // An absent out-of-cone file is still part of HEAD. Only stage actual changes in the private index.
  for (const force of [false, true]) {
    // Explicitly staged ignored fixtures appear in diff HEAD, but the private index starts clean.
    const selected = dirty.filter((file) => !hidden.has(file) && isFixtureFile(file, dirs) === force);
    if (!selected.length) continue;
    const file = join(scratch, "files");
    await writeFile(file, selected.join("\0") + "\0");
    await asyncGit(worker, ["--literal-pathspecs", "add", "--sparse", ...(force ? ["-f"] : []), "-A", `--pathspec-from-file=${file}`, "--pathspec-file-nul"], index);
  }
  const tree = (await asyncGit(worker, ["write-tree"], index)).trim();
  const frozenPaths = paths(await asyncGit(worker, ["diff", "--no-renames", "--name-only", "-z", evidence.baseCommit, tree, "--"])).sort();
  if (JSON.stringify(frozenPaths) !== JSON.stringify([...evidence.changedPaths ?? []].sort())) throw conflict("冻结文件与交付清单不一致，请退回后重新提交。");
  await assertEvidence();
  return tree;
}

export type ReviewResolution = { path: string; blob: string };

// Compare only regular files at the two exact origin commits. A missing object, rename
// or mode change must not make an old repair eligible for a new conflict.
export async function unchangedConflictPaths(cwd: string, before: string, after: string, files: ReviewResolution[]) {
  const same = new Set<string>();
  if (before === after) return new Set(files.map(file => file.path));
  for (const batch of pathBatches(files.map(file => file.path))) {
    const entries = (ref: string) => git(cwd, ["ls-tree", "--full-tree", "-z", ref, "--", ...batch]);
    try {
      const [left, right] = await Promise.all([entries(before), entries(after)]);
      const previous = new Set(left.split("\0"));
      for (const entry of right.split("\0")) {
        const path = entry.slice(entry.indexOf("\t") + 1);
        if (/^100644 blob (?:[a-f0-9]{40}|[a-f0-9]{64})\t/.test(entry) && batch.includes(path) && previous.has(entry)) same.add(path);
      }
    } catch { /* No proof for this batch. Require a new repair against the current target. */ }
  }
  return same;
}

export class ReviewMergeConflict extends HostError {
  constructor(readonly files: ReviewResolution[], names: string[]) {
    super("conflict", `工作树交付与目标版本合并时发生冲突${names.length ? "：" + names.slice(0, 12).join("、") : ""}。需要在执行卡核对双方修改并复测。`);
  }
}

async function mergeDelivery(sandbox: string, base: string, left: string, snapshot: string, resolutions?: ReviewResolution[]): Promise<string> {
  let merged: string;
  try {
    merged = (await asyncGit(sandbox, ["merge-tree", "--write-tree", "-z", "--no-messages", `--merge-base=${base}`, left, snapshot])).split("\0", 1)[0]!;
  } catch (error) {
    const details = error as { code?: number; stdout?: string; stderr?: string };
    if (details.code !== 1) throw conflict(`Git 无法准备验收版本。请检查 Git 版本与本地仓库后重试。${details.stderr?.slice(0, 500) ?? ""}`);
    const [, ...entries] = paths(details.stdout ?? "");
    const stages = entries.map(line => /^([0-7]+) ([a-f0-9]{40,64}) ([123])\t(.+)$/u.exec(line));
    const names = [...new Set(stages.flatMap(row => row ? [row[4]!] : []))];
    // Only a regular file modified on both sides can be resolved by the lead. Never choose
    // a side implicitly for rename/delete conflicts, mode changes, submodules or symlinks.
    const files: ReviewResolution[] = [];
    for (const path of names) {
      const rows = stages.filter(row => row?.[4] === path);
      if (rows.map(row => row![3]).join("") !== "123" || !rows.every(row => row![1] === "100644")) continue;
      const blob = rows[2]![2]!;
      if ((await asyncGit(sandbox, ["rev-parse", "--verify", snapshot + ":" + path])).trim() === blob) files.push({ path, blob });
    }
    if (!files.length || files.length > 32 || files.length !== names.length || stages.length !== 3 * files.length) throw new ReviewMergeConflict([], names);
    if (!resolutions || resolutions.length !== files.length || !files.every(f => resolutions.some(r => r.path === f.path && r.blob === f.blob))) {
      throw new ReviewMergeConflict(files, names);
    }
    // Treat only the acknowledged files as based on this exact origin. Re-run the full
    // merge so no conflict markers from the failed merge or unacknowledged paths survive.
    const index = { GIT_INDEX_FILE: join(sandbox, "resolved-base") };
    await asyncGit(sandbox, ["read-tree", base], index);
    for (const path of names) {
      const remoteBlob = (await asyncGit(sandbox, ["rev-parse", "--verify", left + ":" + path])).trim();
      await asyncGit(sandbox, ["update-index", "--add", "--cacheinfo", "100644", remoteBlob, path], index);
    }
    const tree = (await asyncGit(sandbox, ["write-tree"], index)).trim();
    const resolvedBase = await commit(sandbox, tree, base, "AMO reviewed conflict base");
    return mergeDelivery(sandbox, resolvedBase, left, snapshot);
  }
  return merged;
}

export type OrderTestInput = { file: string; assemblyReferences?: string[]; uiKit?: string };

// Add only Host-owned sidecars after the ordinary merge and exact delivery-path check.
// The worker's index and the target branch never receive generated test files.
async function orderTestTree(root: string, tree: string, target: string, scratch: string, dirs: string[], project: string | undefined, test: OrderTestInput) {
  const file = test.file, folder = posix.dirname(file), dir = posix.dirname(folder);
  if (project === undefined || !dirs.includes(dir) || !dir.startsWith(project ? project + "/Assets/" : "Assets/") ||
      posix.basename(folder) !== "AmoEditMode" || !/^[A-Za-z_][A-Za-z0-9_]*\.cs$/.test(posix.basename(file)))
    throw new FixtureMetaError("独立 EditMode 测试必须位于已授权的 Unity 测试目录中。");
  const ls = (ref: string, ...paths: string[]) => asyncGit(root, ["--literal-pathspecs", "ls-tree", "-z", ref, "--", ...paths]);
  const [entry, previous, changed, siblings] = await Promise.all([
    ls(tree, file), ls(target, folder, folder + ".meta"),
    asyncGit(root, ["--literal-pathspecs", "diff", "--no-renames", "--name-only", "-z", target, tree, "--", ...dirs.flatMap(d => [d, d + ".meta"])]),
    asyncGit(root, ["--literal-pathspecs", "ls-tree", "-z", "--name-only", tree, "--", dir + "/"]),
  ]);
  if (!/^100(?:644|755) blob /.test(entry) || previous || changed !== file + "\0" ||
      paths(siblings).some(p => p !== folder && [folder.toLowerCase(), folder.toLowerCase() + ".meta"].includes(p.toLowerCase())))
    throw new FixtureMetaError("独立 EditMode 只允许在空的 AmoEditMode 子目录中新增一个 .cs 文件。不要手写程序集或 .meta。");
  const length = Number(await asyncGit(root, ["cat-file", "-s", tree + ":" + file]));
  if (!length || length > 1024 * 1024) throw new FixtureMetaError("独立 EditMode 测试须为 1 MiB 以内的非空 UTF-8 文件。");
  const { stdout } = await run("git", [...gitConfig, "cat-file", "blob", tree + ":" + file], { cwd: root, encoding: "buffer", windowsHide: true, timeout: 30000, env: gitEnv() });
  const assembly = editModeAssembly(file);
  if (test.uiKit !== undefined && test.uiKit !== EDITMODE_KIT_VERSION)
    throw new FixtureMetaError("UI 预览工具版本已变化，请重新核对 plan.shared.uiKit 后提交。");
  const { files } = projectEditorTest(test, stdout, { folder, assembly, projectedFile: file, definition: folder + "/" + assembly + ".asmdef" });
  if (test.uiKit) {
    // The worker's single-file contract disallows a second dot in the basename.
    const helper = folder + "/Amo.UiPreview.cs";
    files.set(helper, Buffer.from(EDITMODE_KIT_SOURCE));
    files.set(helper + ".meta", editorTestMeta(helper, "MonoImporter"));
  }
  files.delete(file);
  if (!await ls(tree, dir + ".meta")) files.set(dir + ".meta", editorTestMeta(dir, "DefaultImporter"));
  const index = { GIT_INDEX_FILE: join(scratch, "editor-index") };
  await asyncGit(root, ["read-tree", tree], index);
  const attrs = paths(await asyncGit(root, ["check-attr", "--cached", "-z", "filter", "--", file, ...files.keys()], index));
  if (attrs.length !== (files.size + 1) * 3 || attrs.some((v, i) => i % 3 === 2 && !["unspecified", "unset"].includes(v)))
    throw new FixtureMetaError("独立 EditMode 测试目录不能使用自定义 Git 过滤器。");
  const args = ["update-index", "--add"];
  for (const [path, bytes] of files) {
    const tmp = join(scratch, "editor-input");
    await writeFile(tmp, bytes);
    const oid = (await asyncGit(root, ["hash-object", "-w", "--no-filters", "--", tmp])).trim();
    args.push("--cacheinfo", "100644," + oid + "," + path);
  }
  await asyncGit(root, args, index);
  return (await asyncGit(root, ["write-tree"], index)).trim();
}

export async function prepareReviewCommit(cwd: string, evidence: TaskWorktreeEvidence | readonly TaskWorktreeEvidence[], target: string, pin: string, assertEvidence: EvidenceCheck, dirs = fixturePaths(cwd, target), remote = false, resolutions?: ReviewResolution[], edit?: OrderTestInput): Promise<string> {
  const inputs = "cwd" in evidence ? [evidence] : evidence;
  if (!inputs.length) throw conflict("找不到可接入的工作树交付。");
  const unityDirectory = dirs.some(dir => /(?:^|\/)Assets\//.test(dir)) ? resolveUnityLayout(cwd, target)?.directory : undefined;
  const root = repository(cwd, "--show-toplevel"), scratch = mkdtempSync(join(tmpdir(), "amo-plane-review-"));
  try {
    const single = inputs.length === 1 && inputs[0];
    if (single && single.baseCommit === target && !resolutions?.length) {
      // No upstream delta to merge. snapshotDelivery has verified common object storage,
      // exact paths and delivery ownership. Pin only under AMO's private namespace.
      if (!pin.startsWith("refs/amo/")) throw conflict("验收版本只能固定在 AMO 专用引用下。");
      let tree = await snapshotDelivery(root, repository(single.cwd, "--show-toplevel"), single, target, scratch, "index-0", assertEvidence, dirs, remote);
      if (edit) tree = await orderTestTree(root, tree, target, scratch, dirs, unityDirectory, edit);
      const candidate = single.changedPaths?.length ? await commit(root, tree, target, "AMO Plane original project review") : target;
      await verifyFixtureMetas(root, candidate, dirs, unityDirectory);
      await assertEvidence();
      await asyncGit(root, ["update-ref", "--no-deref", pin, candidate]);
      return candidate;
    }
    const sandbox = join(scratch, "merge.git");
    await asyncGit(scratch, ["clone", "--bare", "--shared", "--local", "--", root, sandbox]);
    let candidate = target, tree = (await asyncGit(sandbox, ["rev-parse", `${target}^{tree}`])).trim();
    for (const [i, row] of inputs.entries()) {
      const frozen = await snapshotDelivery(root, repository(row.cwd, "--show-toplevel"), row, target, scratch, `index-${i}`, assertEvidence, dirs, remote);
      const snapshot = await commit(sandbox, frozen, row.baseCommit, "AMO Plane delivery snapshot");
      const merged = await mergeDelivery(sandbox, row.baseCommit, candidate, snapshot, remote && inputs.length === 1 ? resolutions : undefined);
      if (merged === tree) continue;
      // Every delivery has the approved base and the result must fast-forward from the target.
      candidate = await commit(sandbox, merged, target, "AMO Plane original project review");
      tree = merged;
    }
    const declared = new Set(inputs.flatMap(row => row.changedPaths ?? []));
    const extra = paths(await asyncGit(sandbox, ["diff", "--no-renames", "--name-only", "-z", target, candidate, "--"])).find(file => !declared.has(file));
    if (extra) throw conflict(`合入目标版本后会改动交付清单外的文件：${extra}。请退回重新核对。`);
    if (edit) candidate = await commit(sandbox, await orderTestTree(sandbox, tree, target, scratch, dirs, unityDirectory, edit), target, "AMO Plane original project review");
    await verifyFixtureMetas(sandbox, candidate, dirs, unityDirectory);
    await assertEvidence();
    await asyncGit(root, ["-c", "protocol.file.allow=always", "fetch", "--no-tags", "--no-write-fetch-head", "--", sandbox, `${candidate}:${pin}`]);
    return candidate;
  } finally {
    void removeScratch(scratch).catch((error: Error) => {
      console.warn("Could not remove Plane review scratch repository:", error.message);
    });
  }
}

export type ReviewScan = { cwd: string; from: string; to: string } & (
  | { kind: "integration"; dirs: string[] }
  | { kind: "edits"; delivery: readonly string[]; alsoFrom?: string }
);

export function scanReview(job: ReviewScan & { kind: "integration" }): Promise<string>;
export function scanReview(job: ReviewScan & { kind: "edits" }): Promise<string[]>;
export function scanReview(job: ReviewScan): Promise<string | string[]> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("../../../dist/features/teamtasks/plane-original-review-worker.js", import.meta.url), { workerData: job, execArgv: [] });
    const fail = () => reject(conflict("后台核对原工程失败，请重试。"));
    worker.once("error", fail);
    worker.once("exit", fail);
    worker.once("message", (reply: { value: string | string[] } | { error: string }) =>
      "error" in reply ? reject(conflict(reply.error)) : resolve(reply.value));
  });
}

export function localReviewEdits(cwd: string, from: string, to: string, delivery: readonly string[] = [], alsoFrom?: string): string[] {
  const root = repository(cwd, "--show-toplevel");
  const delta = paths(reviewGit(root, ["diff", "--no-renames", "--name-only", "-z", from, to, "--"]));
  // A manual checkout can still contain test fixtures omitted from the final commit.
  // Protect the union of both diffs in one scan of the actual index and working tree.
  if (alsoFrom && alsoFrom !== to && alsoFrom !== from) delta.push(...paths(reviewGit(root, ["diff", "--no-renames", "--name-only", "-z", alsoFrom, to, "--"])));
  const staged = paths(reviewGit(root, ["diff", "--cached", "--no-renames", "--name-only", "-z", "--"]));
  const edited = paths(reviewGit(root, ["diff", "--no-renames", "--name-only", "-z", "--"]));
  const untracked = paths(reviewGit(root, ["ls-files", "--others", "--exclude-standard", "-z"]));
  // A changed leaf can replace an ignored directory, but listing its parent would also walk sibling Unity caches.
  const protectedPaths = [...new Set([...delta, ...delivery])];
  const literal = (file: string) => `:(top,literal${process.platform === "win32" ? ",icase" : ""})${file}`;
  const specs = new Set<string>();
  for (const file of protectedPaths) {
    const segments = file.split("/");
    let blocker: string | undefined;
    for (let i = 1; i < segments.length; i++) {
      const parent = segments.slice(0, i).join("/");
      const stat = lstatSync(join(root, parent), { throwIfNoEntry: false });
      if (!stat) break;
      if (!stat.isDirectory()) { blocker = parent; break; }
    }
    specs.add(literal(file));
    if (blocker) specs.add(literal(blocker));
  }
  // Batch only the protected leaves, never their common directory (it can contain Library).
  const ignored: string[] = [];
  for (const batch of pathBatches(specs)) {
    ignored.push(...paths(reviewGit(root, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", ...batch])));
  }
  const normalize = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;
  const overlaps = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
  const normalized = protectedPaths.map(normalize);
  const changes = [...new Set([...staged, ...edited, ...untracked, ...ignored])];
  const collisions = changes.filter((name) => normalized.some((file) => overlaps(file, normalize(name))));
  const hidden = paths(reviewGit(root, ["ls-files", "-v", "-z"])).filter((entry) => /^[Sa-z] /.test(entry)).map((entry) => entry.slice(2))
    .filter((name) => normalized.some((file) => overlaps(file, normalize(name))));
  if (hidden.length) throw conflict(`Git 忽略了交付文件的本地状态：${hidden.slice(0, 12).join("、")}。请取消跳过工作区或假定不变，再试一次。`);
  if (collisions.length) throw conflict(`本地编辑和验收版本改动重叠：${collisions.slice(0, 12).join("、")}。请先保存这些改动，再试一次。`);
  return changes;
}

export function switchReview(cwd: string, branch: string, expectedHead: string, destination: string, delivery: readonly string[] = []): string[] {
  return switchChecked(cwd, branch, expectedHead, destination, localReviewEdits(cwd, expectedHead, destination, delivery));
}

/** The caller rechecks the active review before this final guarded switch. */
export async function switchReviewAsync(cwd: string, branch: string, expectedHead: string, destination: string, delivery: readonly string[], check: () => void): Promise<string[]> {
  const edits = await scanReview({ kind: "edits", cwd, from: expectedHead, to: destination, delivery });
  check();
  return switchChecked(cwd, branch, expectedHead, destination, edits);
}

function switchChecked(cwd: string, branch: string, expectedHead: string, destination: string, changes: string[]): string[] {
  if (reviewRef(cwd) !== expectedHead || reviewRef(cwd, `refs/heads/${branch}`) !== destination) throw conflict("分支或当前版本已变化，请刷新后继续。");
  try { reviewGit(cwd, ["switch", "--no-overwrite-ignore", "--", branch]); }
  catch { throw conflict("Git 无法切换分支。请检查当前是否正在合并、分支是否在其他工作树打开，或工作文件是否被占用。"); }
  if (reviewBranch(cwd) !== `refs/heads/${branch}` || reviewRef(cwd) !== destination) throw conflict("切换时目标已变化。请核对当前工程分支和文件，再继续验收。");
  return changes;
}

export function integrateReview(cwd: string, branch: string, target: string, candidate: string, review: string | undefined, delivery: readonly string[] = [], sharedUnity = false, tested = candidate): void {
  integrateChecked(cwd, branch, target, candidate, review, delivery, sharedUnity, tested);
}

export async function integrateReviewAsync(cwd: string, branch: string, target: string, candidate: string, review: string | undefined, delivery: readonly string[], sharedUnity: boolean, tested: string, check: () => void): Promise<void> {
  const checkout = reviewBranch(cwd);
  // Independent acceptance only advances a ref when that branch isn't checked out.
  const edits = sharedUnity && checkout !== `refs/heads/${branch}` && !review ? undefined
    : await scanReview({ kind: "edits", cwd, from: target, to: candidate, delivery, ...(checkout !== `refs/heads/${branch}` && { alsoFrom: tested }) });
  check();
  if (reviewBranch(cwd) !== checkout) throw conflict("核对期间当前分支发生变化，请刷新后再试。");
  integrateChecked(cwd, branch, target, candidate, review, delivery, sharedUnity, tested, edits);
}

function integrateChecked(cwd: string, branch: string, target: string, candidate: string, review: string | undefined, delivery: readonly string[], sharedUnity: boolean, tested: string, edits?: string[]): void {
  const ref = `refs/heads/${branch}`, head = reviewRef(cwd), checkout = reviewBranch(cwd);
  if (sharedUnity && checkout !== ref && !review) {
    if (!checkout || checkout.startsWith("refs/heads/amo/review/") || reviewRef(cwd, ref) !== target) throw conflict("当前工程或开发分支已变化，请按最新版本复测。");
    if (target === candidate) return;
    try {
      reviewGit(cwd, ["merge-base", "--is-ancestor", target, candidate]);
      const worktrees = paths(reviewGit(cwd, ["worktree", "list", "--porcelain", "-z"]));
      if (worktrees.includes(`branch ${ref}`)) throw conflict("开发分支正在另一个工作树使用，请关闭该工作树后再接入。");
      // No switch or index operation on the developer's unrelated checkout. Compare and swap the approved tip.
      reviewGit(cwd, ["update-ref", "-m", "AMO Unity 验收接入", ref, candidate, target]);
    } catch (error) {
      if (error instanceof HostError) throw error;
      throw conflict("无法快进目标分支，请检查分支是否已变化并重试。");
    }
    return;
  }
  if (reviewRef(cwd, ref) !== target || (checkout !== ref && (!review || checkout !== `refs/heads/${review}`)) ||
      head !== (checkout === ref ? target : tested)) throw conflict("当前工程或开发分支已变化，请按最新版本复测。");
  const markers = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer"];
  const markerPaths = reviewGit(cwd, ["rev-parse", "--path-format=absolute", ...markers.flatMap(marker => ["--git-path", marker])]).trim().split(/\r?\n/);
  if (markerPaths.length !== markers.length || markerPaths.some(path => !path || existsSync(path))) throw conflict("当前工程有尚未完成的 Git 操作，请处理后再接入。");
  const changes = edits ?? localReviewEdits(cwd, target, candidate, delivery, checkout !== ref ? tested : undefined);
  if (target !== candidate) {
    try {
      if (checkout === ref) {
        // Native fast-forward updates worktree and index together and refuses overwritten files.
        reviewGit(cwd, ["merge", "--ff-only", "--no-edit", "--no-autostash", "--no-overwrite-ignore", candidate]);
      } else {
        const worktrees = paths(reviewGit(cwd, ["worktree", "list", "--porcelain", "-z"]));
        if (worktrees.includes(`branch ${ref}`)) throw conflict("开发分支正在另一个工作树使用，请关闭该工作树后再接入。");
        reviewGit(cwd, ["update-ref", ref, candidate, target]);
      }
    } catch (error) {
      if (error instanceof HostError) throw error;
      throw conflict("Git 未能快进开发分支。请检查本地改动和分支指向，再重试。");
    }
  }
  if (reviewRef(cwd, ref) !== candidate) throw conflict("开发分支在接入期间发生变化，请核对现场后重试。");
  if (checkout !== ref) switchChecked(cwd, branch, tested, candidate, changes);
}
