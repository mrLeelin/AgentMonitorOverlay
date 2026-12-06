import type { Id, ModelProfile, RoutingBehavior, RoutingConfig, RoutingGroup, RoutingLane, SubsessionNote, Task } from "@amo-studio/protocol";
import { HostError, SUBSESSION_NOTES_KEY } from "../../core/shared.js";
import type { Store } from "../../store/store.js";
import { BotLeadStore } from "../../store/bot-leads.js";
import { readRoutingConfig, ROUTING_CONFIG_KEY } from "./routing.js";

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
}

/** Find a routing group by exact id or case-insensitive name. */
export function findRoutingGroup(config: RoutingConfig, ref: string | null | undefined): RoutingGroup | null {
  if (!ref || !ref.trim()) return null;
  const trimmed = ref.trim();
  const byId = config.groups.find((g) => g.id === trimmed);
  if (byId) return byId;
  const lower = trimmed.toLowerCase();
  return config.groups.find((g) => g.name.toLowerCase() === lower) ?? null;
}

/**
 * Effective routing group for a lead task:
 * 1. Explicit `task.routingGroupId`
 * 2. Active lead Bot's `routingGroupId`
 * 3. Global `routingConfig.defaultGroupId`
 */
export function resolveLeadRoutingGroup(service: RoutingHostLike, task: Task | null | undefined): RoutingGroup | null {
  const config = loadRoutingConfig(service.store);
  if (!config.groups.length) return null;
  if (task?.routingGroupId) {
    const direct = findRoutingGroup(config, task.routingGroupId);
    if (direct) return direct;
  }
  if (task) {
    const term = new BotLeadStore(service.store).currentTerm(task.id);
    if (term?.botId) {
      const fromBotId = readBotRoutingGroupId(service.store, term.botId);
      if (fromBotId) {
        const fromBot = findRoutingGroup(config, fromBotId);
        if (fromBot) return fromBot;
      }
    }
  }
  if (config.defaultGroupId) return findRoutingGroup(config, config.defaultGroupId);
  return null;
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

/**
 * Resolve a route key (behavior key, id, or name; or "fallback" / omitted) inside an active routing group.
 * Inherits unset effort/fast from 设置 → 子会话. For shared Unity, a matched route must use its configured
 * channel or report a conflict before the lead retries. Other tasks can use the group's fallback for unavailable channels.
 */
export function resolveRouteAssignment(
  service: RoutingHostLike,
  group: RoutingGroup,
  routeRef: string | undefined,
  { sharedUnity = false }: { sharedUnity?: boolean } = {},
): ResolvedLeadRoute | null {
  const config = loadRoutingConfig(service.store);
  const key = (routeRef ?? "").trim();
  let matchedBehavior: RoutingBehavior | null = null;
  let matchedLane: RoutingLane | null = null;

  if (key && key.toLowerCase() !== "fallback") {
    const lower = key.toLowerCase();
    for (const lane of group.lanes) {
      for (const bid of lane.behaviorIds) {
        const b = config.behaviors.find((x) => x.id === bid);
        if (!b) continue;
        if (b.key.toLowerCase() === lower || b.id === key || b.name.toLowerCase() === lower) {
          matchedBehavior = b;
          matchedLane = lane;
          break;
        }
      }
      if (matchedLane) break;
    }
  }

  const routeKey = matchedBehavior?.key ?? "fallback";
  const configured = matchedLane ?? group.lanes.find((lane) => lane.isFallback) ?? group.lanes[0];
  const availableLane = matchedLane && isProfileUsable(service, matchedLane.profileId) ? matchedLane : null;
  const chosen = sharedUnity ? configured : availableLane ?? fallbackLaneOf(service, group);
  if (!chosen) return null;
  if (sharedUnity) {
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
  };
}

/** Format concise, mutually-exclusive route instructions for a lead's role card. */
export function formatLeadRoutingGuide(service: RoutingHostLike, group: RoutingGroup, sharedUnity = false): string[] {
  const config = loadRoutingConfig(service.store);
  const lines: string[] = [];
  const entries: Array<{ behavior: RoutingBehavior; issue?: string }> = [];
  for (const lane of group.lanes) {
    const issue = sharedUnity ? unavailableLaneIssue(service, lane) : undefined;
    for (const bid of lane.behaviorIds) {
      const b = config.behaviors.find((x) => x.id === bid);
      if (b) entries.push({ behavior: b, issue });
    }
  }
  lines.push(`- 主控派工组「${group.name}」已启用：调用 task_plan_propose 拆子任务卡片时，按以下顺序从上往下判断行为并填写 route 参数（系统自动按组配置填充对应模型、思考强度与 Fast，无需手动指定 model）：`);
  for (const [i, { behavior: b, issue }] of entries.entries()) {
    lines.push(`  ${i + 1}. route: "${b.key}"（${b.name}）${b.description ? `：${b.description}` : ""}${issue ? ` 【${issue}】` : ""}`);
  }
  const fallback = group.lanes.find((lane) => lane.isFallback) ?? group.lanes[0];
  const fallbackIssue = sharedUnity && fallback ? unavailableLaneIssue(service, fallback) : undefined;
  lines.push(`  兜底. route: "fallback"（未命中上述任何行为时使用本组主力兜底模型）。${fallbackIssue ? ` 【${fallbackIssue}】` : ""}`);
  if (entries.some(({ issue }) => issue) || fallbackIssue) {
    lines.push("  命中不可用路线时保留原行为，通过 decision_request 说明冲突并请用户确认兼容的型号与强度。");
  }
  return lines;
}
