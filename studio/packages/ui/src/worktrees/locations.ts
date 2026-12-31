import { useEffect, useState } from "react";
import type { TaskWorktreeEvidence } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";

type Tree = Pick<TaskWorktreeEvidence, "cwd" | "sessionId" | "workspaceId">;
export type WorktreeLocations = ReadonlyMap<string, string>;
const empty: WorktreeLocations = new Map();
const windowsPath = (path: string) => path.replaceAll("/", "\\").replace(/\\+$/, "");
export const worktreeKey = (path: string) => windowsPath(path).toLowerCase();
const checkout = /^[a-z]:\\(?:[^\\]+\\)*([^\\]+-amo-checkout-[0-9a-f-]{36}\\worktree)(\\.*)?$/i;

// Git reports the checkout root. A project inside it keeps its subdirectory. Never attach an old
// submission to the current directory of a session that has since switched checkouts.
export function physicalWorktreePath(cwd: string, root?: string): string | undefined {
  const entry = checkout.exec(windowsPath(cwd));
  const actual = root && checkout.exec(windowsPath(root));
  if (!entry || !actual || actual[2] || entry[1]!.toLowerCase() !== actual[1]!.toLowerCase()) return;
  if (entry[2]?.split("\\").some(part => part === "." || part === "..")) return;
  const path = actual[0] + (entry[2] ?? "");
  return worktreeKey(cwd) === worktreeKey(path) ? undefined : path;
}

// The report and the code tab mount together. Share their in-flight queries, but recheck on reopen.
const pending = new WeakMap<HostLink, Map<string, Promise<string | undefined>>>();
function gitRoot(link: HostLink, id: string, session: string) {
  const queries = pending.get(link) ?? new Map<string, Promise<string | undefined>>();
  pending.set(link, queries);
  const key = JSON.stringify([id, session]);
  let request = queries.get(key);
  if (!request) {
    request = call(link, "GET /api/workspaces/:id/git/status", { id }, undefined, { worktree: session })
      .then(status => status.repo ? status.root : undefined, () => undefined).finally(() => queries.delete(key));
    queries.set(key, request);
  }
  return request;
}

export async function readWorktreeLocations(link: HostLink, workspace: string | null, trees: readonly Tree[]): Promise<WorktreeLocations> {
  const paths = new Map<string, string>();
  await Promise.all(trees.map(async tree => {
    const id = tree.workspaceId ?? workspace;
    if (!id || !tree.sessionId || !checkout.test(windowsPath(tree.cwd))) return;
    const path = physicalWorktreePath(tree.cwd, await gitRoot(link, id, tree.sessionId));
    if (path) paths.set(worktreeKey(tree.cwd), path);
  }));
  return paths;
}

export function useWorktreeLocations(link: HostLink, workspace: string | null, trees?: readonly Tree[]): WorktreeLocations {
  const [found, setFound] = useState<{ key: string; paths: WorktreeLocations }>();
  const key = JSON.stringify([link.url, workspace, trees?.map(t => [t.workspaceId, t.sessionId, t.cwd])]);
  useEffect(() => {
    if (!link.url || !trees?.length) return;
    let live = true;
    void readWorktreeLocations(link, workspace, trees).then(paths => { if (live) setFound({ key, paths }); });
    return () => { live = false; };
  }, [link, key]);
  return found?.key === key ? found.paths : empty;
}

export function worktreeTitle(entry: string, path: string): string {
  return entry === path ? path : "实际位置 " + path + "\n目录入口 " + entry;
}
