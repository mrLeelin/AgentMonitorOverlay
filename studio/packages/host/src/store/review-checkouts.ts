import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { HostError } from "../core/shared.js";
import { REVIEW_ROOT_KEY, REVIEW_RUNS_KEY, unityStorageRoot } from "./review-layout.js";
import type { Store } from "./store.js";

export { REVIEW_ROOT_KEY, REVIEW_RUNS_KEY, unityStorageRoot };

export class UnityRecordError extends HostError {
  constructor(message = "Unity 验收记录损坏，已暂停调度并保留原数据。请核对工作台数据或从备份恢复。") {
    super("conflict", message);
  }
}

/** A broken registry must never look like an empty queue to cleanup, ref recovery or a new writer. */
export function readReviewRuns<T extends { key: string }>(store: Store): T[] {
  const value = store.getKv(REVIEW_RUNS_KEY)?.value;
  if (value === undefined) return [];
  try {
    const rows = JSON.parse(value);
    if (Array.isArray(rows) && rows.every(row => typeof row?.key === "string")) return rows;
  } catch { /* Avoid echoing any private fields from the stored JSON in an error. */ }
  throw new UnityRecordError();
}

export const reviewPathSegment = (value: unknown): value is string => typeof value === "string" && /^[a-z0-9_-]+$/i.test(value);

const temporaryRoots = new WeakMap<Store, string>();

export function reviewCheckoutRoot(store: Store) {
  let data = dirname(store.path);
  if (store.path === ":memory:") {
    // Two independent test or preview hosts must not discover each other's Editor, caches or artifacts.
    data = temporaryRoots.get(store) ?? join(tmpdir(), "amo-studio-sandbox", randomUUID());
    temporaryRoots.set(store, data);
  }
  const layout = store.getKv(REVIEW_ROOT_KEY)?.value;
  const old = layout === undefined && store.getKv(REVIEW_RUNS_KEY)?.value;
  try { return unityStorageRoot(data, layout, !!old && old !== "[]"); }
  catch { throw new UnityRecordError("Unity 验收目录登记无法识别，请先核实数据目录和读取权限。"); }
}

/** Only admission registers a location. Browsing a disabled plugin or its retained worktrees must remain read-only. */
export function claimReviewCheckoutRoot(store: Store) {
  const root = reviewCheckoutRoot(store);
  if (!store.getKv(REVIEW_ROOT_KEY)) store.setKv(REVIEW_ROOT_KEY, basename(root) === "plane-unity" ? "legacy" : "plugin");
  return root;
}

type SavedRun = { key: string; taskId: string; path: string; item: string; project?: string; releasedAt?: string };

/** The worktree inventory must protect retained checkouts even if the runner isn't installed. */
export function reviewCheckouts(store: Store, busy: (key: string) => boolean = () => true) {
  const runs = readReviewRuns<SavedRun>(store);
  if (runs.some(row => !reviewPathSegment(row.key))) throw new UnityRecordError();
  if (!runs.length) return [];
  const root = reviewCheckoutRoot(store);
  return [...new Map(runs.map(run => [run.key, run])).values()].map(run => {
    const checkout = join(root, run.key, "worktree");
    return { key: run.key, taskId: run.taskId, source: run.path, name: run.item + " 全量验收树",
      checkout, cwd: run.project ?? checkout, releasedAt: run.releasedAt ?? null, busy: busy(run.key) };
  });
}
