import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { clearedDynamicFont, emptyDirectoryTree, isRegeneratedSetting } from "./generated.js";
import { join, relative } from "node:path";
import { git } from "../repository/git.js";
import { gitConfig, withinReviewPath } from "../repository/review-repository.js";
import { eligibleChanges, embeddedTestAssembly, maxScripts } from "./resident-transition.js";
import type { ProjectionChange } from "./external-editmode.js";
import type { LegacyFolderMeta } from "./legacy-fixture-output.js";

const invoke = (checkout: string, ...args: string[]) => git(checkout, [...gitConfig, ...args], 4 * 1024 * 1024, 30_000);
const safeCommit = (id: string) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id);
const paths = (text: string) => text.split("\0").filter(Boolean);
const pathKey = (path: string) => path.replaceAll("\\", "/");

async function ordinary(root: string, file: string) {
  const path = join(root, file);
  if (!withinReviewPath(root, path) || relative(path, await realpath(path))) return false;
  const info = await lstat(path);
  return info.isFile() && info.nlink === 1 && info.size <= 4 * 1024 * 1024;
}

async function frozenPackage(root: string, cwd: string, commit: string, key: string) {
  if (!/^[a-z0-9]+(?:[.-][a-z0-9]+)+$/.test(key)) return false;
  const manifest = pathKey(relative(root, join(cwd, "Packages", key, "package.json")));
  if (!await ordinary(root, manifest) || !/^100644 blob /.test(await invoke(root, "ls-tree", "-z", commit, "--", manifest))) return false;
  const declaration = JSON.parse(await invoke(root, "show", commit + ":" + manifest));
  return declaration.name === key && isDeepStrictEqual(declaration.dependencies ?? {}, {});
}

const embeddedLock = (entry: unknown, key: string) => isDeepStrictEqual(entry, { version: "file:" + key, depth: 0, source: "embedded", dependencies: {} });

// The committed lock can predate Unity's first import of the embedded package. Check the
// actual lock as well as the immutable declarations, even when Git reports no lock change.
async function frozenTestPackage(root: string, cwd: string, commit: string, prefix: string, path: string) {
  const key = path.split("/")[1]!;
  const lock = prefix + "Packages/packages-lock.json";
  if (!await frozenPackage(root, cwd, commit, key) || !await ordinary(root, lock) ||
      !embeddedLock(JSON.parse(await readFile(join(root, lock), "utf8")).dependencies[key], key)) return false;
  const { definition } = await embeddedTestAssembly(cwd, path);
  const files = [prefix + path + ".meta", prefix + definition, prefix + definition + ".meta"];
  if (!await ordinary(root, files[2]!)) return false;
  const entries = paths(await invoke(root, "--literal-pathspecs", "ls-tree", "-z", commit, "--", ...files));
  return files.every(file => entries.some(entry => entry.startsWith("100644 blob ") && entry.endsWith("\t" + file)));
}

// Unity adds this sidecar on first import even if the package was frozen without it.
// Never exempt a tracked meta, a different importer or a sidecar with any user settings.
async function generatedPackageMeta(root: string, cwd: string, commit: string, name: string) {
  const key = /^Packages\/([^/]+)\/package\.json\.meta$/.exec(pathKey(relative(cwd, join(root, name))))?.[1];
  if (!key || !await ordinary(root, name)) return false;
  const text = (await readFile(join(root, name), "utf8")).replace(/\r\n/g, "\n");
  if (!/^fileFormatVersion: 2\nguid: [0-9a-f]{32}\nPackageManifestImporter:\n  externalObjects: \{\}\n  userData: ?\n  assetBundleName: ?\n  assetBundleVariant: ?\n?$/.test(text)) return false;
  return !await invoke(root, "ls-tree", "-z", commit, "--", name) && frozenPackage(root, cwd, commit, key);
}

export class MaterialChanges extends Error {
  constructor(readonly files: Map<string, string>) {
    super("常驻验收树存在额外改动，不能复用：" + [...files.keys()].join("、").slice(0, 240));
  }
}

/** Unity can rewrite a CRLF checkout back to exactly the LF bytes in the commit. Never refresh the index in a live tree. */
async function matchesInput(root: string, cwd: string, commit: string, name: string, ignored: Set<string>, stopped = false) {
  if (!await ordinary(root, name)) return false;
  const record = await invoke(root, "ls-tree", "-z", commit, "--", name);
  const id = /^100644 blob ([0-9a-f]+)\t/.exec(record)?.[1];
  if (!id) return false;
  const observed = (await invoke(root, "hash-object", "--no-filters", "--", name)).trim();
  if (id === observed) return true;
  const path = pathKey(relative(cwd, join(root, name)));
  // Bind recovery to the exact bytes observed before exit without retaining material contents in an error.
  if (path.startsWith("Assets/") && path.endsWith(".mat")) return { path, observed };
  const before = await invoke(root, "cat-file", "blob", id);
  const after = await readFile(join(root, name), "utf8");
  if (stopped && path.startsWith("Assets/") && path.endsWith(".asset") && clearedDynamicFont(before, after)) return true;
  if (isRegeneratedSetting(path, before, after)) return true;
  if (path === "Packages/packages-lock.json") {
    // Unity registers a new embedded package during import. Existing locks, version changes,
    // transitive dependencies and filesystem references outside this checkout are never exempt.
    const oldLock = JSON.parse(before), lock = JSON.parse(after);
    const keys = Object.keys(lock.dependencies).filter(key => !Object.hasOwn(oldLock.dependencies, key));
    if (!keys.length || keys.length > 8) return false;
    for (const key of keys) {
      if (!await frozenPackage(root, cwd, commit, key) || !embeddedLock(lock.dependencies[key], key)) return false;
      delete lock.dependencies[key];
    }
    return isDeepStrictEqual(oldLock, lock);
  }
  if (path.startsWith("Assets/") && path.includes("/Editor/") && path.endsWith(".asset.meta") &&
      /^guid: [0-9a-f]{32}$/m.test(before) && /^guid: [0-9a-f]{32}$/m.test(after)) {
    const normalize = (text: string) => text.replace(/\r\n/g, "\n").replace(/^guid: [0-9a-f]{32}$/m, "guid:");
    if (normalize(before) !== normalize(after)) return false;
    const asset = name.slice(0, -5);
    return ignored.has(asset) && generatedEditorSetting(root, commit, asset);
  }
  return false;
}

async function generatedEditorSetting(root: string, commit: string, file: string) {
  if (!file.endsWith(".asset") || !await ordinary(root, file)) return false;
  const records = paths(await invoke(root, "ls-tree", "-z", commit, "--", file, file + ".meta"));
  return records.length === 1 && records[0]!.endsWith("\t" + file + ".meta");
}

async function editorOutput(root: string, cwd: string, commit: string, name: string) {
  const file = join(root, name);
  if (!withinReviewPath(cwd, file) || relative(file, await realpath(file))) return false;
  const path = pathKey(relative(cwd, file)), info = await lstat(file);
  if (info.isFile() && info.nlink === 1 && /^[^/]+\.(csproj|sln)$/i.test(path)) return true;
  if (info.isDirectory()) {
    if (path === "LogData" && (await readdir(file, { withFileTypes: true })).every(f => f.isFile() && /^\d{4}_\d{2}_\d{2}-\d{2}_\d{2}_\d{2}\.log$/.test(f.name))) return true;
    return emptyDirectoryTree(file);
  }
  return path.startsWith("Assets/") && path.includes("/Editor/") && generatedEditorSetting(root, commit, name);
}

export class UnknownEditorOutput extends Error {
  constructor(message: string, readonly missingMeta?: string) { super(message); }
}

/** Read-only verification while the exclusive, plugin-owned Editor is open. */
export async function checkLiveTree(checkout: string, cwd: string, commit: string) {
  await inspectEditorOutput(checkout, cwd, commit, false);
}

export async function inspectEditorOutput(checkout: string, cwd: string, commit: string, stopped: boolean, legacy?: LegacyFolderMeta) {
  if (!safeCommit(commit) || !withinReviewPath(checkout, cwd) || relative(checkout, await realpath(checkout)) ||
      relative(cwd, await realpath(cwd)) || !(await lstat(join(checkout, ".git"))).isFile() ||
      (await invoke(checkout, "rev-parse", "--abbrev-ref", "HEAD")).trim() !== "HEAD" ||
      (await invoke(checkout, "rev-parse", "HEAD")).trim() !== commit) throw new Error("常驻验收树的路径或提交已改变。");
  const inputs = paths(await invoke(checkout, "status", "--porcelain=v1", "-z", "--no-renames", "--ignore-submodules=none", "--ignored=matching", "--untracked-files=normal"));
  const ignored = new Set(inputs.filter(row => row.startsWith("!! ")).map(row => row.slice(3)));
  const allowed = ["Library", "Temp", "Logs", "obj", "UserSettings"].map(name => pathKey(relative(checkout, join(cwd, name))) + "/");
  let compared = 0;
  const materials = new Map<string, string>();
  for (const row of inputs) {
    const name = row.slice(3);
    if (legacy?.commit === commit && name === legacy.name && row.startsWith("!! ") && await ordinary(checkout, name) &&
        await readFile(join(checkout, name), "utf8") === legacy.contents) continue;
    if (/^(?:!!|\?\?) /.test(row) && allowed.some(prefix => name.startsWith(prefix))) {
      if (relative(join(checkout, name), await realpath(join(checkout, name)))) throw new Error("后台缓存目录存在重定向。");
      continue;
    }
    if (/^(?:!!|\?\?) /.test(row) && name.endsWith("/package.json.meta") && await generatedPackageMeta(checkout, cwd, commit, name)) continue;
    if (row.startsWith("!! ") && await editorOutput(checkout, cwd, commit, name)) continue;
    if (row.startsWith(" M ") && ++compared <= 32) {
      const match = await matchesInput(checkout, cwd, commit, name, ignored, stopped);
      if (match === true) continue;
      if (match) { materials.set(match.path, match.observed); continue; }
    }
    throw new UnknownEditorOutput("常驻验收树存在额外改动，不能复用：" + name.slice(0, 240), row.startsWith(" D ") ? name : undefined);
  }
  if (materials.size) throw new MaterialChanges(materials);
  if (legacy && !ignored.has(legacy.name)) throw new UnknownEditorOutput("旧版验收目录的元数据已变化：" + legacy.name);
  return inputs;
}

export async function repinLiveTree(checkout: string, cwd: string, from: string, to: string) {
  if (!safeCommit(from) || !safeCommit(to)) throw new Error("无法核实快照版本。");
  const tree = (ref: string) => invoke(checkout, "rev-parse", "--verify", ref + "^{tree}");
  if (await tree(from) !== await tree(to)) throw new Error("两次冻结的工程文件不同。");
  await checkLiveTree(checkout, cwd, from);
  await invoke(checkout, "update-ref", "--no-deref", "HEAD", to, from);
  await checkLiveTree(checkout, cwd, to);
}

function projectionFiles(p: ProjectionChange) {
  return [p.folder + ".meta", p.projectedFile, p.projectedFile + ".meta", p.definition, p.definition + ".meta"];
}

async function frozenDiff(checkout: string, from: string, to: string) {
  return paths(await invoke(checkout, "diff", "--raw", "--no-abbrev", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", from, to));
}

// Prediction only. Use the frozen objects, not selected snapshot paths (they can include
// unchanged files). Do not inspect the live projection folder while its predecessor owns it.
export async function incompatibleProjection(checkout: string, cwd: string, from: string, to: string, projection: ProjectionChange) {
  if (!safeCommit(from) || !safeCommit(to) || from === to || !withinReviewPath(checkout, cwd) || projection.remove) return false;
  const prefix = cwd === checkout ? "" : pathKey(relative(checkout, cwd)) + "/";
  const rows = await frozenDiff(checkout, from, to);
  if (!rows.length || rows.length % 2) return false;
  const expected = new Set(projectionFiles(projection).map(name => prefix + name));
  const names: string[] = [];
  for (let i = 0; i < rows.length; i += 2) {
    const file = rows[i + 1]!;
    if (expected.delete(file)) continue;
    if (!file.startsWith(prefix) || !/^:100644 100644 [0-9a-f]+ [0-9a-f]+ M$/.test(rows[i]!)) return true;
    names.push(file.slice(prefix.length));
  }
  return !expected.size && !eligibleChanges([...names, projection.projectedFile], projection);
}

/** The only permitted additions/deletions are all five Host-generated files in one frozen test projection. */
export async function liveChanges(checkout: string, cwd: string, from: string, to: string, testSource?: string, projection?: ProjectionChange) {
  if (!safeCommit(from) || !safeCommit(to) || from === to || !withinReviewPath(checkout, cwd)) return;
  const prefix = cwd === checkout ? "" : pathKey(relative(checkout, cwd)) + "/";
  const rows = await frozenDiff(checkout, from, to);
  const projected = new Set(projection && projectionFiles(projection));
  if (!rows.length || rows.length > (maxScripts + projected.size) * 2 || rows.length % 2) return;
  if (projection) {
    const folder = join(cwd, projection.folder);
    if (!projection.remove) {
      for (const file of [folder, folder + ".meta"]) {
        if (await lstat(file).catch(error => { if (error.code !== "ENOENT") throw error; })) return;
      }
    } else if (relative(folder, await realpath(folder)) || (await readdir(folder)).length !== 4) return;
    const attrs = paths(await invoke(checkout, "--literal-pathspecs", "check-attr", "-z", "filter", "working-tree-encoding", "--",
      ...[...projected].map(name => prefix + name)));
    if (attrs.length !== 30 || attrs.some((value, i) => i % 3 === 2 && value !== "unspecified" && value !== "unset")) return;
  }
  const names: string[] = [];
  for (let i = 0; i < rows.length; i += 2) {
    const entry = /^:100644 100644 ([0-9a-f]+) ([0-9a-f]+) M$/.exec(rows[i]!);
    const file = rows[i + 1]!;
    if (projection && file.startsWith(prefix) && projected.delete(file.slice(prefix.length))) {
      if (projection.remove ? !/^:100644 000000 [0-9a-f]+ 0+ D$/.test(rows[i]!) || !await ordinary(checkout, file)
          : !/^:000000 100644 0+ [0-9a-f]+ A$/.test(rows[i]!)) return;
      continue;
    }
    if (!entry || !file.startsWith(prefix) || !eligibleChanges([file.slice(prefix.length)]) || !await ordinary(checkout, file) ||
        !await ordinary(checkout, file + ".meta")) return;
    const path = file.slice(prefix.length);
    if (path.startsWith("Packages/") && (rows.length !== 2 || !testSource || file !== pathKey(testSource) ||
        !await frozenTestPackage(checkout, cwd, from, prefix, path).catch(() => false))) return;
    names.push(path);
  }
  if (projected.size) return;
  if (names.length) {
    const files = names.map(name => prefix + name);
    // Two Git processes for size and filter checks, independent of script count. Literal paths also
    // prevent a name containing brackets from matching an unrelated blob.
    const sizes = paths(await invoke(checkout, "--literal-pathspecs", "ls-tree", "-l", "-z", to, "--", ...files));
    const remaining = new Set(files);
    if (sizes.length !== files.length) return;
    for (const row of sizes) {
      const entry = /^100644 blob [0-9a-f]+ +([0-9]+)\t(.+)$/.exec(row);
      if (!entry || !remaining.delete(entry[2]!) || !Number(entry[1]) || Number(entry[1]) > 4 * 1024 * 1024) return;
    }
    const filter = paths(await invoke(checkout, "--literal-pathspecs", "check-attr", "-z", "filter", "working-tree-encoding", "--", ...files));
    if (filter.length !== files.length * 6 || filter.some((v, i) => i % 3 === 2 && v !== "unspecified")) return;
  }
  if (projection) names.push(projection.projectedFile);
  return eligibleChanges(names, projection) ? names : undefined;
}

/** Caller has suspended asset imports, verified ownership and pinned HEAD. A partial write requires closing the Editor. */
export async function syncLiveTree(checkout: string, cwd: string, from: string, to: string, assets: readonly string[], testSource?: string, projection?: ProjectionChange) {
  await checkLiveTree(checkout, cwd, from);
  const confirmed = await liveChanges(checkout, cwd, from, to, testSource, projection);
  if (!confirmed || confirmed.length !== assets.length || confirmed.some((name, i) => name !== assets[i]))
    throw new Error("常驻验收树的变更清单已失效。");
  const names = projection ? [...confirmed.slice(0, -1), ...projectionFiles(projection)] : confirmed;
  const files = names.map(name => pathKey(relative(checkout, join(cwd, name))));
  await invoke(checkout, "--literal-pathspecs", "restore", "--source=" + to, "--staged", "--worktree", "--", ...files);
  if ((await invoke(checkout, "write-tree")).trim() !== (await invoke(checkout, "rev-parse", to + "^{tree}")).trim() ||
      (await invoke(checkout, "rev-parse", "--abbrev-ref", "HEAD")).trim() !== "HEAD") throw new Error("同步后的索引与冻结版本不一致。");
  await invoke(checkout, "update-ref", "--no-deref", "HEAD", to, from);
  await checkLiveTree(checkout, cwd, to);
}
