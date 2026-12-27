import { lstat, readdir, readFile, realpath, rm, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { unityVisualFile } from "../../core/unity-test-plan.js";
import { inTurn } from "@amo-studio/protocol";
import type { Store } from "../../store/store.js";
import { hasTeamTaskData } from "../../store/team-data.js";
import { isOrderOwnedTask } from "../../store/work-order-identity.js";
import { orderRetainsEvidence, unityFrameRetentionDays } from "../../store/retention.js";
import { git } from "../repository/git.js";
import { markerGlob, markerDirectories } from "../unityproject/unity-project.js";
import { readyToRemove } from "../checkout/snapshot.js";
import { unityEditorPresent } from "../checkout/occupancy.js";
import { isUnityImage } from "./visual-review.js";
import { verifiedScreenshots } from "./screenshots.js";
import type { UnityReviewRun } from "./shared-review.js";

const day = 86_400_000;
const finished = (run: UnityReviewRun) => run.state === "failed" || run.state === "ready";
const within = (base: string, path: string) => {
  const rel = relative(base, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
};

// Real paths must match every directory component, including on machines using junctions.
async function directory(path: string): Promise<boolean> {
  const stat = await lstat(path).catch(() => null);
  return !!stat?.isDirectory() && !relative(resolve(path), await realpath(path));
}

// Without the platform, an unknown owner is never permission to clean an old order.
function localRun(store: Store, run: UnityReviewRun): boolean {
  if (!run.executionSessionId || !run.workspaceId || run.jobId !== `local-task:${run.taskId}:${run.workspaceId}`) return false;
  const session = store.getSession(run.executionSessionId);
  return session?.taskId === run.taskId && session.workspaceId === run.workspaceId &&
    store.getTask(run.taskId)?.workspaceId === run.workspaceId && !isOrderOwnedTask(store, run.taskId) && !hasTeamTaskData(store, run.taskId);
}

function active(store: Store, run: UnityReviewRun): boolean {
  const task = store.getTask(run.taskId);
  if (task && !task.archivedAt && task.column !== "done") return true;
  if (orderRetainsEvidence(store, run.jobId, run.taskId, task)) return true;
  return store.listSessions({ taskId: run.taskId }).some(s => inTurn(s.status) || s.writer.startsWith("terminal-"));
}

// Do not recursively remove anything reached through a link, or files written more recently than the retention window.
async function expiredTree(dir: string, cutoff: number): Promise<boolean> {
  for (const name of await readdir(dir)) {
    const path = join(dir, name), stat = await lstat(path);
    if (stat.isSymbolicLink()) return false;
    if (stat.isDirectory()) {
      if (!await expiredTree(path, cutoff)) return false;
    } else if (!stat.isFile() || stat.mtimeMs > cutoff) return false;
  }
  return true;
}

export async function expireUnityRun(root: string, run: UnityReviewRun, now: number, days: number, eligible: () => boolean) {
  if (!finished(run) || !/^[a-f0-9]{24}$/.test(run.key) || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(run.id)) return;
  const failed = run.state === "failed";
  const artifact = unityVisualFile(run);
  if (!failed && (!days || !artifact)) return;
  const cutoff = now - (failed ? 7 : days) * day;
  if (typeof run.finishedAt === "number" && run.finishedAt > cutoff) return;
  const dir = join(root, run.key, "runs", run.reusedFrom ? run.id + ".evidence" : run.id);
  if (!await directory(dir)) return;
  const status = join(dir, "status.json"), saved = await lstat(status).catch(() => null);
  if (!saved?.isFile() || Math.max(saved.mtimeMs, run.started ?? 0, run.finishedAt ?? 0) > cutoff) return;
  const state = JSON.parse(await readFile(status, "utf8")) as { state?: string };
  // The runner may have captured a successful recording before Host classified a later checkout error.
  if (state.state !== run.state) return;
  if (failed) {
    // Saved edits are recovery copies, not disposable diagnostics.
    if (await lstat(join(dir, "editor-modified")).catch(() => null)) return;
    if (!await expiredTree(dir, cutoff) || !await directory(dir) || !eligible()) return;
    await rm(dir, { recursive: true, force: false });
    return "expired";
  }
  if (!artifact) return;
  const proof = await lstat(join(dir, artifact)).catch(() => null);
  if (!proof?.isFile() || !proof.size || run.image && !isUnityImage(join(dir, artifact), run.image)) return;
  if (run.visualAudit?.screenshots && (run.image !== "png" || !await verifiedScreenshots(dir, run.visualAudit))) return;
  let count = 0;
  for (const sub of ["frames", "frames-after-gap"]) {
    const frames = join(dir, sub);
    if (!await directory(frames)) continue;
    for (const name of await readdir(frames)) {
      if (!/^frame-\d+\.png$/i.test(name)) continue;
      const file = join(frames, name), stat = await lstat(file);
      if (!stat.isFile() || stat.mtimeMs > cutoff) continue;
      if (count % 64 === 0 && !await directory(frames)) return;
      if (!eligible()) return;
      await unlink(file);
      count++;
    }
  }
  return count;
}

// Only the legacy archive naming convention is owned here. Never remove the shared checkout, prune Git, or force removal.
export async function reclaimUnityArchives(store: Store, root: string, sources: string[], idle: () => boolean) {
  const archives = join(dirname(store.path === ":memory:" ? root : store.path), "plane-unity-archive");
  if (!await directory(archives)) return 0;
  let removed = 0;
  for (const name of await readdir(archives)) {
    if (!/^worktree-before-[a-z0-9-]+-[a-f0-9]{8,40}$/i.test(name)) continue;
    const checkout = join(archives, name);
    if (!await directory(checkout) || !(await lstat(join(checkout, ".git")).catch(() => null))?.isFile()) continue;
    const free = () => idle() && !store.listWorkspaces().some(w => within(checkout, w.path)) &&
      !store.listSessions().some(s => s.cwd && within(checkout, s.cwd) && (!s.archivedAt || inTurn(s.status))) &&
      !unityEditorPresent(checkout);
    if (!free()) continue;
    for (const source of new Set(sources)) {
      const list = await git(source, ["worktree", "list", "--porcelain", "-z"]).catch(() => "");
      const record = list.split("\0\0").slice(1).map(row => row.split("\0")).find(row =>
        row[0]?.startsWith("worktree ") && !relative(checkout, row[0].slice(9)));
      const head = record?.find(line => line.startsWith("HEAD "))?.slice(5);
      if (!head || !record?.includes("detached") || record.some(line => line.startsWith("locked") || line.startsWith("prunable"))) continue;
      const common = async (path: string) => realpath((await git(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim());
      if (relative(await common(source), await common(checkout)) ||
          relative(checkout, (await git(checkout, ["rev-parse", "--show-toplevel"])).trim())) continue;
      const refs = await git(source, ["for-each-ref", "--contains", head, "--format=%(refname)", "refs/heads", "refs/remotes"]);
      if (!refs.trim() || !await directory(checkout) || !free() || !readyToRemove(checkout, head)) break;
      const markers = await git(checkout, ["ls-files", "-z", "--", markerGlob]).catch(() => null);
      if (markers === null) break;
      const nested = markerDirectories(markers.split("\0"));
      if ((await git(checkout, ["rev-parse", "--verify", "HEAD"])).trim() !== head || !free() || unityEditorPresent(checkout, nested)) break;
      await git(source, ["worktree", "remove", "--", checkout], undefined, 180_000);
      removed++;
      break;
    }
  }
  return removed;
}

export async function reclaimUnityStorage(store: Store, root: string, runs: UnityReviewRun[], now: number,
  idle: () => boolean, expired: (run: UnityReviewRun) => void, log: (message: string) => void, includeOrders: boolean) {
  const days = unityFrameRetentionDays(store);
  const owned = (run: UnityReviewRun) => includeOrders || localRun(store, run);
  let failures = 0, frames = 0;
  const busyJobs = new Set(runs.filter(r => !finished(r)).map(r => r.jobId));
  for (const run of runs) {
    if (!idle()) return;
    if (!finished(run) || run.expired || busyJobs.has(run.jobId) || !owned(run) || active(store, run)) continue;
    try {
      const result = await expireUnityRun(root, run, now, days ?? 0, () => idle() && owned(run) && !active(store, run) &&
        (run.state === "failed" || days === unityFrameRetentionDays(store)));
      if (result === "expired") { expired(run); failures++; }
      else frames += result ?? 0;
    } catch (error) { log(`Unity retention skipped ${run.id}: ${String(error)}`); }
  }
  if (!idle()) return;
  // Archived shared checkouts have no per-task ownership. Only a complete installation may reclaim them.
  const removed = includeOrders ? await reclaimUnityArchives(store, root, runs.map(r => r.path), idle) : 0;
  if (failures || frames || removed) log(`Unity retention removed ${failures} failed runs, ${frames} frames, ${removed} archived checkouts.`);
}
