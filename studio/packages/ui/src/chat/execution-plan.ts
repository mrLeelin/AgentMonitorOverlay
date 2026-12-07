import type { SessionItem } from "@amo-studio/protocol";

const STEP_STATUS = { "✓": "completed", "→": "in-progress", "○": "pending" } as const;
type StepStatus = (typeof STEP_STATUS)[keyof typeof STEP_STATUS];

export interface ExecutionPlan {
  completed: number;
  explanation: string;
  steps: { title: string; status: StepStatus }[];
}

export function readExecutionPlan(item: SessionItem): ExecutionPlan | undefined {
  if (item.type === "agent") {
    // A model without a plan tool can send a complete, standalone plan update in the conversation.
    const markdown = item.markdown.trim();
    if (!markdown.startsWith("```amo-plan")) return;
    const block = /^```amo-plan\r?\n([\s\S]+)\r?\n```$/.exec(markdown);
    if (!block || !block[1]!.split(/\r?\n/).every((line) => /^(✓|→|○) \S/.test(line))) return;
    return parseMarkedPlan(block[1]!);
  }
  if (item.type !== "tool" || item.name !== "update_plan" || item.status === "failed" || item.status === "declined") return;
  // Native Codex and Claude plans persist their own count. Check it against the parsed lines.
  const count = /^(\d+)\/(\d+) 已完成$/.exec(item.summary);
  if (!count) return;
  const plan = parseMarkedPlan(item.input ?? item.detail ?? "");
  if (plan?.completed === Number(count[1]) && plan.steps.length === Number(count[2])) return plan;
}

function parseMarkedPlan(source: string): ExecutionPlan | undefined {
  const [explanation = "", ...parts] = source.split(/^(✓|→|○) /m);
  const steps: ExecutionPlan["steps"] = [];
  for (let i = 0; i < parts.length; i += 2) {
    const status = STEP_STATUS[parts[i] as keyof typeof STEP_STATUS];
    const title = parts[i + 1]!.trim();
    if (!title) return;
    steps.push({ title, status });
  }
  const completed = steps.filter((step) => step.status === "completed").length;
  return { completed, explanation: explanation.trim(), steps };
}
