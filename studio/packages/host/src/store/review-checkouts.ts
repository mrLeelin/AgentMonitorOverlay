import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, join, isAbsolute, relative, resolve } from "node:path";
import { z } from "zod";
import { PLACEMENTS_KEY, unityProjectKey, type UnityBinding } from "./review-layout.js";
import { HostError } from "../core/shared.js";
import type { UnityRefsVolume } from "@amo-studio/protocol";
import { REVIEW_ROOT_KEY, REVIEW_RUNS_KEY, refsProjectDirectory, unityStorageRoot } from "./review-layout.js";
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

type SavedRun = { key: string; taskId: string; path: string; item: string; project?: string; releasedAt?: string; refs?: UnityRefsVolume; id?: string; unityDirectory?: string };

const projectId = z.string().regex(/^[a-f0-9]{24}$/);
const disk = z.strictObject({ drive: z.string().regex(/^[A-Z]$/), id: z.string().regex(/^[a-f0-9]{64}$/), serial: z.string().regex(/^\d{1,20}$/) });
const bindingsSchema = z.array(z.strictObject({
  local: projectId, revision: z.number().int().positive(), anchor: z.string().min(1), switchedAt: z.number().int().positive(),
  key: projectId, refs: disk.optional(),
  backup: z.strictObject({ key: projectId, refs: disk.optional(), commit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/) }).optional(),
}));

// The registered workspace can be the repository, the game itself or a folder between them.
// Resolve from the frozen identity, without probing a repository on every console refresh.
export function registeredProject(row: Pick<SavedRun, "path" | "unityDirectory" | "key" | "refs">, root: string) {
  const dir = row.unityDirectory ?? "";
  if (typeof row.path !== "string" || !isAbsolute(row.path) || typeof dir !== "string" || dir.length > 300 || isAbsolute(dir) ||
      dir && dir.split(/[\\/]/).some(part => !part || part === ".." || part === ".")) return;
  let source = row.path;
  const levels = dir ? dir.split(/[\\/]/).length : 0;
  for (let depth = 0; depth <= levels; depth++) {
    const project = resolve(source, dir), rel = relative(row.path, project);
    if (isAbsolute(rel) || rel.split(/[\\/]/)[0] === "..") break;
    if (row.key === unityProjectKey(project, root, row.refs)) return { source, project, local: unityProjectKey(project, root) };
    source = dirname(source);
  }
}

export function readBindings(store: Store, rows: readonly SavedRun[]): UnityBinding[] {
  const raw = store.getKv(PLACEMENTS_KEY);
  if (!raw) return [];
  try {
    const root = reviewCheckoutRoot(store), seen = new Set<string>();
    const bindings = bindingsSchema.parse(JSON.parse(raw.value));
    for (const entry of bindings) {
      const row = rows.find(r => r.id === entry.anchor);
      if (!row || !isAbsolute(row.path) || seen.has(entry.local)) throw new UnityRecordError();
      seen.add(entry.local);
      const identity = registeredProject(row, root);
      if (!identity || entry.local !== identity.local || entry.key !== unityProjectKey(identity.project, root, entry.refs) ||
          entry.backup && (entry.backup.key === entry.key || entry.backup.key !== unityProjectKey(identity.project, root, entry.backup.refs)))
        throw new UnityRecordError();
    }
    return bindings;
  } catch { throw new UnityRecordError("验收工程迁移登记损坏或位置已变化，请核对数据目录和原卷。"); }
}

/** Include moved checkouts before they have run any tests. Never append a synthetic run to the evidence history. */
export function checkoutInventory<T extends SavedRun>(store: Store, rows: T[], root: string) {
  const entries = new Map(rows.map(r => [r.key, r]));
  const backups = new Set<string>();
  for (const entry of readBindings(store, rows)) {
    const anchor = rows.find(row => row.id === entry.anchor)!;
    for (const location of [entry, entry.backup]) {
      if (!location) continue;
      if (location === entry.backup) backups.add(location.key);
      const { key, refs } = location;
      const project = join(reviewProjectDirectory(root, key, refs), "worktree", anchor.unityDirectory ?? "");
      entries.set(key, { ...(entries.get(key) ?? anchor), key, refs, project });
    }
  }
  return { entries, backups };
}

// Store a drive identity, never an arbitrary destination supplied by a client or a checkout.
export function reviewProjectDirectory(root: string, key: string, refs?: UnityRefsVolume) {
  if (!reviewPathSegment(key)) throw new UnityRecordError();
  if (refs === undefined) return join(root, key);
  try { return refsProjectDirectory(key, refs); }
  catch { throw new UnityRecordError("ReFS 验收工程登记无效，已保留现场。"); }
}

/** The worktree inventory must protect retained checkouts even if the runner isn't installed. */
export function reviewCheckouts(store: Store, busy: (key: string) => boolean = () => true) {
  const runs = readReviewRuns<SavedRun>(store);
  if (runs.some(row => !reviewPathSegment(row.key))) throw new UnityRecordError();
  if (!runs.length) return [];
  const root = reviewCheckoutRoot(store);
  return [...checkoutInventory(store, runs, root).entries.values()].map(run => {
    const checkout = join(reviewProjectDirectory(root, run.key, run.refs), "worktree");
    return { key: run.key, taskId: run.taskId, source: run.path, name: run.item + " 全量验收树",
      checkout, cwd: run.project ?? checkout, releasedAt: run.releasedAt ?? null, busy: busy(run.key) };
  });
}
