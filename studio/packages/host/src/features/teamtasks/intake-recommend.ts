import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseRemoteProfileId, supportsIsolatedReply } from "@amo-studio/protocol";
import { z } from "zod";
import type { PlatformHost } from "../../platform-host.js";
import { botsEnabled } from "../botdata/data.js";
import { botChatSkill, botChatWhoami } from "../../core/bot-chat-skill.js";

const recommendation = z.object({ leadBotId: z.string().min(1).nullable() }).strict();

// A recommendation grants no authority. The caller rechecks project eligibility before accepting the ticket.
export async function recommendLead(host: PlatformHost<"bots">, dispatcherBotId: string, candidateBotIds: readonly string[], title: string, cancel?: AbortSignal): Promise<string | null> {
  let cwd: string | undefined;
  try {
    if (!title.trim() || !candidateBotIds.length || !host.runtime.replyOnly || !botsEnabled(host.store)) return null;
    const bots = host.bots.list().filter((bot) => bot.enabled);
    const dispatcher = bots.find((bot) => bot.id === dispatcherBotId);
    if (!dispatcher) return null;
    const profile = host.profiles.find((item) => item.id === dispatcher.profileId);
    if (!profile || profile.hidden || profile.unavailable || parseRemoteProfileId(profile.id) || !supportsIsolatedReply(profile.runtime)) return null;
    const candidates = bots.filter((bot) => candidateBotIds.includes(bot.id)).map(({ id, name, purpose }) => ({ id, name, purpose: purpose.slice(0, 500) }));
    if (!candidates.length) return null;

    cwd = await mkdtemp(join(tmpdir(), "amo-intake-"));
    const timeout = AbortSignal.timeout(120_000);
    const signal = cancel ? AbortSignal.any([cancel, timeout]) : timeout;
    if (signal.aborted) return null;
    const instructions=[botChatWhoami(dispatcher,{入口:"团队工单分配",权限:"只读工单标题和候选用途，推荐一名主控，不使用工具"}),
      botChatSkill("proposal"),'只返回 JSON 对象 {"leadBotId":"候选 ID"}。信息不足、没有明确匹配或无法判断时返回 {"leadBotId":null}。'].join("\n\n");
    const reply = await host.runtime.replyOnly({
      profileId: profile.id, options: { model: dispatcher.model ?? undefined, effort: dispatcher.effort ?? undefined },
      cwd, instructions, text: JSON.stringify({ title, candidates }), signal,
    });
    if (signal.aborted || reply.length > 4096) return null;
    const { leadBotId } = recommendation.parse(JSON.parse(reply));
    return candidates.some((bot) => bot.id === leadBotId) ? leadBotId : null;
  } catch {
    return null;
  } finally {
    if (cwd) await rm(cwd, { recursive: true, force: true }).catch(() => {});
  }
}
