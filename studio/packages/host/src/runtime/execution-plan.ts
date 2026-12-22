import { z } from "zod";
import type { Id, ToolFields } from "@amo-studio/protocol";
import { PLAN_TOOL } from "../mcp/names.js";
import { readExecutionPlanMode } from "../core/plan-guidance.js";
import type { RuntimeCore } from "./runtime.js";

export const planStatus = z.enum(["pending", "in_progress", "completed"]);
export type PlanStep = { content: string; status: z.infer<typeof planStatus> };
const entries = z.array(z.object({ content: z.string().trim().min(1), status: planStatus }));
const marker = { pending: "○", in_progress: "→", completed: "✓" };

/** Keep the complete snapshot in input: a tool result can overwrite detail. */
export function planFields(steps: PlanStep[]): Pick<ToolFields, "name" | "kind" | "summary" | "input"> {
  const done = steps.filter((step) => step.status === "completed").length;
  return {
    name: "update_plan", kind: "plan", summary: `${done}/${steps.length} 已完成`,
    input: steps.map(({ status, content }) => `${marker[status]} ${content.trim().replace(/[\r\n]+/g, " ")}`).join("\n"),
  };
}

export function todoFields(raw: unknown) {
  const parsed = entries.safeParse(raw);
  if (parsed.success) return planFields(parsed.data);
}

/** Keep one projection per turn even when native task receipts arrive out of call order. */
export function recordPlan(core: RuntimeCore, sessionId: Id, turn: { planId?: Id }, fields: ReturnType<typeof planFields>, turnId?: string) {
  // Live connections can still emit snapshots after a switch. Let existing cards finish.
  if (!turn.planId && readExecutionPlanMode(core.store) === "off") return;
  if (turn.planId) core.updateItem(turn.planId, (item) => item.type === "tool" ? { ...item, ...fields } : item);
  else turn.planId = core.appendItem(sessionId, { type: "tool", ...fields, status: "completed" }, { method: "plan", turnId }).id;
}

/** ACP sends complete replacements, including [] to clear. Ignore incomplete or out-of-turn updates. */
export function acpPlan(core: RuntimeCore, sessionId: Id, turn: { turnId: string; planId?: Id } | null, raw: unknown): boolean {
  const fields = todoFields(raw);
  if (!turn || !fields) return false;
  if (!turn.planId && readExecutionPlanMode(core.store) === "off") return false;
  // A client can start with the AMO tool and later publish native snapshots. Reuse the existing card.
  if (!turn.planId) {
    const [prior] = core.store.findItems(sessionId, "tool", { "raw.turnId": turn.turnId, name: "update_plan" }, { newest: true, limit: 1 });
    if (prior?.raw?.method === PLAN_TOOL || prior?.raw?.method === "plan/clear") {
      if (prior.raw.method === "plan/clear" && !fields.input) return false;
      turn.planId = prior.id;
      core.updateItem(prior.id, (item) => item.type === "tool" && item.raw ? { ...item, ...fields, raw: { ...item.raw, method: "plan" } } : item);
      return true;
    }
    if (!fields.input && !prior) {
      // Clear the previous turn without taking ownership away from a later todo_write or AMO tool.
      if (!core.store.latestExecutionPlan(sessionId)) return false;
      core.appendItem(sessionId, { type: "tool", ...fields, status: "completed" }, { method: "plan/clear", turnId: turn.turnId });
      return true;
    }
  }
  recordPlan(core, sessionId, turn, fields, turn.turnId);
  return true;
}
