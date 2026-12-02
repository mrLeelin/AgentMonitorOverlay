import { execFile } from "node:child_process";
import { lstat, mkdir, readdir, realpath, rename, writeFile } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const inside = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
};

async function emptyDirectoryTree(path: string): Promise<boolean> {
  for (const child of await readdir(path, { withFileTypes: true })) {
    if (!child.isDirectory() || !await emptyDirectoryTree(join(path, child.name))) return false;
  }
  return true;
}

/** A clean checkout is required at launch. Archive only Unity's known ignored outputs after the Editor exits. */
export async function archiveSequenceEditorOutput(cwd: string, commit: string, runDirectory: string): Promise<void> {
  const git = async (...args: string[]) => (await exec("git", ["--no-optional-locks", "--literal-pathspecs", "-C", cwd, ...args],
    { windowsHide: true, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 })).stdout;
  const root = resolve((await git("rev-parse", "--show-toplevel")).trim());
  if ((await git("rev-parse", "HEAD")).trim() !== commit) throw new Error("归档 Unity 生成物前，验收提交已变化。");
  const rows = (await git("status", "--porcelain=v1", "-z", "--no-renames", "--ignored=matching", "--untracked-files=normal")).split("\0");
  const paths: { source: string; projectPath: string }[] = [];
  const statOnly: string[] = [];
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
    }
  }
  if (statOnly.length) {
    // git update-index --refresh can still report these entries as dirty on Windows.
    await git("add", "--", ...statOnly);
    if (await git("diff", "--cached", "--raw", "-z", commit)) throw new Error("刷新工作树索引时出现候选内容差异。");
  }
  if (paths.length || statOnly.length) {
    const archive = join(runDirectory, "editor-generated");
    await mkdir(archive);
    await writeFile(join(runDirectory, "editor-generated.json"), JSON.stringify({ commit, project: cwd,
      paths: paths.map(({ projectPath }) => projectPath), refreshed: statOnly.map((path) => relative(cwd, path)) }, null, 2), { flag: "wx" });
    for (const { source, projectPath } of paths) {
      const target = join(archive, projectPath);
      await mkdir(dirname(target), { recursive: true });
      await rename(source, target);
    }
  }
}
