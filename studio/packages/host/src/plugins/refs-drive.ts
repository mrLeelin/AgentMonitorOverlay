import { z } from "zod";
import type { RefsDriveRequest, RefsDriveStatus } from "@amo-studio/protocol";
import { HostError } from "../core/shared.js";
import type { InternalPluginManager } from "./manager.js";
import type { PluginOperation, PluginRegistration } from "./sdk.js";
import { inspectDisks, changeDisk } from "./refs-windows.js";

const letter = z.string().regex(/^[A-Z]$/);
const guid = z.string().regex(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i);
const size = z.number().int().min(50).max(65536);
const request = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("inspect") }),
  z.strictObject({ action: z.literal("create"), host: letter, volume: guid, letter, sizeGiB: size, auto: z.boolean() }),
  z.strictObject({ action: z.enum(["mount", "enable", "disable", "cleanup"]), disk: guid }),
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
    state: z.enum(["mounted", "offline", "missing", "conflict", "cleanup"]), fileBytes: count.nullable(), volumeId: z.string().min(1),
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
  description: "在 NTFS 上创建动态扩展的开发驱动器，可由 Windows 开机挂载。停用后保留磁盘和开机设置。",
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
      action.action === "enable" ? drive.auto || drive.state !== "mounted" : !drive.auto)) {
    throw new HostError("conflict", "虚拟磁盘状态已变化，请刷新后重试。");
  }
}

// A single machine-wide disk. The elevated helper also serializes separate Studio installations.
let changing = false;
export async function refsDrive(manager: InternalPluginManager, body: unknown,
  assertIdle?: (letter: string, release: boolean, volumeId: string) => Promise<void>): Promise<RefsDriveStatus> {
  const parsed = request.safeParse(body);
  if (!parsed.success) throw new HostError("bad_request", "请检查虚拟磁盘的操作、容量和盘符。");
  const input = parsed.data;
  if (changing) throw new HostError("conflict", "正在处理虚拟磁盘，请稍后刷新。");
  return manager.work(["refs-drive"], async () => {
    if (input.action === "inspect") return readStatus(manager);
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
      if (input.action === "release" || input.action === "cleanup") {
        if (d || !status.hosts.some(h => h.volume === before.drive?.volume && !h.occupied))
          throw new HostError("conflict", "无法确认虚拟盘已释放，请核对磁盘和登记。");
        return status;
      }
      if (!d || (input.action === "create" ? d.volume !== input.volume || d.letter !== input.letter || d.sizeGiB !== input.sizeGiB || d.auto !== input.auto : d.disk !== input.disk) ||
        (input.action === "enable" || input.action === "disable" ? d.auto !== (input.action === "enable") :
          input.action === "detach" ? d.state !== "offline" || d.auto :
          d.state !== "mounted" || (input.action === "compact" && d.auto !== before.drive?.auto)))
        throw new HostError("conflict", "Windows 尚未确认预期状态，请刷新核对，勿重复创建。");
      return status;
    } finally { changing = false; }
  });
}
