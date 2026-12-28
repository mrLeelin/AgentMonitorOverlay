import { botMascotAvatar, botMascotId, defaultBotPermission, PICKABLE_BOT_MASCOT_IDS, projectWorkspaces, supportsReadOnlyBotRuntime, type BotInput, type ModelProfile, type RoutingConfig, type Workspace } from "@amo-studio/protocol";
import { useId, useRef, useState } from "react";
import { IconChevronDown, IconChevronRight, IconEnvironment } from "../chat/icons.js";
import { EffortPicker } from "../chat/EffortPicker.js";
import { FastToggle, Mark, PermissionTiles } from "../chat/pickers.js";
import { ModelDrawer } from "../newtask/ModelRow.js";
import { BotAvatar, botMascotUrl, encodeBotAvatar, randomBotMascot } from "./BotAvatar.js";
import { botProfiles } from "./roster.js";
import type { HostLink } from "../host/client.js";
import { useSettings } from "../settings/useSettings.js";
import { EXECUTION_LABELS, executionRule } from "@amo-studio/protocol";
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

export function BotModelField({ workspaces = [], link, profiles, draft, change, disabled, only }: { workspaces?: readonly Workspace[]; only?: "model" | "permission"; link: HostLink; profiles: readonly ModelProfile[]; draft: BotInput; change: ChangeBotDraft; disabled: boolean }) {
  const settings = useSettings(link);
  const [confirmProject, setConfirmProject] = useState<Workspace>();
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
  const defaultPermission = defaultBotPermission(current?.runtime ?? "");
  const readOnlySupported = !current || supportsReadOnlyBotRuntime(current.runtime);
  const loadingCatalog = !!current && !catalog && !error;
  const effortHint = draft.effort ? `${effortLabel(draft.effort)} · 已保存` : loadingCatalog ? "正在读取…" : "此型号不提供强度设置";
  const fastProps = { fast: model?.fast, value: draft.fast ?? catalog?.defaultFast, onChange: (fast: boolean) => change("fast", fast), disabled };
  const pickModel = (profileId: string, modelId: string | null) => {
    if (draft.profileId !== profileId || (draft.model ?? null) !== modelId) {
      if (draft.profileId !== profileId) change("permission", null);
      change("profileId", profileId);
      change("model", modelId);
      change("effort", null);
      change("fast", null);
    }
    close();
  };
  const chatOptions = catalog?.permissions.length ? <PermissionTiles choices={catalog} value={draft.permission ?? defaultPermission} onChange={id => change("permission", id)} disabled={disabled}
    descriptions={readOnlySupported ? { [defaultPermission]: "只读项目文件，不能写入" } : undefined} /> : <small className="settings-hint">{loadingCatalog ? "正在读取…" : "暂无可选权限"}</small>;
  const chatLabel = catalog?.permissions.find(o => o.id === (draft.permission ?? defaultPermission))?.label ?? "当前渠道默认";
  const applies = <small className="settings-hint">{current?.runtime === "codex" ? "同渠道主聊天下一轮生效" : "新聊天生效"}</small>;
  return <>
    {only !== "permission" && <><div className="bot-form-field" onKeyDown={(e) => {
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
    </div></>}
    {only !== "model" && <div className="bot-permission-panel">
      {only === "permission" ? <details className="bot-chat-permission"><summary>聊天权限 · {chatLabel}</summary>
        {applies}{chatOptions}</details>
        : <><div className="tray-h">聊天权限{applies}</div>{chatOptions}</>}
      {!readOnlySupported && <small className="settings-hint">这里的权限用于聊天和执行任务。担任主控时使用只读会话。</small>}
      {current?.runtime === "codex" && workspaces.length > 0 && <fieldset className="bot-assignment-policy" disabled={disabled}>
        <legend>接单执行权限</legend>
        <select aria-label="接单执行权限" value={draft.assignmentPolicy?.mode ?? ""} onChange={event => {
          const mode = event.target.value as NonNullable<BotInput["assignmentPolicy"]>["mode"] | "";
          change("assignmentPolicy", mode ? { mode, workspaceIds: [] } : null);
        }}>
          <option value="">沿用原有派工规则</option>
          <option value="project">跟随项目执行权限</option>
          <option value="follow">跟随机器人聊天权限</option>
          <option value="workspace-write">仅限工作目录</option>
          <option value="read-only">只读</option>
        </select>
        {(draft.assignmentPolicy?.mode === "follow" || draft.assignmentPolicy?.mode === "project") && <>
          <small>{draft.assignmentPolicy.mode === "project" ? "只跟随勾选项目的执行权限。未勾选或未设置的项目只读。" : "勾选的项目使用聊天权限。未勾选项目最多可写工作目录。完全访问会允许联网和修改项目外文件。"}</small>
          {projectWorkspaces(workspaces).map(w => {
            const { mode, workspaceIds: ids } = draft.assignmentPolicy!;
            const rule = executionRule(settings?.executionPolicy, w);
            const visible = !draft.preferences?.workProjectIds || draft.preferences.workProjectIds.includes(w.id);
            return <label key={w.id}><input type="checkbox" checked={ids.includes(w.id)} disabled={!visible && !ids.includes(w.id)} onChange={event => {
              if (event.target.checked && mode === "project" && rule?.mode === "full") { setConfirmProject(w); return; }
              change("assignmentPolicy", { mode, workspaceIds: event.target.checked ? [...ids, w.id] : ids.filter(id => id !== w.id) });
            }} />{w.name}{mode === "project" && <small> · {!visible ? "超出工作范围" : rule ? EXECUTION_LABELS[rule.mode] : "未设置，保持只读"}</small>}</label>;
          })}
        </>}
        <small>已有卡的授权变化后可能需要重新指派。带队按主控设置执行，只读审核卡不变。</small>
      </fieldset>}
    </div>}
    {confirmProject && draft.assignmentPolicy?.mode === "project" && <ConfirmDialog title="允许机器人跟随完全访问？" action="授权此项目" danger onCancel={() => setConfirmProject(undefined)} onConfirm={() => {
      if (draft.assignmentPolicy?.mode === "project") change("assignmentPolicy", { mode: "project", workspaceIds: [...new Set([...draft.assignmentPolicy.workspaceIds, confirmProject.id])] });
      setConfirmProject(undefined);
    }}><p>在「{confirmProject.name}」明确交办的开发任务可以执行本机命令、联网并修改项目外的文件。审核和主控仍按各自的规则执行。</p></ConfirmDialog>}
    {error && <small className="form-error">{error}</small>}
  </>;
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
