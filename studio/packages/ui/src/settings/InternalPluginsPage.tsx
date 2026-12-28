import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import type { InternalPluginChange, InternalPluginStatus } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { ConfirmDialog } from "../lib/ConfirmDialog.js";
import { settingsPageForPlugin, type InternalPluginPage } from "../modules/internalPlugins.js";
import { SettingField, SettingIconBadge, SettingSwitch, type SettingIconTone } from "./SettingField.js";
import { pluginActions } from "./pluginActions.js";

const STATES: Record<InternalPluginStatus["state"], { label: string; tone?: string }> = {
  uninstalled: { label: "未安装" },
  disabled: { label: "已停用" },
  ready: { label: "已启用", tone: "brand" },
  running: { label: "运行中", tone: "ok" },
  faulted: { label: "故障", tone: "bad" },
};

const PREFERENCES = [
  { permission: "session.usage", key: "sessionTool", label: "本会话用量工具", hint: "仅查询当前会话。开启后在下次加载工具时生效，已打开的 Claude 会话可能需要重新连接。关闭后立即停止授权。" },
  { permission: "usage.events", key: "autoRefresh", label: "统计页自动刷新", hint: "打开统计页时，收到用量更新通知后重新统计当前范围。" },
] as const;

const PERMISSIONS: Readonly<Record<string, string>> = {
  "usage.read": "读取统计所需的用量和渠道信息",
  "delivery.read": "按项目、机器人和模型汇总交付验收记录",
  "automation.patrol": "整理已授权项目的巡视线索，允许机器人提交建议",
  "automation.checks": "检查交付、截图、失败和并行修改，汇总每日提醒",
  "memory.organize": "从筛选后的专题消息和机器人记录中提取记忆与经验",
  "remote.control": "判断设备连接条件和远程操作所需权限，配对密钥由工作台保管",
  "desktop.assistant": "根据操作和截图授权决定取景方式、等待时间和媒体大小上限",
  "office.layout": "根据机器人与群组的临时编号分配主工位",
  "session.usage": "仅读取当前会话用量",
  "usage.events": "接收用量变更通知",
  "unity.verify": "运行 Unity 验收",
  "gorilla.board": "读取看板数据，选择聊天请求协议。登录凭据和看板钥匙由工作台保管",
  "orders.manage": "访问团队看板并管理工单",
  "chat.messaging": "接收、确认和发送机器人聊天消息",
};

type FilterKey = "all" | "running" | "ready" | "inactive";
export type PluginListState = { filter: FilterKey; query: string };

const PLUGIN_VISUALS: Readonly<Record<string, { tone: SettingIconTone; group: string; icon: ReactNode }>> = {
  usage: {
    tone: "green",
    group: "本机工具",
    icon: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><path d="M3 3v18h18" /><rect x="7" y="10" width="3" height="7" rx="1" /><rect x="12" y="6" width="3" height="11" rx="1" /><rect x="17" y="13" width="3" height="4" rx="1" /></svg>,
  },
  automation: {
    tone: "purple", group: "本机工具",
    icon: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="7" width="18" height="13" rx="4"/><path d="M12 7V3H9M8 12v2m8-2v2M1 12v3m22-3v3"/></svg>,
  },
  memory: {
    tone: "amber", group: "本机工具",
    icon: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><path d="M5 18V5a2 2 0 0 1 2-2h12v18H7a2 2 0 0 1 0-4h12M10 3v8l2.5-2 2.5 2V3"/></svg>,
  },
  remote: {
    tone: "cyan", group: "本机工具",
    icon: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="14" y="8" width="8" height="14" rx="2"/><path d="M18 5V4a1 1 0 0 0-1-1H3a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h8M8 15v4H5m3 0h3m7 0h.01"/></svg>,
  },
  desktop: {
    tone: "green", group: "本机工具",
    icon: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="2" y="3" width="20" height="15" rx="2"/><path d="M12 18v3m-4 0h8M6 11h2l3-5 2 9 3-5h2"/></svg>,
  },
  "robot-office": {
    tone: "cyan", group: "本机工具",
    icon: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M3 21h18M5 21V4a1 1 0 0 1 1-1h9v18m0-13h4v13M9 7h2m-2 4h2M9 21v-5h2v5"/></svg>,
  },
  unity: {
    tone: "cyan",
    group: "本机工具",
    icon: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z" /><path d="m3.3 7 8.7 5 8.7-5" /><path d="M12 22V12" /></svg>,
  },
  gorilla: {
    tone: "amber",
    group: "猩球协作",
    icon: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" /><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" /></svg>,
  },
  orders: {
    tone: "purple",
    group: "猩球协作",
    icon: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><rect width="8" height="4" x="8" y="2" rx="1" ry="1" /><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" /><path d="m9 14 2 2 4-4" /></svg>,
  },
  chat: {
    tone: "cyan",
    group: "猩球协作",
    icon: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" /><path d="M8 10h.01" /><path d="M12 10h.01" /><path d="M16 10h.01" /></svg>,
  },
};

const DEFAULT_VISUAL: { tone: SettingIconTone; group: string; icon: ReactNode } = {
  tone: "neutral",
  group: "内部插件",
  icon: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><rect width="16" height="16" x="4" y="4" rx="2" /><rect width="6" height="6" x="9" y="9" rx="1" /><path d="M15 2v2M15 20v2M2 15h2M2 9h2M20 15h2M20 9h2M9 2v2M9 20v2" /></svg>,
};

const ICON_CPU = <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><rect width="16" height="16" x="4" y="4" rx="2" /><rect width="6" height="6" x="9" y="9" rx="1" /><path d="M15 2v2M15 20v2M2 15h2M2 9h2M20 15h2M20 9h2M9 2v2M9 20v2" /></svg>;
const ICON_PULSE = <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><path d="M22 12h-4l-3 9L9 3l-3 9H2" /></svg>;
const ICON_CHECK = <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="9" /><path d="m9 12 2 2 4-4" /></svg>;
const ICON_SHIELD = <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10" /></svg>;
const ICON_SEARCH = <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><circle cx="11" cy="11" r="8" /><path d="m21 21-4.3-4.3" /></svg>;
const ICON_SLIDERS = <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round"><line x1="4" x2="4" y1="21" y2="14" /><line x1="4" x2="4" y1="10" y2="3" /><line x1="12" x2="12" y1="21" y2="12" /><line x1="12" x2="12" y1="8" y2="3" /><line x1="20" x2="20" y1="21" y2="16" /><line x1="20" x2="20" y1="12" y2="3" /><line x1="2" x2="6" y1="14" y2="14" /><line x1="10" x2="14" y1="8" y2="8" /><line x1="18" x2="22" y1="16" y2="16" /></svg>;
const ICON_CLOSE = <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M18 6 6 18M6 6l12 12" /></svg>;
const ICON_LINK = <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><path d="M9 17H7A5 5 0 0 1 7 7h2" /><path d="M15 7h2a5 5 0 1 1 0 10h-2" /><line x1="8" x2="16" y1="12" y2="12" /></svg>;

export function InternalPluginsPage({ link, plugins, onOpenPage, initialDrawerId = null, initialList }: {
  link: HostLink;
  plugins: readonly InternalPluginStatus[];
  onOpenPage(page: InternalPluginPage, list: PluginListState): void;
  initialList?: PluginListState;
  /** Optional initial plugin id to open in the detail drawer (used by tests). */
  initialDrawerId?: string | null;
}) {
  const [filter, setFilter] = useState<FilterKey>(initialList?.filter ?? "all");
  const [query, setQuery] = useState(initialList?.query ?? "");
  const openPage = (page: InternalPluginPage) => onOpenPage(page, { filter, query });
  const [drawerId, setDrawerId] = useState<string | null>(initialDrawerId);
  const [busyById, setBusyById] = useState<Record<string, boolean>>({});
  const [errorById, setErrorById] = useState<Record<string, string | null>>({});
  const [confirm, setConfirm] = useState<{ id: string; action: "disable" | "uninstall" } | null>(null);
  const inFlight = useRef<Record<string, boolean>>({});

  const summary = useMemo(() => {
    let running = 0, ready = 0, faulted = 0, inactive = 0;
    for (const plugin of plugins) {
      if (plugin.state === "running") running++;
      else if (plugin.state === "ready") ready++;
      else if (plugin.state === "faulted") { faulted++; inactive++; }
      else inactive++;
    }
    return { total: plugins.length, running, ready, faulted, inactive };
  }, [plugins]);

  const filtered = useMemo(() => {
    const term = query.trim().toLowerCase();
    return plugins.filter(plugin => {
      if (filter === "running" && plugin.state !== "running") return false;
      if (filter === "ready" && plugin.state !== "ready") return false;
      if (filter === "inactive" && plugin.state !== "disabled" && plugin.state !== "uninstalled" && plugin.state !== "faulted") return false;
      if (!term) return true;
      const permText = plugin.permissions.map(p => PERMISSIONS[p] ?? p).join(" ");
      return `${plugin.name} ${plugin.id} ${plugin.description} ${permText}`.toLowerCase().includes(term);
    });
  }, [plugins, filter, query]);

  const drawerPlugin = drawerId ? plugins.find(p => p.id === drawerId) ?? null : null;
  const confirmPlugin = confirm && plugins.find(p => p.id === confirm.id);
  const confirmAllowed = confirm && confirmPlugin?.installed && (confirm.action === "uninstall" || confirmPlugin.enabled) &&
    !pluginActions(confirmPlugin, plugins).blockers[confirm.action];
  const verb = confirm?.action === "disable" ? "停用" : "卸载";

  useEffect(() => {
    if (confirm && !confirmAllowed) setConfirm(null);
  }, [confirm, confirmAllowed]);

  useEffect(() => {
    if (!drawerPlugin || confirm) return;
    // Close the slide-over drawer first on Escape so SettingsDialog stays open.
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        setDrawerId(null);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [drawerPlugin, confirm]);

  async function runChange(plugin: InternalPluginStatus, body: InternalPluginChange) {
    const { blockers } = pluginActions(plugin, plugins);
    if (inFlight.current[plugin.id] || blockers[body.action]) return;
    inFlight.current[plugin.id] = true;
    setBusyById(prev => ({ ...prev, [plugin.id]: true }));
    setErrorById(prev => ({ ...prev, [plugin.id]: null }));
    try {
      // settings.updated also updates the sidebar and other settings windows.
      await call(link, "PUT /api/internal-plugins/:id", { id: plugin.id }, body);
      setConfirm(curr => curr?.id === plugin.id ? null : curr);
    } catch (err) {
      setErrorById(prev => ({ ...prev, [plugin.id]: err instanceof Error ? err.message : String(err) }));
    } finally {
      inFlight.current[plugin.id] = false;
      setBusyById(prev => ({ ...prev, [plugin.id]: false }));
    }
  }

  function requestChange(plugin: InternalPluginStatus, body: InternalPluginChange) {
    if (body.action !== "uninstall" && !(body.action === "disable" && plugin.id === "desktop")) {
      void runChange(plugin, body);
      return;
    }
    setErrorById(prev => ({ ...prev, [plugin.id]: null }));
    setConfirm({ id: plugin.id, action: body.action });
  }

  return (
    <div className="internal-plugins ip-bento" data-testid="internal-plugins-page">
      {plugins.length > 0 && (
        <>
          <div className="ip-kpi-grid" role="group" aria-label="内部插件运行概览" data-testid="internal-plugins-kpi">
            <button type="button" className={`settings-kpi-card is-interactive${filter === "all" ? " is-selected" : ""}`} aria-pressed={filter === "all"} onClick={() => setFilter("all")}>
              <SettingIconBadge icon={ICON_CPU} tone="cyan" size="lg" />
              <span className="settings-kpi-body">
                <span className="settings-kpi-value-row"><span className="settings-kpi-value">{summary.total}</span><span className="settings-kpi-unit">个</span></span>
                <span className="settings-kpi-label">内置插件总数</span>
              </span>
            </button>
            <button type="button" className={`settings-kpi-card is-interactive${filter === "running" ? " is-selected" : ""}`} aria-pressed={filter === "running"} onClick={() => setFilter(filter === "running" ? "all" : "running")}>
              <SettingIconBadge icon={ICON_PULSE} tone="green" size="lg" />
              <span className="settings-kpi-body">
                <span className="settings-kpi-value-row"><span className="settings-kpi-value">{summary.running}</span><span className="settings-kpi-unit">个</span></span>
                <span className="settings-kpi-label">运行中进程</span>
              </span>
            </button>
            <button type="button" className={`settings-kpi-card is-interactive${filter === "ready" ? " is-selected" : ""}`} aria-pressed={filter === "ready"} onClick={() => setFilter(filter === "ready" ? "all" : "ready")}>
              <SettingIconBadge icon={ICON_CHECK} tone="purple" size="lg" />
              <span className="settings-kpi-body">
                <span className="settings-kpi-value-row"><span className="settings-kpi-value">{summary.ready}</span><span className="settings-kpi-unit">个</span></span>
                <span className="settings-kpi-label">已启用待命</span>
              </span>
            </button>
            <button type="button" className={`settings-kpi-card is-interactive${filter === "inactive" ? " is-selected" : ""}`} aria-pressed={filter === "inactive"} onClick={() => setFilter(filter === "inactive" ? "all" : "inactive")}>
              <SettingIconBadge icon={ICON_SHIELD} tone={summary.faulted > 0 ? "red" : "amber"} size="lg" />
              <span className="settings-kpi-body">
                <span className="settings-kpi-value-row"><span className={`settings-kpi-value${summary.faulted > 0 ? " is-danger" : ""}`}>{summary.inactive}</span><span className="settings-kpi-unit">个</span></span>
                <span className="settings-kpi-label">{summary.faulted > 0 ? `异常或未启用（${summary.faulted} 故障）` : "未启用或未安装"}</span>
              </span>
            </button>
          </div>

          <div className="ip-toolbar">
            <div className="ip-filters" role="group" aria-label="按状态筛选插件">
              {([
                ["all", "全部"],
                ["running", "运行中"],
                ["ready", "已启用"],
                ["inactive", "未启用 / 异常"],
              ] as const).map(([key, label]) => (
                <button key={key} type="button" className={`ip-filter-btn${filter === key ? " is-active" : ""}`} aria-pressed={filter === key} onClick={() => setFilter(key)}>
                  {label}
                </button>
              ))}
            </div>
            <label className="ip-search">
              <span className="ip-search-icon" aria-hidden="true">{ICON_SEARCH}</span>
              <input type="search" className="field ip-search-input" value={query} onChange={e => setQuery(e.target.value)} placeholder="搜索插件名称、说明或权限..." aria-label="搜索内部插件" />
            </label>
          </div>
        </>
      )}

      {plugins.length === 0 && <p className="settings-hint" role="status">当前没有可用的内部插件。</p>}
      {plugins.length > 0 && filtered.length === 0 && (
        <div className="ip-empty" role="status">
          <p className="settings-hint">没有符合当前筛选条件的内部插件。</p>
          <button type="button" className="btn-ghost small" onClick={() => { setFilter("all"); setQuery(""); }}>清除筛选</button>
        </div>
      )}

      {filtered.length > 0 && (
        <div className="ip-grid">
          {filtered.map(plugin => (
            <PluginBentoCard
              key={plugin.id}
              plugin={plugin}
              plugins={plugins}
              busy={!!busyById[plugin.id]}
              error={errorById[plugin.id] ?? null}
              selected={drawerId === plugin.id}
              showingConfirm={confirm?.id === plugin.id && !!confirmAllowed}
              onOpenPage={openPage}
              onOpenDrawer={() => setDrawerId(plugin.id)}
              onChange={body => requestChange(plugin, body)}
              onRequestUninstall={() => requestChange(plugin, { action: "uninstall" })}
            />
          ))}
        </div>
      )}

      {drawerPlugin && (
        <PluginDrawer
          plugin={drawerPlugin}
          plugins={plugins}
          busy={!!busyById[drawerPlugin.id]}
          error={errorById[drawerPlugin.id] ?? null}
          onClose={() => setDrawerId(null)}
          onSelectPlugin={id => setDrawerId(id)}
          onOpenPage={openPage}
          onChange={body => requestChange(drawerPlugin, body)}
          onRequestUninstall={() => requestChange(drawerPlugin, { action: "uninstall" })}
        />
      )}

      {confirm && confirmPlugin && confirmAllowed && (
        <ConfirmDialog
          testId={`internal-plugin-${confirm.action}-confirm`}
          title={`${verb}「${confirmPlugin.name}」？`}
          action={`确认${verb}`}
          danger
          busy={!!busyById[confirmPlugin.id]}
          onCancel={() => setConfirm(null)}
          onConfirm={() => void runChange(confirmPlugin, { action: confirm.action })}
        >
          {confirmPlugin.id === "desktop" && confirmPlugin.enabled && <p className="settings-hint">将关闭所有桌面助手和取景窗口。未发送的内容和窗口内暂存的草稿都会丢失，请先另行保存。</p>}
          {confirm.action === "uninstall" && <p className="settings-hint">卸载后会保留{confirmPlugin.id === "usage" ? "原始用量记录和插件偏好" : confirmPlugin.id === "remote" ? "设备配对记录和授权" : confirmPlugin.id === "unity" ? "验收工程、缓存、证据和插件偏好" : "插件偏好"}。需要时可再次安装。</p>}
          {errorById[confirmPlugin.id] && <p className="settings-hint error" role="alert" data-testid="internal-plugin-action-error">{errorById[confirmPlugin.id]}</p>}
        </ConfirmDialog>
      )}
    </div>
  );
}

function PluginBentoCard({ plugin, plugins, busy, error, selected, showingConfirm, onOpenPage, onOpenDrawer, onChange, onRequestUninstall }: {
  plugin: InternalPluginStatus;
  plugins: readonly InternalPluginStatus[];
  busy: boolean;
  error: string | null;
  selected: boolean;
  showingConfirm: boolean;
  onOpenPage(page: InternalPluginPage): void;
  onOpenDrawer(): void;
  onChange(body: InternalPluginChange): void;
  onRequestUninstall(): void;
}) {
  const preferenceId = useId();
  const status = STATES[plugin.state];
  const visual = PLUGIN_VISUALS[plugin.id] ?? DEFAULT_VISUAL;
  const page = settingsPageForPlugin(plugin);
  const opensUnity = page?.id === "unity-verification" && !busy;
  const { requirements, blockers: actions } = pluginActions(plugin, plugins);
  const toggleAction = plugin.enabled ? "disable" : "enable";
  const blockers = plugin.installed ? [actions[toggleAction], actions.uninstall].filter(Boolean) : [actions.install].filter(Boolean);
  const prefs = PREFERENCES.filter(({ permission }) => plugin.permissions.includes(permission));
  const permSummary = plugin.permissions.map(permission => PERMISSIONS[permission] ?? permission).join("、") || "无";

  return (
    <section
      className={`ip-card${selected ? " is-selected" : ""}${plugin.state === "faulted" ? " is-faulted" : ""}${opensUnity ? " is-link" : ""}`}
      aria-label={plugin.name}
      onClick={opensUnity ? event => {
        if (!(event.target as Element).closest("button, input, a, label") && !window.getSelection()?.toString()) onOpenPage("unity-verification");
      } : undefined}
      data-testid={`internal-plugin-${plugin.id}`}
    >
      <div className="ip-card-top">
        <div className="ip-card-identity">
          <SettingIconBadge icon={visual.icon} tone={visual.tone} size="md" />
          <div className="ip-card-titles">
            <h3 className="ip-card-name">{plugin.name}</h3>
            <div className="ip-card-meta">
              <span className="settings-kbd">版本 {plugin.version} · 接口版本 {plugin.apiVersion}</span>
              <span className="ip-card-group">{visual.group}</span>
            </div>
          </div>
        </div>
        <span className={`settings-pill ${status.tone ?? ""}`} data-testid="internal-plugin-state" role="status">{status.label}</span>
      </div>

      <p className="ip-card-desc">{plugin.description}</p>

      <div className="ip-card-tags">
        <span className="settings-hint internal-plugin-permissions" title={plugin.permissions.join("、")}>权限：{permSummary}</span>
        {requirements.length > 0 && (
          <div className="ip-dep-chip" data-testid="internal-plugin-dependencies">
            <span className="ip-inline-icon" aria-hidden="true">{ICON_LINK}</span>
            <span>依赖：{requirements.map(({ id, status: dep }) => `${dep?.name ?? id}（${dep ? STATES[dep.state].label : "本版本未提供"}）`).join("、")}</span>
          </div>
        )}
      </div>

      {plugin.error && <div className="ip-alert is-error" data-testid="internal-plugin-fault">{plugin.error}</div>}
      {blockers.length > 0 && <p className="ip-alert is-warn">{blockers.join("。")}。</p>}
      {!showingConfirm && error && <p className="settings-hint error" role="alert" data-testid="internal-plugin-action-error">{error}</p>}

      {prefs.length > 0 && (
        <div className="ip-card-prefs">
          {prefs.map(({ key, label, hint }) => (
            <div key={key} className="ip-pref-item">
              <div className="ip-pref-copy">
                <label className="ip-pref-label" htmlFor={`${preferenceId}-${key}`}>{label}</label>
                <span className="settings-hint ip-pref-hint" title={hint}>{hint}</span>
              </div>
              <SettingSwitch
                id={`${preferenceId}-${key}`}
                checked={plugin.preferences[key]}
                disabled={busy || !plugin.installed}
                onChange={checked => onChange({ action: "configure", preferences: { ...plugin.preferences, [key]: checked } })}
              />
            </div>
          ))}
        </div>
      )}

      <div className="ip-card-footer">
        <div className="ip-card-actions-left">
          {plugin.installed ? (
            <>
              <button type="button" className={plugin.enabled ? "btn-ghost small" : "btn-primary small"} disabled={busy || !!actions[toggleAction]} title={actions[toggleAction]} onClick={() => onChange({ action: toggleAction })}>
                {plugin.enabled ? "停用" : "启用"}
              </button>
              {plugin.state === "faulted" && (
                <button type="button" className="btn-primary small" disabled={busy || !!actions.restart} title={actions.restart} onClick={() => onChange({ action: "restart" })}>
                  重试
                </button>
              )}
              {page && (
                <button type="button" className="btn-ghost small" disabled={busy} onClick={() => onOpenPage(page.id)}>
                  打开{page.id === "unity-verification" ? "验收管理" : page.label}
                </button>
              )}
              <button type="button" className="btn-ghost small" disabled={busy || !!actions.uninstall} title={actions.uninstall} onClick={onRequestUninstall}>
                卸载
              </button>
            </>
          ) : (
            <button type="button" className="btn-primary small" disabled={busy || !!actions.install} title={actions.install} onClick={() => onChange({ action: "install" })}>
              安装
            </button>
          )}
        </div>
        <button type="button" className="btn-ghost small ip-detail-btn" onClick={onOpenDrawer} aria-label={`查看「${plugin.name}」详情与权限`}>
          <span className="ip-inline-icon" aria-hidden="true">{ICON_SLIDERS}</span>
          <span>详情</span>
        </button>
      </div>
    </section>
  );
}

function PluginDrawer({ plugin, plugins, busy, error, onClose, onSelectPlugin, onOpenPage, onChange, onRequestUninstall }: {
  plugin: InternalPluginStatus;
  plugins: readonly InternalPluginStatus[];
  busy: boolean;
  error: string | null;
  onClose(): void;
  onSelectPlugin(id: string): void;
  onOpenPage(page: InternalPluginPage): void;
  onChange(body: InternalPluginChange): void;
  onRequestUninstall(): void;
}) {
  const drawerPrefId = useId();
  const status = STATES[plugin.state];
  const visual = PLUGIN_VISUALS[plugin.id] ?? DEFAULT_VISUAL;
  const page = settingsPageForPlugin(plugin);
  const { requirements, blockers: actions } = pluginActions(plugin, plugins);
  const dependents = plugins.filter(candidate => candidate.requires?.includes(plugin.id));
  const toggleAction = plugin.enabled ? "disable" : "enable";
  const blockers = plugin.installed ? [actions[toggleAction], actions.uninstall].filter(Boolean) : [actions.install].filter(Boolean);
  const prefs = PREFERENCES.filter(({ permission }) => plugin.permissions.includes(permission));

  return (
    <div className="ip-drawer-backdrop" onClick={onClose} data-testid="internal-plugin-drawer-backdrop">
      <aside className="ip-drawer" aria-label={`${plugin.name} 详情与配置`} data-testid="internal-plugin-drawer" onClick={e => e.stopPropagation()}>
        <div className="ip-drawer-head">
          <div className="ip-card-identity">
            <SettingIconBadge icon={visual.icon} tone={visual.tone} size="lg" />
            <div className="ip-card-titles">
              <h3 className="ip-drawer-title">{plugin.name}</h3>
              <div className="ip-card-meta">
                <span className={`settings-pill ${status.tone ?? ""}`}>{status.label}</span>
                <span className="settings-kbd">版本 {plugin.version} · 接口版本 {plugin.apiVersion}</span>
              </div>
            </div>
          </div>
          <button type="button" className="btn-ghost small ip-drawer-close" aria-label="关闭插件详情" onClick={onClose}>
            {ICON_CLOSE}
          </button>
        </div>

        <div className="ip-drawer-body">
          <p className="ip-drawer-desc">{plugin.description}</p>

          {plugin.error && <div className="ip-alert is-error">{plugin.error}</div>}
          {blockers.length > 0 && <div className="ip-alert is-warn">{blockers.join("。")}。</div>}
          {error && <p className="settings-hint error" role="alert">{error}</p>}

          {prefs.length > 0 && (
            <div className="ip-drawer-section">
              <div className="ip-drawer-section-title">功能偏好配置</div>
              <div className="settings-card-body">
                {prefs.map(({ key, label, hint }) => (
                  <SettingField key={key} label={label} htmlFor={`${drawerPrefId}-${key}`} hint={hint}>
                    <SettingSwitch
                      id={`${drawerPrefId}-${key}`}
                      checked={plugin.preferences[key]}
                      disabled={busy || !plugin.installed}
                      onChange={checked => onChange({ action: "configure", preferences: { ...plugin.preferences, [key]: checked } })}
                    />
                  </SettingField>
                ))}
              </div>
            </div>
          )}

          <div className="ip-drawer-section">
            <div className="ip-drawer-section-title">宿主授权边界（{plugin.permissions.length} 项）</div>
            <div className="ip-drawer-list">
              {plugin.permissions.length === 0 && <span className="settings-hint">无额外权限</span>}
              {plugin.permissions.map(permission => (
                <div key={permission} className="ip-perm-row">
                  <span className="ip-perm-icon" aria-hidden="true">{ICON_SHIELD}</span>
                  <span className="ip-perm-text">{PERMISSIONS[permission] ?? permission}</span>
                  <span className="settings-kbd">{permission}</span>
                </div>
              ))}
            </div>
          </div>

          <div className="ip-drawer-section">
            <div className="ip-drawer-section-title">依赖与隔离信息</div>
            <div className="ip-drawer-list">
              <div className="ip-meta-row">
                <span className="ip-meta-key">前置依赖</span>
                <span className="ip-meta-val">
                  {requirements.length === 0 ? "无" : requirements.map(({ id, status: dep }) => (
                    <button key={id} type="button" className="ip-dep-link" disabled={!dep} onClick={() => dep && onSelectPlugin(dep.id)}>
                      {dep?.name ?? id}（{dep ? STATES[dep.state].label : "本版本未提供"}）
                    </button>
                  ))}
                </span>
              </div>
              <div className="ip-meta-row">
                <span className="ip-meta-key">被谁依赖</span>
                <span className="ip-meta-val">
                  {dependents.length === 0 ? "无下游插件" : dependents.map(dep => (
                    <button key={dep.id} type="button" className="ip-dep-link" onClick={() => onSelectPlugin(dep.id)}>
                      {dep.name}（{STATES[dep.state].label}）
                    </button>
                  ))}
                </span>
              </div>
              <div className="ip-meta-row">
                <span className="ip-meta-key">能力挂载</span>
                <span className="ip-meta-val">
                  <span className="settings-kbd">{plugin.tools.length} 个会话工具</span>
                  <span className="settings-kbd">{plugin.events.length} 个订阅事件</span>
                </span>
              </div>
            </div>
          </div>
        </div>

        <div className="ip-drawer-foot">
          {plugin.installed ? (
            <>
              <button type="button" className="btn-ghost small" disabled={busy || !!actions.uninstall} title={actions.uninstall} onClick={onRequestUninstall}>
                卸载
              </button>
              <div className="settings-row">
                {page && <button type="button" className="btn-ghost small" disabled={busy} onClick={() => onOpenPage(page.id)}>打开{page.id === "unity-verification" ? "验收管理" : page.label}</button>}
                {plugin.state === "faulted" && <button type="button" className="btn-primary small" disabled={busy || !!actions.restart} title={actions.restart} onClick={() => onChange({ action: "restart" })}>重试</button>}
                <button type="button" className={plugin.enabled ? "btn-ghost small" : "btn-primary small"} disabled={busy || !!actions[toggleAction]} title={actions[toggleAction]} onClick={() => onChange({ action: toggleAction })}>
                  {plugin.enabled ? "停用" : "启用"}
                </button>
              </div>
            </>
          ) : (
            <button type="button" className="btn-primary small" disabled={busy || !!actions.install} title={actions.install} onClick={() => onChange({ action: "install" })}>
              安装
            </button>
          )}
        </div>
      </aside>
    </div>
  );
}
