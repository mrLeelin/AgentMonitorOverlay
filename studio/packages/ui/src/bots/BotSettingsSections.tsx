import { useWorkbenchEntry } from "../lib/features.js";
import { useAutomationAccess } from "./automationAccess.js";
import { desktopAccess } from "../modules/desktopAccess.js";
import { useSettings } from "../settings/useSettings.js";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { DEFAULT_BOT_PREFERENCES, DEFAULT_PLANE_BOT_CONCURRENCY, defaultBotPermission, type BotFiles, type BotInput, type BotProjectNote, type BotPreferences, type BotSkillRef, type DutyItem, type Session, type StateSnapshot, type StudioBot } from "@amo-studio/protocol";
import { IconChevronRight, IconPlus, IconTrash } from "../chat/icons.js";
import { Mark } from "../chat/pickers.js";
import { EffortSummary } from "../chat/EffortPicker.js";
import { activeModel, effortLabel, useProfileChoices } from "../lib/choices.js";
import { Activity, Bell, Bot, Brain, CalendarClock, Clock, Cpu, FileText, Folder, FolderOpen, Globe, History, KeyRound, Monitor, NotebookText, Pencil, Puzzle, Search, Share2, Radio, Power, MessageCircle, Inbox, Layers, ChevronRight, Settings2, ShieldCheck, Timer, Users } from "lucide-react";
import { setDuty, useDuty } from "../duty/duty.js";
import { call, type HostLink } from "../host/client.js";
import { openGorillaSettings } from "../platforms/gorilla/navigation.js";
import { onHostEvent } from "../host/events.js";
import { revealInExplorer } from "../lib/openin.js";
import { showError, showToast } from "../lib/toast.js";
import { scheduleText } from "../settings/DutyPage.js";
import { materialOptions, setLab, useLab } from "./labFlags.js";
import { readStored, writeStored } from "../lib/stored.js";
import { toyKey } from "./botToys.js";
import type { StationPage } from "./botSurface.js";
import { BotAvatar } from "./BotAvatar.js";
import { botCanSeeProject } from "@amo-studio/protocol";
import type { ChangeBotDraft } from "./BotProfileFields.js";

export const botSettingsTabs = [["overview", "概览"], ["runtime", "运行配置"], ["memory", "角色与记忆"], ["automation", "自动化"], ["access", "访问与技能"], ["notifications", "通知"], ["reception", "接收与接单"]] as const;
export type BotSettingsTab = typeof botSettingsTabs[number][0];
export type BotMemoryPage = "purpose" | "memory" | "notes" | "projects";

const notificationLabels = { approval: "需要授权", completed: "收到回复", failed: "回复失败" };
export const permissionLabels: Record<string, string> = {
  "read-only": "只读", plan: "只读", "workspace-write": "工作区可写", acceptEdits: "允许编辑",
  "full-access": "完全访问", "full-auto": "完全访问", bypassPermissions: "完全访问",
  ask: "询问审批", sandbox: "沙箱限制", default: "每次询问", auto: "帮我审批", "auto-review": "帮我审批", "on-request": "需要时询问",
};

function botPermissionSummary(draft: BotInput, runtime: string) {
  const permission = draft.permission ?? defaultBotPermission(runtime);
  const chat = runtime === "codex" && permission === "workspace-write" ? "标准开发" : permissionLabels[permission] ?? "自定义";
  if (runtime !== "codex") return chat;
  const rule = draft.assignmentPolicy;
  const work = rule?.mode === "project" ? (rule.workspaceIds.length ? "跟随项目" : "只读") :
    rule?.mode === "follow" ? "跟随聊天" : rule?.mode === "read-only" ? "只读" : rule?.mode === "workspace-write" ? "仅限工作目录" : "按原规则";
  return "接单" + work + " · 聊天" + chat;
}

export function BotPreference({ label, hint, checked, disabled, onChange }: { label: string; hint: string; checked: boolean; disabled: boolean; onChange(on: boolean): void }) {
  const hintId = useId();
  return <label className="bot-preference">
    <span><strong>{label}</strong><small className="settings-hint" id={hintId}>{hint}</small></span>
    <input className="bot-setting-switch" type="checkbox" role="switch" aria-label={label} aria-describedby={hintId} checked={checked} disabled={disabled}
      onChange={(event) => onChange(event.currentTarget.checked)} />
  </label>;
}

const receptionHints = {
  run: "开启后可聊天、值守、担任主控和接收新工单。关闭后保留原设置。",
  messages: "只控制 @、群聊和 Bot 提问。主聊天和值守不受影响。",
};

export function BotReceptionSettings({ only, draft, enabled, disabled, supportsPlane = true, change }: { draft: BotInput; enabled: boolean; disabled: boolean; supportsPlane?: boolean; only?: StationDetail; change: ChangeBotDraft }) {
  const orders = useWorkbenchEntry("orders");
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
    {(!only || only === "messages" || only === "run") && <section className="bot-settings-card" aria-label="消息">
      <h4>消息与运行</h4>
      {(!only || only === "messages") && <BotPreference label="接收 @、群聊和机器人提问" hint={receptionHints.messages} checked={preferences.receiveMessages !== false} disabled={disabled}
        onChange={(receiveMessages) => change("preferences", { ...preferences, receiveMessages })} />}
      {(!only || only === "run") && <BotPreference label="运行机器人" hint={receptionHints.run} checked={draft.enabled} disabled={disabled}
        onChange={(enabled) => change("enabled", enabled)} />}
    </section>}
    {orders && (!only || only === "orders" || only === "count") && <section className="bot-settings-card" aria-label="猩球工单">
      <h4>猩球工单</h4>
      {(!only || only === "orders") && <BotPreference label="接收 猩球工单" hint={!supportsPlane ? "当前模型渠道不能接收 猩球工单，请选择可用的本机模型。" : draft.enabled ? "允许团队看板分配新工单。关闭不影响已接工单。" : "恢复机器人后，这项设置才会生效。"}
        checked={supportsPlane && acceptsPlane} disabled={disabled || !supportsPlane} onChange={(allowPlaneIntake) => change("preferences", { ...preferences, allowPlaneIntake })} />}
      {(!only || only === "count") && <label className="bot-preference">
        <span><strong>同时执行工单数</strong><small className={valid ? "settings-hint" : "form-error"} id={limitHint}>
          {valid ? "超过这个数量的新工单会排队，有空位时自动开始。" : "请输入大于 0 的整数。"}
        </small></span>
        <input className="field bot-plane-concurrency" type="number" min={1} step={1} aria-label="同时执行工单数" aria-describedby={limitHint}
          aria-invalid={!valid} disabled={disabled} value={editedLimit ?? limit} onChange={(event) => setEditedLimit(event.currentTarget.value)}
          onBlur={saveLimit} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); saveLimit(); } }} />
      </label>}
      {!only && <div className="bot-preference">
        <span><strong>自动接单</strong><small className="settings-hint">由 Studio 统一分配工单。</small></span>
        <button className="btn-ghost small" type="button" disabled={disabled} onClick={() => openGorillaSettings({ section: "board", boardPage: "rules" })}>配置自动接单</button>
      </div>}
    </section>}
  </div>;
}

function OverviewRow({ label, value, open }: { label: string; value: ReactNode; open(): void }) {
  return <button className="bot-settings-summary-row" type="button" onClick={open}><span>{label}</span><span>{value}<IconChevronRight /></span></button>;
}

function workAccess(id: string, draft: BotInput, state: StateSnapshot) {
  const projects = state.workspaces.filter(w => botCanSeeProject({ id, preferences: draft.preferences }, w));
  return [`可见 ${projects.length} 个项目`, draft.preferences?.autonomousWork === false ? "自主工作关闭" : "自主工作开启"].join(" · ");
}

export function useModelSummary(link: HostLink, draft: BotInput, profile: StateSnapshot["profiles"][number] | undefined) {
  const { choices } = useProfileChoices(link, draft.profileId);
  const option = choices && activeModel(choices, { model: draft.model ?? undefined });
  const name = draft.model ?? option?.id ?? profile?.label ?? "请选择模型";
  const level = draft.effort ?? option?.defaultEffort ?? null;
  const showEffort = !!level || !!option?.efforts.length;
  const description = showEffort ? `${name} · 思考 ${level ? effortLabel(level) : "默认"}` : name;
  const content = <span className="bot-model-summary">
    <Mark profile={profile} small /><span>{name}</span>
    {showEffort ? <EffortSummary level={level} available={option?.efforts} isGpt={profile?.runtime === "codex"} /> : <small>{option ? "思考强度不支持" : "思考默认"}</small>}
  </span>;
  return { description, content };
}

export function BotSettingsOverview({ link, bot, draft, state, shared, chats, open }: {
  link: HostLink; bot: StudioBot; draft: BotInput; state: StateSnapshot; shared?: BotSkillRef[]; chats: Session[]; open(tab: BotSettingsTab, file?: BotMemoryPage): void;
}) {
  const chat = useWorkbenchEntry("chat");
  const duty = useDuty();
  const access = useAutomationAccess(link);
  const jobs = duty?.items.filter((item) => item.action.kind === "bot" && item.action.botId === bot.id) ?? [];
  const preferences = draft.preferences ?? DEFAULT_BOT_PREFERENCES;
  const lastChat = chats.reduce((latest, chat) => Math.max(latest, Date.parse(chat.updatedAt)), 0);
  const inactive = lastChat && Date.now() - lastChat >= preferences.inactiveDays * 86_400_000;
  const profile = state.profiles.find((value) => value.id === draft.profileId);
  const summary = useModelSummary(link, draft, profile);
  const workspace = state.workspaces.find((value) => value.id === draft.workspaceId);
  const schedule = (memory: boolean) => {
    if (!(memory ? access.memory : access.patrol)) return "插件不可用";
    const active = jobs.filter((item) => item.enabled && item.action.kind === "bot" && (item.action.job === "memory") === memory);
    return active.length === 1 ? scheduleText(active[0]!.schedule) : active.length > 1 ? `${active.length} 项已开启` : "未开启";
  };
  return <div className="bot-settings-summary">
    <section className="bot-settings-card"><h4>运行配置</h4>
      <OverviewRow label="模型" value={summary.content} open={() => open("runtime")} />
      <OverviewRow label="执行权限" value={botPermissionSummary(draft, profile?.runtime ?? "")} open={() => open("runtime")} />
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
      <OverviewRow label="工作范围与自主工作" value={workAccess(bot.id, draft, state)} open={() => open("access")} />
      <OverviewRow label="谁可以提问" value={preferences.allowPeerCollaboration !== false ? "允许协作的本机 Bot" : preferences.allowGroupAsk ? "你及同群 Bot" : "自己"} open={() => open("access")} />
      <OverviewRow label="技能" value={`${shared?.length ?? 0} 项共有 · ${draft.skills?.length ?? 0} 项专用`} open={() => open("access")} />
      {chat && <OverviewRow label="连接器" value="猩球办公" open={() => open("reception")} />}
    </section>
    <section className="bot-settings-card bot-settings-summary-wide"><h4>通知</h4>
      <OverviewRow label="需要授权、完成与失败" value={`${Object.values(preferences.notifications).filter(Boolean).length} 项已开启`} open={() => open("notifications")} />
    </section>
  </div>;
}

export const stationDetails = {
  identity: ["名称和头像", Pencil, "runtime"],
  model: ["模型", Bot, "runtime"],
  permission: ["权限", ShieldCheck, "runtime"],
  computer: ["电脑", Monitor, "runtime"],
  project: ["默认项目", Folder, "runtime"],
  patrol: ["巡视", CalendarClock, "automation"],
  tidy: ["记忆整理", History, "automation"],
  notify: ["工位通知", Bell, "notifications"],
  purpose: ["角色职责", FileText, "memory"],
  memory: ["记忆", NotebookText, "memory"],
  notes: ["记忆文件夹", FolderOpen, "memory"],
  skills: ["技能", Puzzle, "access"],
  scope: ["工作范围与自主工作", ShieldCheck, "access"],
  run: ["运行机器人", Power, "reception"],
  messages: ["接收 @、群聊和机器人提问", MessageCircle, "reception"],
  orders: ["接收猩球工单", Inbox, "reception"],
  count: ["同时执行工单数", Layers, "reception"],
  ask: ["谁可以提问", Users, "access"],
} as const;
export type StationDetail = keyof typeof stationDetails;

function MaterialOptions({ link }: { link: HostLink }) {
  const enabled = useLab();
  const { desktop } = desktopAccess(useSettings(link));
  return <details className="station-options">
    <summary>拖拽与取材</summary>
    <p className="settings-hint">本机所有机器人共用。{desktop ? "窗外取材会读取落点信息，贴图取景会截取附近画面。两项都开启后可用右键轮盘框选截图。" : "桌面助手插件不可用，已保留取材偏好。请在「设置 → 插件管理」中启用桌面助手。"}</p>
    <div className="lab-switches">
      {materialOptions.map(([id, name]) => <label key={id}>
        <input type="checkbox" disabled={!desktop && id >= 94 && id <= 98} checked={enabled(id)} onChange={e => { if (!setLab(id, e.target.checked)) showError("本机无法保存取材设置。"); }} />{name}
      </label>)}
      <label><input type="checkbox" defaultChecked={readStored(toyKey) !== "0"} onChange={e => writeStored(toyKey, e.target.checked ? "1" : "0")} />拖动动画与气泡</label>
    </div>
  </details>;
}

export type StationSurface = {
  page: StationPage;
  tabs: ReactNode;
  go(page: StationPage): void;
  content?(open: (key: StationDetail) => void, side: ReactNode, shared: readonly BotSkillRef[]): ReactNode;
  file?: string;
  online: boolean;
  access?: boolean;
  collected: number;
  team?: { status: string; chat: ReactNode };
};

function StationProfile({ botId, team, draft, model, modelSummary, enabled, open, online, count, disabled, change }: {
  botId: string; draft: BotInput; model: string; modelSummary: ReactNode; enabled: boolean; open(detail: StationDetail): void; team?: StationSurface["team"]; online: boolean; count: number;
  disabled: boolean; change: ChangeBotDraft;
}) {
  const status = !online ? "正在重新连接" : !enabled ? "本机机器人服务已停用" : draft.enabled ? "已启用" : "已暂停";
  function exportSummary() {
    const json = JSON.stringify({ 名称: draft.name, 模型: model, 专用技能数量: count }, null, 2);
    const url = URL.createObjectURL(new Blob([json], { type: "application/json" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = draft.name + "-工位摘要.json";
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 3000);
  }
  return <div className="station-profile">
    <span className="station-stars" aria-hidden="true" />
    <label className="station-power">
      <input type="checkbox" role="switch" className="bot-setting-switch" aria-label="运行当前机器人"
        checked={enabled && draft.enabled} disabled={disabled || !enabled || !online}
        title={draft.enabled ? "暂停当前机器人，保留原有设置" : "按原有设置恢复当前机器人"}
        onChange={event => change("enabled", event.currentTarget.checked)} />
      {status}
    </label>
    <div className="station-portrait">
      <BotAvatar botId={botId} name={draft.name} avatar={draft.avatar} size={60} />
      <strong role="heading" aria-level={2}>{draft.name}</strong>
      <p>{modelSummary}<span>·　本地 Windows</span></p>
    </div>
    <div className="station-profile-actions">
      {team?.chat}
      <button type="button" className="btn-ghost small" aria-label="名称和头像" title="名称和头像" onClick={() => open("identity")}><Pencil/></button>
      <button type="button" className="btn-ghost small" aria-label="导出摘要" title="导出摘要" onClick={exportSummary}><Share2/></button>
    </div>
  </div>;
}

export function BotWorkspaceSettingsOverview({ surface, supportsPlane, botId, link, draft, state, shared, disabled, canDelete, enabled, memorySupported, open, onConnectors, onShare, onDelete, change }: {
  surface: StationSurface; supportsPlane: boolean;
  botId: string; link: HostLink; draft: BotInput; state: StateSnapshot; shared?: readonly BotSkillRef[]; disabled: boolean; canDelete: boolean; memorySupported: boolean;
  enabled: boolean; open(detail: StationDetail): void; onConnectors?(): void; onShare?(): void; onDelete(): void; change: ChangeBotDraft;
}) {
  const ordersAvailable = useWorkbenchEntry("orders");
  const chat = useWorkbenchEntry("chat");
  const duty = useDuty();
  const access = useAutomationAccess(link);
  const [savingSchedule, setSavingSchedule] = useState(false);
  const [scheduleError, setScheduleError] = useState("");
  const profile = state.profiles.find((value) => value.id === draft.profileId);
  const workspace = state.workspaces.find((value) => value.id === draft.workspaceId);
  const preferences = draft.preferences ?? DEFAULT_BOT_PREFERENCES;
  const jobs = duty?.items.filter((item) => item.action.kind === "bot" && item.action.botId === botId) ?? [];
  const [query, setQuery] = useState("");
  const { page, tabs, go } = surface;
  const searchBox = useRef<HTMLInputElement>(null);
  const settings = !surface.access && (page === "设置" || page === "接收与接单");
  const collaboration = page === "协作概览";
  const search = settings ? query.trim().toLowerCase() : "";
  useEffect(() => {
    if (!settings) return;
    const focusSearch = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.ctrlKey || event.altKey || event.metaKey || event.defaultPrevented || event.isComposing) return;
      if ((event.target as Element)?.closest?.("input,textarea,select,[contenteditable=true]") || searchBox.current?.closest("[inert]")) return;
      event.preventDefault();
      searchBox.current?.focus();
    };
    window.addEventListener("keydown", focusSearch);
    return () => window.removeEventListener("keydown", focusSearch);
  }, [settings]);
  const model = draft.model ?? profile?.label ?? "请选择模型";
  const summary = useModelSummary(link, draft, profile);
  const active = enabled && draft.enabled;
  const visible = state.workspaces.filter(w => botCanSeeProject({ id: botId, preferences }, w));
  const skills = draft.skills?.filter(skill => !shared?.some(item => item.id === skill.id)) ?? [];
  const notificationCount = Object.values(preferences.notifications).filter(Boolean).length;
  const match = (...terms: string[]) => terms.join(" ").toLowerCase().includes(search);

  function row(key: StationDetail, value: string, aliases = "", toggle?: ReactNode) {
    const [label, Icon] = stationDetails[key];
    if (!match(label, value, aliases)) return null;
    return <div className="bot-workspace-settings-schedule" key={key}>
      <button className="bot-workspace-settings-row" type="button" aria-label={label} aria-description={value} aria-haspopup="dialog" onClick={() => open(key)}>
        <Icon aria-hidden="true"/><span>{key === "scope" ? "工作范围" : key === "permission" ? "执行权限" : key === "memory" ? "长期记忆" : label}</span><small title={value}>{key === "model" ? summary.content : value}</small><IconChevronRight />
      </button>
      {toggle}
      {collaboration && (key === "run" || key === "messages") && <small className="station-switch-hint">{receptionHints[key]}</small>}
    </div>;
  }

  async function toggleSchedule(id: string, enabled: boolean) {
    setSavingSchedule(true);
    setScheduleError("");
    try { setDuty(await call(link, "PATCH /api/duty/items/:id", { id }, { enabled })); }
    catch (err) { setScheduleError(err instanceof Error ? err.message : String(err)); }
    finally { setSavingSchedule(false); }
  }

  function scheduleRow(kind: "patrol" | "memory") {
    const items = jobs.filter((item) => item.action.kind === "bot" && (item.action.job === "memory") === (kind === "memory"));
    const supported = kind === "patrol" || memorySupported;
    const single = supported && items.length === 1 ? items[0] : undefined;
    const value = !access[kind] ? "插件不可用" : !supported ? "此渠道不支持" : !duty ? "读取中…" : single ? scheduleText(single.schedule)
      : items.length ? `${items.filter((item) => item.enabled).length} 项已启用` : "未设置";
    const key = kind === "patrol" ? "patrol" : "tidy";
    return row(key, value, "自动化 计划与提醒", single && <input type="checkbox" className="bot-setting-switch" role="switch"
      aria-label={`启用${stationDetails[key][0]}`} checked={single.enabled} disabled={disabled || savingSchedule || (!access[kind] && !single.enabled)}
      onChange={(event) => void toggleSchedule(single.id, event.currentTarget.checked)} />);
  }

  const ask = preferences.allowPeerCollaboration !== false ? "允许协作的本机 Bot" : preferences.allowGroupAsk ? "你及同群 Bot" : "仅自己";
  const receive = preferences.receiveMessages !== false;
  const intake = preferences.allowPlaneIntake !== false;
  const limit = preferences.planeConcurrency ?? DEFAULT_PLANE_BOT_CONCURRENCY;
  const toggle = (key: "run" | "messages" | "orders", checked: boolean, set: (next: boolean) => void) => row(key,
    key === "orders" && !supportsPlane ? "此渠道不支持" : checked ? "已开启" : "已关闭", key === "orders" ? "猩球工单 接单" : "消息与运行",
    <input type="checkbox" className="bot-setting-switch" role="switch" aria-label={key === "orders" ? "接收 猩球工单" : stationDetails[key][0]}
      disabled={disabled || (key === "orders" && !supportsPlane)} checked={key === "orders" ? supportsPlane && checked : checked} onChange={e => set(e.target.checked)} />);
  const inactivity = match("多久算长期未活动 事项 计划与提醒", preferences.inactiveDays + " 天") && <label key="inactive" className="bot-workspace-settings-row">
    <Timer aria-hidden="true"/><span>多久算长期未活动</span><select className="field" value={preferences.inactiveDays} disabled={disabled}
      onChange={(event) => change("preferences", { ...preferences, inactiveDays: Number(event.currentTarget.value) as BotPreferences["inactiveDays"] })}>
      <option value={5}>5 天</option><option value={7}>7 天</option><option value={14}>14 天</option>
    </select></label>;
  const autoWork = match("访问与协作 自主工作 跟进 直接开工 手动交办") && <div key="auto" className="bot-workspace-settings-schedule">
    <button type="button" className="bot-workspace-settings-row" aria-label="自主工作" aria-haspopup="dialog" onClick={() => open("scope")}>
      <Activity aria-hidden="true" /><span>自主工作</span><small>{preferences.autonomousWork === false ? "已暂停" : access.patrol ? "巡视与授权续办" : "授权续办"}</small><IconChevronRight />
    </button>
    <input type="checkbox" className="bot-setting-switch" role="switch" aria-label="启用自主工作" checked={preferences.autonomousWork !== false}
      disabled={disabled} onChange={e => change("preferences", { ...preferences, autonomousWork: e.currentTarget.checked })} />
  </div>;
  const connectors = chat && onConnectors && match("访问与协作 连接器 猩球办公") && <button key="connect" className="bot-workspace-settings-row" type="button" aria-label="连接器" onClick={onConnectors}>
    <Globe aria-hidden="true"/><span>连接器</span><small>猩球办公</small><IconChevronRight />
  </button>;
  const run = toggle("run", draft.enabled, next => change("enabled", next));
  const orders = ordersAvailable && toggle("orders", intake, next => change("preferences", { ...preferences, allowPlaneIntake: next }));
  const count = ordersAvailable && row("count", limit + " 单", "猩球工单 并发上限 接单");
  const patrol = scheduleRow("patrol");
  const cards = [
    { title: "运行环境", Icon: Cpu, rows: [
      row("model", summary.description, "运行环境 运行配置 渠道 思考强度 推理强度 Fast"),
      row("permission", botPermissionSummary(draft, profile?.runtime ?? ""), "运行环境 执行权限 接单 聊天 项目"),
      row("computer", "本地 Windows", "运行环境 运行位置"),
      row("project", workspace?.name ?? "公共目录", "运行环境 主控派工组"),
    ] },
    { title: "计划与提醒", Icon: Clock, rows: [
      patrol, scheduleRow("memory"),
      inactivity,
      row("notify", `${notificationCount} / ${Object.keys(notificationLabels).length} 项开启`, "计划与提醒 " + Object.values(notificationLabels).join(" ")),
    ] },
    { title: "角色与记忆", Icon: Brain, rows: [
      row("purpose", "SOUL.md", "角色与记忆"),
      row("memory", "MEMORY.md", "角色与记忆 长期记忆"),
      row("notes", "memory/", "角色与记忆 每日记录 工程笔记"),
      row("skills", `${shared?.length ?? "—"} 项共有 · ${skills.length} 项专用`, ["角色与记忆 星盘 星图", ...skills.map(s => s.name), ...(shared?.map(s => s.name) ?? [])].join(" ")),
    ] },
    { title: "访问与协作", Icon: KeyRound, rows: [
      row("scope", `${visible.length} 个可见项目`, "访问与协作 授权 " + visible.map(w => w.name).join(" ")),
      autoWork,
      connectors,
      row("ask", ask, "访问与协作 同群"),
    ] },
    { title: "消息与运行", Icon: Radio, rows: [
      run,
      toggle("messages", receive, next => change("preferences", { ...preferences, receiveMessages: next })),
    ] },
    { title: "猩球工单", Icon: Inbox, rows: [
      orders,
      count,
      ordersAvailable && match("猩球工单 自动接单") && <button key="rules" className="bot-workspace-settings-row" type="button"
        onClick={() => openGorillaSettings({ section: "board", boardPage: "rules" })}><Settings2/><span>自动接单</span><small>配置规则</small><IconChevronRight/></button>,
    ] },
  ];
  function card(index: number, title?: string, entries?: ReactNode[]) {
    const { title: name, Icon, rows } = cards[index]!;
    const body = entries ?? rows;
    if (!body.some(Boolean)) return null;
    return <section key={name} className="bot-workspace-settings-group" aria-label={title ?? name}>
      <h4><Icon aria-hidden="true"/>{title ?? name}</h4>{body}
    </section>;
  }
  const groups = (search ? [0,1,2,3,4,5] : collaboration ? [3,4] : page === "接收与接单" ? [4,5] : [0,1,2,3]).map(i => card(i));
  const showMaterials = (page === "设置" || search) && match("拖拽与取材 拖动动画与气泡", ...materialOptions.map(([, name]) => name));
  const side = page === "待办与任务" ? <>
    {card(3, "工作范围", [
      ...visible.map(w => <div key={w.id} className="bot-workspace-settings-row"><Folder/><span>{w.name}</span>{w.id === draft.workspaceId && <small>默认项目</small>}</div>),
      !visible.length && <p key="empty" className="settings-hint">还没有可见项目。</p>,
      <button key="scope" type="button" className="link-btn" onClick={() => open("scope")}>调整范围</button>,
    ])}
    {card(1, "自动工作", [autoWork, patrol, scheduleRow("memory")])}
  </> : page === "团队工单" ? card(5, "接单配置", [orders, count, connectors]) : null;
  return <div className="bot-workspace-settings-list">
    <StationProfile botId={botId} team={surface.team} draft={draft} model={model} modelSummary={summary.content} open={open} enabled={enabled} online={surface.online} count={skills.length}
      disabled={disabled} change={change}/>
    {(tabs || page !== "概览") && <div className="station-subnav">
      {tabs}
      {settings && <label className="orbit-search"><Search size={16}/><input ref={searchBox} type="search" aria-label="搜索机器人配置" placeholder="搜索全部设置" value={query} onChange={e => setQuery(e.currentTarget.value)} /><kbd>/</kbd></label>}
      {collaboration && <button className="link-btn" type="button" onClick={() => go("设置")}>全部设置 <ChevronRight size={16}/></button>}
    </div>}
    {scheduleError && <p className="form-error" role="alert">{scheduleError}</p>}
    {collaboration && <div className="station-stats">
      <button type="button" onClick={() => open("ask")}>提问范围<b>{ask}</b>{!active ? "机器人已暂停" : receive ? "接收消息已开启" : "接收消息已关闭"}</button>
      {ordersAvailable && <button type="button" onClick={() => go("接收与接单")}>猩球工单<b>{!supportsPlane ? "渠道不支持" : !active ? "机器人已暂停" : intake ? "允许接单" : "不接单"}</b>并发上限 {limit} 单</button>}
    </div>}
    {(settings || collaboration) && <div className="station-config-grid">{groups}</div>}
    {settings && !groups.some(Boolean) && !showMaterials && <p className="settings-hint">未找到匹配的配置。<button type="button" className="link-btn" onClick={() => setQuery("")}>清空搜索</button></p>}
    {settings && showMaterials && <MaterialOptions link={link} />}
    {settings && page === "设置" && !search && <div className="station-extra">
      {onShare && <button className="link-btn" type="button" aria-label="分享 Bot" onClick={onShare}><Share2 size={15}/>分享机器人</button>}
      <button className="link-btn bot-settings-delete bot-workspace-settings-delete" type="button" disabled={!canDelete} onClick={onDelete}><IconTrash/>删除 Bot…</button>
    </div>}
    {surface.content?.(open, side, shared ?? [])}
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

export function BotAutomation({ bot, link, preferences, disabled, memorySupported, onChange, onManage, only }: {
  only?: "patrol" | "memory";
  bot: StudioBot; link: HostLink; preferences: BotPreferences; disabled: boolean; memorySupported: boolean; onChange(value: BotPreferences): void; onManage(): void;
}) {
  const duty = useDuty();
  const access = useAutomationAccess(link);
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
    const paused = !!access.pauseReason(item);
    const latest = duty?.runs.find((run) => run.itemId === item.id && run.endedAt);
    const running = pending?.runningItemId === item.id || duty?.running.includes(item.id);
    const daily = item.action.kind === "bot" && item.action.job === "memory" && "daily" in item.schedule ? item.schedule.daily : undefined;
    return <div key={item.id}>
      <div className="bot-settings-scheduled">
        <div><strong>{item.title}</strong><small className="settings-hint">{scheduleText(item.schedule)}{latest && ` · ${latest.summary}`}</small></div>
        {daily && <button type="button" className="btn-ghost small" disabled={busy || disabled} onClick={() => editTime({ jobId: item.id, value: daily })}>修改时间</button>}
        <button type="button" className="btn-ghost small" disabled={paused || busy || disabled || !bot.enabled || running}
          onClick={() => void runJob(item)}>{running ? "运行中…" : "运行一次"}</button>
        <input aria-label={`启用${item.title}`} className="bot-setting-switch" type="checkbox" role="switch" checked={item.enabled} disabled={busy || disabled || (paused && !item.enabled)}
          onChange={(event) => { const enabled = event.target.checked; void change(async () => setDuty(await call(link, "PATCH /api/duty/items/:id", { id: item.id }, { enabled }))); }} />
      </div>
      {editingTime?.jobId === item.id && <form className="bot-settings-schedule-form" onSubmit={(event) => {
        event.preventDefault();
        void change(async () => {
          setDuty(await call(link, "PATCH /api/duty/items/:id", { id: item.id }, { schedule: { daily: editingTime.value } }));
          editTime(undefined);
        });
      }}>
        <label className="bot-form-field">每天运行时间<input className="field" type="time" data-unsaved={editingTime.value !== daily || undefined} value={editingTime.value} onChange={(event) => editTime({ jobId: item.id, value: event.target.value })} /></label>
        <div className="settings-row">
          <button type="button" className="btn-ghost small" disabled={busy} onClick={() => editTime(undefined)}>取消</button>
          <button type="submit" className="btn-primary small" disabled={busy || disabled || !editingTime.value}>保存时间</button>
        </div>
      </form>}
    </div>;
  }

  return <div className="bot-settings-details">
    <div className="settings-row"><button className="btn-ghost small" type="button" onClick={onManage}>管理值守</button></div>
    {(["patrol", "memory"] as const).filter(kind => !only || only === kind).map((kind) => <section key={kind} className="bot-settings-card">
      <h4>{kind === "patrol" ? "巡视" : "记忆整理"}</h4>
      <p className="settings-hint">{!access[kind] ? `已暂停执行，保留原计划。请在「设置 → 插件管理」中检查${kind === "patrol" ? "机器人自动化" : "智能记忆"}。`
        : kind === "patrol" ? "按计划在独立聊天里发送巡视指令。"
        : memorySupported ? "由 Bot 的 Codex 或 Claude 模型回顾近期直接聊天，将长期偏好、决定和纠正里体现的约定写入 MEMORY.md。"
        : "切换到 Codex 或 Claude 渠道后可整理记忆。"}</p>
      {(kind === "patrol" || memorySupported) && jobs.filter((item) => item.action.kind === "bot" && (item.action.job === "memory") === (kind === "memory")).map(renderJob)}
      {kind === "patrol" && (editingPatrol ? <div className="bot-settings-schedule-form">
        <label className="bot-form-field">巡视频率<select className="field" value={period} onChange={(event) => setPeriod(event.target.value)}><option value="4">每 4 小时</option><option value="8">每 8 小时</option><option value="24">每 24 小时</option></select></label>
        <label className="bot-form-field">巡视指令<textarea className="field" data-unsaved={!!prompt || period !== "4" || undefined} value={prompt} rows={3} maxLength={20_000} onChange={(event) => setPrompt(event.target.value)} /></label>
        <div className="settings-row">
          <button type="button" className="btn-ghost small" disabled={busy} onClick={() => editPatrol(false)}>取消</button>
          <button type="button" className="btn-primary small" disabled={!access.patrol || busy || disabled || !prompt.trim()} onClick={() => void change(async () => {
            setDuty(await call(link, "POST /api/duty/items", {}, {
              title: `${bot.name} · 巡视`, enabled: true, schedule: { every: Number(period) * 3600 },
              action: { kind: "bot", botId: bot.id, prompt: prompt.trim() },
            }));
            editPatrol(false);
            setPrompt("");
          })}>保存计划</button>
        </div>
      </div> : <button className="link-btn bot-settings-add" type="button" disabled={!access.patrol || disabled || busy || !duty} onClick={() => editPatrol(true)}><IconPlus />新建巡视</button>)}
    </section>)}
    {!only && <section className="bot-settings-card"><label className="bot-settings-summary-row"><span>多久算长期未活动</span><select className="field" value={preferences.inactiveDays} disabled={disabled}
      onChange={(event) => onChange({ ...preferences, inactiveDays: Number(event.target.value) as BotPreferences["inactiveDays"] })}>
      <option value={5}>5 天</option><option value={7}>7 天</option><option value={14}>14 天</option></select></label></section>}
    {error && <p className="form-error" role="alert">{error}</p>}
  </div>;
}

export function BotMemoryFiles({ collection, initialPath, link, botId, active, file, select, purpose, memory, workspaces }: {
  collection?: ReactNode; initialPath?: string; link: HostLink; botId: string; active: boolean; file: BotMemoryPage; select(page: BotMemoryPage): void; purpose: ReactNode; memory: ReactNode;
  workspaces: StateSnapshot["workspaces"];
}) {
  const noteId = useId();
  const [filter, setFilter] = useState("");
  const matches = (name: string) => name.toLowerCase().includes(filter.trim().toLowerCase());
  const [files, setFiles] = useState<BotFiles>();
  const [projectNotes, setProjectNotes] = useState<BotProjectNote[]>();
  const [project, setProject] = useState<string | undefined>(initialPath?.startsWith("projects/") ? initialPath.slice(9,-3) : undefined);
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

  useEffect(() => {
    if (active && initialPath?.startsWith("memory/")) selectNote(initialPath.slice(7));
  }, [initialPath, active]);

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
    <div className="bot-settings-file-browser" data-unsaved={(creating ? !!(name || content) : original != null && original !== content) || undefined}>
      <nav aria-label="Bot 资料文件">
        <input type="search" className="field" placeholder="搜索记忆文件" aria-label="搜索记忆文件" value={filter} onChange={e => setFilter(e.target.value)} />
        <button type="button" hidden={!matches("角色职责 SOUL.md")} aria-pressed={file === "purpose"} onClick={() => select("purpose")}>SOUL.md</button>
        <button type="button" hidden={!matches("长期记忆 MEMORY.md")} aria-pressed={file === "memory"} onClick={() => select("memory")}>MEMORY.md</button>
        <details open><summary>memory/</summary>
          {files?.notes.filter(matches).map((value) => <button key={value} type="button" disabled={busy} aria-pressed={file === "notes" && !creating && note === value} onClick={() => selectNote(value)}>{value}</button>)}
          <button type="button" disabled={!files || busy} aria-pressed={file === "notes" && creating} onClick={() => { select("notes"); setNote(undefined); setCreating(true); setName(""); setContent(""); setOriginal(null); }}>新建记忆文件</button>
        </details>
        <details open><summary>projects/ 工程笔记</summary>
          {projectNotes?.filter(note => matches(note.name ?? note.workspaceId)).map((value) => <button key={value.workspaceId} type="button" disabled={busy} title={value.name ? `${value.name} · ${value.length} 字` : "这个工程已移除"}
            aria-pressed={file === "projects" && project === value.workspaceId} onClick={() => { select("projects"); setProject(value.workspaceId); }}>{value.name ?? "已移除的工程"}</button>)}
          <button type="button" disabled={!projectNotes || busy} aria-pressed={file === "projects" && !project} onClick={() => { select("projects"); setProject(undefined); }}>新建工程笔记</button>
        </details>
        {collection}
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
    <textarea aria-label="工程笔记内容" data-unsaved={dirty || undefined} id={textId} className="field" value={content} disabled={busy || original === undefined} maxLength={PROJECT_NOTE_MAX}
      placeholder={workspaceId ? undefined : "机器人在这个工程里要记住的事。仅用于这个工程的任务。"} onChange={(event) => setContent(event.target.value)} />
    <p className="settings-hint">{content.length} / {PROJECT_NOTE_MAX} 字。交付验收后，「本工程」经验会追加到这里；满了的经验先放进 Bot 首页的「待确认经验」。</p>
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="settings-row"><button type="button" className="btn-primary small" disabled={busy || original === undefined || (workspaceId ? !dirty : !target || !content.trim())} onClick={save}>保存工程笔记</button></div>
  </>;
}
