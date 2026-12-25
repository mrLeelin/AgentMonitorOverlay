import type { Id, TaskResult } from "@amo-studio/protocol";
import type { Store } from "./store.js";

export const RESULTS_KEY = "task-results:";

// Row identity, unlike updatedAt, distinguishes two writes in the same millisecond and also changes on rollback.
const histories = new WeakMap<NonNullable<ReturnType<Store["cachedKv"]>>, TaskResult[]>();

// Readers may annotate their local results. Copy JSON containers, sharing only immutable primitives (notably long reports).
function copyEvidence<T>(value: T): T {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(copyEvidence) as T;
  const copy = { ...value };
  for (const key of Object.keys(copy) as (keyof T)[]) {
    if (typeof copy[key] === "object") copy[key] = copyEvidence(copy[key]);
  }
  return copy;
}

/** Only persisted data is shared. Authority, acceptance and dependency freshness are evaluated on every read. */
export function taskResults(store: Store, taskId: Id): TaskResult[] {
  const row = store.cachedKv(RESULTS_KEY + taskId);
  if (!row) return [];
  let results = histories.get(row);
  if (!results) {
    results = JSON.parse(row.value) as TaskResult[];
    histories.set(row, results);
  }
  return copyEvidence(results);
}
