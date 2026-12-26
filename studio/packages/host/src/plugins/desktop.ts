import { z } from "zod";
import type { DesktopAssistantPlan, DesktopAssistantRequest } from "@amo-studio/protocol";
import type { PluginOperation, PluginRegistration } from "./sdk.js";
import type { InternalPluginManager } from "./manager.js";
import { HostError } from "../core/shared.js";

const request = z.strictObject({
  action: z.enum(["open", "drop", "point", "region", "region-hidden", "media"]), capture: z.boolean(),
});
const reply = z.strictObject({
  capture: z.boolean(), hide: z.boolean(), timeoutMs: z.number().int().min(0).max(30000), maxBytes: z.number().int().min(0).max(64 * 1024 * 1024),
});
declare module "./sdk.js" {
  interface PluginOperations {
    "desktop.plan": PluginOperation<DesktopAssistantRequest, Omit<DesktopAssistantPlan, "version">>;
  }
}

export const desktopOperations = {
  "desktop.plan": { permission: "desktop.assistant", kind: "request", reply },
} as const;

export const desktopPlugin = {
  id: "desktop", name: "桌面助手", version: "1.0.0", apiVersion: 1, preinstalled: true,
  description: "打开机器人悬浮窗，支持窗外取材、框选截图和本机媒体预览。停用时关闭助手和取景窗口。",
  permissions: ["desktop.assistant"], operations: ["desktop.plan"], tools: [], events: [],
} as const satisfies PluginRegistration;

export async function desktopPlan(manager: InternalPluginManager, body: unknown): Promise<DesktopAssistantPlan> {
  const parsed = request.safeParse(body);
  if (!parsed.success) throw new HostError("bad_request", "请检查桌面助手操作。");
  const { action, capture } = parsed.data;
  const region = action === "region" || action === "region-hidden";
  if (region && !capture) throw new HostError("read_only", "框选截图需要开启截图授权。");
  const version = manager.revision("desktop");
  const result = await manager.call("desktop", "desktop.plan", () => parsed.data);
  // The child can narrow the operation, but cannot turn a file preview or a drag into a screen capture.
  if (version !== manager.revision("desktop") || !manager.enabled("desktop") ||
      result.capture && (!capture || action === "media" || action === "open") ||
      result.hide && action !== "point" && action !== "region-hidden" ||
      result.maxBytes && action !== "media" || region && !result.capture)
    throw new HostError("read_only", "桌面助手操作与当前授权不符。");
  return { ...result, version };
}
