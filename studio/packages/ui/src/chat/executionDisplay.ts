import {
  EXECUTION_LABELS, executionModeRank, executionPermissionId, inTurn, modelExecution, sessionExecutionMode,
  type ExecutionMode, type ProfileChoices, type Session, type SessionExecutionStatus, type SessionRuntime, type TaskExecutionMode, type TaskExecutionView,
} from "@amo-studio/protocol";

export const taskModes = ["read-only", "standard", "full"] as const;
export const executionSources = {
  default: "全局默认", project: "项目设置", task: "本任务设置", ancestor: "上级任务", tree: "本次任务树", person: "本卡单独设置", batch: "批量调整",
};

// Only offer a native option when the channel actually supports this exact level.
// A fallback to read-only is useful for inheritance, never for an explicit writable selection.
export function exactPermission(mode: TaskExecutionMode, runtime: SessionRuntime | undefined, choices: ProfileChoices | null, limit?: ExecutionMode) {
  if (!runtime) return;
  const id = executionPermissionId(mode, runtime);
  if (!id || !choices?.permissions.some(p => p.id === id && !p.unavailable)) return;
  if (limit && modelExecution(limit, runtime, id)?.executionMode !== mode) return;
  return id;
}

export function sessionRestriction(view: TaskExecutionView, work: ExecutionMode | undefined, target: TaskExecutionMode,
  runtime: SessionRuntime, choices: ProfileChoices | null) {
  if (view.isLead || view.lockedByAncestor || view.needsReconfirm || view.tightening) return;
  if (target === "full" || !work && target !== "read-only") return;
  if (work && executionModeRank(target) >= executionModeRank(work)) return;
  if (view.effectiveMode && executionModeRank(target) >= executionModeRank(view.effectiveMode)) return;
  return exactPermission(target, runtime, choices, view.effectiveMode);
}

export function inheritedPermission(runtime: SessionRuntime | undefined, choices: ProfileChoices | null, limit?: ExecutionMode) {
  const resolved = limit && runtime ? modelExecution(limit, runtime) : undefined;
  const id = limit ? resolved?.permission : choices?.defaultPermission;
  const native = choices?.permissions.find(p => p.id === id);
  const mode = resolved?.executionMode ?? sessionExecutionMode({ permission: id });
  const problem = limit && !resolved ? "此渠道无法落实当前限制，请切换渠道" : native?.unavailable;
  const label = problem || (mode ? EXECUTION_LABELS[mode] : native?.label ?? "渠道默认");
  const narrowed = !!limit && !!mode && limit !== mode;
  return { id, mode, problem, label, narrowed };
}

export function executionDisplay(session: Pick<Session, "status" | "options">, access: SessionExecutionStatus, defaultId?: string, lead = false) {
  const running = inTurn(session.status);
  const id = access.workPermission ?? session.options.permission ?? defaultId;
  const legacyMode = (lead || access.managed) && id === "workspace-write" && !session.options.executionMode ? "limited"
    : sessionExecutionMode({ permission: id, executionMode: access.workPermission ? undefined : session.options.executionMode });
  const work = access.unavailable ? undefined : access.taskReadOnly || access.needsReconfirm ? "read-only" : access.workMode ?? legacyMode;
  const current = running ? (access.currentVerified === true ? access.currentMode : undefined) : work;
  const different = running && current && work && current !== work && !access.tightening;
  const shown = lead && !running && current === "read-only" && !access.taskReadOnly && access.effectiveMode ? access.effectiveMode : current;
  const legacyApproval = running && access.currentVerified && current === "full" &&
    (access.currentApproval === "untrusted" ? " · 逐条询问" : access.currentApproval === "on-request" ? " · 按需询问" : "");
  const label = access.tightening ? "正在收紧" : running && !current ? "本轮权限未核实"
    : !running && access.unavailable ? "需切换渠道" : shown ? EXECUTION_LABELS[shown] + (legacyApproval || "") : "权限未核实";
  const exception = access.isException && !access.needsReconfirm && !access.taskReadOnly;
  const suffix = access.needsReconfirm ? " · 待重确认" : !exception || access.tightening || different ? ""
    : shown === "read-only" || !current ? " · 任务例外可写" : " · 例外可写";
  const leadRole = !lead ? undefined : access.fixed ? "主控固定只读"
    : !running && access.automatic && session.options.permission === "read-only" && !access.taskReadOnly ? "主控自动读写"
    : current === "read-only" ? "主控仅协调" : current ? "主控可写" : "主控";
  return { work, current, label: (different ? "本轮 · " : "") + label + suffix, leadRole, exception, difference: different ? "下次工作使用" + EXECUTION_LABELS[work] : undefined };
}
