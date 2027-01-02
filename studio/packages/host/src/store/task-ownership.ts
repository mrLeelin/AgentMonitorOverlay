import { TASK_PLAN_PHASES, TASK_TEST_SCOPES, type Id, type OrderUnityScope, type TaskPlanPhase, type TaskTestScope } from "@amo-studio/protocol";
import { z } from "zod";
import type { Store } from "./store.js";
import { HostError } from "../core/shared.js";

/**
 * Normalize project-relative file or directory paths that a card may write.
 * Trailing glob suffixes (`/**`, `/*`) from human docs are stripped; wildcards inside a path are refused.
 */
export function normalizeOwnedPaths(value: unknown, what = "ownedPaths"): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new HostError("bad_request", `${what} 必须是项目相对路径数组。`);
  if (!value.length) return undefined;
  if (value.length > 100) throw new HostError("bad_request", `${what} 最多列出 100 个项目内文件或目录。`);
  const normalized = value.map((raw) => {
    if (typeof raw !== "string") throw new HostError("bad_request", `${what} 中的每一项都必须是项目相对路径。`);
    let path = raw.trim().replaceAll("\\", "/");
    if (path.startsWith("/")) {
      throw new HostError("bad_request", `${what} 须使用项目相对路径，不能以斜杠开头：${raw}`);
    }
    while (path.startsWith("./")) path = path.slice(2);
    path = path.replace(/(?:\/\*\*|\/\*|\/)+$/, "");
    if (!path || path.length > 400 || /[*?:\u0000-\u001f]/.test(path) || path.split("/").some((part) => !part || /^\.{1,2}$|^\.git$/i.test(part) || /[ .]$/.test(part))) {
      throw new HostError("bad_request", `${what} 须是项目内的字面文件或目录路径（不能含通配符、上级目录或 Git 元数据）：${raw}`);
    }
    return path;
  });
  return [...new Set(normalized)].sort();
}

export function parseTestScope(value: unknown): TaskTestScope | undefined {
  if (value === undefined) return;
  const scope = TASK_TEST_SCOPES.find(item => item === value);
  if (!scope) throw new HostError("bad_request", "请将 testScope 设为 isolated 或 dynamic-ui。");
  return scope;
}

export const unityScopeInput = z.object({
  mode: z.enum(["editmode", "playmode"]),
  reason: z.string().trim().min(1).max(500),
  visualSteps: z.array(z.number().int().min(1).max(100)).max(100).refine(steps => new Set(steps).size === steps.length),
}).strict();

export interface TaskOwnership {
  unityScope?: OrderUnityScope;
  phase?: TaskPlanPhase;
  testScope?: TaskTestScope;
  ownedPaths?: string[];
}

const ownershipKey = (taskId: Id) => `task.ownership:${taskId}`;

export function taskOwnership(store: Store, taskId: Id | null): TaskOwnership | undefined {
  const raw = taskId ? store.getKv(ownershipKey(taskId))?.value : undefined;
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const phase = TASK_PLAN_PHASES.find((item) => item === parsed.phase);
    const testScope = TASK_TEST_SCOPES.find((item) => item === parsed.testScope);
    const ownedPaths = Array.isArray(parsed.ownedPaths)
      ? parsed.ownedPaths.filter((item): item is string => typeof item === "string" && !!item)
      : undefined;
    const unityScope = parsed.unityScope === undefined ? undefined : unityScopeInput.parse(parsed.unityScope);
    if (!phase && !testScope && !unityScope && !ownedPaths?.length) return undefined;
    return { ...(unityScope ? { unityScope } : {}), ...(phase ? { phase } : {}), ...(testScope ? { testScope } : {}), ...(ownedPaths?.length ? { ownedPaths } : {}) };
  } catch {
    throw new HostError("conflict", "派工范围记录损坏，无法确认授权和验收要求。");
  }
}

export function setTaskOwnership(store: Store, taskId: Id, ownership: TaskOwnership): void {
  if (!ownership.unityScope && !ownership.phase && !ownership.testScope && !ownership.ownedPaths?.length) return;
  const value: TaskOwnership = {
    ...(ownership.unityScope ? { unityScope: ownership.unityScope } : {}),
    ...(ownership.phase ? { phase: ownership.phase } : {}),
    ...(ownership.testScope ? { testScope: ownership.testScope } : {}),
    ...(ownership.ownedPaths?.length ? { ownedPaths: ownership.ownedPaths } : {}),
  };
  store.setKv(ownershipKey(taskId), JSON.stringify(value));
}
