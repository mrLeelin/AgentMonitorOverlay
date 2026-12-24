import { execFileSync } from "node:child_process";
import { realpathSync, readFileSync } from "node:fs";
import { missingPath, readyToRemove } from "./snapshot.js";
import { join } from "node:path";
import { childDirectories, markerDirectories, markerGlob, unityRoots } from "../unityproject/unity-project.js";

/** Managed trees must be detached. Direct worktrees may have a branch. Check the original Editor path in both. */
export function checkoutFree(checkout: string, head: string, editorPath: string, detached = true) {
  return readyToRemove(checkout, head, detached) && !unityEditorPresent(editorPath, true);
}

/** Never assume a single product name or that the registered folder is the actual editor project. */
export function unityEditorPresent(cwd: string, removing: boolean | string[] = false): boolean {
  if (missingPath(cwd)) return false;
  try {
    const root = realpathSync.native(cwd);
    const shallow = [root, ...childDirectories(root).map(dir => join(root, dir))];
    if (shallow.some(editorAt)) return true;
    const nested = Array.isArray(removing) ? removing : removing ? markerDirectories(execFileSync("git", ["ls-files", "-z", "--", markerGlob], { cwd: root, encoding: "utf8", windowsHide: true, timeout: 15000 }).split("\0")) : [];
    return unityRoots(root, false, nested).some(editorAt);
  } catch { return true; } // Incomplete occupancy information is never permission to remove a checkout.
}

function editorAt(cwd: string): boolean {
  if (!missingPath(join(cwd, "Temp", "UnityLockfile"))) return true;
  const instance = join(cwd, "Library", "EditorInstance.json");
  if (missingPath(instance)) return false;
  let pid: unknown;
  try { pid = JSON.parse(readFileSync(instance, "utf8")).process_id; }
  catch { return true; }
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid < 1) return true;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}
