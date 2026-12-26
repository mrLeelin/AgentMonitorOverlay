import { z } from "zod";
import type { DeskCommand, MobileCommand, RemoteAction } from "@amo-studio/protocol";
import type { PluginOperation, PluginRegistration } from "./sdk.js";

// Only command discriminators and flags cross the process boundary. The Host keeps all device and user data.
export type RemoteIntent =
  | { kind: "desk"; op: DeskCommand["type"]; answer: boolean; adopt: boolean; newChat: boolean }
  | { kind: "mobile"; op: MobileCommand["type"] }
  | { kind: "session"; op: Exclude<RemoteAction["op"], "desk" | "mobile">; upload: boolean; watch: boolean };
export const deviceRight = z.enum(["send", "create", "stop", "approve", "files", "details", "documents", "manage", "organize",
  "dispatch", "configureBots", "reviewWork", "upload", "source", "screen", "board", "reading"]);
const command = z.strictObject({ personal: z.boolean(), required: z.array(deviceRight).max(3), watch: z.boolean() });
const link = z.enum(["ready", "listening", "offline", "pairing"]);

declare module "./sdk.js" {
  interface PluginOperations {
    "remote.link": PluginOperation<{ op: "enable" | "invite" | "offer" | "pair" | "relocate"; listening: boolean; pairing: boolean }, z.infer<typeof link>>;
    "remote.command": PluginOperation<RemoteIntent, z.infer<typeof command>>;
  }
}

export const remoteOperations = {
  "remote.link": { permission: "remote.control", kind: "request", reply: link },
  "remote.command": { permission: "remote.control", kind: "request", reply: command },
} as const;

export const remotePlugin = {
  id: "remote", name: "远程控制", version: "1.0.0", apiVersion: 1, preinstalled: true,
  description: "通过已配对的手机和电脑查看或操作工作台。停用后断开连接并保留配对，重新启用后需手动开启内网监听。",
  permissions: ["remote.control"], operations: ["remote.link", "remote.command"], tools: [], events: [],
} as const satisfies PluginRegistration;
