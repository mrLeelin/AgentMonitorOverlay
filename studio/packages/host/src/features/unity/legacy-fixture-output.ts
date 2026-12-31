import { lstat, readFile, realpath } from "node:fs/promises";
import { join, relative } from "node:path";
import { git } from "../repository/git.js";
import { gitConfig } from "../repository/review-repository.js";
import { fixturePolicy } from "../unityproject/fixture-policy.js";
import type { UnityReviewRun } from "./shared-review.js";

export type LegacyFolderMeta = { commit: string; name: string; contents: string };

async function readOrdinary(file: string, limit: number) {
  const info = await lstat(file);
  if (!info.isFile() || info.nlink !== 1 || info.size > limit || relative(file, await realpath(file))) throw new Error("无法核对旧版验收记录。");
  return readFile(file, "utf8");
}

// Before fixture preflight existed, a private folder could be imported without its own
// meta. Only the original import receipt can identify that exact GUID. This proof is
// for idle standby and archiving the old tree, never for running or approving a test.
export async function legacyFolderMeta(checkout: string, cwd: string, commit: string, run: UnityReviewRun, evidence: string): Promise<LegacyFolderMeta | undefined> {
  if (run.fixtureChecked || run.state !== "failed" || run.requestSource !== "team" || !run.automated ||
      run.executionSessionId || run.snapshot || run.reusedFrom || run.canceled || run.interrupted || run.invalidatedAt ||
      !run.project || relative(cwd, run.project) || run.commit !== commit || !run.base || !run.unityTestSource ||
      !run.method?.startsWith("UnityTests.PlayMode.") || !run.report?.pid || !run.report.released ||
      !run.started || !run.finishedAt || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(run.base)) return;
  try {
    const directory = relative(checkout, cwd).replaceAll("\\", "/");
    if (directory !== (run.unityDirectory ?? "")) return;
    const prefix = directory ? directory + "/" : "";
    const source = run.unityTestSource;
    const folder = fixturePolicy(checkout, run.base, directory).fixturePaths.find(dir =>
      dir.startsWith(prefix + "Assets/") && source.startsWith(dir + "/"));
    if (!folder) return;
    const name = folder + ".meta", file = join(checkout, name);
    const info = await lstat(file);
    if (!(info.birthtimeMs >= run.started && info.birthtimeMs <= run.finishedAt && info.mtimeMs >= run.started && info.mtimeMs <= run.finishedAt)) return;
    const contents = await readOrdinary(file, 512);
    const guid = /^fileFormatVersion: 2\nguid: ([a-f0-9]{32})\nfolderAsset: yes\nDefaultImporter:\n  externalObjects: \{\}\n  userData: ?\n  assetBundleName: ?\n  assetBundleVariant: ?\n?$/.exec(contents.replace(/\r\n/g, "\n"))?.[1];
    if (!guid || /^0+$/.test(guid)) return;
    const ls = (ref: string, ...names: string[]) => git(checkout, [...gitConfig, "ls-tree", "-z", ref, "--", ...names]);
    if (await ls(run.base, folder, name) || await ls(commit, name) ||
        !(await ls(commit, source)).startsWith("100644 blob ")) return;
    const receipt = async (file: string) => JSON.parse(await readOrdinary(join(evidence, file), 64 * 1024));
    const [launch, owner, status] = await Promise.all(["launch.json", "owner.json", "status.json"].map(receipt));
    if (owner.hostRunId !== run.id || launch.runId !== run.id || launch.commit !== commit || launch.automated !== true || launch.teamCheckout ||
        launch.method !== run.method || relative(launch.cwd, cwd) || status.report?.pid !== run.report.pid) return;
    const log = await readOrdinary(join(evidence, "editor.log"), 32 * 1024 * 1024);
    const start = "Start importing " + folder.slice(prefix.length) + " using Guid(";
    const imports = log.split(/\r?\n/).filter(line => line.startsWith(start));
    if (!imports.length || !imports.every(line => line.startsWith(start + guid + ") (DefaultImporter) -> (artifact id: "))) return;
    return { commit, name, contents };
  } catch { return; } // Missing or stale evidence keeps the original unknown-file refusal.
}
