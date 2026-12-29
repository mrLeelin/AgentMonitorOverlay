import { EXECUTION_LABELS, executionModeRank, type ExecutionMode, type TaskExecutionChoice, type TaskExecutionUpdate, type TaskExecutionView } from "@amo-studio/protocol";

export function taskExecutionChange(view: TaskExecutionView, choice: TaskExecutionChoice, work?: ExecutionMode, reconfirm = false) {
  const target = choice === "inherit" ? view.projectMode : choice;
  const current = view.effectiveMode ?? work;
  const elevated = reconfirm || target !== "read-only" && (view.needsReconfirm ||
    !target || executionModeRank(target) > executionModeRank(current) ||
    choice !== "inherit" && executionModeRank(target) > executionModeRank(view.projectMode) ||
    !view.isLead && !!work && executionModeRank(target) > executionModeRank(work));
  const tightening = target === "read-only" || !!target && executionModeRank(target) < executionModeRank(current);
  // A task change never grants its children write access. The Host enforces read-only on the entire tree.
  const update: TaskExecutionUpdate = {
    choice, revision: view.revision,
    ...(elevated ? { confirmElevation: true } : {}),
    ...(reconfirm ? { reconfirm: true } : {}),
  };
  return {
    update, target, elevated, tightening,
    confirm: elevated || tightening && (view.inFlight.length > 0 || !!view.affected?.length),
    title: reconfirm ? "重新确认任务例外权限" : elevated ? "确认提高任务执行权限" : "确认收紧任务执行权限",
    modeLabel: target ? EXECUTION_LABELS[target] : "沿用渠道默认",
  };
}
