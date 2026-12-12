import { selectLeadRoutingGroup, type Id, type ModelProfile, type RoutingBehavior, type RoutingConfig, type RoutingGroup, type RoutingLane, type SubsessionNote, type Task } from "@amo-studio/protocol";
import { HostError, SUBSESSION_NOTES_KEY } from "../../core/shared.js";
import type { Store } from "../../store/store.js";
import { BotLeadStore } from "../../store/bot-leads.js";
import { readRoutingConfig, routeBot, ROUTING_CONFIG_KEY } from "./routing.js";

export interface RoutingHostLike {
  readonly store: Store;
  readonly profiles: readonly ModelProfile[];
}

function loadRoutingConfig(store: Store): RoutingConfig {
  return readRoutingConfig(store.getKv(ROUTING_CONFIG_KEY)?.value);
}

function loadSubsessionNotes(store: Store): SubsessionNote[] {
  try {
    const v = JSON.parse(store.getKv(SUBSESSION_NOTES_KEY)?.value ?? "[]") as unknown;
    return Array.isArray(v) ? (v as SubsessionNote[]) : [];
  } catch {
    return [];
  }
}

export interface ResolvedLeadRoute {
  group: RoutingGroup;
  lane: RoutingLane;
  behavior: RoutingBehavior | null;
  routeKey: string;
  profileId: Id;
  model: string | null;
  effort?: string;
  fast?: boolean;
  /**
   * Set when the route is handed to a Bot (Bot 持卡 step 4, 2026-12-11): the Bot holds the card on its own model. lane and
   * its model are then the group's fallback, used when the lead dispatches with holderBotId: null.
   */
  botId?: Id;
}

export function resolveLeadRoutingGroup(service: RoutingHostLike, task: Task | null | undefined): RoutingGroup | null {
  return selectLeadRoutingGroup(loadRoutingConfig(service.store), task?.routingGroupId, () => {
    const term = task && new BotLeadStore(service.store).currentTerm(task.id);
    return term ? readBotRoutingGroupId(service.store, term.botId) : null;
  });
}

function readBotRoutingGroupId(store: Store, botId: Id): string | null {
  try {
    const row = store.db.prepare("SELECT json_extract(data, '$.routingGroupId') AS rg FROM studio_bots WHERE id = ?").get(botId) as { rg: string | null } | undefined;
    return row?.rg ?? null;
  } catch {
    return null;
  }
}

function isProfileUsable(service: RoutingHostLike, profileId: Id): boolean {
  const p = service.profiles.find((x) => x.id === profileId);
  return !!p && !p.hidden && !p.unavailable;
}

function fallbackLaneOf(service: RoutingHostLike, group: RoutingGroup): RoutingLane | null {
  const marked = group.lanes.find((l) => l.isFallback);
  if (marked && isProfileUsable(service, marked.profileId)) return marked;
  return group.lanes.find((l) => isProfileUsable(service, l.profileId)) ?? marked ?? group.lanes[0] ?? null;
}

function unavailableLaneIssue(service: RoutingHostLike, lane: RoutingLane): string | undefined {
  const profile = service.profiles.find((p) => p.id === lane.profileId);
  if (!profile || profile.hidden || profile.unavailable) return `渠道「${profile?.label ?? lane.profileId}」当前不可用`;
  return undefined;
}

function groupBehaviors(store: Store, group: RoutingGroup): Array<RoutingBehavior & { botId?: Id }> {
  const config = loadRoutingConfig(store);
  const out: Array<RoutingBehavior & { botId?: Id }> = [];
  for (const lane of group.lanes) {
    for (const bid of lane.behaviorIds) {
      const b = config.behaviors.find((x) => x.id === bid);
      if (b) out.push(b);
    }
  }
  for (const route of group.botRoutes ?? []) {
    const b = config.behaviors.find((x) => x.id === route.behaviorId);
    if (b) out.push({ ...b, botId: route.botId });
  }
  return out;
}

/** Why a route's Bot cannot hold a card now, for the guide and the dispatch error; the full check is taskPlans.holderExecutor. */
export function routeBotIssue(service: RoutingHostLike, botId: Id): string | undefined {
  if (service.store.getKv("bots.enabled")?.value === "0") return "全局 Bots 已关闭";
  const bot = routeBot(service.store, botId);
  if (!bot || bot.deleted) return "Bot 已删除";
  if (!bot.enabled) return `Bot「${bot.name}」已停用`;
  if (!isProfileUsable(service, bot.profileId)) return `Bot「${bot.name}」的渠道当前不可用`;
  return undefined;
}

/** 交给 Bot「UI 助手」（Claude · opus）: who a Bot route hands the card to, and on which model. */
export function routeBotLabel(service: RoutingHostLike, botId: Id): string {
  const bot = routeBot(service.store, botId);
  if (!bot) return "交给 Bot（已删除）";
  const profile = service.profiles.find((p) => p.id === bot.profileId);
  const model = [profile?.label ?? bot.profileId, bot.model].filter(Boolean).join(" · ");
  return `交给 Bot「${bot.name}」${model ? `（${model}）` : ""}`;
}

/** Concise list of valid route values for error messages and role updates. */
export function formatRouteOptions(store: Store, group: RoutingGroup): string {
  const items = groupBehaviors(store, group).map((b) => `"${b.key}"（${b.name}${b.botId ? "，交给 Bot" : ""}）`);
  items.push('"fallback"（兜底）');
  return items.join("、");
}

/** Summary of a lead task's active routing group for role-stamp change detection. */
export function routingGroupSignature(store: Store, task: Task | null | undefined): { id: Id; name: string; routes: string } | null {
  const group = resolveLeadRoutingGroup({ store, profiles: [] }, task);
  if (!group) return null;
  return { id: group.id, name: group.name, routes: formatRouteOptions(store, group) };
}

/**
 * Resolve a route key (behavior key, id, or name; or "fallback" / omitted) inside an active routing group.
 * Inherits unset effort/fast from 设置 → 子会话. For shared Unity, a matched route must use its configured
 * channel or report a conflict before the lead retries. Other tasks can use the group's fallback for unavailable channels.
 * When `strict` is true (lead auto-dispatch), omitted or unknown routes fail with the group's valid options.
 */
export function resolveRouteAssignment(
  service: RoutingHostLike,
  group: RoutingGroup,
  routeRef: string | undefined,
  { sharedUnity = false, strict = false }: { sharedUnity?: boolean; strict?: boolean } = {},
): ResolvedLeadRoute | null {
  const config = loadRoutingConfig(service.store);
  const key = (routeRef ?? "").trim();
  if (strict && !key) {
    throw new HostError("bad_request", `当前主控已启用派工组「${group.name}」，自动派工须指定 route（可选：${formatRouteOptions(service.store, group)}）。`);
  }
  let matchedBehavior: RoutingBehavior | null = null;
  let matchedLane: RoutingLane | null = null;
  let matchedBot: Id | undefined;

  if (key && key.toLowerCase() !== "fallback") {
    const lower = key.toLowerCase();
    const matches = (b: RoutingBehavior) => b.key.toLowerCase() === lower || b.id === key || b.name.toLowerCase() === lower;
    for (const lane of group.lanes) {
      for (const bid of lane.behaviorIds) {
        const b = config.behaviors.find((x) => x.id === bid);
        if (!b) continue;
        if (matches(b)) {
          matchedBehavior = b;
          matchedLane = lane;
          break;
        }
      }
      if (matchedLane) break;
    }
    for (const route of matchedBehavior ? [] : group.botRoutes ?? []) {
      const b = config.behaviors.find((x) => x.id === route.behaviorId);
      if (b && matches(b)) {
        matchedBehavior = b;
        matchedBot = route.botId;
        break;
      }
    }
    if (strict && !matchedBehavior) {
      throw new HostError("bad_request", `派工组「${group.name}」不包含路线「${key}」（可选：${formatRouteOptions(service.store, group)}）。`);
    }
  }

  const routeKey = matchedBehavior?.key ?? "fallback";
  const configured = matchedLane ?? group.lanes.find((lane) => lane.isFallback) ?? group.lanes[0];
  const availableLane = matchedLane && isProfileUsable(service, matchedLane.profileId) ? matchedLane : null;
  const chosen = sharedUnity ? configured : availableLane ?? fallbackLaneOf(service, group);
  if (!chosen) {
    if (strict) throw new HostError("bad_request", `派工组「${group.name}」未配置模型列，请先在「设置 → 主控派工组」中完善配置。`);
    return null;
  }
  // A Bot route runs on the Bot's channel, checked when the Bot takes the card; its fallback lane is checked only when used.
  if (sharedUnity && !matchedBot) {
    const issue = unavailableLaneIssue(service, chosen);
    if (issue) {
      throw new HostError("bad_request", `派工组「${group.name}」的路线「${routeKey}（${matchedBehavior?.name ?? "兜底"}）」不可用：${issue}。请保留任务的原行为分类，调整该路线的配置，或请用户确认兼容的替代型号与强度后再派工。`);
    }
  }
  // Inherit unset effort / fast from 设置 → 子会话 (model-specific first, then channel-wide).
  const notes = loadSubsessionNotes(service.store).filter((n) => n.profileId === chosen.profileId);
  const exactNote = chosen.model ? notes.find((n) => n.model === chosen.model) : undefined;
  const channelNote = notes.find((n) => n.model === null);
  const effort = chosen.effort ?? exactNote?.effort ?? (!chosen.model ? channelNote?.effort : undefined);
  const fast = chosen.fast ?? exactNote?.fast ?? channelNote?.fast;

  return {
    group,
    lane: chosen,
    behavior: matchedBehavior,
    routeKey,
    profileId: chosen.profileId,
    model: chosen.model ?? null,
    ...(effort ? { effort } : {}),
    ...(typeof fast === "boolean" ? { fast } : {}),
    ...(matchedBot ? { botId: matchedBot } : {}),
  };
}

/** Format concise, mutually-exclusive route instructions for a lead's role card. */
export function formatLeadRoutingGuide(service: RoutingHostLike, group: RoutingGroup, sharedUnity = false, workspaceId?: Id): string[] {
  const config = loadRoutingConfig(service.store);
  // Bot 持卡 step 5 (2026-12-11): the lead's own project may leave a route's Bot off its 可接卡 list.
  const workspace = workspaceId ? service.store.getWorkspace(workspaceId) : undefined;
  const lines: string[] = [];
  const entries: Array<{ behavior: RoutingBehavior; issue?: string; bot?: string }> = [];
  for (const lane of group.lanes) {
    const issue = sharedUnity ? unavailableLaneIssue(service, lane) : undefined;
    for (const bid of lane.behaviorIds) {
      const b = config.behaviors.find((x) => x.id === bid);
      if (b) entries.push({ behavior: b, issue });
    }
  }
  for (const route of group.botRoutes ?? []) {
    const b = config.behaviors.find((x) => x.id === route.behaviorId);
    const offList = workspace?.allowedBotIds && !workspace.allowedBotIds.includes(route.botId) ? `项目「${workspace.name}」的可接卡 Bot 名单里没有它` : undefined;
    const issue = routeBotIssue(service, route.botId) ?? offList;
    if (b) entries.push({ behavior: b, bot: routeBotLabel(service, route.botId), ...(issue ? { issue: `Bot 不可用：${issue}` } : {}) });
  }
  lines.push(`- 主控派工组「${group.name}」已启用：调用 task_plan_propose 自动派工执行卡时，按以下顺序从上往下判断行为并填写 route 参数（系统自动按组配置填充对应模型、思考强度与 Fast，不要填写 model）：`);
  for (const [i, { behavior: b, issue, bot }] of entries.entries()) {
    lines.push(`  ${i + 1}. route: "${b.key}"（${b.name}）${bot ? ` → ${bot}` : ""}${b.description ? `：${b.description}` : ""}${issue ? ` 【${issue}】` : ""}`);
  }
  const fallback = group.lanes.find((lane) => lane.isFallback) ?? group.lanes[0];
  const fallbackIssue = sharedUnity && fallback ? unavailableLaneIssue(service, fallback) : undefined;
  lines.push(`  兜底. route: "fallback"（未命中上述任何行为时使用本组主力兜底模型）。${fallbackIssue ? ` 【${fallbackIssue}】` : ""}`);
  if (entries.some(({ bot }) => bot)) {
    lines.push("  交给 Bot 的路线：只填 route，系统让该 Bot 持卡并用它自己的模型。要换别的 Bot，加填 holderBotId 和 holderReason；不用 Bot，填 holderBotId: null 并写 holderReason，按本组兜底模型执行。路线的 Bot 不可用时派工会失败，用这两种办法之一改。");
  }
  if (entries.some(({ issue, bot }) => issue && !bot) || fallbackIssue) {
    lines.push("  命中不可用路线时保留原行为，通过 decision_request 说明冲突并请用户确认兼容的型号与强度。");
  }
  return lines;
}
