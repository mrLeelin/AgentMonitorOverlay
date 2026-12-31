import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { git } from "../repository/git.js";
import { gitConfig, withinReviewPath } from "../repository/review-repository.js";
import { inspectEditorOutput, UnknownEditorOutput } from "./live-checkout.js";
import { archiveSequenceEditorOutput } from "./generated.js";
import { literalDirectory } from "../unityproject/unity-project.js";
import type { LegacyFolderMeta } from "./legacy-fixture-output.js";

const statIfPresent = (path: string) => lstat(path).catch((error: NodeJS.ErrnoException) => {
  if (error.code !== "ENOENT") throw error;
  return undefined;
});

// A crash can land between moving a known file and restoring its frozen version.
// Resume only proven moves. Never replay the test, replace a new file, or follow a link.
async function resumeMovedFiles(checkout: string, cwd: string, commit: string, marker: string, verify: () => void) {
  const info = await statIfPresent(marker);
  if (!info) return;
  const blocked = () => new UnknownEditorOutput("上次归档中断，无法核对版本或文件，保留现场：" + marker);
  if (!info.isFile() || info.nlink !== 1 || info.size > 128 * 1024 || relative(marker, await realpath(marker))) throw blocked();
  const record = JSON.parse(await readFile(marker, "utf8"));
  if (record.commit !== commit || typeof record.attempt !== "string" || !withinReviewPath(dirname(checkout), record.attempt) ||
      withinReviewPath(checkout, record.attempt) || !Array.isArray(record.tracked) || record.tracked.length > 32) throw blocked();
  const missing: string[] = [];
  for (const { name, digest } of record.tracked) {
    if (!literalDirectory(name) || !withinReviewPath(cwd, join(checkout, name)) || !/^[a-f0-9]{64}$/.test(digest)) throw blocked();
    const source = join(checkout, name), backup = join(record.attempt, "files", name);
    if (await statIfPresent(source)) continue;
    if (!await statIfPresent(backup) || await fingerprint(backup) !== digest || relative(dirname(source), await realpath(dirname(source)))) throw blocked();
    missing.push(name);
  }
  verify();
  if (await git(checkout, [...gitConfig, "diff", "--cached", "--raw", "-z", commit])) throw blocked();
  if (missing.length) await git(checkout, [...gitConfig, "checkout-index", "--", ...missing]);
  verify();
  await unlink(marker);
}

async function fingerprint(path: string) {
  const info = await lstat(path);
  if (relative(path, await realpath(path)) || info.isSymbolicLink()) throw new UnknownEditorOutput("生成物路径发生重定向，保留现场。");
  if (info.isDirectory()) return "directory:" + info.dev + ":" + info.ino;
  if (!info.isFile() || info.nlink !== 1 || info.size > 16 * 1024 * 1024) throw new UnknownEditorOutput("无法核实生成物，保留现场：" + path);
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

// The Host holds the checkout lease. Never clean by glob, unconditionally reset the index,
// or restore over another writer. Only move recognized output on the checkout's own volume.
export async function archiveTeamOutput(checkout: string, cwd: string, commit: string, archive: string, verify: () => void,
  legacy?: LegacyFolderMeta, keepForStandby = false) {
  verify();
  const marker = join(dirname(checkout), "pending-editor-output.json");
  await resumeMovedFiles(checkout, cwd, commit, marker, verify);
  const inspect = () => inspectEditorOutput(checkout, cwd, commit, true, legacy);
  const rows = await inspect().catch(async error => {
    if (!(error instanceof UnknownEditorOutput) || !error.missingMeta?.endsWith(".asset.meta")) throw error;
    verify();
    await archiveSequenceEditorOutput(cwd, commit, archive, { missingOnly: true });
    verify();
    return inspect();
  });
  const library = relative(checkout, join(cwd, "Library")).replaceAll("\\", "/") + "/";
  const entries = [];
  for (const row of rows) {
    const name = row.slice(3);
    if (name.startsWith(library) || keepForStandby && name === legacy?.name) continue;
    const source = join(checkout, name);
    if (!withinReviewPath(cwd, source)) throw new UnknownEditorOutput("生成物超出当前工程。");
    entries.push({ name, tracked: row.startsWith(" M "), digest: await fingerprint(source) });
  }
  if (!entries.length) return;
  if (withinReviewPath(checkout, archive) || !withinReviewPath(dirname(checkout), archive)) throw new Error("归档目录必须在本验收树的独立数据目录内。");
  await mkdir(archive, { recursive: true });
  if (relative(archive, await realpath(archive))) throw new Error("生成物归档目录不能重定向。");
  const attempt = await mkdtemp(join(archive, "outputs-"));
  await writeFile(join(attempt, "outputs.json"), JSON.stringify({ commit, entries }), { flag: "wx" });
  if (JSON.stringify(await inspect()) !== JSON.stringify(rows)) throw new UnknownEditorOutput("归档之前验收树已变化，保留现场。");
  const tracked = entries.filter(entry => entry.tracked);
  verify();
  if (tracked.length) await writeFile(marker, JSON.stringify({ commit, attempt, tracked }), { flag: "wx" });
  for (const { name, digest } of entries) {
    const source = join(checkout, name), backup = join(attempt, "files", name);
    await mkdir(dirname(backup), { recursive: true });
    if (await fingerprint(source) !== digest) throw new UnknownEditorOutput("归档期间生成物已变化：" + name);
    await rename(source, backup);
    if (await fingerprint(backup) !== digest) throw new UnknownEditorOutput("生成物已变化，已保留归档：" + backup);
  }
  if (tracked.length) {
    verify();
    if (await git(checkout, [...gitConfig, "diff", "--cached", "--raw", "-z", commit])) throw new UnknownEditorOutput("归档期间暂存区已变化。");
    // Without --force, checkout-index refuses to replace a file that reappeared after rename.
    await git(checkout, [...gitConfig, "checkout-index", "--", ...tracked.map(entry => entry.name)]);
    await unlink(marker);
  }
  verify();
  await writeFile(join(attempt, "complete"), commit, { flag: "wx" });
}
