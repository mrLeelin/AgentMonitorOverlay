import { z } from "zod";
import type { RefsDriveRequest, RefsDriveStatus } from "@amo-studio/protocol";
import { HostError } from "../core/shared.js";
import type { InternalPluginManager } from "./manager.js";
import type { PluginOperation, PluginRegistration } from "./sdk.js";
import { reserveMaintenance } from "./refs-volumes.js";
import { inspectDisks, changeDisk } from "./refs-windows.js";

const letter = z.string().regex(/^[A-Z]$/);
const guid = z.string().regex(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i);
const size = z.number().int().min(50).max(65536);
const request = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("inspect") }),
  z.strictObject({ action: z.literal("create"), host: letter, volume: guid, letter, sizeGiB: size, auto: z.boolean() }),
  z.strictObject({ action: z.enum(["mount", "enable", "disable", "cleanup", "protect", "upgrade-startup"]), disk: guid }),
  z.strictObject({ action: z.literal("expand"), disk: guid, letter, fromGiB: size, sizeGiB: size }),
  z.strictObject({ action: z.enum(["detach", "compact"]), disk: guid, letter }),
  z.strictObject({ action: z.literal("release"), disk: guid, letter, confirmation: z.string().regex(/^[D-Z]:$/) }),
]);
const count = z.number().int().nonnegative();
const reply = z.strictObject({ index: count, sizeGiB: size }).nullable();
const inventory = z.strictObject({
  hosts: z.array(z.strictObject({ host: letter, volume: guid, freeGiB: count, occupied: z.boolean() })).max(26),
  letters: z.array(letter).max(26),
  drive: z.strictObject({
    host: letter, volume: guid, letter, disk: guid, sizeGiB: size, auto: z.boolean(), freeGiB: count.nullable(),
    state: z.enum(["mounted", "offline", "missing", "conflict", "cleanup"]), fileBytes: count.nullable(), expandingGiB: size.optional(), volumeId: z.string().min(1),
    optimization: z.enum(["managed", "excluded", "included", "disabled", "custom", "unknown"]).optional(),
    startupUpgrade: z.boolean().optional(),
  }).nullable(),
});

declare module "./sdk.js" {
  interface PluginOperations {
    "refs.suggest": PluginOperation<{ space: number[] }, RefsDriveStatus["suggestion"]>;
  }
}
export const refsDriveOperations = {
  "refs.suggest": { permission: "refs.plan", kind: "request", reply },
} as const;
export const refsDrivePlugin = {
  id: "refs-drive", name: "ReFS 虚拟磁盘", version: "1.0.0", apiVersion: 1,
  description: "在 NTFS 盘上创建、挂载和维护 ReFS 虚拟盘，也可使用已有的 ReFS 盘。停用后保留磁盘和开机设置。",
  settingsPage: "refs-drive", permissions: ["refs.plan"], operations: ["refs.suggest"], tools: [], events: [],
} as const satisfies PluginRegistration;

async function readStatus(manager: InternalPluginManager): Promise<RefsDriveStatus> {
  const result = inventory.safeParse(await inspectDisks());
  if (!result.success) throw new HostError("runtime_error", "磁盘信息不完整，请检查 Windows 存储服务和虚拟盘登记。");
  const { hosts, drive, letters } = result.data;
  const space = hosts.map(h => h.occupied ? 0 : h.freeGiB);
  const suggestion = await manager.call("refs-drive", "refs.suggest", () => ({ space }));
  if (suggestion && (space[suggestion.index] ?? 0) < suggestion.sizeGiB + 10)
    throw new HostError("runtime_error", "插件建议的容量超过可用空间。");
  return { hosts, drive, letters, suggestion };
}

function checkAction(action: Exclude<RefsDriveRequest, { action: "inspect" }>, status: RefsDriveStatus) {
  const { drive, hosts, letters } = status;
  if (action.action === "create") {
    const host = hosts.find(h => h.host === action.host && h.volume === action.volume);
    if (drive || !host || host.occupied || !letters.includes(action.letter) || host.freeGiB < action.sizeGiB + 10)
      throw new HostError("conflict", "位置、盘符或空间已变化。请刷新并为原盘至少保留 10 GiB。");
  } else if (!drive || drive.disk !== action.disk ||
    ("letter" in action ? drive.state !== "mounted" || drive.letter !== action.letter || !drive.fileBytes ||
      (action.action === "release" && action.confirmation !== drive.letter + ":") :
      action.action === "cleanup" ? drive.state !== "cleanup" || drive.auto || drive.fileBytes !== null :
      action.action === "mount" ? drive.state !== "offline" :
      action.action === "protect" ? drive.state !== "mounted" || drive.optimization !== "included" :
      action.action === "upgrade-startup" ? drive.state !== "mounted" || !drive.auto || !drive.startupUpgrade :
      action.action === "enable" ? drive.auto || drive.state !== "mounted" : !drive.auto)) {
    throw new HostError("conflict", "虚拟磁盘状态已变化，请刷新后重试。");
  }
  if (action.action === "expand" && drive) {
    const host = hosts.find(h => h.volume === drive.volume && h.host === drive.host);
    if (action.fromGiB !== drive.sizeGiB || action.sizeGiB <= drive.sizeGiB || (drive.expandingGiB && action.sizeGiB !== drive.expandingGiB))
      throw new HostError("conflict", "容量已变化，请刷新后核对。仅支持扩大容量。");
    if (!host || (!drive.expandingGiB && action.sizeGiB + 10 > host.freeGiB + Math.min(drive.sizeGiB, Math.floor(drive.fileBytes! / 1024 ** 3))))
      throw new HostError("conflict", "可用空间不足，请为原盘至少保留 10 GiB。");
  }
}

// A single machine-wide disk. The elevated helper also serializes separate Studio installations.
let changing = false;
export async function refsDrive(manager: InternalPluginManager, body: unknown,
  assertIdle?: (letter: string, release: boolean, volumeId: string) => Promise<void>): Promise<RefsDriveStatus> {
  if (!manager.accepting("refs-drive")) throw new HostError("read_only", "ReFS 插件已停用或正在收尾。");
  const parsed = request.safeParse(body);
  if (!parsed.success) throw new HostError("bad_request", "请检查虚拟磁盘的操作、容量和盘符。");
  const input = parsed.data;
  if (changing) throw new HostError("conflict", "正在处理虚拟磁盘，请稍后刷新。");
  return manager.work(["refs-drive"], async () => {
    if (input.action === "inspect") return readStatus(manager);
    const release = input.action !== "create" && "letter" in input ? reserveMaintenance(input.letter) : undefined;
    changing = true;
    try {
      const current = manager.guard(["refs-drive"]);
      const before = await readStatus(manager);
      checkAction(input, before);
      if (input.action !== "create" && "letter" in input) {
        if (!assertIdle) throw new HostError("conflict", "无法核实工作树占用，请稍后重试。");
        await assertIdle(input.letter, input.action === "release", before.drive!.volumeId);
      }
      if (!current()) throw new HostError("read_only", "插件已停用，请重新打开。");
      await changeDisk(input);
      const status = await readStatus(manager);
      const d = status.drive;
      if (input.action === "upgrade-startup" && (!d?.auto || d.startupUpgrade !== false || d.volumeId !== before.drive?.volumeId || d.letter !== before.drive?.letter))
        throw new HostError("conflict", "未确认开机挂载任务已更新，请刷新并核对 Windows 任务计划程序。");
      if (input.action === "protect" && (d?.volumeId !== before.drive?.volumeId || d?.letter !== before.drive?.letter ||
        (d?.optimization !== "managed" && d?.optimization !== "excluded")))
        throw new HostError("conflict", "未确认虚拟盘已排除。请刷新并检查 Windows 自动优化计划。");
      if (input.action === "release" || input.action === "cleanup") {
        if (d || !status.hosts.some(h => h.volume === before.drive?.volume && !h.occupied))
          throw new HostError("conflict", "无法确认虚拟盘已释放，请核对磁盘和登记。");
        return status;
      }
      if (input.action === "expand" && (!d || d.sizeGiB !== input.sizeGiB || d.expandingGiB || d.volumeId !== before.drive?.volumeId ||
        d.auto !== before.drive?.auto || d.letter !== input.letter || d.state !== "mounted" || d.disk !== input.disk))
        throw new HostError("conflict", "扩容结果未确认，请刷新后核对容量和挂载状态。");
      if (!d || (input.action === "create" ? d.volume !== input.volume || d.letter !== input.letter || d.sizeGiB !== input.sizeGiB || d.auto !== input.auto : d.disk !== input.disk) ||
        (input.action === "enable" || input.action === "disable" ? d.auto !== (input.action === "enable") :
          input.action === "detach" ? d.state !== "offline" || d.auto :
          d.state !== "mounted" || (input.action === "compact" && d.auto !== before.drive?.auto)))
        throw new HostError("conflict", "Windows 尚未确认预期状态，请刷新核对，勿重复创建。");
      return status;
    } finally { release?.(); changing = false; }
  });
}
