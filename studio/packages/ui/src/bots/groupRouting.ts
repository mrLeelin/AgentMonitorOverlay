import { acceptsBotMessages } from "@amo-studio/protocol";
import { botMentionNames, type GroupCoordinationMode, type StudioBot } from "@amo-studio/protocol";

export const coordinationLabels = { discuss: "讨论", collaborate: "协作", relay: "接力" };
export type GroupChoice = "auto" | "plain" | GroupCoordinationMode;

// 汇总成员只建议交办弹窗的默认值，用户手选的方式和仅讨论的要求优先。
export function suggestedMode(plan: { mode: GroupCoordinationMode; automatic?: boolean }, answer?: string) {
  if (!plan.automatic || plan.mode === "discuss") return plan.mode;
  const recommendation = /^建议方式[：:]\s*(讨论|协作|接力)[。 \t]*(?:\r?\n|$)/u.exec(answer?.trim() ?? "")?.[1];
  return recommendation === "讨论" ? "discuss" : recommendation === "接力" ? "relay" : recommendation === "协作" ? "collaborate" : plan.mode;
}

// 只识别明确要求多人参与的句子。普通提问和「先聊聊」沿用原有回复规则。
export function inferCoordination(text: string): GroupCoordinationMode | undefined {
  if (/不要(?:协作|接力|讨论)|不用(?:协作|接力|讨论)|取消(?:协作|接力)|什么是|是什么意思|如何使用|怎么用/.test(text)) return;
  if (/只讨论|仅讨论|先别(?:开工|动手)|暂不(?:开工|执行)|不要(?:开工|执行)/.test(text))
    return /大家|一起|互相|交叉|汇总/.test(text) ? "discuss" : undefined;
  if (/接力(?:完成|处理|执行|检查|工作)|按顺序(?:完成|执行|处理)|[@＠][^@＠]+(?:然后|接着|再由|通过后|完成后)\s*[@＠]/u.test(text)) return "relay";
  if (/协作(?:完成|实现|处理|开发|检查)|分工(?:完成|实现|合作|处理|开发)|讨论.{0,30}再(?:动手|开工|执行|实现|做)|一起(?:完成|实现|开发)/u.test(text)) return "collaborate";
  if (/(?:大家|一起|共同|互相|交叉).{0,12}(?:讨论|评审|提意见|提建议)|讨论.{0,28}汇总/u.test(text)) return "discuss";
}

export type GroupReplyChoice = "all" | "mentions" | `bot:${string}`;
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
