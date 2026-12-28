import { useState } from "react";
import { AlertCircle, Eye, ShieldAlert, ShieldCheck, X } from "lucide-react";
import {
  EXECUTION_HINTS,
  EXECUTION_LABELS,
  TASK_EXECUTION_CHOICES,
  TASK_EXECUTION_CHOICE_LABELS,
  isElevatedExecutionMode,
  type TaskExecutionChoice,
  type TaskExecutionUpdate,
  type TaskExecutionView,
} from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { Modal } from "../lib/Modal.js";
import { ConfirmDialog } from "../lib/ConfirmDialog.js";
import "../settings/execution-permissions.css";

const SOURCE_TEXT: Record<string, string> = {
  default: "全局默认",
  project: "项目设置",
  task: "本任务设置",
  ancestor: "上级任务",
  tree: "本次任务树",
  person: "本卡单独设置",
  batch: "批量调整",
};

type PendingSave = {
  update: TaskExecutionUpdate;
  title: string;
  danger: boolean;
  elevated: boolean;
  tightening: boolean;
  modeLabel: string;
};

export function TaskExecutionSettingDialog({
  link,
  taskId,
  taskTitle,
  onClose,
}: {
  link: HostLink;
  taskId: string;
  taskTitle?: string;
  onClose(): void;
}) {
  const [problem, setProblem] = useState("");
  const [saving, setSaving] = useState(false);
  const [draftChoice, setDraftChoice] = useState<TaskExecutionChoice>();
  const [draftChildren, setDraftChildren] = useState<boolean>();
  const [pending, setPending] = useState<PendingSave>();

  const [data, setData, reload] = useLiveResource<TaskExecutionView | null>({
    initial: null,
    reset: true,
    load: () => call(link, "GET /api/tasks/:id/execution-setting", { id: taskId }),
    onError: (e) => setProblem(e instanceof Error ? e.message : String(e)),
    reloadOn: (e) => e.type === "settings.updated" || e.type === "task.upserted" || e.type === "session.upserted",
    reloadDelay: 180,
  }, [link, taskId]);

  const choice = draftChoice ?? data?.choice ?? "inherit";
  const includeChildren = draftChildren ?? data?.includeChildren ?? false;
  const projectLabel = data?.projectMode ? EXECUTION_LABELS[data.projectMode] : "沿用渠道默认";
  const effectiveLabel = data?.tightening
    ? "收紧中"
    : data?.needsReconfirm
      ? "只读（待重新确认）"
      : data?.effectiveMode
        ? EXECUTION_LABELS[data.effectiveMode]
        : "沿用渠道默认";

  const canChange = !!data && !saving;
  const dirty = !!data && (choice !== data.choice || (choice !== "inherit" && choice !== "read-only" && includeChildren !== data.includeChildren));

  async function commit(update: TaskExecutionUpdate) {
    setSaving(true);
    setProblem("");
    try {
      const next = await call(link, "PUT /api/tasks/:id/execution-setting", { id: taskId }, update);
      setData(next);
      setDraftChoice(undefined);
      setDraftChildren(undefined);
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
      reload();
    } finally {
      setSaving(false);
      setPending(undefined);
    }
  }

  function requestSave(reconfirm = false) {
    if (!data) return;
    const targetChoice: TaskExecutionChoice = reconfirm ? data.choice : choice;
    const targetChildren = targetChoice === "standard" || targetChoice === "full" ? (reconfirm ? data.includeChildren : includeChildren) : targetChoice === "read-only";
    const elevated = targetChoice !== "inherit" && targetChoice !== "read-only" && (isElevatedExecutionMode(targetChoice, data.projectMode) || data.projectMode === "read-only");
    const tighteningToReadOnly = targetChoice === "read-only" || (targetChoice === "inherit" && data.projectMode === "read-only");
    const update: TaskExecutionUpdate = {
      choice: targetChoice,
      includeChildren: targetChildren,
      ...(elevated ? { confirmElevation: true } : {}),
      ...(reconfirm ? { reconfirm: true } : {}),
    };
    if (elevated || reconfirm || (tighteningToReadOnly && data.inFlight.length > 0)) {
      setPending({
        update,
        title: reconfirm ? "重新确认任务例外权限" : elevated ? "确认提高任务执行权限" : "确认收紧任务为只读",
        danger: targetChoice === "full",
        elevated: elevated || reconfirm,
        tightening: tighteningToReadOnly,
        modeLabel: TASK_EXECUTION_CHOICE_LABELS[targetChoice],
      });
      return;
    }
    void commit(update);
  }

  return (
    <Modal portal label="任务执行权限" className="execution-modal" testId="task-execution-setting-dialog" onClose={onClose} busy={saving}>
      <div className="execution-modal-header">
        <span className="execution-modal-title">
          {data?.effectiveMode === "read-only" ? <Eye size={18} aria-hidden="true" /> : data?.effectiveMode === "full" ? <ShieldAlert size={18} aria-hidden="true" /> : <ShieldCheck size={18} aria-hidden="true" />}
          <strong className="modal-title">任务执行权限</strong>
        </span>
        <button type="button" className="bot-icon-button" aria-label="关闭" onClick={onClose}><X size={17} /></button>
      </div>

      {problem && <p className="error" role="alert">{problem}</p>}
      {!data && !problem && <p>正在读取任务执行权限…</p>}

      {data && (
        <>
          <div className="execution-receipt" role="status" data-testid="task-execution-summary">
            <div>
              <strong>当前生效：{effectiveLabel}</strong>
              {data.source && <span> · 来源：{SOURCE_TEXT[data.source] ?? data.source}</span>}
              {data.isException && !data.needsReconfirm && <span> · 例外可写</span>}
            </div>
            <small>所属项目：{data.workspaceName}（默认：{projectLabel}）</small>
          </div>

          {data.tightening && (
            <div className="execution-risk-banner" role="status" data-testid="task-tightening-banner">
              <AlertCircle size={15} aria-hidden="true" />
              <span>正在收紧中：{data.tighteningReasons.join("；")}。确认已停止或隔离后将显示为「只读」。</span>
            </div>
          )}

          {data.lockedByAncestor && (
            <div className="execution-risk-banner" role="note" data-testid="task-ancestor-lock">
              <AlertCircle size={15} aria-hidden="true" />
              <span>上级任务「{data.lockedByAncestor.title}」当前生效为只读，子任务不能放宽执行权限。</span>
            </div>
          )}

          {data.needsReconfirm && !data.lockedByAncestor && (
            <div className="execution-risk-banner" role="alert" data-testid="task-reconfirm-banner">
              <ShieldAlert size={15} aria-hidden="true" />
              <div>
                <div>项目已重新切换为只读，原单独授权（{TASK_EXECUTION_CHOICE_LABELS[data.choice]}）已暂停写入。</div>
                <div style={{ marginTop: 6, display: "flex", gap: 8 }}>
                  <button type="button" className="btn-primary small" disabled={saving} onClick={() => requestSave(true)} data-testid="task-reconfirm-btn">
                    重新确认继续写入
                  </button>
                  <button type="button" className="link-btn" disabled={saving} onClick={() => void commit({ choice: "inherit" })}>
                    改为跟随项目
                  </button>
                </div>
              </div>
            </div>
          )}

          <div className="execution-cards" role="radiogroup" aria-label="任务执行权限选择">
            {TASK_EXECUTION_CHOICES.map((opt) => {
              const disabledOpt = !canChange || (!!data.lockedByAncestor && opt !== "inherit" && opt !== "read-only");
              const hint = opt === "inherit"
                ? `沿用项目默认（${projectLabel}）`
                : opt === "read-only"
                  ? "整项任务全部会话、机器人和下级任务仅可调查，禁止改文件、改 Git、发文档提案或派可写卡。"
                  : EXECUTION_HINTS[opt];
              return (
                <label key={opt} className={`execution-check${disabledOpt ? " is-blocked" : ""}`}>
                  <input
                    type="radio"
                    name="task-execution-choice"
                    checked={choice === opt}
                    disabled={disabledOpt}
                    onChange={() => setDraftChoice(opt)}
                    data-testid={`task-exec-choice-${opt}`}
                  />
                  <span>
                    {TASK_EXECUTION_CHOICE_LABELS[opt]}
                    <small>{hint}</small>
                  </span>
                </label>
              );
            })}
          </div>

          {(data.isLead || data.hasChildren) && (choice === "standard" || choice === "full") && !data.lockedByAncestor && (
            <label className="execution-check execution-future-check">
              <input
                type="checkbox"
                checked={includeChildren}
                disabled={!canChange}
                onChange={(e) => setDraftChildren(e.target.checked)}
                data-testid="task-exec-include-children"
              />
              <span>授权同时包含本任务的现有和后续同项目下级开发卡（跨项目派工不沿用）</span>
            </label>
          )}

          <div className="execution-head execution-footer">
            <small>只读任务会压过下级既有可写授权；单任务可写例外在归档重开、转交或跨项目派工后自动失效。</small>
            <button
              type="button"
              className="btn-primary small"
              disabled={!dirty || saving}
              onClick={() => requestSave(false)}
              data-testid="task-exec-save"
            >
              保存设置
            </button>
          </div>
        </>
      )}

      {pending && data && (
        <ConfirmDialog
          title={pending.title}
          action="确认生效"
          danger={pending.danger}
          busy={saving}
          onCancel={() => setPending(undefined)}
          onConfirm={() => void commit(pending.update)}
        >
          <div className="execution-preview-lines">
            <div>目标任务：{taskTitle || data.taskId}</div>
            <div>所属项目：{data.workspaceName}（当前默认：{projectLabel}）</div>
            <div>调整档位：{pending.modeLabel}</div>
            {pending.elevated && (
              <div>
                作用范围：
                {pending.update.includeChildren
                  ? "当前任务及同项目现有/后续下级开发卡（同级任务与跨项目派工不受影响）"
                  : "仅限当前任务（同级任务及下级开发卡不受影响）"}
              </div>
            )}
          </div>
          {pending.elevated && (
            <>
              <p>结束条件（满足任一即自动收回或须重新确认）：</p>
              <div className="execution-preview-lines">
                {data.endingConditions.map((line, i) => <div key={i}>· {line}</div>)}
              </div>
            </>
          )}
          {pending.tightening && data.inFlight.length > 0 && (
            <>
              <p>当前存在以下在途操作；收紧后挂起审批将直接失效，未结束的后台命令或终端在停止/隔离前将显示「收紧中」：</p>
              <div className="execution-preview-lines">
                {data.inFlight.map((entry, i) => <div key={i}>· {entry.title}：{entry.detail}</div>)}
              </div>
            </>
          )}
        </ConfirmDialog>
      )}
    </Modal>
  );
}
