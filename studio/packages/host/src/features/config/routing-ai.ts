import { mkdtemp, rm } from "node:fs/promises";
import { botChatSkill, studioWhoami } from "../../core/bot-chat-skill.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { MAX_ROUTING_BEHAVIORS, MAX_ROUTING_LANES, ROUTING_NAME_MAX, type ModelProfile, type ProfileChoices, type RoutingBehavior, type RoutingGenerateResult, type RoutingGroup } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import type { ReplyOnlyInput } from "../../runtime/runtime.js";
import { newId } from "../../store/store.js";

const laneSchema = z.object({
  profileId: z.string(),
  model: z.string().min(1).max(120).nullable(),
  effort: z.string().min(1).max(40).nullish(),
  fast: z.boolean().nullish(),
  isFallback: z.boolean(),
  behaviorIds: z.array(z.string()).max(MAX_ROUTING_BEHAVIORS),
}).strict();

const botRouteSchema = z.object({ behaviorId: z.string(), botId: z.string() }).strict();

const groupSchema = z.object({
  name: z.string().trim().min(1).max(ROUTING_NAME_MAX),
  lanes: z.array(laneSchema).min(1).max(MAX_ROUTING_LANES),
  botRoutes: z.array(botRouteSchema).max(MAX_ROUTING_BEHAVIORS).optional(),
}).strict();

/** A Bot the generator may hand behaviors to (Bot 持卡 step 4, 2026-12-11): enabled ones only, with what they are for. */
export interface RoutingAiBot {
  id: string;
  name: string;
  purpose: string;
  profileId: string;
  model: string | null;
}

const instructions = [
  '只返回一个 JSON 对象，格式为 {"name":组名,"lanes":[{"profileId":渠道ID,"model":型号ID或null,"effort":强度或null,"fast":true/false/null,"isFallback":true/false,"behaviorIds":[行为ID]}]}。',
  `组名不超过 ${ROUTING_NAME_MAX} 字，模型列为 1 至 ${MAX_ROUTING_LANES} 个。按用户要求决定名称、列顺序和分工，同一型号可以用不同档位。`,
  "只使用目录中给出的渠道、型号、推理强度和 Fast 能力。model 为 null 时使用该渠道的默认型号。effort 和 fast 为 null 时沿用默认值。",
  "只能引用公用行为池中的行为 ID。每个行为只能分给一个模型列，可以按用户要求留在公用池。必须有且仅有一个主力兜底列。",
  '用户要把某类工作交给 Bot 时，可以加 "botRoutes":[{"behaviorId":行为ID,"botId":BotID}]，只用 bots 里给出的 Bot，按它的用途选。交给 Bot 的行为不能再放进模型列；兜底只能是模型列。用户没提 Bot 时不要加 botRoutes。',
  "修改已有组时，根据用户要求调整原有分工，保留未要求修改的分配。不要输出 Markdown 或额外说明。",
].join("\n");

function invalid(reason: string) {
  return new HostError("runtime_error", `AI 返回的派工配置无效：${reason}。可修改描述或换一个生成渠道重试。`);
}

function readGroup(reply: string) {
  if (reply.length > 100_000) throw invalid("回复过长");
  const json = reply.trim().replace(/^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/iu, "$1");
  const result = groupSchema.safeParse(parseJson(json));
  if (!result.success) throw invalid("没有得到符合格式的组名和模型列");
  if (result.data.lanes.filter((lane) => lane.isFallback).length !== 1) throw invalid("需要恰好一个主力兜底列");
  return result.data;
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text); } catch { throw invalid("回复不是 JSON"); }
}

export async function generateRoutingGroup({ prompt, target, behaviors, bots = [], profiles, catalogs, generator, replyOnly }: {
  prompt: string;
  target: RoutingGroup | undefined;
  behaviors: readonly RoutingBehavior[];
  bots?: readonly RoutingAiBot[];
  profiles: readonly ModelProfile[];
  catalogs: ReadonlyMap<string, ProfileChoices>;
  generator: ModelProfile;
  replyOnly: (input: ReplyOnlyInput) => Promise<string>;
}): Promise<RoutingGenerateResult> {
  const catalog = catalogs.get(generator.id);
  if (!catalog) throw new HostError("runtime_error", `暂时无法读取「${generator.label}」的型号，请重试或换一个生成渠道。`);
  const model = (catalog.models.find((item) => item.isDefault) ?? catalog.models[0])?.id ?? null;
  const channels = profiles.filter((profile) => catalogs.has(profile.id)).map(({ id, label }) => ({
    id, label, models: catalogs.get(id)!.models.map(({ id, label, isDefault, efforts, fast }) => ({ id, label, isDefault: !!isDefault, efforts, fast: !!fast })),
  }));
  const deadline = AbortSignal.timeout(120_000);
  const cwd = await mkdtemp(join(tmpdir(), "amo-routing-ai-"));
  let reply: string;
  try {
    reply = await replyOnly({
      profileId: generator.id, options: model ? { model } : {}, cwd, signal: deadline,
      instructions:[studioWhoami("主控派工组配置助手",{入口:target?"调整分工":"设计分工",权限:"仅读取本轮配置并给出草案，无工具"}),
        botChatSkill("proposal"),instructions].join("\n\n"),
      text: JSON.stringify({ prompt, channels, behaviors, ...(bots.length ? { bots: bots.map(({ id, name, purpose, profileId, model }) => ({ id, name, purpose: purpose.slice(0, 200), profileId, model })) } : {}), ...(target ? { currentGroup: target } : {}) }),
    });
    deadline.throwIfAborted();
  } catch (err) {
    if (deadline.aborted) throw new HostError("runtime_error", "生成派工组超时，请重试或换一个生成渠道。");
    throw err;
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => {});
  }

  const result = readGroup(reply);
  const behaviorIds = new Set(behaviors.map((behavior) => behavior.id));
  const assigned = new Set<string>();
  const lanes = result.lanes.map((lane) => {
    const models = catalogs.get(lane.profileId)?.models;
    if (!models) throw invalid(`渠道「${lane.profileId}」不可用`);
    const selected = lane.model === null ? models.find((item) => item.isDefault) ?? models[0] : models.find((item) => item.id === lane.model);
    if (lane.model !== null && !selected) throw invalid(`型号「${lane.model}」不在渠道目录中`);
    if (lane.effort && !selected?.efforts.includes(lane.effort)) throw invalid(`型号不支持强度「${lane.effort}」`);
    if (lane.fast && !selected?.fast) throw invalid("指定的型号不支持 Fast");
    for (const id of lane.behaviorIds) {
      if (!behaviorIds.has(id)) throw invalid(`行为「${id}」不在公用行为池`);
      if (assigned.has(id)) throw invalid(`行为「${id}」被分配给了多个模型列`);
      assigned.add(id);
    }
    return { ...lane, id: newId("rlane") };
  });
  // Checked like a save (checkRoutingConfig): one place per behavior, and only the Bots it was given.
  const botIds = new Set(bots.map((bot) => bot.id));
  const botRoutes = (result.botRoutes ?? []).map((route) => {
    if (!behaviorIds.has(route.behaviorId)) throw invalid(`行为「${route.behaviorId}」不在公用行为池`);
    if (assigned.has(route.behaviorId)) throw invalid(`行为「${route.behaviorId}」同时分给了模型列和 Bot`);
    if (!botIds.has(route.botId)) throw invalid(`Bot「${route.botId}」不在可用的 Bot 里`);
    assigned.add(route.behaviorId);
    return { behaviorId: route.behaviorId, botId: route.botId };
  });
  const name = target?.name ?? result.name;
  return {
    name, lanes, ...(botRoutes.length ? { botRoutes } : {}), addedBehaviors: [], generatedBy: { profileId: generator.id, model },
    summary: `AI 已为「${name}」生成 ${lanes.length} 个模型列${botRoutes.length ? `、${botRoutes.length} 项交给 Bot` : ""}，分配 ${assigned.size} 项行为。`,
  };
}
