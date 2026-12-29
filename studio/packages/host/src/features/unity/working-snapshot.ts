import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, lstat, mkdtemp, open, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix, relative } from "node:path";
import { isObjectId } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { snapshotIndexEntry } from "../checkout/snapshot.js";
import { gitConfig, gitEnv, reviewGit } from "../repository/review-repository.js";
import { resolveUnityLayout } from "../unityproject/unity-layout.js";
import { projectInputs } from "../unityproject/unity-project.js";
import { externalTestSource, type ExternalTestSource } from "../verification/editmode-source.js";
import { editModeProjection, type FrozenEditModeSource } from "./external-editmode.js";

export type WorkingSnapshot = {
  ephemeral: true; source: "working-tree-snapshot"; snapshotId: string; taskId: string; sessionId: string;
  head: string; commit: string; tree: string; digest: string; worktree: string; directory: string; changedPaths: string[];
  headOnly?: true; testSource?: FrozenEditModeSource;
};
export type WorkingSnapshotInput = { cwd: string; projectPath: string; head: string; paths: readonly string[]; taskId: string; sessionId: string;
  headOnly?: true; testSource?: ExternalTestSource };
type Repo = { root: string; common: string; index: string; head: string };
const conflict = (message: string) => new HostError("conflict", message);
const unavailable = () => conflict("无法安全读取工作区或冻结 Git 版本。请检查工作树、暂存区和文件权限。");
const maxBytes = 50 * 1024 * 1024;
const list = (value: string) => value.split("\0").filter(Boolean);
const stdinPaths = (paths: string[]) => paths.join("\0") + "\0";

function environment(index?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = gitEnv({ GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" });
  for (const key of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"]) delete env[key];
  if (index) env.GIT_INDEX_FILE = index;
  return env;
}

// No shell, no Git prompts or hooks, and no filenames interpolated into commands. Never forward stderr or the file buffer.
function invoke(cwd: string, args: string[], index?: string, input?: string | Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile("git", [...gitConfig, "--literal-pathspecs", "-c", "core.splitIndex=false", "-c", "core.untrackedCache=false", "-c", "sparse.expectFilesOutsideOfPatterns=false", ...args],
      { cwd, encoding: "utf8", env: environment(index), windowsHide: true, timeout: 60_000, maxBuffer: 128 * 1024 * 1024 },
      (error, stdout) => error ? reject(unavailable()) : resolve(stdout));
    child.stdin?.on("error", () => reject(unavailable()));
    child.stdin?.end(input);
  });
}

async function identify(cwd: string): Promise<Repo> {
  const [root, common, index, head] = (await invoke(cwd, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir", "--git-path", "index", "--verify", "HEAD^{commit}"])).trimEnd().split(/\r?\n/);
  if (!root || !common || !index || !isObjectId(head)) throw unavailable();
  return { root: await realpath(root), common: await realpath(common), index, head };
}

const sensitiveName = /(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.ssh|id_(?:rsa|dsa|ecdsa|ed25519)|google-services\.json|GoogleService-Info\.plist|(?:credentials?|secrets?|private[-_]?key|service[-_]?account)(?:[-_.][^/]*)?|[^/]+\.(?:key|pem|pfx|p12|jks|keystore|kdbx))(?:\/|$)/i;
const secret = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----|(?:password|passwd|api[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token|private[_-]?key)["']?\s*[:=]\s*["']?[A-Za-z0-9_.+\/=-]{8,}|(?:github_pat_|gh[pousr]_|sk-(?:proj-)?)[A-Za-z0-9_-]{20,}/i;
function validatePath(path: string) {
  if (path.length > 1024 || path.includes("\ufffd") || path.split("/").some(part => !part || /[. ]$|^\.git$|[\\:*?"<>|\x00-\x1f]/i.test(part)))
    throw conflict("快照只接受工程内 Assets、Packages 和 ProjectSettings 的 Git 根相对文件路径。");
  if (sensitiveName.test(path)) throw conflict("快照不能包含本机配置或凭据文件：" + path);
  if (posix.basename(path).toLowerCase() === ".gitattributes") throw conflict("临时快照不能更改 Git 文件转换规则，请先单独核对基线。");
}

export function validateSnapshotPaths(paths: readonly string[], directory: string) {
  if (!paths.length || new Set(paths.map(p => p.toLowerCase())).size !== paths.length)
    throw conflict("请逐项声明不重复的工作区改动文件。");
  const roots = projectInputs.map(name => posix.join(directory, name) + "/");
  const outside: string[] = [];
  for (const path of paths) {
    validatePath(path);
    if (!roots.some(prefix => path.startsWith(prefix))) outside.push(path);
  }
  if (outside.length) {
    const tip = outside.some(file => /\.xlsx?$/i.test(file)) ? " 源表需另行核对，Unity 快照请列导出的 .bytes、.cs 等实际输入。" : "";
    throw conflict("下列文件不在本工程的 Assets、Packages 或 ProjectSettings 内。请使用 Git 根相对路径：" +
      outside.slice(0, 8).join("、") + (outside.length > 8 ? " 等 " + outside.length + " 项。" : "。") + tip);
  }
}

// A pathspec may still match a directory. Each consumer also checks the exact Git name.
// Bound argv by characters as well as count for long Unity paths on Windows.
async function scoped(repo: Repo, index: string, command: string[], names: ReadonlySet<string>) {
  const records: string[] = [];
  let group: string[] = [], size = 0;
  const flush = async () => {
    if (group.length) for (const record of list(await invoke(repo.root, [...command, "--", ...group], index))) records.push(record);
    group = [];
    size = 0;
  };
  for (const path of names) {
    if (size + path.length > 20_000 || group.length >= 256) await flush();
    size += path.length + 3;
    group.push(path);
  }
  await flush();
  return records;
}

// New assets and new directories need sidecars. Existing metadata belongs to HEAD unless explicitly
// declared, or the deleted asset and its sidecar both disappeared.
function allowedFiles(paths: readonly string[], directory: string) {
  validateSnapshotPaths(paths, directory);
  const allowed = new Set<string>();
  for (const path of paths) {
    allowed.add(path);
    if (path.endsWith(".meta") || !path.startsWith(posix.join(directory, "Assets") + "/")) continue;
    for (let name = path; posix.dirname(name) !== (directory || "."); name = posix.dirname(name)) allowed.add(name + ".meta");
  }
  return allowed;
}

// Read flags through a copy. Removing skip-worktree blindly would turn an entire sparse checkout into deletions.
async function revealHidden(repo: Repo, index: string, allowed: Set<string>) {
  const { root } = repo;
  const entries = await scoped(repo, index, ["ls-files", "-v", "-s", "-z"], allowed);
  const hidden: string[] = [], skipped: string[] = [];
  for (const entry of entries) {
    const row = snapshotIndexEntry(entry);
    if (!allowed.has(row.path)) continue;
    if (row.stage !== "0") throw conflict("申报文件有未解决的合并冲突：" + row.path);
    if (/^[a-z]$/.test(row.tag)) hidden.push(row.path);
    if (row.tag.toUpperCase() === "S") skipped.push(row.path);
  }
  if (hidden.length) await invoke(root, ["update-index", "--no-assume-unchanged", "-z", "--stdin"], index, stdinPaths(hidden));
  if (skipped.length) {
    const sparse = (await invoke(root, ["config", "--type=bool", "--get", "--default=false", "core.sparseCheckout"], index)).trim() === "true";
    // In sparse mode Git already exposes materialised paths as H. Only missing paths INCLUDED by the rules count as deletions.
    const visible = sparse ? list(await invoke(root, ["sparse-checkout", "check-rules", "-z"], index, stdinPaths(skipped))) : skipped;
    if (visible.length) await invoke(root, ["update-index", "--no-skip-worktree", "-z", "--stdin"], index, stdinPaths(visible));
  }
}

async function objectTypes(repo: Repo, index: string, names: string[]) {
  const types = (await invoke(repo.root, ["cat-file", "--batch-check=%(objecttype)"], index,
    names.map(name => repo.head + ":" + name + "\n").join(""))).trimEnd().split(/\r?\n/);
  if (types.length !== names.length) throw unavailable();
  return types;
}

const diskEntry = (repo: Repo, path: string) => lstat(join(repo.root, path)).catch(e => {
  if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
});

async function changes(repo: Repo, index: string, directory: string, paths: readonly string[]) {
  const allowed = allowedFiles(paths, directory);
  const explicit = new Set(paths);
  const absent = new Set<string>();
  const removedParents = new Set<string>();
  const assets = posix.join(directory, "Assets");
  for (const path of paths) {
    const info = await diskEntry(repo, path);
    if (!info) {
      absent.add(path);
      if (path.startsWith(assets + "/") && !path.endsWith(".meta"))
        for (let parent = posix.dirname(path); parent !== assets; parent = posix.dirname(parent)) removedParents.add(parent);
    }
    else if (info.isDirectory()) throw conflict("快照只接受具体文件，不能直接申报目录或子模块：" + path);
    else if (!info.isFile() || info.nlink !== 1 || relative(join(repo.root, path), await realpath(join(repo.root, path))))
      throw conflict("快照只收录工程内无链接的普通文件：" + path);
  }
  await copyFile(repo.index, index);
  const baseline = new Set<string>();
  for (const entry of await scoped(repo, index, ["ls-tree", "-z", repo.head], allowed)) {
    const path = entry.slice(entry.indexOf("\t") + 1);
    if (!allowed.has(path)) continue;
    if (explicit.has(path) && entry.startsWith("040000 ")) throw conflict("请申报具体文件，不能申报整个目录：" + path);
    baseline.add(path);
    const owner = path.slice(0, -5);
    if (!explicit.has(path) && !absent.has(owner) && (!removedParents.has(owner) || await diskEntry(repo, path))) allowed.delete(path);
  }
  // Missing folder metadata would let the isolated Editor generate a different GUID. Check only
  // folders introduced by this projection, not arbitrary pre-existing folders in the repository.
  const folders = new Set<string>();
  for (const path of paths) {
    if (absent.has(path) || !path.startsWith(assets + "/") || path.endsWith(".meta") || baseline.has(path)) continue;
    for (let folder = posix.dirname(path); folder !== assets; folder = posix.dirname(folder)) folders.add(folder);
  }
  if (folders.size) {
    const names = [...folders];
    const types = await objectTypes(repo, index, names);
    for (const [i, name] of names.entries()) {
      if (types[i] === "tree") folders.delete(name);
      else if (!types[i]?.endsWith(" missing")) throw conflict("申报路径与基线中的文件冲突：" + name);
    }
  }
  for (const name of [...allowed]) {
    if (explicit.has(name)) continue;
    const asset = name.slice(0, -5);
    if (!explicit.has(asset) && !folders.has(asset) && !(baseline.has(name) && removedParents.has(asset))) allowed.delete(name);
  }
  await revealHidden(repo, index, allowed);
  // A diff may itself invoke a user-configured clean filter. Refuse unsupported declared conversions before opening the inputs.
  const source = "--attr-source=" + repo.head;
  const attributes = list(await invoke(repo.root, [source, "check-attr", "-z", "--stdin", "filter"], index, stdinPaths([...allowed])));
  if (attributes.length !== allowed.size * 3) throw unavailable();
  for (let i = 0; i < attributes.length; i += 3)
    if (!["unspecified", "unset"].includes(attributes[i + 2]!)) throw conflict("快照无法确认 Git 自定义过滤器的转换结果：" + attributes[i]);
  const [lines, others] = await Promise.all([
    scoped(repo, index, [source, "diff", "--raw", "--no-renames", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none", "-z", repo.head], allowed),
    scoped(repo, index, ["ls-files", "--others", "--exclude-standard", "--directory", "-z"], allowed),
  ]);
  const files = new Map<string, string>();
  for (let i = 0; i < lines.length; i += 2) {
    const record = /^:(\d{6}) (\d{6}) /.exec(lines[i]!), path = lines[i + 1];
    if (!record || !path) throw unavailable();
    if (!allowed.has(path) || !explicit.has(path) && baseline.has(path) && record[2] !== "000000") continue;
    if (record[1] === "160000" || record[2] === "160000") throw conflict("快照无法收录子模块的改动：" + path);
    if (record[1] === "120000" || record[2] === "120000") throw conflict("快照不能变更符号链接：" + path);
    files.set(path, record[2]!);
  }
  for (const path of others) {
    if (!allowed.has(path) || !explicit.has(path) && baseline.has(path)) continue;
    files.set(path, "new");
  }
  const missing = paths.filter(path => !files.has(path));
  if (missing.length) throw conflict("声明的改动缺失、被忽略或与基线相同：" + missing.slice(0, 8).join("、"));
  for (const folder of folders) {
    const meta = folder + ".meta";
    if ((!files.has(meta) && !baseline.has(meta)) || files.get(meta) === "000000") throw conflict("新目录缺少可冻结的 .meta：" + meta);
  }
  const sidecars = new Set<string>();
  for (const path of files.keys()) {
    if (path.startsWith(assets + "/") && path.endsWith(".meta") && !files.has(path.slice(0, -5)))
      sidecars.add(path.slice(0, -5));
    if (!path.startsWith(assets + "/") || path.endsWith(".meta")) continue;
    const meta = path + ".meta";
    if (files.get(path) !== "000000" && (files.get(meta) === "000000" || (!files.has(meta) && !baseline.has(meta))))
      throw conflict("资源缺少可冻结的 .meta，请检查文件和忽略规则：" + meta);
    if (files.get(path) === "000000" && baseline.has(meta) && files.get(meta) !== "000000")
      throw conflict("删除的资源仍保留配套 .meta，请一并核对：" + meta);
  }
  if (sidecars.size) {
    const names = [...sidecars].sort((a, b) => b.length - a.length);
    const types = await objectTypes(repo, index, names);
    for (const [i, name] of names.entries()) {
      if (files.get(name + ".meta") === "000000") {
        if (types[i] === "blob") throw conflict("不能只删除仍在快照中的资源的 .meta：" + name);
        // An omitted sibling stays at HEAD. Its parent folder must keep its identity even
        // when the whole directory has disappeared from the shared working copy.
        if (types[i] === "tree") {
          const children = list(await invoke(repo.root, ["ls-tree", "-rz", "--name-only", repo.head, "--", name], index));
          if (children.some(file => files.get(file) !== "000000") ||
              [...files].some(([file, mode]) => mode !== "000000" && file.startsWith(name + "/"))) {
            if (explicit.has(name + ".meta")) throw conflict("快照中仍有文件依赖该目录的 .meta：" + name);
            files.delete(name + ".meta");
          }
        }
      } else if (types[i]?.endsWith(" missing") && !folders.has(name)) {
        throw conflict("只申报了 .meta，请同时申报对应的新资源或目录内的文件：" + name);
      }
    }
  }
  return new Map([...files].sort(([a], [b]) => a < b ? -1 : 1));
}

const guidLine = /^guid:[ \t]*([a-f0-9]{32})[ \t]*\r?$/mi;

// An apparent deletion may be half of a move. Check only new sidecar headers against the
// removed GUIDs. Never add a discovered file to the snapshot or use it to claim success.
async function checkMovedAssets(repo: Repo, index: string, directory: string, files: Map<string, string>, includedGuids: Set<string>) {
  const removed = [...files.keys()].filter(path => path.endsWith(".meta") && files.get(path) === "000000" && files.get(path.slice(0, -5)) === "000000");
  if (!removed.length) return;
  const old = new Map<string, string>();
  for (const path of removed) {
    const guid = guidLine.exec(await invoke(repo.root, ["cat-file", "blob", repo.head + ":" + path], index))?.[1]?.toLowerCase();
    if (guid && !/^0+$/.test(guid) && !includedGuids.has(guid)) old.set(guid, path.slice(0, -5));
  }
  if (!old.size) return;
  const assets = posix.join(directory, "Assets");
  const names = await Promise.all([
    invoke(repo.root, ["ls-files", "--others", "--exclude-standard", "-z", "--", assets], index),
    invoke(repo.root, ["diff", "--cached", "--name-only", "--no-ext-diff", "--no-textconv", "--no-renames", "--diff-filter=A", "-z", repo.head, "--", assets], index),
  ]);
  const candidates = new Set(names.flatMap(list).filter(p => p.endsWith(".meta") && !files.has(p) && !sensitiveName.test(p)));
  const missing: string[] = [];
  for (const path of candidates) {
    const name = path.slice(0, -5);
    let guid: string | undefined;
    try {
      validatePath(path);
      const absolute = join(repo.root, path);
      const info = await lstat(absolute);
      if (!info.isFile() || info.nlink !== 1 || relative(absolute, await realpath(absolute))) continue;
      const file = await open(absolute, "r");
      try {
        const { buffer, bytesRead } = await file.read(Buffer.alloc(1024), 0, 1024, 0);
        guid = guidLine.exec(buffer.toString("utf8", 0, bytesRead))?.[1]?.toLowerCase();
      } finally { await file.close(); }
      if (!guid || !old.has(guid) || !(await lstat(join(repo.root, name))).isFile()) continue;
    } catch { continue; } // Unrelated metadata can change or disappear while another task is editing.
    missing.push(old.get(guid) + " → " + name);
    old.delete(guid);
    if (missing.length >= 6 || !old.size) break;
  }
  if (missing.length) throw conflict("检测到相同 GUID 的资源迁移。snapshotPaths 只包含删除端，请同时申报新旧路径：" + missing.join("、"));
}

const fullIndex = ["-c", "core.sparseCheckout=false", "-c", "index.sparse=false"];
async function readFileInput(root: string, path: string, limit = maxBytes) {
  const absolute = join(root, path);
  const stat = await lstat(absolute);
  if (!stat.isFile() || stat.nlink !== 1 || relative(absolute, await realpath(absolute)))
    throw conflict("快照只收录工程内无链接的普通文件：" + path);
  if (stat.size > limit) throw conflict("快照文件超过 " + limit / 1024 / 1024 + " MB，请单独处理该资源：" + path);
  const handle = await open(absolute, "r");
  try {
    const opened = await handle.stat();
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size || !opened.isFile()) throw unavailable();
    const buf = Buffer.allocUnsafe(opened.size);
    let off = 0;
    while (off < buf.length) {
      const { bytesRead } = await handle.read(buf, off, buf.length - off, off);
      if (!bytesRead) throw unavailable();
      off += bytesRead;
    }
    if ((await handle.stat()).size !== buf.length) throw unavailable();
    const encoding = buf[0] === 255 && buf[1] === 254 ? "utf16le" : "latin1";
    if (secret.test(buf.toString(encoding))) throw conflict("文件疑似含有敏感内容，未将其写入快照：" + path);
    return { buf, executable: process.platform !== "win32" && !!(stat.mode & 0o111) };
  } finally { await handle.close(); }
}

async function projectTest(repo: Repo, index: string, directory: string, source: ExternalTestSource, changed: Map<string, string>) {
  const parsed = externalTestSource.safeParse(source);
  if (!parsed.success) throw conflict("独立测试请指定 Git 根目录 UnityTests/EditMode/ 下的 .cs 文件及有效程序集名称。");
  validatePath(parsed.data.file);
  const { buf } = await readFileInput(repo.root, parsed.data.file, 1024 * 1024).catch(e => {
    if (e instanceof HostError) throw e;
    throw conflict("无法读取独立测试源码，请核对文件是否存在：" + parsed.data.file);
  });
  const projection = editModeProjection(directory, parsed.data, buf);
  const parent = posix.dirname(projection.folder);
  const siblings = list(await invoke(repo.root, ["ls-tree", "--name-only", "-z", repo.head, "--", parent + "/"], index));
  const folder = projection.folder.toLowerCase();
  for (const path of [...siblings, ...changed.keys()]) {
    const key = path.toLowerCase();
    if (key === folder || key === folder + ".meta" || key.startsWith(folder + "/"))
      throw conflict("独立测试的隔离目录与业务文件冲突：" + path);
  }
  const attrs = list(await invoke(repo.root, ["--attr-source=" + repo.head, "check-attr", "-z", "--stdin", "filter"], index,
    stdinPaths([...projection.files.keys()])));
  if (attrs.length !== projection.files.size * 3 || attrs.some((value, i) => i % 3 === 2 && value !== "unspecified" && value !== "unset"))
    throw conflict("独立测试目录不能应用自定义 Git 过滤器。");
  return projection;
}

async function inspect(repo: Repo, index: string, directory: string, paths: readonly string[], write: boolean,
  source?: ExternalTestSource, reserveInputs?: (paths: readonly string[]) => void) {
  const files = paths.length ? await changes(repo, index, directory, paths) : new Map<string, string>();
  reserveInputs?.([...files.keys()]);
  const projection = source && await projectTest(repo, index, directory, source, files);
  const includedGuids = new Set<string>();
  const digest = createHash("sha256");
  const entries: string[] = [];
  const inputs = new Map(files);
  if (projection) for (const path of projection.files.keys()) inputs.set(path, "100644");
  for (const [path, mode] of inputs) {
    if (mode === "000000") {
      // A staged deletion can have a now-ignored replacement on disk.
      const missing = await lstat(join(repo.root, path)).then(() => false, e => (e as NodeJS.ErrnoException).code === "ENOENT");
      if (!missing) throw conflict("暂存删除与实际磁盘文件不一致：" + path);
      entries.push("0 " + "0".repeat(repo.head.length) + "\t" + path);
      continue;
    }
    const generated = projection?.files.get(path);
    const { buf, executable } = generated ? { buf: generated, executable: false } : await readFileInput(repo.root, path);
    if (write && path.endsWith(".meta") && files.has(path.slice(0, -5))) {
      const guid = guidLine.exec(buf.toString("utf8", 0, 1024))?.[1];
      if (guid) includedGuids.add(guid.toLowerCase());
    }
    const fileMode = mode === "new" ? executable ? "100755" : "100644" : mode;
    if (fileMode !== "100644" && fileMode !== "100755") throw unavailable();
    // --path applies the same attributes and line ending conversions as an add, but only ingests the inspected bytes.
    const oid = (await invoke(repo.root, ["--attr-source=" + repo.head, "hash-object", ...(write ? ["-w"] : []), "--path=" + path, "--stdin"], index, buf)).trim();
    if (!isObjectId(oid)) throw unavailable();
    entries.push(fileMode + " " + oid + "\t" + path);
    digest.update(JSON.stringify([path, buf.length])).update(buf);
  }
  if (write) await checkMovedAssets(repo, index, directory, files, includedGuids);
  if (projection) digest.update(JSON.stringify(projection.frozen));
  digest.update(JSON.stringify(entries));
  if ((await invoke(repo.root, ["rev-parse", "--verify", "HEAD^{commit}"])).trim() !== repo.head)
    throw conflict("冻结时 HEAD 已变化，请重新核对当前版本。");
  return { entries, digest: digest.digest("hex"), changedPaths: [...files.keys()], testSource: projection?.frozen };
}

async function scratch<T>(fn: (index: string) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), "amo-verify-index-"));
  try { return await fn(join(dir, "index")); }
  catch (e) { throw e instanceof HostError ? e : unavailable(); }
  finally { await rm(dir, { recursive: true, force: true, maxRetries: 3 }); }
}

const refName = (id: string) => "refs/amo-verify/" + id;
const subject = (id: string) => "amo-ephemeral:" + id;
// Bind the exact caller and disk inputs without exposing task/session ids or filenames in the Git log.
const stamp = (s: Omit<WorkingSnapshot, "commit">) => createHash("sha256")
  .update(JSON.stringify([s.snapshotId, s.taskId, s.sessionId, s.head, s.tree, s.worktree, s.directory, s.changedPaths, s.digest,
    ...(s.headOnly || s.testSource ? [s.headOnly, s.testSource] : [])])).digest("hex");

export async function freezeWorkingSnapshot(input: WorkingSnapshotInput, beforePublish?: (snapshot: WorkingSnapshot) => void, reserveInputs?: (paths: readonly string[]) => void): Promise<WorkingSnapshot> {
  if (!input.taskId || !input.sessionId || !isObjectId(input.head)) throw conflict("请提供本任务、会话及完整基线提交。");
  if (input.paths.length > 2048) throw conflict("每轮最多申报 2048 个改动文件。");
  if ((input.paths.length === 0) !== (input.headOnly === true)) throw conflict("仅验收 HEAD 需要明确选择，且不能同时申报业务改动。");
  const layout = resolveUnityLayout(input.projectPath, input.head);
  if (!layout) throw conflict("当前提交没有可验收的 Unity 工程。");
  const [repo, registered] = await Promise.all([identify(input.cwd), identify(input.projectPath)]);
  if (repo.head !== input.head || relative(repo.common, registered.common) || relative(layout.root, registered.root)) throw conflict("冻结基线已变化或工作树不属于登记仓库。");
  const snapshotId = randomUUID();
  const snapshot = await scratch(async index => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const frozen = await inspect(repo, index, layout.directory, input.paths, true, input.testSource, reserveInputs);
      // The copied index is only a disk inspection aid. Never carry its staged entries (including
      // unrelated conflicts) into the candidate, even on a retry.
      const outputIndex = index + "-head-" + attempt;
      await invoke(repo.root, [...fullIndex, "read-tree", repo.head], outputIndex);
      if (frozen.entries.length) await invoke(repo.root, [...fullIndex, "update-index", "-z", "--index-info"], outputIndex, stdinPaths(frozen.entries));
      const tree = (await invoke(repo.root, [...fullIndex, "write-tree"], outputIndex)).trim();
      if (!isObjectId(tree)) throw unavailable();
      const actual = list(await invoke(repo.root, ["diff-tree", "-r", "-z", "--no-renames", "--raw", "--no-abbrev", "--no-commit-id", repo.head, tree, "--"], index));
      const written = [];
      for (let i = 0; i < actual.length; i += 2) {
        const [, mode, , oid] = actual[i]!.split(" ");
        written.push((mode === "000000" ? "0" : mode) + " " + oid + "\t" + actual[i + 1]);
      }
      if (JSON.stringify(written.sort()) !== JSON.stringify([...frozen.entries].sort())) throw conflict("磁盘输入与生成的快照文件不一致，请核对暂存状态与 Git 属性。");
      const after = await inspect(repo, index, layout.directory, input.paths, false, input.testSource);
      if (after.digest !== frozen.digest) continue;
      const data = { ephemeral: true, source: "working-tree-snapshot", snapshotId, head: input.head, tree, worktree: repo.root, directory: layout.directory,
        taskId: input.taskId, sessionId: input.sessionId, changedPaths: frozen.changedPaths, digest: frozen.digest,
        ...(input.headOnly && { headOnly: true as const }), ...(frozen.testSource && { testSource: frozen.testSource }) } as const;
      const commit = (await invoke(repo.root, ["-c", "user.name=AMO Studio", "-c", "user.email=review@amo.invalid", "-c", "commit.gpgSign=false",
        "commit-tree", tree, "-p", repo.head, "-m", subject(snapshotId), "-m", stamp(data)], index)).trim();
      if (!isObjectId(commit)) throw unavailable();
      const final = await identify(input.cwd);
      if (final.head !== repo.head || relative(repo.common, final.common) || relative(repo.root, final.root)) throw conflict("冻结期间工作树或提交发生变化。");
      return { ...data, commit };
    }
    throw conflict("工作区仍在修改，未能取得一致快照，请稍后重新申请。");
  });
  beforePublish?.(snapshot);
  await invoke(repo.root, ["update-ref", "--no-deref", refName(snapshotId), snapshot.commit, "0".repeat(snapshot.commit.length)]);
  return snapshot;
}

function recognized(s: WorkingSnapshot) {
  return s?.ephemeral === true && s.source === "working-tree-snapshot" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(s.snapshotId)
    && !!s.taskId && !!s.sessionId && isObjectId(s.head) && isObjectId(s.commit) && isObjectId(s.tree)
    && typeof s.worktree === "string" && typeof s.directory === "string" && Array.isArray(s.changedPaths)
    && (s.headOnly === true ? !s.changedPaths.length : s.changedPaths.length > 0) && /^[a-f0-9]{64}$/.test(s.digest);
}

const refArgs = (s: WorkingSnapshot) => ["for-each-ref", "--format=%(refname)%00%(objectname)%00%(tree)%00%(parent)%00%(subject)%00%(symref)%00%(contents:body)", refName(s.snapshotId)];
const expectedRef = (s: WorkingSnapshot) => [refName(s.snapshotId), s.commit, s.tree, s.head, subject(s.snapshotId), "", stamp(s)].join("\0");

export function isWorkingSnapshotValid(projectPath: string, s: WorkingSnapshot): boolean {
  try { return recognized(s) && reviewGit(projectPath, refArgs(s), environment()).trimEnd() === expectedRef(s); }
  catch { return false; }
}

// This is an input comparison for personal runs, never a replacement for the
// frozen ref or a claim that a different commit passed team acceptance.
export function compatibleSnapshotHead(s: WorkingSnapshot, head: string): boolean {
  if (!recognized(s) || !isObjectId(head)) return false;
  if (head === s.head) return true;
  try {
    const git = (...args: string[]) => reviewGit(s.worktree, args, environment());
    if (git("merge-base", s.head, head).trim() !== s.head) return false;
    // Inspect both sides of moves, including modes. Only known non-imported
    // inputs may vary. Never infer independence from a different asset folder.
    const delta = git("diff-tree", "--no-commit-id", "--no-renames", "--no-ext-diff", "--no-textconv", "--raw", "-r", "-z", s.head, head, "--").split("\0");
    if (delta.pop() !== "" || delta.length % 2) return false;
    const selected = new Set([...s.changedPaths, s.testSource?.file ?? ""].map(file => file.toLowerCase()));
    for (let i = 0; i < delta.length; i += 2) {
      const file = delta[i + 1]!;
      if (!/^:(?:100644|000000) (?:100644|000000) [a-f0-9]+ [a-f0-9]+ [AMD]$/.test(delta[i]!) ||
          selected.has(file.toLowerCase()) || file.includes("\ufffd") || /[\\:\x00-\x1f]/.test(file)) return false;
      if (!/^(?:(?:README|CHANGELOG|AGENTS|CONTRIBUTING)\.md|docs\/.+\.md|UnityTests\/EditMode\/.+\.cs)$/i.test(file)) return false;
      if (s.directory && file.toLowerCase().startsWith(s.directory.toLowerCase() + "/")) return false;
    }
    return true;
  } catch { return false; }
}

export async function matchesWorkingSnapshot(cwd: string, s: WorkingSnapshot, expectedHead?: string): Promise<boolean> {
  try {
    if (!recognized(s)) return false;
    const repo = await identify(cwd);
    const source = s.testSource && { file: s.testSource.file, assemblyReferences: s.testSource.assemblyReferences, sha256: s.testSource.sha256 };
    return (!expectedHead || repo.head === expectedHead) && !relative(repo.root, s.worktree) && compatibleSnapshotHead(s, repo.head) && await scratch(async index =>
      (await inspect(repo, index, s.directory, s.changedPaths, false, source)).digest === s.digest);
  } catch { return false; }
}

export async function releaseWorkingSnapshot(projectPath: string, s: WorkingSnapshot): Promise<boolean> {
  try {
    if (!recognized(s)) return false;
    const ref = (await invoke(projectPath, refArgs(s))).trimEnd();
    if (!ref) return true;
    if (ref !== expectedRef(s)) return false;
    await invoke(projectPath, ["update-ref", "--no-deref", "-d", refName(s.snapshotId), s.commit]);
    return true;
  } catch { return false; }
}
