import { readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Id, Session } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import type { Store } from "../../store/store.js";
import { sparseGit } from "./sparse-git.js";
import { checkDirectMount, DIRECT_WORKTREE_PREFIX, recordedWorktreeAt, worktreeId, worktreePathKey, type DirectSparseState, type DirectWorktree } from "./registry.js";
import { trackSparseOperation } from "./sparse-operations.js";
import { assertSparseCoverage } from "./sparse-coverage.js";
import { setSparsePaths } from "./sparse.js";
import { mergeSparsePaths } from "./sparse-input.js";

// Direct tasks and session forks can share a task id but point at different checkouts.
// Bind tools to the caller's actual directory, never to the newest tree of the task.
export function directSparseTree(store: Store, session: Session) {
  if (!session.cwd) return;
  const entry = recordedWorktreeAt(store, session.cwd);
  const record = entry?.record;
  if (record?.sparse && (record.kind === "task" || record.kind === "fork")
    && (record.taskId ?? null) === session.taskId && record.workspaceId === session.workspaceId) return entry;
}

const changed = () => new HostError("conflict", "工作树或所属项目已变化，请核对会话的执行目录。");

/** Only gates work and delivery. Search, preview and repair must remain reachable after an interrupted checkout. */
export function assertDirectSparseReady(store: Store, cwd?: string, taskId?: Id) {
  if (!cwd) return;
  const record = recordedWorktreeAt(store, cwd)?.record;
  checkDirectMount(store, cwd, record);
  if (!record?.sparse || (record.kind !== "task" && record.kind !== "fork")) return;
  if (taskId && record.taskId && record.taskId !== taskId) throw changed();
  const state = record.sparseState;
  if (state?.pendingPaths) throw new HostError("conflict", "按需检出尚未核对，请先在工作树详情预览并重试待核对路径。");
  assertSparseCoverage(record.checkout, cwd, state?.paths, state?.policy, { includeGitmodules: state?.includeGitmodules });
}

async function checkDirectTree(store: Store, record: DirectWorktree) {
  checkDirectMount(store, record.cwd, record);
  const project = store.getWorkspace(record.workspaceId);
  if (!project || project.archivedAt || worktreePathKey(project.path) !== worktreePathKey(record.projectPath)) throw changed();
  try {
    const [source, target, root, cwd] = await Promise.all([
      sparseGit(project.path, ["rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"]),
      sparseGit(record.cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir", "--git-dir", "--show-toplevel"]),
      realpath(record.checkout), realpath(record.cwd),
    ]);
    const [common, original] = source.trim().split(/\r?\n/), [dest, admin, checkout] = target.trim().split(/\r?\n/);
    if (!common || !original || !dest || !admin || !checkout) throw changed();
    const [repo, actualRepo, dir, top, originalRoot, backLink] = await Promise.all([
      realpath(common), realpath(dest), realpath(admin), realpath(checkout), realpath(original),
      readFile(join(admin, "gitdir"), "utf8"),
    ]);
    const within = relative(root, cwd);
    if (relative(repo, actualRepo) || relative(join(repo, "worktrees"), dirname(dir)) || relative(root, top) || !relative(root, originalRoot)
      || relative(root, record.checkout) || relative(cwd, record.cwd) || relative(join(root, ".git"), resolve(dir, backLink.trim()))
      || isAbsolute(within) || within === ".." || within.startsWith(".." + sep)) throw changed();
    return within;
  } catch { throw changed(); }
}

export async function directSparseScope(store: Store, record: DirectWorktree) {
  const within = await checkDirectTree(store, record);
  const state = record.sparseState;
  let needsCheck = !!state?.pendingPaths;
  if (!needsCheck) {
    try { assertSparseCoverage(record.checkout, record.cwd, state?.paths, state?.policy, { includeGitmodules: state?.includeGitmodules }); }
    catch { needsCheck = true; } // Keep preview and explicit repair available even when admission would fail.
  }
  return { checkout: record.checkout, within, paths: state?.pendingPaths ?? state?.paths ?? [], appliedPaths: state?.paths ?? [],
    policy: state?.policy, includeGitmodules: !!state?.includeGitmodules, needsCheck };
}

const expanding = new WeakMap<Store, Map<string, Promise<unknown>>>();

export function directExpansionBusy(store: Store, id: Id) {
  return expanding.get(store)?.has(DIRECT_WORKTREE_PREFIX + id) ?? false;
}

/** Queue per tree, not per session. Read the current union after the previous operation has finished. */
export function expandDirectTree(store: Store, key: string, added: string[], assertCaller: () => void, expected?: DirectWorktree) {
  return trackSparseOperation(store, () => expandQueued(store, key, added, assertCaller, expected));
}

async function expandQueued(store: Store, key: string, added: string[], assertCaller: () => void, expected?: DirectWorktree) {
  const queue = expanding.get(store) ?? new Map<string, Promise<unknown>>();
  expanding.set(store, queue);
  const prior = queue.get(key);
  const operation = (async () => {
    await prior?.catch(() => undefined);
    assertCaller();
    const saved = store.getKv(key)?.value;
    if (!saved) throw changed();
    const record = JSON.parse(saved) as DirectWorktree;
    if (!record.sparse || (record.kind !== "task" && record.kind !== "fork") || key !== DIRECT_WORKTREE_PREFIX + worktreeId(record.checkout)) throw changed();
    if (expected && (record.taskId !== expected.taskId || record.workspaceId !== expected.workspaceId || record.cwd !== expected.cwd ||
      JSON.stringify(record.sparseState) !== JSON.stringify(expected.sparseState))) throw changed();
    const within = await checkDirectTree(store, record);
    const state: DirectSparseState = record.sparseState ?? { paths: [] };
    const paths = mergeSparsePaths(state.pendingPaths ?? state.paths, added);
    const pending = JSON.stringify({ ...record, sparseState: { ...state, pendingPaths: paths } });
    await setSparsePaths(record.checkout, within, paths, state.includeGitmodules, state.policy, false, () => {
      assertCaller();
      checkDirectMount(store, record.cwd, record);
      if (store.getKv(key)?.value !== saved) throw changed();
      // A crash or partial Git failure must remain visible to the next caller and to automatic cleanup.
      store.setKv(key, pending);
    });
    if (store.getKv(key)?.value !== pending) throw changed();
    store.setKv(key, JSON.stringify({ ...record, sparseState: { ...state, paths, pendingPaths: undefined } }));
    return { cwd: record.cwd, sparsePaths: paths };
  })();
  queue.set(key, operation);
  try { return await operation; } finally { if (queue.get(key) === operation) queue.delete(key); }
}
