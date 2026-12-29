import { z } from "zod";
import type { RefsAllocation, RefsStorageStatus, RefsUsage, RefsVolume } from "@amo-studio/protocol";
import { HostError } from "../core/shared.js";
import type { Store } from "../store/store.js";
import type { InternalPluginManager } from "./manager.js";
import { pluginAccepting, pluginGrant } from "./ports.js";
import { assertVolumeAvailable, describeVolume, fixedRefsVolumes } from "./refs-volumes.js";
import { gitBaselines, measureGitBaseline } from "../features/checkout/git-baselines.js";

const KEY = "refs.storage.allocation";
const id = z.string().regex(/^[0-9a-f]{64}$/);
const volume = z.strictObject({ id, drive: z.string().regex(/^[A-Z]$/), serial: z.string().regex(/^[0-9]{1,20}$/) });
const revision = z.number().int().nonnegative();
const schema = z.strictObject({ revision, worktrees: volume.optional(), acceptance: volume.optional() });
const request = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("inspect") }),
  z.strictObject({ action: z.literal("measure-baseline"), key: id, generation: z.string().uuid() }),
  z.strictObject({ action: z.literal("assign"), revision, worktrees: id.nullable().optional(), acceptance: id.nullable().optional() })
    .refine(input => input.worktrees !== undefined || input.acceptance !== undefined),
]);
const conflict = (message: string) => new HostError("conflict", message);

export function readAllocation(store: Store): RefsAllocation {
  const saved = store.getKv(KEY);
  if (!saved) return { revision: 0 };
  try { return schema.parse(JSON.parse(saved.value)); }
  catch { throw conflict("ReFS 分配记录损坏，已保留原记录。请检查本机存储设置。"); }
}

/** Only a request for a NEW location consults the provider. Never use this for recovery or removal. */
export function assignedVolume(store: Store, usage: RefsUsage): RefsVolume | undefined {
  return pluginAccepting(store, "refs-drive") ? readAllocation(store)[usage] : undefined;
}

async function inventory() {
  const native = new Map<string, { root: string; volumeId: string }>();
  const raw = await fixedRefsVolumes();
  const volumes: RefsStorageStatus["volumes"] = [];
  if (!Array.isArray(raw)) return { native, volumes, error: "无法读取本机卷信息，请检查 Windows 存储服务后刷新。" };
  for (const candidate of raw) {
    const entry = describeVolume(candidate);
    if (!entry || !candidate.root) continue;
    native.set(entry.id, { root: candidate.root, volumeId: candidate.id });
    volumes.push(entry);
  }
  return { native, volumes };
}

export async function refsVolumes() {
  const { volumes, error } = await inventory();
  return { volumes, error };
}

/** Resolve the provider's current grant twice around directory preparation. Consumers cannot pick another disk. */
export async function worktreeAllocation(store: Store) {
  const active = pluginGrant(store, "refs-drive");
  if (!active()) return;
  const { worktrees: saved, revision } = readAllocation(store);
  if (!saved) return;
  const scan = await inventory();
  const checked = requireVolume(scan, saved.id);
  const disk = scan.native.get(saved.id);
  if (!disk || checked.drive !== saved.drive || checked.serial !== saved.serial) throw conflict("原 ReFS 卷身份已变化，已暂停分配。");
  const check = () => {
    if (!active() || readAllocation(store).revision !== revision) throw conflict("ReFS 分配已变化，请核对后重试。");
  };
  check();
  return { ...disk, ...checked, check };
}

export function requireVolume(scan: Pick<RefsStorageStatus, "volumes" | "error">, wanted: string): RefsVolume {
  if (scan.error) throw conflict(scan.error);
  const found = scan.volumes.find(v => v.id === wanted);
  if (!found) throw conflict("原 ReFS 卷已离线或身份已变更。请恢复原盘和盘符，或在对应的工作树或验收设置中更改保存位置。");
  assertVolumeAvailable(found.drive);
  if (found.freeBytes < 1024 ** 3) throw conflict("ReFS 卷或宿主盘可用空间不足 1 GiB。请先释放空间，确保能容纳工程和缓存。");
  return volume.parse({ drive: found.drive, serial: found.serial, id: found.id });
}

export async function refsStorage(manager: InternalPluginManager, store: Store, body: unknown): Promise<RefsStorageStatus> {
  const parsed = request.safeParse(body);
  if (!parsed.success) throw new HostError("bad_request", "请检查分配用途和磁盘标识。");
  const input = parsed.data;
  const current = manager.guard(["refs-drive"]);
  if (!manager.accepting("refs-drive") || !current()) throw new HostError("read_only", "ReFS 插件已停用。");
  const { native, ...scan } = await inventory();
  if (!current()) throw conflict("ReFS 插件已切换，请刷新后重试。");
  const acceptanceEnabled = manager.accepting("unity");
  let allocation = readAllocation(store);
  if (input.action === "measure-baseline") {
    await manager.work(["refs-drive"], () => measureGitBaseline(store, input.key, input.generation, scan.volumes, id => native.get(id)?.root, current));
    allocation = readAllocation(store);
  }
  if (input.action === "assign") {
    if (allocation.revision !== input.revision) throw conflict("其他窗口已修改分配，请刷新后重试。");
    // Each page sends only its own choice. Older clients may still send both.
    if (input.acceptance !== undefined && !acceptanceEnabled) throw conflict("Unity 验收已停用，请刷新后重试。");
    const choose = (use: RefsUsage, wanted?: string | null) =>
      wanted === undefined || wanted === allocation[use]?.id ? allocation[use] : wanted ? requireVolume(scan, wanted) : undefined;
    const worktrees = choose("worktrees", input.worktrees), acceptance = choose("acceptance", input.acceptance);
    if (worktrees !== allocation.worktrees || acceptance !== allocation.acceptance) {
      allocation = { revision: allocation.revision + 1, worktrees, acceptance };
      store.setKv(KEY, JSON.stringify(allocation));
    }
  }
  return { ...scan, allocation, acceptanceEnabled, baselines: gitBaselines(store, scan.volumes) };
}
