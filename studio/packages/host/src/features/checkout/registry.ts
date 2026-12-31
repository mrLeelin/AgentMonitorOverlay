import { createHash } from "node:crypto";
import { worktreeGuide } from "../../core/verification-guides.js";
import { realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { worktreePathKey } from "../../core/worktree-path.js";
import { inTurn, type Id, type Session, type SparseCheckoutPolicy, type StudioWorktreeKind, type Workspace } from "@amo-studio/protocol";
import { workOrder } from "../../store/work-order.js";
import { readTaskCheckoutMode } from "../../store/task-worktree.js";
import { HostError } from "../../core/shared.js";

// This marker never comes from a serialized task or model tool call.
export const personalBotCheckout = Symbol("personalBotCheckout");
import type { Store } from "../../store/store.js";
import { checkWorktreeMount, type RefsWorktree } from "./refs-worktree.js";

export type ManagedCheckout = { key: Id; taskId: Id; workspaceId: Id; id: Id; cwd: string; location?: string; storage?: RefsWorktree; kind: StudioWorktreeKind; ready: boolean; busy: boolean; sparse?: { pending: boolean; shared: boolean } };

export const DIRECT_WORKTREE_PREFIX = "worktrees.created:";

const ENGINE_WORKTREE_INSTRUCTIONS = [
  "工作树约束：项目读写、构建和验证只使用 AMO 为本会话分配的共享工作树，或用户明确指定的现有共享工作树。",
  "Unity 编译和实测也在共享树进行。先核对工作树路径、检出版本和对应的 Editor 实例。",
  "共享树缺失、不可用、版本不符或无法完成验证时，暂停相关操作，向用户说明卡点并等待确认。不得自行新建或换用 Git worktree、clone、临时 checkout 或 Unity 验证工程，也不得通过复制 Library 另建工程。",
  "在普通本地 Codex 任务中，用户明确要求新建工作树时，用 session_switch_worktree 请 AMO 从用户指定的分支建树，本轮结束后原会话会切过去。用户未明确选择稀疏树或全量树时，先在聊天询问并等待回答，不替用户选择。工具确认安排后，结束本轮，等切换完成再在新工作树中继续。",
].join("\n");

export const SHARED_WORKTREE_INSTRUCTIONS = [
  ENGINE_WORKTREE_INSTRUCTIONS.split("\n")[0],
  "先核对工作树路径、检出版本和正在使用的工具实例。",
  "共享树缺失、不可用、版本不符或无法完成验证时，暂停相关操作，向用户说明卡点并等待确认。不得自行新建或换用 Git worktree、clone、临时 checkout 或验证工程，也不得复制缓存另建工程。",
  ENGINE_WORKTREE_INSTRUCTIONS.split("\n").at(-1),
].join("\n");

/** Managed trees keep their scope in the task plan. Only direct trees own it here. */
export type DirectSparseState = { paths: string[]; policy?: SparseCheckoutPolicy; includeGitmodules?: boolean; pendingPaths?: string[] };
export type DirectCheckout = { checkout: string; directory: string; cwd: string; baseCommit?: string; storage?: RefsWorktree; sparse?: boolean; sparseState?: DirectSparseState; scopeGuard?: boolean };
export type DirectWorktree = DirectCheckout & { workspaceId: Id; projectPath: string; projectName: string; taskId?: Id; releasedAt?: string; rollbackBlocked?: true; kind: "task" | "fork" | "lead" | "plane" };

export { worktreePathKey };

export function worktreeId(path: string): Id {
  return createHash("sha256").update(worktreePathKey(path)).digest("hex");
}

function parseRegistration(value: string) {
  try {
    const record = JSON.parse(value) as DirectWorktree;
    if (record && [record.checkout, record.directory, record.cwd].every(path => typeof path === "string" && isAbsolute(path))) return record;
  } catch { /* A corrupt registration cannot grant access to a checkout. */ }
}

export function recordedWorktrees(store: Store): { key: string; record: DirectWorktree }[] {
  return store.listKv(DIRECT_WORKTREE_PREFIX).flatMap(({ key, value }) => {
    const record = parseRegistration(value);
    return record ? [{ key, record }] : [];
  });
}

export function recordedWorktreeById(store: Store, id: Id) {
  const key = DIRECT_WORKTREE_PREFIX + id;
  const value = store.getKv(key)?.value;
  const record = value && parseRegistration(value);
  if (record && worktreeId(record.checkout) === id) return { key, record };
}

/** A rejected launch can still leave a useful checkout. Keep its registration and surface the path
 * to the caller if another writer, a submodule or a changed branch prevents a safe rollback. */
export async function rollbackDirectCheckout(store: Store, tree: DirectCheckout & { remove(): Promise<void> }, cause: unknown) {
  const id = worktreeId(tree.checkout);
  try {
    await tree.remove();
  } catch (cleanup) {
    const prior = recordedWorktreeById(store, id);
    if (prior) store.setKv(prior.key, JSON.stringify({ ...prior.record, rollbackBlocked: true }));
    const reason = cause instanceof Error ? cause.message : String(cause);
    const note = cleanup instanceof HostError ? cleanup.message : "无法安全清理，请核对保留目录。";
    return new HostError("conflict", `${reason}\n${note}${note.includes(tree.checkout) ? "" : " " + tree.checkout}`);
  }
  store.deleteKv(DIRECT_WORKTREE_PREFIX + id);
  return cause;
}

/** Called on every tool discovery. Do not deserialize every project's file groups to identify one session. */
export function recordedWorktreeAt(store: Store, cwd: string) {
  if (!isAbsolute(cwd)) return;
  const expected = worktreePathKey(cwd);
  const find = (path: string) => {
    for (let parent = path; ; parent = dirname(parent)) {
      const entry = recordedWorktreeById(store, worktreeId(parent));
      if (entry && worktreePathKey(entry.record.cwd) === expected) return entry;
      if (dirname(parent) === parent) return;
    }
  };
  const direct = find(cwd);
  if (direct || !/-amo-checkout-[a-f0-9-]{36}[\\/]worktree(?:[\\/]|$)/i.test(cwd)) return direct;
  // ReFS uses the physical checkout as the key. The assigned junction must still match exactly.
  try {
    const entry = find(realpathSync.native(cwd));
    if (entry?.record.storage) return entry;
  } catch { /* A missing junction cannot grant access. */ }
}

// Shell restrictions follow the actual directory. A ReFS checkout is indexed by its physical
// root while the assigned project can be a subdirectory reached through a junction. Keep tool
// discovery above exact: running a command below the project must not confer checkout ownership.
export function shellWorktree(store: Store, cwd?: string): DirectWorktree | undefined {
  if (!cwd || !isAbsolute(cwd)) return;
  const physical = (path: string) => {
    // The caller may be checking a command before its working subdirectory has been created.
    for (let dir = path; ; dir = dirname(dir)) {
      try { return resolve(realpathSync.native(dir), relative(dir, path)); }
      catch { if (dirname(dir) === dir) return resolve(path); }
    }
  };
  const inside = (root: string, path: string) => {
    const part = relative(root, path);
    return !isAbsolute(part) && part !== ".." && !part.startsWith(".." + sep);
  };
  const actual = physical(cwd);
  for (const start of new Set([actual, cwd])) {
    for (let dir = start; ; dir = dirname(dir)) {
      const record = recordedWorktreeById(store, worktreeId(dir))?.record;
      if (record) {
        const checkout = physical(record.checkout), project = physical(record.cwd);
        if (!inside(checkout, project) || !inside(project, actual)) return;
        return { ...record, checkout, cwd: project };
      }
      if (dirname(dir) === dir) break;
    }
  }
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
  checkWorktreeMount(candidates[0]?.record.storage, false, candidates[0]?.record.directory);
  const cwd = candidates[0]?.record.cwd;
  if (!cwd || !statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new HostError("conflict", "原执行会话的独立工作树不可用，请先恢复原目录。");
  return cwd;
}

export function checkDirectMount(store: Store, cwd: string, known?: DirectWorktree) {
  // The registry key is the physical checkout, while a resumed session sees the repository-side junction.
  if (!known && !/-amo-checkout-[a-f0-9-]{36}[\\/]worktree(?:[\\/]|$)/i.test(cwd)) return;
  const record = known ?? recordedWorktrees(store).find(({ record }) => record.storage && !relative(record.cwd, cwd))?.record;
  if (!record?.storage) return;
  checkWorktreeMount(record.storage, false, record.directory);
  try {
    const resolved = realpathSync.native(cwd);
    const within = relative(record.checkout, resolved);
    if (!isAbsolute(within) && within !== ".." && !within.startsWith(".." + sep) && statSync(resolved).isDirectory()) return;
  } catch { /* Preserve the original binding. */ }
  throw new HostError("conflict", "原 ReFS 工作树不可用或已重定向，请恢复原卷和工作目录。");
}

export function sessionUsesWorktree(store: Store, session: Session): boolean {
  return !session.archivedAt || inTurn(session.status) || session.writer === "terminal-handoff" || session.writer === "terminal-shared" ||
    session.goal?.status === "active" || !!store.findItems(session.id, "background", { state: "running" }, { limit: 1 }).length;
}

const sparseRule = (intro: string, verification: string) => [
  "工作树约束：当前目录是稀疏开发树，只在这里按需读写项目文件和做静态检查。" + intro,
  "禁止在稀疏树检出整个 Unity 工程或整个 Assets、关闭稀疏检出、启动 Unity Editor 或批处理、复制 Library 或插件补工程。不得自行新建或换用工作树、克隆、临时工程，不能改用原工程。缺文件先查 Git，禁止把补齐整个工程作为验证选项。",
  verification, SHARED_WORKTREE_INSTRUCTIONS.split("\n").at(-1),
].join("\n");
// Persisted prompts predate the foreground preference and explicit local snapshot list.
const LEGACY_SPARSE_RULE = sparseRule("Unity 编译和实测由 Studio 在另一棵共享全量验收树排队运行。",
  "验证前核对任务、候选提交和共享树状态。缺测试、暂未提交或验收树不可用时，只暂停相应验证，报告原因并继续可独立完成的开发。不得擅自提交。");
export const SPARSE_RULE = sparseRule("后台 Unity 编译和实测由 Studio 在另一棵共享全量验收树排队运行。",
  "验证前核对插件设置、任务、候选版本和共享树状态。稀疏树不能借用原工程 Editor，前台无法核实本版时只由本机用户决定是否本次改用后台。缺用例或环境受限时保留未验证项，继续可独立完成的开发，不得擅自提交。");
export const PLAIN_SPARSE_RULE = [
  "工作树约束：当前目录是稀疏开发树，只在这里按需读写、构建和验证。不得关闭稀疏检出或切到其他工作树。缺文件先查 Git，只追加本次需要的路径。",
  ...SHARED_WORKTREE_INSTRUCTIONS.split("\n").slice(1),
].join("\n");
const LEGACY_LOCAL_VERIFICATION = "普通任务由本地执行主会话调用 team_unity_verification(action=status)，核对 blocked 和 dirtyPaths。用 action=plan 按 checks 规划验证。无 Unity 依赖的纯逻辑可用 logic 指定已审查的相对源码和静态方法用例，在分配目录独立运行返回的 PowerShell，仅作预检。执行树干净后用 status 返回的完整 commit 调 action=start。mode=compile 只编译，省略 method。mode=test 运行 PlayMode 测试，独立用例在 additionalTests 合批。mode=visual 还须输出逐项断言和序列帧。后两者 method 填 UnityTests.PlayMode.命名空间.类.方法。用 status 和 log 核对结果。子会话交回主会话验证。";
const LOCAL_VERIFICATION = "普通任务由本地执行主会话调用 team_unity_verification(action=status)，核对 acceptance、blocked、dirtyPaths 和完整 commit。用 action=plan 按 checks 规划，action=precheck 离线预检。无 Unity 依赖且无副作用的逻辑可在原分配目录独立运行 logic 返回的脚本。在 plan、precheck 或 start 用 snapshotPaths 只列本轮所需的未提交文件（Git 根相对路径），其他文件沿用 HEAD，禁止为通过而加入别人的改动。迁移资源时列出新旧路径，已跟踪的 .meta 变更须单列。预检方法时传 method 和对应的 editModeFile 或 playModeFile，忽略目录内的本机用例不能当成已在隔离树运行。临时快照仅供本任务。action=start 填 status 中对应的完整提交，mode=compile 仅编译，mode=editmode 跑已有 EditMode，mode=test 跑 PlayMode，mode=visual 核对逐项断言和本版 PNG 或 GIF。测试 method 填命名空间.类.方法，独立用例可在 additionalTests 合批。沿用 runId 用 status 和 log 核对版本与证据。子会话交回主会话验证。";
const PREVIOUS_LOCAL_VERIFICATION = LOCAL_VERIFICATION.replace("在 plan、precheck 或 start 用 snapshotPaths 只列本轮所需的未提交文件（Git 根相对路径），其他文件沿用 HEAD，禁止为通过而加入别人的改动。迁移资源时列出新旧路径，已跟踪的 .meta 变更须单列。预检方法时传 method 和对应的 editModeFile 或 playModeFile，忽略目录内的本机用例不能当成已在隔离树运行。", "未提交时在 precheck 或 start 附 snapshotPaths，列出本任务全部改动的 Git 根相对路径，不能用旧提交代测。");
const LEGACY_MANAGED_VERIFICATION = "工单共享稀疏树按 execution.sparsePaths 声明所需文件，执行卡用 task_worktree_add_paths 按需追加。共享 Unity 验收由工单主控安排，保留工单的实测断言，用本版截图或 GIF 核对画面。";
const MANAGED_VERIFICATION = "共享 Unity 验收由工单主控安排，保留工单的实测断言，用本版截图或 GIF 核对画面。";
const SPARSE_TOOLS = "用 task_worktree_search 查当前提交中的跟踪文件，另查本地改动。用 task_worktree_preview 查看文件组和预计新增范围。";
const SPARSE_ADD = "用 task_worktree_add_paths 按项目相对路径或文件组追加，不手改稀疏规则。检出文件不增加写权限。";
const SPARSE_DISPATCH = "派卡用 requiredPaths 声明所需文件，沿用已分配的树。";
export const SPARSE_PEER_RULE = "工作树约束：这是同卡只读核查。只在分配的稀疏树中读取和搜索，需要补文件时把路径交给执行负责人。";

// The rule as sessions before 2026-12-08's session_switch_worktree line were given it: a switch must still find and
// replace it in their stored prompt instead of adding a second copy.
const LEGACY_WORKTREE_INSTRUCTIONS = SHARED_WORKTREE_INSTRUCTIONS.split("\n").slice(0, 3).join("\n");
const WORKTREE_DETAIL = /\n\n(?:当前会话的独立工作树目录为 [^\n]*|独立稀疏工作树的任务目录为 [^\n]*(?:\n用 git rev-parse [^\n]*\n在该根目录用 git sparse-checkout add [^\n]*)?)/g;

/** A stored prompt with its worktree rule (current or legacy, with any checkout details) replaced by `instructions`. */
export function replaceWorktreeInstructions(prompt: string | undefined, instructions: string): string {
  if (!prompt) return instructions;
  let rest = prompt.replace(WORKTREE_DETAIL, "");
  for (const line of [LOCAL_VERIFICATION, PREVIOUS_LOCAL_VERIFICATION, LEGACY_LOCAL_VERIFICATION, LEGACY_MANAGED_VERIFICATION, MANAGED_VERIFICATION, SPARSE_TOOLS, SPARSE_ADD, SPARSE_DISPATCH]) rest = rest.replace("\n" + line, "");
  for (const rule of [SPARSE_RULE, LEGACY_SPARSE_RULE, PLAIN_SPARSE_RULE, SPARSE_PEER_RULE, SHARED_WORKTREE_INSTRUCTIONS, ENGINE_WORKTREE_INSTRUCTIONS, LEGACY_WORKTREE_INSTRUCTIONS, ENGINE_WORKTREE_INSTRUCTIONS.split("\n").slice(0, 3).join("\n")]) {
    if (rest.includes(rule)) return rest.replace(rule, instructions);
  }
  return `${rest}\n\n${instructions}`;
}

/** Keep sparse development and shared verification distinct, including when resuming a pre-split thread. */
export function sessionWorktreeInstructions(store: Store, taskId: Id | null, cwd?: string, managedPeer = false): string {
  const task = taskId ? store.getTask(taskId) : undefined;
  const engineProject = worktreeGuide(store, "unity-editor");
  const shared = (project?: string) => project && engineProject?.(project, task) ? ENGINE_WORKTREE_INSTRUCTIONS : SHARED_WORKTREE_INSTRUCTIONS;
  if (!cwd) return shared(cwd);
  const managedUnity = taskId && engineProject && workOrder(store, taskId)?.sharedVerification;
  const mode = taskId && readTaskCheckoutMode(store, taskId);
  if (managedUnity && mode === "full") return SHARED_WORKTREE_INSTRUCTIONS + "\n" + MANAGED_VERIFICATION;
  if (managedUnity || mode === "sparse") {
    if (managedPeer) return SPARSE_PEER_RULE + "\n" + SPARSE_TOOLS;
    return [managedUnity ? SPARSE_RULE : PLAIN_SPARSE_RULE, SPARSE_TOOLS, task?.lead ? SPARSE_DISPATCH : SPARSE_ADD, ...(managedUnity ? [MANAGED_VERIFICATION] : [])].join("\n");
  }
  const path = worktreePathKey(cwd);
  const match = recordedWorktrees(store).find(({ record }) => (record.kind === "task" || record.kind === "fork") && (record.taskId ?? null) === taskId && worktreePathKey(record.cwd) === path);
  if (!match) return shared(cwd);
  const engine = engineProject?.(match.record.projectPath, task);
  if (!match.record.sparse) return `${shared(match.record.projectPath)}\n\n当前会话的独立工作树目录为 ${cwd}，后续项目操作使用这个目录。`;
  if (managedPeer) return SPARSE_PEER_RULE + "\n" + SPARSE_TOOLS;
  return [
    ...(engine ? [SPARSE_RULE, LOCAL_VERIFICATION] : [PLAIN_SPARSE_RULE]),
    "",
    `独立稀疏工作树的任务目录为 ${cwd}。把引用文件在原项目 ${match.record.projectPath} 下的相对路径映射到这个目录中读写。`,
    SPARSE_TOOLS,
    SPARSE_ADD,
  ].join("\n");
}

export function rememberDirectWorktree(store: Store, checkout: DirectCheckout, workspace: Workspace, taskId: Id | undefined, kind: DirectWorktree["kind"]): void {
  const { cwd, directory, storage, baseCommit } = checkout;
  store.setKv(DIRECT_WORKTREE_PREFIX + worktreeId(checkout.checkout), JSON.stringify({ cwd, directory, storage, baseCommit, checkout: checkout.checkout, ...(checkout.sparse ? { sparse: true, sparseState: checkout.sparseState, ...(checkout.scopeGuard && { scopeGuard: true }) } : {}),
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
