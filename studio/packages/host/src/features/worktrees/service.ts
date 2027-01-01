import { PendingWork } from "../../core/lifecycle.js";
import { lstat, readFile, realpath, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from "node:path";
import { inTurn, isCommon, isObjectId, managementRoot, resolveWorktreeSettings, type Id, type Session, type TaskResult, type StudioWorktreeEntry, type StudioWorktreeKind, type StudioWorktreeRemoval, type WorktreeCleanupResult, type WorktreeDirtyPolicy, type Workspace } from "@amo-studio/protocol";
import { reviewCheckouts, UnityRecordError } from "../../store/review-checkouts.js";
import type { WorkOrder } from "../../store/work-order.js";
import { forEachDispatch } from "../../core/dispatch-queue.js";
import { Feature } from "../../core/feature.js";
import { HostError, sessionMoving } from "../../core/shared.js";
import { pendingExecutionCommand } from "../../store/execution-policy.js";
import { git } from "../repository/git.js";
import { gitBaselineTrees, GIT_BASELINE_ID, GIT_BASELINE_RETAINED } from "../checkout/git-baselines.js";
import { checkoutFree, unityEditorPresent } from "../checkout/occupancy.js";
import { checkWorktreeMount, removeWorktreeDirectory, verifyWorktreeStorage } from "../checkout/refs-worktree.js";
import { DIRECT_WORKTREE_PREFIX, recordedWorktreeById, recordedWorktrees, sessionUsesWorktree, worktreeId, worktreePathKey, type DirectWorktree, type ManagedCheckout } from "../checkout/registry.js";
import { readWorktreeSettings } from "../checkout/settings.js";
import { assertDirectSparseReady, directExpansionBusy, directSparseScope, expandDirectTree } from "../checkout/direct-sparse.js";
import { drainSparseOperations, sparseOperationsBusy } from "../checkout/sparse-operations.js";
import { taskWorktreeOwner } from "../../store/task-worktree.js";
import { previewSelection, requestedSparsePaths, type SparseScope } from "../checkout/sparse-selection.js";
import { searchSparseCheckout } from "../checkout/sparse-search.js";
import { localGit, missingPath } from "../checkout/snapshot.js";
import { botTreeDecision, type BotTreeDecision } from "../checkout/bot-delivery-state.js";
import { verifyBotTreeArchive } from "../checkout/bot-archive.js";
import { parseCheckouts, topicWorktrees, type Checkout } from "./topic.js";
import { WorktreeSizeScan } from "./sizes.js";

type UnityCheckout = { key: string; taskId: Id; source: string; name: string; checkout: string; cwd: string; releasedAt: string | null; busy: boolean };
type Project = Pick<Workspace, "id" | "path" | "name">;
type Registration = { path: string; workspace: Project; taskId?: Id; kind: StudioWorktreeKind; managed?: ManagedCheckout; direct?: DirectWorktree; unity?: UnityCheckout; cwd: string };
type RegisteredCheckout = { entry: StudioWorktreeEntry; registration: Registration; checkout: Checkout; repo: string; sessions?: Session[] };
type RemovalIntent = { inspection: RegisteredCheckout; directoryId: string; gitLink: string };
type Inspection = RegisteredCheckout & { remainder?: RemovalIntent };
type ForceRemoval = { head: string | null };
type RemovalJob = { target: RemovalIntent; error?: string };
const REMOVAL_PREFIX = "worktrees.removal:";
const JOB_PREFIX = "worktrees.force-job:";
const UNITY_RETAINED = "共享 Unity 验收树永久保留，空闲时供下一次验收复用。";
const AUTO_CLEANUP_INITIAL_MS = 30_000;
const AUTO_CLEANUP_INTERVAL_MS = 30 * 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;

function botReclaimAt(decision: BotTreeDecision): number | undefined {
  if (!decision.canRemove || !decision.resultId || !decision.finishedAt || !decision.digest || !decision.baseCommit || !decision.project) return;
  const deadline = Date.parse(decision.finishedAt) + 3 * DAY_MS;
  if (Number.isFinite(deadline)) return deadline;
}

export async function hasLocalChanges(checkoutPath: string, policy: WorktreeDirtyPolicy): Promise<boolean | null> {
  const args = policy === "any"
    ? ["status", "--porcelain=v1", "-z", "--untracked-files=normal", "--ignored=matching", "--ignore-submodules=none"]
    : policy === "uncommitted"
      ? ["status", "--porcelain=v1", "-z", "--untracked-files=normal", "--ignore-submodules=none"]
      : ["status", "--porcelain=v1", "-z", "--untracked-files=no", "--ignore-submodules=none"];
  const status = await git(checkoutPath, args).catch(() => null);
  return status === null ? null : status.length > 0;
}

async function defaultBranchRef(repo: string): Promise<string | null> {
  const originHead = await git(repo, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]).then((out) => out.trim()).catch(() => "");
  if (originHead) {
    const exists = await git(repo, ["rev-parse", "--verify", "--quiet", `${originHead}^{commit}`]).then(() => true, () => false);
    if (exists) return originHead;
  }
  for (const candidate of ["refs/heads/main", "refs/heads/master", "refs/remotes/origin/main", "refs/remotes/origin/master"]) {
    const exists = await git(repo, ["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`]).then(() => true, () => false);
    if (exists) return candidate;
  }
  return null;
}

function contains(root: string, path: string): boolean {
  const child = relative(root, path);
  return !isAbsolute(child) && child !== ".." && !child.startsWith(".." + sep);
}

function isStudioSibling(primary: string, checkout: string): boolean {
  const prefix = basename(primary) + "-amo-";
  const directory = dirname(checkout), name = basename(directory);
  return basename(checkout) === "worktree" && worktreePathKey(dirname(directory)) === worktreePathKey(dirname(primary)) &&
    name.startsWith(prefix) && /^(?:[A-Za-z0-9]{6}|checkout-[0-9a-f-]{36})$/.test(name.slice(prefix.length));
}

function studioCheckoutAncestor(primary: string, cwd: string): string | null {
  for (let path = cwd; dirname(path) !== path; path = dirname(path)) {
    if (isStudioSibling(primary, path)) return path;
  }
  return null;
}

async function checkoutDirectoryId(path: string): Promise<string | null> {
  const info = await lstat(path, { bigint: true });
  return info.isDirectory() && info.ino !== 0n ? `${info.dev}:${info.ino}` : null;
}

async function isRemovalRemainder(intent: RemovalIntent): Promise<boolean> {
  const { path } = intent.inspection.entry;
  try {
    if (worktreePathKey(await realpath(path)) !== worktreePathKey(path) || await checkoutDirectoryId(path) !== intent.directoryId) return false;
    const link = join(path, ".git");
    const info = await lstat(link).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    return !info || (info.isFile() && info.size <= 64 * 1024 && await readFile(link, "utf8") === intent.gitLink);
  } catch { return false; }
}

function removalError(error: unknown): HostError {
  return error instanceof HostError ? error : new HostError("conflict", `无法删除工作树：${error instanceof Error ? error.message : String(error)}`);
}

export class WorktreesFeature extends Feature<"bots" | "taskPlans" | "tasks"> {
  readonly sizes = new WorktreeSizeScan();
  orderReclamation?: (id: Id) => { order: WorkOrder; result: TaskResult; eligible: () => boolean; reclaimAt: string | null } | undefined;
  reviewCheckouts?: () => UnityCheckout[];
  private readonly removing = new Map<Id, string[]>();
  private readonly expanding = new Set<Id>();
  private draining?: Promise<void>;
  private cleaning?: Promise<WorktreeCleanupResult>;
  private stopped = false;
  private readonly manual = new PendingWork();
  get keepsHostAlive(): boolean { return !!this.draining || !!this.cleaning || this.removing.size > 0 || this.manual.busy || sparseOperationsBusy(this.store); }
  private cleanupDelay: ReturnType<typeof setTimeout> | null = null;
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;

  startAutoCleanup(): void {
    if (this.stopped || this.cleanupDelay || this.cleanupTimer) return;
    this.cleanupDelay = setTimeout(() => {
      this.cleanupDelay = null;
      if (!this.store.db.isOpen) return;
      void this.runAutoCleanup("schedule").catch((error: unknown) => this.log(`[worktrees] 自动清理巡检出错：${removalError(error).message}`));
      this.cleanupTimer = setInterval(() => {
        if (!this.store.db.isOpen) { this.stopAutoCleanup(); return; }
        void this.runAutoCleanup("schedule").catch((error: unknown) => this.log(`[worktrees] 自动清理巡检出错：${removalError(error).message}`));
      }, AUTO_CLEANUP_INTERVAL_MS);
      this.cleanupTimer.unref?.();
    }, AUTO_CLEANUP_INITIAL_MS);
    this.cleanupDelay.unref?.();
  }

  stopAutoCleanup(): void {
    if (this.cleanupDelay) { clearTimeout(this.cleanupDelay); this.cleanupDelay = null; }
    if (this.cleanupTimer) { clearInterval(this.cleanupTimer); this.cleanupTimer = null; }
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
    this.sizes.stop();
    this.stopAutoCleanup();
    const results = await Promise.allSettled([this.draining, this.cleaning, this.manual.drain(), drainSparseOperations(this.store)]);
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }

  /** Run automatic worktree cleanup according to global & per-project settings (preserves Git branches and session history). */
  async runAutoCleanup(trigger: "schedule" | "manual" | "session-deleted" | "completed" = "manual", nowMs = Date.now()): Promise<WorktreeCleanupResult> {
    const summary: WorktreeCleanupResult = { checked: 0, removed: [], skipped: 0, errors: [] };
    if (this.stopped || !this.store.db.isOpen || this.cleaning) return summary;
    // No project overrides these two event rules. Do not scan every repository on each task or session event.
    if (trigger === "completed" || trigger === "session-deleted") {
      const rules = readWorktreeSettings(this.store).cleanup;
      if (trigger === "completed" ? !rules.deleteCompleted || rules.completedDays !== 0 : !rules.deleteOnSessionDelete) return summary;
    }
    this.cleaning = this.cleanupPass(trigger, nowMs, summary);
    try { return await this.cleaning; }
    finally { this.cleaning = undefined; }
  }

  private async cleanupPass(trigger: "schedule" | "manual" | "session-deleted" | "completed", nowMs: number, summary: WorktreeCleanupResult) {
    const settings = readWorktreeSettings(this.store);
    const inspections = await this.inspect();
    const defaultRefs = new Map<string, Promise<string | null>>();
    const getDefaultRef = (repo: string) => {
      let p = defaultRefs.get(repo);
      if (!p) { p = defaultBranchRef(repo); defaultRefs.set(repo, p); }
      return p;
    };

    for (const item of inspections) {
      if (this.stopped || !this.store.db.isOpen) break;
      const { entry, registration, checkout, repo } = item;
      // Plane and Unity managed worktrees keep their dedicated retention/evidence lifecycle.
      if (item.remainder || registration.direct?.rollbackBlocked || (entry.kind !== "task" && entry.kind !== "fork" && entry.kind !== "lead")) continue;
      if (this.removing.has(entry.id) || entry.state === "blocked") continue;
      // Delivery can be marked done by an automatic review. Only the user's decision starts this clock.
      const decision = botTreeDecision(this.store, registration.cwd, registration.taskId);
      if (!decision && (entry.kind === "lead" || entry.state === "using")) continue;
      const override = settings.projects[entry.workspaceId];
      if (override?.autoCleanup === "disabled") { summary.skipped++; continue; }
      if (decision) {
        if (trigger !== "manual" && trigger !== "schedule") continue;
        const deadline = botReclaimAt(decision);
        if (deadline === undefined || deadline > nowMs || !this.canAutoRemove(item)) { summary.skipped++; continue; }
        summary.checked++;
        this.reserve(item);
        try {
          if (await this.reclaimBotTree(item, decision)) summary.removed.push({ id: entry.id, name: entry.name, path: entry.path, reason: "已采用或放弃满 3 天，交付归档已核对" });
          else summary.skipped++;
        } catch (error) {
          summary.errors.push({ id: entry.id, name: entry.name, error: removalError(error).message });
        } finally { this.removing.delete(entry.id); }
        continue;
      }
      const resolved = resolveWorktreeSettings(settings, entry.workspaceId);
      const rules = resolved.cleanup;
      const allowByTrigger = trigger === "session-deleted"
        ? rules.deleteOnSessionDelete
        : trigger === "completed"
          ? rules.deleteCompleted && rules.completedDays === 0
          : (rules.deleteOnSessionDelete || rules.deleteMerged || rules.deleteInactive || rules.deleteCompleted || rules.deleteUnchanged);
      if (!allowByTrigger) { summary.skipped++; continue; }

      summary.checked++;
      const dirty = await hasLocalChanges(entry.path, rules.keepDirty);
      if (dirty !== false) { summary.skipped++; continue; }

      const reason = await this.autoCleanupReason(item, rules, getDefaultRef, trigger, nowMs);
      if (!reason) { summary.skipped++; continue; }

      if (this.removing.has(entry.id) || !this.canAutoRemove(item)) { summary.skipped++; continue; }
      this.reserve(item);
      try {
        const canonical = await this.validateCheckout(repo, checkout.path, false);
        const currentHead = (await git(canonical, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
        if (currentHead !== checkout.head) { summary.skipped++; continue; }
        const occupied = await this.occupancy(registration, canonical);
        if (occupied.occupants.length) { summary.skipped++; continue; }
        const stillDirty = await hasLocalChanges(canonical, rules.keepDirty);
        if (this.stopped || stillDirty !== false || !this.canAutoRemove(item) || botTreeDecision(this.store, registration.cwd, registration.taskId)) { summary.skipped++; continue; }
        // When keepDirty is "uncommitted" or "tracked", ignored/untracked files may remain; --force removes only those unguarded files while preserving Git branches.
        const remove = async () => {
          await git(repo, ["worktree", "remove", ...(rules.keepDirty === "any" ? [] : ["--force"]), "--", canonical], undefined, 180_000);
          await this.finishRemoval(registration, entry.id);
        };
        if (registration.managed) await this.f.taskPlans.worktrees.removeManagedCheckout(registration.managed, currentHead, remove);
        else await remove();
        summary.removed.push({ id: entry.id, name: entry.name, path: entry.path, reason });
      } catch (error) {
        summary.errors.push({ id: entry.id, name: entry.name, error: removalError(error).message });
      } finally {
        this.removing.delete(entry.id);
      }
    }
    return summary;
  }

  private isExpanding(id: Id) {
    return this.expanding.has(id) || directExpansionBusy(this.store, id);
  }

  /** Only completed, idle sessions belonging to this delivery may be archived automatically. */
  private idleDelivery(rootId: Id, { registration, checkout }: Inspection) {
    const root = this.store.getTask(rootId);
    if (!root || root.managerTaskId || root.id !== registration.taskId) return;
    const tasks = [root, ...this.f.tasks.management(rootId).descendants];
    const owners = new Set(tasks.map(task => task.id));
    for (const task of tasks) {
      if (task.column !== "done" || task.remote || task.holderSwitch || task.workspaceId !== registration.workspace.id ||
          this.f.tasks.deliveryInProgress(task.id) || this.f.taskPlans.pendingProfileId(task.id) || this.store.getKv("execution.wait:" + task.id)) return;
      for (const s of this.store.listSessions({ taskId: task.id })) {
        if (s.archivedAt) continue;
        if (s.cwd && !contains(checkout.path, s.cwd) && !contains(registration.cwd, s.cwd)) return;
        if (s.runtime === "remote" || sessionMoving(s) || s.pendingHandoff || this.runtime.hasPendingDispatch?.(s.id) || pendingExecutionCommand(this.store, s.id) ||
            this.store.findItems(s.id, "user", { delivery: "held" }, { limit: 1 }).length ||
            this.store.findItems(s.id, "user", { delivery: "waiting" }, { limit: 1 }).length ||
            this.store.findItems(s.id, "question", { state: "pending" }, { limit: 1 }).length ||
            this.store.findItems(s.id, "approval", { state: "pending" }, { limit: 1 }).length ||
            this.store.findItems(s.id, "notice", { "leadOperation.state": "pending" }, { limit: 1 }).length ||
            this.store.findItems(s.id, "notice", { "leadOperation.state": "running" }, { limit: 1 }).length) return;
      }
    }
    return owners;
  }

  private async reclaimBotTree(item: Inspection, decision: BotTreeDecision) {
    const { registration, entry, checkout, repo } = item;
    const { cwd, managed, direct } = registration;
    const { rootId, digest, baseCommit, project } = decision;
    if (!digest || !baseCommit || !project || !(managed || direct) || checkout.locked ||
        worktreePathKey(project) !== worktreePathKey(registration.workspace.path)) return false;
    const current = () => {
      if (this.stopped || !this.store.db.isOpen || readWorktreeSettings(this.store).projects[entry.workspaceId]?.autoCleanup === "disabled") return false;
      const live = botTreeDecision(this.store, cwd, registration.taskId);
      return live?.canRemove && live.rootId === rootId && live.finishedAt === decision.finishedAt && live.resultId === decision.resultId &&
        live.project === project && live.baseCommit === baseCommit && live.digest === digest;
    };
    const closing = this.idleDelivery(rootId, item);
    if (!closing || (await this.occupancy(registration, entry.path, undefined, closing)).occupants.length) return false;
    const canonical = await this.validateCheckout(repo, checkout.path, false);
    // The archive is scoped to the assigned project. It cannot cover siblings in a larger repository.
    if (worktreePathKey(await realpath(cwd)) !== worktreePathKey(canonical)) return false;
    const storage = managed?.storage ?? direct?.storage;
    if (storage) await verifyWorktreeStorage(direct?.directory ?? dirname(cwd), storage);
    const intent = await this.removalIntent(item, canonical);
    if (!intent) return false;
    const admin = (await git(canonical, ["rev-parse", "--absolute-git-dir"])).trim();
    const safeIndex = async () => {
      if (!current() || !this.canAutoRemove(item) || !await isRemovalRemainder(intent)) return false;
      // A file in the index may differ from both the delivered file and HEAD. The archive only covers disk content.
      if (!admin || ["locked", "index.lock", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_START", "rebase-merge", "rebase-apply", "sequencer"]
          .some(name => !missingPath(join(admin, name)))) return false;
      if (await git(canonical, ["diff", "--cached", "--name-only", "--ignore-submodules=none", "-z", checkout.head, "--"])) return false;
      return (await git(canonical, ["rev-parse", "--verify", "HEAD^{commit}"])).trim() === checkout.head && !unityEditorPresent(canonical, true);
    };
    const saved = () => verifyBotTreeArchive(this.store, cwd, rootId, decision.resultId, digest);
    if (!await safeIndex() || !await saved() || !current()) return false;
    const idle = () => {
      const owners = this.idleDelivery(rootId, item);
      return owners && owners.size === closing.size && [...owners].every(id => closing.has(id));
    };
    // A task archive would also hide the delivery from the original chat. Release the completed sessions only.
    const open = () => [...closing].flatMap(taskId => this.store.listSessions({ taskId }).filter(s => !s.archivedAt));
    const sessions = open();
    for (const session of sessions) {
      if (session.parentId) continue;
      if (!current() || !idle()) return false;
      await this.f.tasks.archiveSessions([session]);
    }
    if (open().length || !idle()) return false;
    // Keep the committed base of the archived delta even if this was a detached checkout.
    await git(repo, ["update-ref", `refs/amo/removed-worktrees/${entry.id}/${checkout.head}`, checkout.head]);
    const occupied = await this.occupancy(registration, canonical, undefined, closing);
    if (occupied.occupants.length || !await safeIndex()) return false;
    const remove = async () => {
      // Closing a session and retaining its commit can take time. Recheck the archive including
      // ignored outputs after those steps, inside the final managed checkout reservation.
      if (!await saved() || !await isRemovalRemainder(intent) || !current() || !idle() || open().length)
        throw new HostError("conflict", "交付内容、目录或占用状态已变化，保留工作树。");
      this.store.setKv(REMOVAL_PREFIX + entry.id, JSON.stringify(intent));
      await git(repo, ["worktree", "remove", "--force", "--", canonical], undefined, 180_000);
      await this.finishRemoval(registration, entry.id);
    };
    if (managed) await this.f.taskPlans.worktrees.removeManagedCheckout(managed, checkout.head, remove);
    else await remove();
    this.store.deleteKv(REMOVAL_PREFIX + entry.id);
    return true;
  }

  /** The list is a snapshot. A failed expansion can leave a clean Git status and a pending receipt
   * while cleanup is checking the branch, so re-read both records immediately before removal. */
  private canAutoRemove({ entry, registration }: RegisteredCheckout): boolean {
    if (this.isExpanding(entry.id)) return false;
    const direct = recordedWorktreeById(this.store, entry.id)?.record;
    if (registration.direct && (!direct || direct.cwd !== registration.cwd || direct.taskId !== registration.taskId)) return false;
    if (direct?.rollbackBlocked || direct?.sparseState?.pendingPaths) return false;
    if (registration.managed) {
      const current = this.f.taskPlans.worktrees.managedCheckouts().find(row => row.key === registration.managed!.key);
      if (!current?.ready || current.busy || current.id !== registration.managed.id || current.cwd !== registration.cwd) return false;
    }
    if (!entry.sparse && !direct?.sparse) return true;
    const admin = localGit(entry.path, "rev-parse", "--absolute-git-dir");
    return !!admin && missingPath(join(admin, "amo-sparse-pending.json"));
  }

  private async autoCleanupReason(
    item: Inspection,
    rules: ReturnType<typeof resolveWorktreeSettings>["cleanup"],
    getDefaultRef: (repo: string) => Promise<string | null>,
    trigger: "schedule" | "manual" | "session-deleted" | "completed",
    nowMs: number,
  ): Promise<string | null> {
    const { entry, registration, checkout, repo } = item;
    const sessions = item.sessions ?? [];
    if (rules.deleteOnSessionDelete && sessions.length === 0 && (!registration.taskId || !this.store.getTask(registration.taskId))) {
      return "关联会话已删除";
    }
    if (trigger === "session-deleted") return null;

    if (rules.deleteCompleted) {
      const task = registration.taskId ? this.store.getTask(registration.taskId) : undefined;
      const completed = (task && (task.column === "done" || !!task.archivedAt)) || (sessions.length > 0 && sessions.every((s) => !!s.archivedAt));
      if (completed) {
        const doneAt = [entry.releasedAt, task?.archivedAt, task?.updatedAt].filter((v): v is string => !!v).sort().at(-1);
        const elapsed = doneAt ? nowMs - Date.parse(doneAt) : 0;
        if (rules.completedDays === 0 || (Number.isFinite(elapsed) && elapsed >= rules.completedDays * DAY_MS)) {
          return rules.completedDays === 0 ? "会话已搞定（立即清理）" : `会话已搞定超过 ${rules.completedDays} 天`;
        }
      }
    }
    if (trigger === "completed") return null;

    if (rules.deleteMerged && entry.state === "ready") {
      return "提交已合并到其他分支";
    }
    if (rules.deleteUnchanged) {
      const defRef = await getDefaultRef(repo);
      if (defRef) {
        const ahead = await git(repo, ["rev-list", "--count", `${defRef}..${checkout.head}`]).then((out) => Number(out.trim())).catch(() => NaN);
        if (ahead === 0) return "相较默认分支无新增提交";
      }
    }
    if (rules.deleteInactive) {
      const lastActive = [entry.releasedAt, ...sessions.flatMap((s) => [s.updatedAt, s.endedAt, s.archivedAt])].filter((v): v is string => !!v).sort().at(-1);
      if (lastActive) {
        const elapsed = nowMs - Date.parse(lastActive);
        if (Number.isFinite(elapsed) && elapsed >= rules.inactiveDays * DAY_MS) {
          return `工作树闲置超过 ${rules.inactiveDays} 天`;
        }
      }
    }
    return null;
  }

  /** Also check physical paths behind junctions. A missing Git row does not release a registered checkout. */
  async assertVolumeIdle(letter: string, release: boolean, volumeId: string) {
    const root = letter + ":\\";
    const onVolume = async (path: string) => contains(root, path) || contains(root, await realpath(path).catch(() => path));
    const busy = (what: string) => new HostError("conflict", root + " 仍有占用或登记，请先核对「" + what + "」。");
    for (const session of this.store.listSessions()) {
      if (session.cwd && session.runtime !== "remote" && sessionUsesWorktree(this.store, session) && await onVolume(session.cwd)) throw busy(session.title || session.cwd);
    }
    if (release) {
      for (const project of this.store.listWorkspaces()) if (await onVolume(project.path)) throw busy(project.name || project.path);
    }
    const trees = await this.list();
    const listed = new Set<string>();
    for (const tree of trees) {
      if (!await onVolume(tree.path)) continue;
      // Retention prevents deletion. It does not mean an idle checkout owns an open Editor.
      const retained = tree.kind === "baseline" || tree.kind === "unity" && tree.reason === UNITY_RETAINED;
      if (release || tree.removal || tree.occupants.length || tree.state === "using" || tree.state === "blocked" && !retained) throw busy(tree.name || tree.path);
      listed.add(worktreePathKey(tree.path));
    }
    const entries = [
      ...recordedWorktrees(this.store).map(({ record }) => record),
      ...this.f.taskPlans.worktrees.managedCheckouts(),
      ...(this.reviewCheckouts?.() ?? reviewCheckouts(this.store)),
    ];
    for (const entry of entries) {
      const path = "storage" in entry && entry.storage ? join(entry.storage.directory, "worktree") : "checkout" in entry ? entry.checkout : entry.cwd;
      const onDisk = await onVolume(path);
      // Managed cleanup retains its target for a future restore. Only ignore an absent, idle tree.
      if ("ready" in entry && entry.ready === false && !entry.busy && !entry.sparse?.pending && missingPath(path)) continue;
      if ("storage" in entry && entry.storage && (entry.storage.volumeId.toLowerCase() === volumeId.toLowerCase()) !== onDisk) throw busy(path);
      if (!onDisk) continue;
      if ("busy" in entry && entry.busy) throw busy(path);
      if ("releasedAt" in entry && entry.releasedAt && missingPath(path)) continue;
      if (!release && "busy" in entry && !entry.busy && "checkout" in entry && missingPath(path)) continue;
      if (release || !listed.has(worktreePathKey(await realpath(path).catch(() => path)))) throw busy(path);
    }
  }

  forTopic(topicId: Id, detail: Id | null) {
    return topicWorktrees(this.store, topicId, id => this.f.taskPlans.worktrees.canvasAssignment(id), detail);
  }

  async list(workspaceId?: Id, measure = false): Promise<StudioWorktreeEntry[]> {
    const listing: StudioWorktreeEntry[] = [];
    const roots = measure && !workspaceId ? new Map<Id, string>() : undefined;
    const entries = new Map((await this.inspect({ workspaceId, listing, roots })).map(({ entry }) => [entry.id, entry]));
    for (const row of listing) entries.set(row.id, row);
    for (const { target, error } of this.jobs()) {
      const original = target.inspection.entry;
      if (workspaceId && original.workspaceId !== workspaceId) continue;
      const entry = entries.get(original.id) ?? original;
      entries.set(entry.id, { ...entry, removal: { id: entry.id, error } });
      if (error === undefined) roots?.delete(entry.id);
    }
    if (roots && !this.stopped) this.sizes.start(roots);
    return [...entries.values()];
  }

  private jobs(): RemovalJob[] {
    return this.store.listKv(JOB_PREFIX).map(({ value }) => JSON.parse(value) as RemovalJob);
  }

  removals(): StudioWorktreeRemoval[] {
    return this.jobs().map(({ target, error }) => ({ id: target.inspection.entry.id, error }));
  }

  resumeRemovals(): void {
    if (this.stopped || !this.store.db.isOpen) return;
    const pending = this.jobs().filter((job) => job.error === undefined);
    for (const { target: { inspection } } of pending) this.reserve(inspection);
    if (this.draining || !pending.length) return;
    this.draining = Promise.resolve().then(() => this.drainRemovals()).catch((error: unknown) => this.log(`[worktrees] 后台删除队列出错：${removalError(error).message}`));
  }

  private async drainRemovals(): Promise<void> {
    try {
      // Full Unity trees can saturate the disk even with a single Git process.
      while (!this.stopped && this.store.db.isOpen) {
        const job = this.jobs().find((row) => row.error === undefined);
        if (!job) break;
        const initial = job.target.inspection;
        const id = initial.entry.id;
        try {
          await this.removeSelected(initial, true, job.target);
          if (this.store.db.isOpen) this.store.deleteKv(JOB_PREFIX + id);
        } catch (error) {
          if (this.store.db.isOpen) {
            this.store.setKv(JOB_PREFIX + id, JSON.stringify({ ...job, error: removalError(error).message } satisfies RemovalJob));
          }
        } finally { this.removing.delete(id); }
      }
    } finally {
      this.draining = undefined;
      if (this.store.db.isOpen && this.jobs().some((row) => row.error === undefined)) this.resumeRemovals();
    }
  }

  private reserve({ entry, registration }: RegisteredCheckout): void {
    this.removing.set(entry.id, [entry.path, registration.cwd]);
  }

  assertAvailable(path: string | undefined): void {
    this.assertNotRemoving(path);
    assertDirectSparseReady(this.store, path);
  }

  assertNotRemoving(path: string | undefined): void {
    if (path && [...this.removing.values()].some((paths) => paths.some((checkout) => contains(checkout, path)))) {
      throw new HostError("conflict", "工作树正在删除，请稍后再打开会话。");
    }
  }

  /** Resolve the same registration used by the inventory. Never let the UI name a filesystem path or choose a task. */
  private async sparseTarget(id: string, head: unknown) {
    if (!/^[0-9a-f]{64}$/.test(id) || !isObjectId(head)) throw new HostError("bad_request", "请指定工作树及列表中的版本。");
    const invalid = () => new HostError("conflict", "工作树已变化、被锁定或不再可用，请刷新列表。");
    // A search must not wake every other project. Older recovered trees can lack the direct registration.
    const workspaceId = recordedWorktreeById(this.store, id)?.record.workspaceId;
    const [row] = await this.inspect({ id, workspaceId, force: true });
    if (!row || row.remainder || !row.entry.sparse || row.entry.head !== head || row.checkout.locked || row.registration.unity) throw invalid();
    const { managed, direct, cwd } = row.registration;
    const assertCurrent = () => {
      // Shutdown closes admission through manual.drain(). Already written files still need the
      // final ownership check and acknowledgement before the database can be closed.
      if (this.removing.has(id) || this.store.getKv(JOB_PREFIX + id)) throw invalid();
      this.assertNotRemoving(cwd);
    };
    assertCurrent();
    const trees = this.f.taskPlans.worktrees;
    if (managed) {
      // In a cross-project topic the lead's task id refers to its home project, not necessarily this checkout.
      const task = trees.checkoutMembers(managed.key).find(t => t.workspaceId === managed.workspaceId && !t.archivedAt && !t.remote);
      if (!task) throw new HostError("conflict", "这棵工作树没有可用的所属任务。");
      const info = trees.sparseContext(task.id);
      if (!info || info.id !== managed.id || info.owner !== managed.key || info.cwd !== cwd || worktreeId(info.checkout) !== id) throw invalid();
      const expected = { id: managed.id, owner: managed.key, cwd, revision: info.revision };
      const recheck = () => {
        assertCurrent();
        if (taskWorktreeOwner(this.store, task.id) !== expected.owner) throw invalid();
      };
      const scope: SparseScope = { ...info, within: relative(info.checkout, cwd), includeGitmodules: false,
        binding: { tree: id, workspace: managed.workspaceId, task: task.id } };
      return { scope, cwd, head, assertCurrent: recheck, expand: (paths: string[], check: () => void) => trees.expand(task.id, paths, check, expected) };
    }
    if (!direct?.sparse || (direct.kind !== "fork" && direct.kind !== "task") || worktreeId(direct.checkout) !== id) throw invalid();
    const scope: SparseScope = { ...await directSparseScope(this.store, direct), binding: { tree: id, workspace: direct.workspaceId, task: direct.taskId } };
    return { scope, cwd, head, assertCurrent, expand: (paths: string[], check: () => void) => expandDirectTree(this.store, DIRECT_WORKTREE_PREFIX + id, paths, check, direct) };
  }

  searchSparse(id: string, args: Record<string, unknown>) {
    return this.manual.track(async () => {
      const { cwd, assertCurrent } = await this.sparseTarget(id, args.head);
      const result = await searchSparseCheckout(cwd, args as Parameters<typeof searchSparseCheckout>[1]);
      assertCurrent();
      if (result.head !== args.head) throw new HostError("conflict", "工作树版本已变化，请刷新列表。");
      return result;
    });
  }

  private async sparsePlan(id: string, args: Record<string, unknown>) {
    const target = await this.sparseTarget(id, args.head);
    const paths = requestedSparsePaths(args, target.scope.policy);
    const assertVersion = () => {
      target.assertCurrent();
      if (localGit(target.scope.checkout, "rev-parse", "HEAD") !== args.head) throw new HostError("conflict", "工作树版本已变化，请重新预览。");
    };
    const plan = await previewSelection(target.scope, paths, target.head);
    assertVersion();
    return { target, paths, plan, assertVersion };
  }

  previewSparse(id: string, args: Record<string, unknown>) {
    return this.manual.track(async () => (await this.sparsePlan(id, args)).plan);
  }

  expandSparse(id: string, args: Record<string, unknown>) {
    return this.manual.track(async () => {
      if (this.stopped || this.expanding.has(id)) throw new HostError("conflict", "工作树暂不可用，请稍后重试。");
      this.expanding.add(id);
      try {
        const { target, paths, plan, assertVersion } = await this.sparsePlan(id, args);
        if (!paths.length) throw new HostError("bad_request", "请指定要追加的文件、目录或文件组。");
        if (plan.revision !== args.revision) throw new HostError("conflict", "路径或检出范围已变化，请重新预览。");
        if (plan.blocked) throw new HostError("bad_request", plan.blocked);
        await target.expand(paths, assertVersion);
        return { ok: true as const };
      } finally { this.expanding.delete(id); }
    });
  }

  noteArchivedSession(session: Session, backgroundEndedAt?: string): void {
    if (!session.cwd || !session.archivedAt || session.runtime === "remote" || sessionUsesWorktree(this.store, session)) return;
    const releasedAt = [session.archivedAt, session.endedAt, backgroundEndedAt].filter((value): value is string => !!value).sort().at(-1)!;
    for (const { key, record } of recordedWorktrees(this.store)) {
      if (releasedAt > (record.releasedAt ?? "") && (contains(record.checkout, session.cwd) || contains(record.cwd, session.cwd))) {
        this.store.setKv(key, JSON.stringify({ ...record, releasedAt }));
      }
    }
  }

  private assertManualRemoval(registration: Registration) {
    if (botTreeDecision(this.store, registration.cwd, registration.taskId))
      throw new HostError("conflict", "机器人工作树由交付流程管理。采用或放弃满 3 天后，系统会核对归档与占用再回收。");
  }

  private async removalCandidate(id: Id, force?: ForceRemoval): Promise<Inspection | undefined> {
    if (id.startsWith(GIT_BASELINE_ID)) throw new HostError("conflict", GIT_BASELINE_RETAINED);
    if (!/^[0-9a-f]{64}$/.test(id)) throw new HostError("not_found", "找不到这棵工作树。");
    if (force && !isObjectId(force.head)) throw new HostError("bad_request", "请确认要强制删除的工作树提交。");
    if (this.removing.has(id)) throw new HostError("conflict", "工作树正在删除，请稍后刷新。");
    const [initial] = await this.inspect({ id, force: !!force });
    if (this.isExpanding(id)) throw new HostError("conflict", "正在追加检出，请稍后再删除工作树。");
    if (initial?.registration.kind === "unity") throw new HostError("conflict", UNITY_RETAINED);
    if (initial) this.assertManualRemoval(initial.registration);
    if (this.removing.has(id)) throw new HostError("conflict", "工作树正在删除，请稍后刷新。");
    if (initial && force && force.head !== initial.entry.head) throw new HostError("conflict", "工作树提交已变化，请核对后重新确认。");
    return initial;
  }

  queueRemoval(id: Id, force: ForceRemoval) {
    if (this.stopped) return Promise.reject(new HostError("conflict", "工作台正在关闭。"));
    return this.manual.track(() => this.persistRemoval(id, force));
  }

  private async persistRemoval(id: Id, force: ForceRemoval): Promise<{ ok: true; queued: true }> {
    try {
      const initial = await this.removalCandidate(id, force);
      if (this.stopped) throw new HostError("conflict", "工作台正在关闭。");
      const saved = this.store.getKv(JOB_PREFIX + id);
      const prior = saved && (JSON.parse(saved.value) as RemovalJob);
      const target = initial ? initial.remainder ?? await this.removalIntent(initial, initial.entry.path) : prior?.target;
      if (!target) {
        if (initial) throw new HostError("conflict", "无法确认工作树目录的身份，请刷新后重试。");
        throw new HostError("not_found", "工作树已不存在，请刷新列表。");
      }
      if (target.inspection.entry.head !== force.head) throw new HostError("conflict", "工作树提交已变化，请核对后重新确认。");
      if (this.removing.has(id) || this.isExpanding(id)) throw new HostError("conflict", "工作树正在删除或检出，请稍后刷新。");
      if (this.stopped) throw new HostError("conflict", "工作台正在关闭。");
      this.store.setKv(JOB_PREFIX + id, JSON.stringify({ target } satisfies RemovalJob));
      this.resumeRemovals();
      return { ok: true, queued: true };
    } catch (error) { throw removalError(error); }
  }

  remove(id: Id, force?: ForceRemoval) {
    if (this.stopped) return Promise.reject(new HostError("conflict", "工作台正在关闭。"));
    return this.manual.track(() => this.removeNow(id, force));
  }

  private async removeNow(id: Id, force?: ForceRemoval): Promise<{ ok: true }> {
    const initial = await this.removalCandidate(id, force);
    if (this.stopped) throw new HostError("conflict", "工作台正在关闭。");
    if (!initial) throw new HostError("not_found", "工作树已不存在，请刷新列表。");
    if (this.removing.has(id) || this.isExpanding(id)) throw new HostError("conflict", "工作树正在删除或检出，请稍后刷新。");
    if (!force && initial.entry.state !== "ready") throw new HostError("conflict", initial.entry.reason);
    this.reserve(initial);
    try {
      await this.removeSelected(initial, !!force);
      this.store.deleteKv(JOB_PREFIX + id);
      return { ok: true };
    } catch (error) { throw removalError(error); }
    finally { this.removing.delete(id); }
  }

  private async removeSelected(initial: RegisteredCheckout, force: boolean, target?: RemovalIntent): Promise<void> {
    if (initial.registration.kind === "baseline" || initial.entry.id.startsWith(GIT_BASELINE_ID)) throw new HostError("conflict", GIT_BASELINE_RETAINED);
    if (initial.registration.kind === "unity") throw new HostError("conflict", UNITY_RETAINED);
    const id = initial.entry.id;
    if (this.isExpanding(id)) throw new HostError("conflict", "正在追加检出，请稍后再删除工作树。");
    const [current] = await this.inspect({ id, ignoreOwnRemoval: true, force });
    if (!current && target && await this.completeAbsentRemoval(target)) return;
    if (!current || current.entry.head !== initial.entry.head || current.repo !== initial.repo) {
      throw new HostError("conflict", "工作树已变化，请刷新后确认。");
    }
    if (target && !await isRemovalRemainder(target)) throw new HostError("conflict", "工作树目录已变化，请刷新后重新确认。");
    if (!force && current.entry.state !== "ready") throw new HostError("conflict", current.entry.reason);
    const { registration, checkout, repo } = current;
    this.assertManualRemoval(registration);
    if (registration.kind === "unity") throw new HostError("conflict", UNITY_RETAINED);
    const managed = registration.managed;
    const storage = managed?.storage ?? registration.direct?.storage;
    if (storage) {
      const logical = registration.direct?.directory ?? join(managed?.location ?? dirname(repo), basename(storage.directory));
      if (worktreePathKey(checkout.path) !== worktreePathKey(join(storage.directory, "worktree"))) throw new HostError("conflict", "工作树登记的物理位置已变化。");
      await verifyWorktreeStorage(logical, storage);
    }
    const plane = managed?.kind === "plane" ? this.orderReclamation?.(managed.taskId) : undefined;
    if (managed?.kind === "plane" && (!this.orderReclamation || this.host.platformUnavailable(managed.taskId))) throw new HostError("conflict", "请在装配团队工单的工作台处理工单工作树。");
    if (!force && managed?.kind === "plane") {
      if (!plane) throw new HostError("conflict", "猩球工单的归档或接入状态已变化。");
      const canonical = await this.validateCheckout(repo, checkout.path, false);
      await this.noteRemoval(current, canonical);
      await this.f.taskPlans.worktrees.reclaimPlaneExecution(plane.order, plane.result, plane.eligible, managed.key);
    } else {
      const remove = async (preserveAs?: string) => {
        if (current.remainder) {
          await git(repo, ["update-ref", preserveAs ?? `refs/amo/removed-worktrees/${id}/${checkout.head}`, checkout.head]);
          const registered = parseCheckouts(await git(repo, ["worktree", "list", "--porcelain", "-z"]));
          if (!force || registered.some(({ path }) => worktreePathKey(path) === worktreePathKey(checkout.path)) || !await isRemovalRemainder(current.remainder)) {
            throw new HostError("conflict", "剩余目录已变化，请刷新后核对。");
          }
          await rm(current.entry.path, { recursive: true, force: true });
          await this.finishRemoval(registration, id);
          return;
        }
        const canonical = await this.validateCheckout(repo, checkout.path, !!force);
        const head = (await git(canonical, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
        if (head !== checkout.head) throw new HostError("conflict", "工作树提交已变化，请核对后重新确认。");
        if (force) {
          await git(repo, ["update-ref", preserveAs ?? `refs/amo/removed-worktrees/${id}/${head}`, head]);
        } else {
          const occupied = await this.occupancy(registration, canonical);
          if (occupied.occupants.length) throw new HostError("conflict", "工作树正在使用，请先结束占用。");
          if (!checkoutFree(canonical, head, canonical, false)) {
            throw new HostError("conflict", "工作树的 Git 状态或 Unity 占用已变化，请刷新后确认。");
          }
        }
        await this.noteRemoval(current, canonical, target);
        // Git requires two force flags for a locked checkout.
        await git(repo, ["worktree", "remove", ...(force ? ["--force", "--force"] : []), "--", canonical], undefined, 180_000);
        await this.finishRemoval(registration, id);
      };
      if (managed) {
        const planeResultId = plane?.eligible() && this.f.taskPlans.worktrees.canReclaimPlaneCheckout(plane.order, plane.result, managed.key, checkout.head)
          ? plane.result.id : undefined;
        await this.f.taskPlans.worktrees.removeManagedCheckout(managed, checkout.head, remove, force ? { planeResultId } : undefined);
      } else await remove();
    }
    this.store.deleteKv(REMOVAL_PREFIX + id);
  }

  private async completeAbsentRemoval({ inspection: { entry, registration, checkout, repo } }: RemovalIntent): Promise<boolean> {
    const exists = await lstat(entry.path).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    });
    if (exists) return false;
    const registered = parseCheckouts(await git(repo, ["worktree", "list", "--porcelain", "-z"]));
    if (registered.some(({ path }) => worktreePathKey(path) === worktreePathKey(checkout.path))) return false;
    // Host may have exited after Git finished and before the task's checkout record was updated.
    if (registration.managed && this.store.getKv(REMOVAL_PREFIX + entry.id)) {
      this.f.taskPlans.worktrees.finishInterruptedRemoval(registration.managed, entry.head);
    }
    await this.finishRemoval(registration, entry.id);
    this.store.deleteKv(REMOVAL_PREFIX + entry.id);
    return true;
  }

  private async noteRemoval(inspection: Inspection, canonical: string, expected?: RemovalIntent): Promise<void> {
    // On Windows Git can remove its registration even when an open file prevents directory removal.
    const intent = await this.removalIntent(inspection, canonical);
    if (expected && (!intent || expected.directoryId !== intent.directoryId || expected.gitLink !== intent.gitLink)) {
      throw new HostError("conflict", "工作树目录已变化，请刷新后重新确认。");
    }
    if (intent) this.store.setKv(REMOVAL_PREFIX + inspection.entry.id, JSON.stringify(intent));
  }

  private async removalIntent(inspection: RegisteredCheckout, canonical: string): Promise<RemovalIntent | undefined> {
    const [directoryId, gitLink] = await Promise.all([checkoutDirectoryId(canonical), readFile(join(canonical, ".git"), "utf8")]);
    if (directoryId) return { inspection, directoryId, gitLink };
  }

  private async finishRemoval(registration: Registration, id: Id): Promise<void> {
    if (registration.direct) await removeWorktreeDirectory(registration.direct.directory, registration.direct.storage).catch(() => undefined);
    this.store.deleteKv(DIRECT_WORKTREE_PREFIX + id);
  }

  private async validateCheckout(repo: string, checkout: string, force: boolean): Promise<string> {
    const canonical = await realpath(checkout);
    if (worktreePathKey(checkout) !== worktreePathKey(canonical)) throw new HostError("conflict", "工作树目录已改为指向其他路径。");
    const [source, target, root, admin] = await Promise.all([
      git(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).then((out) => realpath(out.trim())),
      git(canonical, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).then((out) => realpath(out.trim())),
      git(canonical, ["rev-parse", "--show-toplevel"]).then((out) => realpath(out.trim())),
      git(canonical, ["rev-parse", "--absolute-git-dir"]).then((out) => realpath(out.trim())),
    ]);
    if (worktreePathKey(canonical) === worktreePathKey(repo) || worktreePathKey(source) !== worktreePathKey(target) ||
        worktreePathKey(admin) === worktreePathKey(source) || worktreePathKey(root) !== worktreePathKey(canonical)) {
      throw new HostError("conflict", "无法确认该目录是 AMO 登记的独立 Git 工作树。");
    }
    if (!force) {
      const projects = await Promise.all(this.store.listWorkspaces().map((workspace) => realpath(workspace.path).catch(() => workspace.path)));
      if (projects.some((path) => contains(canonical, path))) throw new HostError("conflict", "工作树目录仍登记为项目。");
    }
    return canonical;
  }

  private async inspect({ id: onlyId, workspaceId: onlyWorkspaceId, ignoreOwnRemoval = false, force = false, listing, roots }: { id?: Id; workspaceId?: Id; ignoreOwnRemoval?: boolean; force?: boolean; listing?: StudioWorktreeEntry[]; roots?: Map<Id, string> } = {}): Promise<Inspection[]> {
    const allWorkspaces = this.store.listWorkspaces().filter((workspace) => !isCommon(workspace));
    const workspaces = onlyWorkspaceId ? allWorkspaces.filter((workspace) => workspace.id === onlyWorkspaceId) : allWorkspaces;
    const byId = new Map<Id, Project>(workspaces.map((workspace) => [workspace.id, workspace]));
    const managed = this.f.taskPlans.worktrees.managedCheckouts().filter((entry) => !onlyWorkspaceId || entry.workspaceId === onlyWorkspaceId);
    const direct = recordedWorktrees(this.store).map(({ record }) => record).filter((entry) => !onlyWorkspaceId || entry.workspaceId === onlyWorkspaceId);
    const releaseDates = new Map(direct.map((entry) => [worktreePathKey(entry.checkout), entry.releasedAt]));
    for (const entry of direct) {
      if (!byId.has(entry.workspaceId) && entry.projectPath) byId.set(entry.workspaceId, { id: entry.workspaceId, path: entry.projectPath, name: entry.projectName });
    }
    let unity: UnityCheckout[] = [], registrationIssue: string | undefined;
    try { unity = this.reviewCheckouts?.() ?? reviewCheckouts(this.store); }
    catch (error) {
      // Browsing ordinary repositories remains possible. Removal, cleanup and disk maintenance must
      // never mistake a broken registry for an empty set of protected checkouts.
      if (!listing || !(error instanceof UnityRecordError)) throw error;
      registrationIssue = "Unity 验收登记异常，未能核对全部占用，已暂停回收。";
    }
    const sessions = this.store.listSessions().filter((session) => session.cwd && session.runtime !== "remote" && (!onlyWorkspaceId || session.workspaceId === onlyWorkspaceId));
    const known: Registration[] = [];
    for (const entry of managed) {
      const workspace = byId.get(entry.workspaceId);
      if (workspace) known.push({ path: entry.cwd, cwd: entry.cwd, workspace, taskId: entry.taskId, kind: entry.kind, managed: entry });
    }
    for (const entry of direct) {
      const workspace = entry.projectPath ? { id: entry.workspaceId, path: entry.projectPath, name: entry.projectName } : byId.get(entry.workspaceId);
      if (workspace) known.push({ path: entry.checkout, cwd: entry.cwd, workspace, taskId: entry.taskId, kind: entry.kind, direct: entry });
    }
    for (const entry of unity) {
      const task = this.store.getTask(entry.taskId);
      const workspace = (task && byId.get(task.workspaceId)) ?? workspaces.find((project) => worktreePathKey(project.path) === worktreePathKey(entry.source));
      // A stale ordinary registration must not make the shared runner eligible for cleanup.
      if (workspace && (!onlyWorkspaceId || workspace.id === onlyWorkspaceId)) known.unshift({ path: entry.checkout, cwd: entry.cwd, workspace, taskId: entry.taskId, kind: "unity", unity: entry });
    }

    const resolved = new Map<string, Promise<string | null>>();
    const physical = (path: string) => {
      let pending = resolved.get(path);
      if (!pending) { pending = realpath(path).catch(() => null); resolved.set(path, pending); }
      return pending;
    };
    const [registrations, sessionPaths, projectPaths] = await Promise.all([
      Promise.all(known.map(async (entry) => ({ entry, path: await physical(entry.path) }))),
      Promise.all(sessions.map(async (session) => ({ session, path: await physical(session.cwd!) }))),
      Promise.all(allWorkspaces.map(async (workspace) => await physical(workspace.path) ?? workspace.path)),
    ]);
    const repos = new Map<string, { primary: string; entries: Checkout[]; workspaceIds: Set<Id>; remoteUrl: string | null; defaultBranch: string | null }>();
    const sourceProjects = new Map([...byId.values(), ...known.map((row) => row.workspace)].map((workspace) => [`${workspace.id}:${worktreePathKey(workspace.path)}`, workspace]));
    await forEachDispatch([...sourceProjects.values()], async (workspace) => {
      const entries = parseCheckouts(await git(workspace.path, ["worktree", "list", "--porcelain", "-z"]).catch(() => ""));
      const first = entries[0];
      if (!first) return;
      const root = await physical(first.path);
      if (!root) return;
      const key = worktreePathKey(root);
      const existing = repos.get(key);
      if (existing) existing.workspaceIds.add(workspace.id);
      else {
        const [remoteRaw, defaultRef] = await Promise.all([
          git(root, ["remote", "get-url", "origin"]).then((out) => out.trim() || null).catch(() => null),
          defaultBranchRef(root).catch(() => null),
        ]);
        const defaultBranch = defaultRef?.replace(/^refs\/(heads|remotes\/origin)\//, "") ?? null;
        repos.set(key, { primary: root, entries: entries.slice(1), workspaceIds: new Set([workspace.id]), remoteUrl: remoteRaw, defaultBranch });
      }
    });

    if (listing) {
      const projects = [...repos.values()].flatMap(repo => [...repo.workspaceIds].map(id => ({
        id, name: byId.get(id)?.name ?? basename(repo.primary), repo: repo.primary, common: join(repo.primary, ".git"),
      })));
      listing.push(...await gitBaselineTrees(this.store, projects, onlyWorkspaceId));
    }
    const botsById = new Map(this.f.bots.list().map((bot) => [bot.id, bot]));
    const result: Inspection[] = [];
    const rows = [...repos.values()].flatMap((repo) => repo.entries.map((checkout) => ({ repo, checkout })));
    await forEachDispatch(rows, async ({ repo, checkout }) => {
      const path = await physical(checkout.path);
      if (!path) {
        if (!listing) return;
        const registration = known.find(r => {
          const storage = r.managed?.storage ?? r.direct?.storage;
          return repo.workspaceIds.has(r.workspace.id) && storage && !relative(join(storage.directory, "worktree"), checkout.path);
        });
        if (!registration) return;
        const task = registration.taskId ? this.store.getTask(registration.taskId) : undefined;
        result.push({ registration, checkout, repo: repo.primary, entry: {
          id: worktreeId(checkout.path), kind: registration.kind, name: task?.title ?? basename(dirname(checkout.path)),
          workspaceId: registration.workspace.id, workspace: registration.workspace.name, repoPath: repo.primary, taskId: task?.id,
          owner: task?.title ?? registration.workspace.name, path: normalize(checkout.path), branch: checkout.branch?.replace(/^refs\/heads\//, "") ?? null,
          head: checkout.head, state: "blocked", reason: "原 ReFS 卷或目录不可用，已保留登记。请恢复原磁盘和盘符。",
          occupants: [], releasedAt: null, reclaimAt: null,
        } });
        return;
      }
      const id = worktreeId(path);
      if (onlyId && onlyId !== id) return;
      const users = sessionPaths.filter((entry) => entry.path && contains(path, entry.path)).map((entry) => entry.session);
      const match = registrations.find((row) => {
        if (!row.path || !repo.workspaceIds.has(row.entry.workspace.id)) return false;
        const managed = row.entry.managed;
        if (!managed) return worktreePathKey(row.entry.path) === worktreePathKey(path);
        const registered = managed.storage?.directory ?? join(managed.location ?? dirname(repo.primary), `${basename(repo.primary)}-amo-${managed.id}`);
        return contains(path, row.path) && worktreePathKey(join(registered, "worktree")) === worktreePathKey(path);
      })?.entry;
      // Old standalone checkouts predate registration. Match the Host's directory pattern and an explicit session cwd.
      const legacy = users.find((session) => repo.workspaceIds.has(session.workspaceId));
      const workspace = legacy && byId.get(legacy.workspaceId);
      const alias = legacy && studioCheckoutAncestor(repo.primary, legacy.cwd!);
      const ownAlias = alias && await physical(alias);
      const inferred: Registration | undefined = workspace && legacy && (isStudioSibling(repo.primary, path) || !!ownAlias && worktreePathKey(ownAlias) === worktreePathKey(path))
        ? { path, cwd: legacy.cwd!, workspace, taskId: legacy.taskId ?? undefined, kind: legacy.kind === "fork" ? "fork" as const : "task" as const } : undefined;
      const registration = match ?? inferred;
      if (!registration) return;
      const actual = { ...checkout, path };
      const occupancy = await this.occupancy(registration, path, users);
      const locked = (this.removing.has(id) && !ignoreOwnRemoval) || this.isExpanding(id) || registration.managed?.busy || registration.unity?.busy;
      if (locked) occupancy.occupants.push({ name: "工作树", status: "正在准备、验收或回收" });
      if (registration.direct?.sparseState?.pendingPaths) occupancy.occupants.push({ name: "按需检出", status: "文件范围尚未核对，暂不自动清理" });
      if (registration.direct?.rollbackBlocked) occupancy.occupants.push({ name: "保留目录", status: "启动失败时未能安全回收，请手动核对" });
      const plane = registration.managed?.kind === "plane" ? this.orderReclamation?.(registration.managed.taskId) : undefined;
      const canReclaim = !!(plane && registration.managed && this.f.taskPlans.worktrees.canReclaimPlaneCheckout(plane.order, plane.result, registration.managed.key, checkout.head));
      let unavailable = false;
      try { checkWorktreeMount(registration.managed?.storage ?? registration.direct?.storage, true); }
      catch { unavailable = true; }
      if (!unavailable) roots?.set(id, path);
      const guard = registrationIssue || unavailable ? { state: "blocked" as const, reason: registrationIssue || "工作树原卷不匹配，请恢复原磁盘及盘符。" }
        : await this.gitState(registration, actual, repo.primary, projectPaths, occupancy.occupants.length > 0, canReclaim, force);
      const decision = listing && (registration.kind === "task" || registration.kind === "lead" || registration.kind === "fork")
        ? botTreeDecision(this.store, registration.cwd, registration.taskId) : undefined;
      const deadline = decision && botReclaimAt(decision);
      if (decision && guard.state !== "using" && guard.state !== "blocked" && (!deadline || deadline > Date.now())) {
        guard.state = "blocked";
        guard.reason = deadline ? "机器人交付保留 3 天，到期后核对归档和占用再回收。" : "待本人采用或放弃并保存完整交付后，再计算 3 天保留期。";
      }
      const task = registration.taskId ? this.store.getTask(registration.taskId) : undefined;
      const reviewSession = [...users].sort((a, b) => Number(!!a.archivedAt) - Number(!!b.archivedAt) || b.updatedAt.localeCompare(a.updatedAt))[0];
      const branch = checkout.branch?.replace(/^refs\/heads\//, "") ?? null;
      const name = registration.unity?.name ?? task?.title ?? legacy?.title ?? basename(dirname(path));
      const holder = task?.holderBot ?? task?.executorBot;
      const botId = holder?.id ?? task?.botId;
      const botRecord = botId ? botsById.get(botId) : undefined;
      const bot = botRecord
        ? { id: botRecord.id, name: botRecord.name, avatar: botRecord.avatar ?? null }
        : holder
          ? { id: holder.id, name: holder.name, avatar: holder.avatar ?? null }
          : null;
      const fsCreatedAt = await lstat(path)
        .then((info) => {
          const ts = info.birthtimeMs > 0 ? info.birthtimeMs : info.mtimeMs;
          return ts > 0 ? new Date(ts).toISOString() : null;
        })
        .catch(() => null);
      const createdAt = [task?.createdAt, legacy?.createdAt, ...users.map((s) => s.createdAt), fsCreatedAt]
        .filter((value): value is string => !!value)
        .sort()[0] ?? null;
      result.push({ registration, checkout, repo: repo.primary, sessions: users, entry: { id, kind: registration.kind, name, workspaceId: registration.workspace.id,
        checkoutReceipt: (registration.managed?.storage ?? registration.direct?.storage)?.receipt,
        ...(registration.managed?.sparse ? { sparse: registration.managed.sparse } :
          registration.direct?.sparse && (registration.kind === "task" || registration.kind === "fork") ? { sparse: { pending: !!registration.direct.sparseState?.pendingPaths, shared: false } } : {}),
        workspace: registration.workspace.name, repoPath: repo.primary, remoteUrl: repo.remoteUrl, defaultBranch: repo.defaultBranch,
        owner: task?.title ?? legacy?.title ?? registration.workspace.name,
        ...(task ? { taskId: task.id } : {}), ...(reviewSession ? { sessionId: reviewSession.id } : {}),
        ...(bot ? { bot } : {}),
        path, branch, head: checkout.head,
        ...guard, occupants: occupancy.occupants, createdAt, releasedAt: guard.state === "using" ? null :
          [occupancy.releasedAt, releaseDates.get(worktreePathKey(path))].filter(Boolean).sort().at(-1) ?? null,
        reclaimAt: deadline ? new Date(deadline).toISOString() : guard.state === "ready" ? plane?.reclaimAt ?? null : null } });
    });
    const listed = new Set(result.map(({ entry }) => entry.id));
    const registered = new Set(rows.map(({ checkout }) => worktreePathKey(checkout.path)));
    await forEachDispatch(this.store.listKv(REMOVAL_PREFIX), async ({ value }) => {
      const intent = JSON.parse(value) as RemovalIntent;
      const { inspection } = intent;
      const { entry, checkout, repo } = inspection;
      if (onlyId && onlyId !== entry.id) return;
      if (onlyWorkspaceId && onlyWorkspaceId !== entry.workspaceId) return;
      if (listed.has(entry.id) || registered.has(worktreePathKey(checkout.path)) || !repos.has(worktreePathKey(repo)) || !await isRemovalRemainder(intent)) return;
      const occupancy = await this.occupancy(inspection.registration, entry.path);
      roots?.set(entry.id, entry.path);
      result.push({ ...inspection, remainder: intent, entry: { ...entry, state: "blocked", reclaimAt: null, occupants: occupancy.occupants,
        reason: "Git 已移除工作树登记，目录里还有文件。解除文件占用后可强制清理剩余目录。" } });
    });
    return result.sort((a, b) => a.entry.workspace.localeCompare(b.entry.workspace) || a.entry.name.localeCompare(b.entry.name));
  }

  private async occupancy(registration: Registration, checkout: string, known?: Session[], closing?: ReadonlySet<Id>) {
    const sessions = known ?? (await Promise.all(this.store.listSessions().filter((session) => session.cwd && session.runtime !== "remote")
      .map(async (session) => ({ session, path: await realpath(session.cwd!).catch(() => session.cwd!) }))))
      .filter(({ path }) => contains(checkout, path)).map(({ session }) => session);
    const occupants = sessions.filter((session) => sessionUsesWorktree(this.store, session) &&
      !(session.taskId && !session.archivedAt && closing?.has(session.taskId))).map((session) => ({
      name: session.title || "会话", status: session.writer.startsWith("terminal-") ? "终端占用" : inTurn(session.status) ? "会话运行中" :
        session.archivedAt ? "后台工作运行中" : "会话未归档",
    }));
    const managed = registration.managed;
    const owner = registration.taskId ? this.store.getTask(registration.taskId) : undefined;
    const members = managed ? this.f.taskPlans.worktrees.checkoutMembers(managed.key) : owner ? [owner] : [];
    for (const task of members) {
      if (this.f.tasks.hasStartingSession(task.id)) occupants.push({ name: task.title, status: "会话正在启动" });
      else if (managed && !task.archivedAt && !closing?.has(task.id) && !occupants.some(({ name }) => name === task.title)) occupants.push({ name: task.title, status: "任务仍使用这棵工作树" });
    }
    // A legacy worker may own its checkout. Its archived sessions no longer occupy it, but its lead may still need to verify the delivery.
    if (managed && owner?.completionArchived && managementRoot(this.store.listTasks(), owner.id, { includeCompletedArchives: true })) {
      occupants.push({ name: owner.title, status: "管理树仍需核验交付" });
    }
    if (unityEditorPresent(registration.cwd)) occupants.push({ name: "Unity Editor", status: "编辑器占用" });
    const releasedAt = [...sessions.flatMap((session) => session.archivedAt ? [session.archivedAt, session.endedAt] : []),
      ...(managed ? members.map((task) => task.archivedAt) : []), registration.unity?.releasedAt]
      .filter((value): value is string => !!value).sort().at(-1) ?? null;
    return { occupants, releasedAt };
  }

  private async gitState(registration: Registration, checkout: Checkout, repo: string, projects: string[], occupied: boolean, planeEligible: boolean, force: boolean): Promise<Pick<StudioWorktreeEntry, "state" | "reason">> {
    if (occupied) return { state: "using", reason: "会话、终端或验收仍在使用这棵工作树。" };
    if (registration.kind === "unity") return { state: "blocked", reason: UNITY_RETAINED };
    // Force removal rechecks the confirmed HEAD and directory, so it needn't scan the checkout for local changes.
    if (force) return { state: "blocked", reason: "已确认强制删除工作树。" };
    if (checkout.locked) return { state: "blocked", reason: "工作树已被 Git 锁定。" };
    if (projects.some((path) => contains(checkout.path, path))) return { state: "blocked", reason: "工作树目录仍登记为项目。" };
    if (registration.managed && !registration.managed.ready) return { state: "blocked", reason: "工作树尚未分配完成。" };
    const status = await git(checkout.path, ["status", "--porcelain=v1", "-z", "--untracked-files=normal", "--ignored=matching", "--ignore-submodules=none"]).catch(() => null);
    if (status === null) return { state: "blocked", reason: "无法读取 Git 状态。" };
    if (status) return { state: "dirty", reason: "目录有未提交或未跟踪的文件（包含被忽略的本地文件）。" };
    if (registration.kind === "plane") return planeEligible ? { state: "ready", reason: "工单已归档且交付已接入本地分支。" }
      : { state: "unmerged", reason: "工单尚未归档或当前交付尚未接入本地分支。" };
    const refs = await git(repo, ["for-each-ref", "--contains", checkout.head, "--format=%(refname)", "refs/heads", "refs/remotes"]).catch(() => "");
    if (!refs.trim().split(/\r?\n/).some((ref) => ref && ref !== checkout.branch)) return { state: "unmerged", reason: "未找到包含当前提交的其他本地分支或远端跟踪分支。" };
    return { state: "ready", reason: "当前无占用和本地改动，提交由其他分支保留。" };
  }
}
