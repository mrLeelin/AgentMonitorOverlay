import { createHash } from "node:crypto";
import type { Id } from "@amo-studio/protocol";
import type { Store } from "../../store/store.js";

// All editor providers share the timing vocabulary, never a lane or a project path.
const HISTORY = "editor-usage.v1";
const HISTORY_LIMIT = 1024;
export const EDITOR_STAGES = ["compiling", "testing", "collecting", "restoring", "blocked"] as const;
export type EditorStage = typeof EDITOR_STAGES[number];
export type EditorProgress = { stage: EditorStage; at: number };
export const TEST_OUTCOMES = ["passed", "failed", "retryable", "blocked"] as const;
export type TestOutcome = typeof TEST_OUTCOMES[number];
export type WaitReason = "occupied" | "reserved" | "checking" | "playing" | "compiling" | "claimable" | "offered" | "unknown";
export type WaitBreakdown = Partial<Record<WaitReason, number>>;
export type EditorCheck = {
  resultAt: number;
  outcome: TestOutcome;
  retestAt?: number;
  retestResultAt?: number;
  retestOutcome?: TestOutcome;
};
export type PhaseTimes = { compileMs?: number; preparedAt?: number; boundAt?: number; commandMs?: number; caseMs?: number; stages?: Partial<Record<EditorStage, number>> };
export type EditorUsage = {
  timings?: PhaseTimes;
  provider: string;
  resourceId: string;
  taskId: Id;
  sessionId: Id;
  queuedAt?: number;
  waitMs?: WaitBreakdown;
  readyAt?: number;
  offeredAt?: number;
  acquiredAt?: number;
  progress?: EditorProgress;
  check?: EditorCheck;
  endedAt: number;
  endReason: "release" | "cancel" | "timeout" | "undelivered" | "invalidated";
};

export function editorResourceId(project: string): string {
  return createHash("sha256").update(project).digest("hex");
}

/** Store terminal observations only. A lost history must not prevent handing the editor back. */
export function recordEditorUsage(store: Store, ended: EditorUsage[]): void {
  if (!ended.length) return;
  let previous: EditorUsage[] = [];
  try {
    const saved = JSON.parse(store.getKv(HISTORY)?.value ?? "[]");
    if (Array.isArray(saved)) previous = saved;
  } catch { /* recover from an unreadable history */ }
  store.setKv(HISTORY, JSON.stringify([...previous, ...ended].slice(-HISTORY_LIMIT)));
}
