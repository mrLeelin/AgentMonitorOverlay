import {
  DEFAULT_ROUTING_BEHAVIORS,
  MAX_ROUTING_BEHAVIORS,
  MAX_ROUTING_GROUPS,
  MAX_ROUTING_LANES,
  ROUTING_DESC_MAX,
  ROUTING_NAME_MAX,
  type ModelProfile,
  type RoutingBehavior,
  type RoutingConfig,
  type RoutingGroup,
  type RoutingLane,
} from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { newId } from "../../store/store.js";

export const ROUTING_CONFIG_KEY = "routing-config";

export function defaultRoutingConfig(): RoutingConfig {
  return {
    behaviors: DEFAULT_ROUTING_BEHAVIORS.map((b) => ({ ...b })),
    groups: [],
    defaultGroupId: null,
    askOnUpgrade: true,
  };
}

export function readRoutingConfig(raw: string | undefined): RoutingConfig {
  if (!raw) return defaultRoutingConfig();
  try {
    const parsed = JSON.parse(raw) as Partial<RoutingConfig>;
    const behaviors = Array.isArray(parsed.behaviors) ? parsed.behaviors.filter((b) => b && typeof b.id === "string" && typeof b.key === "string" && typeof b.name === "string") : DEFAULT_ROUTING_BEHAVIORS.map((b) => ({ ...b }));
    const groups = Array.isArray(parsed.groups) ? parsed.groups.filter((g) => g && typeof g.id === "string" && typeof g.name === "string" && Array.isArray(g.lanes)) : [];
    const defaultGroupId = typeof parsed.defaultGroupId === "string" && groups.some((g) => g.id === parsed.defaultGroupId) ? parsed.defaultGroupId : null;
    const askOnUpgrade = typeof parsed.askOnUpgrade === "boolean" ? parsed.askOnUpgrade : true;
    return { behaviors, groups, defaultGroupId, askOnUpgrade };
  } catch {
    return defaultRoutingConfig();
  }
}

function slugKey(raw: string, fallback: string, used: Set<string>): string {
  const base = raw.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 32) || fallback;
  let candidate = base;
  let n = 2;
  while (used.has(candidate) || candidate === "fallback") candidate = `${base}_${n++}`;
  used.add(candidate);
  return candidate;
}

export function checkRoutingConfig(raw: unknown, profiles: readonly ModelProfile[]): RoutingConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new HostError("bad_request", "routingConfig must be an object");
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.behaviors) || obj.behaviors.length > MAX_ROUTING_BEHAVIORS) {
    throw new HostError("bad_request", `behaviors must be a list of at most ${MAX_ROUTING_BEHAVIORS}`);
  }
  if (!Array.isArray(obj.groups) || obj.groups.length > MAX_ROUTING_GROUPS) {
    throw new HostError("bad_request", `groups must be a list of at most ${MAX_ROUTING_GROUPS}`);
  }
  const behaviors: RoutingBehavior[] = [];
  const behaviorIds = new Set<string>();
  const usedKeys = new Set<string>();
  for (const [i, item] of (obj.behaviors as unknown[]).entries()) {
    const b = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
    const id = typeof b.id === "string" && b.id.trim() ? b.id.trim() : newId("beh");
    if (behaviorIds.has(id)) throw new HostError("bad_request", `duplicate behavior id ${id}`);
    const name = typeof b.name === "string" ? b.name.trim() : "";
    if (!name || name.length > ROUTING_NAME_MAX) throw new HostError("bad_request", `行为名称不能为空且最多 ${ROUTING_NAME_MAX} 字`);
    const description = typeof b.description === "string" ? b.description.trim() : "";
    if (description.length > ROUTING_DESC_MAX) throw new HostError("bad_request", `行为说明最多 ${ROUTING_DESC_MAX} 字`);
    const key = slugKey(typeof b.key === "string" && b.key.trim() ? b.key : `route_${i + 1}`, `route_${i + 1}`, usedKeys);
    behaviorIds.add(id);
    behaviors.push({ id, key, name, description });
  }

  const groups: RoutingGroup[] = [];
  const groupIds = new Set<string>();
  const groupNames = new Set<string>();
  for (const item of obj.groups as unknown[]) {
    const g = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
    const id = typeof g.id === "string" && g.id.trim() ? g.id.trim() : newId("rgrp");
    if (groupIds.has(id)) throw new HostError("bad_request", `duplicate group id ${id}`);
    const name = typeof g.name === "string" ? g.name.trim() : "";
    if (!name || name.length > ROUTING_NAME_MAX) throw new HostError("bad_request", `分组名称不能为空且最多 ${ROUTING_NAME_MAX} 字`);
    const lowerName = name.toLowerCase();
    if (groupNames.has(lowerName)) throw new HostError("bad_request", `分组名称「${name}」重复`);
    if (!Array.isArray(g.lanes) || g.lanes.length > MAX_ROUTING_LANES) {
      throw new HostError("bad_request", `每个分组最多配置 ${MAX_ROUTING_LANES} 个模型列`);
    }
    const lanes: RoutingLane[] = [];
    const seenBehaviors = new Set<string>();
    const laneIds = new Set<string>();
    let fallbackSeen = false;
    for (const rawLane of g.lanes as unknown[]) {
      const l = rawLane && typeof rawLane === "object" ? (rawLane as Record<string, unknown>) : {};
      const laneId = typeof l.id === "string" && l.id.trim() ? l.id.trim() : newId("rlane");
      if (laneIds.has(laneId)) throw new HostError("bad_request", `duplicate lane id ${laneId}`);
      const profileId = typeof l.profileId === "string" ? l.profileId.trim() : "";
      if (!profileId || !profiles.some((p) => p.id === profileId)) throw new HostError("bad_request", `未知的模型渠道 ${profileId}`);
      const model = l.model === null || l.model === undefined || l.model === "" ? null : typeof l.model === "string" && l.model.length <= 120 ? l.model : undefined;
      if (model === undefined) throw new HostError("bad_request", "model must be string or null");
      if (l.effort !== undefined && l.effort !== null && (typeof l.effort !== "string" || l.effort.length > 40)) {
        throw new HostError("bad_request", "effort must be text or null");
      }
      if (l.fast !== undefined && l.fast !== null && typeof l.fast !== "boolean") {
        throw new HostError("bad_request", "fast must be boolean or null");
      }
      const rawBids = Array.isArray(l.behaviorIds) ? l.behaviorIds : [];
      const bIds: string[] = [];
      for (const bid of rawBids) {
        if (typeof bid !== "string" || !behaviorIds.has(bid) || seenBehaviors.has(bid)) continue;
        seenBehaviors.add(bid);
        bIds.push(bid);
      }
      const isFallback = l.isFallback === true && !fallbackSeen;
      if (isFallback) fallbackSeen = true;
      laneIds.add(laneId);
      lanes.push({
        id: laneId,
        profileId,
        model,
        ...(typeof l.effort === "string" && l.effort ? { effort: l.effort } : {}),
        ...(typeof l.fast === "boolean" ? { fast: l.fast } : {}),
        ...(isFallback ? { isFallback: true } : {}),
        behaviorIds: bIds,
      });
    }
    if (lanes.length && !fallbackSeen) lanes[0]!.isFallback = true;
    groupIds.add(id);
    groupNames.add(lowerName);
    groups.push({ id, name, lanes });
  }

  const defaultGroupId = typeof obj.defaultGroupId === "string" && groupIds.has(obj.defaultGroupId) ? obj.defaultGroupId : null;
  const askOnUpgrade = typeof obj.askOnUpgrade === "boolean" ? obj.askOnUpgrade : true;
  return { behaviors, groups, defaultGroupId, askOnUpgrade };
}
