import { HostError } from "../../core/shared.js";
import type { Store } from "../../store/store.js";
import { reviewRoot } from "../repository/review-repository.js";
import { checkSnapshotOwners, type SnapshotFiles } from "./working-snapshot-owners.js";
import { freezeWorkingSnapshot, releaseWorkingSnapshot, type WorkingSnapshot, type WorkingSnapshotInput } from "./working-snapshot.js";

export const SNAPSHOT_LEASES_KEY = "unity.acceptance.snapshots";
type Lease = { workspaceId: string; path: string; snapshot: WorkingSnapshot; cleanupPending?: true };

function claims(snapshot: WorkingSnapshot): SnapshotFiles {
  const { taskId, worktree, changedPaths, testSource } = snapshot;
  return { taskId, worktree, changedPaths: testSource ? [...changedPaths, testSource.file] : changedPaths };
}

/** Persist before publishing the ref: an interruption before enqueue or inside an offline precheck otherwise leaves no run to recover. */
export class WorkingSnapshotLeases {
  private readonly held = new Set<string>();
  private readonly freezing = new Set<SnapshotFiles>();
  private readonly releasing = new Map<string, Promise<void>>();
  private recovery?: Promise<void>;
  constructor(private readonly store: () => Store) {}

  private read(): Lease[] {
    try {
      const rows = JSON.parse(this.store().getKv(SNAPSHOT_LEASES_KEY)?.value ?? "[]") as Lease[];
      if (Array.isArray(rows) && rows.every(row => row && typeof row.workspaceId === "string" && typeof row.path === "string" &&
        typeof row.snapshot?.snapshotId === "string")) return rows;
    } catch { /* Never clear unrecognised ownership data. */ }
    throw new HostError("conflict", "无法核实个人快照的引用归属，请先检查本机的验收数据。");
  }

  async freeze(workspaceId: string, input: WorkingSnapshotInput) {
    let recorded: WorkingSnapshot | undefined;
    const inputs = (paths: readonly string[]) => input.testSource ? [...paths, input.testSource.file] : paths;
    const claim = { taskId: input.taskId, worktree: reviewRoot(input.cwd), changedPaths: inputs(input.paths) };
    const verify = (files: SnapshotFiles) => {
      const rows = this.read();
      const active = rows.filter(({ snapshot: s, cleanupPending }) =>
        !this.releasing.has(s.snapshotId) && (this.held.has(s.snapshotId) || !this.recovery && !cleanupPending));
      checkSnapshotOwners(this.store(), files, [...this.freezing, ...active.map(r => claims(r.snapshot))]);
      return rows;
    };
    verify(claim);
    // Reserve named files synchronously before Git can yield to another request.
    this.freezing.add(claim);
    try {
      return await freezeWorkingSnapshot(input, snapshot => {
        const store = this.store();
        if (store.getWorkspace(workspaceId)?.path !== input.projectPath) throw new HostError("conflict", "冻结期间登记工程已变化。");
        // Newly created or deleted assets can also require metadata. Check the exact frozen set before publication.
        const rows = verify(claims(snapshot));
        store.setKv(SNAPSHOT_LEASES_KEY, JSON.stringify([...rows, { workspaceId, path: input.projectPath, snapshot }]));
        this.held.add(snapshot.snapshotId);
        recorded = snapshot;
      }, paths => {
        // Reserve inferred sidecars too, before the first Git blob is written. The final check still covers later edits.
        const changedPaths = inputs(paths);
        verify({ ...claim, changedPaths });
        claim.changedPaths = changedPaths;
      });
    } catch (error) {
      if (recorded) await this.release(recorded);
      throw error;
    } finally {
      this.freezing.delete(claim);
    }
  }

  private async remove(snapshot: WorkingSnapshot) {
    const row = this.read().find(r => r.snapshot.snapshotId === snapshot.snapshotId && r.snapshot.commit === snapshot.commit);
    const store = this.store();
    if (!row) return;
    const removed = store.getWorkspace(row.workspaceId)?.path === row.path && await releaseWorkingSnapshot(row.path, row.snapshot);
    if (!store.db.isOpen) return;
    // Other freezes can finish while Git is running. Drop only the exact lease we just released.
    const remaining = this.read().filter(r => r.snapshot.snapshotId !== snapshot.snapshotId || r.snapshot.commit !== snapshot.commit);
    // A ref that was replaced or cannot be reached needs a later CAS check, but the canceled request no longer owns any files.
    if (!removed) remaining.push({ ...row, cleanupPending: true });
    if (remaining.length) store.setKv(SNAPSHOT_LEASES_KEY, JSON.stringify(remaining));
    else store.deleteKv(SNAPSHOT_LEASES_KEY);
  }

  release(snapshot: WorkingSnapshot) {
    const id = snapshot.snapshotId, running = this.releasing.get(id);
    if (running) return running;
    const work = this.remove(snapshot).catch(() => {
      // A completed verification must not be retried just because Git cleanup is temporarily unavailable.
      console.warn("个人 Unity 快照的专用引用暂未释放，保留登记以便下次启动核对。");
    }).finally(() => { this.held.delete(id); this.releasing.delete(id); });
    this.releasing.set(id, work);
    return work;
  }

  recover(activeIds: () => ReadonlySet<string>) {
    // The regular queue timer re-enters resume(). Inspect this Host's lease list once; never scan repositories for anonymous refs.
    this.recovery ??= this.reap(activeIds).catch(() => { console.warn("无法核对个人 Unity 快照的引用归属，保留原记录。"); });
  }

  private async reap(activeIds: () => ReadonlySet<string>) {
    const rows = this.read();
    if (!rows.length) return;
    const active = activeIds();
    for (const { snapshot } of rows) if (active.has(snapshot.snapshotId)) this.held.add(snapshot.snapshotId);
    for (const { snapshot } of rows) {
      if (!this.store().db.isOpen) return;
      if (!active.has(snapshot.snapshotId) && !this.held.has(snapshot.snapshotId)) await this.release(snapshot);
    }
  }

  async drain() {
    await Promise.all([this.recovery, ...this.releasing.values()]);
  }
}
