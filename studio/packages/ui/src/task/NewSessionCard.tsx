import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { executionRule, leadFileRule, modelExecution, type ModelProfile, type NewSessionInput, type SessionOptions, type Task, type Workspace } from "@amo-studio/protocol";
import type { HostLink } from "../host/client.js";
import { useFreshModels, activeModel, draftPermission, executionChoices, sameOptions, useChoicesFor, useProfileChoices } from "../lib/choices.js";
import { showToast } from "../lib/toast.js";
import { defaultProfile, pickable, rememberProfile, repick } from "../lib/profiles.js";
import { isHiddenPick, rememberPick, samePick, type ModelPick } from "../lib/recents.js";
import { useSettings } from "../settings/useSettings.js";
import { FastToggle, Mark, pickLabel, RISKY_PERMISSIONS } from "../chat/pickers.js";
import { EffortPicker, useUltraGuard, withEffort } from "../chat/EffortPicker.js";
import { IconChevronDown, IconShield, IconX } from "../chat/icons.js";
import { ModelDrawer } from "../newtask/ModelRow.js";
import { DSH_FULL_ACCESS, SandboxHint } from "../settings/SandboxHint.js";
import { splitMentionRefs } from "../attach/mentions.js";
import { useTodoComposer, type TodoDraft } from "./TodoComposer.js";
export { todoOpening } from "./TodoComposer.js";

export interface RemoteSessionSpec {
  name: string;
  allowed: readonly string[];
  blocked: string | null;
}

export interface NewSessionCardProps {
  link: HostLink;
  task: Task;
  workspace?: Workspace;
  profiles: readonly ModelProfile[];
  busy: boolean;
  localLead?: boolean;
  firstMessage?: string;
  supplement?: TodoDraft;
  remote?: RemoteSessionSpec;
  /** "popover" floats beside the right sidebar; "stage" sits centered in an empty task's main area. */
  variant: "stage" | "popover";
  onStart(input: NewSessionInput): void;
  onCancel?: () => void;
}

/** Remote copy new-session card: picks one of the models the remote computer allows. */
function RemoteNewSessionCard({
  remote,
  profiles,
  busy,
  variant,
  onStart,
  onCancel,
}: {
  remote: RemoteSessionSpec;
  profiles: readonly ModelProfile[];
  busy: boolean;
  variant: "stage" | "popover";
  onStart(profileId: string): void;
  onCancel?: () => void;
}) {
  const [pick, setPick] = useState(remote.allowed[0] ?? "");
  useEffect(() => {
    if (!remote.allowed.includes(pick)) setPick(remote.allowed[0] ?? "");
  }, [remote.allowed.join("\n")]); // eslint-disable-line react-hooks/exhaustive-deps
  const label = (id: string) => profiles.find((p) => p.id === id)?.label ?? id;
  return (
    <div className={`new-session-card new-session-card--${variant}`} aria-label="新会话" data-testid="remote-new-session">
      <div className="new-session-card-head">
        <span className="new-session-card-title">在 {remote.name} 上开始新会话</span>
        {onCancel && (
          <button type="button" className="new-session-card-close" aria-label="关闭" onClick={onCancel}>
            <IconX />
          </button>
        )}
      </div>
      {remote.allowed.length === 0 ? (
        <span className="settings-hint">{remote.name} 没有允许远程新开会话的模型：在那台电脑顶栏的「远程」→「远程设置」里勾选。</span>
      ) : (
        <>
          <label className="stack-field">
            模型（{remote.name} 允许的）
            <select value={pick} onChange={(e) => setPick(e.target.value)} disabled={busy || !!remote.blocked} aria-label="远程会话的模型" data-testid="remote-model">
              {remote.allowed.map((id) => (
                <option key={id} value={id}>
                  {label(id)}
                </option>
              ))}
            </select>
          </label>
          <div className="new-session-card-foot">
            {onCancel && (
              <button type="button" className="btn-ghost small" onClick={onCancel}>
                取消
              </button>
            )}
            <button type="button" className="btn-primary small" disabled={busy || !pick || !!remote.blocked} onClick={() => onStart(pick)} data-testid="remote-start">
              在 {remote.name} 上开始新会话
            </button>
          </div>
        </>
      )}
      {remote.blocked && <span className="settings-hint">{remote.blocked}</span>}
    </div>
  );
}

/**
 * Wide new-session card (2026-12-22): reuses the same model, effort, Fast and permission controls as NewTaskPage so
 * starting another session never gets squeezed inside the narrow right sidebar.
 */
export function NewSessionCard({ link, task, workspace, profiles, busy, localLead = false, firstMessage, supplement, remote, variant, onStart, onCancel }: NewSessionCardProps) {
  const [pick, setPick] = useState<ModelPick>(() => ({ profileId: defaultProfile(profiles)?.id ?? "", model: null }));
  const [options, setOptions] = useState<SessionOptions>({});
  const [drawer, setDrawer] = useState(false);
  const modelButton = useRef<HTMLButtonElement>(null);
  const modelPickerId = useId();
  const settings = useSettings(link);
  function chooseModel(next: ModelPick, preset: SessionOptions = {}) {
    const carried = draftPermission(options.permission, profiles, pick.profileId, next.profileId);
    if (carried === null) {
      showToast({ text: "该渠道不支持你选择的执行权限，已保留原模型。", error: true });
      return;
    }
    setPick(next);
    setOptions({ ...preset, ...(carried ? { permission: carried } : {}) });
    setDrawer(false);
    modelButton.current?.focus();
  }
  const composer = useTodoComposer(link, task, pick.profileId, busy, submit, firstMessage, remote ? undefined : supplement, settings?.routingConfig);

  const modelHidden = isHiddenPick(pick.profileId, pick.model);
  useEffect(() => {
    const next = repick(profiles, pick.profileId) ?? (modelHidden ? pick.profileId : null);
    if (next !== null) {
      setPick({ profileId: next, model: null });
      setOptions({});
    }
  }, [profiles, pick.profileId, modelHidden]);

  const drawerProfiles = pickable(profiles, pick.profileId);
  useFreshModels(link, drawer ? drawerProfiles : []);
  const drawerChoices = useChoicesFor(link, drawer ? drawerProfiles.map((p) => p.id) : []);
  const { choices } = useProfileChoices(link, pick.profileId);
  const profile = profiles.find((p) => p.id === pick.profileId);
  const runtime = profile?.runtime;
  const model = choices ? activeModel(choices, pick.model ? { model: pick.model } : {}) : undefined;
  const project = executionRule(settings?.executionPolicy, workspace);
  const leadWrite = runtime === "codex" && !task.managerTaskId && settings?.leadFilePolicy && project?.mode !== "read-only" &&
    leadFileRule(settings.leadFilePolicy, task.workspaceId).mode === "autowrite";
  const rule = !task.lead && !task.dispatchPermission && !task.holderBot && !task.botId && !task.remote ? project : undefined;
  const access = executionChoices(choices, runtime, rule?.mode);
  const inherited = access.follow;
  const permission = options.permission ?? access.permission;
  useEffect(() => {
    if (rule && runtime && options.permission && !modelExecution(rule.mode, runtime, options.permission)) {
      setOptions(({ permission: _stale, ...rest }) => rest);
    }
  }, [rule?.mode, runtime, options.permission]);

  const ultra = useUltraGuard(
    runtime === "codex" && !localLead ? `${pick.profileId}/${model?.id}` : null,
    options.effort ?? model?.defaultEffort,
    permission,
    model?.defaultEffort,
    (effort) => setOptions((prev) => withEffort(prev, effort)),
    (id) => setOptions((prev) => ({ ...prev, permission: id })),
  );

  const fastProps = {
    fast: model?.fast,
    value: options.fast ?? choices?.defaultFast,
    onChange: (fast: boolean) => setOptions((prev) => ({ ...prev, fast })),
    disabled: busy,
  };

  if (remote) {
    return (
      <RemoteNewSessionCard
        remote={remote}
        profiles={profiles}
        busy={busy}
        variant={variant}
        onStart={(profileId) => onStart({ profileId })}
        {...(onCancel ? { onCancel } : {})}
      />
    );
  }

  const presets = (settings?.presets ?? []).filter(
    (p) => !isHiddenPick(p.profileId, p.options.model) && profiles.some((x) => x.id === p.profileId && !x.hidden && !x.unavailable),
  );
  const modelLabel = pickLabel(profile, model?.id ?? pick.model, choices?.models).main;

  function submit() {
    if (busy || !pick.profileId || composer?.blocked) return;
    rememberProfile(pick.profileId);
    rememberPick(pick);
    const nextOptions: SessionOptions = {
      ...(pick.model ? { model: pick.model } : {}),
      ...(options.effort ? { effort: options.effort } : {}),
      ...(options.fast !== undefined && model?.fast ? { fast: options.fast } : {}),
      ...(!localLead && !task.dispatchPermission && options.permission ? { permission: options.permission } : {}),
    };
    onStart({ profileId: pick.profileId, ...(Object.keys(nextOptions).length ? { options: nextOptions } : {}), ...composer?.opening() });
  }

  return (
    <div className={`new-session-card new-session-card--${variant}`} aria-label="新会话" data-testid="new-session-card">
      {variant === "popover" && (
        <div className="new-session-card-head">
          <span className="new-session-card-title">{localLead ? "启动主控会话" : "新会话"}</span>
          {onCancel && (
            <button type="button" className="new-session-card-close" aria-label="关闭" onClick={onCancel}>
              <IconX />
            </button>
          )}
        </div>
      )}
      {firstMessage ? (
        <div className="new-session-body" data-testid="task-first-message">
          <div className="new-session-kicker">待办说明 · 开始新会话后会自动发送</div>
          <div className="new-session-brief">{composer?.brief || splitMentionRefs(firstMessage).text}</div>
          {composer?.editor}
        </div>
      ) : variant === "stage" && (
        <div className="new-session-body new-session-body--empty">
          <div className="new-session-stage-title">{localLead ? "还没有主控会话" : "这个任务还没有会话"}</div>
          <div className="new-session-kicker">选好模型后，点击右侧按钮开始编辑草稿。</div>
        </div>
      )}

      {drawer && (
        <div
          className="draft-model-picker new-session-drawer"
          id={modelPickerId}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.stopPropagation();
              setDrawer(false);
              modelButton.current?.focus();
            }
          }}
        >
          <ModelDrawer
            profiles={drawerProfiles}
            choices={drawerChoices}
            pick={pick}
            onPick={(next, isDefault) => chooseModel(isDefault ? { ...next, model: null } : next)}
          />
        </div>
      )}

      <SandboxHint
        link={link}
        workspaceId={task.workspaceId}
        active={!localLead && runtime === "dsh" && permission === "workspace-write"}
        onUseFull={rule && rule.mode !== "full" ? undefined : () => setOptions((prev) => ({ ...prev, permission: DSH_FULL_ACCESS }))}
      />

      {presets.length > 0 && (
        <div className="cbar presets" role="group" aria-label="常用预设">
          <span className="pick-lab">预设</span>
          {presets.map((p) => {
            const presetPick = { profileId: p.profileId, model: p.options.model ?? null };
            const { model: _model, permission: _ignored, ...rest } = p.options;
            const active = samePick(presetPick, pick) && sameOptions(rest, options);
            return (
              <button
                key={p.id}
                type="button"
                className="chip small"
                aria-pressed={active}
                onClick={() => chooseModel(presetPick, rest)}
                data-testid="preset-chip"
              >
                {p.name}
              </button>
            );
          })}
        </div>
      )}

      <div className="cbar draft-foot new-session-foot">
        <div className="draft-foot-left new-session-controls">
          {composer?.tools}
          <button
            ref={modelButton}
            type="button"
            className="seg-btn composer-model-pick"
            aria-expanded={drawer}
            aria-controls={drawer ? modelPickerId : undefined}
            title="选择模型"
            data-testid="all-models"
            onClick={() => setDrawer((v) => !v)}
          >
            <Mark profile={profile} small />
            <span>{modelLabel}</span>
            <IconChevronDown />
          </button>

          {model?.fast && !model.efforts.length && <FastToggle {...fastProps} iconOnly />}

          {model && model.efforts.length > 0 ? (
            <EffortPicker
              key={`${pick.profileId}/${model.id}`}
              efforts={model.efforts}
              value={options.effort ?? null}
              fallback={model.defaultEffort}
              fastControl={<FastToggle {...fastProps} iconOnly />}
              isGpt={runtime === "codex"}
              continuous={settings?.modelPrefs?.[pick.profileId]?.continuousMode === true}
              modelLabel={modelLabel}
              onChange={ultra.effort}
              onOpen={() => setDrawer(false)}
              onModel={() => setDrawer(true)}
              disabled={busy}
            />
          ) : model ? (
            <span className="drawer-note new-session-effort-note">思考：不支持</span>
          ) : null}

          {localLead ? (
            <span className="drawer-note">{leadWrite ? (project?.leadFollows ? "主控无冲突时可完全访问" : "主控无冲突时可修改工作目录") : "主控只读项目，具体修改交给执行任务"}</span>
          ) : task.dispatchPermission ? (
            <span className="drawer-note" data-testid="dispatch-permission">{task.dispatchPermission === "read-only" ? "按本卡设置 · 只读" : "按本卡执行权限"}</span>
          ) : choices ? (
            <label
              className="composer-permission"
              data-risky={(permission && (RISKY_PERMISSIONS.has(permission) || permission === DSH_FULL_ACCESS)) || undefined}
            >
              <IconShield />
              <select
                aria-label="权限"
                value={inherited && !options.permission ? "" : permission ?? ""}
                disabled={busy}
                onChange={e => {
                  if (e.target.value) ultra.permission(e.target.value);
                  else setOptions(({ permission: _override, ...rest }) => rest);
                }}
              >
                {inherited && <option value="">{inherited}</option>}
                {access.permissions.filter(p => !access.follow || p.id !== access.permission || p.id === options.permission).map((p) => (
                  <option key={p.id} value={p.id} disabled={!!p.unavailable} title={p.unavailable ?? p.description}>
                    {p.label}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <span className="drawer-note">正在读取这个模型的选项…</span>
          )}
        </div>

        <div className="draft-foot-right">
          <button type="button" className="btn-primary small" disabled={busy || !pick.profileId || composer?.blocked} onClick={submit}>
            开始新会话
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Anchored non-modal popover beside the right sidebar so opening 新会话 never clips inside the narrow column and
 * clicking the 新会话 toggle button again cleanly closes it.
 */
export function NewSessionPopover({
  anchorRef,
  onClose,
  children,
}: {
  anchorRef: RefObject<HTMLElement | null>;
  onClose(): void;
  children: React.ReactNode;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number; width: number }>({ top: 72, left: 16, width: 520 });

  useLayoutEffect(() => {
    const update = () => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const width = Math.min(540, Math.max(320, vw - 32));
      const rect = anchorRef.current?.getBoundingClientRect();
      if (!rect) {
        setPos({ top: Math.max(16, Math.round(vh * 0.14)), left: Math.max(16, Math.round((vw - width) / 2)), width });
        return;
      }
      const gap = 12;
      // Place to the left of the right sidebar; fall back to aligning right edge inside the viewport if narrow.
      let left = rect.left - width - gap;
      if (left < 16) left = Math.max(16, vw - width - 16);
      const estimatedH = boxRef.current?.offsetHeight ?? 260;
      const top = Math.max(16, Math.min(rect.top, vh - estimatedH - 16));
      setPos({ top, left, width });
    };
    update();
    const ro = typeof ResizeObserver !== "undefined" && boxRef.current ? new ResizeObserver(update) : null;
    if (ro && boxRef.current) ro.observe(boxRef.current);
    window.addEventListener("resize", update);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", update);
    };
  }, [anchorRef]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) onClose();
    };
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (boxRef.current?.contains(target)) return;
      // Let the toggle button handle its own toggle click.
      if (target.closest('[data-testid="new-session-toggle"]')) return;
      // EffortPicker or other portaled/top-layer popovers may sit outside boxRef.
      if (target.closest(".effort-picker, .effort-popover, .context-menu, .ctx-menu, [role=dialog], .file-picker-scrim, [data-bot-source]")) return;
      onClose();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [onClose]);

  return createPortal(
    <div
      ref={boxRef}
      className="new-session-popover"
      style={{ top: pos.top, left: pos.left, width: pos.width }}
      data-testid="new-session-popover"
    >
      {children}
    </div>,
    document.body,
  );
}
