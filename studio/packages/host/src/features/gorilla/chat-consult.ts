import { supportsIsolatedReply, type GorillaChatPolicy, type StudioBot } from "@amo-studio/protocol";
import type { PlatformHost } from "../../platform-host.js";
import { botChatSkill, botChatWhoami } from "../../core/bot-chat-skill.js";
import { searchCapability } from "./chat-decision.js";
import { HostError } from "../../core/shared.js";
import { assertBotsEnabled } from "../botdata/data.js";

type ConsultHost = PlatformHost<"bots">;

function member(host: ConsultHost, id: string, reviewer: boolean) {
  assertBotsEnabled(host.store);
  const bot = host.bots.bot(id);
  const profile = host.profiles.find((entry) => entry.id === bot.profileId);
  if (!bot.enabled || !supportsIsolatedReply(profile?.runtime) || !host.runtime.replyOnly || (reviewer && (bot.preferences?.receiveMessages === false || bot.preferences?.allowGroupAsk === false))) {
    throw new HostError("conflict", "咨询成员不可用，请检查 Bot 是否已启用、接受提问并使用 Codex 或 Claude 渠道。");
  }
  return bot;
}

export function resolveConsultPeers(host: ConsultHost, policy: GorillaChatPolicy, botIds: readonly string[]): StudioBot[] {
  if (!botIds.length || botIds.length > 3 || new Set(botIds).size !== botIds.length || botIds.includes(policy.botId)) {
    throw new HostError("bad_request", "请选择一到三位不同的其他 Bot 咨询。");
  }
  return botIds.map((id) => member(host, id, true));
}

// The caller checks the project allowlist and owner approval. No Bot session or peer inbox is involved.
export async function consultBots(host: ConsultHost, policy: GorillaChatPolicy, botIds: readonly string[], text: string, signal: AbortSignal, project?: string): Promise<string> {
  signal.throwIfAborted();
  const lead = member(host, policy.botId, false);
  const peers = resolveConsultPeers(host, policy, botIds);
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(100_000)]);
  const cwd = host.commonWorkspace().path;
  function reply(bot: StudioBot, role: string, input: string, limit: AbortSignal) {
    limit.throwIfAborted();
    const who = botChatWhoami({ id: bot.id, name: bot.name, purpose: bot.id === lead.id ? policy.description : bot.purpose }, {
      入口: "猩球办公", 会话: "主人私聊批准的只读咨询", 项目: project, 本轮角色: role, 主人规定: policy.rules, 联网搜索: searchCapability(policy),
    });
    return host.runtime.replyOnly!({ profileId: bot.profileId, options: { model: bot.model ?? undefined, effort: bot.effort ?? undefined }, cwd, signal: limit,
      instructions: [who, botChatSkill(), botChatSkill("gorilla"), "阶段：只读咨询。" + role].join("\n\n"), text: input });
  }
  const peerLimit = AbortSignal.any([deadline, AbortSignal.timeout(65_000)]);
  const reviews = await Promise.all(peers.map(async (bot) => {
    try {
      const answer = await reply(bot, "独立评审", text, peerLimit);
      peerLimit.throwIfAborted();
      const current = member(host, bot.id, true);
      if (current.profileId !== bot.profileId || current.model !== bot.model || current.effort !== bot.effort) return { name: bot.name, answer: "" };
      return { name: bot.name, answer: answer.trim().slice(0, 4000) };
    } catch {
      return { name: bot.name, answer: "" };
    }
  }));
  deadline.throwIfAborted();
  if (!reviews.some((review) => review.answer)) throw new HostError("runtime_error", "本次咨询没有收到有效意见，请稍后重试。");
  const current = member(host, policy.botId, false);
  if (current.profileId !== lead.profileId || current.model !== lead.model || current.effort !== lead.effort) throw new HostError("conflict", "汇总 Bot 的模型已变更，请重新咨询。");
  const summary = await reply(current, "汇总评审", JSON.stringify({ question: text, reviews }), deadline);
  deadline.throwIfAborted();
  const confirmed = member(host, policy.botId, false);
  if (confirmed.profileId !== current.profileId || confirmed.model !== current.model || confirmed.effort !== current.effort) throw new HostError("conflict", "汇总 Bot 的模型已变更，请重新咨询。");
  const missing = reviews.filter((review) => !review.answer).map((review) => review.name);
  const result = summary.trim() || reviews.filter((review) => review.answer).map((review) => `${review.name}：${review.answer}`).join("\n\n");
  return missing.length ? `未收到回复：${missing.join("、")}。\n\n${result}` : result;
}
