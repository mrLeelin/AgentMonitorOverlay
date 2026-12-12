import { useEffect, useId, useState, type ReactNode } from "react";
import { BOT_AUTO_INTAKE_LIMITS, DEFAULT_BOT_PREFERENCES, DEFAULT_PLANE_BOT_CONCURRENCY, defaultBotPermission, isCommon, type BotAutoIntake, type BotFiles, type BotInput, type BotProjectNote, type BotPreferences, type BotSkillRef, type DutyItem, type GorillaRobotStatus, type Session, type StateSnapshot, type StudioBot } from "@amo-studio/protocol";
import { IconAgent, IconCheck, IconChevronRight, IconClock, IconEdit, IconEnvironment, IconGlobe, IconPeople, IconPlan, IconPlus, IconRead, IconShield, IconThink, IconTrash } from "../chat/icons.js";
import { setDuty, useDuty } from "../duty/duty.js";
import { call, type HostLink } from "../host/client.js";
import { onHostEvent } from "../host/events.js";
import { revealInExplorer } from "../lib/openin.js";
import { showToast } from "../lib/toast.js";
import { scheduleText } from "../settings/DutyPage.js";
import { BotAvatar } from "./BotAvatar.js";
import type { ChangeBotDraft } from "./BotProfileFields.js";

export const botSettingsTabs = [["overview", "概览"], ["runtime", "运行配置"], ["memory", "角色与记忆"], ["automation", "自动化"], ["access", "访问与技能"], ["notifications", "通知"], ["reception", "接收与接单"]] as const;
export type BotSettingsTab = typeof botSettingsTabs[number][0];
export type BotMemoryPage = "purpose" | "memory" | "notes" | "projects";

const notificationLabels = { approval: "需要授权", completed: "任务完成", failed: "无法完成" };
const permissionLabels: Record<string, string> = {
  "read-only": "只读", plan: "只读", "workspace-write": "工作区可写", acceptEdits: "允许编辑",
  "full-access": "完全访问", "full-auto": "完全访问", bypassPermissions: "完全访问",
  ask: "询问审批", sandbox: "沙箱限制", default: "每次询问", auto: "帮我审批", "auto-review": "帮我审批", "on-request": "需要时询问",
};

export function BotPreference({ label, hint, checked, disabled, onChange }: { label: string; hint: string; checked: boolean; disabled: boolean; onChange(on: boolean): void }) {
  const hintId = useId();
  return <label className="bot-preference">
    <span><strong>{label}</strong><small className="settings-hint" id={hintId}>{hint}</small></span>
    <input className="bot-setting-switch" type="checkbox" role="switch" aria-label={label} aria-describedby={hintId} checked={checked} disabled={disabled}
      onChange={(event) => onChange(event.currentTarget.checked)} />
  </label>;
}

export function BotReceptionSettings({ link, state, draft, enabled, disabled, supportsPlane = true, change }: { link: HostLink; state: StateSnapshot; draft: BotInput; enabled: boolean; disabled: boolean; supportsPlane?: boolean; change: ChangeBotDraft }) {
  const preferences = draft.preferences ?? DEFAULT_BOT_PREFERENCES;
  const acceptsPlane = preferences.allowPlaneIntake !== false;
  const limit = preferences.planeConcurrency ?? DEFAULT_PLANE_BOT_CONCURRENCY;
  const [editedLimit, setEditedLimit] = useState<string>();
  const limitHint = useId();
  const value = Number(editedLimit ?? limit);
  const valid = Number.isSafeInteger(value) && value > 0;
  function saveLimit() {
    if (!valid) return;
    if (value !== limit) change("preferences", { ...preferences, planeConcurrency: value });
    setEditedLimit(undefined);
  }
  return <div className="bot-settings-details bot-reception-settings">
    {!enabled && <p className="settings-hint">本机的 Bots 已停用，开启后才会应用这里的设置。</p>}
    <section className="bot-settings-card" aria-label="消息">
      <h4>消息</h4>
      <BotPreference label="接收消息" hint="关闭会暂停新消息、值守和主控操作，并从 @ 列表隐藏此 Bot。" checked={draft.enabled} disabled={disabled}
        onChange={(value) => change("enabled", value)} />
    </section>
    <section className="bot-settings-card" aria-label="猩球工单">
      <h4>猩球工单</h4>
      <BotPreference label="接收 猩球工单" hint={!supportsPlane ? "当前模型渠道不能接收 猩球工单，请选择可用的本机模型。" : draft.enabled ? "开启后，可在团队看板把新工单交给此 Bot。已接工单可继续处理。" : "恢复接收消息后，这项设置才会生效。"}
        checked={supportsPlane && acceptsPlane} disabled={disabled || !supportsPlane} onChange={(allowPlaneIntake) => change("preferences", { ...preferences, allowPlaneIntake })} />
      <label className="bot-preference">
        <span><strong>同时执行工单数</strong><small className={valid ? "settings-hint" : "form-error"} id={limitHint}>
          {valid ? "超过这个数量的新工单会排队，有空位时自动开始。" : "请输入大于 0 的整数。"}
        </small></span>
        <input className="field bot-plane-concurrency" type="number" min={1} step={1} aria-label="同时执行工单数" aria-describedby={limitHint}
          aria-invalid={!valid} disabled={disabled} value={editedLimit ?? limit} onChange={(event) => setEditedLimit(event.currentTarget.value)}
          onBlur={saveLimit} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); saveLimit(); } }} />
      </label>
      <BotAutoIntakeSettings link={link} draft={draft} state={state} disabled={disabled || !supportsPlane || !acceptsPlane || !draft.enabled}
        blocked={!supportsPlane || !acceptsPlane || !draft.enabled} change={change} />
    </section>
  </div>;
}

const splitWords = (text: string) => [...new Set(text.split(/[,，、;；\n]+/u).map((word) => word.trim()).filter(Boolean))];

function BotAutoIntakeSettings({ link, draft, state, disabled, blocked, change }: { link: HostLink; draft: BotInput; state: StateSnapshot; disabled: boolean; blocked: boolean; change: ChangeBotDraft }) {
  const preferences = draft.preferences ?? DEFAULT_BOT_PREFERENCES;
  const rules: BotAutoIntake = preferences.autoIntake ?? { enabled: false, projectIds: [], keywords: [], requesters: [] };
  const [status, setStatus] = useState<GorillaRobotStatus>();
  const [keywords, setKeywords] = useState<string>();
  const [requesters, setRequesters] = useState<string>();
  const workspace = state.workspaces.find((entry) => entry.id === draft.workspaceId && !entry.archivedAt);
  const hasProject = !!workspace && !isCommon(workspace);
  const off = disabled || !hasProject;
  // Only a usable switch needs the robot and its projects; a blocked one should not call Gorilla each time the tab opens.
  useEffect(() => {
    if (off) return;
    let live = true;
    void call(link, "GET /api/team-board/gorilla/status").then((value) => { if (live) setStatus(value); },
      () => { if (live) setStatus({ robot: null, projects: [], error: "读不到猩球连接状态。" }); });
    return () => { live = false; };
  }, [link, off]);
  const save = (next: Partial<BotAutoIntake>) => change("preferences", { ...preferences, autoIntake: { ...rules, ...next } });
  const saveWords = (field: "keywords" | "requesters", text: string | undefined, reset: (value: undefined) => void) => {
    if (text === undefined) return;
    const words = splitWords(text).slice(0, BOT_AUTO_INTAKE_LIMITS[field]).map((word) => word.slice(0, BOT_AUTO_INTAKE_LIMITS.length));
    if (words.join("\n") !== rules[field].join("\n")) save({ [field]: words });
    reset(undefined);
  };
  const hint = blocked ? "开启「接收 猩球工单」并保持接收消息后才能使用。"
    : !hasProject ? "请先在「运行配置」给此 Bot 选一个默认项目，自动接的单在那里开工。"
    : status && !status.robot ? "请先在「团队任务设置」连接猩球机器人钥匙。"
    : `猩球上派给 AMO 机器人、还在待办的工单，符合下面全部条件就自动交给此 Bot，在「${workspace!.name}」开工；最后的交付仍要你验收。`;
  const projects = status?.projects ?? [];
  // When the robot cannot be read, every saved project would look gone; unticking them then would lose the rules.
  const listed = !!status?.robot && !status.error;
  const missing = listed ? rules.projectIds.filter((id) => !projects.some((project) => project.id === id)) : [];
  const unlimited = !rules.projectIds.length && !rules.keywords.length && !rules.requesters.length;
  const wordField = (field: "keywords" | "requesters", label: string, placeholder: string, edited: string | undefined, setEdited: (value: string | undefined) => void) => {
    const words = edited === undefined ? [] : splitWords(edited);
    const over = words.length > BOT_AUTO_INTAKE_LIMITS[field] ? `最多 ${BOT_AUTO_INTAKE_LIMITS[field]} 项，多出的不会保存。`
      : words.some((word) => word.length > BOT_AUTO_INTAKE_LIMITS.length) ? `每项最多 ${BOT_AUTO_INTAKE_LIMITS.length} 个字，超出的部分不会保存。` : "";
    return <label className="bot-auto-intake-field">
      <span>{label}</span>
      <input className="field" aria-label={label} placeholder={placeholder} disabled={off} value={edited ?? rules[field].join("，")} aria-invalid={!!over}
        onChange={(event) => setEdited(event.currentTarget.value)} onBlur={() => saveWords(field, edited, setEdited)}
        onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); saveWords(field, edited, setEdited); } }} />
      {over && <small className="form-error" role="alert">{over}</small>}
    </label>;
  };
  return <div className="bot-auto-intake">
    <BotPreference label="自动接单" hint={hint} checked={rules.enabled && !off} disabled={off} onChange={(enabled) => save({ enabled })} />
    {rules.enabled && !off && <div className="bot-auto-intake-rules" aria-label="自动接单条件" role="group">
      <fieldset className="bot-auto-intake-projects">
        <legend>猩球项目<small className="settings-hint">都不选表示机器人能看到的全部项目。</small></legend>
        {!status ? <small className="settings-hint">正在读取项目…</small> : !projects.length && !missing.length
          ? <small className={status.error ? "form-error" : "settings-hint"}>{status.error || "机器人还看不到任何项目。"}</small>
          : <>{projects.map((project) => <label key={project.id} className="bot-auto-intake-project">
            <input type="checkbox" checked={rules.projectIds.includes(project.id)} disabled={off}
              onChange={(event) => save({ projectIds: event.currentTarget.checked ? [...rules.projectIds, project.id] : rules.projectIds.filter((id) => id !== project.id) })} />
            {project.name}
          </label>)}
          {missing.map((id) => <label key={id} className="bot-auto-intake-project" title="机器人现在看不到这个项目">
            <input type="checkbox" checked disabled={off} onChange={() => save({ projectIds: rules.projectIds.filter((entry) => entry !== id) })} />
            {id}（看不到了）
          </label>)}</>}
      </fieldset>
      {wordField("keywords", "标题关键词", "标题包含任一关键词才接，用逗号分隔；留空不限", keywords, setKeywords)}
      {wordField("requesters", "提单人", "提单人（验收人）的显示名是其中之一才接，用逗号分隔；留空不限", requesters, setRequesters)}
      {unlimited && <p className="bot-auto-intake-warning" role="note">三项都没填：机器人能看到的所有项目里，派给它的待办单都会自动交给此 Bot 开工。</p>}
    </div>}
  </div>;
}

function OverviewRow({ label, value, open }: { label: string; value: ReactNode; open(): void }) {
  return <button className="bot-settings-summary-row" type="button" onClick={open}><span>{label}</span><span>{value}<IconChevronRight /></span></button>;
}

export function BotSettingsOverview({ bot, draft, state, shared, chats, open }: {
  bot: StudioBot; draft: BotInput; state: StateSnapshot; shared?: BotSkillRef[]; chats: Session[]; open(tab: BotSettingsTab, file?: BotMemoryPage): void;
}) {
  const duty = useDuty();
  const jobs = duty?.items.filter((item) => item.action.kind === "bot" && item.action.botId === bot.id) ?? [];
  const preferences = draft.preferences ?? DEFAULT_BOT_PREFERENCES;
  const lastChat = chats.reduce((latest, chat) => Math.max(latest, Date.parse(chat.updatedAt)), 0);
  const inactive = lastChat && Date.now() - lastChat >= preferences.inactiveDays * 86_400_000;
  const profile = state.profiles.find((value) => value.id === draft.profileId);
  const workspace = state.workspaces.find((value) => value.id === draft.workspaceId);
  const schedule = (memory: boolean) => {
    const active = jobs.filter((item) => item.enabled && item.action.kind === "bot" && (item.action.job === "memory") === memory);
    return active.length === 1 ? scheduleText(active[0]!.schedule) : active.length > 1 ? `${active.length} 项已开启` : "未开启";
  };
  return <div className="bot-settings-summary">
    <section className="bot-settings-card"><h4>运行配置</h4>
      <OverviewRow label="模型" value={draft.model ?? profile?.label ?? "请选择模型"} open={() => open("runtime")} />
      <OverviewRow label="执行权限" value={permissionLabels[draft.permission ?? defaultBotPermission(profile?.runtime ?? "")] ?? "自定义权限"} open={() => open("runtime")} />
      <OverviewRow label="默认项目" value={workspace?.name ?? "公共目录"} open={() => open("runtime")} />
    </section>
    <section className="bot-settings-card bot-settings-memory-card"><h4>角色与记忆</h4>
      <OverviewRow label="角色职责" value={<code>SOUL.md</code>} open={() => open("memory", "purpose")} />
      <OverviewRow label="长期记忆" value={<code>MEMORY.md</code>} open={() => open("memory", "memory")} />
      <OverviewRow label="记忆文件夹" value={<code>memory/</code>} open={() => open("memory", "notes")} />
    </section>
    <section className="bot-settings-card"><h4>自动化</h4>
      <OverviewRow label="巡视" value={schedule(false)} open={() => open("automation")} />
      <OverviewRow label="记忆整理" value={schedule(true)} open={() => open("automation")} />
      <OverviewRow label="长期未活动" value={inactive ? `已超过 ${preferences.inactiveDays} 天` : `${preferences.inactiveDays} 天`} open={() => open("automation")} />
    </section>
    <section className="bot-settings-card"><h4>访问与技能</h4>
      <OverviewRow label="谁可以提问" value={preferences.allowPeerCollaboration ? "允许协作的本机 Bot" : preferences.allowGroupAsk ? "你及同群 Bot" : "自己"} open={() => open("access")} />
      <OverviewRow label="技能" value={`${shared?.length ?? 0} 项共有 · ${draft.skills?.length ?? 0} 项专用`} open={() => open("access")} />
      <OverviewRow label="连接器" value="Webhook" open={() => open("access")} />
    </section>
    <section className="bot-settings-card bot-settings-summary-wide"><h4>通知</h4>
      <OverviewRow label="需要授权、完成与失败" value={`${Object.values(preferences.notifications).filter(Boolean).length} 项已开启`} open={() => open("notifications")} />
    </section>
  </div>;
}

function WorkspaceSettingsRow({ label, icon, value, onOpen }: { label: string; icon: ReactNode; value?: string; onOpen(): void }) {
  return <button className="bot-workspace-settings-row" type="button" aria-label={label} aria-description={value} onClick={onOpen}>
    {icon}<span>{label}</span><small>{value}</small><IconChevronRight />
  </button>;
}

function WorkspaceShareIcon() {
  return <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
    <path d="m5.6 7.1 4.7-2.4M5.6 8.9l4.7 2.4" /><circle cx="4" cy="8" r="1.7" /><circle cx="12" cy="4" r="1.7" /><circle cx="12" cy="12" r="1.7" />
  </svg>;
}

export function BotWorkspaceSettingsOverview({ botId, link, draft, state, shared, disabled, canDelete, memorySupported, open, onConnectors, onShare, onDelete, change }: {
  botId: string; link: HostLink; draft: BotInput; state: StateSnapshot; shared?: readonly BotSkillRef[]; disabled: boolean; canDelete: boolean; memorySupported: boolean;
  open(tab: BotSettingsTab, file?: BotMemoryPage): void; onConnectors?(): void; onShare?(): void; onDelete(): void; change: ChangeBotDraft;
}) {
  const duty = useDuty();
  const [savingSchedule, setSavingSchedule] = useState(false);
  const [scheduleError, setScheduleError] = useState("");
  const profile = state.profiles.find((value) => value.id === draft.profileId);
  const workspace = state.workspaces.find((value) => value.id === draft.workspaceId);
  const preferences = draft.preferences ?? DEFAULT_BOT_PREFERENCES;
  const jobs = duty?.items.filter((item) => item.action.kind === "bot" && item.action.botId === botId) ?? [];
  const runtime = () => open("runtime");
  const automation = () => open("automation");
  const access = () => open("access");

  async function toggleSchedule(id: string, enabled: boolean) {
    setSavingSchedule(true);
    setScheduleError("");
    try { setDuty(await call(link, "PATCH /api/duty/items/:id", { id }, { enabled })); }
    catch (err) { setScheduleError(err instanceof Error ? err.message : String(err)); }
    finally { setSavingSchedule(false); }
  }

  function scheduleRow(kind: "patrol" | "memory", label: string, icon: ReactNode) {
    const items = jobs.filter((item) => item.action.kind === "bot" && (item.action.job === "memory") === (kind === "memory"));
    const supported = kind === "patrol" || memorySupported;
    const single = supported && items.length === 1 ? items[0] : undefined;
    const value = !supported ? "此渠道不支持" : !duty ? undefined : single ? scheduleText(single.schedule)
      : items.length ? `${items.filter((item) => item.enabled).length} 项已启用` : "未设置";
    return <div className="bot-workspace-settings-schedule">
      <WorkspaceSettingsRow label={label} icon={icon} value={value} onOpen={automation} />
      {single && <input type="checkbox" className="bot-setting-switch" role="switch" aria-label={`启用${label}`} checked={single.enabled}
        disabled={disabled || savingSchedule} onChange={(event) => void toggleSchedule(single.id, event.currentTarget.checked)} />}
    </div>;
  }

  return <div className="bot-workspace-settings-list">
    <div className="bot-workspace-settings-identity">
      <button type="button" aria-label="名称和头像" onClick={runtime}>
        <BotAvatar name={draft.name} avatar={draft.avatar} size={34} /><strong>{draft.name}</strong><IconEdit />
      </button>
      {onShare && <button type="button" className="bot-icon-button" aria-label="分享 Bot" title="分享 Bot" onClick={onShare}><WorkspaceShareIcon /></button>}
    </div>
    <section>
      <h4>智能体</h4>
      <div className="bot-workspace-settings-group">
        <WorkspaceSettingsRow label="模型" icon={<IconAgent />} value={draft.model ?? profile?.label ?? "请选择模型"} onOpen={runtime} />
        <WorkspaceSettingsRow label="权限" icon={<IconShield />} value={permissionLabels[draft.permission ?? defaultBotPermission(profile?.runtime ?? "")] ?? "自定义权限"} onOpen={runtime} />
        <WorkspaceSettingsRow label="电脑" icon={<IconEnvironment />} value="本地 Windows" onOpen={runtime} />
        <WorkspaceSettingsRow label="接收与接单" icon={<IconCheck />} value={draft.enabled ? "消息开启" : "消息暂停"} onOpen={() => open("reception")} />
        {workspace && <WorkspaceSettingsRow label="默认项目" icon={<IconPlan />} value={workspace.name} onOpen={runtime} />}
      </div>
    </section>
    <section>
      <h4>计划</h4>
      <div className="bot-workspace-settings-group">
        {scheduleRow("patrol", "巡视", <IconPlan />)}
        {scheduleRow("memory", "记忆整理", <IconClock />)}
      </div>
      {scheduleError && <p className="form-error" role="alert">{scheduleError}</p>}
    </section>
    <section>
      <h4>事项</h4>
      <div className="bot-workspace-settings-group">
        <label className="bot-workspace-settings-row"><IconClock /><span>多久算长期未活动</span><select className="field" value={preferences.inactiveDays} disabled={disabled}
          onChange={(event) => change("preferences", { ...preferences, inactiveDays: Number(event.currentTarget.value) as BotPreferences["inactiveDays"] })}>
          <option value={5}>5 天</option><option value={7}>7 天</option><option value={14}>14 天</option>
        </select></label>
      </div>
    </section>
    <section>
      <h4>角色与记忆</h4>
      <div className="bot-workspace-settings-group">
        <WorkspaceSettingsRow label="角色职责" icon={<IconThink />} value="SOUL.md" onOpen={() => open("memory", "purpose")} />
        <WorkspaceSettingsRow label="记忆" icon={<IconRead />} value="MEMORY.md" onOpen={() => open("memory", "memory")} />
      </div>
    </section>
    <section>
      <h4>访问权限</h4>
      <div className="bot-workspace-settings-group">
        <WorkspaceSettingsRow label="连接器" icon={<IconGlobe />} value="Webhook" onOpen={onConnectors ?? access} />
        <WorkspaceSettingsRow label="谁可以提问" icon={<IconPeople />} value={preferences.allowPeerCollaboration ? "允许协作的本机 Bot" : preferences.allowGroupAsk ? "你及同群 Bot" : "自己"} onOpen={access} />
        <WorkspaceSettingsRow label="技能" icon={<IconRead />} value={`${shared?.length ?? 0} 项共有 · ${draft.skills?.length ?? 0} 项专用`} onOpen={access} />
      </div>
    </section>
    {onShare && <div className="bot-workspace-settings-group"><WorkspaceSettingsRow label="分享" icon={<WorkspaceShareIcon />} value="导出职责文件" onOpen={onShare} /></div>}
    <section>
      <h4>通知</h4>
      <div className="bot-workspace-settings-group">
        {(Object.keys(notificationLabels) as Array<keyof BotPreferences["notifications"]>).map((kind) => <label key={kind} className="bot-workspace-settings-row">
          <span>{notificationLabels[kind]}</span><input className="bot-setting-switch" type="checkbox" role="switch" checked={preferences.notifications[kind]} disabled={disabled}
            onChange={(event) => change("preferences", { ...preferences, notifications: { ...preferences.notifications, [kind]: event.currentTarget.checked } })} />
        </label>)}
      </div>
    </section>
    <button className="link-btn bot-settings-delete bot-workspace-settings-delete" type="button" disabled={!canDelete} onClick={onDelete}><IconTrash />删除 Bot…</button>
  </div>;
}

export function BotNotificationSettings({ preferences, disabled, onChange }: {
  preferences: BotPreferences; disabled: boolean; onChange(value: BotPreferences): void;
}) {
  return <section className="bot-settings-card" aria-label="Bot 通知">
    <h4>Studio 内提醒</h4>
    {(Object.keys(notificationLabels) as Array<keyof BotPreferences["notifications"]>).map((kind) => <label key={kind} className="bot-settings-summary-row">
      <span>{notificationLabels[kind]}</span><input className="bot-setting-switch" type="checkbox" role="switch" disabled={disabled} checked={preferences.notifications[kind]}
        onChange={(event) => onChange({ ...preferences, notifications: { ...preferences.notifications, [kind]: event.target.checked } })} />
    </label>)}
  </section>;
}

export function BotAutomation({ bot, link, preferences, disabled, memorySupported, onChange, onManage }: {
  bot: StudioBot; link: HostLink; preferences: BotPreferences; disabled: boolean; memorySupported: boolean; onChange(value: BotPreferences): void; onManage(): void;
}) {
  const duty = useDuty();
  const [editingPatrol, editPatrol] = useState(false);
  const [editingTime, editTime] = useState<{ jobId: string; value: string }>();
  const [period, setPeriod] = useState("4");
  const [prompt, setPrompt] = useState("");
  const [pending, setPending] = useState<{ runningItemId?: string }>();
  const [error, setError] = useState("");
  const busy = !!pending;
  const jobs = duty?.items.filter((item) => item.action.kind === "bot" && item.action.botId === bot.id) ?? [];

  async function change(action: () => Promise<void>, runningItemId?: string) {
    setPending({ runningItemId });
    setError("");
    try { await action(); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setPending(undefined); }
  }

  async function runJob(item: DutyItem) {
    await change(async () => {
      const state = await call(link, "POST /api/duty/items/:id/run", { id: item.id });
      setDuty(state);
      if (item.action.kind !== "bot" || item.action.job !== "memory") return;
      const run = state.runs.find((entry) => entry.itemId === item.id);
      if (run?.endedAt) showToast({ key: item.id, text: `${run.ok ? "记忆整理完成。" : "记忆整理失败。"}${run.summary}`, error: run.ok === false });
    }, item.id);
  }

  function renderJob(item: DutyItem) {
    const latest = duty?.runs.find((run) => run.itemId === item.id && run.endedAt);
    const running = pending?.runningItemId === item.id || duty?.running.includes(item.id);
    const daily = item.action.kind === "bot" && item.action.job === "memory" && "daily" in item.schedule ? item.schedule.daily : undefined;
    return <div key={item.id}>
      <div className="bot-settings-scheduled">
        <div><strong>{item.title}</strong><small className="settings-hint">{scheduleText(item.schedule)}{latest && ` · ${latest.summary}`}</small></div>
        {daily && <button type="button" className="btn-ghost small" disabled={busy || disabled} onClick={() => editTime({ jobId: item.id, value: daily })}>修改时间</button>}
        <button type="button" className="btn-ghost small" disabled={busy || disabled || !bot.enabled || running}
          onClick={() => void runJob(item)}>{running ? "运行中…" : "运行一次"}</button>
        <input aria-label={`启用${item.title}`} className="bot-setting-switch" type="checkbox" role="switch" checked={item.enabled} disabled={busy || disabled}
          onChange={(event) => { const enabled = event.target.checked; void change(async () => setDuty(await call(link, "PATCH /api/duty/items/:id", { id: item.id }, { enabled }))); }} />
      </div>
      {editingTime?.jobId === item.id && <form className="bot-settings-schedule-form" onSubmit={(event) => {
        event.preventDefault();
        void change(async () => {
          setDuty(await call(link, "PATCH /api/duty/items/:id", { id: item.id }, { schedule: { daily: editingTime.value } }));
          editTime(undefined);
        });
      }}>
        <label className="bot-form-field">每天运行时间<input className="field" type="time" value={editingTime.value} onChange={(event) => editTime({ jobId: item.id, value: event.target.value })} /></label>
        <div className="settings-row">
          <button type="button" className="btn-ghost small" disabled={busy} onClick={() => editTime(undefined)}>取消</button>
          <button type="submit" className="btn-primary small" disabled={busy || disabled || !editingTime.value}>保存时间</button>
        </div>
      </form>}
    </div>;
  }

  return <div className="bot-settings-details">
    <div className="settings-row"><button className="btn-ghost small" type="button" onClick={onManage}>管理值守</button></div>
    {(["patrol", "memory"] as const).map((kind) => <section key={kind} className="bot-settings-card">
      <h4>{kind === "patrol" ? "巡视" : "记忆整理"}</h4>
      <p className="settings-hint">{kind === "patrol" ? "按计划在独立聊天里发送巡视指令。"
        : memorySupported ? "由 Bot 的 Codex 或 Claude 模型回顾近期直接聊天，将长期偏好、决定和纠正里体现的约定写入 MEMORY.md。"
        : "切换到 Codex 或 Claude 渠道后可整理记忆。"}</p>
      {(kind === "patrol" || memorySupported) && jobs.filter((item) => item.action.kind === "bot" && (item.action.job === "memory") === (kind === "memory")).map(renderJob)}
      {kind === "patrol" && (editingPatrol ? <div className="bot-settings-schedule-form">
        <label className="bot-form-field">巡视频率<select className="field" value={period} onChange={(event) => setPeriod(event.target.value)}><option value="4">每 4 小时</option><option value="8">每 8 小时</option><option value="24">每 24 小时</option></select></label>
        <label className="bot-form-field">巡视指令<textarea className="field" value={prompt} rows={3} maxLength={20_000} onChange={(event) => setPrompt(event.target.value)} /></label>
        <div className="settings-row">
          <button type="button" className="btn-ghost small" disabled={busy} onClick={() => editPatrol(false)}>取消</button>
          <button type="button" className="btn-primary small" disabled={busy || disabled || !prompt.trim()} onClick={() => void change(async () => {
            setDuty(await call(link, "POST /api/duty/items", {}, {
              title: `${bot.name} · 巡视`, enabled: true, schedule: { every: Number(period) * 3600 },
              action: { kind: "bot", botId: bot.id, prompt: prompt.trim() },
            }));
            editPatrol(false);
            setPrompt("");
          })}>保存计划</button>
        </div>
      </div> : <button className="link-btn bot-settings-add" type="button" disabled={disabled || busy || !duty} onClick={() => editPatrol(true)}><IconPlus />新建巡视</button>)}
    </section>)}
    <section className="bot-settings-card"><label className="bot-settings-summary-row"><span>多久算长期未活动</span><select className="field" value={preferences.inactiveDays} disabled={disabled}
      onChange={(event) => onChange({ ...preferences, inactiveDays: Number(event.target.value) as BotPreferences["inactiveDays"] })}>
      <option value={5}>5 天</option><option value={7}>7 天</option><option value={14}>14 天</option></select></label></section>
    {error && <p className="form-error" role="alert">{error}</p>}
  </div>;
}

export function BotMemoryFiles({ link, botId, active, file, select, purpose, memory, workspaces }: {
  link: HostLink; botId: string; active: boolean; file: BotMemoryPage; select(page: BotMemoryPage): void; purpose: ReactNode; memory: ReactNode;
  workspaces: StateSnapshot["workspaces"];
}) {
  const noteId = useId();
  const [files, setFiles] = useState<BotFiles>();
  const [projectNotes, setProjectNotes] = useState<BotProjectNote[]>();
  const [project, setProject] = useState<string>();
  const [note, setNote] = useState<string>();
  const [original, setOriginal] = useState<string | null>();
  const [content, setContent] = useState("");
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [revision, reload] = useState(0);
  const generated = !creating && note === "自动整理.md";

  useEffect(() => onHostEvent((event) => {
    if (event.type === "bot-files.changed" && event.botId === botId) reload((n) => n + 1);
  }), [botId]);

  useEffect(() => {
    if (!active) return;
    let live = true;
    void call(link, "GET /api/bots/:id/files", { id: botId }).then((result) => { if (live) { setFiles(result); setError(""); } },
      (err: unknown) => { if (live) setError(err instanceof Error ? err.message : String(err)); });
    void call(link, "GET /api/bots/:id/project-notes", { id: botId }).then((result) => { if (live) setProjectNotes(result); },
      (err: unknown) => { if (live) setError(err instanceof Error ? err.message : String(err)); });
    return () => { live = false; };
  }, [active, botId, link, revision]);

  async function perform(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try { await action(); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  }

  function selectNote(value: string) {
    select("notes");
    setCreating(false);
    setNote(value);
    setOriginal(undefined);
    void perform(async () => {
      const { text } = await call(link, "GET /api/bots/:id/notes/:name", { id: botId, name: value });
      setOriginal(text);
      setContent(text);
    });
  }

  function saveNote() {
    const fileName = creating ? name.trim() : note;
    if (!fileName || original === undefined) return;
    void perform(async () => {
      const result = await call(link, "PUT /api/bots/:id/notes/:name", { id: botId, name: fileName }, { text: content, expected: original });
      setFiles(result);
      setNote(fileName);
      setOriginal(content);
      setCreating(false);
    });
  }

  return <div className="bot-settings-details">
    <div>
      <div className="settings-row"><h4 className="settings-heading">Bot 资料目录</h4><button className="btn-ghost small" type="button" disabled={!files || busy}
        onClick={() => void perform(async () => { if (files) await revealInExplorer(link, { path: files.folder }); })}>打开资料目录</button></div>
      <p className="settings-hint">每个 Bot 保存自己的职责和长期记忆。任务仍在原项目或工作树运行。</p>
    </div>
    <div className="bot-settings-file-browser">
      <nav aria-label="Bot 资料文件">
        <button type="button" aria-pressed={file === "purpose"} onClick={() => select("purpose")}>SOUL.md</button>
        <button type="button" aria-pressed={file === "memory"} onClick={() => select("memory")}>MEMORY.md</button>
        <details open><summary>memory/</summary>
          {files?.notes.map((value) => <button key={value} type="button" disabled={busy} aria-pressed={file === "notes" && !creating && note === value} onClick={() => selectNote(value)}>{value}</button>)}
          <button type="button" disabled={!files || busy} aria-pressed={file === "notes" && creating} onClick={() => { select("notes"); setNote(undefined); setCreating(true); setName(""); setContent(""); setOriginal(null); }}>新建记忆文件</button>
        </details>
        <details open><summary>projects/ 工程笔记</summary>
          {projectNotes?.map((value) => <button key={value.workspaceId} type="button" disabled={busy} title={value.name ? `${value.name} · ${value.length} 字` : "这个工程已移除"}
            aria-pressed={file === "projects" && project === value.workspaceId} onClick={() => { select("projects"); setProject(value.workspaceId); }}>{value.name ?? "已移除的工程"}</button>)}
          <button type="button" disabled={!projectNotes || busy} aria-pressed={file === "projects" && !project} onClick={() => { select("projects"); setProject(undefined); }}>新建工程笔记</button>
        </details>
      </nav>
      <div className="bot-settings-file-body">
        <div hidden={file !== "purpose"}>{purpose}</div>
        <div hidden={file !== "memory"}>{memory}</div>
        {file === "notes" && (creating || note ? <>
          {creating ? <label className="bot-form-field">文件名<input className="field" value={name} placeholder="审查笔记.md" maxLength={78} onChange={(event) => setName(event.target.value)} /></label>
            : <label className="bot-settings-file-title" htmlFor={noteId}>{note}</label>}
          <textarea aria-label="记忆文件内容" id={noteId} className="field" value={content} readOnly={generated} disabled={busy || original === undefined} maxLength={32_000} onChange={(event) => setContent(event.target.value)} />
          {generated ? <p className="settings-hint">旧版整理记录。现在的整理结果写入 MEMORY.md。</p>
            : <div className="settings-row"><button type="button" className="btn-primary small" disabled={busy || original === undefined || (creating ? !name.trim() : content === original)} onClick={saveNote}>保存文件</button></div>}
        </> : <p className="settings-hint">选择一份记忆文件，或新建笔记。</p>)}
        {file === "projects" && projectNotes && <ProjectNoteEditor key={project ?? "new"} link={link} botId={botId} workspaceId={project} notes={projectNotes} workspaces={workspaces}
          revision={revision} onSaved={(notes, workspaceId) => { setProjectNotes(notes); setProject(workspaceId); }} />}
      </div>
    </div>
    {error && <p className="form-error" role="alert">{error}{!files && <button className="link-btn" type="button" onClick={() => reload((n) => n + 1)}>重试</button>}</p>}
  </div>;
}

const PROJECT_NOTE_MAX = 32_000;

/**
 * Bot 持卡 step 5c (2026-12-11): one of the Bot's 工程笔记 (`projects/<工程 id>.md`), or a new one for a project without
 * a note (`workspaceId` undefined). Saving sends the text it was opened with, so an append from an accepted delivery
 * in the meantime is refused instead of overwritten; untouched text follows such changes on its own.
 */
function ProjectNoteEditor({ link, botId, workspaceId, notes, workspaces, revision, onSaved }: {
  link: HostLink; botId: string; workspaceId?: string; notes: readonly BotProjectNote[]; workspaces: StateSnapshot["workspaces"]; revision: number;
  onSaved(notes: BotProjectNote[], workspaceId: string): void;
}) {
  const textId = useId();
  const [target, setTarget] = useState("");
  const [original, setOriginal] = useState<string | null | undefined>(workspaceId ? undefined : null);
  const [content, setContent] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const dirty = original !== undefined && content !== (original ?? "");
  const choices = workspaces.filter((workspace) => !notes.some((note) => note.workspaceId === workspace.id));
  const name = workspaceId ? notes.find((note) => note.workspaceId === workspaceId)?.name ?? "已移除的工程" : undefined;

  useEffect(() => {
    if (!workspaceId || dirty) return;
    let live = true;
    void call(link, "GET /api/bots/:id/project-notes/:workspaceId", { id: botId, workspaceId }).then(({ text }) => {
      if (live) { setOriginal(text); setContent(text); setError(""); }
    }, (err: unknown) => { if (live) setError(err instanceof Error ? err.message : String(err)); });
    return () => { live = false; };
    // Reloads on bot-files.changed (revision) only while the text is untouched.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [link, botId, workspaceId, revision]);

  function save() {
    const id = workspaceId ?? target;
    if (!id || original === undefined) return;
    setBusy(true);
    setError("");
    void call(link, "PUT /api/bots/:id/project-notes/:workspaceId", { id: botId, workspaceId: id }, { text: content, expected: original })
      .then((result) => { setOriginal(content); onSaved(result, id); showToast({ text: "已保存工程笔记" }); },
        (err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setBusy(false));
  }

  return <>
    {workspaceId ? <label className="bot-settings-file-title" htmlFor={textId}><span title={name}>{name}</span><code title={`projects/${workspaceId}.md`}>projects/{workspaceId}.md</code></label>
      : <label className="bot-form-field">工程<select className="field" value={target} onChange={(event) => setTarget(event.target.value)}>
        <option value="">选择工程</option>
        {choices.map((workspace) => <option key={workspace.id} value={workspace.id}>{workspace.name}</option>)}
      </select></label>}
    <textarea aria-label="工程笔记内容" id={textId} className="field" value={content} disabled={busy || original === undefined} maxLength={PROJECT_NOTE_MAX}
      placeholder={workspaceId ? undefined : "这个 Bot 在这个工程里要记住的事。持卡开工时只带卡所属工程的这一份。"} onChange={(event) => setContent(event.target.value)} />
    <p className="settings-hint">{content.length} / {PROJECT_NOTE_MAX} 字。交付验收后，「本工程」经验会追加到这里；满了的经验先放进 Bot 首页的「待确认经验」。</p>
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="settings-row"><button type="button" className="btn-primary small" disabled={busy || original === undefined || (workspaceId ? !dirty : !target || !content.trim())} onClick={save}>保存工程笔记</button></div>
  </>;
}
