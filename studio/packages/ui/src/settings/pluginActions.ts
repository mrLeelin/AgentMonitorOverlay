import type { InternalPluginChange, InternalPluginStatus } from "@amo-studio/protocol";

export function pluginActions(plugin: InternalPluginStatus, plugins: readonly InternalPluginStatus[]) {
  const requirements = (plugin.requires ?? []).map(id => ({ id, status: plugins.find(candidate => candidate.id === id) }));
  const dependents = plugins.filter(candidate => candidate.requires?.includes(plugin.id));
  const inactive = requirements.filter(({ status }) => !status?.installed || !status.enabled);
  const enabled = dependents.filter(candidate => candidate.enabled);
  const names = (items: typeof requirements) => items.map(({ id, status }) => status?.name ?? id).join("、");
  const enable = inactive.length ? `请先启用 ${names(inactive)}` : undefined;
  const disable = enabled.length ? `请先停用 ${enabled.map(candidate => candidate.name).join("、")}` : undefined;
  const blockers: Partial<Record<InternalPluginChange["action"], string>> = {
    enable,
    disable,
    restart: enable ?? (plugin.state === "faulted" ? undefined : disable),
  };
  return { requirements, blockers };
}
