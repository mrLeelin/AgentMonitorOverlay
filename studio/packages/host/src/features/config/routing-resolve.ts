import type { Id, ModelProfile, RoutingBehavior, RoutingConfig, RoutingGroup, RoutingLane, SubsessionNote, Task } from "@amo-studio/protocol";
import { SUBSESSION_NOTES_KEY } from "../../core/shared.js";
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

/**
 * Resolve a route key (behavior key, id, or name; or "fallback" / omitted) inside an active routing group.
 * Automatically falls back to the group's fallback lane when unmatched or when the target lane's profile is unavailable,
 * and inherits unset effort/fast from 设置 → 子会话.
 */
export function resolveRouteAssignment(
  service: RoutingHostLike,
  group: RoutingGroup,
  routeRef: string | undefined,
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

  const chosen = matchedLane && isProfileUsable(service, matchedLane.profileId)
    ? matchedLane
    : fallbackLaneOf(service, group);
  if (!chosen) return null;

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
    routeKey: matchedBehavior ? matchedBehavior.key : "fallback",
    profileId: chosen.profileId,
    model: chosen.model ?? null,
    ...(effort ? { effort } : {}),
    ...(typeof fast === "boolean" ? { fast } : {}),
  };
}

/** Format concise, mutually-exclusive route instructions for a lead's role card. */
export function formatLeadRoutingGuide(service: RoutingHostLike, group: RoutingGroup): string[] {
  const config = loadRoutingConfig(service.store);
  const lines: string[] = [];
  const entries: Array<{ key: string; name: string; desc: string }> = [];
  for (const lane of group.lanes) {
    for (const bid of lane.behaviorIds) {
      const b = config.behaviors.find((x) => x.id === bid);
      if (b) entries.push({ key: b.key, name: b.name, desc: b.description });
    }
  }
  lines.push(`- 主控派工组「${group.name}」已启用：调用 task_plan_propose 拆子任务卡片时，按以下顺序从上往下判断行为并填写 route 参数（系统自动按组配置填充对应模型、思考强度与 Fast，无需手动指定 model）：`);
  for (const [i, e] of entries.entries()) {
    lines.push(`  ${i + 1}. route: "${e.key}"（${e.name}）${e.desc ? `：${e.desc}` : ""}`);
  }
  lines.push(`  兜底. route: "fallback"（未命中上述任何行为时使用本组主力兜底模型）。`);
  return lines;
}
