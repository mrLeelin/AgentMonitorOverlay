import { useEffect, useState } from "react";
import { AlertCircle, Eye, ShieldAlert, ShieldCheck, X } from "lucide-react";
import {
  EXECUTION_HINTS,
  EXECUTION_LABELS,
  TASK_EXECUTION_CHOICE_LABELS,
  type ExecutionMode,
  type ProfileChoices,
  type Session,
  type TaskExecutionChoice,
  type TaskExecutionUpdate,
  type TaskExecutionView,
} from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { Modal } from "../lib/Modal.js";
import { ConfirmDialog } from "../lib/ConfirmDialog.js";
import "../settings/execution-permissions.css";
import "./execution.css";

import { exactPermission, executionSources, sessionRestriction, taskModes } from "../chat/executionDisplay.js";
import { SandboxHint } from "../settings/SandboxHint.js";
import { taskExecutionChange } from "./executionChange.js";

type FollowRequest = {
  revision?: string;
  permission: string;
  mode: ExecutionMode;
};

export function TaskExecutionSettingDialog({
  link,
  taskId,
  taskTitle,
  session,
  choices,
  workMode,
  onSaved,
  onClose,
}: {
  link: HostLink;
  taskId: string;
  taskTitle?: string;
  session: Session;
  choices: ProfileChoices | null;
  workMode?: ExecutionMode;
  onSaved(): void;
  onClose(): void;
}) {
  const [problem, setProblem] = useState("");
  const [saving, setSaving] = useState(false);
  const [draft, setDraft] = useState<{ choice: TaskExecutionChoice; revision?: string }>();
  const draftChoice = draft?.choice;
  const [follow, setFollow] = useState<FollowRequest>();
  const [pending, setPending] = useState<ReturnType<typeof taskExecutionChange>>();

  const [data, setData, reload] = useLiveResource<TaskExecutionView | null>({
    initial: null,
    reset: true,
    load: () => call(link, "GET /api/tasks/:id/execution-setting", { id: taskId }),
    onError: (e) => setProblem(e instanceof Error ? e.message : String(e)),
    reloadOn: (e) => e.type === "settings.updated" || e.type === "task.upserted" || e.type === "session.upserted",
    reloadDelay: 180,
  }, [link, taskId]);

  const choice = draftChoice ?? data?.choice ?? "inherit";
  useEffect(() => {
    if (!saving && (draft && draft.revision !== data?.revision || pending && pending.update.revision !== data?.revision || follow && follow.revision !== data?.revision)) {
      setProblem("权限或任务范围已变化，请刷新并重新核对。");
      setDraft(undefined);
      setPending(undefined);
      setFollow(undefined);
    }
  }, [draft, pending, follow, data?.revision, saving]);
  const projectLabel = data?.projectMode ? EXECUTION_LABELS[data.projectMode] : "按执行者设置";
  const effectiveLabel = data?.tightening
    ? "收紧中"
    : data?.needsReconfirm
      ? "只读（待重新确认）"
      : data?.effectiveMode
        ? EXECUTION_LABELS[data.effectiveMode]
        : "按执行者设置";

  const canChange = !!data?.revision && !saving;
  const dirty = !!data && draft?.revision === data.revision && choice !== data.choice;
  const effective = data?.effectiveMode ?? workMode;
  const selected = draftChoice ?? (data?.needsReconfirm ? data.choice : effective);
  const pinned = session.options?.executionPin ?? (session.options?.standardPermissionPinned ? "standard" : undefined);
  const separate = data && !data.isLead && !data.tightening && data.effectiveMode && (data.effectiveMode !== workMode || !!pinned);
  const restriction = data && dirty && choice !== "inherit" ? sessionRestriction(data, workMode, choice, session.runtime, choices) : undefined;
  const native = separate && effective && effective !== "limited" && workMode !== "limited"
    ? exactPermission(effective, session.runtime, choices, effective) : undefined;

  async function commit(update: TaskExecutionUpdate) {
    if (!canChange || update.revision !== data?.revision) return;
    setSaving(true);
    setProblem("");
    try {
      const next = await call(link, "PUT /api/tasks/:id/execution-setting", { id: taskId }, update);
      setData(next);
      setDraft(undefined);
      onSaved();
      reload();
    } catch (e) {
      setDraft(undefined);
      setProblem(e instanceof Error ? e.message : String(e));
      reload();
    } finally {
      setSaving(false);
      setPending(undefined);
    }
  }

  function requestSave(target = choice, reconfirm = false) {
    if (!data || !canChange) return;
    const plan = taskExecutionChange(data, target, workMode, reconfirm);
    if (plan.confirm) setPending(plan);
    else void commit(plan.update);
  }

  async function changeSession(permission: string) {
    if (!canChange || session.status !== "idle") return;
    setSaving(true);
    setProblem("");
    try {
      await call(link, "PATCH /api/sessions/:id/options", { id: session.id }, { permission, executionRevision: data?.revision });
      onSaved();
      onClose();
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
      reload();
    } finally {
      setSaving(false);
      setFollow(undefined);
    }
  }

  return (
    <Modal portal label="任务执行权限" className="execution-modal" testId="task-execution-setting-dialog" onClose={onClose} busy={saving}>
      <div className="execution-modal-header">
        <span className="execution-modal-lead">
          {data?.effectiveMode === "read-only" ? <Eye size={18} aria-hidden="true" /> : data?.effectiveMode === "full" ? <ShieldAlert size={18} aria-hidden="true" /> : <ShieldCheck size={18} aria-hidden="true" />}
          <strong className="modal-title">{data?.isLead ? "整项任务限制" : "任务执行权限"}</strong>
        </span>
        <button type="button" className="bot-icon-button" aria-label="关闭" disabled={saving} onClick={onClose}><X size={17} /></button>
      </div>

      <div className="execution-modal-body">
      {data && !data.revision && <p className="error" role="alert">未取得权限版本，请刷新后再调整。</p>}
      {problem && <p className="error" role="alert">{problem} <button type="button" className="link-btn" onClick={() => { setProblem(""); reload(); }}>刷新</button></p>}
      {!data && !problem && <p>正在读取任务执行权限…</p>}

      {data && (
        <>
          <div className="execution-receipt task-permission-summary" role="status" data-testid="task-execution-summary">
            <div>
              <strong>任务权限：{effectiveLabel}</strong>
              {data.source && <span> · 来源：{executionSources[data.source]}</span>}
              {data.isException && !data.needsReconfirm && <span> · 例外可写</span>}
            </div>
            <small>{data.isLead ? "主控本人只管理与验收。整项只读会限制全部下级，解除后需另行确认已撤回的写权限。" : data.workspaceName + "（初始权限：" + projectLabel + "）"}</small>
            {data.isLead && <small>主控自己的读写权限单独管理。调整下级卡请从主控入口选择范围。</small>}
            {data.includeChildren && data.choice !== "read-only" && <small>原授权包含下级卡。本次调整不向下级授予写入权限。</small>}
            {separate && <div data-testid="session-execution-limit">
              {pinned ? "本会话已单独收紧" : "本会话"}{workMode ? " · " + EXECUTION_LABELS[workMode] : "权限未核实"}。
              {native && effective && !data.needsReconfirm ? <button className="link-btn" disabled={!canChange || session.status !== "idle"}
                onClick={() => setFollow({ mode: effective, permission: native, revision: data.revision })}>
                {session.status === "idle" ? "本会话恢复跟随任务" : "本轮结束后可恢复跟随"}
              </button> : "当前渠道或旧权限限制仍然有效。"}
            </div>}
            {data.choice !== "inherit" && <button type="button" className="link-btn" disabled={!canChange || !!data.lockedByAncestor}
              title={data.lockedByAncestor ? "上级任务只读，不能放宽权限" : undefined} onClick={() => requestSave("inherit")} data-testid="task-exec-choice-inherit">恢复初始权限 · {projectLabel}</button>}
          </div>

          {data.tightening && (
            <div className="execution-risk-banner" role="status" data-testid="task-tightening-banner">
              <AlertCircle size={15} aria-hidden="true" />
              <span>正在收紧中：{data.tighteningReasons.join("；")}。确认停止或隔离后显示实际档位。</span>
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
                <div>原授权范围已变更，原单独授权（{TASK_EXECUTION_CHOICE_LABELS[data.choice]}）已暂停写入。</div>
                <div style={{ marginTop: 6, display: "flex", gap: 8 }}>
                  <button type="button" className="btn-primary small" disabled={!canChange} onClick={() => requestSave(data.choice, true)} data-testid="task-reconfirm-btn">
                    重新确认继续写入
                  </button>
                </div>
              </div>
            </div>
          )}

          <div className="execution-cards" role="radiogroup" aria-label="任务执行权限选择">
            {taskModes.filter(opt => !data.isLead || opt === "read-only").map(opt => {
              const unsupported = !data.isLead && !exactPermission(opt, session.runtime, choices);
              const disabledOpt = !canChange || opt !== "read-only" && (unsupported || !!data.lockedByAncestor);
              const hint = opt === "read-only"
                ? "只能查看，不能改文件，也不能派人去改。" + (unsupported ? "当前渠道无法保证只读，需换用兼容渠道。" : "")
                : unsupported ? "此渠道不支持该档位，请换用兼容渠道。" : EXECUTION_HINTS[opt];
              return (
                <label key={opt} className={`execution-check${disabledOpt ? " is-blocked" : ""}`}>
                  <input
                    type="radio"
                    name="task-execution-choice"
                    checked={selected === opt}
                    disabled={disabledOpt}
                    onChange={() => setDraft({ choice: opt, revision: data.revision })}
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

          {restriction && <div className="execution-head">
            <small>{session.status === "idle" ? "也可以只收紧当前会话，其他会话和任务权限保持不变。" : "本轮结束后可单独收紧当前会话。"}</small>
            <button type="button" className="btn-ghost small" data-testid="task-exec-session-only"
              disabled={!canChange || session.status !== "idle"} onClick={() => void changeSession(restriction)}>仅本会话收紧</button>
          </div>}
          <SandboxHint link={link} workspaceId={data.workspaceId} active={session.runtime === "dsh" && workMode === "standard"} />
        </>
      )}
      </div>
      {data && (
          <div className="execution-head execution-footer">
            <small>{data.hasChildren || data.isLead ? "选只读会同时收紧所有下级任务。" : "只调整这张卡，全局默认不变。"}</small>
            <button
              type="button"
              className="btn-primary small"
              disabled={!dirty || !canChange || (choice !== "inherit" && choice !== "read-only" &&
                (!!data.lockedByAncestor || !data.isLead && !exactPermission(choice, session.runtime, choices)))}
              onClick={() => requestSave()}
              data-testid="task-exec-save"
            >
              保存任务权限
            </button>
          </div>
      )}
      {follow && data && <ConfirmDialog title="确认本会话恢复跟随任务" action="确认生效" danger={follow.mode === "full"} busy={saving}
        onCancel={() => setFollow(undefined)} onConfirm={() => {
          if (follow.revision === data.revision && follow.permission === native) void changeSession(follow.permission);
        }}>
        <p>{data.workspaceName} · {taskTitle || taskId} · 仅调整当前会话，其他会话和下级卡不变。</p>
        <p>{workMode ? EXECUTION_LABELS[workMode] : "权限未核实"} → {EXECUTION_LABELS[follow.mode]}。{EXECUTION_HINTS[follow.mode]}</p>
        <p>本会话仍受任务限制，调整不会批准待处理命令。</p>
      </ConfirmDialog>}
      {pending && data && (
        <ConfirmDialog
          title={pending.title}
          action="确认生效"
          danger={pending.target === "full"}
          busy={saving}
          onCancel={() => { setDraft(undefined); setPending(undefined); }}
          onConfirm={() => void commit(pending.update)}
        >
          <div className="execution-preview-lines">
            <div>目标任务：{taskTitle || data.taskId}</div>
            <div>{data.workspaceName}（初始权限：{projectLabel}）</div>
            <div>调整档位：{effectiveLabel} → {pending.modeLabel}</div>
            <div>{pending.target ? EXECUTION_HINTS[pending.target] : "渠道默认可能允许写入。"}</div>
            {pending.tightening && !!data.affected?.length && (
              <div data-testid="task-affected-grants">将收紧的授权和工作（{data.affected.length} 项）
                {data.affected.map((entry, i) => <div key={i}>· {entry.title}　{entry.detail}</div>)}
                {pending.target === "read-only" && <div>解除只读后，已有开发卡和后续派工都需要单独恢复。</div>}
              </div>
            )}
            {pending.update.choice === "full" && !data.isLead && session.runtime === "codex" && (
              <div>下次在电脑端发送工作消息时生效。单独收紧的会话、本轮和待审批命令保持原权限。</div>
            )}
            {pending.elevated && (
              <div>
                作用范围：
                仅调整当前任务，不额外授权主控或下级开发卡。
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
              <p>超出新权限的审批将失效。以下操作结束或隔离前会显示「正在收紧」。</p>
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
