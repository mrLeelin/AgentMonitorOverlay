import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { isAbsolute, normalize, sep } from "node:path";
import { inTurn, type Id, type Session, type Workspace } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import type { Store } from "../../store/store.js";
import type { RefsWorktree } from "../sessions/refs-worktree.js";

export const DIRECT_WORKTREE_PREFIX = "worktrees.created:";

export const SHARED_WORKTREE_INSTRUCTIONS = [
  "工作树约束：项目读写、构建和验证只使用 AMO 为本会话分配的共享工作树，或用户明确指定的现有共享工作树。",
  "Unity 编译和实测也在共享树进行。先核对工作树路径、检出版本和对应的 Editor 实例。",
  "共享树缺失、不可用、版本不符或无法完成验证时，暂停相关操作，向用户说明卡点并等待确认。不得自行新建或换用 Git worktree、clone、临时 checkout 或 Unity 验证工程，也不得通过复制 Library 另建工程。",
  "在普通本地 Codex 任务中，用户明确要求新建工作树时，用 session_switch_worktree 请 AMO 从用户指定的分支建树，本轮结束后原会话会切过去。用户未明确选择稀疏树或全量树时，先在聊天询问并等待回答，不替用户选择。工具确认安排后，结束本轮，等切换完成再在新工作树中继续。",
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

/** A task checkout follows its main sessions across holder changes. An in-place session switch also uses a "fork"
 * registration, so only follow one when a root session actually worked there. Never pick a child fork by task id. */
export function directTaskCwd(store: Store, taskId: Id, workspace: Workspace, sessions: readonly Session[]): string | undefined {
  const roots = sessions.filter((s) => s.taskId === taskId && s.workspaceId === workspace.id && s.kind === "main" && !s.parentId);
  const paths = new Set(roots.flatMap((s) => s.cwd ? [worktreePathKey(s.cwd)] : []));
  paths.delete(worktreePathKey(workspace.path));
  if (roots.length && !paths.size) return;
  const matches = recordedWorktrees(store).filter(({ record }) => record.taskId === taskId && record.workspaceId === workspace.id &&
    (roots.length ? (record.kind === "task" || record.kind === "fork") && paths.has(worktreePathKey(record.cwd)) : record.kind === "task"));
  if (!roots.length && !matches.length) return;
  const owned = matches.filter(({ record }) => record.kind === "task");
  const candidates = owned.length ? owned : matches;
  if (candidates.length > 1) throw new HostError("conflict", "这张卡有多个独立工作树，无法确定要接续的目录，请先核对原会话。");
  const cwd = candidates[0]?.record.cwd;
  if (!cwd || !statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new HostError("conflict", "原执行会话的独立工作树不可用，请先恢复原目录。");
  return cwd;
}

export function sessionUsesWorktree(store: Store, session: Session): boolean {
  return !session.archivedAt || inTurn(session.status) || session.writer === "terminal-handoff" || session.writer === "terminal-shared" ||
    session.goal?.status === "active" || !!store.findItems(session.id, "background", { state: "running" }, { limit: 1 }).length;
}

// The rule as sessions before 2026-12-08's session_switch_worktree line were given it: a switch must still find and
// replace it in their stored prompt instead of adding a second copy.
const LEGACY_WORKTREE_INSTRUCTIONS = SHARED_WORKTREE_INSTRUCTIONS.split("\n").slice(0, 3).join("\n");
const WORKTREE_DETAIL = /\n\n(?:当前会话的独立工作树目录为 [^\n]*|独立稀疏工作树的任务目录为 [^\n]*\n用 git rev-parse [^\n]*\n在该根目录用 git sparse-checkout add [^\n]*)/g;

/** A stored prompt with its worktree rule (current or legacy, with any checkout details) replaced by `instructions`. */
export function replaceWorktreeInstructions(prompt: string | undefined, instructions: string): string {
  if (!prompt) return instructions;
  const rest = prompt.replace(WORKTREE_DETAIL, "");
  for (const rule of [SHARED_WORKTREE_INSTRUCTIONS, LEGACY_WORKTREE_INSTRUCTIONS]) {
    if (rest.includes(rule)) return rest.replace(rule, instructions);
  }
  return `${rest}\n\n${instructions}`;
}

/** Apply the shared-tree rule to every session and add checkout details only for the matching task. */
export function sessionWorktreeInstructions(store: Store, taskId: Id | null, cwd?: string): string {
  if (!taskId || !cwd) return SHARED_WORKTREE_INSTRUCTIONS;
  const path = worktreePathKey(cwd);
  const match = recordedWorktrees(store).find(({ record }) => (record.kind === "task" || record.kind === "fork") && record.taskId === taskId && worktreePathKey(record.cwd) === path);
  if (!match) return SHARED_WORKTREE_INSTRUCTIONS;
  if (!match.record.sparse) return `${SHARED_WORKTREE_INSTRUCTIONS}\n\n当前会话的独立工作树目录为 ${cwd}，后续项目操作使用这个目录。`;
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

/**
 * A session switched out of the recorded tree at `cwd` (session_switch_worktree): note when it was released unless
 * another session still works in it. The tree itself stays for the person or the cleanup rules (设置 → 工作树).
 */
export function releaseDirectWorktree(store: Store, cwd: string, sessionId: Id): void {
  const inside = (root: string, path: string) => { const r = worktreePathKey(root), p = worktreePathKey(path); return p === r || p.startsWith(r.endsWith(sep) ? r : r + sep); };
  const found = recordedWorktrees(store).find(({ record }) => inside(record.checkout, cwd));
  if (!found) return;
  const others = store.listSessions().some((s) => s.id !== sessionId && s.cwd && s.runtime !== "remote" && inside(found.record.checkout, s.cwd) && sessionUsesWorktree(store, s));
  if (!others) store.setKv(found.key, JSON.stringify({ ...found.record, releasedAt: new Date().toISOString() }));
}
