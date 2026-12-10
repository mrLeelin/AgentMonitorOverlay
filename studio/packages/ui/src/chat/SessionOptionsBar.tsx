import { useEffect, useId, useRef, useState } from "react";
import type { ModelProfile, Session, SessionOptions, SessionPreset, Task, Workspace } from "@amo-studio/protocol";
import { call, HostApiError, type HostLink } from "../host/client.js";
import { optionsSummary, sameOptions, sessionModel, useProfileChoices, useSessionChoices } from "../lib/choices.js";
import { isHiddenPick, rememberPick } from "../lib/recents.js";
import { ComposerMore, FastToggle, Mark, nextEffort, PermissionTiles, pickLabel, RISKY_PERMISSIONS } from "./pickers.js";
import { EffortPicker, withEffort } from "./EffortPicker.js";
import { IconShield, IconChevronDown } from "./icons.js";
import { DSH_FULL_ACCESS, SandboxHint } from "../settings/SandboxHint.js";
import { SessionMcpTray, useSessionMcp } from "../mcp/SessionMcp.js";
import { SessionGoalButton, SessionGoalTray, useSessionGoal } from "./SessionGoal.js";
import { ComposerAddMenu } from "../attach/ComposerAddMenu.js";
import type { AttachmentsState } from "../attach/useAttachments.js";
import { showToast } from "../lib/toast.js";

// Under the composer: what the session runs with — model, effort, permissions — each one click away
// (design/ui-directions/new-task.html, "会话中切换"). Clicking the model or the permissions opens that group above the
// composer; the effort bars are clicked directly. Models switch only within the session's own account (the context
// stays); another account needs a new session. Codex takes a change from the next turn, Claude at once.

type Tray = "model" | "permission" | "mcp" | "goal" | null;

export function SessionOptionsBar({
  attach,
  composerDisabled,
  link,
  session,
  profile,
  profiles = [],
  presets,
  disabled,
  tasks,
  sessions,
  projects,
  botChat = false,
  lockPermission = false,
  onSwitchSession,
  onOpenTicket,
}: {
  attach: AttachmentsState;
  composerDisabled: boolean;
  link: HostLink;
  session: Session;
  profile: ModelProfile | undefined;
  profiles?: readonly ModelProfile[];
  presets: readonly SessionPreset[];
  disabled: boolean;
  tasks: readonly Task[];
  sessions: readonly Session[];
  projects: readonly Workspace[];
  botChat?: boolean;
  lockPermission?: boolean;
  onSwitchSession?(sessionId: string): void;
  onOpenTicket?(): void;
}) {
  const { choices } = useSessionChoices(link, session, profile);
  const [tray, setTray] = useState<Tray>(null);
  const [handoffTarget, setHandoffTarget] = useState<ModelProfile | null>(null);
  const { choices: handoffChoices, error: handoffChoicesError } = useProfileChoices(link, tray === "model" ? handoffTarget?.id : null);
  const [more, setMore] = useState(false);
  const optionsId = useId();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; error?: boolean } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const goalTray = useRef<HTMLDivElement>(null);
  const mcp = useSessionMcp(link, session);
  const goal = useSessionGoal(link, session);
  const mcpOn = mcp.state?.entries.filter((e) => e.on).length ?? 0;
  const mine = presets.filter((p) => p.profileId === session.profileId && !isHiddenPick(p.profileId, p.options.model));
  const model = choices ? sessionModel(choices, session.options) : undefined;
  const when = session.runtime === "claude" ? "立即生效" : "下一轮生效";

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

  // Fast is sent only when it is what changed: presets carry model, effort and permissions, not speed.
  async function apply(next: SessionOptions, what: string, fast?: boolean) {
    setBusy(true);
    setTray(null);
    try {
      await call(
        link,
        "PATCH /api/sessions/:id/options",
        { id: session.id },
        fast === undefined ? { model: next.model ?? null, effort: next.effort ?? null, ...(lockPermission ? {} : { permission: next.permission ?? null }) } : { fast },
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

  const otherProfiles = session.runtime === "remote" || botChat || lockPermission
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
  const fastProps = { fast: session.runtime === "codex" || session.runtime === "claude" ? model?.fast : undefined, value: session.options.fast, onChange: setFast, disabled: disabled || busy, when };
  const setPermission = (id: string) => void apply({ ...session.options, permission: id }, `权限换成「${choices?.permissions.find((p) => p.id === id)?.label ?? id}」`);

  // Alt M: models, Alt P: permissions, Alt E: one effort up.
  useEffect(() => {
    if (disabled || busy || botChat) return;
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey) return;
      const k = e.key.toLowerCase();
      if (k === "m" || (k === "p" && !lockPermission)) {
        e.preventDefault();
        const want: Tray = k === "m" ? "model" : "permission";
        setTray((t) => (t === want ? null : want));
      } else if (k === "e" && model) {
        e.preventDefault();
        const next = nextEffort(model.efforts, session.options.effort ?? model.defaultEffort);
        if (next) setEffort(next);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // The model by name also when it is the profile's default ("Opus 5.5", not just "Claude").
  const label = pickLabel(profile, model?.id ?? session.options.model ?? null, model ? [model] : choices?.models);
  const permission = choices?.permissions.find((p) => p.id === (session.options.permission ?? choices.defaultPermission));

  return (
    <div className="session-options" ref={box} data-testid="session-options">
      {tray === "mcp" && (
        <div className="tray" role="dialog" aria-label="MCP" data-testid="options-tray">
          <SessionMcpTray link={link} session={session} state={mcp.state} onState={mcp.setState} disabled={disabled} />
        </div>
      )}
      {tray === "goal" && goal.supported && (
        <div ref={goalTray} className="tray goal-tray" role="dialog" aria-label="Goal 目标" tabIndex={-1} data-testid="options-tray">
          <SessionGoalTray control={goal} disabled={disabled || !!session.archivedAt} tasks={tasks} sessions={sessions} projects={projects} />
        </div>
      )}
      {(tray === "model" || (tray === "permission" && !lockPermission)) && choices && (
        <div className="tray" role="dialog" aria-label={tray === "model" ? "换型号" : "权限"} data-testid="options-tray">
          <div className="tray-h">
            {tray === "model" ? "换型号" : "权限"}
            <span className="tray-note">{tray === "model" ? `只在 ${profile?.label ?? "同一家"} 里换，上下文不变，${when}` : when}</span>
            <kbd>{tray === "model" ? "Alt M" : "Alt P"}</kbd>
          </div>
          {tray === "model" ? (
            <>
              <div className="tray-row" role="group" aria-label="型号">
                {choices.models.map((m) => (
                  <button key={m.id} type="button" className="mtile" aria-pressed={model?.id === m.id} disabled={busy} title={m.description} onClick={() => setModel(m.id, m.label)}>
                    <Mark profile={profile} small />
                    <span className="mtile-main">{m.label}</span>
                  </button>
                ))}
              </div>
              {otherProfiles.length > 0 ? (
                <div className="tray-handoff" data-testid="cross-runtime-handoff">
                  <div className="tray-handoff-head">
                    <span className="tray-handoff-title">跨渠道无缝切换</span>
                    <span className="tray-note">留在当前会话，发下一句时自动交接上下文</span>
                  </div>
                  <div className="tray-row" role="group" aria-label="跨渠道切换">
                    {otherProfiles.map((p) => {
                      const isOrigin = session.pendingHandoff?.fromProfileId === p.id;
                      return (
                        <button
                          key={p.id}
                          type="button"
                          className="mtile"
                          aria-pressed={handoffTarget?.id === p.id}
                          disabled={busy || session.status === "running"}
                          title={session.status === "running" ? "当前轮次正在运行，停止或结束后可切换" : isOrigin ? `恢复原渠道 ${p.label}（取消待交接）` : `选择 ${p.label} 的型号`}
                          onClick={() => {
                            if (isOrigin) {
                              void switchRuntimeProfile(p);
                              return;
                            }
                            setHandoffTarget((cur) => (cur?.id === p.id ? null : p));
                          }}
                          data-testid={`switch-profile-${p.id}`}
                        >
                          <Mark profile={p} small />
                          <span className="mtile-main">{p.label}</span>
                          {isOrigin && <span className="tray-origin-tag">恢复原渠道</span>}
                        </button>
                      );
                    })}
                  </div>
                  {handoffTarget && (
                    <div className="tray-handoff-detail" data-testid="cross-runtime-models">
                      <div className="tray-handoff-subhead">
                        <span>点击 {handoffTarget.label} 型号即切换</span>
                        {!handoffChoices && !handoffChoicesError && <span className="tray-note">正在读取型号…</span>}
                        {handoffChoicesError && <span className="form-error">{handoffChoicesError}</span>}
                      </div>
                      {handoffChoices && handoffChoices.models.length > 0 ? (
                        <div className="tray-row" role="group" aria-label={`${handoffTarget.label} 型号`}>
                          {handoffChoices.models.map((m) => (
                            <button
                              key={m.id}
                              type="button"
                              className="mtile"
                              disabled={busy || session.status === "running"}
                              title={m.description}
                              onClick={() => void switchRuntimeProfile(handoffTarget, m.id, m.label)}
                              data-testid={`switch-model-${m.id}`}
                            >
                              <Mark profile={handoffTarget} small />
                              <span className="mtile-main">{m.label}</span>
                            </button>
                          ))}
                        </div>
                      ) : handoffChoices || handoffChoicesError ? (
                        <div className="tray-row">
                          <button
                            type="button"
                            className="btn-primary small"
                            disabled={busy || session.status === "running"}
                            onClick={() => void switchRuntimeProfile(handoffTarget)}
                            data-testid="switch-profile-confirm"
                          >
                            {busy ? "切换中…" : `切到 ${handoffTarget.label}`}
                          </button>
                        </div>
                      ) : null}
                    </div>
                  )}
                </div>
              ) : (
                <span className="tray-note">要换到别家的模型，新开一个会话。</span>
              )}
            </>
          ) : (
            <>
              <PermissionTiles choices={choices} value={session.options.permission ?? null} onChange={setPermission} disabled={busy} />
              <SandboxHint
                link={link}
                workspaceId={session.workspaceId}
                active={session.runtime === "dsh" && (session.options.permission ?? choices.defaultPermission) === "workspace-write"}
                onUseFull={() => setPermission(DSH_FULL_ACCESS)}
              />
            </>
          )}
        </div>
      )}
      <div className="status-line" title={botChat ? undefined : optionsSummary(choices, { ...session.options, model: model?.id ?? session.options.model })}>
        <ComposerAddMenu key={session.id} attach={attach} fileInputId="attach-input" disabled={composerDisabled} remote={session.runtime === "remote"} onOpenTicket={onOpenTicket}
          goal={session.runtime === "remote" ? undefined : {
            detail: goal.supported ? goal.goal ? "查看或管理当前目标" : "设定要持续追求的目标" : "当前模型暂不支持",
            action: goal.supported && !disabled ? () => {
              goal.refresh();
              setTray("goal");
              requestAnimationFrame(() => goalTray.current?.focus({ preventScroll: true }));
            } : undefined,
          }} />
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
        {model && model.efforts.length > 0 && (
          <EffortPicker key={session.id + "/" + model.id} efforts={model.efforts} value={session.options.effort ?? null} fallback={model.defaultEffort}
            fastControl={<FastToggle {...fastProps} iconOnly />}
            modelLabel={label.main} onChange={setEffort} onOpen={() => setTray(null)} onModel={() => setTray("model")} disabled={disabled} saving={busy} />
        )}
        <button
          type="button"
          className="seg-btn"
          aria-expanded={tray === "permission"}
          disabled={disabled || !choices || lockPermission}
          title={lockPermission ? "主控会话只读项目" : undefined}
          onClick={() => setTray((t) => (t === "permission" ? null : "permission"))}
          data-testid="switch-permission"
          data-risky={permission && (RISKY_PERMISSIONS.has(permission.id) || permission.id === DSH_FULL_ACCESS) || undefined}
        >
          <IconShield />
          <span>{permission?.label ?? "默认权限"}</span>
        </button>
        {(session.runtime !== "remote" || mine.length > 0 || goal.supported) && <ComposerMore expanded={more} controls={optionsId} onClick={() => {
          setMore(!more);
          setTray(null);
        }} />}
        </>}
      </div>
      {!botChat && <div id={optionsId} className="composer-extra" hidden={!more}>
        <FastToggle {...fastProps} small />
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
            <span>MCP{mcp.state ? ` ${mcpOn}` : ""}</span>
          </button>
        )}
        {goal.supported && <SessionGoalButton control={goal} expanded={tray === "goal"} onClick={() => {
          if (tray !== "goal") goal.refresh();
          setTray((value) => value === "goal" ? null : "goal");
        }} />}
        {mine.map((p) => (
          <button
            key={p.id}
            type="button"
            className={`preset-chip${sameOptions(p.options, session.options) ? " active" : ""}`}
            aria-pressed={sameOptions(p.options, session.options)}
            disabled={disabled || busy}
            title={optionsSummary(choices, p.options)}
            onClick={() => void apply(p.options, `已换成预设「${p.name}」`)}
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
