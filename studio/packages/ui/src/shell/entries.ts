import { studioCatalog, type StudioModules, type StudioSettings } from "@amo-studio/protocol";

const pending = Object.freeze(Object.fromEntries(studioCatalog.ids.map(id => [id, false])) as StudioModules);

export type EntrySettings = Pick<StudioSettings, "modules" | "teamTasksEnabled" | "botsEnabled">;

/** Known Host capabilities gate integration requests. The board switch never disables chat approvals. */
export function workbenchEntries(settings: EntrySettings | null) {
  const modules = settings ? studioCatalog.fromHost(settings.modules) : pending;
  const teamTasksEnabled = modules.teamPlatform && settings?.teamTasksEnabled === true;
  const botsEnabled = settings?.botsEnabled !== false;
  return { ...modules, teamTasksEnabled, botsEnabled, orderAttention: teamTasksEnabled && botsEnabled };
}

export type WorkbenchEntry = keyof ReturnType<typeof workbenchEntries>;
