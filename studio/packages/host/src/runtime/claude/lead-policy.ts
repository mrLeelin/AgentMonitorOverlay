import type { HookCallbackMatcher, HookEvent, SyncHookJSONOutput } from "@anthropic-ai/claude-agent-sdk";
import { dirname, relative, resolve } from "node:path";
import type { Task } from "@amo-studio/protocol";

export const LEAD_READ_ONLY_REASON = "主控可以管理任务和画布；本地文件只读，不能执行命令、修改本地文件、启动执行代理或使用其他写入工具。请把实施工作分配给执行任务。";

// 2026-11-07: plan mode alone is insufficient: ExitPlanMode and an Agent's mode can unlock writes. Deny tools
// before the CLI's approval rules, including already-approved shell commands and third-party MCP tools.
const LEAD_READ_TOOLS = new Set(["Read", "Glob", "Grep", "WebFetch", "WebSearch", "AskUserQuestion", "ToolSearch", "ListMcpResourcesTool", "ReadMcpResourceTool"]);

export function leadReadTools(): string[] { return [...LEAD_READ_TOOLS]; }

// A text match can come from a deleted row, a previous turn or the search itself.
// Limit this to the live Studio store, not project databases, logs or test fixtures.
export function studioSearchProblem(dbPath: string, cwd: string, name: string, args: unknown): string | undefined {
  if (dbPath === ":memory:" || !args || typeof args !== "object") return;
  const { path, file_path, glob } = args as Record<string, unknown>;
  const file = name === "Read" ? file_path : path;
  if (typeof file !== "string") return;
  const target = resolve(cwd, file);
  const database = ["", "-wal", "-shm", "-journal"].some(suffix => !relative(dbPath + suffix, target));
  const fullScan = name === "Grep" && !relative(dirname(dbPath), target) && (!glob || glob === "*" || glob === "**/*");
  if (!database && !fullScan) return;
  return "不能靠文本检索 AMO 状态库或整份数据目录核对当前记录。查机器人建议用 bot_suggestion_status，传来源机器人和已知建议 ID。查任务用 task_get、task_workflow 或 task_read_result。只查日志时指定具体日志文件。缺少工具、权限或编号时列出已有证据和缺口，向直属主控报告并结束本轮，不要换表达式反复搜库。";
}

export function leadToolAllowed(toolName: string): boolean {
  // The AMO server checks a separate task/canvas management allowlist on every call, including cached tool handles.
  return LEAD_READ_TOOLS.has(toolName) || toolName.startsWith("mcp__amo__");
}

/** Plan mode can prompt again for a local workflow tool already allowed by the SDK launch.
 * The runtime must still check the current session's AMO catalog, autoApprove flag and turn purpose. */
export function managedWorkflowTool(name: string, input: Record<string, unknown>, task?: Pick<Task, "lead" | "managerTaskId" | "archivedAt" | "remote">): boolean {
  if (!task || task.archivedAt || task.remote) return false;
  if (name === "decision_request") return !!(task.lead || task.managerTaskId) && (input.audience === undefined || input.audience === "local");
  return !!task.lead && (name === "task_plan_propose" || name === "task_message" || name === "task_review_result" || name === "task_decision_answer");
}

/** Resolve the role on every tool call, so changing a running task into a lead cannot leave an old bypass alive. */
export function leadReadOnlyHooks(isLead: () => boolean, review?: (input: unknown, signal: AbortSignal) => Promise<string | undefined>): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
  return {
    PreToolUse: [{ hooks: [async (input, _id, { signal }): Promise<SyncHookJSONOutput> => {
      if (input.hook_event_name !== "PreToolUse" || !isLead() || leadToolAllowed(input.tool_name)) return {};
      const feedback = input.tool_name === "ExitPlanMode" && review ? await review(input.tool_input, signal).catch(String) : undefined;
      return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: feedback || LEAD_READ_ONLY_REASON } };
    }] }],
  };
}
