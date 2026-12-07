import { createHash } from "node:crypto";
import { isAbsolute, normalize } from "node:path";
import { inTurn, type Id, type Session, type Workspace } from "@amo-studio/protocol";
import type { Store } from "../../store/store.js";
import type { RefsWorktree } from "../sessions/refs-worktree.js";

export const DIRECT_WORKTREE_PREFIX = "worktrees.created:";

export type DirectCheckout = { checkout: string; directory: string; cwd: string; storage?: RefsWorktree; sparse?: boolean };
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

/** Only the session actually starting in this task's checkout should receive its filesystem instructions. */
export function sparseTaskInstructions(store: Store, taskId: Id | null, cwd?: string): string | undefined {
  if (!taskId || !cwd) return;
  const path = worktreePathKey(cwd);
  const match = recordedWorktrees(store).find(({ record }) => record.sparse && record.kind === "task" && record.taskId === taskId && worktreePathKey(record.cwd) === path);
  if (!match) return;
  return [
    `独立稀疏工作树的任务目录为 ${cwd}。把引用文件在原项目 ${match.record.projectPath} 下的相对路径映射到这个目录中读写。`,
    "用 git rev-parse --show-toplevel 找到当前工作树的仓库根目录。在该根目录用 git ls-tree --name-only HEAD 逐层查找（对子目录使用 HEAD:目录），或用 git grep -n -e '关键词' HEAD -- '目录' 搜索未检出的内容。",
    "在该根目录用 git sparse-checkout add -- '/仓库相对路径' 追加文件或目录，同时补齐适用的 AGENTS.md、Unity 资源与祖先目录对应的 .meta。",
    "在任务目录修改和静态核对。需要 Unity 实测时，将本次改动带入已有 Library 缓存的完整验证工程，核对验证版本再启动 Editor。",
  ].join("\n");
}

export function rememberDirectWorktree(store: Store, checkout: DirectCheckout, workspace: Workspace, taskId: Id | undefined, kind: DirectWorktree["kind"]): void {
  const { cwd, directory, storage } = checkout;
  store.setKv(DIRECT_WORKTREE_PREFIX + worktreeId(checkout.checkout), JSON.stringify({ cwd, directory, storage, checkout: checkout.checkout, ...(checkout.sparse ? { sparse: true } : {}),
    workspaceId: workspace.id, projectPath: workspace.path, projectName: workspace.name, taskId, kind } satisfies DirectWorktree));
}
