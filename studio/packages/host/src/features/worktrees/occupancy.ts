import { execFileSync } from "node:child_process";
import { lstatSync, realpathSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { childDirectories, markerDirectories, markerGlob, unityRoots } from "../unity/editmode/unity-project.js";

function missingPath(path: string): boolean {
  try { lstatSync(path); return false; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return true; throw error; }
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
