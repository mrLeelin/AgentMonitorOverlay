import { botMentionNames, type StudioBot } from "@amo-studio/protocol";

export type GroupReplyChoice = "all" | "mentions" | `bot:${string}`;
export const EVERYONE = "everyone";
export function groupMentionNames(text: string, members: readonly StudioBot[]): string[] {
  return botMentionNames(text, [EVERYONE, ...members.map((bot) => bot.name)]);
}

export function groupReplyTargets(text: string, members: readonly StudioBot[], choice: GroupReplyChoice): string[] {
  const mentioned = groupMentionNames(text, members);
  const enabled = members.filter((bot) => bot.enabled);
  if (mentioned.includes(EVERYONE)) return enabled.map((bot) => bot.id);
  if (mentioned.length) return enabled.filter((bot) => mentioned.includes(bot.name)).map((bot) => bot.id);
  if (choice === "all") return enabled.map((bot) => bot.id);
  return enabled.filter((bot) => choice === `bot:${bot.id}`).map((bot) => bot.id);
}
