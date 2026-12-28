import { useEffect, useRef, useState, type ComponentProps } from "react";
import { supportsFast, type ModelProfile, type ProfileChoices, type Session, type SessionOptions, type SessionPreset } from "@amo-studio/protocol";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { executionChoices, useFreshModels, optionsSummary, sameOptions, sessionModel, useProfileChoices } from "../lib/choices.js";
import { isHiddenPick, rememberPick } from "../lib/recents.js";
import { FastToggle, Mark, nextEffort, PermissionTiles, pickLabel, RISKY_PERMISSIONS } from "./pickers.js";
import { EffortPicker, useUltraGuard, withEffort } from "./EffortPicker.js";
import { IconShield, IconChevronDown } from "./icons.js";
import { DSH_FULL_ACCESS, SandboxHint } from "../settings/SandboxHint.js";
import { SessionMcpTray, useSessionMcp } from "../mcp/SessionMcp.js";
import { ComposerAddMenu } from "../attach/ComposerAddMenu.js";
import type { AttachmentsState } from "../attach/useAttachments.js";
import { showToast } from "../lib/toast.js";
import { EXECUTION_LABELS, type ExecutionMode, type SessionExecutionStatus } from "@amo-studio/protocol";
import { ExecutionDialog } from "../task/ExecutionDialog.js";
import { TaskExecutionSettingDialog } from "../task/TaskExecutionSettingDialog.js";

// Under the composer: what the session runs with — model, effort, permissions — each one click away
// (design/ui-directions/new-task.html, "会话中切换"). Clicking the model or the permissions opens that group above the
// composer; the effort bars are clicked directly. Models switch only within the session's own account (the context
// stays); another account needs a new session. Codex takes a change from the next turn, Claude at once.

type Tray = "model" | "permission" | "mcp" | null;

export function SessionOptionsBar({
  attach,
  composerDisabled,
  link,
  session,
  profile,
  profiles = [],
  presets,
  disabled,
  botChat = false,
  hasManager = false,
  executionLimit,
  lockPermission = false,
  lead = false,
  onRequestPatch,
  onSwitchSession,
  onOpenTicket,
  assignWork,
  taskTag,
  references,
  goal,
  choices,
  continuous,
}: {
  attach: AttachmentsState;
  composerDisabled: boolean;
  link: HostLink;
  session: Session;
  profile: ModelProfile | undefined;
  profiles?: readonly ModelProfile[];
  presets: readonly SessionPreset[];
  disabled: boolean;
  botChat?: boolean;
  hasManager?: boolean;
  executionLimit?: ExecutionMode;
  lockPermission?: boolean;
  lead?: boolean;
  onRequestPatch?(): void;
  onSwitchSession?(sessionId: string): void;
  goal: ComponentProps<typeof ComposerAddMenu>["goal"];
  references?: ComponentProps<typeof ComposerAddMenu>["references"];
  choices: ProfileChoices | null;
  continuous?: boolean;
  onOpenTicket?(): void;
  assignWork?: ComponentProps<typeof ComposerAddMenu>["assignWork"];
  taskTag?: React.ReactNode;
}) {
  const [tray, setTray] = useState<Tray>(null);
  const [editTask, setEditTask] = useState<string>();
  const [editTaskSetting, setEditTaskSetting] = useState<string>();
  useFreshModels(link, tray === "model" && profile && profile.runtime === session.runtime ? [profile] : []);
  const [handoffTarget, setHandoffTarget] = useState<ModelProfile | null>(null);
  const [stagedModelId, setStagedModelId] = useState<string | null>(null);
  const { choices: handoffChoices, error: handoffChoicesError } = useProfileChoices(link, tray === "model" ? handoffTarget?.id : null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; error?: boolean } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const mcp = useSessionMcp(link, session);
  const [leadAccess, setLeadAccess] = useLiveResource<SessionExecutionStatus>({
    initial: { automatic: false, reserved: false }, reset: true,
    load: !!session.taskId && session.runtime !== "remote" ? () => call(link, "GET /api/sessions/:id/lead-file-status", { id: session.id }) : null,
    reloadOn: e => e.type === "settings.updated" || e.type === "bots.changed" || (e.type === "bot-lead.changed" && e.taskId === session.taskId) ||
      (e.type === "session.upserted" && e.session.id === session.id) || (e.type === "task.upserted" && (e.task.id === session.taskId || hasManager && !!e.task.lead)),
    reloadDelay: 120,
  }, [link, lead, hasManager, session.id, session.taskId, session.runtime, session.status, session.options.permission]);
  const managed = !lead && hasManager && leadAccess.managed === true;
  const followsPolicy = leadAccess.automatic && session.options.permission === "read-only";
  async function fixLead(fixed: boolean) {
    setBusy(true);
    try {
      setLeadAccess(await call(link, "PATCH /api/sessions/:id/lead-file-status", { id: session.id }, { fixed }));
      setTray(null);
    } catch (e) { setNote({ text: e instanceof Error ? e.message : String(e), error: true }); }
    finally { setBusy(false); }
  }
  const mcpOn = mcp.state?.entries.filter((e) => e.on).length ?? 0;
  const mine = presets.filter((p) => p.profileId === session.profileId && !isHiddenPick(p.profileId, p.options.model));
  const model = choices ? sessionModel(choices, session.options) : undefined;
  const when = session.runtime === "claude" ? "立即生效" : "下一轮生效";

  // Reset cross-channel preview whenever the tray closes or the session's active profile changes,
  // so reopening always lands on the current channel rather than a stale preview.
  useEffect(() => {
    if (tray !== "model") {
      setHandoffTarget(null);
      setStagedModelId(null);
    }
  }, [tray, session.id, session.profileId]);

  useEffect(() => {
    setStagedModelId(null);
  }, [handoffTarget?.id]);

  useEffect(() => {
    if (!tray) return;
    const close = (e: Event) => {
      if (e.defaultPrevented || (e.target instanceof Element && e.target.closest(".modal-backdrop"))) return;
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !box.current?.contains(e.target as Node)) setTray(null);
    };
    window.addEventListener("keydown", close);
    window.addEventListener("mousedown", close);
    return () => {
      window.removeEventListener("keydown", close);
      window.removeEventListener("mousedown", close);
    };
  }, [tray]);

  useEffect(() => {
    if (!note || note.error) return;
    const t = setTimeout(() => setNote(null), 3200);
    return () => clearTimeout(t);
  }, [note]);

  // Model/effort changes and presets must not re-submit an obsolete grant from the renderer.
  async function apply(next: SessionOptions, what: string, fast?: boolean) {
    setBusy(true);
    setTray(null);
    try {
      await call(
        link,
        "PATCH /api/sessions/:id/options",
        { id: session.id },
        fast === undefined ? { model: next.model ?? null, effort: next.effort ?? null,
          ...(!lockPermission && next.permission !== session.options.permission ? { permission: next.permission ?? null } : {}) } : { fast },
      );
      setNote({ text: `${what}，${when}` });
    } catch (err) {
      setNote({ text: err instanceof HostApiError ? err.message : String(err), error: true });
    } finally {
      setBusy(false);
    }
  }

  const setModel = (id: string, label: string) => {
    const next: SessionOptions = { ...session.options, model: id };
    // An effort the new model does not take falls back to its default.
    const m = choices?.models.find((x) => x.id === id);
    if (m && next.effort && !m.efforts.includes(next.effort)) delete next.effort;
    rememberPick({ profileId: session.profileId, model: m?.isDefault ? null : id });
    void apply(next, `型号换成「${label}」`);
  };

  const otherProfiles = session.runtime === "remote" || botChat || lead || lockPermission
    ? []
    : profiles.filter((p) => p.id !== session.profileId && !p.unavailable && !p.hidden);

  async function switchRuntimeProfile(target: ModelProfile, chosenModel?: string, chosenModelLabel?: string) {
    if (session.status === "running") {
      setNote({ text: "当前轮次正在运行，请先停止或等本轮结束后再切换渠道。", error: true });
      return;
    }
    const returningOrigin = session.pendingHandoff?.fromProfileId === target.id;
    setBusy(true);
    try {
      const next = await call(link, "POST /api/sessions/:id/switch-profile", { id: session.id }, {
        profileId: target.id,
        ...(chosenModel ? { model: chosenModel } : {}),
      });
      setHandoffTarget(null);
      setTray(null);
      const targetText = `${target.label}${chosenModelLabel ? ` · ${chosenModelLabel}` : ""}`;
      setNote({
        text: returningOrigin
          ? `已恢复原渠道「${targetText}」`
          : `已切到「${targetText}」，发送下一条消息时自动交接上下文`,
      });
      if (next.id !== session.id) {
        showToast({ text: `已携带上下文切换到「${targetText}」` });
        onSwitchSession?.(next.id);
      }
    } catch (err) {
      setNote({ text: err instanceof HostApiError ? err.message : String(err), error: true });
    } finally {
      setBusy(false);
    }
  }
  const setEffort = (effort: string | null) => apply(withEffort(session.options, effort), effort === null ? "已恢复默认强度" : "思考强度已改");
  const setFast = (on: boolean) => void apply(session.options, on ? "Fast 已开" : "Fast 已关", on);
  const fastProps = { fast: supportsFast(session.runtime) ? model?.fast : undefined, value: session.options.fast, onChange: setFast, disabled: disabled || busy, when };
  const access = executionChoices(choices, session.runtime, executionLimit);
  const permissionChoices = choices && lead ? { ...choices, permissions: ["read-only", "workspace-write", "full-auto"].flatMap(id =>
    choices.permissions.filter(p => p.id === id).map(p => id === "read-only" && leadAccess.automatic ? { ...p, label: "跟随设置" } :
      id === "workspace-write" ? { ...p, label: EXECUTION_LABELS.limited } : p)) } : choices && { ...choices, permissions: access.permissions };
  const setPermission = (id: string) => void apply({ ...session.options, permission: id }, id === "read-only" && leadAccess.automatic ? "已恢复跟随主控读写设置" : `权限换成「${permissionChoices?.permissions.find((p) => p.id === id)?.label ?? id}」`);
  const offerPatch = lead && !leadAccess.taskReadOnly && !followsPolicy && !leadAccess.reserved && !!onRequestPatch && (session.options.permission === "read-only" || session.options.permission === "plan");
  const canOpenTaskSetting = !!session.taskId && session.runtime !== "remote" && !botChat && !session.startedBy;

  const ultra = useUltraGuard(session.runtime === "codex" && !lockPermission ? session.id + "/" + model?.id : null,
    session.options.effort ?? model?.defaultEffort, session.options.permission ?? choices?.defaultPermission, model?.defaultEffort, setEffort, setPermission);

  // Alt M: models, Alt P: permissions, Alt E: one effort up.
  useEffect(() => {
    if (disabled || busy || botChat || ultra.dialog) return;
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey) return;
      const k = e.key.toLowerCase();
      if (k === "m" || (k === "p" && (!lockPermission || offerPatch))) {
        e.preventDefault();
        const want: Tray = k === "m" ? "model" : "permission";
        setTray((t) => (t === want ? null : want));
      } else if (k === "e" && model) {
        e.preventDefault();
        const next = nextEffort(model.efforts, session.options.effort ?? model.defaultEffort, session.runtime === "codex");
        if (next) void ultra.effort(next);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // The model by name also when it is the profile's default ("Opus 5.5", not just "Claude").
  const label = pickLabel(profile, model?.id ?? session.options.model ?? null, model ? [model] : choices?.models);
  const permission = choices?.permissions.find((p) => p.id === (session.options.permission ?? choices.defaultPermission));
  const effectiveSourceLabel = leadAccess.effectiveSource === "task" ? "任务设置"
    : leadAccess.effectiveSource === "ancestor" ? "上级任务"
    : leadAccess.effectiveSource === "project" ? "项目设置"
    : leadAccess.effectiveSource === "default" ? "全局默认" : "";
  const permissionLabel = leadAccess.tightening ? "收紧中"
    : leadAccess.needsReconfirm ? "只读 · 待重确认"
    : leadAccess.taskReadOnly ? (leadAccess.effectiveSource === "task" || leadAccess.effectiveSource === "ancestor" ? "任务只读" : "只读")
    : leadAccess.isException && leadAccess.effectiveMode ? `例外 · ${EXECUTION_LABELS[leadAccess.effectiveMode]}`
    : leadAccess.full ? "本轮完全访问" : leadAccess.reserved ? "本轮可写" : leadAccess.fixed ? "固定只读" :
      followsPolicy ? (session.status === "idle" ? "自动读写" : "本轮只读") : lead && lockPermission ? "只读" :
      session.options.executionMode ? EXECUTION_LABELS[session.options.executionMode] :
      (managed || lead) && permission?.id === "workspace-write" ? EXECUTION_LABELS.limited : permission?.label ?? "默认权限";
  const originProfile = session.pendingHandoff ? otherProfiles.find((p) => p.id === session.pendingHandoff?.fromProfileId) : undefined;
  const effectiveStagedModel = handoffChoices?.models.find((m) => m.id === stagedModelId)
    ?? handoffChoices?.models.find((m) => m.isDefault)
    ?? handoffChoices?.models[0];
  const isViewingOrigin = Boolean(handoffTarget && session.pendingHandoff?.fromProfileId === handoffTarget.id);

  return (
    <div className="session-options" ref={box} data-testid="session-options">
      {ultra.dialog}
      {editTask && <ExecutionDialog link={link} taskId={editTask} onClose={() => setEditTask(undefined)} />}
      {editTaskSetting && <TaskExecutionSettingDialog link={link} taskId={editTaskSetting} onClose={() => setEditTaskSetting(undefined)} />}
      {tray === "mcp" && (
        <div className="tray" role="dialog" aria-label="MCP" data-testid="options-tray">
          <SessionMcpTray link={link} session={session} state={mcp.state} onState={mcp.setState} disabled={disabled} />
        </div>
      )}
      {tray === "permission" && (!lockPermission || offerPatch || canOpenTaskSetting) && choices && (
        <div className="tray" role="dialog" aria-label="权限" data-testid="options-tray">
          <div className="tray-h">
            权限
            <span className="tray-note">{effectiveSourceLabel ? `${effectiveSourceLabel} · ${when}` : when}</span>
            <kbd>Alt P</kbd>
          </div>
          {canOpenTaskSetting && (
            <button
              type="button"
              className="execution-open"
              data-testid="task-execution-setting-open"
              onClick={() => { setTray(null); setEditTaskSetting(session.taskId!); }}
            >
              <strong>{leadAccess.needsReconfirm ? "重新确认或调整任务权限" : "任务执行权限设置"}</strong>
              <span>{leadAccess.tightening ? "收紧中 →" : leadAccess.isException ? "例外可写 →" : "去设置 →"}</span>
            </button>
          )}
          {leadAccess.tightening && leadAccess.tighteningReasons && (
            <p className="side-note" data-testid="session-tightening-note">收紧中：{leadAccess.tighteningReasons.join("；")}，确认停止或隔离后显示为只读。</p>
          )}
          {leadAccess.taskReadOnly && (
            <p className="side-note" data-testid="session-task-readonly-note">
              {leadAccess.lockedByAncestor ? "上级任务生效为只读，本任务及下级均仅可调查。" : "当前任务生效为只读，所有会话、下级任务与文档提案均禁止写入。"}
            </p>
          )}
          {offerPatch && <button type="button" className="lead-patch-request" data-testid="lead-patch-request" disabled={busy || composerDisabled}
            onClick={() => { setTray(null); onRequestPatch(); }}>
            <strong>单次修改</strong><span>主控保持只读。你看过差异并确认后，Studio 只改一行说明文字。</span>
          </button>}
          {lead && hasManager && <p className="side-note">下级主控保持只读。请从总主控调整执行卡。</p>}
          {executionLimit && <p className="side-note">{access.permission ? "执行权限上限 · " + EXECUTION_LABELS[executionLimit] : "当前渠道不支持这项执行权限，请切换兼容渠道。"}</p>}
          {session.taskId && !session.startedBy && (managed || (lead && !lockPermission && !hasManager)) && <button type="button" className="execution-open" data-testid="execution-open"
            onClick={() => { setTray(null); setEditTask(session.taskId!); }}><strong>{lead ? "调整下级执行卡" : "调整本卡执行权限"}</strong><span>查看范围 →</span></button>}
          {managed && <p className="side-note">{session.startedBy ? "同卡协作助手固定只读。" :
            (leadAccess.pending ? "本批权限等待生效。 " : "") + leadAccess.source + " · 命令" + (leadAccess.network ? "可联网" : "断网") +
              (session.options.permission === "workspace-write" ? session.options.executionMode === "standard" ? "。可申请单次命令批准。" : "。沙箱外命令直接拒绝，可能无法启动浏览器。" : "。")}</p>}
          {lead && !lockPermission && <p className="side-note">{session.status === "idle" ? "下方只改主控自己。手动写入会阻止同一工作树上的可写派工。" : "主控自己的权限等本轮结束后再改。"}</p>}
          {lead && !lockPermission && session.options.permission === "read-only" && <button type="button" className="link-btn" disabled={busy || session.status !== "idle"}
            onClick={() => void fixLead(!leadAccess.fixed)}>{leadAccess.fixed ? "恢复跟随设置" : "本会话固定只读"}</button>}
          {!lockPermission && !managed && !leadAccess.fixed && !leadAccess.taskReadOnly && permissionChoices && <PermissionTiles preserveOrder={lead} choices={permissionChoices}
            descriptions={lead ? { "read-only": leadAccess.automatic ? "跟随设置，工作回合可自动读写" : "默认只读，Git 操作另按任务规则", "workspace-write": "能修改工作目录，超出范围直接拒绝", "full-auto": "高风险，无沙箱限制，不再询问" }
              : executionLimit ? { "read-only": "只能查看，不能修改文件", plan: "只能查看，不能修改文件", "workspace-write": executionLimit === "limited" ? "只可修改工作目录，超出范围直接拒绝" : "可修改工作目录，超出范围需单次批准" } : undefined}
            value={session.options.permission ?? null} onChange={ultra.permission} disabled={busy || lead && session.status !== "idle"} />}
          <SandboxHint
            link={link}
            workspaceId={session.workspaceId}
            active={session.runtime === "dsh" && (session.options.permission ?? choices.defaultPermission) === "workspace-write"}
            onUseFull={executionLimit && executionLimit !== "full" ? undefined : () => setPermission(DSH_FULL_ACCESS)}
          />
        </div>
      )}
      {tray === "model" && choices && (
        <div className={otherProfiles.length > 0 ? "tray tray-model-split" : "tray tray-model-single"} role="dialog" aria-label="换型号" data-testid="options-tray">
          {session.pendingHandoff && (
            <div className="model-tray-pending" data-testid="pending-handoff-banner">
              <span className="model-tray-pending-text">
                待交接：发下一句时将从 <strong>{session.pendingHandoff.fromLabel}</strong> 交接上下文
              </span>
              {originProfile && (
                <button
                  type="button"
                  className="model-tray-restore"
                  disabled={busy || session.status === "running"}
                  onClick={() => void switchRuntimeProfile(originProfile)}
                  data-testid="restore-origin-channel"
                >
                  恢复原渠道
                </button>
              )}
            </div>
          )}
          <div className={otherProfiles.length > 0 ? "model-tray-body" : "model-tray-body single"}>
            {otherProfiles.length > 0 && (
              <div className="model-tray-nav">
                <div className="model-tray-nav-group">
                  <div className="model-tray-nav-label">当前渠道</div>
                  <button
                    type="button"
                    className="model-nav-item is-current-channel"
                    aria-current={!handoffTarget ? "true" : undefined}
                    onClick={() => setHandoffTarget(null)}
                    data-testid="current-profile-nav"
                  >
                    <Mark profile={profile} small />
                    <span className="model-nav-name">{profile?.label ?? "当前渠道"}</span>
                    <span className="model-nav-live-pill">当前</span>
                  </button>
                </div>
                <div className="model-tray-nav-divider" />
                <div className="model-tray-nav-group model-tray-nav-others" data-testid="cross-runtime-handoff">
                  <div className="model-tray-nav-label">
                    <span>跨渠道无缝切换</span>
                    <span className="model-tray-nav-count">{otherProfiles.length}</span>
                  </div>
                  <div className="model-tray-nav-list" role="group" aria-label="跨渠道切换">
                    {otherProfiles.map((p) => {
                      const isOrigin = session.pendingHandoff?.fromProfileId === p.id;
                      const isSelected = handoffTarget?.id === p.id;
                      return (
                        <button
                          key={p.id}
                          type="button"
                          className="model-nav-item"
                          aria-pressed={isSelected}
                          disabled={busy || session.status === "running"}
                          title={session.status === "running" ? "当前轮次正在运行，停止或结束后可切换" : isOrigin ? `预览或恢复原渠道 ${p.label}` : `预览 ${p.label} 的型号（不会立即切换）`}
                          onClick={() => setHandoffTarget(p)}
                          data-testid={`switch-profile-${p.id}`}
                        >
                          <Mark profile={p} small />
                          <span className="model-nav-name">{p.label}</span>
                          {isOrigin && <span className="tray-origin-tag">原渠道</span>}
                          <span className="model-nav-chevron" aria-hidden="true">›</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}

            <div className="model-tray-detail" data-testid={handoffTarget ? "cross-runtime-models" : "current-channel-models"}>
              {!handoffTarget ? (
                <>
                  <div className="model-tray-head">
                    <span className="model-tray-title">{profile?.label ? `${profile.label} · 同渠道换型号` : "换型号"}</span>
                    <span className="tray-note">上下文不变，{when}</span>
                    <kbd>Alt M</kbd>
                  </div>
                  <div className="model-tray-list" role="group" aria-label="型号">
                    {session.options.model && !model && <p className="tray-note">当前型号已不在列表中，保留原选择和思考强度。</p>}
                    {choices.models.map((m) => {
                      const active = model?.id === m.id;
                      return (
                        <button
                          key={m.id}
                          type="button"
                          className="model-opt"
                          aria-pressed={active}
                          disabled={busy}
                          title={m.description}
                          onClick={() => setModel(m.id, m.label)}
                        >
                          <div className="model-opt-info">
                            <div className="model-opt-row">
                              <span className="mtile-main">{m.label}</span>
                              {active && <span className="model-opt-badge">使用中</span>}
                            </div>
                            {m.description && <span className="model-opt-desc">{m.description}</span>}
                          </div>
                          <span className="model-opt-state" aria-hidden="true">
                            {active ? (
                              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12" /></svg>
                            ) : (
                              <span className="model-opt-pick-hint">选用</span>
                            )}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                  <div className="model-tray-foot">
                    {otherProfiles.length > 0 ? (
                      <>
                        <span>单击型号立即生效</span>
                        <span>左侧选其他渠道仅预览，确认后才切换</span>
                      </>
                    ) : (
                      <span>要换到别家的模型，新开一个会话。</span>
                    )}
                  </div>
                </>
              ) : (
                <>
                  <div className="model-tray-head is-cross">
                    <span className="model-tray-title">跨渠道切换 → {handoffTarget.label}</span>
                    <span className="model-tray-preview-pill">预览中 · 未切换</span>
                    <kbd>Alt M</kbd>
                  </div>
                  <div className="model-tray-list" role="group" aria-label={`${handoffTarget.label} 型号`}>
                    {!handoffChoices && !handoffChoicesError && <div className="model-tray-empty">正在读取 {handoffTarget.label} 的型号…</div>}
                    {handoffChoicesError && <div className="model-tray-empty form-error">{handoffChoicesError}</div>}
                    {handoffChoices && handoffChoices.models.length > 0 && handoffChoices.models.map((m) => {
                      const staged = effectiveStagedModel?.id === m.id;
                      return (
                        <button
                          key={m.id}
                          type="button"
                          className="model-opt is-cross"
                          aria-pressed={staged}
                          disabled={busy || session.status === "running"}
                          title={m.description}
                          onClick={() => setStagedModelId(m.id)}
                          onDoubleClick={() => void switchRuntimeProfile(handoffTarget, m.id, m.label)}
                          data-testid={`switch-model-${m.id}`}
                        >
                          <span className={staged ? "model-opt-radio checked" : "model-opt-radio"} aria-hidden="true" />
                          <div className="model-opt-info">
                            <div className="model-opt-row">
                              <span className="mtile-main">{m.label}</span>
                            </div>
                            {m.description && <span className="model-opt-desc">{m.description}</span>}
                          </div>
                          {staged && <span className="model-opt-staged">已选</span>}
                        </button>
                      );
                    })}
                    {handoffChoices && handoffChoices.models.length === 0 && (
                      <div className="model-tray-empty">该渠道使用默认型号，确认后即可切换。</div>
                    )}
                  </div>
                  <div className="model-tray-foot is-cross">
                    <span className="model-tray-confirm-summary">
                      {isViewingOrigin
                        ? `将恢复原渠道「${handoffTarget.label}」并取消待交接`
                        : `发下一句时自动交接上下文${effectiveStagedModel ? ` · ${effectiveStagedModel.label}` : ""}`}
                    </span>
                    <div className="model-tray-confirm-actions">
                      <button
                        type="button"
                        className="model-tray-cancel"
                        disabled={busy}
                        onClick={() => setHandoffTarget(null)}
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        className="model-tray-confirm"
                        disabled={busy || session.status === "running" || (!handoffChoices && !handoffChoicesError)}
                        onClick={() => void switchRuntimeProfile(handoffTarget, effectiveStagedModel?.id, effectiveStagedModel?.label)}
                        data-testid="switch-profile-confirm"
                      >
                        {busy ? "切换中…" : isViewingOrigin ? "恢复原渠道" : "确认切换渠道"}
                      </button>
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}
      <div className="status-line" title={botChat ? undefined : optionsSummary(choices, { ...session.options, model: model?.id ?? session.options.model }, permissionLabel)}>
        <ComposerAddMenu key={session.id} attach={attach} fileInputId="attach-input" disabled={composerDisabled} remote={session.runtime === "remote"} onOpenTicket={onOpenTicket} assignWork={assignWork}
          goal={goal} references={references} />
        {taskTag}
        {botChat && session.pendingHandoff && <span className="seg-btn seg-btn-handoff" title={`下次发送消息时将从 ${session.pendingHandoff.fromLabel} 自动交接上下文`}>
          <Mark profile={profile} small /><span>{label.main}</span><span className="seg-handoff-pill" data-testid="pending-handoff-badge">待交接</span>
        </span>}
        {!botChat && <>
        <button
          type="button"
          className={session.pendingHandoff ? "seg-btn seg-btn-handoff" : "seg-btn"}
          aria-expanded={tray === "model"}
          disabled={disabled || !choices}
          title={session.pendingHandoff ? `下次发送消息时将从 ${session.pendingHandoff.fromLabel} 自动交接上下文` : undefined}
          onClick={() => setTray((t) => (t === "model" ? null : "model"))}
          onContextMenu={(e) => {
            // Right click: the same models, as on the tiles elsewhere.
            e.preventDefault();
            setTray("model");
          }}
          data-testid="switch-model"
        >
          <Mark profile={profile} small />
          <span>{label.main}</span>
          {session.pendingHandoff && <span className="seg-handoff-pill" data-testid="pending-handoff-badge">待交接</span>}
          <IconChevronDown />
        </button>
        {fastProps.fast && !model?.efforts.length && <FastToggle {...fastProps} iconOnly />}
        {model && model.efforts.length > 0 && (
          <EffortPicker key={session.id + "/" + model.id} efforts={model.efforts} value={session.options.effort ?? null} fallback={model.defaultEffort}
            fastControl={<FastToggle {...fastProps} iconOnly />}
            isGpt={session.runtime === "codex"} continuous={continuous}
            modelLabel={label.main} onChange={ultra.effort} onOpen={() => setTray(null)} onModel={() => setTray("model")} disabled={disabled} saving={busy} />
        )}
        <button
          type="button"
          className="seg-btn"
          aria-expanded={tray === "permission"}
          disabled={disabled || !choices || (lockPermission && !offerPatch && !canOpenTaskSetting)}
          title={leadAccess.tightening ? "正在收紧为只读，点击查看任务执行权限" : effectiveSourceLabel ? `执行权限（${effectiveSourceLabel}），点击调整任务设置` : offerPatch ? "执行权限与单次修改" : lockPermission ? "主控会话只读项目" : "执行权限"}
          onClick={() => setTray((t) => (t === "permission" ? null : "permission"))}
          data-testid="switch-permission"
          data-risky={leadAccess.isException || leadAccess.full || permission && (RISKY_PERMISSIONS.has(permission.id) || permission.id === DSH_FULL_ACCESS) || undefined}
        >
          <IconShield />
          <span>{permissionLabel}</span>
        </button>
        {session.runtime !== "remote" && (
          <button
            type="button"
            className="seg-btn"
            aria-expanded={tray === "mcp"}
            onClick={() => {
              if (tray !== "mcp") mcp.refresh();
              setTray((t) => (t === "mcp" ? null : "mcp"));
            }}
            title="这个会话用哪些 MCP（Studio 自带的 amo 一直都在）"
            data-testid="switch-mcp"
          >
            <span>MCP{mcp.state?.amoOnly ? " · amo" : mcp.state ? ` ${mcpOn}` : ""}</span>
          </button>
        )}
        </>}
      </div>
      {!botChat && mine.length > 0 && <div className="composer-extra">
        {mine.map((p) => (
          <button
            key={p.id}
            type="button"
            className={`preset-chip${sameOptions(p.options, session.options) ? " active" : ""}`}
            aria-pressed={sameOptions(p.options, session.options)}
            disabled={disabled || busy}
            title={optionsSummary(choices, p.options, "")}
            onClick={() => void apply({ ...p.options, permission: session.options.permission }, `已换成预设「${p.name}」`)}
            data-testid="preset-chip"
          >
            {p.name}
          </button>
        ))}
      </div>}
      {note && (
        <span className={note.error ? "form-error" : "applied"} role={note.error ? "alert" : "status"} data-testid="options-note">
          {note.error ? note.text : `✓ ${note.text}`}
        </span>
      )}
    </div>
  );
}
import { useLiveResource } from "../host/live.js";
