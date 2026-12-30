import { DEFAULT_SUBAGENT_LIMIT, MAX_SUBAGENT_LIMIT, type SubagentMode } from "@amo-studio/protocol";
import type { Store } from "../store/store.js";

export const SUBAGENT_MODE_KEY = "settings:subagent-mode";
export const SUBAGENT_LIMIT_KEY = "settings:subagent-limit";

export function isSubagentLimit(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_SUBAGENT_LIMIT;
}

export function readSubagentLimit(store: Pick<Store, "getKv">): number {
  const value = Number(store.getKv(SUBAGENT_LIMIT_KEY)?.value);
  return isSubagentLimit(value) ? value : DEFAULT_SUBAGENT_LIMIT;
}

export function isSubagentMode(value: unknown): value is SubagentMode {
  return value === "manual" || value === "proactive";
}

export function readSubagentMode(store: Pick<Store, "getKv">): SubagentMode {
  const value = store.getKv(SUBAGENT_MODE_KEY)?.value;
  return isSubagentMode(value) ? value : "proactive";
}
