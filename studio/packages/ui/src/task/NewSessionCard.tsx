import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { ModelProfile, SessionOptions, Task } from "@amo-studio/protocol";
import type { HostLink } from "../host/client.js";
import { useFreshModels, activeModel, sameOptions, useChoicesFor, useProfileChoices } from "../lib/choices.js";
import { defaultProfile, pickable, rememberProfile, repick } from "../lib/profiles.js";
import { isHiddenPick, rememberPick, samePick, type ModelPick } from "../lib/recents.js";
import { useSettings } from "../settings/useSettings.js";
import { FastToggle, Mark, pickLabel, RISKY_PERMISSIONS } from "../chat/pickers.js";
import { EffortPicker, useUltraGuard, withEffort } from "../chat/EffortPicker.js";
import { IconChevronDown, IconShield, IconX } from "../chat/icons.js";
import { ModelDrawer } from "../newtask/ModelRow.js";
import { DSH_FULL_ACCESS, SandboxHint } from "../settings/SandboxHint.js";
import { splitMentionRefs } from "../attach/mentions.js";
import { ResourceInput } from "../attach/ResourceInput.js";
import { splitFileRefItems } from "../attach/refs.js";
import { splitAnnotationRefs } from "@amo-studio/protocol";

export function todoOpening(original: string, supplement: string, generated: boolean) {
  const at = splitMentionRefs(splitFileRefItems(splitAnnotationRefs(original).text).text).text.length;
  const extra = supplement.trim();
  return {
    text: !extra ? original : at === 0 ? extra + "\n\n" + original : original.slice(0, at) + "\n\n" + extra + original.slice(at),
    todoStart: generated ? "context" as const : { insertAt: at },
  };
}

export interface RemoteSessionSpec {
  name: string;
  allowed: readonly string[];
  blocked: string | null;
}

export interface NewSessionCardProps {
  link: HostLink;
  task: Task;
  profiles: readonly ModelProfile[];
  busy: boolean;
  localLead?: boolean;
  firstMessage?: string;
  supplement?: { value: string; change(value: string): void };
  remote?: RemoteSessionSpec;
  /** "popover" floats beside the right sidebar; "stage" sits centered in an empty task's main area. */
  variant: "stage" | "popover";
  onStart(input: { profileId: string; options?: SessionOptions }): void;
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
export function NewSessionCard({ link, task, profiles, busy, localLead = false, firstMessage, supplement, remote, variant, onStart, onCancel }: NewSessionCardProps) {
  const [pick, setPick] = useState<ModelPick>(() => ({ profileId: defaultProfile(profiles)?.id ?? "", model: null }));
  const [options, setOptions] = useState<SessionOptions>({});
  const [drawer, setDrawer] = useState(false);
  const modelButton = useRef<HTMLButtonElement>(null);
  const modelPickerId = useId();
  const settings = useSettings(link);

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
  const permission = options.permission ?? choices?.defaultPermission;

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

  const submit = () => {
    if (busy || !pick.profileId) return;
    rememberProfile(pick.profileId);
    rememberPick(pick);
    const nextOptions: SessionOptions = {
      ...(pick.model ? { model: pick.model } : {}),
      ...(options.effort ? { effort: options.effort } : {}),
      ...(options.fast !== undefined && model?.fast ? { fast: options.fast } : {}),
      ...(!localLead && options.permission ? { permission: options.permission } : {}),
    };
    onStart({ profileId: pick.profileId, ...(Object.keys(nextOptions).length ? { options: nextOptions } : {}) });
  };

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
          <div className="new-session-brief">{splitMentionRefs(firstMessage).text}</div>
          {supplement && <ResourceInput aria-label="补充指令" placeholder="补充指令（可选），与上方说明一起发送" resources={[]} value={supplement.value} onChange={supplement.change} disabled={busy} />}
        </div>
      ) : variant === "stage" && (
        <div className="new-session-body new-session-body--empty">
          <div className="new-session-stage-title">{localLead ? "还没有主控会话" : "这个任务还没有会话"}</div>
          <div className="new-session-kicker">选好模型与权限后，点击右侧按钮开始编辑草稿。</div>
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
            onPick={(next, isDefault) => {
              setPick(isDefault ? { ...next, model: null } : next);
              setOptions({});
              setDrawer(false);
              modelButton.current?.focus();
            }}
          />
        </div>
      )}

      <SandboxHint
        link={link}
        workspaceId={task.workspaceId}
        active={!localLead && runtime === "dsh" && permission === "workspace-write"}
        onUseFull={() => setOptions((prev) => ({ ...prev, permission: DSH_FULL_ACCESS }))}
      />

      {presets.length > 0 && (
        <div className="cbar presets" role="group" aria-label="常用预设">
          <span className="pick-lab">预设</span>
          {presets.map((p) => {
            const presetPick = { profileId: p.profileId, model: p.options.model ?? null };
            const { model: _model, ...rest } = p.options;
            const active = samePick(presetPick, pick) && sameOptions(rest, options);
            return (
              <button
                key={p.id}
                type="button"
                className="chip small"
                aria-pressed={active}
                onClick={() => {
                  setPick(presetPick);
                  setOptions(rest);
                  setDrawer(false);
                }}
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
            <span className="drawer-note">主控只读项目，具体修改交给执行任务</span>
          ) : choices ? (
            <label
              className="composer-permission"
              data-risky={(permission && (RISKY_PERMISSIONS.has(permission) || permission === DSH_FULL_ACCESS)) || undefined}
            >
              <IconShield />
              <select
                aria-label="权限"
                value={permission ?? ""}
                disabled={busy}
                onChange={(e) => ultra.permission(e.target.value)}
              >
                {choices.permissions.map((p) => (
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
          <button type="button" className="btn-primary small" disabled={busy || !pick.profileId} onClick={submit}>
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
      if (e.key === "Escape") onClose();
    };
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (boxRef.current?.contains(target)) return;
      // Let the toggle button handle its own toggle click.
      if (target.closest('[data-testid="new-session-toggle"]')) return;
      // EffortPicker or other portaled/top-layer popovers may sit outside boxRef.
      if (target.closest(".effort-picker, .effort-popover, .context-menu")) return;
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
