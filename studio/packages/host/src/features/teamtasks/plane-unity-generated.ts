import { execFile } from "node:child_process";
import { lstat, mkdir, readdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const inside = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
};
const META_GUID = /^guid: [0-9a-f]{32}$/m;
const normalizeMetaGuid = (content: string) => content.replace(/\r\n/g, "\n").replace(META_GUID, "guid: <guid>");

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

const regeneratedFiles = new Map<string, (before: string, after: string) => boolean>([
  ["Assets/PSDLayoutTool2Settings/PsdCommonAssetCatalog.asset", (before, after) => {
    const original = catalogContents(before);
    return original !== undefined && original === catalogContents(after);
  }],
  ["Assets/Plugins/Easy Save 3/Resources/ES3/ES3Defaults.asset", (before, after) => {
    const sample = "    - CutsceneEngine.Samples\n";
    // TALUO-46: the Editor removed only its missing sample assembly from the generated assembly list.
    return before.includes(sample) && before.indexOf(sample) === before.lastIndexOf(sample) && before.replace(sample, "") === after;
  }],
]);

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

async function emptyDirectoryTree(path: string): Promise<boolean> {
  for (const child of await readdir(path, { withFileTypes: true })) {
    if (!child.isDirectory() || !await emptyDirectoryTree(join(path, child.name))) return false;
  }
  return true;
}

/** A clean checkout is required at launch. Archive only Unity's known ignored outputs after the Editor exits. */
export async function archiveSequenceEditorOutput(cwd: string, commit: string, runDirectory: string): Promise<void> {
  await restoreRegeneratedUnityFiles(cwd, commit, join(runDirectory, "editor-regenerated"));
  const git = async (...args: string[]) => (await exec("git", ["--no-optional-locks", "--literal-pathspecs", "-C", cwd, ...args],
    { windowsHide: true, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 })).stdout;
  const trackedInCommit = (repoRel: string) => git("cat-file", "-e", `${commit}:${repoRel}`).then(() => true, () => false);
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
  const canRefresh = !(await git("diff", "--cached", "--raw", "-z", commit));
  for (const row of rows) {
    if (!row.startsWith("!! ") && !(canRefresh && row.startsWith(" M "))) continue;
    const source = resolve(root, row.slice(3).replace(/\/$/, ""));
    if (!inside(cwd, source)) continue;
    const projectPath = relative(cwd, source);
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
    if (entry.isFile() && !projectPath.includes(sep) && [".csproj", ".sln"].includes(extname(source).toLowerCase()) ||
        entry.isDirectory() && await emptyDirectoryTree(source) ||
        entry.isDirectory() && projectPath === "LogData" && (await readdir(source, { withFileTypes: true }))
          .every((file) => file.isFile() && /^\d{4}_\d{2}_\d{2}-\d{2}_\d{2}_\d{2}\.log$/.test(file.name))) {
      paths.push({ source, projectPath });
      continue;
    }
    // Unity recreates gitignored editor settings that have an orphaned tracked .meta and assigns a fresh guid.
    if (entry.isFile() && canRefresh) {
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
  if (paths.length || statOnly.length || restoredMeta.length) {
    const archive = join(runDirectory, "editor-generated");
    await mkdir(archive);
    await writeFile(join(runDirectory, "editor-generated.json"), JSON.stringify({ commit, project: cwd,
      paths: paths.map(({ projectPath }) => projectPath),
      refreshed: statOnly.map((path) => relative(cwd, path)),
      ...(restoredMeta.length ? { restoredMeta: restoredMeta.map((path) => relative(cwd, path)) } : {}) }, null, 2), { flag: "wx" });
    for (const { source, projectPath } of paths) {
      const target = join(archive, projectPath);
      await mkdir(dirname(target), { recursive: true });
      await rename(source, target);
    }
  }
}
