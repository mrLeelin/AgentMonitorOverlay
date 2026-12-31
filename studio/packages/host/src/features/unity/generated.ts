import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const inside = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
};
const META_GUID = /^guid: [0-9a-f]{32}$/m;
const normalizeMetaGuid = (content: string) => content.replace(/\r\n/g, "\n").replace(META_GUID, "guid: <guid>");
const normalizeCheckoutLineEndings = (content: Buffer) => content.toString("latin1").replace(/\r\n/g, "\n");

/** Clear flags that can make the acceptance checkout omit files or hide edits. The caller owns this worktree. */
export async function clearUnityCheckoutIndexFlags(checkout: string): Promise<void> {
  const options = { cwd: checkout, windowsHide: true, timeout: 60_000, maxBuffer: 32 * 1024 * 1024 };
  const args = ["--no-optional-locks", "-c", "core.fsmonitor=false"];
  const { stdout } = await exec("git", [...args, "ls-files", "-v", "-z"], options);
  const rows = stdout.split("\0");
  for (const [marker, flag] of [[/^[a-z] /, "--no-assume-unchanged"], [/^[Ss] /, "--no-skip-worktree"]] as const) {
    const paths = rows.filter((row) => marker.test(row)).map((row) => row.slice(2));
    if (!paths.length) continue;
    await new Promise<void>((resolve, reject) => {
      const child = execFile("git", [...args, "update-index", flag, "-z", "--stdin"], options,
        (error) => error ? reject(error) : resolve());
      child.stdin?.on("error", reject);
      child.stdin?.end(paths.join("\0") + "\0");
    });
  }
}

function checkoutAttributes(root: string, commit: string, paths: string[]): Promise<Map<string, string>> {
  return new Promise((accept, reject) => {
    const child = execFile("git", ["--no-optional-locks", "-C", root, "check-attr", "--source=" + commit, "-z", "--stdin", "text", "eol"],
      { windowsHide: true, timeout: 60_000, maxBuffer: 32 * 1024 * 1024 }, (error, stdout) => {
        if (error) return reject(error);
        const parts = stdout.split("\0");
        const attributes = new Map<string, string>();
        for (let i = 0; i + 2 < parts.length; i += 3) {
          const path = parts[i]!;
          attributes.set(path, (attributes.get(path) ?? "") + parts[i + 1] + "=" + parts[i + 2] + "\0");
        }
        accept(attributes);
      });
    child.stdin?.on("error", reject);
    child.stdin?.end(paths.join("\0") + "\0");
  });
}

/** Git can reuse a worktree file when its blob is unchanged even though its checkout attributes changed. */
export async function restoreCheckoutLineEndings(root: string, previous: string, commit: string, archive: string): Promise<void> {
  if (previous === commit) return;
  const args = (parts: string[]) => ["--no-optional-locks", "--literal-pathspecs", "-C", root, ...parts];
  const options = { windowsHide: true, timeout: 60_000, maxBuffer: 32 * 1024 * 1024 };
  const git = async (...parts: string[]) => (await exec("git", args(parts), options)).stdout;
  const changed = (await git("diff", "--name-only", "--no-renames", "-z", previous, commit)).split("\0");
  const scopes = [...new Set(changed.filter((path) => basename(path) === ".gitattributes").map((path) => dirname(path)))];
  if (!scopes.length) return;
  const staged = () => git("diff", "--cached", "--raw", "-z", commit);
  const current = async () => (await git("rev-parse", "HEAD")).trim() === commit;
  if (!await current()) throw new Error("校正 Git 换行之前，验收提交已变化。");
  if (await staged()) return;
  const paths = (await git("ls-files", "-z", "--", ...scopes)).split("\0").filter(Boolean);
  if (!paths.length) return;
  const [before, after] = await Promise.all([checkoutAttributes(root, previous, paths), checkoutAttributes(root, commit, paths)]);
  for (const path of paths) {
    if (before.get(path) === after.get(path)) continue;
    const source = join(root, path);
    const stat = await lstat(source).catch(() => null);
    if (!inside(root, source) || !stat?.isFile() || relative(source, await realpath(source))) continue;
    const bytes = await readFile(source);
    const expected = (await exec("git", args(["cat-file", "--filters", commit + ":" + path]), { ...options, encoding: "buffer" })).stdout;
    if (bytes.equals(expected) || normalizeCheckoutLineEndings(bytes) !== normalizeCheckoutLineEndings(expected)) continue;
    const backup = join(archive, path);
    await mkdir(dirname(backup), { recursive: true });
    await writeFile(backup, bytes, { flag: "wx" }).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST" || !(await readFile(backup)).equals(bytes)) throw error;
    });
    // Even checkout-index --force can skip a stat-clean entry. Use the bytes produced by Git's checkout filters.
    const staging = await mkdtemp(join(dirname(source), ".amo-checkout-"));
    const replacement = join(staging, "replacement");
    try {
      await writeFile(replacement, expected, { flag: "wx", mode: stat.mode });
      if (!await current() || await staged() || !(await readFile(source)).equals(bytes)) throw new Error("归档换行差异时，验收树已变化。");
      await rename(replacement, source);
    } finally {
      await unlink(replacement).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
      await rmdir(staging);
    }
    // Git for Windows can still consider the file dirty until its stat cache is refreshed.
    const blob = (await git("rev-parse", commit + ":" + path)).trim();
    if ((await git("hash-object", "--path=" + path, "--", source)).trim() !== blob) throw new Error(`校正后的文件与冻结 Git blob 不符：${path}`);
    await git("add", "--", path);
    if (await staged()) throw new Error("刷新换行校验的索引时出现候选内容差异。");
  }
}

function catalogContents(text: string): string | undefined {
  const start = text.indexOf("\n  prefabs:\n"), end = text.indexOf("\n  textures:\n", start + 1);
  if (start < 0 || end < 0) return;
  const body = start + "\n  prefabs:\n".length;
  const entries = text.slice(body, end + 1).split(/(?=^  - key: )/m);
  const keys = entries.map((entry) => /^  - key: ([^\n]+)\n/.exec(entry)?.[1]);
  if (keys.some((key) => !key) || new Set(keys).size !== entries.length) return;
  // Compare complete prefab entries, including their GUIDs and references, so only the serialized order may differ.
  return JSON.stringify([text.slice(0, body), entries.sort(), text.slice(end + 1)]);
}

function es3SettingsWithoutAssemblyNames(text: string, allowEmpty: boolean): string | undefined {
  if ([...text.matchAll(/^ +assemblyNames:/gm)].length !== 1) return;
  const settings = /^MonoBehaviour:\n(?: {2}[^\n]*\n)*?  settings:\n((?: {4}[^\n]*\n)*)/m.exec(text)?.[1];
  const list = settings && /^    assemblyNames:(?: \[\]\n|\n(( {4}(?: {2})?)- [^\n]+\n(?:\2- [^\n]+\n)*))(?= {4}\w+:|$)/m.exec(settings);
  if (!list) return;
  if (list[1]) {
    const names = list[1].slice(0, -1).split("\n").map((line) => line.slice(list[2]!.length + 2));
    if (names.some((name) => name !== name.trimEnd() || !/^[\p{L}\p{N}_][\p{L}\p{M}\p{N}_. -]*$/u.test(name)) || new Set(names).size !== names.length) return;
  } else if (!allowEmpty) return;
  return text.replace(list[0], "    assemblyNames:\n");
}

const regeneratedFiles = new Map<string, (before: string, after: string) => boolean>([
  ["Assets/PSDLayoutTool2Settings/PsdCommonAssetCatalog.asset", (before, after) => {
    const original = catalogContents(before);
    return original !== undefined && original === catalogContents(after);
  }],
  ["Assets/Plugins/Easy Save 3/Resources/ES3/ES3Defaults.asset", (before, after) => {
    // Easy Save replaces settings.assemblyNames on script reload when Unity reports at least one assembly.
    const original = es3SettingsWithoutAssemblyNames(before, true);
    return original !== undefined && original === es3SettingsWithoutAssemblyNames(after, false);
  }],
]);

export function isRegeneratedSetting(path: string, before: string, after: string) {
  return regeneratedFiles.get(path)?.(before.replace(/\r\n/g, "\n"), after.replace(/\r\n/g, "\n")) === true;
}

/** The caller owns the private shared checkout and has confirmed that its Editor is stopped. */
export async function restoreRegeneratedUnityFiles(cwd: string, commit: string, archive: string): Promise<void> {
  const git = async (...args: string[]) => (await exec("git", ["--no-optional-locks", "--literal-pathspecs", "-C", cwd, ...args],
    { windowsHide: true, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 })).stdout;
  const root = resolve((await git("rev-parse", "--show-toplevel")).trim());
  const currentHead = async () => (await git("rev-parse", "HEAD")).trim();
  if (await currentHead() !== commit) throw new Error("恢复 Unity 生成物前，验收提交已变化。");
  if (await git("diff", "--cached", "--raw", "-z", commit)) return;
  const specs = [...regeneratedFiles.keys()].map((path) => relative(root, join(cwd, path)).replaceAll("\\", "/"));
  const rows = new Set((await git("status", "--porcelain=v1", "-z", "--no-renames", "--", ...specs.map((path) => join(root, path)))).split("\0"));
  for (const [path, isGenerated] of regeneratedFiles) {
    const source = join(cwd, path), repoPath = relative(root, source).replaceAll("\\", "/");
    if (!rows.has(" M " + repoPath) || !inside(cwd, source) || !(await lstat(source)).isFile() || relative(source, await realpath(source))) continue;
    const rawDiff = await git("diff", "--raw", "--no-ext-diff", "--no-textconv", "--", source);
    if (!/^:100644 100644 [0-9a-f]+ [0-9a-f]+ M\t/.test(rawDiff)) continue;
    const bytes = await readFile(source);
    const before = (await git("show", commit + ":" + repoPath)).replace(/\r\n/g, "\n");
    if (!isGenerated(before, bytes.toString("utf8").replace(/\r\n/g, "\n"))) continue;
    const backup = join(archive, path);
    await mkdir(dirname(backup), { recursive: true });
    await writeFile(backup, bytes, { flag: "wx" }).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST" || !(await readFile(backup)).equals(bytes)) throw error;
    });
    if (await currentHead() !== commit || !(await readFile(source)).equals(bytes) || await git("diff", "--cached", "--raw", "-z", commit)) {
      throw new Error("归档时共享验收树已变化，已停止恢复。");
    }
    // Restore both from the frozen commit, so Git for Windows also refreshes its stat entry.
    await git("restore", "--source=" + commit, "--staged", "--worktree", "--", source);
    if (await git("diff", "--cached", "--raw", "-z", commit)) throw new Error("恢复生成物后，暂存区与候选不一致。");
  }
}

/**
 * Studio's private shared Unity acceptance worktree never holds human edits.
 * Any unstaged modification to a tracked file after an Editor run (e.g. Material Variant property sync,
 * asset catalog re-serialization, plugin settings) is backed up into `archive` for evidence and restored
 * to the frozen `commit` so subsequent runs are not blocked. Untracked files and staged edits stay untouched.
 */
export async function restoreTrackedEditorModifications(cwd: string, commit: string, archive: string, guard?: {
  verify: () => void; materials?: ReadonlyMap<string, string>;
}): Promise<string[]> {
  const standby = guard && !guard.materials;
  const git = async (...args: string[]) => (await exec("git", ["--no-optional-locks", "--literal-pathspecs", "-C", cwd, ...args],
    { windowsHide: true, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 })).stdout;
  const root = resolve((await git("rev-parse", "--show-toplevel")).trim());
  const currentHead = async () => (await git("rev-parse", "HEAD")).trim();
  if (await currentHead() !== commit) throw new Error("恢复 Unity 修改的已跟踪文件前，验收提交已变化。");
  if (await git("diff", "--cached", "--raw", "-z", commit)) return [];
  const rows = (await git("status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=no")).split("\0");
  const restored: string[] = [];
  for (const row of rows) {
    if (!row.startsWith(" M ")) continue;
    const repoPath = row.slice(3);
    const source = resolve(root, repoPath);
    if (!inside(cwd, source)) continue;
    const projectPath = relative(cwd, source);
    const key = projectPath.split(sep).join("/");
    if (guard?.materials && (!key.startsWith("Assets/") || !key.endsWith(".mat") || !guard.materials.has(key))) continue;
    if (standby && (!projectPath.startsWith("Assets" + sep) || !projectPath.endsWith(".asset"))) continue;
    if (["Library", "Logs", "Temp", "UserSettings", "obj"].includes(projectPath.split(sep)[0]!)) continue;
    const stat = await lstat(source).catch(() => null);
    if (!stat?.isFile() || relative(source, await realpath(source))) continue;
    if (guard && (stat.nlink !== 1 || stat.size > 8 * 1024 * 1024)) continue;
    const rawDiff = await git("diff", "--raw", "--no-ext-diff", "--no-textconv", "--", source);
    if (!/^:100644 100644 [0-9a-f]+ [0-9a-f]+ M\t/.test(rawDiff)) continue;
    const bytes = await readFile(source);
    if (standby) {
      const original = await git("show", commit + ":" + repoPath);
      if (!clearedDynamicFont(original, bytes.toString("utf8"))) continue;
      guard.verify();
    }
    if (guard?.materials) {
      guard.verify();
      if ((await git("hash-object", "--no-filters", "--", source)).trim() !== guard.materials.get(key))
        throw new Error("Editor 退出时材质再次变化，已停止恢复：" + key);
      // The temporary snapshot ref may be reclaimed. Preserve both sides beside the run.
      const original = (await exec("git", ["--no-optional-locks", "-C", cwd, "cat-file", "blob", commit + ":" + repoPath],
        { encoding: "buffer", windowsHide: true, timeout: 60_000, maxBuffer: 4 * 1024 * 1024 })).stdout;
      const frozen = join(archive + "-frozen", projectPath);
      await mkdir(dirname(frozen), { recursive: true });
      await writeFile(frozen, original, { flag: "wx" });
    }
    const backup = join(archive, projectPath);
    await mkdir(dirname(backup), { recursive: true });
    await writeFile(backup, bytes, { flag: "wx" }).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST" || !(await readFile(backup)).equals(bytes)) throw error;
    });
    if (await currentHead() !== commit || !(await readFile(source)).equals(bytes) || await git("diff", "--cached", "--raw", "-z", commit)) {
      throw new Error("备份已跟踪文件时共享验收树已变化，已停止恢复。");
    }
    guard?.verify();
    await git("restore", "--source=" + commit, "--staged", "--worktree", "--", source);
    if (await git("diff", "--cached", "--raw", "-z", commit)) throw new Error("恢复已跟踪文件后，暂存区与候选不一致。");
    restored.push(projectPath.split(sep).join("/"));
  }
  if (restored.length) {
    await mkdir(archive, { recursive: true });
    const manifest = join(dirname(archive), "editor-modified.json");
    await writeFile(manifest, JSON.stringify({ commit, project: cwd, paths: restored }, null, 2) + "\n", "utf8");
  }
  return restored;
}

/** Only CRLF/LF differences in text Unity materials are harmless. Keep property, GUID and binary edits failed. */
export async function restoreMaterials(cwd: string, commit: string, archive: string, materials: ReadonlyMap<string, string>, verify: () => void) {
  verify();
  const restored = await restoreTrackedEditorModifications(cwd, commit, archive, { verify, materials });
  verify();
  if (restored.length !== materials.size) throw new Error("无法完整归档并恢复本轮材质，请核对隔离工程。");
  for (const key of restored) {
    const before = await readFile(join(archive + "-frozen", key));
    const after = await readFile(join(archive, key));
    const text = after.toString("utf8");
    if (!/^%YAML 1\.1\r?\n/.test(text) || !/^--- !u!21 &/m.test(text) || /[\0\ufffd]/.test(text) ||
        normalizeCheckoutLineEndings(before) !== normalizeCheckoutLineEndings(after)) return false;
  }
  return true;
}

// TMP clears a dynamic font's glyph cache on Editor exit. Reconstruct that exact
// serialization from HEAD. Never exempt a changed font, material or unrelated texture.
export function clearedDynamicFont(original: string, saved: string): boolean {
  const before = original.replace(/\r\n/g, "\n"), after = saved.replace(/\r\n/g, "\n");
  if (!before.startsWith("%YAML 1.1\n") || !before.includes("guid: 71c1514a6bd24e1e882cebbe1904ce04, type: 3}") ||
      !before.includes("\n  m_AtlasPopulationMode: 1\n") || !before.includes("\n  m_ClearDynamicDataOnBuild: 1\n")) return false;
  const id = /^  m_AtlasTextures:\n  - \{fileID: (-?\d+)\}\n  m_AtlasTextureIndex: 0$/m.exec(before)?.[1];
  const size = /^  m_AtlasWidth: (\d+)\n  m_AtlasHeight: (\d+)$/m.exec(before);
  if (!id || !size) return false;
  const w = Number(size[1]), h = Number(size[2]);
  if (w < 2 || h < 2 || w > 16384 || h > 16384) return false;
  const parts = before.split("\n--- ");
  const index = parts.findIndex(part => part.startsWith("!u!28 &" + id + "\nTexture2D:\n"));
  if (index < 1) return false;
  const texture = parts[index]!;
  const pixels = /^  _typelessdata: ([0-9a-f]+)$/m.exec(texture)?.[1];
  if (!pixels || pixels.length !== w * h * 2 || !texture.includes("\n  m_TextureFormat: 1\n")) return false;
  const dimensions = "  m_Width: " + w + "\n  m_Height: " + h + "\n  m_CompleteImageSize: " + w * h + "\n";
  const data = "  image data: " + w * h + "\n  _typelessdata: " + pixels;
  if (!texture.includes(dimensions) || !texture.includes(data)) return false;
  parts[index] = texture.replace(dimensions, "  m_Width: 1\n  m_Height: 1\n  m_CompleteImageSize: 1\n")
    .replace(data, "  image data: 1\n  _typelessdata: 00");
  let expected = parts.join("\n--- ");
  for (const key of ["m_GlyphTable", "m_CharacterTable", "m_UsedGlyphRects", "m_FreeGlyphRects"]) {
    const start = expected.indexOf("\n  " + key + ":\n");
    if (start < 0) return false;
    const rows = expected.slice(start + key.length + 5);
    const end = rows.search(/^  \w+:/m);
    if (end <= 0 || !rows.slice(0, end).trimEnd().split("\n").every(row => /^  (?:- |  +)m_\w+:[ .\deE+-]*$/.test(row))) return false;
    const replacement = key === "m_FreeGlyphRects" ? "\n  - m_X: 0\n    m_Y: 0\n    m_Width: " + (w - 1) + "\n    m_Height: " + (h - 1) : " []";
    expected = expected.slice(0, start) + "\n  " + key + ":" + replacement + "\n" + rows.slice(end);
  }
  return expected === after;
}

export async function emptyDirectoryTree(path: string): Promise<boolean> {
  for (const child of await readdir(path, { withFileTypes: true })) {
    if (!child.isDirectory() || !await emptyDirectoryTree(join(path, child.name))) return false;
  }
  return true;
}

/** The caller has confirmed that the Editor is stopped. Recovery after an interrupted run requires recognizable output. */
export async function archiveSequenceEditorOutput(cwd: string, commit: string, runDirectory: string, { recovery = false, missingOnly = false } = {}): Promise<void> {
  if (!missingOnly) await restoreRegeneratedUnityFiles(cwd, commit, join(runDirectory, "editor-regenerated"));
  const gitDirectory = ["--no-optional-locks", "-C", cwd];
  const gitArgs = (args: string[]) => [...gitDirectory, "--literal-pathspecs", ...args];
  const gitOptions = { windowsHide: true, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 };
  const git = async (...args: string[]) => (await exec("git", gitArgs(args), gitOptions)).stdout;
  const trackedInCommit = (repoRel: string) => git("cat-file", "-e", `${commit}:${repoRel}`).then(() => true, () => false);
  const isIgnored = (path: string) => exec("git", [...gitDirectory, "check-ignore", "-q", "--", path], gitOptions).then(() => true, (error: { code?: number | string }) => {
    if (error.code === 1) return false;
    throw error;
  });
  const onlyMetaGuidChanged = async (source: string, repoRel: string) => {
    const [disk, committed] = await Promise.all([readFile(source, "utf8"), git("show", `${commit}:${repoRel}`)]);
    return META_GUID.test(disk) && META_GUID.test(committed) && normalizeMetaGuid(disk) === normalizeMetaGuid(committed);
  };
  const root = resolve((await git("rev-parse", "--show-toplevel")).trim());
  if ((await git("rev-parse", "HEAD")).trim() !== commit) throw new Error("归档 Unity 生成物前，验收提交已变化。");
  const rows = (await git("status", "--porcelain=v1", "-z", "--no-renames", "--ignored=matching", "--untracked-files=normal")).split("\0");
  const modifiedFiles = new Set<string>();
  for (const row of rows) {
    if (row.startsWith(" M ")) modifiedFiles.add(resolve(root, row.slice(3).replace(/\/$/, "")));
  }
  const paths: { source: string; projectPath: string }[] = [];
  const statOnly: string[] = [];
  const restoredMeta: string[] = [];
  const restoredMissingMeta: string[] = [];
  const canRefresh = !(await git("diff", "--cached", "--raw", "-z", commit));
  if (recovery && !canRefresh) return;
  for (const row of rows) {
    const missingMeta = canRefresh && row.startsWith(" D ") && row.endsWith(".asset.meta");
    if (missingOnly && !missingMeta) continue;
    if (!missingMeta && !row.startsWith("!! ") && !(canRefresh && row.startsWith(" M "))) continue;
    const source = resolve(root, row.slice(3).replace(/\/$/, ""));
    if (!inside(cwd, source)) continue;
    const projectPath = relative(cwd, source);
    if (missingMeta) {
      // Unity can remove an orphaned meta when its ignored editor asset is absent.
      if (!projectPath.startsWith("Assets" + sep)) continue;
      const parent = dirname(source);
      const physicalParent = await realpath(parent).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (!physicalParent || relative(parent, physicalParent)) continue;
      const asset = source.slice(0, -".meta".length);
      const assetMissing = await lstat(asset).then(() => false, (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return true;
        throw error;
      });
      if (!assetMissing || await trackedInCommit(relative(root, asset).split(sep).join("/")) || !await isIgnored(asset)) continue;
      const repoPath = relative(root, source).split(sep).join("/");
      const blob = /^100644 blob ([0-9a-f]+)\t/.exec(await git("ls-tree", "--full-tree", commit, "--", repoPath))?.[1];
      if (!blob) continue;
      const { stdout: bytes } = await exec("git", gitArgs(["cat-file", "--filters", `${commit}:${repoPath}`]), { ...gitOptions, encoding: "buffer" });
      const meta = bytes.toString("utf8").replace(/\r\n/g, "\n");
      if (!META_GUID.test(meta) || !/^NativeFormatImporter:$/m.test(meta)) continue;
      if ((await git("rev-parse", "HEAD")).trim() !== commit || await git("diff", "--cached", "--raw", "-z", commit)) {
        throw new Error("恢复缺失 meta 时，验收提交或暂存区已变化。");
      }
      await writeFile(source, bytes, { flag: "wx" });
      // Git for Windows may still report a restored file as modified until its stat entry is refreshed.
      if ((await git("hash-object", "--path=" + repoPath, "--", source)).trim() !== blob) throw new Error(`恢复的 meta 与冻结 Git blob 不符：${repoPath}`);
      await git("add", "--", source);
      if (await git("diff", "--cached", "--raw", "-z", commit)) throw new Error("恢复缺失 meta 后，暂存区与候选不一致。");
      restoredMissingMeta.push(source);
      continue;
    }
    if (["Library", "Logs", "Temp", "UserSettings", "obj"].includes(projectPath.split(sep)[0]!)) continue;
    if (relative(source, await realpath(source)) !== "") continue;
    const entry = await lstat(source);
    if (row.startsWith(" M ")) {
      // Unity can rewrite a file with identical bytes. Verify the exact Git blob and mode before refreshing its stat entry.
      if (entry.isFile() && !(await git("diff", "--raw", "--no-ext-diff", "--no-textconv", "--", source))) {
        const blob = (await git("rev-parse", "--verify", `${commit}:${relative(root, source).split(sep).join("/")}`)).trim();
        if ((await git("hash-object", "--no-filters", "--", source)).trim() === blob) statOnly.push(source);
      }
      continue;
    }
    const projectFile = entry.isFile() && !projectPath.includes(sep) && [".csproj", ".sln"].includes(extname(source).toLowerCase());
    const editorLogs = entry.isDirectory() && projectPath === "LogData" && (await readdir(source, { withFileTypes: true }))
      .every((file) => file.isFile() && /^\d{4}_\d{2}_\d{2}-\d{2}_\d{2}_\d{2}\.log$/.test(file.name));
    if (projectFile || editorLogs || !recovery && entry.isDirectory() && await emptyDirectoryTree(source)) {
      paths.push({ source, projectPath });
      continue;
    }
    // Unity recreates gitignored editor settings that have an orphaned tracked .meta and assigns a fresh guid.
    if (!recovery && entry.isFile() && canRefresh) {
      const repoRel = relative(root, source).split(sep).join("/");
      const metaRepoRel = `${repoRel}.meta`;
      const metaSource = `${source}.meta`;
      if (!(await trackedInCommit(repoRel)) && await trackedInCommit(metaRepoRel)) {
        const metaDirty = modifiedFiles.has(metaSource);
        if (!metaDirty || await onlyMetaGuidChanged(metaSource, metaRepoRel)) {
          paths.push({ source, projectPath });
          if (metaDirty) restoredMeta.push(metaSource);
        }
      }
    }
  }
  if (statOnly.length) {
    // git update-index --refresh can still report these entries as dirty on Windows.
    await git("add", "--", ...statOnly);
    if (await git("diff", "--cached", "--raw", "-z", commit)) throw new Error("刷新工作树索引时出现候选内容差异。");
  }
  if (restoredMeta.length) {
    await git("checkout", commit, "--", ...restoredMeta);
    if (await git("diff", "--cached", "--raw", "-z", commit)) throw new Error("恢复孤立 meta 文件时出现候选内容差异。");
  }
  const allRestoredMeta = [...restoredMeta, ...restoredMissingMeta];
  if (paths.length || statOnly.length || allRestoredMeta.length) {
    await mkdir(runDirectory, { recursive: true });
    // A recovered Host may resume the same preparation after a partial archive. Retain each attempt's evidence.
    const output = recovery || missingOnly ? await mkdtemp(join(runDirectory, "outputs-")) : runDirectory;
    const archive = join(output, "editor-generated");
    await mkdir(archive);
    await writeFile(join(output, "editor-generated.json"), JSON.stringify({ commit, project: cwd,
      paths: paths.map(({ projectPath }) => projectPath),
      refreshed: statOnly.map((path) => relative(cwd, path)),
      ...(allRestoredMeta.length ? { restoredMeta: allRestoredMeta.map((path) => relative(cwd, path)) } : {}) }, null, 2), { flag: "wx" });
    for (const { source, projectPath } of paths) {
      const target = join(archive, projectPath);
      await mkdir(dirname(target), { recursive: true });
      await rename(source, target);
    }
  }
}
