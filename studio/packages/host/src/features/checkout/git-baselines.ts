import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { z } from "zod";
import type { GitBaseline, RefsVolume, StudioWorktreeEntry } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { reserveVolume, volumeSerial } from "../../plugins/refs-volumes.js";
import type { Store } from "../../store/store.js";
import { InvalidBaselineLayout, refsBlocks } from "./refs-blocks.js";

const prefix = "refs.git-baseline:";
const id = z.string().regex(/^[a-f0-9]{64}$/);
const schema = z.strictObject({
  key: id, generation: z.string().uuid(), volume: id, drive: z.string().regex(/^[A-Z]$/), serial: z.string().regex(/^\d+$/),
  name: z.string(), commit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/), createdAt: z.number().int().positive(),
  stamp: z.string().regex(/^[A-F0-9]{64}$/), indexHash: id, bytes: z.number().int().nonnegative(),
  sharedBytes: z.number().int().nonnegative().optional(), measuredAt: z.number().int().positive().optional(),
  quarantined: z.literal(true).optional(),
});
type Record = z.infer<typeof schema>;
const issue = () => new HostError("conflict", "Git 基准目录、文件或卷已变化，已保留现场。请核对后重试。");
export class BaselineQuarantined extends HostError {
  constructor() { super("conflict", "Git 基准校验失败，已隔离并保留现场。"); }
}
const queues = new Map<string, Promise<void>>();

// A Store has one writer. Serialize cold starts, rotation and cleanup for the same project only.
export async function withGitBaseline<T>(key: string, fn: () => Promise<T>) {
  const previous = queues.get(key);
  let release!: () => void;
  const next = new Promise<void>(resolve => { release = resolve; });
  queues.set(key, next);
  try { await previous; return await fn(); }
  finally { release(); if (queues.get(key) === next) queues.delete(key); }
}

export function baselineKey(store: Store, common: string, volume: Pick<RefsVolume, "id">) {
  return createHash("sha256").update(JSON.stringify([store.path.toLowerCase(), common.toLowerCase(), volume.id])).digest("hex");
}

function records(store: Store, key = "") {
  return store.listKv(prefix + key).map(row => {
    const data = schema.parse(JSON.parse(row.value));
    if (row.key !== prefix + data.key + ":" + data.generation) throw issue();
    return data;
  }).sort((a,b) => b.createdAt - a.createdAt);
}

export function gitBaselines(store: Store, volumes: RefsVolume[]): GitBaseline[] {
  return records(store).filter(r => !r.quarantined).map(({ volume, stamp, indexHash, serial, ...row }) => ({ ...row, offline: !volumes.some(v => v.id === volume) }));
}

const marker = (row: Record) => JSON.stringify([row.key, row.generation, row.volume, row.commit, row.stamp, row.indexHash]);
const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");
async function indexData(folder: string) {
  const file = join(folder, "index"), stat = await lstat(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 128 * 1024 * 1024) throw issue();
  return readFile(file);
}
const save = (store: Store, row: Record) => store.setKv(prefix + row.key + ":" + row.generation, JSON.stringify(schema.parse(row)));

async function checked(path: string, serial: string) {
  if (!(await lstat(path)).isDirectory() || relative(path, await realpath(path)) || volumeSerial(path) !== serial) throw issue();
}
async function home(root: string, serial: string, create = false) {
  const parent = join(root, "AMO"), base = join(parent, "Baselines");
  await checked(parent, serial);
  if (create) await mkdir(base).catch((e: NodeJS.ErrnoException) => { if (e.code !== "EEXIST") throw e; });
  await checked(base, serial);
  return base;
}

async function owned(root: string, row: Record) {
  const folder = join(await home(root, row.serial), row.key + "-" + row.generation);
  await checked(folder, row.serial);
  const file = join(folder, ".amo-git"), info = await lstat(file);
  if (!info.isFile() || info.nlink !== 1 || info.size > 1024 || await readFile(file, "utf8") !== marker(row) ||
      (await readdir(folder)).sort().join("|") !== ".amo-git|files|index") throw issue();
  const index = await indexData(folder);
  if (digest(index) !== row.indexHash) throw issue();
  await checked(join(folder, "files"), row.serial);
  return { folder, index };
}

// Never recurse through a user-supplied path. New scratch directories are private to a single operation.
export async function privateFolder(parent: string, name: string, serial: string) {
  await checked(parent, serial);
  const path = join(parent, name);
  if (dirname(path) !== parent || basename(path) !== name) throw issue();
  await mkdir(path);
  const identity = await lstat(path, { bigint: true });
  return { path, async discard() {
    await checked(path, serial);
    if (!identity.ino || (await lstat(path, { bigint: true })).ino !== identity.ino) throw issue();
    await rm(path, { recursive: true, maxRetries: 2 });
  } };
}

export const GIT_BASELINE_RETAINED = "Git 基准树永久保留，由 AMO 自动更新，不能手动删除。";
export const GIT_BASELINE_ID = "git-baseline-";

// Baselines have no .git link. Match the same repository identity used when seeding, including
// pre-existing generations, and keep them out of Git removal and reclamation candidates.
export async function gitBaselineTrees(store: Store, projects: { common: string; repo: string; id: string; name: string }[], workspaceId?: string) {
  const entries: StudioWorktreeEntry[] = [];
  for (const row of records(store)) {
    const project = projects.find(p => baselineKey(store, p.common, { id: row.volume }) === row.key);
    if (workspaceId && project?.id !== workspaceId) continue;
    const folder = join(row.drive + ":\\", "AMO", "Baselines", row.key + "-" + row.generation);
    const path = join(folder, "files");
    const syncedAt = new Date(row.createdAt).toISOString();
    let unavailable = !!row.quarantined;
    try {
      await checked(path, row.serial);
      const tag = join(folder, ".amo-git"), info = await lstat(tag);
      if (!info.isFile() || info.size > 1024 || await readFile(tag, "utf8") !== marker(row)) unavailable = true;
    } catch { unavailable = true; }
    entries.push({
      id: GIT_BASELINE_ID + row.generation, name: row.name, kind: "baseline", owner: "AMO 自动维护",
      workspaceId: project?.id ?? GIT_BASELINE_ID + row.key, workspace: project?.name ?? row.name, repoPath: project?.repo,
      path, head: row.commit, branch: null, state: "blocked", occupants: [], releasedAt: null, reclaimAt: null, createdAt: syncedAt,
      reason: row.quarantined ? "基准校验失败，已隔离并保留现场，不再用于检出。" : unavailable ? "基准目录或原卷不可用，已保留登记。" : GIT_BASELINE_RETAINED,
      baseline: { syncedAt, bytes: row.bytes, sharedBytes: row.sharedBytes, unavailable },
    });
  }
  return entries;
}

export async function measureGitBaseline(store: Store, key: string, generation: string,
  volumes: RefsVolume[], rootFor: (id: string) => string | undefined, current: () => boolean) {
  await withGitBaseline(key, async () => {
    const row = records(store, key).find(r => r.generation === generation);
    if (!row) throw new HostError("conflict", "基准已更新或清理，请刷新。");
    if (row.quarantined) throw new BaselineQuarantined();
    const root = rootFor(row.volume);
    if (!root || !volumes.some(v => v.id === row.volume && v.serial === row.serial && v.drive === row.drive) || !current()) throw issue();
    const release = reserveVolume(row.drive);
    try {
      const { folder } = await owned(root, row);
      const stats = await refsBlocks(join(folder, "files"), undefined, true);
      if (stats.stamp !== row.stamp || !current()) throw issue();
      save(store, { ...row, sharedBytes: stats.shared, measuredAt: Date.now() });
    } catch { throw issue(); }
    finally { release(); }
  });
}

async function remove(store: Store, root: string, row: Record) {
  const { folder } = await owned(root, row);
  await rm(folder, { recursive: true, maxRetries: 2 });
  store.deleteKv(prefix + row.key + ":" + row.generation);
}

interface CheckoutStage {
  files: string;
  index: string;
}

export async function populateFromBaseline(store: Store, root: string, volume: RefsVolume, key: string, name: string,
  commit: string, target: CheckoutStage, guard: () => void, canAdvance: (base: string) => Promise<boolean>,
  prepare: (stage: CheckoutStage, source?: { commit: string; index: Buffer }) => Promise<void>) {
  const latest = records(store, key)[0];
  const old = latest?.quarantined ? undefined : latest;
  if (old && (old.volume !== volume.id || old.serial !== volume.serial || old.drive !== volume.drive)) throw issue();
  async function quarantine(row: Record): Promise<never> {
    guard();
    await home(root, row.serial, true);
    guard();
    save(store, { ...row, quarantined: true });
    throw new BaselineQuarantined();
  }
  async function clonePrevious(row: Record, stage: CheckoutStage) {
    const { folder, index } = await owned(root, row).catch(error => {
      if (error instanceof HostError || error?.code === "ENOENT") return quarantine(row);
      throw error;
    });
    const info = await refsBlocks(join(folder, "files"), stage.files, row.commit === commit).catch(error => {
      if (error instanceof InvalidBaselineLayout) return quarantine(row);
      throw error;
    });
    if (info.stamp !== row.stamp) return quarantine(row);
    await prepare(stage, { commit: row.commit, index });
    return info;
  }
  // Avoid rebuilding for every short-lived topic branch. Roll forward on the next different commit after a day.
  if (old && (old.commit === commit || Date.now() - old.createdAt < 86_400_000)) {
    if (old.commit !== commit && !await canAdvance(old.commit)) throw new HostError("conflict", "目标提交的文件转换规则已变化或原提交不可用");
    const info = await clonePrevious(old, target);
    return { method: "clone" as const, commit: old.commit, sharedBytes: old.commit === commit ? info.shared : undefined };
  }
  const generation = randomUUID();
  const folder = await privateFolder(await home(root, volume.serial, true), key + "-" + generation, volume.serial);
  let published = false;
  try {
    const stage = { files: join(folder.path, "files"), index: join(folder.path, "index") };
    await mkdir(stage.files);
    // Existing checkouts still reference the previous generation's extents. Advance a private
    // clone so Git writes only changed paths. A fresh checkout is needed for changed filters.
    if (old && await canAdvance(old.commit)) await clonePrevious(old, stage);
    else await prepare(stage);
    const index = await indexData(folder.path);
    const info = await refsBlocks(stage.files, target.files, true);
    await prepare(target, { commit, index });
    const row = { key, generation, name, commit, createdAt: Math.max(Date.now(), (latest?.createdAt ?? 0) + 1), volume: volume.id, drive: volume.drive,
      serial: volume.serial, stamp: info.stamp, indexHash: digest(index), bytes: info.bytes, sharedBytes: info.shared, measuredAt: Date.now() };
    await writeFile(join(folder.path, ".amo-git"), marker(row), { flag: "wx" });
    await owned(root, row);
    guard();
    save(store, row);
    published = true;
    if (old) {
      try {
        const previous = await owned(root, old);
        if ((await refsBlocks(join(previous.folder, "files"))).stamp === old.stamp) await remove(store, root, old);
      } catch { /* Keep changed or busy generations visible for manual inspection. */ }
    }
    return { method: "seed" as const, commit, sharedBytes: info.shared };
  } finally { if (!published) await folder.discard(); }
}
