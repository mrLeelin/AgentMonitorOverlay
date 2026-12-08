import { createHash } from "node:crypto";
import { isAbsolute, normalize } from "node:path";
import { inTurn, type Id, type Session, type Workspace } from "@amo-studio/protocol";
import type { Store } from "../../store/store.js";
import type { RefsWorktree } from "../sessions/refs-worktree.js";

export const DIRECT_WORKTREE_PREFIX = "worktrees.created:";

const SHARED_WORKTREE_INSTRUCTIONS = [
  "工作树约束：项目读写、构建和验证只使用 AMO 为本会话分配的共享工作树，或用户明确指定的现有共享工作树。",
  "Unity 编译和实测也在共享树进行。先核对工作树路径、检出版本和对应的 Editor 实例。",
  "共享树缺失、不可用、版本不符或无法完成验证时，暂停相关操作，向用户说明卡点并等待确认。不得自行新建或换用 Git worktree、clone、临时 checkout 或 Unity 验证工程，也不得通过复制 Library 另建工程。",
].join("\n");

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

/** Apply the shared-tree rule to every session and add sparse checkout details only for the matching task. */
export function sessionWorktreeInstructions(store: Store, taskId: Id | null, cwd?: string): string {
  if (!taskId || !cwd) return SHARED_WORKTREE_INSTRUCTIONS;
  const path = worktreePathKey(cwd);
  const match = recordedWorktrees(store).find(({ record }) => record.sparse && record.kind === "task" && record.taskId === taskId && worktreePathKey(record.cwd) === path);
  if (!match) return SHARED_WORKTREE_INSTRUCTIONS;
  return [
    SHARED_WORKTREE_INSTRUCTIONS,
    "",
    `独立稀疏工作树的任务目录为 ${cwd}。把引用文件在原项目 ${match.record.projectPath} 下的相对路径映射到这个目录中读写。`,
    "用 git rev-parse --show-toplevel 找到当前工作树的仓库根目录。在该根目录用 git ls-tree --name-only HEAD 逐层查找（对子目录使用 HEAD:目录），或用 git grep -n -e '关键词' HEAD -- '目录' 搜索未检出的内容。",
    "在该根目录用 git sparse-checkout add -- '/仓库相对路径' 追加文件或目录，同时补齐适用的 AGENTS.md、Unity 资源与祖先目录对应的 .meta。",
  ].join("\n");
}

export function rememberDirectWorktree(store: Store, checkout: DirectCheckout, workspace: Workspace, taskId: Id | undefined, kind: DirectWorktree["kind"]): void {
  const { cwd, directory, storage } = checkout;
  store.setKv(DIRECT_WORKTREE_PREFIX + worktreeId(checkout.checkout), JSON.stringify({ cwd, directory, storage, checkout: checkout.checkout, ...(checkout.sparse ? { sparse: true } : {}),
    workspaceId: workspace.id, projectPath: workspace.path, projectName: workspace.name, taskId, kind } satisfies DirectWorktree));
}
