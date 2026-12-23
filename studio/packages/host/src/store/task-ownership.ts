import { TASK_PLAN_PHASES, TASK_TEST_SCOPES, type Id, type TaskPlanPhase, type TaskTestScope } from "@amo-studio/protocol";
import type { Store } from "./store.js";
import { HostError } from "../core/shared.js";

export function parseTestScope(value: unknown): TaskTestScope | undefined {
  if (value === undefined) return;
  const scope = TASK_TEST_SCOPES.find(item => item === value);
  if (!scope) throw new HostError("bad_request", "请将 testScope 设为 isolated 或 dynamic-ui。");
  return scope;
}

export interface TaskOwnership {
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
    if (!phase && !testScope && !ownedPaths?.length) return undefined;
    return { ...(phase ? { phase } : {}), ...(testScope ? { testScope } : {}), ...(ownedPaths?.length ? { ownedPaths } : {}) };
  } catch {
    return undefined;
  }
}

export function setTaskOwnership(store: Store, taskId: Id, ownership: TaskOwnership): void {
  if (!ownership.phase && !ownership.testScope && !ownership.ownedPaths?.length) return;
  const value: TaskOwnership = {
    ...(ownership.phase ? { phase: ownership.phase } : {}),
    ...(ownership.testScope ? { testScope: ownership.testScope } : {}),
    ...(ownership.ownedPaths?.length ? { ownedPaths: ownership.ownedPaths } : {}),
  };
  store.setKv(ownershipKey(taskId), JSON.stringify(value));
}
