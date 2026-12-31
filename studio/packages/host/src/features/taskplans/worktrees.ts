import { mkdir, realpath, rmdir } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { isCommon, isManagedBy, isObjectId, retainsDelivery, type Id, type Session, type Task, type TaskResult, type TaskWorktreeEvidence, type TaskWorktreeIntegrations, type TaskWorktreeTarget, type WorktreeIntegrationInput, type WorktreeIntegrationReceipt, type WorktreeIntegrationReviewInput } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { newId, type Store } from "../../store/store.js";
import { workOrder, type WorkOrder } from "../../store/work-order.js";
import type { PlannedTask, SparseCheckoutPolicy, Workspace, WorktreeCheckoutMode } from "@amo-studio/protocol";
import { enableLeadTree, keepLeadInProject, keepStartedInPlace, leadHomeInPlace, leadPolicyRoot, leadTreeRoot, setLeadHomeInPlace, underIncludingArchived, usesLeadTree } from "../../store/lead-tree.js";
import { TASK_WORKTREE_PREFIX as KEY, taskWorktreeOwner, resolvedLeadTreeKey, sharedTreeKey } from "../../store/task-worktree.js";
import { git } from "../repository/git.js";
import { checkWorktreeMount, newWorktreePlacement, prepareWorktreeDirectory, reserveWorktree, verifyWorktreeStorage, type RefsWorktree } from "../checkout/refs-worktree.js";
import { resumeLegacyCheckout } from "../checkout/accelerate.js";
import { checkGitInstall, createRefsCheckout } from "../checkout/git-checkout.js";
import { directTaskCwd, recordedWorktreeAt, rememberDirectWorktree, sessionUsesWorktree, worktreeId, type ManagedCheckout } from "../checkout/registry.js";
import { checkoutFree } from "../checkout/occupancy.js";
import { localGit, missingPath, treeChanges, type PreparedDiff, type PreparedDiffs } from "../checkout/snapshot.js";
import { guardSparseRequest, previewSparsePaths, setSparsePaths } from "../checkout/sparse.js";
import { assertSparseCoverage } from "../checkout/sparse-coverage.js";
import { assertDirectSparseReady } from "../checkout/direct-sparse.js";
import { trackSparseOperation } from "../checkout/sparse-operations.js";
import { mergeSparsePaths, normalizeSparsePaths } from "../checkout/sparse-input.js";
import { resolveProjectWorktreeSettings } from "../checkout/settings.js";

export { normalizeSparsePaths };
const now = () => new Date().toISOString();
type PreparedDiffKind = PreparedDiff["kind"];
export type PreparedDeliveryVerifier = ((current: Task, source: Session, input: unknown) => TaskWorktreeEvidence[] | undefined) & { prepared?: PreparedDiffs };

function diffKey(target: TaskWorktreeTarget, kind: PreparedDiffKind): string {
  return `${kind}\0${target.id}\0${target.cwd}\0${target.baseCommit}\0${target.sparseRevision ?? 0}`;
}

function computeDiff(target: TaskWorktreeTarget, kind: PreparedDiffKind): Promise<PreparedDiff> {
  // The worker runs the shipped JS, outside the Host's transaction and without a database handle.
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("../../../dist/features/checkout/delivery-worker.js", import.meta.url), { workerData: { target, kind }, execArgv: [] });
    const fail = () => reject(new HostError("conflict", "无法读取工作树差异，请核对工作树后重新提交。"));
    worker.once("error", fail);
    worker.once("exit", fail);
    worker.once("message", (reply: { head: string; changes: PreparedDiff["changes"] } | { error: string }) => {
      if ("error" in reply) reject(new HostError("conflict", reply.error));
      else resolve({ target, kind, ...reply });
    });
  });
}

/** Run multiple delivery/acceptance diffs in one off-thread worker so root submissions and reviews never block Host. */
function computeBatchDiff(jobs: Array<{ target: TaskWorktreeTarget; kind: PreparedDiffKind }>): Promise<PreparedDiffs> {
  const unique = new Map<string, { id: string; target: TaskWorktreeTarget; kind: PreparedDiffKind }>();
  for (const job of jobs) {
    const id = diffKey(job.target, job.kind);
    if (!unique.has(id)) unique.set(id, { id, ...job });
  }
  const list = [...unique.values()];
  if (!list.length) return Promise.resolve(new Map());
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("../../../dist/features/checkout/delivery-worker.js", import.meta.url), { workerData: { jobs: list }, execArgv: [] });
    const fail = () => reject(new HostError("conflict", "无法读取工作树差异，请核对工作树后重新提交。"));
    worker.once("error", fail);
    worker.once("exit", fail);
    worker.once("message", (reply: { results: Array<{ id: string; head: string; changes: PreparedDiff["changes"] } | { id: string; error: string }> }) => {
      const map: PreparedDiffs = new Map();
      for (const row of reply.results) {
        if ("error" in row) return reject(new HostError("conflict", row.error));
        const job = unique.get(row.id)!;
        map.set(row.id, { target: job.target, kind: job.kind, head: row.head, changes: row.changes });
      }
      resolve(map);
    });
  });
}

function reusePrepared(prepared: PreparedDiffs | undefined, target: TaskWorktreeTarget, kind: PreparedDiffKind, head: string | null): ReturnType<typeof treeChanges> {
  if (!prepared) return treeChanges(target, kind);
  const entry = prepared.get(diffKey(target, kind));
  if (!entry || entry.head !== head) throw new HostError("conflict", "计算差异期间工作树或提交已变化，请重新提交。");
  return entry.changes;
}
type PlaneReclamation = { resultId: Id; head: string; removed?: true };
type SparseBinding = { id: Id; owner: Id; cwd: string; revision?: number };
type CheckoutScope = {
  /** Records predating project modes keep the exact meaning of sparsePaths (including []). */
  mode?: WorktreeCheckoutMode;
  sparsePaths?: string[];
  sparsePolicy?: SparseCheckoutPolicy;
  projectPath?: string;
  legacyLimit?: true;
  applying?: true;
};
type WorktreeSpec = CheckoutScope & { id: Id; workspaceId: Id; baseCommit: string; branch?: string; prerequisites: Id[]; target?: TaskWorktreeTarget; location?: string; storage?: RefsWorktree; ready?: true; receipts: WorktreeIntegrationReceipt[]; reclamation?: PlaneReclamation; manualRemovalHead?: string; inheritedFrom?: Id };

function pendingSparse(spec: WorktreeSpec): boolean {
  const applied = spec.target?.sparsePaths;
  return !!spec.sparsePaths && (!!spec.applying || !applied || spec.sparsePaths.length !== applied.length || spec.sparsePaths.some((path, i) => path !== applied[i]));
}

function mergedPaths(spec: CheckoutScope, paths: string[]): string[] {
  return mergeSparsePaths(spec.sparsePaths ?? [], paths, !spec.mode || spec.legacyLimit ? 100 : undefined);
}

export function requestedPaths(task: PlannedTask): string[] {
  return task.requiredPaths ?? (task.execution?.kind === "worktree" ? task.execution.sparsePaths : undefined) ?? [];
}

const MAX_GIT_CACHE = 256;
const commonDirCache = new Map<string, string>();
const ancestorCache = new Map<string, boolean>();

function cachedCommonDir(cwd: string): string | null {
  const key = (() => { try { return realpathSync(cwd); } catch { return cwd; } })();
  const hit = commonDirCache.get(key);
  // A linked worktree's .git file can be repointed without removing the former repository.
  if (hit && samePath(join(key, ".git"), hit)) return hit;
  if (hit) commonDirCache.delete(key);
  const dir = localGit(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir");
  if (dir && samePath(join(key, ".git"), dir)) {
    if (commonDirCache.size >= MAX_GIT_CACHE) commonDirCache.delete(commonDirCache.keys().next().value!);
    commonDirCache.set(key, dir);
  }
  return dir;
}

const ancestor = (cwd: string, commit: string, head = "HEAD", commonDir?: string): boolean => {
  if (commonDir && isObjectId(commit) && isObjectId(head)) {
    const key = `${commonDir}\0${commit}\0${head}`;
    const hit = ancestorCache.get(key);
    if (hit !== undefined) return hit;
    const ok = localGit(cwd, "merge-base", "--is-ancestor", commit, head) !== null;
    // A timeout or a missing object in a shallow checkout is not a permanent negative answer.
    if (ok) {
      if (ancestorCache.size >= MAX_GIT_CACHE) ancestorCache.delete(ancestorCache.keys().next().value!);
      ancestorCache.set(key, true);
    }
    return ok;
  }
  return localGit(cwd, "merge-base", "--is-ancestor", commit, head) !== null;
};
function samePath(a: string, b: string): boolean {
  if (!a || !b) return false;
  try { return relative(realpathSync(a), realpathSync(b)) === ""; } catch { return false; }
}

function withinPath(root: string, path: string): boolean {
  const child = relative(root, path);
  return !isAbsolute(child) && child !== ".." && !child.startsWith(".." + sep);
}

const reclaimedRef = (spec: WorktreeSpec, head: string) => `refs/amo/reclaimed-worktrees/${spec.id}/${head}`;

// Git may copy the source checkout's sparse rules even with a detached commit. Only
// undo that on a checkout just created by this call. Never expand a pre-existing tree.
async function ensureFullCheckout(checkout: string, created: boolean) {
  const mode = () => localGit(checkout, "config", "--bool", "--default", "false", "--get", "core.sparseCheckout");
  const sparse = mode();
  if (sparse === "false") return;
  if (sparse === "true" && created) {
    await git(checkout, ["sparse-checkout", "disable"], undefined, 180_000);
    if (mode() === "false") return;
  }
  throw new HostError("conflict", "工作树应为完整检出，实际检出方式不符或无法核实。已保留现场，请核对后重试。");
}

/** Checkout identity and input receipts persist independently of a pending automatic start or a particular session. */
export class TaskPlanWorktrees {
  private readonly opening = new Map<Id, Promise<TaskWorktreeTarget | null>>();
  private readonly reclaiming = new Map<Id, Promise<void>>();
  private stopping = false;

  constructor(private readonly getStore: () => Store, private readonly accepted: (taskId: Id, prerequisiteId: Id) => TaskResult | undefined,
    private readonly liveDependencies: (taskId: Id) => Id[], private readonly changed: (taskId: Id) => void) {}

  private get store(): Store { return this.getStore(); }

  stopAccepting(): void { this.stopping = true; }

  private track<T>(work: () => Promise<T>) {
    if (this.stopping) return Promise.reject(new HostError("conflict", "工作台正在关闭，请稍后重试。"));
    return trackSparseOperation(this.store, work);
  }

  private sharedKey = sharedTreeKey;
  private leadKey = (rootId: Id, workspaceId: Id) => resolvedLeadTreeKey(this.store, rootId, workspaceId);
  private owner(taskId: Id): Id { return taskWorktreeOwner(this.store, taskId); }

  /** The task works in its top lead's shared tree (a Plane job's, or a topic lead's), not in a checkout of its own. */
  sharesTree(taskId: Id): boolean { return this.owner(taskId) !== taskId; }

  /** The task owns a dedicated per-card checkout rather than the shared tree or the project folder. */
  hasOwnCheckout(taskId: Id): boolean { return this.owner(taskId) === taskId && !!this.read(taskId); }

  private read(key: Id): WorktreeSpec | null {
    return JSON.parse(this.store.getKv(KEY + key)?.value ?? "null") as WorktreeSpec | null;
  }
  private spec(taskId: Id): WorktreeSpec | null { return this.read(this.owner(taskId)); }
  /** The canvas reads the live assignment without preparing a checkout or evaluating delivery gates. */
  canvasAssignment(taskId: Id) {
    const spec = this.spec(taskId);
    if (!spec) return;
    return { id: spec.id, workspaceId: spec.workspaceId, cwd: spec.ready && !spec.reclamation?.removed ? spec.target?.cwd : undefined,
      mode: spec.mode ?? (spec.sparsePaths ? "sparse" as const : "full" as const) };
  }
  private save(key: Id, spec: WorktreeSpec): void { this.store.setKv(KEY + key, JSON.stringify(spec)); }
  hasSparse(taskId: Id): boolean { return !!this.spec(taskId)?.sparsePaths; }

  /** A frozen order or a one-off choice takes precedence over the defaults. */
  private checkoutScope(workspaceId: Id, selected?: WorktreeCheckoutMode, legacy = false): CheckoutScope {
    const { checkoutMode, sparsePolicy } = resolveProjectWorktreeSettings(this.store, workspaceId);
    if ((selected ?? checkoutMode) !== "sparse") return { mode: "full" };
    return { mode: "sparse", sparsePaths: [], sparsePolicy, projectPath: this.store.getWorkspace(workspaceId)?.path,
      ...(legacy && checkoutMode !== "sparse" ? { legacyLimit: true } : {}) };
  }

  private assertSparseOrder(taskId: Id, spec: WorktreeSpec) {
    const order = workOrder(this.store, taskId);
    if (!order) return;
    order.assertBase();
    if (!order.usesWorktree || spec.baseCommit !== order.baseCommit || spec.workspaceId !== order.workspaceId ||
        (!(order.leadTree && order.rootTaskId === taskId) && !order.hasMember(taskId))) {
      throw new HostError("conflict", "工单已换版或任务不再属于此稀疏树。");
    }
  }

  /** Resolve from the caller's current task each time. Never trust a checkout or workspace supplied by the caller. */
  sparseContext(taskId: Id) {
    const key = this.owner(taskId), spec = this.read(key);
    if (!spec?.sparsePaths) return;
    if (!spec.ready || spec.reclamation || this.reclaiming.has(key)) throw new HostError("conflict", "稀疏工作树尚未就绪或正在回收。");
    this.assertSparseOrder(taskId, spec);
    const target = this.assertCheckout(this.liveTask(taskId), spec, true);
    const checkout = localGit(target.cwd, "rev-parse", "--show-toplevel");
    if (!checkout) throw new HostError("conflict", "无法定位执行工作树。");
    let needsCheck = pendingSparse(spec);
    if (!needsCheck) {
      try { assertSparseCoverage(checkout, target.cwd, spec.sparsePaths, spec.sparsePolicy); }
      catch { needsCheck = true; } // Keep preview and explicit repair available even when admission would fail.
    }
    return { checkout, cwd: target.cwd, id: spec.id, owner: key, baseCommit: spec.baseCommit, paths: spec.sparsePaths,
      appliedPaths: target.sparsePaths ?? [], policy: spec.sparsePolicy, revision: target.sparseRevision ?? 0, needsCheck,
      ...(!spec.mode || spec.legacyLimit ? { cumulativeLimit: 100 } : {}) };
  }

  managedCheckouts(): ManagedCheckout[] {
    return this.store.listKv(KEY).flatMap(({ key: storageKey, value }) => {
      const key = storageKey.slice(KEY.length), spec = JSON.parse(value) as WorktreeSpec;
      if (!spec.target || spec.reclamation?.removed) return [];
      const ownerKey = key.startsWith("lead:") ? key.slice(5) : key;
      const taskId = ownerKey.split(":")[0]!;
      const plane = workOrder(this.store, taskId);
      const kind = key.startsWith("lead:") ? "lead" : key.includes(":") || plane ? "plane" : "task";
      return [{ key, taskId: kind === "plane" ? plane?.rootTaskId ?? taskId : taskId, workspaceId: spec.workspaceId, id: spec.id, cwd: spec.target.cwd,
        ...(spec.sparsePaths && spec.ready ? { sparse: { pending: pendingSparse(spec), shared: kind === "lead" || kind === "plane" } } : {}),
        storage: spec.storage, location: spec.location, kind, ready: spec.ready === true && !pendingSparse(spec), busy: this.opening.has(key) || this.reclaiming.has(key) }];
    });
  }

  checkoutMembers(key: Id): Task[] {
    return this.store.listTasks().filter((task) => this.owner(task.id) === key);
  }

  async removeManagedCheckout(entry: ManagedCheckout, head: string, remove: (preserveAs?: string) => Promise<void>, force?: { planeResultId?: Id }): Promise<void> {
    const spec = this.read(entry.key);
    if (this.opening.has(entry.key) || this.reclaiming.has(entry.key)) {
      throw new HostError("conflict", "工作树正在准备或回收，请稍后重试。");
    }
    if (spec?.target?.id !== entry.id || (!force && (!spec.ready || pendingSparse(spec)))) {
      throw new HostError("conflict", "工作树状态已变化，请刷新后重试。");
    }
    // Keep the exact checkout HEAD for a future allocation on a restored task.
    const reclamation = force?.planeResultId ? { resultId: force.planeResultId, head } : undefined;
    this.save(entry.key, { ...spec, ...(reclamation ? { reclamation } : { manualRemovalHead: head }) });
    const removal = Promise.resolve().then(() => remove(reclamation ? reclaimedRef(spec, head) : undefined));
    this.reclaiming.set(entry.key, removal);
    try {
      await removal;
      this.save(entry.key, reclamation ? { ...spec, reclamation: { ...reclamation, removed: true } }
        : { ...spec, ready: undefined, reclamation: undefined, manualRemovalHead: head });
    } catch (error) {
      this.save(entry.key, spec);
      throw error;
    } finally { this.reclaiming.delete(entry.key); }
  }

  finishInterruptedRemoval(entry: ManagedCheckout, head: string): void {
    const spec = this.read(entry.key);
    if (spec?.target?.id !== entry.id || this.opening.has(entry.key) || this.reclaiming.has(entry.key)) return;
    if (spec.reclamation?.head === head) this.save(entry.key, { ...spec, reclamation: { ...spec.reclamation, removed: true } });
    else if (spec.manualRemovalHead === head && spec.ready) this.save(entry.key, { ...spec, ready: undefined, reclamation: undefined });
  }

  private planeExecutionTrees(scope: WorkOrder, result: TaskResult) {
    const keys = new Set<Id>();
    return (result.worktrees ?? []).flatMap((row) => {
      const shared = this.sharedKey(scope);
      const task = this.store.getTask(row.taskId);
      if (!task || workOrder(this.store, task.id)?.jobId !== scope.jobId ||
          (task.id !== scope.rootTaskId && !scope.hasMember(task.id))) return [];
      const [matching] = [shared, task.id].flatMap((key) => {
        const spec = this.read(key);
        return spec?.ready && spec.target && !pendingSparse(spec) && spec.workspaceId === scope.workspaceId && spec.baseCommit === scope.baseCommit &&
          row.baseCommit === spec.baseCommit && relative(row.cwd, spec.target.cwd) === "" ? [{ key, spec, row }] : [];
      });
      if (!matching || keys.has(matching.key)) return [];
      keys.add(matching.key);
      return [matching];
    });
  }

  canReclaimPlaneCheckout(scope: WorkOrder, result: TaskResult, key: Id, head: string): boolean {
    return this.planeExecutionTrees(scope, result).some((entry) => entry.key === key && entry.row.headCommit === head &&
      !!entry.row.changeDigest && !entry.row.workingTreeDirty);
  }

  private reclamationPaths(scope: WorkOrder, spec: WorktreeSpec) {
    const workspace = this.store.getWorkspace(scope.workspaceId);
    if (!workspace || workspace.archivedAt || workspace.path !== scope.projectPath || !spec.target ||
        !/^checkout-[0-9a-f-]{36}$/.test(spec.id)) return;
    const root = localGit(workspace.path, "rev-parse", "--show-toplevel");
    if (!root || !isAbsolute(root)) return;
    const repo = realpathSync(root), project = realpathSync(workspace.path);
    if (!withinPath(repo, project)) return;
    const directory = join(spec.location ?? dirname(root), `${basename(root)}-amo-${spec.id}`);
    const checkout = join(spec.storage?.directory ?? directory, "worktree");
    const cwd = spec.target.cwd;
    if (relative(cwd, join(directory, "worktree", relative(repo, project))) ||
        (spec.storage && basename(spec.storage.directory) !== basename(directory))) return;
    return { workspace, directory, checkout, cwd };
  }

  /** Keep the exact clean source HEAD referenced before Git removes its detached checkout. */
  async reclaimPlaneExecution(scope: WorkOrder, result: TaskResult, stillEligible: () => boolean, onlyKey?: Id): Promise<void> {
    let failure: unknown;
    for (const { key, spec, row } of this.planeExecutionTrees(scope, result)) {
      if (onlyKey && onlyKey !== key) continue;
      // The recorded delivery cannot change in place. Check it before asking Git about the current branch.
      const head = row.headCommit;
      if (!head || !isObjectId(head) || !row.changeDigest || row.workingTreeDirty) continue;
      if (spec.reclamation?.removed || this.opening.has(key) || this.reclaiming.has(key) || !stillEligible()) continue;
      const reclaim = this.reclaimPlaneTree(scope, key, spec, head, result.id, stillEligible);
      this.reclaiming.set(key, reclaim);
      try { await reclaim; }
      catch (error) { failure ??= error; }
      finally { this.reclaiming.delete(key); }
    }
    if (failure) throw failure;
    if (onlyKey && !this.read(onlyKey)?.reclamation?.removed) throw new HostError("conflict", "工作树不符合回收条件，请刷新后检查交付、占用和 Git 状态。");
  }

  private async reclaimPlaneTree(scope: WorkOrder, key: Id, spec: WorktreeSpec, head: string, resultId: Id, stillEligible: () => boolean): Promise<void> {
    const paths = this.reclamationPaths(scope, spec);
    if (!paths) return;
    const { workspace, directory, checkout, cwd } = paths;
    const prior = spec.reclamation;
    if (prior && (prior.head !== head || prior.resultId !== resultId)) return;
    if (missingPath(checkout)) {
      // A Host can exit between Git removal and recording success. Require our saved intent and a missing registration.
      if (prior && localGit(workspace.path, "rev-parse", "--verify", reclaimedRef(spec, head)) === head && this.unregistered(workspace.path, checkout)) {
        if (relative(directory, dirname(checkout)) === "") await rmdir(directory).catch(() => undefined);
        this.save(key, { ...spec, reclamation: { ...prior, removed: true } });
      }
      return;
    }
    if (!samePath(join(directory, "worktree"), checkout) || relative(checkout, realpathSync(checkout)) ||
        !samePath(localGit(cwd, "rev-parse", "--show-toplevel") ?? "", checkout)) return;
    this.assertCheckout(this.store.getTask(scope.rootTaskId)!, spec);
    // Archive state alone cannot prove nobody is using the checkout. Include all sessions, even ones from another task.
    const usesCheckout = (path: string) => {
      if (withinPath(join(directory, "worktree"), path) || withinPath(checkout, path)) return true;
      try { return withinPath(checkout, realpathSync(path)); } catch { return false; }
    };
    if (this.store.listSessions().some((session) => session.cwd && usesCheckout(session.cwd) && sessionUsesWorktree(this.store, session))) return;
    if (spec.storage) await verifyWorktreeStorage(directory, spec.storage);
    if (localGit(checkout, "rev-parse", "--verify", "HEAD^{commit}") !== head || !checkoutFree(checkout, head, cwd)) return;
    if (!stillEligible()) return;
    const ref = reclaimedRef(spec, head);
    const pinned = localGit(workspace.path, "rev-parse", "--verify", ref);
    if (pinned ? pinned !== head : localGit(workspace.path, "update-ref", ref, head, "") === null) return;
    this.save(key, { ...spec, reclamation: { resultId, head } });
    // Git rejects locked checkouts, submodules and changes discovered since the checks above. Never use --force.
    await git(workspace.path, ["worktree", "remove", "--", checkout], undefined, 180_000);
    // The ReFS junction may be needed to reach the original volume during restoration.
    if (relative(directory, dirname(checkout)) === "") await rmdir(directory).catch(() => undefined);
    this.save(key, { ...spec, reclamation: { resultId, head, removed: true } });
  }

  private unregistered(repo: string, checkout: string): boolean {
    const registered = localGit(repo, "worktree", "list", "--porcelain", "-z");
    return registered !== null && !registered.split("\0").some((line) => line.startsWith("worktree ") && relative(line.slice(9), checkout) === "");
  }

  /** Restore before publishing the topic as active so its existing sessions keep the same working directory. */
  restorePlaneExecution(scope: WorkOrder, result: TaskResult): Promise<void> {
    return this.track(() => this.restorePlaneTrees(scope, result));
  }

  private async restorePlaneTrees(scope: WorkOrder, result: TaskResult): Promise<void> {
    for (const { key } of this.planeExecutionTrees(scope, result)) {
      await this.reclaiming.get(key)?.catch(() => undefined);
      const spec = this.read(key);
      const record = spec?.reclamation;
      if (!spec?.target || !record || record.resultId !== result.id) continue;
      const paths = this.reclamationPaths(scope, spec);
      if (!paths) throw new HostError("conflict", "找不到工单原来的工作树位置，暂时无法恢复专题。");
      const { workspace, directory, checkout, cwd } = paths;
      let created = false;
      if (missingPath(checkout) || record.removed) {
        if (localGit(workspace.path, "rev-parse", "--verify", reclaimedRef(spec, record.head)) !== record.head) {
          throw new HostError("conflict", "找不到已回收工作树的 Git 提交，暂时无法恢复专题。");
        }
        await prepareWorktreeDirectory(directory, spec.storage);
        if (relative(dirname(checkout), await realpath(dirname(checkout))) || relative(dirname(checkout), await realpath(directory))) {
          throw new HostError("conflict", "工作树父目录已指向其他位置，暂时无法恢复专题。");
        }
        if (missingPath(checkout)) {
          await git(workspace.path, ["worktree", "add", "--detach", ...(spec.target.sparsePaths ? ["--no-checkout"] : []), "--", checkout, record.head], undefined, 180_000);
          created = true;
        }
        if (relative(checkout, realpathSync(checkout)) || localGit(checkout, "rev-parse", "--verify", "HEAD^{commit}") !== record.head) {
          throw new HostError("conflict", "工作树位置已被占用或提交已变化，暂时无法恢复专题。");
        }
        if (spec.target.sparsePaths && created) {
          await setSparsePaths(checkout, relative(join(directory, "worktree"), cwd), spec.target.sparsePaths, false, spec.sparsePolicy, true);
        }
      }
      if (relative(checkout, realpathSync(checkout)) || !samePath(join(directory, "worktree"), checkout)) {
        throw new HostError("conflict", "工作树位置已变化，暂时无法恢复专题。");
      }
      if (!spec.target.sparsePaths) await ensureFullCheckout(checkout, created);
      if (created) await mkdir(cwd, { recursive: true });
      this.assertCheckout(this.store.getTask(scope.rootTaskId)!, spec);
      if (localGit(checkout, "rev-parse", "--verify", "HEAD^{commit}") !== record.head) {
        throw new HostError("conflict", "工作树提交与回收时不一致，已保留现场，暂时无法恢复专题。");
      }
      if (!spec.target.sparsePaths) {
        // A clean status alone misses an index still skipping files after an interrupted expansion.
        if (!checkoutFree(checkout, record.head, cwd)) throw new HostError("conflict", "恢复的完整工作树与回收版本不一致或仍在使用，已保留现场。");
      }
      this.save(key, { ...spec, reclamation: undefined });
    }
  }

  /** The approved base and checkout mode belong to this version of the job, even after a settings change. */
  private ensurePlaneTree(scope: WorkOrder): void {
    const key = this.sharedKey(scope);
    if (!scope.leadTree || this.read(key)) return;
    scope.assertBase();
    this.save(key, { id: newId("checkout"), workspaceId: scope.workspaceId, baseCommit: scope.baseCommit,
      ...this.checkoutScope(scope.workspaceId, scope.checkoutMode), prerequisites: [], receipts: [] });
  }

  checkSharedDispatch(managerId: Id, scope: WorkOrder, paths: string[]): void {
    const spec = this.read(this.sharedKey(scope));
    const settings = spec ?? this.checkoutScope(scope.workspaceId, scope.checkoutMode, !scope.leadTree);
    if (settings.sparsePaths && paths.length) {
      guardSparseRequest(scope.projectPath, "", paths, scope.baseCommit, settings.sparsePolicy);
      mergedPaths(settings, paths);
    }
    if (scope.leadTree) return;
    if (!spec && (managerId !== scope.rootTaskId || !paths.length)) {
      throw new HostError("conflict", "由总主控先派执行卡并声明 requiredPaths，才能建立工单共享执行树。");
    }
    if (spec && paths.some((path) => !spec.sparsePaths?.some((existing) => path === existing || path.startsWith(existing + "/")))) {
      throw new HostError("conflict", "工单已有共享执行树。派工沿用该目录，在执行卡用 task_worktree_add_paths 追加需要的路径。");
    }
  }

  /** Merge the dispatch into the same checkout. A later prepare only acknowledges paths already written and checked. */
  private requestPaths(key: Id, spec: WorktreeSpec, paths: string[]): string[] {
    if (!spec.sparsePaths || !paths.length) return [];
    if (this.reclaiming.has(key) || spec.reclamation) throw new HostError("conflict", "工作树正在回收或等待恢复，请稍后派工。");
    const sparsePaths = mergedPaths(spec, paths);
    if (sparsePaths === spec.sparsePaths) return [];
    this.save(key, { ...spec, sparsePaths });
    const previous = new Set(spec.sparsePaths);
    return sparsePaths.filter(path => !previous.has(path));
  }

  /** Accept only a path request under a topic lead. The caller cannot change the owner, branch or base. */
  requirePaths(task: Task, paths: string[]): string[] {
    const key = this.owner(task.id), spec = this.read(key);
    if (!spec?.sparsePaths) return [];
    if (spec.workspaceId !== task.workspaceId) throw new HostError("conflict", "工作树所属项目已变化，请重新派工。");
    guardSparseRequest(this.store.getWorkspace(spec.workspaceId)!.path, "", paths, spec.baseCommit, spec.sparsePolicy);
    return this.requestPaths(key, spec, paths);
  }

  /** An over-budget dispatch must not persist an impossible target and block every other card in the same tree.
   * Estimate outside the transaction, then bind the result to exactly the same tree, revision and settings. */
  async preflightDispatch(tasks: PlannedTask[], order: WorkOrder | undefined, leadId: Id | undefined, leadBases: Map<Id, string>) {
    const checks: Array<() => void> = [];
    const groups = new Map<string, { key?: Id; task: PlannedTask; paths: string[] }>();
    for (const task of tasks) {
      const paths = requestedPaths(task);
      if (!paths.length && !leadBases.has(task.workspaceId)) continue;
      const key = order?.sharedTree ? this.sharedKey(order) : leadId ? this.leadKey(leadId, task.workspaceId) : undefined;
      if (!key && task.execution?.kind !== "worktree") continue;
      const group = key ?? "task:" + task.key;
      const current = groups.get(group);
      if (current) current.paths.push(...paths);
      else groups.set(group, { key, task, paths: [...paths] });
    }
    for (const { key, task, paths } of groups.values()) {
      const assigned = () => key ? this.read(key) : null;
      const spec = assigned();
      const independent = task.execution?.kind === "worktree" ? task.execution : undefined;
      const preferred = () => this.checkoutScope(task.workspaceId, order?.sharedTree ? order.checkoutMode : independent?.sparsePaths ? "sparse" : undefined);
      const scope = spec ?? preferred(), policy = scope.sparsePolicy;
      if (!scope.sparsePaths) {
        // Another group can yield while previewing. A new full tree must not silently
        // become a sparse tree with an unchecked file budget before admission.
        if (!spec) checks.push(() => {
          if (assigned() || preferred().mode !== "full") throw new HostError("conflict", "预览期间检出方式已变化，请重新派工。");
        });
        continue;
      }
      const base = spec?.manualRemovalHead ?? spec?.baseCommit ?? order?.baseCommit ?? leadBases.get(task.workspaceId) ?? independent?.baseCommit;
      if (!base) continue;
      const source = spec?.ready && spec.target ? spec.target.cwd : this.store.getWorkspace(task.workspaceId)!.path;
      const head = spec?.ready ? localGit(source, "rev-parse", "--verify", "HEAD^{commit}") : base;
      if (!head) throw new HostError("conflict", "无法核对稀疏工作树的当前版本。");
      const preview = await previewSparsePaths(source, "", mergedPaths(scope, paths), false, policy, spec?.ready ? undefined : head);
      if (preview.blocked) throw new HostError("conflict", preview.blocked);
      checks.push(() => {
        const fresh = assigned();
        if (spec?.id !== fresh?.id || spec?.ready !== fresh?.ready || spec?.manualRemovalHead !== fresh?.manualRemovalHead ||
            (!!policy?.maxFiles || !!policy?.maxMiB) && JSON.stringify(scope.sparsePaths) !== JSON.stringify(fresh?.sparsePaths ?? []) ||
            (!spec && JSON.stringify(preferred()) !== JSON.stringify(scope)) || (spec?.ready && localGit(source, "rev-parse", "--verify", "HEAD^{commit}") !== head))
          throw new HostError("conflict", "预览期间检出范围或版本已变化，请重新派工。");
      });
    }
    return () => { for (const check of checks) check(); };
  }

  /** A request on an original or full checkout is only a presence check, never a reason to write its Git settings. */
  missingInputs(task: Task, paths: string[]): string[] {
    const spec = this.spec(task.id);
    if (spec?.sparsePaths || (spec && !spec.ready)) return [];
    const cwd = spec?.target?.cwd ?? this.store.getWorkspace(task.workspaceId)?.path;
    if (!cwd) return [];
    try {
      const root = realpathSync(cwd);
      return paths.filter(path => {
        try { return !withinPath(root, realpathSync(join(root, path))); } catch { return true; }
      });
    } catch { return paths; }
  }

  /** Returns the sparse paths this dispatch adds to a lead's tree; prepare applies them once the transaction commits. */
  assignShared(managerId: Id, scope: WorkOrder, paths: string[]): string[] {
    this.checkSharedDispatch(managerId, scope, paths);
    const key = this.sharedKey(scope);
    if (scope.leadTree) {
      this.ensurePlaneTree(scope);
      return this.requestPaths(key, this.read(key)!, paths);
    }
    if (!this.read(key)) this.save(key, { id: newId("checkout"), workspaceId: scope.workspaceId, baseCommit: scope.baseCommit,
      ...this.checkoutScope(scope.workspaceId, "sparse", true), sparsePaths: normalizeSparsePaths(paths), prerequisites: [], receipts: [] });
    return [];
  }

  checkBase(workspaceId: Id, baseCommit: string): void {
    const workspace = this.store.getWorkspace(workspaceId);
    if (!workspace || workspace.archivedAt || !isObjectId(baseCommit) || localGit(workspace.path, "rev-parse", "--verify", `${baseCommit}^{commit}`) !== baseCommit) throw new HostError("conflict", "所选项目找不到批准的 Git 工作树基准。");
  }

  /**
   * The top lead's checkout for one project (2026-12-02): written by the Host at appointment, or for another project when
   * the first card is dispatched there. Idempotent; the base of an existing tree never moves.
   */
  assignLeadTree(rootId: Id, workspaceId: Id, baseCommit: string, checkoutMode?: WorktreeCheckoutMode): void {
    const root = this.liveTask(rootId);
    if (leadTreeRoot(this.store, rootId)?.id !== rootId) throw new HostError("conflict", "只有登记了共享执行树的总主控能建工作树。");
    if (workspaceId === root.workspaceId && leadHomeInPlace(this.store, rootId)) throw new HostError("conflict", "总主控所在项目在任命时没有提交，这个项目一直在原目录执行。");
    const key = this.leadKey(rootId, workspaceId);
    if (this.read(key)) return;
    this.checkBase(workspaceId, baseCommit);
    // Cards that already ran in this project (put there by the person before the first dispatch, archived ones too) keep their directory.
    keepStartedInPlace(this.store, underIncludingArchived(this.store, rootId).filter((task) => task.workspaceId === workspaceId));
    this.save(key, { id: newId("checkout"), workspaceId, baseCommit, ...this.checkoutScope(workspaceId, checkoutMode), prerequisites: [], receipts: [] });
  }

  hasLeadTree(rootId: Id, workspaceId: Id): boolean { return !!this.read(this.leadKey(rootId, workspaceId)); }

  /** A relay and an upgrade borrow the actual checkout. Starting over at HEAD loses the work being handed off. */
  private inheritedCheckout(task: Task, sessions: readonly Session[]): WorktreeSpec | null {
    const workspace = this.store.getWorkspace(task.workspaceId);
    if (!workspace || workspace.archivedAt || workOrder(this.store, task.id)) throw new HostError("conflict", "原任务不能转交这份工作区。");
    const roots = sessions.filter(s => s.taskId === task.id && s.kind === "main" && !s.parentId);
    const key = this.owner(task.id);
    let spec = this.read(key);
    if (!spec) {
      const cwd = directTaskCwd(this.store, task.id, workspace, roots);
      if (!cwd) return null;
      const record = recordedWorktreeAt(this.store, cwd)?.record;
      if (!record?.baseCommit || record.taskId !== task.id || record.workspaceId !== workspace.id || record.projectPath !== workspace.path ||
          record.rollbackBlocked || record.sparse && (!record.sparseState || record.sparseState.pendingPaths || record.sparseState.includeGitmodules))
        throw new HostError("conflict", "原工作树缺少可核对的基准或检出范围，请先核对原任务。");
      const id = worktreeId(record.checkout), { baseCommit, storage, sparseState } = record;
      spec = { id, workspaceId: workspace.id, baseCommit, storage, inheritedFrom: task.id, projectPath: workspace.path,
        ...(storage && { location: dirname(record.directory) }),
        ...(sparseState ? { mode: "sparse", sparsePaths: sparseState.paths, sparsePolicy: sparseState.policy } : { mode: "full" }),
        target: { id, cwd, baseCommit, ...(sparseState && { sparsePaths: sparseState.paths, sparseRevision: 1 }) }, ready: true, prerequisites: [], receipts: [] };
    }
    const target = spec.target;
    if (!spec.ready || spec.reclamation || this.reclaiming.has(key) || this.opening.has(key) || !target ||
        roots.some(s => !s.cwd || relative(s.cwd, target.cwd))) throw new HostError("conflict", "执行目录不一致或正在变更，请先核对原会话。");
    this.assertCheckout(task, spec);
    return spec;
  }

  /** Called at preview and again in the card transaction. An arbitrary session cwd never grants access. */
  collaborationCwd(source: Task, session: Session): string {
    if (session.kind !== "main" || session.parentId || session.taskId !== source.id || session.workspaceId !== source.workspaceId)
      throw new HostError("conflict", "请从原任务的主会话发起协作。");
    return this.inheritedCheckout(source, [session])?.target!.cwd ?? this.store.getWorkspace(source.workspaceId)!.path;
  }

  inheritLeadWorkspace(rootId: Id, sourceId: Id, sessions: readonly Session[]): void {
    const root = this.liveTask(rootId), source = this.liveTask(sourceId);
    if (!root.lead || root.managerTaskId || source.managerTaskId || root.workspaceId !== source.workspaceId || workOrder(this.store, rootId))
      throw new HostError("conflict", "这次交接不能更换工作区。");
    const spec = this.inheritedCheckout(source, sessions);
    if (!spec) return keepLeadInProject(this.store, rootId);
    const key = this.leadKey(sourceId, source.workspaceId);
    const prior = this.read(key);
    if (prior && (prior.id !== spec.id || prior.target?.cwd !== spec.target?.cwd)) throw new HostError("conflict", "原任务已经切换工作树，请重新核对。");
    // A legacy per-card spec is promoted in the same transaction, including its original receipts.
    if (this.read(sourceId)) this.store.deleteKv(KEY + sourceId);
    if (!prior) this.save(key, spec);
    enableLeadTree(this.store, rootId, false, { taskId: sourceId, workspaceId: source.workspaceId });
    if (this.owner(rootId) !== key) throw new HostError("conflict", "新主控不能接续原工作树。");
  }

  /** Validate the same base and project rules that will be recorded inside createTaskRecord's transaction. */
  async planLocalLead(workspace: Workspace, useTree?: boolean, baseCommit?: string, mode?: WorktreeCheckoutMode): Promise<(rootId: Id) => void> {
    if (useTree === false) return id => { this.startLeadTree(id, false); };
    const head = isCommon(workspace) ? null : baseCommit ?? this.projectHead(workspace.id);
    if (!head) {
      if (useTree || mode) throw new HostError("conflict", "当前提交中找不到可检出的项目目录，无法创建独立工作树。请改选分支或明确使用原目录。");
      // Preserve the pre-existing automatic policy for projects without a Git baseline.
      return id => { enableLeadTree(this.store, id, true); };
    }
    const scope = this.checkoutScope(workspace.id, mode);
    if (scope.sparsePaths) {
      const preview = await previewSparsePaths(workspace.path, "", [], false, scope.sparsePolicy, head);
      if (preview.blocked) throw new HostError("conflict", preview.blocked + " 请调整项目的必带文件或检出上限后再创建主控。");
    }
    return id => {
      if (this.liveTask(id).workspaceId !== workspace.id || this.store.getWorkspace(workspace.id)?.path !== workspace.path ||
          (!baseCommit && this.projectHead(workspace.id) !== head) || JSON.stringify(this.checkoutScope(workspace.id, mode)) !== JSON.stringify(scope)) {
        throw new HostError("conflict", "预览期间主控的项目、提交或检出设置已变化，请核对后重试。");
      }
      if (!this.startLeadTree(id, true, head, mode)) throw new HostError("conflict", "无法为此主控登记独立工作树，未在原目录开工。");
    };
  }

  /**
   * A new top lead's execution policy (2026-12-02, at appointment): its shared trees, or with useTree false everyone in the
   * project folder. Its own project gets the tree at the selected commit or HEAD; a project without a commit runs in place, and another
   * project gets its tree at the first card there. Nothing happens for a lead with a manager or a Plane root.
   */
  startLeadTree(rootId: Id, useTree = true, baseCommit?: string, checkoutMode?: WorktreeCheckoutMode): boolean {
    const root = this.liveTask(rootId);
    if (!root.lead || root.managerTaskId || workOrder(this.store, rootId)) return false;
    if (!useTree) {
      keepLeadInProject(this.store, rootId);
      return false;
    }
    // Fix the base at task creation so filing the task and starting its session later use the same commit.
    const workspace = this.store.getWorkspace(root.workspaceId);
    const head = workspace && !isCommon(workspace) ? baseCommit ?? this.projectHead(root.workspaceId) : null;
    enableLeadTree(this.store, rootId, !head);
    // An earlier record wins (a repeated call never moves a lead that already reads in its folder into a tree).
    if (!usesLeadTree(this.store, rootId) || !head || leadHomeInPlace(this.store, rootId)) return false;
    this.assignLeadTree(rootId, root.workspaceId, head, checkoutMode);
    return true;
  }

  /**
   * A top lead that has not run yet moved to another project (2026-12-02): its own project's place is decided again there,
   * as at its appointment. A tree written for the old project stays that project's tree for cards dispatched there.
   */
  moveLeadHome(rootId: Id): void {
    const root = this.liveTask(rootId);
    if (root.managerTaskId || !usesLeadTree(this.store, rootId)) return;
    const workspace = this.store.getWorkspace(root.workspaceId);
    const head = workspace && !isCommon(workspace) ? this.projectHead(root.workspaceId) : null;
    setLeadHomeInPlace(this.store, rootId, !head);
    if (head) this.assignLeadTree(rootId, root.workspaceId, head);
  }

  /**
   * The commit a new lead tree starts from; null when the project is not a Git repository with a commit, or its folder
   * is not in that commit yet (only on this machine: a checkout would not have it).
   */
  projectHead(workspaceId: Id): string | null {
    const workspace = this.store.getWorkspace(workspaceId);
    const head = workspace && !workspace.archivedAt ? localGit(workspace.path, "rev-parse", "--verify", "HEAD^{commit}") : null;
    if (!workspace || !head || !isObjectId(head)) return null;
    const prefix = localGit(workspace.path, "rev-parse", "--show-prefix")?.replace(/\/$/, "");
    return prefix === "" || (prefix && localGit(workspace.path, "cat-file", "-t", `${head}:${prefix}`) === "tree") ? head : null;
  }

  assign(task: Task, baseCommit: string, prerequisites: Id[], branch?: string, sparsePaths?: string[]): void {
    // Under a top lead that chose where its tree works (2026-12-02), only that lead's trees exist.
    const policyRoot = leadPolicyRoot(this.store, task.id);
    if (policyRoot && policyRoot.id !== task.id && !usesLeadTree(this.store, policyRoot.id)) throw new HostError("conflict", "总主控选择了不用工作树，下级任务都在原项目目录执行，不能另建工作树。");
    if (this.owner(task.id) !== task.id || (policyRoot && policyRoot.id !== task.id)) throw new HostError("conflict", "这张卡在总主控的工作树里执行，不能另建工作树。");
    const previous = this.spec(task.id);
    if (previous) {
      if (previous.baseCommit === baseCommit && previous.workspaceId === task.workspaceId && previous.branch === branch && JSON.stringify(previous.prerequisites) === JSON.stringify(prerequisites) &&
          (!sparsePaths ? !previous.sparsePaths || previous.mode === "sparse" && !previous.legacyLimit : sparsePaths.every((path) => previous.sparsePaths?.includes(path)))) return;
      throw new HostError("conflict", "任务已有冻结的工作树基准及接入范围。");
    }
    const scope = this.checkoutScope(task.workspaceId, sparsePaths ? "sparse" : undefined, !!sparsePaths);
    if (sparsePaths) {
      scope.sparsePaths = normalizeSparsePaths(sparsePaths);
      guardSparseRequest(this.store.getWorkspace(task.workspaceId)!.path, "", scope.sparsePaths, baseCommit, scope.sparsePolicy);
    }
    this.save(task.id, { id: newId("checkout"), workspaceId: task.workspaceId, baseCommit, ...(branch ? { branch } : {}), ...scope, prerequisites, receipts: [] });
  }

  prepare(taskId: Id, beforeAllocate?: () => void): Promise<TaskWorktreeTarget | null> {
    return this.track(() => this.prepareQueued(taskId, beforeAllocate));
  }

  private prepareQueued(taskId: Id, beforeAllocate?: () => void): Promise<TaskWorktreeTarget | null> {
    const key = this.owner(taskId);
    if (this.reclaiming.has(key)) return Promise.reject(new HostError("conflict", "工作树正在回收，请稍后重试。"));
    const scope = workOrder(this.store, taskId);
    if (scope && key === this.sharedKey(scope)) {
      try { this.ensurePlaneTree(scope); } catch (error) { return Promise.reject(error); }
    }
    const prior = this.opening.get(key);
    // Recheck the latest spec after the current operation settles. A previous card can lose permission to start
    // during allocation without invalidating this card's access to the shared checkout.
    if (prior) return prior.catch(() => undefined).then(() => this.prepareQueued(taskId, beforeAllocate));
    const opening = this.allocate(taskId, key, beforeAllocate).then(async target => {
      // A dispatch may add paths while the first checkout is still being written. Finish the shared scope before
      // returning the first card's directory, instead of starting it in a tree another card has only partly prepared.
      while (target?.sparsePaths) {
        const fresh = this.read(key);
        if (!fresh?.ready || fresh.id !== target.id || this.owner(taskId) !== key) throw new HostError("conflict", "分配工作树期间任务归属已变化。");
        if (!pendingSparse(fresh)) break;
        target = await this.applySparse(taskId, key, fresh, beforeAllocate);
      }
      return target;
    }).finally(() => {
      if (this.opening.get(key) === opening) this.opening.delete(key);
    });
    this.opening.set(key, opening);
    return opening;
  }

  // Older Hosts and synchronous appointments can have saved an impossible budget
  // before the first checkout. Retry only that failed limit, never change a ready tree
  // or swap the frozen paths, groups or protected directories for newer settings.
  private async initialBudget(spec: WorktreeSpec, workspace: Workspace) {
    const policy = spec.sparsePolicy;
    if (!spec.sparsePaths || spec.ready || spec.manualRemovalHead || spec.target?.sparsePaths || !policy || (!policy.maxFiles && !policy.maxMiB)) return;
    const check = (limits: SparseCheckoutPolicy) => previewSparsePaths(workspace.path, "", spec.sparsePaths!, false, limits, spec.baseCommit);
    const original = await check(policy);
    if (!original.blocked) return;
    const exceeded = (policy.maxFiles && original.totalFiles > policy.maxFiles) || (policy.maxMiB && original.totalBytes > policy.maxMiB * 1024 * 1024);
    if (!exceeded) throw new HostError("conflict", original.blocked);
    const current = () => resolveProjectWorktreeSettings(this.store, workspace.id).sparsePolicy;
    const updated = current();
    const sameInputs = ({ maxFiles, maxMiB, ...inputs }: SparseCheckoutPolicy) => JSON.stringify(inputs);
    if (!updated || sameInputs(updated) !== sameInputs(policy) ||
        !(updated.maxFiles && policy.maxFiles && updated.maxFiles > policy.maxFiles || updated.maxMiB && policy.maxMiB && updated.maxMiB > policy.maxMiB)) {
      throw new HostError("conflict", original.blocked + " 可在项目设置提高相应上限后重试。");
    }
    const retry = await check(updated);
    if (retry.blocked) throw new HostError("conflict", retry.blocked);
    return () => {
      if (JSON.stringify(current()) !== JSON.stringify(updated)) throw new HostError("conflict", "预览期间项目检出设置已变化，请重试。");
      return updated;
    };
  }

  private async allocate(taskId: Id, key: Id, beforeAllocate?: () => void): Promise<TaskWorktreeTarget | null> {
    const spec = this.read(key);
    if (!spec) return null;
    const task = this.liveTask(taskId), workspace = this.store.getWorkspace(spec.workspaceId);
    const plane = workOrder(this.store, taskId);
    if (plane) plane.assertBase();
    if (!workspace || workspace.archivedAt || task.workspaceId !== spec.workspaceId) throw new HostError("conflict", "执行项目已变化，不能接入原工作树。");
    if (spec.inheritedFrom && (!spec.ready || !spec.target || spec.manualRemovalHead || missingPath(spec.target.cwd)))
      throw new HostError("conflict", "原任务的工作树已回收或不可用，不能从旧基准重新创建。");
    if (spec.ready && spec.target && !(spec.manualRemovalHead && missingPath(spec.target.cwd))) {
      if (spec.storage) {
        const root = (await git(workspace.path, ["rev-parse", "--show-toplevel"])).trim();
        await verifyWorktreeStorage(join(spec.location ?? dirname(root), basename(spec.storage.directory)), spec.storage);
      }
      // Paths a dispatch added to a ready sparse tree (2026-12-02) are applied before anyone works in it.
      if (plane && !spec.sparsePaths) await ensureFullCheckout(spec.target.cwd, false);
      return pendingSparse(spec) ? this.applySparse(taskId, key, spec, beforeAllocate) : spec.sparsePaths || spec.inheritedFrom ? this.assertCheckout(task, spec) : spec.target;
    }
    const checkoutCommit = spec.manualRemovalHead ?? spec.baseCommit;
    const retryBudget = await this.initialBudget(spec, workspace);
    const [root, resolved] = await Promise.all([
      git(workspace.path, ["rev-parse", "--show-toplevel"]).then((v) => v.trim()),
      git(workspace.path, ["rev-parse", "--verify", `${spec.baseCommit}^{commit}`]).then((v) => v.trim()).catch(() => ""),
    ]);
    if (resolved !== spec.baseCommit) throw new HostError("conflict", "批准的工作树基准已不可用。");
    if (checkoutCommit !== spec.baseCommit && !ancestor(workspace.path, spec.baseCommit, checkoutCommit)) throw new HostError("conflict", "找不到手动回收前的工作树提交。");
    if (!spec.target && spec.branch) {
      const branchHead = await git(workspace.path, ["rev-parse", "--verify", `refs/heads/${spec.branch}^{commit}`]).then((v) => v.trim()).catch(() => "");
      if (!isObjectId(branchHead) || !ancestor(workspace.path, spec.baseCommit, branchHead)) throw new HostError("conflict", "所选本地分支已不包含批准的工作树基准。");
    }
    const within = relative(await realpath(root), await realpath(workspace.path));
    if (isAbsolute(within) || within === ".." || within.startsWith(`..${sep}`)) throw new HostError("conflict", "项目目录不在批准基准所属仓库内。");
    const name = `${basename(root)}-amo-${spec.id}`;
    beforeAllocate?.();
    const { location, storage } = spec.target ? spec :
      await newWorktreePlacement(name, this.store, resolveProjectWorktreeSettings(this.store, workspace.id).location);
    if (location && relative(location, await realpath(location).catch(() => ""))) throw new HostError("conflict", "原工作树位置不可用或已重定向。");
    const dir = join(location ?? dirname(root), name);
    const target: TaskWorktreeTarget = { id: spec.id, cwd: join(dir, "worktree", within), baseCommit: spec.baseCommit };
    if (spec.target && relative(spec.target.cwd, target.cwd) !== "") throw new HostError("conflict", "项目路径已变化，请核对原工作树位置。");
    const checkout = join(storage?.directory ?? dir, "worktree");
    beforeAllocate?.();
    const allocating = this.read(key);
    if (this.owner(taskId) !== key || allocating?.id !== spec.id || !this.sameTaskScope(task, this.liveTask(taskId))) throw new HostError("conflict", "分配工作树期间任务归属已变化。");
    if (retryBudget) {
      if (JSON.stringify(spec) !== JSON.stringify(allocating)) throw new HostError("conflict", "重试期间工作树范围已变化，请重试。");
      allocating.sparsePolicy = retryBudget();
    }
    // Persist the intended directory before git creates it so recovering the same intent cannot create another checkout.
    this.save(key, { ...allocating, target, ...(location && { location }), ...(storage && { storage }) });
    const release = reserveWorktree(storage);
    try {
      await prepareWorktreeDirectory(dir, storage);
      if (relative(dirname(checkout), await realpath(dirname(checkout))) || relative(dirname(checkout), await realpath(dir))) {
        throw new HostError("conflict", "工作树父目录已指向其他位置，未创建工作树。");
      }
      const checkoutRoot = localGit(checkout, "rev-parse", "--show-toplevel");
      const creating = !checkoutRoot || !samePath(checkoutRoot, checkout);
      if (creating) {
        beforeAllocate?.();
        if (storage && !spec.sparsePaths) await createRefsCheckout(this.store, root, storage, checkoutCommit);
        else {
          await git(workspace.path, ["worktree", "add", "--detach", ...(spec.sparsePaths ? ["--no-checkout"] : []), "--", checkout, checkoutCommit], undefined, 180_000);
        }
      } else if (storage && !spec.sparsePaths) {
        await checkGitInstall(storage);
        await resumeLegacyCheckout(this.store, root, workspace.path, checkout, checkoutCommit);
      }
      if (allocating.sparsePaths) {
        if (localGit(checkout, "rev-parse", "HEAD") !== checkoutCommit) throw new HostError("conflict", "待准备的稀疏工作树基准已变化。");
        await setSparsePaths(checkout, within, allocating.sparsePaths, false, allocating.sparsePolicy, true, () => {
          beforeAllocate?.();
          checkWorktreeMount(storage);
          if (this.owner(taskId) !== key || this.read(key)?.id !== spec.id || !this.sameTaskScope(task, this.liveTask(taskId))) throw new HostError("conflict", "分配工作树期间任务归属已变化。");
        });
        target.sparsePaths = allocating.sparsePaths;
        target.sparseRevision = (spec.target?.sparseRevision ?? 0) + 1;
      } else {
        await ensureFullCheckout(checkout, creating);
      }
      // A project folder the base commit does not have yet (new in its repository) starts empty in the checkout, sparse or full.
      await mkdir(target.cwd, { recursive: true });
      const current = this.liveTask(taskId), fresh = this.spec(taskId);
      if (this.owner(taskId) !== key || !fresh || fresh.id !== spec.id || !this.sameTaskScope(task, current)) throw new HostError("conflict", "分配工作树期间任务归属已变化。");
      this.assertCheckout(current, fresh, true);
      this.save(key, { ...fresh, target, storage, ready: true, applying: undefined, manualRemovalHead: undefined });
      rememberDirectWorktree(this.store, { cwd: target.cwd, baseCommit: spec.baseCommit, checkout, directory: dir, storage, sparse: !!spec.sparsePaths, scopeGuard: !!spec.sparsePolicy }, workspace,
        key.replace(/^lead:/, "").split(":")[0]!, plane ? "plane" : key.startsWith("lead:") ? "lead" : "task");
      this.changed(taskId);
      return target;
    } finally { release?.(); }
  }

  /** Preflight can reject a request without leaving a poisoned scope. Save the intent immediately before Git writes,
   * then acknowledge only the inputs actually checked, even if a concurrent dispatch recorded more paths. */
  private async applySparse(taskId: Id, key: Id, spec: WorktreeSpec, assertCaller?: () => void, added: string[] = []): Promise<TaskWorktreeTarget> {
    const task = this.liveTask(taskId);
    const target = this.assertCheckout(task, spec, true);
    const root = localGit(target.cwd, "rev-parse", "--show-toplevel");
    if (!root || !spec.sparsePaths) throw new HostError("conflict", "无法定位执行工作树。");
    const paths = mergedPaths(spec, added);
    const recheck = () => {
      assertCaller?.();
      const current = this.liveTask(taskId), fresh = this.read(key);
      if (this.owner(taskId) !== key || !this.sameTaskScope(task, current) || !fresh?.ready || fresh.id !== spec.id ||
          fresh.target?.cwd !== target.cwd || !fresh.sparsePaths || fresh.reclamation || this.reclaiming.has(key))
        throw new HostError("conflict", "任务已离开此共享工作树或工作树已回收。");
      this.assertSparseOrder(taskId, fresh);
      this.assertCheckout(current, fresh, true);
      return fresh;
    };
    await setSparsePaths(root, relative(root, target.cwd), paths, false, spec.sparsePolicy, false, () => {
      const fresh = recheck();
      const wanted = mergedPaths(fresh, added);
      // Two disjoint requests may each fit but their union may not. Retry against the newly admitted request.
      if (added.length && (fresh.sparsePolicy?.maxFiles || fresh.sparsePolicy?.maxMiB)) {
        const measured = new Set(paths);
        if (wanted.some(path => !measured.has(path))) throw new HostError("conflict", "预览期间另有任务扩大了检出范围，请重新预览。");
      }
      this.save(key, { ...fresh, sparsePaths: wanted, applying: true });
    });
    const fresh = recheck();
    const same = target.sparsePaths?.length === paths.length && paths.every((p, i) => target.sparsePaths![i] === p);
    const next = same ? target : { ...target, sparsePaths: paths, sparseRevision: (target.sparseRevision ?? 0) + 1 };
    this.save(key, { ...fresh, applying: undefined, target: next });
    this.changed(taskId);
    return next;
  }

  expand(taskId: Id, value: unknown, assertCaller?: () => void, expected?: SparseBinding): Promise<TaskWorktreeTarget> {
    return this.track(() => this.expandQueued(taskId, value, assertCaller, expected));
  }

  private async expandQueued(taskId: Id, value: unknown, assertCaller?: () => void, expected?: SparseBinding): Promise<TaskWorktreeTarget> {
    const added = normalizeSparsePaths(value);
    const key = this.owner(taskId), prior = this.opening.get(key), original = this.read(key);
    // A preview belongs to one specific checkout. After an await the same member might
    // point at another lead's ready tree at exactly the same Git commit.
    const checkBinding = (spec: WorktreeSpec | null) => {
      if (expected && (expected.owner !== key || expected.id !== spec?.id || expected.cwd !== spec.target?.cwd ||
          (expected.revision !== undefined && expected.revision !== (spec.target.sparseRevision ?? 0)))) {
        throw new HostError("conflict", "工作树归属或检出范围已变化，请重新预览。");
      }
    };
    checkBinding(original);
    const operation = (async () => {
      await prior?.catch(() => undefined);
      assertCaller?.();
      const spec = this.read(key);
      checkBinding(spec);
      if (this.owner(taskId) !== key || !spec?.ready || spec.id !== original?.id || !spec.sparsePaths || spec.reclamation || this.reclaiming.has(key))
        throw new HostError("conflict", "这张执行卡没有可追加路径的稀疏工作树。");
      return this.applySparse(taskId, key, spec, expected ? () => { assertCaller?.(); checkBinding(this.read(key)); } : assertCaller, added);
    })();
    this.opening.set(key, operation);
    try { return await operation; } finally { if (this.opening.get(key) === operation) this.opening.delete(key); }
  }

  private sameTaskScope(before: Task, after: Task): boolean {
    return before.workspaceId === after.workspaceId && before.topicId === after.topicId && before.managerTaskId === after.managerTaskId;
  }

  private liveTask(taskId: Id, { includeCompletedArchives = false } = {}): Task {
    const task = this.store.getTask(taskId);
    if (!task) throw new HostError("not_found", "找不到工作树所属任务。");
    if (!(includeCompletedArchives ? retainsDelivery(task) : !task.archivedAt && !task.remote) || (task.topicId && this.store.getTopic(task.topicId)?.archivedAt !== null)) throw new HostError("conflict", "任务或专题已归档或不可用。");
    return task;
  }

  private assertCheckout(task: Task, spec: WorktreeSpec, allowPending = false): TaskWorktreeTarget {
    const target = spec.target, workspace = this.store.getWorkspace(spec.workspaceId);
    if (!target || !workspace || workspace.archivedAt || task.workspaceId !== workspace.id) throw new HostError("conflict", "任务的独立工作树尚未可用。");
    if (!allowPending && pendingSparse(spec)) throw new HostError("conflict", "稀疏工作树尚有路径未通过检出核对，请先重试补齐。");
    checkWorktreeMount(spec.storage);
    const paths = localGit(target.cwd, "rev-parse", "--path-format=absolute", "--git-common-dir", "--git-dir", "--show-toplevel", "--verify", "HEAD^{commit}")?.split(/\r?\n/);
    if (spec.storage && !samePath(paths?.[2] ?? "", join(spec.storage.directory, "worktree"))) {
      throw new HostError("conflict", "任务的 ReFS 工作树无法访问，请检查原来的卷和工作树目录。");
    }
    if (!paths || paths.length !== 4) throw new HostError("conflict", "独立工作树已不可用或不再包含批准的基准。");
    const [dest, admin, checkout, head] = paths;
    if (spec.inheritedFrom) {
      const entry = recordedWorktreeAt(this.store, target.cwd)?.record;
      // Archiving the previous holder also updates releasedAt. It is a cleanup timestamp, not a revocation.
      if (!entry || entry.rollbackBlocked) throw new HostError("conflict", "原工作树未登记或不可用，请核对原任务。");
      if (entry.taskId !== spec.inheritedFrom || entry.workspaceId !== workspace.id || entry.projectPath !== workspace.path)
        throw new HostError("conflict", "原任务的工作树归属或项目已变化，不能继续使用。");
      if (entry.baseCommit !== spec.baseCommit || !checkout || !samePath(checkout, entry.checkout) || worktreeId(entry.checkout) !== spec.id)
        throw new HostError("conflict", "原工作树的目录或基准提交已变化，不能继续使用。");
    }
    const source = cachedCommonDir(workspace.path);
    if (!source || !dest || !admin || !samePath(source, dest) || samePath(source, admin) || (head !== spec.baseCommit && !ancestor(target.cwd, spec.baseCommit, head, dest))) throw new HostError("conflict", "独立工作树已不可用或不再包含批准的基准。");
    if (spec.sparsePaths && (!checkout || !withinPath(checkout, target.cwd) || relative(realpathSync(target.cwd), target.cwd) ||
        (spec.projectPath && spec.projectPath !== workspace.path) ||
        (allowPending && localGit(checkout, "config", "--bool", "--default", "false", "--get", "core.sparseCheckout") !== "true"))) {
      throw new HostError("conflict", "稀疏工作树的目录或检出方式已变化，请核对后重试。");
    }
    if (!allowPending && spec.sparsePaths && checkout) assertSparseCoverage(checkout, target.cwd, spec.sparsePaths, spec.sparsePolicy, { admin, head });
    return target;
  }

  private requiresIntegration(taskId: Id, spec: WorktreeSpec, prerequisiteId: Id): boolean {
    if (this.spec(prerequisiteId)?.id === spec.id) return false;
    if (spec.prerequisites.includes(prerequisiteId)) return true;
    const plane = workOrder(this.store, taskId);
    if (!plane) return false;
    const result = this.accepted(taskId, prerequisiteId);
    if (result) return !!result.worktrees?.some((tree) => !!tree.changedPaths?.length || (!!tree.headCommit && tree.headCommit !== tree.baseCommit));
    return !!this.spec(prerequisiteId);
  }

  private waiting(taskId: Id, spec: WorktreeSpec, recheckGit = false) {
    const dependencies = new Set(this.liveDependencies(taskId));
    return [...dependencies].filter((id) => this.requiresIntegration(taskId, spec, id)).flatMap((prerequisiteTaskId) => {
      const result = this.accepted(taskId, prerequisiteTaskId);
      const valid = spec.receipts.some((r) => r.prerequisiteTaskId === prerequisiteTaskId && r.prerequisiteResultId === result?.id && r.worktreeId === spec.id &&
        (r.verification === "reviewed" || (r.verification === "git" && (!recheckGit || (r.evidence.kind === "commit" && !!spec.target && ancestor(spec.target.cwd, r.evidence.commit))))));
      return valid ? [] : [{ prerequisiteTaskId, prerequisiteResultId: result?.id ?? null }];
    });
  }

  /**
   * The checkout a lead's session reads in: its top lead's shared tree only. A lead that was an execution card keeps
   * running in its project, its old checkout stays as evidence (decision C); null then, and for a tree not ready.
   */
  prepareLead(taskId: Id): Promise<TaskWorktreeTarget | null> {
    return this.sharesTree(taskId) ? this.prepare(taskId) : Promise.resolve(null);
  }

  /** A lead's session may run in its top lead's shared tree, read-only (2026-12-02), and in no other checkout. */
  isLeadCheckout(taskId: Id, cwd: string): boolean {
    const spec = this.spec(taskId), task = this.store.getTask(taskId);
    if (!task?.lead || !spec?.ready || !this.sharesTree(taskId)) return false;
    return samePath(cwd, this.assertCheckout(this.liveTask(taskId), spec).cwd);
  }

  view(taskId: Id): TaskWorktreeIntegrations {
    if (!this.store.getTask(taskId)) throw new HostError("not_found", "找不到工作树所属任务。");
    const spec = this.spec(taskId);
    return { taskId, worktree: spec?.ready && !spec.reclamation?.removed ? spec.target ?? null : null, ...(spec && this.owner(taskId) !== taskId ? { shared: true as const } : {}), waiting: spec ? this.waiting(taskId, spec) : [], receipts: spec?.receipts ?? [] };
  }

  assertStartable(taskId: Id, cwd?: string, work = true): void {
    this.assertWorktree(taskId, cwd, work);
  }

  /** A legacy coordinator may read from the original project. Only the approved shared lead tree permits writes. */
  assertOrderLeadWrite(taskId: Id, cwd: string): void {
    this.assertWorktree(taskId, cwd, true, { includeCompletedArchives: false, orderLead: true });
  }

  private assertWorktree(taskId: Id, cwd: string | undefined, work: boolean, options?: { includeCompletedArchives: boolean; orderLead?: boolean }): TaskWorktreeTarget | undefined {
    if (this.reclaiming.has(this.owner(taskId))) throw new HostError("conflict", "工作树正在回收，请稍后重试。");
    const spec = this.spec(taskId);
    const plane = workOrder(this.store, taskId);
    if (options?.orderLead && (!plane || !plane.leadTree || !this.store.getTask(taskId)?.lead ||
        this.owner(taskId) !== this.sharedKey(plane) || !spec?.ready || spec.reclamation?.removed)) {
      throw new HostError("conflict", "请使用工单批准的主控共享工作树。");
    }
    if (plane) {
      if (work) plane.assertBase();
      // Only dispatched members have membership records. The root owns the approval itself.
      if (!(options?.orderLead && taskId === plane.rootTaskId) && !plane.hasMember(taskId)) throw new HostError("conflict", "此执行任务不属于当前批准的 工单计划。");
      if (!plane.usesWorktree) {
        if (spec || (cwd !== undefined && !samePath(cwd, plane.projectPath))) throw new HostError("conflict", "此 Plane 执行任务须使用接单时选定的项目目录。");
        return;
      }
      // Older Plane worktrees were allocated only to workers. A local coordinator reads in the approved project directory.
      if (!spec && !plane.leadTree && this.store.getTask(taskId)?.leadMode === "local") {
        if (cwd !== undefined && !samePath(cwd, plane.projectPath)) throw new HostError("conflict", "此 Plane 主控须在接单时选定的项目目录中只读运行。");
        return;
      }
      if (!spec || spec.baseCommit !== plane.baseCommit) throw new HostError("conflict", "此执行任务没有当前 工单批准版本的独立工作树。");
    }
    if (!spec) {
      assertDirectSparseReady(this.store, cwd, taskId);
      return;
    }
    const task = this.liveTask(taskId, options), target = this.assertCheckout(task, spec);
    if (!spec.ready || (cwd !== undefined && !samePath(cwd, target.cwd))) throw new HostError("conflict", "请使用任务已分配的独立工作树执行。");
    if (!work) return target;
    const waiting = this.waiting(taskId, spec, true);
    if (waiting.length) throw new HostError("conflict", `等待接入前置改动：${waiting.map((r) => this.store.getTask(r.prerequisiteTaskId)?.title ?? r.prerequisiteTaskId).join("、")}。`, { reason: "worktree-integration-pending", taskId, waiting });
    return target;
  }

  add(taskId: Id, input: WorktreeIntegrationInput): WorktreeIntegrationReceipt {
    this.liveTask(taskId);
    if (!input || typeof input !== "object" || ![input.operationId, input.prerequisiteTaskId, input.prerequisiteResultId, input.worktreeId].every((s) => typeof s === "string" && s.trim() === s && s.length > 0 && s.length <= 200) || !input.evidence || !["commit", "patch", "manual"].includes(input.evidence.kind)) throw new HostError("bad_request", "请提供操作 ID、前置任务、已验收交付、工作树及接入证据。");
    const { operationId, prerequisiteTaskId, prerequisiteResultId, worktreeId } = input;
    const evidence = input.evidence.kind === "commit" ? { kind: "commit" as const, commit: input.evidence.commit } : { kind: input.evidence.kind, evidenceRef: input.evidence.evidenceRef };
    if (evidence.kind === "commit" ? !isObjectId(evidence.commit) : typeof evidence.evidenceRef !== "string" || !evidence.evidenceRef.trim() || evidence.evidenceRef.length > 4000) throw new HostError("bad_request", "接入证据须为完整提交编号，或可核对的补丁／人工验证引用。");
    return this.store.transaction(() => {
      const spec = this.spec(taskId);
      if (!spec) throw new HostError("conflict", "任务没有已分配的独立工作树。");
      const previous = spec.receipts.find((r) => r.operationId === operationId);
      if (previous) {
        if (previous.prerequisiteTaskId === prerequisiteTaskId && previous.prerequisiteResultId === prerequisiteResultId && previous.worktreeId === worktreeId && JSON.stringify(previous.evidence) === JSON.stringify(evidence)) return previous;
        throw new HostError("conflict", "接入操作 ID 已用于其他参数。", { reason: "operation-conflict", operationId });
      }
      const target = this.assertCheckout(this.liveTask(taskId), spec), result = this.accepted(taskId, prerequisiteTaskId);
      if (!spec.ready || target.id !== worktreeId || !this.requiresIntegration(taskId, spec, prerequisiteTaskId) || !this.liveDependencies(taskId).includes(prerequisiteTaskId) || result?.id !== prerequisiteResultId) throw new HostError("conflict", "任务、工作树或前置交付已变化，请刷新后登记接入证据。");
      if (evidence.kind === "commit") {
        const source = result.worktrees?.find((wt) => wt.headCommit === evidence.commit && wt.baseCommit !== evidence.commit && !wt.workingTreeDirty);
        if (!source || !ancestor(target.cwd, evidence.commit)) throw new HostError("conflict", "该提交须来自当前已验收前置交付，并已接入此工作树。");
      }
      const receipt: WorktreeIntegrationReceipt = { operationId, taskId, prerequisiteTaskId, prerequisiteResultId, worktreeId, evidence, recordedAt: now(), verification: evidence.kind === "commit" ? "git" : "needs-review" };
      this.save(this.owner(taskId), { ...spec, receipts: [...spec.receipts, receipt] });
      this.changed(taskId);
      return receipt;
    });
  }

  review(taskId: Id, operationId: Id, input: WorktreeIntegrationReviewInput): WorktreeIntegrationReceipt {
    if (!input || typeof input.accept !== "boolean" || typeof input.review !== "string" || !input.review.trim() || input.review.length > 4000) throw new HostError("bad_request", "请提供接入验收意见及通过或退回操作。");
    return this.store.transaction(() => {
      this.liveTask(taskId);
      const spec = this.spec(taskId), old = spec?.receipts.find((r) => r.operationId === operationId);
      if (!spec || !old) throw new HostError("not_found", "找不到这份接入记录。");
      if (old.verification !== "needs-review" || spec.id !== old.worktreeId || input.prerequisiteResultId !== old.prerequisiteResultId || !this.liveDependencies(taskId).includes(old.prerequisiteTaskId) || this.accepted(taskId, old.prerequisiteTaskId)?.id !== old.prerequisiteResultId) throw new HostError("conflict", "接入证据已处理或前置交付已变化，请刷新。");
      this.assertCheckout(this.liveTask(taskId), spec);
      const receipt: WorktreeIntegrationReceipt = { ...old, verification: input.accept ? "reviewed" : "returned", review: { text: input.review.trim(), reviewedAt: now() } };
      this.save(this.owner(taskId), { ...spec, receipts: spec.receipts.map((row) => row.operationId === operationId ? receipt : row) });
      this.changed(taskId);
      return receipt;
    });
  }

  async prepareDelivery(task: Task, session: Session): Promise<PreparedDeliveryVerifier | undefined> {
    const plane = workOrder(this.store, task.id);
    if (task.lead) {
      if (task.managerTaskId) return;
      if (plane?.sharedTree && task.id === plane.rootTaskId) {
        const spec = this.read(this.sharedKey(plane));
        if (!spec?.ready || !spec.target) return;
        const target = this.assertCheckout({ ...task, workspaceId: spec.workspaceId }, spec);
        const prepared = await computeBatchDiff([{ target, kind: "plane" }]);
        const fn: PreparedDeliveryVerifier = (current, source, input) => this.verifyDelivery(current, source, input, undefined, prepared);
        fn.prepared = prepared;
        return fn;
      }
      if (!plane) {
        const trees = this.leadTrees(task);
        if (!trees.length) return;
        const prepared = await computeBatchDiff(trees.map(({ target }) => ({ target, kind: "topic-frozen" as const })));
        const fn: PreparedDeliveryVerifier = (current, source, input) => this.verifyDelivery(current, source, input, undefined, prepared);
        fn.prepared = prepared;
        return fn;
      }
      return;
    }
    if (!session.cwd) return;
    const own = this.spec(task.id);
    if (!own) assertDirectSparseReady(this.store, session.cwd, task.id);
    if (!own?.ready || !own.target || !samePath(own.target.cwd, session.cwd)) return;
    const owner = this.owner(task.id);
    if (plane ? !plane.usesWorktree : owner === task.id) return;
    const target = this.assertCheckout(task, own);
    const diff = await computeDiff(target, plane ? "plane" : "topic");
    const prepared: PreparedDiffs = new Map([[diffKey(target, diff.kind), diff]]);
    const fn: PreparedDeliveryVerifier = (current: Task, source: Session, input: unknown) => {
      const next = this.spec(current.id), order = workOrder(this.store, current.id);
      if (task.id !== current.id || session.id !== source.id || !this.sameTaskScope(task, current) || current.lead || !source.cwd || !samePath(source.cwd, target.cwd) ||
          owner !== this.owner(current.id) || !next?.ready || next.id !== own.id || next.reclamation?.removed || next.baseCommit !== own.baseCommit ||
          order?.planHash !== plane?.planHash || order?.usesWorktree !== plane?.usesWorktree)
        throw new HostError("conflict", "计算差异期间任务或会话已变化，请重新提交。");
      return this.verifyDelivery(current, source, input, diff, prepared);
    };
    fn.prepared = prepared;
    return fn;
  }

  /** Pre-compute worktree evidence diffs off-thread before entering acceptance transactions. */
  async prepareAcceptance(task: Task, result: TaskResult): Promise<PreparedDiffs> {
    const jobs: Array<{ target: TaskWorktreeTarget; kind: PreparedDiffKind }> = [];
    const plane = workOrder(this.store, task.id);
    if (plane) {
      const exact = task.id === plane.rootTaskId || !plane.sharedTree || !!result.earlyUnity;
      const evidence = { includeCompletedArchives: true };
      for (const row of result.worktrees ?? []) {
        const spec = this.spec(row.taskId);
        if (!spec?.ready || spec.baseCommit !== row.baseCommit) continue;
        if (!exact && this.owner(row.taskId) !== row.taskId) continue;
        try {
          const target = this.assertWorktree(row.taskId, row.cwd, true, evidence);
          if (target) jobs.push({ target, kind: "plane" });
        } catch { /* Let the transactional check report the exact conflict. */ }
      }
    } else if (task.lead && !task.managerTaskId) {
      try {
        for (const { target } of this.leadTrees(task)) jobs.push({ target, kind: "topic-frozen" });
      } catch { /* Let the transactional check report the exact conflict. */ }
    }
    return computeBatchDiff(jobs);
  }

  verifyDelivery(task: Task, session: Session, input: unknown, prepared?: PreparedDiff, batch?: PreparedDiffs): TaskWorktreeEvidence[] | undefined {
    const changes = (target: TaskWorktreeTarget, kind: PreparedDiffKind, head: string | null) => {
      if (prepared) {
        if (prepared.kind !== kind || prepared.target.id !== target.id || prepared.target.cwd !== target.cwd ||
            prepared.target.baseCommit !== target.baseCommit || prepared.target.sparseRevision !== target.sparseRevision || prepared.head !== head)
          throw new HostError("conflict", "计算差异期间工作树或提交已变化，请重新提交。");
        return prepared.changes;
      }
      return reusePrepared(batch, target, kind, head);
    };
    if (input !== undefined && (!Array.isArray(input) || input.length > 100)) throw new HostError("bad_request", "工作树证据必须是最多 100 项的列表。");
    const rows: TaskWorktreeEvidence[] = input as TaskWorktreeEvidence[] | undefined ?? [];
    const own = this.spec(task.id);
    if (!own) assertDirectSparseReady(this.store, session.cwd, task.id);
    const plane = workOrder(this.store, task.id);
    if (plane && !task.lead) {
      const target = this.assertWorktree(task.id, session.cwd ?? "", true);
      if (!plane.usesWorktree) {
        if (rows.length) throw new HostError("conflict", "此 Plane 执行任务在项目目录交付，请在验证记录中说明实际改动。");
        return;
      }
      if (!own || !target) throw new HostError("conflict", "Plane 执行任务缺少已批准的独立工作树。");
      const headCommit = localGit(target.cwd, "rev-parse", "--verify", "HEAD^{commit}");
      if (!headCommit) throw new HostError("conflict", "无法确认 Plane 执行工作树的实际提交。");
      const integrations = own.receipts.filter((row) => (row.verification === "git" || row.verification === "reviewed") &&
        this.liveDependencies(task.id).includes(row.prerequisiteTaskId) && this.accepted(task.id, row.prerequisiteTaskId)?.id === row.prerequisiteResultId);
      return [{ taskId: task.id, sessionId: session.id, cwd: target.cwd, baseCommit: own.baseCommit, headCommit, ...changes(target, "plane", headCommit), ...(integrations.length ? { integrations } : {}) }];
    }
    const verified = rows.map((row) => {
      const taskId = row?.taskId, source = typeof taskId === "string" ? this.store.getTask(taskId) : undefined;
      const submittedBy = typeof row?.sessionId === "string" ? this.store.getSession(row.sessionId) : undefined;
      const spec = source ? this.spec(source.id) : null;
      if (source && !spec && (source.id === task.id || task.lead && isManagedBy(this.store.listTasks(), source.id, task.id, { includeCompletedArchives: true }))) {
        throw new HostError("conflict", `任务 ${source.id} 没有分配 AMO 工作树。请省略 worktrees 中该卡的记录，在 verification 说明项目目录和核对版本。已有交付可用 task_read_result 的 worktrees 分段查询。`);
      }
      if (!source || !submittedBy || submittedBy.taskId !== source.id || !spec?.ready || typeof row.cwd !== "string" || row.baseCommit !== spec.baseCommit) throw new HostError("conflict", "工作树证据与实际任务、会话或批准基准不匹配。");
      const target = this.assertCheckout(source, spec);
      if (!submittedBy.cwd || !samePath(row.cwd, target.cwd) || !samePath(submittedBy.cwd, target.cwd)) throw new HostError("conflict", "工作树证据与实际执行目录不匹配。");
      if (task.id !== source.id) {
        const accepted = this.accepted(task.id, source.id);
        if (!task.lead || !isManagedBy(this.store.listTasks(), source.id, task.id, { includeCompletedArchives: true }) || !accepted?.worktrees?.some((r) => r.sessionId === row.sessionId && r.headCommit === row.headCommit)) throw new HostError("conflict", "汇总只能引用本范围内当前已验收的工作树证据。");
      } else if (submittedBy.id !== session.id) throw new HostError("conflict", "只能登记实际交付会话的工作树证据。");
      const commit = row.headCommit;
      if (commit !== undefined && (!isObjectId(commit) || !ancestor(target.cwd, commit) || !ancestor(target.cwd, spec.baseCommit, commit))) throw new HostError("conflict", "证据提交不在批准基准及实际工作树的提交范围内。");
      // A card in a shared tree records what the tree holds whether or not it lists the row itself, and the Host reads its
      // commit too: an older commit beside the current files would describe neither.
      const sharedOwn = !task.lead && source.id === task.id && this.owner(task.id) !== task.id;
      const head = sharedOwn ? localGit(target.cwd, "rev-parse", "--verify", "HEAD^{commit}") : commit;
      return { taskId: source.id, sessionId: submittedBy.id, cwd: target.cwd, baseCommit: spec.baseCommit, ...(head ? { headCommit: head } : {}), ...(sharedOwn ? changes(target, "topic", head ?? null) : {}) };
    });
    // A lead changes no files: its own submission cites accepted cards, or the Plane root's frozen shared tree.
    if (own && !verified.length && !task.lead) {
      const target = this.assertCheckout(task, own);
      if (!own.ready || !session.cwd || !samePath(session.cwd, target.cwd)) throw new HostError("conflict", "交付未来自任务已分配的独立工作树。");
      const head = localGit(target.cwd, "rev-parse", "--verify", "HEAD^{commit}");
      // In a top lead's shared tree the commit says little: the card's files are what the tree holds at its delivery.
      verified.push({ taskId: task.id, sessionId: session.id, cwd: target.cwd, baseCommit: own.baseCommit, ...(head ? { headCommit: head } : {}), ...(this.owner(task.id) !== task.id ? changes(target, "topic", head) : {}) });
    }
    // The top lead's final delivery freezes each of its trees (2026-12-02); the person's acceptance checks them unchanged.
    const frozen = !task.lead || task.managerTaskId || plane ? [] : this.leadTrees(task).map(({ spec, target }) => {
      const head = localGit(target.cwd, "rev-parse", "--verify", "HEAD^{commit}");
      if (!head) throw new HostError("conflict", "无法读取总主控执行树的实际提交。");
      // Git Review opens a tree through a session in that project whose directory is the tree: the lead's own, or the
      // latest one there (an archived card's too). Without one the row keeps the lead's session and the UI offers no review.
      const inTree = session.cwd && samePath(session.cwd, target.cwd) ? session : this.store.listSessions()
        .filter((item) => item.workspaceId === spec.workspaceId && !!item.cwd && (item.cwd === target.cwd || samePath(item.cwd, target.cwd))).at(-1) ?? session;
      return { taskId: task.id, sessionId: inTree.id, workspaceId: spec.workspaceId, cwd: target.cwd, baseCommit: spec.baseCommit, headCommit: head, title: "总主控执行树", ...changes(target, "topic-frozen", head) };
    });
    // A row the lead lists for its own tree gives way to the frozen one.
    if (frozen.length) return [...verified.filter((row) => row.taskId !== task.id), ...frozen];
    return verified.length ? verified : undefined;
  }

  /**
   * A registered top lead's ready trees, one per project: its own project first, then the others in the order they were
   * added. A project archived since keeps its tree in the delivery while the checkout is still on disk.
   */
  private leadTrees(task: Task): Array<{ spec: WorktreeSpec; target: TaskWorktreeTarget }> {
    if (!usesLeadTree(this.store, task.id)) return [];
    const workspaces = this.store.listWorkspaces();
    return [...workspaces.filter((item) => item.id === task.workspaceId), ...workspaces.filter((item) => item.id !== task.workspaceId)].flatMap((workspace) => {
      const spec = this.read(this.leadKey(task.id, workspace.id));
      if (spec?.target && pendingSparse(spec)) throw new HostError("conflict", "主控稀疏工作树尚有路径未通过检出核对，请先重试补齐。");
      if (!spec?.ready || !spec.target) return [];
      if (!workspace.archivedAt) return [{ spec, target: this.assertCheckout({ ...task, workspaceId: workspace.id }, spec) }];
      const checkout = localGit(spec.target.cwd, "rev-parse", "--show-toplevel");
      if (!checkout) return [];
      if (spec.sparsePaths) assertSparseCoverage(checkout, spec.target.cwd, spec.sparsePaths, spec.sparsePolicy);
      return [{ spec, target: spec.target }];
    });
  }

  /** The person accepts the top lead's trees as frozen at its final delivery: a later change needs a new delivery. */
  assertLeadTreeEvidence(task: Task, rows: readonly TaskWorktreeEvidence[], prepared?: PreparedDiffs): void {
    if (!task.lead || task.managerTaskId || workOrder(this.store, task.id)) return;
    const frozen = rows.filter((row) => row.taskId === task.id && row.changeDigest);
    const trees = this.leadTrees(task);
    for (const { spec, target } of trees) {
      const row = frozen.find((item) => samePath(item.cwd, target.cwd));
      const head = row ? localGit(target.cwd, "rev-parse", "--verify", "HEAD^{commit}") : null;
      const actual = row && reusePrepared(prepared, target, "topic-frozen", head);
      if (!row || !actual || row.baseCommit !== spec.baseCommit || head !== row.headCommit ||
          actual.changeDigest !== row.changeDigest || actual.workingTreeDirty !== row.workingTreeDirty) {
        throw new HostError("conflict", "总主控执行树在最终交付后又有改动，请退回并让总主控重新汇总。");
      }
    }
    if (frozen.some((row) => !trees.some(({ target }) => samePath(row.cwd, target.cwd)))) throw new HostError("conflict", "交付记录的总主控执行树已不在，请退回并重新汇总。");
  }

  captureSharedDelivery(row: TaskWorktreeEvidence, prepared?: PreparedDiffs): TaskWorktreeEvidence {
    const spec = this.spec(row.taskId);
    if (!spec?.ready || this.owner(row.taskId) === row.taskId) throw new HostError("conflict", "工单共享执行树未就绪。");
    const target = this.assertCheckout(this.liveTask(row.taskId), spec);
    if (!samePath(row.cwd, target.cwd) || row.baseCommit !== spec.baseCommit) throw new HostError("conflict", "交付与工单共享执行树不匹配。");
    const headCommit = localGit(target.cwd, "rev-parse", "--verify", "HEAD^{commit}");
    if (!headCommit) throw new HostError("conflict", "无法读取工单共享执行树的实际提交。");
    return { ...row, headCommit, ...reusePrepared(prepared, target, "plane", headCommit) };
  }

  assertPlaneEvidence(rows: readonly TaskWorktreeEvidence[], exact = true, prepared?: PreparedDiffs): void {
    for (const row of rows) {
      const spec = this.spec(row.taskId);
      if (!spec?.ready || spec.baseCommit !== row.baseCommit) throw new HostError("conflict", "Plane 执行工作树或批准基准已变化。");
      const evidence = { includeCompletedArchives: true };
      const target = this.assertWorktree(row.taskId, row.cwd, true, evidence);
      if (!target) throw new HostError("conflict", "Plane 执行工作树不可用。");
      // Accepted children describe their own review point. Only the root freezes the final shared tree.
      if (!exact && this.owner(row.taskId) !== row.taskId) continue;
      const head = localGit(target.cwd, "rev-parse", "--verify", "HEAD^{commit}");
      const actual = reusePrepared(prepared, target, "plane", head);
      if (!row.changeDigest || !samePath(row.cwd, target.cwd) || head !== row.headCommit ||
          actual.changeDigest !== row.changeDigest || actual.workingTreeDirty !== row.workingTreeDirty) throw new HostError("conflict", "工作树改动与已提交的证据不同，请退回并从实际执行任务重新提交。");
    }
  }
}
