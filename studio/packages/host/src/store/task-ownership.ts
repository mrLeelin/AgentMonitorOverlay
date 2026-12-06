import { TASK_PLAN_PHASES, type Id, type TaskPlanPhase } from "@amo-studio/protocol";
import type { Store } from "./store.js";

export interface TaskOwnership {
  phase?: TaskPlanPhase;
  ownedPaths?: string[];
}

const ownershipKey = (taskId: Id) => `task.ownership:${taskId}`;

export function taskOwnership(store: Store, taskId: Id | null): TaskOwnership | undefined {
  const raw = taskId ? store.getKv(ownershipKey(taskId))?.value : undefined;
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const phase = TASK_PLAN_PHASES.find((item) => item === parsed.phase);
    const ownedPaths = Array.isArray(parsed.ownedPaths)
      ? parsed.ownedPaths.filter((item): item is string => typeof item === "string" && !!item)
      : undefined;
    if (!phase && !ownedPaths?.length) return undefined;
    return { ...(phase ? { phase } : {}), ...(ownedPaths?.length ? { ownedPaths } : {}) };
  } catch {
    return undefined;
  }
}

export function setTaskOwnership(store: Store, taskId: Id, ownership: TaskOwnership): void {
  if (!ownership.phase && !ownership.ownedPaths?.length) return;
  const value: TaskOwnership = {
    ...(ownership.phase ? { phase: ownership.phase } : {}),
    ...(ownership.ownedPaths?.length ? { ownedPaths: ownership.ownedPaths } : {}),
  };
  store.setKv(ownershipKey(taskId), JSON.stringify(value));
}
