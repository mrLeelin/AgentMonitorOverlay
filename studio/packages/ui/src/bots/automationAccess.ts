import type { DutyItem, InternalPluginPermission, StudioSettings } from "@amo-studio/protocol";
import type { HostLink } from "../host/client.js";
import { useSettings } from "../settings/useSettings.js";

/** Both owners ship in every edition. Hosts predating the split run these functions directly. */
export function automationAccess(settings: Pick<StudioSettings, "internalPlugins"> | null) {
  const plugins = settings?.internalPlugins;
  const legacy = !plugins || (plugins.some(p => p.id === "usage" && !p.permissions.includes("delivery.read")) && !plugins.some(p => p.id === "automation" || p.id === "memory"));
  function available(id: string, permission: InternalPluginPermission) {
    if (!settings) return false;
    return legacy || !!plugins?.some(p => p.id === id && p.installed && p.enabled &&
      (p.state === "ready" || p.state === "running") && p.permissions.includes(permission));
  }
  const patrol = available("automation", "automation.patrol");
  const memory = available("memory", "memory.organize");
  const checks = available("automation", "automation.checks");
  function pauseReason({ action }: Pick<DutyItem, "action">) {
    if (action.kind !== "bot") return "";
    if (!settings) return "正在读取插件状态…";
    if (action.job === "memory") return memory ? "" : "智能记忆不可用";
    return patrol ? "" : "机器人自动化不可用";
  }
  return { patrol, memory, checks, pauseReason };
}

export function useAutomationAccess(link: HostLink) {
  return automationAccess(useSettings(link));
}
