import type { StudioSettings } from "@amo-studio/protocol";

export type EntrySettings = Pick<StudioSettings, "modules" | "teamTasksEnabled" | "botsEnabled">;

/** Known Host capabilities gate integration requests. The board switch never disables chat approvals. */
export function workbenchEntries(settings: EntrySettings | null) {
  const teamPlatform = !!settings && settings.modules?.teamPlatform !== false;
  const unity = !!settings && settings.modules?.unity !== false;
  const teamTasksEnabled = teamPlatform && settings.teamTasksEnabled === true;
  const botsEnabled = settings?.botsEnabled !== false;
  return { teamPlatform, unity, teamTasksEnabled, botsEnabled, orderAttention: teamTasksEnabled && botsEnabled };
}

export type WorkbenchEntry = keyof ReturnType<typeof workbenchEntries>;
