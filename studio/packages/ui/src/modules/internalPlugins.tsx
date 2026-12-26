import { lazy, Suspense, type ReactNode } from "react";
import type { InternalPluginStatus, StudioSettings } from "@amo-studio/protocol";
import type { SettingsGroup, SettingsLayout } from "../settings/catalog.js";
import type { ModuleSettingsContext } from "./registry.js";

const StatsPage = lazy(() => import("../settings/StatsPage.js").then(m => ({ default: m.StatsPage })));

function pluginSettingsPage<const Id extends string>({ pluginId, legacy, render, ...meta }: {
  id: Id;
  group: SettingsGroup;
  layout: SettingsLayout;
  label: string;
  keywords: string;
  pluginId: string;
  legacy?: boolean;
  render(ctx: ModuleSettingsContext, plugin?: InternalPluginStatus): ReactNode;
}) {
  const matches = (plugin: InternalPluginStatus) => plugin.id === pluginId && plugin.settingsPage === meta.id && plugin.enabled && plugin.installed;
  const owner = (settings: Pick<StudioSettings, "internalPlugins"> | null) => {
    if (!settings) return undefined;
    if (settings.internalPlugins === undefined) return legacy ? "legacy" : undefined;
    return settings.internalPlugins.find(matches);
  };
  return {
    ...meta,
    matches,
    availableWhen: (settings: Pick<StudioSettings, "internalPlugins"> | null) => owner(settings) !== undefined,
    render(ctx: ModuleSettingsContext) {
      const plugin = owner(ctx.settings);
      return plugin ? render(ctx, plugin === "legacy" ? undefined : plugin) : null;
    },
  };
}

/** The Host selects compiled entries. Only an installed, enabled owner can contribute its declared page. */
export const internalPluginPages = [
  pluginSettingsPage({
    id: "stats", group: "models", layout: "stats", label: "数据统计", keywords: "用量统计 交付分析 机器人 验收 退回 token 费用 花费 消耗 图表",
    pluginId: "usage", legacy: true,
    render({ link, state }, plugin) {
      const refreshPluginId = plugin?.preferences.autoRefresh && plugin.permissions.includes("usage.events") ? plugin.id : undefined;
      return <Suspense fallback={<p className="settings-hint" role="status">正在加载数据统计…</p>}><StatsPage link={link} profiles={state.profiles} refreshPluginId={refreshPluginId} deliveryEnabled={plugin?.permissions.includes("delivery.read")} /></Suspense>;
    },
  }),
] as const;

export type InternalPluginPage = (typeof internalPluginPages)[number]["id"];

export function settingsPageForPlugin(plugin: InternalPluginStatus) {
  return internalPluginPages.find(page => page.matches(plugin));
}
