import { studioCatalog, type InternalPluginPermission, type InternalPluginStatus, type StudioModules, type StudioSettings } from "@amo-studio/protocol";

const pending = Object.freeze(Object.fromEntries(studioCatalog.ids.map(id => [id, false])) as StudioModules);

export type EntrySettings = Pick<StudioSettings, "modules" | "teamTasksEnabled" | "botsEnabled" | "internalPlugins">;

function hasPermission(plugins: readonly InternalPluginStatus[], id: string, permission: InternalPluginPermission) {
  return plugins.some(plugin => plugin.id === id && plugin.installed && plugin.enabled
    && (plugin.state === "ready" || plugin.state === "running")
    && plugin.permissions.includes(permission));
}

/** Known Host capabilities gate integration requests. The board switch never disables chat approvals. */
export function workbenchEntries(settings: EntrySettings | null) {
  const modules = settings ? studioCatalog.fromHost(settings.modules) : pending;
  const plugins = settings?.internalPlugins;
  // The previous Host advertised only usage. Its module flags still govern those editions.
  const legacy = !plugins || (plugins.length === 1 && plugins[0]?.id === "usage");
  const teamPlatform = modules.teamPlatform && (legacy || hasPermission(plugins, "gorilla", "gorilla.board"));
  const unity = modules.unity && (legacy || hasPermission(plugins, "unity", "unity.verify"));
  const orders = teamPlatform && (legacy || hasPermission(plugins, "orders", "orders.manage"));
  const chat = teamPlatform && (legacy || hasPermission(plugins, "chat", "chat.messaging"));
  const teamTasksEnabled = orders && settings?.teamTasksEnabled === true;
  const botsEnabled = settings?.botsEnabled !== false;
  return { ...modules, teamPlatform, unity, orders, chat, teamTasksEnabled, botsEnabled, orderAttention: teamTasksEnabled && botsEnabled };
}

export type WorkbenchEntry = keyof ReturnType<typeof workbenchEntries>;
