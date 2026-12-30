import { DEFAULT_SUBAGENT_LIMIT, type ExecutionPlanMode, type SessionRuntime } from "@amo-studio/protocol";
import type { Store } from "../store/store.js";
import { PLAN_TOOL } from "../mcp/names.js";
import { TEST_DATA_GUIDANCE } from "./test-isolation.js";
import type { RoleSubject } from "./role.js";
import { readSubagentMode } from "./subagent-mode.js";
import { canAutoDelegate, isAutoAssistant } from "./subagent-policy.js";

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

// A Codex opening card precedes session creation. Later cards use the persisted association.
export function subagentPolicy(store: Store, session: RoleSubject) {
  if (session.autoAssistant || (session.id && isAutoAssistant(store, session.id))) return "assistant";
  if (canAutoDelegate(store, session)) return readSubagentMode(store);
  return undefined;
}

export function subagentGuidance(policy: ReturnType<typeof subagentPolicy>, limit = DEFAULT_SUBAGENT_LIMIT): string {
  if (policy === "assistant") return "你是自动只读助手。只调查或复核指定问题，不修改文件、不再委派、不提交交付。回复结论、证据和未验证项，系统自动回报发起者。";
  if (policy === "manual") return "子代理协作仅按要求开启。只有用户明确要求分工或点名模型执行时才委派，不主动开 AMO 子会话或原生子代理，明确要求的委派省略 automatic。";
  if (policy === "proactive") return `主动协作仅限用户直接发起的工作回合。独立调查或交叉复核可并行时，优先按需安排只读助手，自己继续主线并核对结果。每条请求最多安排 ${limit} 个，每个主会话同时最多运行 ${limit} 个。简单任务、用户要求独立完成、收到回报或通知时不主动派工。先查 session_routes，有组按行为填 route（未匹配用 fallback），无组省略 route。用 session_start 传 automatic: true 和独立任务 text，省略 model、effort、fast，系统自动回报。仅在确认无组、渠道允许且能限制为只读时可选原生子代理，不能与 AMO 重复派工。工具或权限不支持时自行完成，不提权、不擅自换模型。用户明确要求的分工或点名模型仍按对应规则，省略 automatic。`;
  return "";
}

// Some channels and Bot personas supply only part of the role card, or none at all.
export function missingWorkGuidance(runtime: SessionRuntime, mode: ExecutionPlanMode, existing?: string | null, collaboration = ""): string {
  if (runtime === "remote") return "";
  return [planGuidance(runtime, mode), TEST_DATA_GUIDANCE, collaboration].filter(line => line && !existing?.includes(line)).join("\n\n");
}
