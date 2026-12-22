import { createHash } from "node:crypto";
import type { Id } from "@amo-studio/protocol";
import type { Store } from "../../store/store.js";

// All editor providers share the timing vocabulary, never a lane or a project path.
const HISTORY = "editor-usage.v1";
const HISTORY_LIMIT = 1024;
export const DIAGNOSIS_MS = 120_000;
export const HOLD_WARNING_MS = 5 * 60_000;
export const HOLD_REPORT_MS = 10 * 60_000;
export const EDITOR_STAGES = ["compiling", "testing", "collecting", "restoring", "blocked"] as const;
export type EditorStage = typeof EDITOR_STAGES[number];
export const STAGE_LABEL: Record<EditorStage, string> = {
  compiling: "编译中", testing: "测试中", collecting: "保存证据", restoring: "恢复现场", blocked: "现场受阻",
};
export type EditorProgress = { stage: EditorStage; at: number };
export const TEST_OUTCOMES = ["passed", "failed", "retryable", "blocked"] as const;
export type TestOutcome = typeof TEST_OUTCOMES[number];
export type EditorCheck = {
  resultAt: number;
  outcome: TestOutcome;
  retestAt?: number;
  retestResultAt?: number;
  retestOutcome?: TestOutcome;
};
export type EditorUsage = {
  provider: string;
  resourceId: string;
  taskId: Id;
  sessionId: Id;
  queuedAt?: number;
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

export function holdAdvice(since: number | undefined, progress: EditorProgress | undefined, waitingCount: number, now: number) {
  const heldMs = since === undefined ? null : Math.max(0, now - since);
  const longHold = since !== undefined && now >= since + HOLD_REPORT_MS;
  const stageRequired = longHold && (!progress || progress.at < since + HOLD_REPORT_MS);
  const shouldYield = longHold && waitingCount > 0;
  return { heldMs, waitingCount, stage: progress?.stage, stageRequired, shouldYield };
}

export function checkAdvice(check: EditorCheck | undefined, waitingCount: number, now: number) {
  if (!check) return { next: "run", canRetest: false, note: "核对版本、实例和现场。按准备好的用例自动测试、取证，不启动游戏。得到结果立即用 result 回报。仅本轮有效。" };
  const elapsedMs = Math.max(0, now - check.resultAt);
  const remainingMs = Math.max(0, DIAGNOSIS_MS - elapsedMs);
  const running = check.retestAt !== undefined && check.retestResultAt === undefined;
  const canRetest = check.outcome === "retryable" && check.retestAt === undefined && !waitingCount && remainingMs > 0;
  const outcome = check.retestOutcome ?? check.outcome;
  const tail = { elapsedMs, remainingMs, canRetest };
  if (running) return { ...tail, next: "finish", note: "仅完成已开始的复测，取证后再次用 result 回报。不要中断正在运行的测试或追加调试。" };
  if (outcome === "blocked") return { ...tail, next: "protect", note: "保留用户现场，记录阻塞。不要代点保存、放弃或停止他人的运行。仅撤销自己的改动，安全后 release。" };
  if (canRetest) return { ...tail, next: "retest", note: "仅限入口小错或补采证据，准备好后先用 retest 核实。获准后最多一次，首次结果后共用 2 分钟，不改断言迎合结果。" };
  return { ...tail, next: "release", note: (waitingCount ? "有其他任务等待，优先交还。" : remainingMs ? "" : "已到 2 分钟提醒时间。") +
    "保存证据，恢复本次操作前的现场后 release。分析日志和修改业务代码放到交还后，复测重新排队。" };
}
