import { existsSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { recordedFileEdits, type Task, type TaskAcceptanceCheck } from "@amo-studio/protocol";
import { taskOwnership } from "../../store/task-ownership.js";
import { taskResults } from "../../store/task-results.js";
import type { Store } from "../../store/store.js";

// Collect the scope at submission. A later assignment, edit or report cannot shrink it.
export function taskTestPaths(store: Store, task: Task, cwd: string, checks: TaskAcceptanceCheck[], links: string, prerequisites: string[]) {
  const paths = new Set(taskOwnership(store, task.id)?.ownedPaths);
  const project = store.getWorkspace(task.workspaceId)?.path;
  const add = (value: string, link = false) => {
    const path = relative(cwd, resolve(cwd, value)).replaceAll("\\", "/");
    if (!path || isAbsolute(path) || /[\0:*?]/.test(path) || path.split("/").some(p => p === ".." || /^\.git$/i.test(p) || /[ .]$/.test(p))) return;
    // Code snippets can resemble filenames. Only the edit journal can attest to a deletion.
    if (!link || existsSync(resolve(cwd, path))) paths.add(path);
  };
  for (const row of checks) for (const path of row.testEvidence?.paths ?? []) paths.add(path);
  for (const session of store.sessionsForTasks([task.id])) {
    if (session.runtime === "remote" || session.workspaceId !== task.workspaceId || (session.cwd ?? project) !== cwd) continue;
    for (const item of store.listEditItems(session.id, false)) for (const file of recordedFileEdits(item)) add(file.path);
  }
  for (const match of links.matchAll(/\[[^\]\r\n]*\]\(([^)\r\n]+)\)|`([^`\r\n]+)`/gu)) {
    try {
      const path = decodeURIComponent((match[1] ?? match[2]!).replace(/^<|>$/g, "").split(/[?#]/)[0]!).replace(/^file:\/\/\/(?=[a-z]:)/iu, "").replace(/^\/(?=[a-z]:[\\/])/iu, "");
      if (match[2] && /\s/.test(path)) continue; // Do not interpret a quoted shell command as a file.
      if (!/^[a-z]+:\/\//i.test(path) && /\.[\w-]+$/.test(path)) add(path, true);
    } catch { /* An invalid URI is not a local evidence link. */ }
  }
  // Read-only verification can depend on an implementation in the same checkout. Only
  // inherit the Host's recorded prerequisites, never arbitrary result IDs from the model.
  if (prerequisites.length) for (const prior of store.listTasks()) {
    if (prior.workspaceId !== task.workspaceId || prior.id === task.id) continue;
    const result = taskResults(store, prior.id).at(-1);
    if (!result || result.state !== "accepted" || !prerequisites.includes(result.id) ||
        (result.worktrees?.find(tree => tree.taskId === prior.id)?.cwd ?? project) !== cwd) continue;
    for (const path of taskOwnership(store, prior.id)?.ownedPaths ?? []) paths.add(path);
    for (const row of result.acceptanceChecks ?? []) for (const pin of row.testEvidence?.source?.scope ?? []) paths.add(pin.path);
  }
  return [...paths].sort();
}
