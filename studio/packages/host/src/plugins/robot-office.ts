import { z } from "zod";
import type { RobotOfficeLayout, RobotOfficeRequest } from "@amo-studio/protocol";
import { HostError } from "../core/shared.js";
import type { InternalPluginManager } from "./manager.js";
import type { PluginOperation, PluginRegistration } from "./sdk.js";

// Only temporary numeric aliases cross the process boundary, never chat, avatar or workspace data.
const alias = z.string().regex(/^(0|[1-9][0-9]{0,8})$/);
const group = z.union([alias, z.literal("")]);
const request = z.strictObject({
  members: z.array(z.strictObject({ id: alias, groups: z.array(alias).max(1024), previous: group.optional() })).max(10000),
});
const reply = z.strictObject({ seats: z.array(z.strictObject({ id: alias, group })).max(10000) });

declare module "./sdk.js" {
  interface PluginOperations {
    "office.arrange": PluginOperation<RobotOfficeRequest, RobotOfficeLayout>;
  }
}

export const robotOfficeOperations = {
  "office.arrange": { permission: "office.layout", kind: "request", reply },
} as const;

export const robotOfficePlugin = {
  id: "robot-office", name: "3D 机器人办公室", version: "1.0.0", apiVersion: 1,
  description: "在机器人团队总览中按群组查看工位和工作状态。停用后回到普通总览，机器人继续工作。",
  permissions: ["office.layout"], operations: ["office.arrange"], tools: [], events: [],
} as const satisfies PluginRegistration;

export async function robotOfficeLayout(manager: InternalPluginManager, body: unknown): Promise<RobotOfficeLayout> {
  const parsed = request.safeParse(body);
  if (!parsed.success) throw new HostError("bad_request", "请检查办公室成员和群组编号。");
  const { members } = parsed.data;
  const pending = new Map(members.map(member => [member.id, member]));
  if (pending.size !== members.length) throw new HostError("bad_request", "办公室成员编号重复。");
  const current = manager.guard([robotOfficePlugin.id]);
  const result = await manager.call(robotOfficePlugin.id, "office.arrange", () => ({ members }));
  if (!current()) throw new HostError("read_only", "办公室插件已切换，请重新打开。");
  // A well-formed reply can still omit a member, duplicate a Bot or move it outside its groups.
  for (const { id, group } of result.seats) {
    const member = pending.get(id);
    if (!member || (member.groups.length ? !member.groups.includes(group) : group !== "") ||
        member.previous && member.groups.includes(member.previous) && group !== member.previous)
      throw new HostError("runtime_error", "办公室工位与群组成员不匹配。");
    pending.delete(id);
  }
  if (pending.size) throw new HostError("runtime_error", "办公室工位缺少成员。");
  return result;
}
