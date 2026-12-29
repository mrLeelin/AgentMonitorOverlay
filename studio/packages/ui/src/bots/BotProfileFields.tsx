import { botMascotAvatar, botMascotId, PICKABLE_BOT_MASCOT_IDS, projectWorkspaces, type BotInput, type ModelProfile, type RoutingConfig, type Workspace } from "@amo-studio/protocol";
import { useId, useRef, useState } from "react";
import { IconChevronDown, IconChevronRight, IconEnvironment } from "../chat/icons.js";
import { EffortPicker } from "../chat/EffortPicker.js";
import { FastToggle, Mark } from "../chat/pickers.js";
import { ModelDrawer } from "../newtask/ModelRow.js";
import { BotAvatar, botMascotUrl, encodeBotAvatar, randomBotMascot } from "./BotAvatar.js";
import { botProfiles } from "./roster.js";
import type { HostLink } from "../host/client.js";
import { useSettings } from "../settings/useSettings.js";
import { PermissionSegments } from "../chat/PermissionPicker.js";
import { EXECUTION_LABELS, EXECUTION_HINTS, executionPermissionId, sessionExecutionMode } from "@amo-studio/protocol";
import { ConfirmDialog } from "../lib/ConfirmDialog.js";
import { useFreshModels, activeModel, effortLabel, modelName, useChoicesFor, useProfileChoices } from "../lib/choices.js";

export type ChangeBotDraft = <K extends keyof BotInput>(field: K, value: BotInput[K]) => void;
export type BotMarkdownField = "purpose" | "memory";

export async function readBotMarkdown(field: BotMarkdownField, file: File): Promise<string> {
  const max = field === "purpose" ? 8000 : 32_000;
  if (file.size > max * 4) throw new Error(`Markdown 最多 ${max} 个字符。`);
  const text = await file.text();
  if (text.length > max) throw new Error(`Markdown 最多 ${max} 个字符。`);
  return text;
}

export function BotAvatarPicker({ botId, draft, busy, change, run }: { botId?: string; draft: Pick<BotInput, "name" | "avatar">; busy: boolean; change: ChangeBotDraft; run(action: () => Promise<void>): Promise<void> }) {
  const [open, setOpen] = useState(false);
  const gridId = useId();
  const current = botMascotId(draft.avatar);
  // 形象网格作为同级元素放在名称后面，由外层的 flex-wrap 换到下一整行，窄的头像列放不下它。
  return <>
    <div className="bot-avatar-picker" data-testid="bot-avatar-preview">
      {botId && <BotAvatar botId={botId} name={draft.name} avatar={draft.avatar} size={54} />}
      <button type="button" className={botId ? "link-btn" : "bot-avatar-trigger"} aria-expanded={open} aria-controls={gridId} aria-label="选择形象" title="选择形象" disabled={busy} onClick={() => setOpen((value) => !value)}>
        {botId ? "选择形象" : <BotAvatar botId={null} name={draft.name} avatar={draft.avatar} size={54} />}
      </button>
      <button className="link-btn" type="button" onClick={() => change("avatar", randomBotMascot(draft.avatar))} disabled={busy}>换一个</button>
      <label className="btn-ghost small bot-import">上传图片<input type="file" accept="image/png,image/jpeg,image/webp" aria-label="上传头像图片" disabled={busy} onChange={(event) => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = "";
        if (file) void run(async () => change("avatar", await encodeBotAvatar(file)));
      }} /></label>
      {draft.avatar && <button className="link-btn" type="button" onClick={() => change("avatar", null)} disabled={busy}>恢复默认头像</button>}
    </div>
    {open && <div className="bot-mascot-grid" id={gridId} role="radiogroup" aria-label="形象">
      {PICKABLE_BOT_MASCOT_IDS.map((id) => <button key={id} type="button" role="radio" aria-checked={current === id} aria-label={`形象 ${id}`} disabled={busy} onClick={() => change("avatar", botMascotAvatar(id))}>
        <img src={botMascotUrl(id)} alt="" draggable={false} />
      </button>)}
    </div>}
  </>;
}

export function BotPermissionSegments({ access, runtime, disabled, change, showHint = false }: {
  access: import("@amo-studio/protocol").ExecutionMode; runtime?: ModelProfile["runtime"]; disabled: boolean; change: ChangeBotDraft; showHint?: boolean;
}) {
  const resolved = runtime && !executionPermissionId(access, runtime) && executionPermissionId("read-only", runtime) ? "read-only" : access;
  return <>
    <PermissionSegments label="机器人执行权限" value={resolved} disabled={disabled || !runtime}
      available={mode => !!runtime && !!executionPermissionId(mode, runtime)}
      onChange={mode => change("executionMode", mode)} />
    {showHint && <small>{resolved !== access ? "此渠道不支持需要审批，保存后按只读执行。" : runtime && !executionPermissionId(access, runtime) ? "当前渠道不支持此权限，请换用兼容渠道。" : EXECUTION_HINTS[access]}</small>}
  </>;
}

export function BotModelField({ link, profiles, draft, change, disabled }: { link: HostLink; profiles: readonly ModelProfile[]; draft: BotInput; change: ChangeBotDraft; disabled: boolean }) {
  const settings = useSettings(link);
  const choices = botProfiles(profiles);
  const current = profiles.find((profile) => profile.id === draft.profileId);
  const { choices: catalog, error } = useProfileChoices(link, draft.profileId);
  const model = catalog ? activeModel(catalog, { model: draft.model ?? undefined }) : undefined;
  const [open, setOpen] = useState(false);
  const drawerId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  useFreshModels(link, open ? choices : []);
  const catalogs = useChoicesFor(link, open ? choices.map((p) => p.id) : []);
  const close = () => { setOpen(false); trigger.current?.focus(); };
  const title = modelName(model) ?? draft.model ?? current?.label ?? "选择模型";
  const loadingCatalog = !!current && !catalog && !error;
  const effortHint = draft.effort ? `${effortLabel(draft.effort)} · 已保存` : loadingCatalog ? "正在读取…" : "此型号不提供强度设置";
  const fastProps = { fast: model?.fast, value: draft.fast ?? catalog?.defaultFast, onChange: (fast: boolean) => change("fast", fast), disabled };
  const access = draft.executionMode ?? (draft.permission ? sessionExecutionMode({ permission: draft.permission }) ?? "read-only" : settings?.executionPolicy?.defaultMode ?? "full");
  const pickModel = (profileId: string, modelId: string | null) => {
    if (draft.profileId !== profileId || (draft.model ?? null) !== modelId) {
      if (draft.profileId !== profileId) {
        change("executionMode", access === "limited" ? "read-only" : access);
        change("permission", null);
      }
      change("profileId", profileId);
      change("model", modelId);
      change("effort", null);
      change("fast", null);
    }
    close();
  };
  return <>
    <div className="bot-form-field" onKeyDown={(e) => {
      if (open && e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); }
    }}>
      <span>模型</span>
      <button ref={trigger} type="button" className="field bot-model-trigger" aria-label={`选择模型：${title}`} aria-expanded={open} aria-controls={open ? drawerId : undefined}
        disabled={disabled} onClick={() => setOpen(!open)}>
        <Mark profile={current} small /><strong>{title}</strong>
        {current && title !== current.label && <small>{current.label}</small>}
        {open ? <IconChevronDown /> : <IconChevronRight />}
      </button>
      {open && <fieldset id={drawerId} className="bot-model-drawer" disabled={disabled} aria-label="全部型号">
        <ModelDrawer profiles={choices} choices={catalogs} pick={{ profileId: draft.profileId, model: draft.model ?? null }}
          onPick={(next) => pickModel(next.profileId, next.model)} />
        {draft.model && <button type="button" className="link-btn" onClick={() => pickModel(draft.profileId, null)}>跟随当前渠道默认型号</button>}
        {!choices.length && <small className="settings-hint">暂无可用的 Bot 模型渠道。</small>}
      </fieldset>}
    </div>
    <div className="bot-effort-field">
      <span>推理强度</span>
      {model?.efforts.length ? <EffortPicker key={draft.profileId + "/" + model.id} efforts={model.efforts} value={draft.effort ?? null}
        isGpt={current?.runtime === "codex"} continuous={settings?.modelPrefs?.[draft.profileId]?.continuousMode === true}
        fallback={model.defaultEffort} modelLabel={title} fastControl={<FastToggle {...fastProps} iconOnly />} disabled={disabled}
        onChange={(effort) => change("effort", effort)} onOpen={() => setOpen(false)} onModel={() => { setOpen(true); trigger.current?.focus(); }} />
        : <><small className="settings-hint">{effortHint}</small><FastToggle {...fastProps} small /></>}
    </div>
    <div className="bot-form-field" style={{ gridColumn: "1 / -1" }}>执行权限
      <BotPermissionSegments access={access} runtime={current?.runtime} disabled={disabled} change={change} showHint />
    </div>
    {error && <small className="form-error">{error}</small>}
  </>;
}

export function BotAssignmentProjects({ workspaces, link, draft, change, disabled }: {
  workspaces: readonly Workspace[]; link: HostLink; draft: BotInput; change: ChangeBotDraft; disabled: boolean;
}) {
  const settings = useSettings(link);
  const [pending, setPending] = useState<Workspace>();
  const policy = draft.assignmentPolicy;
  const ids = policy?.mode === "project" ? policy.workspaceIds : [];
  const allow = (id: string) => change("assignmentPolicy", { mode: "project", workspaceIds: [...new Set([...ids, id])] });
  const current = pending && workspaces.find(w => w.id === pending.id && w.path === pending.path);
  const rule = { mode: draft.executionMode ?? (draft.permission ? sessionExecutionMode({ permission: draft.permission }) ?? "read-only" : settings?.executionPolicy?.defaultMode ?? "full") };
  return <fieldset className="bot-assignment-policy" disabled={disabled}>
    <legend>可接开发任务的项目</legend>
    <small>勾选后可以接开发任务，执行权限在机器人模型设置中选择。启用名单后，未勾选的项目只允许查看，审核始终只读。</small>
    {policy?.mode !== "project" && <small>当前沿用{policy?.mode === "read-only" ? "旧版只读限制" : "原有接单规则"}。首次勾选并保存后，改用下列项目名单。</small>}
    {workspaces.map(w => {
      const project = rule;
      const checked = ids.includes(w.id);
      return <label key={w.id}><input type="checkbox" aria-label={"允许接开发任务 " + w.name} checked={checked}
        disabled={!checked && (!project || project.mode === "read-only")} onChange={event => {
          if (!event.target.checked) change("assignmentPolicy", { mode: "project", workspaceIds: ids.filter(id => id !== w.id) });
          else if (project?.mode === "full" || policy?.mode !== "project") setPending(w);
          else allow(w.id);
        }} />{w.name}</label>;
    })}
    {current && rule && rule.mode !== "read-only" && <ConfirmDialog title="允许接开发任务？" action="授权此项目" danger={rule.mode === "full"} onCancel={() => setPending(undefined)}
      onConfirm={() => { if (!disabled) allow(current.id); setPending(undefined); }}>
      <p>允许在「{current.name}」接开发任务。机器人当前为{EXECUTION_LABELS[rule.mode]}。{rule.mode === "full" ? "可以执行本机命令、联网并修改项目外的文件。" : "可以修改工作目录内的文件。"}</p>
      {policy?.mode !== "project" && <p>保存后替换旧接单规则，未勾选的项目只允许查看。已有卡可能需要重新指派。</p>}
    </ConfirmDialog>}
  </fieldset>;
}

export function BotLocalFields({ workspaces, draft, change, disabled, routingConfig, only }: { only?: "computer" | "project"; workspaces: readonly Workspace[]; draft: BotInput; change: ChangeBotDraft; disabled: boolean; routingConfig?: RoutingConfig }) {
  const groups = routingConfig?.groups ?? [];
  const defaultGroup = groups.find((g) => g.id === routingConfig?.defaultGroupId);
  return <div className="bot-form-grid">
    {only !== "project" && <div className="bot-form-field"><span>运行位置</span><span className="bot-device-field"><IconEnvironment /> 本地 Windows</span></div>}
    {only === "computer" ? <p className="settings-hint">这个机器人在本机运行。选择默认项目可以指定主聊天使用的目录。</p> : <>
      <label className="bot-form-field">默认项目
        <select className="field" value={draft.workspaceId ?? ""} disabled={disabled} onChange={(event) => change("workspaceId", event.target.value || null)}>
          <option value="">公共目录</option>
          {projectWorkspaces(workspaces).map((workspace) => <option key={workspace.id} value={workspace.id}>{workspace.name}</option>)}
        </select>
      </label>
      {groups.length > 0 && (
        <label className="bot-form-field">主控派工组
          <select className="field" value={draft.routingGroupId ?? ""} disabled={disabled} onChange={(event) => change("routingGroupId", event.target.value || null)}>
            <option value="">{defaultGroup ? `沿用全局默认（${defaultGroup.name}）` : "沿用全局默认（未设置）"}</option>
            {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
          </select>
        </label>
      )}
    </>}
  </div>;
}
