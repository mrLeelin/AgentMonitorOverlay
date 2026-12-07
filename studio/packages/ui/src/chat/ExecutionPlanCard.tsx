import { useId, useState } from "react";
import { IconCheck, IconChevronDown, IconChevronRight, IconPlan } from "./icons.js";
import type { ExecutionPlan } from "./execution-plan.js";

export function ExecutionPlanCard({ plan, running }: { plan: ExecutionPlan; running: boolean }) {
  const listId = useId();
  const [expanded, setExpanded] = useState<boolean>();
  const open = expanded ?? running;
  const current = running ? plan.steps.find((step) => step.status === "in-progress") : undefined;
  return (
    <section className="execution-plan" aria-label="执行计划" data-testid="execution-plan">
      <button className="execution-plan-head" type="button" aria-expanded={open} aria-controls={listId} onClick={() => setExpanded(!open)}>
        <IconPlan />
        <span className="execution-plan-count" aria-live="polite">任务 {plan.completed}/{plan.steps.length}</span>
        {current && <span className="execution-plan-current" title={current.title}>{current.title}</span>}
        <span className="execution-plan-chevron">{open ? <IconChevronDown /> : <IconChevronRight />}</span>
      </button>
      <div id={listId} hidden={!open} className="execution-plan-body">
        {plan.explanation && <p className="execution-plan-explanation">{plan.explanation}</p>}
        <ul aria-label="执行步骤" className="execution-plan-steps">
          {plan.steps.map((step, i) => {
            const status = !running && step.status === "in-progress" ? "unfinished" : step.status;
            const label = status === "completed" ? "已完成" : status === "in-progress" ? "进行中" : status === "unfinished" ? "未完成" : "待开始";
            return (
              <li key={i} data-state={status} aria-current={status === "in-progress" ? "step" : undefined}>
                <span className="execution-plan-marker" role="img" aria-label={label} title={label}>{status === "completed" && <IconCheck />}</span>
                <span className="execution-plan-step">{step.title}</span>
              </li>
            );
          })}
        </ul>
      </div>
    </section>
  );
}
