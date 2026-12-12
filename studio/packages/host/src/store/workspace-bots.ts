import type { Id } from "@amo-studio/protocol";
import type { Store } from "./store.js";

// Bot 持卡 step 5 (2026-12-11, plans/bot-card-holder.md): a project's 可接卡 Bot 名单. Empty or absent means every Bot
// may hold its cards. Kept in kv rather than a workspaces column (用户定: no migration); Store reads it into
// Workspace.allowedBotIds and Store.removeWorkspace drops it with the project. It only gates cards a Bot gets from now on: cards a
// Bot already holds are not taken back.
export const WORKSPACE_ALLOWED_BOTS_KEY = "projects.allowedBots:";
export const WORKSPACE_ALLOWED_BOTS_MAX = 100;

export function setWorkspaceAllowedBots(store: Store, workspaceId: Id, ids: readonly Id[]): void {
  if (ids.length) store.setKv(WORKSPACE_ALLOWED_BOTS_KEY + workspaceId, JSON.stringify(ids));
  else store.deleteKv(WORKSPACE_ALLOWED_BOTS_KEY + workspaceId);
}

/** A Bot that exists and is not deleted, read straight from studio_bots so projects stays clear of the bots feature. */
export function liveBotExists(store: Store, botId: Id): boolean {
  const row = store.db.prepare("SELECT data FROM studio_bots WHERE id = ?").get(botId) as { data: string } | undefined;
  if (!row) return false;
  try {
    return !(JSON.parse(row.data) as { deletedAt?: unknown }).deletedAt;
  } catch {
    return false;
  }
}

/** Why this Bot may not hold a card of the project, or undefined when it may. */
export function workspaceBotRefusal(store: Store, workspaceId: Id, botId: Id, botName: string): string | undefined {
  const workspace = store.getWorkspace(workspaceId);
  if (!workspace?.allowedBotIds || workspace.allowedBotIds.includes(botId)) return;
  return `项目「${workspace.name}」的可接卡 Bot 名单里没有「${botName}」：换一个名单里的 Bot，或在「编辑项目」里把它加进名单。`;
}
