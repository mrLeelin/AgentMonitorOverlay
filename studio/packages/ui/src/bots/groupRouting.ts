import { acceptsBotMessages, botMentionNames, supportsIsolatedReply, type GroupCoordinationMode, type GroupProject, type ModelProfile, type StudioBot } from "@amo-studio/protocol";

export const coordinationLabels = { discuss: "讨论", collaborate: "协作", relay: "接力" };
export type GroupChoice = "auto" | "plain" | GroupCoordinationMode;

// 汇总成员只建议交办弹窗的默认值，用户手选的方式和仅讨论的要求优先。
export function suggestedMode(plan: { mode: GroupCoordinationMode; automatic?: boolean }, answer?: string) {
  if (!plan.automatic || plan.mode === "discuss") return plan.mode;
  const recommendation = /^建议方式[：:]\s*(讨论|协作|接力)[。 \t]*(?:\r?\n|$)/u.exec(answer?.trim() ?? "")?.[1];
  return recommendation === "讨论" ? "discuss" : recommendation === "接力" ? "relay" : recommendation === "协作" ? "collaborate" : plan.mode;
}

// 这里只判断讨论方式。自动组织时由后台根据实际可用成员决定邀请谁。
export function inferCoordination(text: string): GroupCoordinationMode | undefined {
  if (/不要(?:协作|接力|讨论)|不用(?:协作|接力|讨论)|取消(?:协作|接力)|什么是|是什么意思|如何使用|怎么用/.test(text)) return;
  if (/只讨论|仅讨论|先别(?:开工|动手)|暂不(?:开工|执行)|不要(?:开工|执行)/.test(text))
    return /大家|一起|互相|交叉|汇总/.test(text) ? "discuss" : undefined;
  if (/接力(?:完成|处理|执行|检查|工作)|按顺序(?:完成|执行|处理)|[@＠][^@＠]+(?:然后|接着|再由|通过后|完成后)\s*[@＠]/u.test(text)) return "relay";
  if (/协作(?:完成|实现|处理|开发|检查)|分工(?:完成|实现|合作|处理|开发)|讨论.{0,30}再(?:动手|开工|执行|实现|做)|一起(?:完成|实现|开发)/u.test(text)) return "collaborate";
  if (/(?:大家|一起|共同|互相|交叉).{0,12}(?:讨论|评审|提意见|提建议)|讨论.{0,28}汇总/u.test(text)) return "discuss";
}

export type GroupReplyChoice = "auto" | "all" | "mentions" | `bot:${string}`;
export const EVERYONE = "everyone";
export function groupMentionNames(text: string, members: readonly StudioBot[]): string[] {
  return botMentionNames(text, [EVERYONE, ...members.map((bot) => bot.name)]);
}

export function groupReplyTargets(text: string, members: readonly StudioBot[], choice: GroupReplyChoice): string[] {
  const mentioned = groupMentionNames(text, members);
  const enabled = members.filter((bot) => acceptsBotMessages(bot));
  if (mentioned.includes(EVERYONE)) return enabled.map((bot) => bot.id);
  if (mentioned.length) return enabled.filter((bot) => mentioned.includes(bot.name)).map((bot) => bot.id);
  if (choice === "all") return enabled.map((bot) => bot.id);
  return enabled.filter((bot) => choice === `bot:${bot.id}`).map((bot) => bot.id);
}

export function canDiscuss(bot: StudioBot, profiles: readonly ModelProfile[]) {
  return acceptsBotMessages(bot) && bot.preferences?.allowPeerCollaboration !== false && bot.preferences?.allowGroupAsk !== false &&
    supportsIsolatedReply(profiles.find(p => p.id === bot.profileId && !p.unavailable && !p.hidden)?.runtime);
}

export function projectAllows(bot: StudioBot, project: GroupProject) {
  return (!project.allowedBotIds?.length || project.allowedBotIds.includes(bot.id)) &&
    (!bot.preferences?.workProjectIds || bot.preferences.workProjectIds.includes(project.id));
}

export function groupReplyRoute(text: string, members: readonly StudioBot[], options: {
  project: boolean; workEnabled: boolean; profiles: readonly ModelProfile[]; ownerId?: string;
  mode: GroupReplyChoice; method: GroupChoice; ordinaryThread?: boolean;
}) {
  const { project, workEnabled, profiles, ownerId, mode, method } = options;
  const enabled = members.filter(acceptsBotMessages);
  const named = groupMentionNames(text, members);
  const canOrganize = workEnabled && enabled.some(bot => canDiscuss(bot, profiles));
  const intent = project ? "auto" : workEnabled ? method : "plain";
  const plan = project ? undefined : intent === "auto" ? inferCoordination(text) : intent === "plain" ? undefined : intent;
  // Keep a follow-up in the ordinary group session that can see its peers. Project groups
  // must never inherit these tool-enabled sessions, even if they previously used ordinary chat.
  const automatic = project || (canOrganize && mode === "auto" && method === "auto" && !named.length && (!options.ordinaryThread || !!plan));
  const organize = automatic ? plan ?? "discuss" : undefined;
  const fallback = enabled.find(bot => bot.id === ownerId) ?? enabled[0];
  const choice: GroupReplyChoice = automatic ? "auto" : mode !== "auto" ? mode :
    plan && !named.length && enabled.length <= 6 ? "all" : fallback ? `bot:${fallback.id}` : "mentions";
  const targets = groupReplyTargets(text, members, choice);
  // Empty targets in automatic mode delegate selection to Host. Never broaden a failed explicit mention.
  const missing = automatic && named.length > 0 && (named.includes(EVERYONE) ? !targets.length : named.length > targets.length);
  return { named, canOrganize, organize, plan, choice, targets, missing };
}
