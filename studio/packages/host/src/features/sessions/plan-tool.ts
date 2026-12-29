import { executionPlanTool } from "@amo-studio/protocol";
import { z } from "zod";
import { fail, json, type AmoTool, type McpCaller } from "../../mcp/tool-kit.js";
import type { HostCore } from "../../core/feature.js";
import { PLAN_TOOL } from "../../mcp/names.js";
import { readExecutionPlanMode } from "../../core/plan-guidance.js";
import { planFields, planStatus } from "../../runtime/execution-plan.js";
import { newId } from "../../store/store.js";

const schema = z.object({
  plan: z.array(z.object({ step: z.string().trim().min(1).max(500), status: planStatus })).max(100),
}).strict();

/** The MCP bridge can wrap tool names and hide arguments. Record only accepted snapshots here, at the caller's turn. */
export function planTools(service: Pick<HostCore, "store" | "publish">, caller: McpCaller | null, discovering: boolean): AmoTool[] {
  const { store } = service;
  const mode = readExecutionPlanMode(store);
  if (mode === "off") return [];
  const source = caller && store.getSession(caller.sessionId);
  if (!discovering && (!source || executionPlanTool(source.runtime) !== "bridge")) return [];
  return [{
    name: PLAN_TOOL, title: "更新本轮执行清单",
    description: (mode === "required" ? "Show a checklist before starting multi-step work." : "Optionally show a checklist only for long tasks, work across modules, or multiple independent deliverables.") +
      " Use this when no native plan tool is available. Send the full ordered plan when creating or revising it, including final step statuses. Update only at major milestones or completion to avoid extra turns. Use [] to clear. Does not create or modify board tasks.",
    inputSchema: schema.shape,
    readOnly: false, autoApprove: true,
    run(args) {
      if (readExecutionPlanMode(store) === "off") return fail("设置中已关闭执行清单。");
      const session = caller && store.getSession(caller.sessionId);
      if (!session || session.runtime !== source?.runtime || executionPlanTool(session.runtime) !== "bridge" || session.archivedAt) return fail("当前会话不能更新执行清单。");
      const parsed = schema.safeParse(args);
      if (!parsed.success) return fail("请提供完整的 plan 列表，每步包含 step 和 status（pending、in_progress 或 completed）。");
      const [turn] = store.findItems(session.id, "turn", {}, { newest: true, limit: 1 });
      if (turn?.type !== "turn" || turn.state !== "running") return fail("当前没有进行中的回合。");
      const fields = planFields(parsed.data.plan.map(({ step, status }) => ({ content: step, status })));
      const [prior] = store.findItems(session.id, "tool", { "raw.turnId": turn.turnId, name: "update_plan" }, { newest: true, limit: 1 });
      if (prior?.type === "tool") {
        if (prior.raw?.method !== PLAN_TOOL && prior.raw?.method !== "plan/clear") return fail("本轮已有原生执行清单，请继续使用原生计划工具。");
        service.publish({ type: "item.updated", item: store.replaceItem({ ...prior, ...fields, raw: { ...prior.raw, method: PLAN_TOOL } }) });
      } else if (parsed.data.plan.length || store.latestExecutionPlan(session.id)) {
        const item = store.appendItem({
          id: newId("i"), sessionId: session.id, createdAt: new Date().toISOString(), type: "tool", ...fields, status: "completed",
          raw: { runtime: session.runtime, method: PLAN_TOOL, turnId: turn.turnId },
        });
        service.publish({ type: "item.appended", item });
      }
      return json({ progress: fields.summary });
    },
  }];
}
