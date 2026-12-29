import { EXECUTION_LABELS, executionModeRank, type ExecutionBatch, type ExecutionMode, type TaskExecutionChoice, type TaskExecutionUpdate, type TaskExecutionView } from "@amo-studio/protocol";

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

export function batchScope(data: ExecutionBatch | null, taskId: string, selected: string[] | undefined, mode: ExecutionMode, future: boolean) {
  const cards = data?.cards ?? [];
  const root = data?.scopeId === taskId;
  const ids = selected ?? (root ? [] : [taskId]);
  const exceeds = (card: ExecutionBatch["cards"][number]) => !!card.ceiling && executionModeRank(mode) > executionModeRank(card.ceiling);
  // A suspended development card may be read-only until reauthorized. The Host marks reviews as blocked.
  const checked = cards.filter(c => ids.includes(c.id) && (root || c.id === taskId) && !c.blocked);
  const affected = checked.filter(c => checked.length === 1 || c.mode !== mode);
  const pinned = checked.some(c => c.fixed);
  const invalid = !data || !!data.pending || checked.some(exceeds) || mode === "read-only" ||
    (pinned && (checked.length !== 1 || future)) || (future && !root) || (!affected.length && !future);
  return { cards, selected: ids, exceeds, checked, affected, pinned, invalid };
}
