import type { BotGroup, BotInput, ModelProfile, Session, StudioBot, Task } from "@amo-studio/protocol";
import { supportsBotRuntime, supportsLeadRuntime } from "@amo-studio/protocol";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { sharedLive } from "../host/shared.js";

const NO_BOTS: readonly StudioBot[] = [];
const NO_GROUPS: readonly BotGroup[] = [];
const NO_LINK: HostLink = { url: "", token: "" };

const useBotList = sharedLive<StudioBot[]>((link) => ({
  // Other windows and MCP callers only send a change event. Retry a transient read failure once.
  load: () => call(link, "GET /api/bots").catch(error => {
    if (!(error instanceof TypeError || error instanceof HostApiError && error.status >= 500)) throw error;
    return call(link, "GET /api/bots");
  }),
  reloadOn: (event) => event.type === "bots.changed" || event.type === "data.purged",
}));

const useGroupList = sharedLive<BotGroup[]>((link) => ({
  load: () => call(link, "GET /api/bot-groups"),
  reloadOn: (event) => event.type === "bot-groups.changed",
}));

export function useBots(link: HostLink, active = true): readonly StudioBot[] {
  return useBotList(active ? link : NO_LINK) ?? NO_BOTS;
}

export function rememberCreatedBot(link: HostLink, bot: StudioBot) {
  // The event may already have delivered a newer version, or its GET may have failed.
  useBotList.reconcile(link, bots => {
    if (bots?.some(current => current.id === bot.id)) return bots;
    const key = (item: StudioBot) => item.name.normalize("NFKC").toLowerCase();
    const rows = [...(bots ?? [])];
    const name = key(bot);
    const index = rows.findIndex(item => key(item) > name);
    rows.splice(index < 0 ? rows.length : index, 0, bot);
    return rows;
  });
}

export function useBotGroups(link: HostLink): readonly BotGroup[] {
  return useGroupList(link) ?? NO_GROUPS;
}

export function useBotGroup(link: HostLink, id: string): BotGroup | null | undefined {
  const groups = useGroupList(link);
  return groups?.find((group) => group.id === id) ?? (groups ? null : undefined);
}

export function groupMembers(group: BotGroup, bots: readonly StudioBot[]): StudioBot[] {
  const byId = new Map(bots.map((bot) => [bot.id, bot]));
  const ordered = group.memberIds.flatMap((id) => byId.get(id) ?? []);
  if (!group.ownerId) return ordered;
  const idx = ordered.findIndex((bot) => bot.id === group.ownerId);
  if (idx <= 0) return ordered;
  return [ordered[idx]!, ...ordered.slice(0, idx), ...ordered.slice(idx + 1)];
}

export const botProfiles = (profiles: readonly ModelProfile[]) => profiles.filter((profile) => supportsBotRuntime(profile.runtime) && !profile.unavailable && !profile.hidden);
export const leadBotProfiles = (profiles: readonly ModelProfile[]) => profiles.filter((profile) => supportsLeadRuntime(profile.runtime) && !profile.unavailable && !profile.hidden);

export function newBotDraft(profiles: readonly ModelProfile[]): BotInput {
  return { name: "", purpose: "", memory: "", profileId: botProfiles(profiles)[0]?.id ?? "", workspaceId: null, enabled: true };
}

export function botChatKind(chat: Session, homeSessionId: string | null) {
  return chat.id === homeSessionId ? "主聊天" : chat.title === "主聊天" ? "原主聊天" : "临时聊天";
}

export function botChatName(chat: Session, homeSessionId: string | null): string {
  const kind = botChatKind(chat, homeSessionId);
  return kind === "临时聊天" ? chat.title || "未命名聊天" : kind;
}

/** The sidebar and Focus show the same completed, unread Bot home replies. */
export function unreadBotHomes(bots: readonly StudioBot[], tasks: ReadonlyMap<string, Task>, unseen: readonly Session[]) {
  const homes = new Map(bots.flatMap((bot) => bot.homeSessionId && bot.taskId && !tasks.get(bot.taskId)?.archivedAt ? [[bot.homeSessionId, bot] as const] : []));
  return unseen.flatMap((session) => {
    const bot = homes.get(session.id);
    return bot && session.writer === "workbench" && (session.status === "idle" || session.status === "completed") ? [{ bot, session }] : [];
  });
}
