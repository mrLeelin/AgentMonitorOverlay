import type { ExecutionPlanMode, SessionRuntime } from "@amo-studio/protocol";
import type { Store } from "../store/store.js";
import { PLAN_TOOL } from "../mcp/names.js";
import { TEST_DATA_GUIDANCE } from "./test-isolation.js";

export const EXECUTION_PLAN_MODE_KEY = "settings:execution-plan-mode";

export function isExecutionPlanMode(value: unknown): value is ExecutionPlanMode {
  return value === "off" || value === "smart" || value === "required";
}

export function readExecutionPlanMode(store: Pick<Store, "getKv">): ExecutionPlanMode {
  const value = store.getKv(EXECUTION_PLAN_MODE_KEY)?.value;
  return isExecutionPlanMode(value) ? value : "smart";
}

// Tool names follow the runtime, even when a channel uses a different underlying model.
const tools: Record<Exclude<SessionRuntime, "remote">, string> = {
  codex: "update_plan",
  claude: "TaskCreate 和 TaskUpdate（旧版用 TodoWrite）",
  dsh: "todo_write",
  deepseek: `mcp__amo__${PLAN_TOOL}`,
  pi: `AMO 工具 ${PLAN_TOOL}（只读主控通过 amo_studio 调用）`,
  antigravity: `原生计划工具（没有时用 AMO 工具 ${PLAN_TOOL}）`,
};

export function planGuidance(runtime: SessionRuntime, mode: ExecutionPlanMode): string {
  if (runtime === "remote") return "";
  if (mode === "off") return "不使用对话执行清单。直接处理任务，不调用清单工具，也不为清单创建看板任务。";
  if (mode === "required") return `多步任务开始前，用 ${tools[runtime]} 列出执行清单，随进度更新，结束时标明实际完成情况。简单问答和单步操作跳过。工具不可用时跳过，不为清单创建看板任务。`;
  return `根据任务复杂度自主决定是否使用执行清单。简单或常规任务直接执行。仅在耗时较长、跨模块或有多个独立交付项时，可用 ${tools[runtime]} 列出执行清单。建清单后仅在阶段切换或结束时合并更新状态，不要为每一步单独更新，结束时标明实际完成情况。工具不可用时跳过，不为清单创建看板任务。`;
}

// Some channels and Bot personas supply only part of the role card, or none at all.
export function missingWorkGuidance(runtime: SessionRuntime, mode: ExecutionPlanMode, existing?: string | null): string {
  if (runtime === "remote") return "";
  return [planGuidance(runtime, mode), TEST_DATA_GUIDANCE].filter(line => !existing?.includes(line)).join("\n\n");
}
