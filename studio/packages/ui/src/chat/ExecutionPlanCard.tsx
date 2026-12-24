import { useId, useState } from "react";
import { IconCheck, IconChevronRight, IconPause, IconPlan } from "./icons.js";
import type { ExecutionPlan } from "./execution-plan.js";

const planClock = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

export function ExecutionPlanCard({ plan, running, showSteps, recordedAt, previous = false }: { plan: ExecutionPlan; running: boolean; showSteps: boolean; recordedAt: string; previous?: boolean }) {
  const listId = useId();
  const [expanded, setExpanded] = useState<boolean>();
  const open = expanded ?? showSteps;
  const current = running ? plan.steps.find((step) => step.status === "in-progress") : undefined;
  const allDone = plan.steps.length > 0 && plan.completed === plan.steps.length;
  const pct = plan.steps.length > 0 ? Math.round((plan.completed / plan.steps.length) * 100) : 0;
  const recorded = Date.parse(recordedAt);
  return (
    <section className="execution-plan" aria-label="执行计划" data-testid="execution-plan" data-open={open || undefined} data-complete={allDone || undefined}>
      <div className="execution-plan-heading">
        <button className="execution-plan-head" type="button" aria-expanded={open} aria-controls={listId} onClick={() => setExpanded(!open)}>
          <span className="execution-plan-chevron"><IconChevronRight /></span>
          <span className="execution-plan-icon"><IconPlan /></span>
          <span className="execution-plan-count" aria-live="polite">{previous ? "历史清单" : "任务"} {plan.completed}/{plan.steps.length}</span>
          {previous && <span className="execution-plan-history">本轮未更新</span>}
          {plan.steps.length > 0 && (
            <span className="execution-plan-bar" aria-hidden="true">
              <span className="execution-plan-bar-fill" style={{ width: `${pct}%` }} />
            </span>
          )}
          {current && <span className="execution-plan-current" title={current.title}>{current.title}</span>}
        </button>
        {(showSteps || previous) && Number.isFinite(recorded) && <time className="execution-plan-time" dateTime={recordedAt} title={previous ? "历史清单记录时间" : "首次收到执行计划的时间"}>{previous ? new Date(recorded).toLocaleDateString("zh-CN") + " " : ""}{planClock.format(recorded)}</time>}
      </div>
      <div id={listId} hidden={!open} className="execution-plan-body">
        {plan.explanation && <p className="execution-plan-explanation">{plan.explanation}</p>}
        <ul aria-label="执行步骤" className="execution-plan-steps">
          {plan.steps.map((step, i) => {
            const status = !running && step.status === "in-progress" ? "unfinished" : step.status;
            const label = status === "completed" ? "已完成" : status === "in-progress" ? "进行中" : status === "unfinished" ? "未完成" : "待开始";
            return (
              <li key={i} data-state={status} aria-current={status === "in-progress" ? "step" : undefined}>
                <span className="execution-plan-marker" role="img" aria-label={label} title={label}>
                  {status === "completed" ? <IconCheck /> : status === "unfinished" ? <IconPause /> : null}
                </span>
                <span className="execution-plan-step">{step.title}</span>
              </li>
            );
          })}
        </ul>
      </div>
    </section>
  );
}
