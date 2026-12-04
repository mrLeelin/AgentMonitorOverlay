import { createHash } from "node:crypto";
import { isAbsolute, normalize } from "node:path";
import { inTurn, type Id, type Session, type Workspace } from "@amo-studio/protocol";
import type { Store } from "../../store/store.js";
import type { RefsWorktree } from "../sessions/refs-worktree.js";

export const DIRECT_WORKTREE_PREFIX = "worktrees.created:";

export type DirectCheckout = { checkout: string; directory: string; cwd: string; storage?: RefsWorktree };
export type DirectWorktree = DirectCheckout & { workspaceId: Id; projectPath: string; projectName: string; taskId?: Id; releasedAt?: string; kind: "task" | "fork" | "lead" | "plane" };

export function worktreePathKey(path: string): string {
  const native = normalize(path);
  return process.platform === "win32" ? native.toLowerCase() : native;
}

export function worktreeId(path: string): Id {
  return createHash("sha256").update(worktreePathKey(path)).digest("hex");
}

export function recordedWorktrees(store: Store): { key: string; record: DirectWorktree }[] {
  return store.listKv(DIRECT_WORKTREE_PREFIX).flatMap(({ key, value }) => {
    try {
      const record = JSON.parse(value) as DirectWorktree;
      return record && [record.checkout, record.directory, record.cwd].every((path) => typeof path === "string" && isAbsolute(path)) ? [{ key, record }] : [];
    } catch { return []; }
  });
}

export function sessionUsesWorktree(store: Store, session: Session): boolean {
  return !session.archivedAt || inTurn(session.status) || session.writer === "terminal-handoff" || session.writer === "terminal-shared" ||
    session.goal?.status === "active" || !!store.findItems(session.id, "background", { state: "running" }, { limit: 1 }).length;
}

export function rememberDirectWorktree(store: Store, checkout: DirectCheckout, workspace: Workspace, taskId: Id | undefined, kind: DirectWorktree["kind"]): void {
  const { cwd, directory, storage } = checkout;
  store.setKv(DIRECT_WORKTREE_PREFIX + worktreeId(checkout.checkout), JSON.stringify({ cwd, directory, storage, checkout: checkout.checkout,
    workspaceId: workspace.id, projectPath: workspace.path, projectName: workspace.name, taskId, kind } satisfies DirectWorktree));
}
