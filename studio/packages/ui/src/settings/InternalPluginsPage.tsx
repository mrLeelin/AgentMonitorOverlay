import { useEffect, useId, useRef, useState } from "react";
import type { InternalPluginChange, InternalPluginStatus } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { ConfirmDialog } from "../lib/ConfirmDialog.js";
import { settingsPageForPlugin, type InternalPluginPage } from "../modules/internalPlugins.js";
import { SettingActions, SettingCard, SettingField, SettingSwitch } from "./SettingField.js";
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
  "session.usage": "仅读取当前会话用量",
  "usage.events": "接收用量变更通知",
  "unity.verify": "运行 Unity 验收",
  "gorilla.board": "读取看板数据，选择聊天请求协议。登录凭据和看板钥匙由工作台保管",
  "orders.manage": "访问团队看板并管理工单",
  "chat.messaging": "接收、确认和发送机器人聊天消息",
};

export function InternalPluginsPage({ link, plugins, onOpenPage }: {
  link: HostLink;
  plugins: readonly InternalPluginStatus[];
  onOpenPage(page: InternalPluginPage): void;
}) {
  return (
    <div className="internal-plugins" data-testid="internal-plugins-page">
      {plugins.length === 0 && <p className="settings-hint" role="status">当前没有可用的内部插件。</p>}
      {plugins.map(plugin => <PluginCard key={plugin.id} link={link} plugin={plugin} plugins={plugins} onOpenPage={onOpenPage} />)}
    </div>
  );
}

function PluginCard({ link, plugin, plugins, onOpenPage }: {
  link: HostLink; plugin: InternalPluginStatus; plugins: readonly InternalPluginStatus[]; onOpenPage(page: InternalPluginPage): void;
}) {
  const preferenceId = useId();
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmUninstall, setConfirmUninstall] = useState(false);
  const status = STATES[plugin.state];
  const page = settingsPageForPlugin(plugin);
  const { requirements, blockers: actions } = pluginActions(plugin, plugins);
  const toggleAction = plugin.enabled ? "disable" : "enable";
  const showingConfirm = confirmUninstall && plugin.installed && !actions.uninstall;
  const blockers = plugin.installed ? [actions[toggleAction], actions.uninstall].filter(Boolean) : [actions.install].filter(Boolean);
  useEffect(() => {
    if (confirmUninstall && !showingConfirm) setConfirmUninstall(false);
  }, [confirmUninstall, showingConfirm]);

  async function change(body: InternalPluginChange) {
    if (inFlight.current || actions[body.action]) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      // settings.updated also updates the sidebar and other settings windows.
      await call(link, "PUT /api/internal-plugins/:id", { id: plugin.id }, body);
      setConfirmUninstall(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  const actionError = error && <p className="settings-hint error" role="alert" data-testid="internal-plugin-action-error">{error}</p>;
  return (
    <SettingCard title={plugin.name} testId={`internal-plugin-${plugin.id}`}
      extra={<span className={`settings-pill ${status.tone ?? ""}`} data-testid="internal-plugin-state" role="status">{status.label}</span>}>
      <SettingField label={`版本 ${plugin.version} · 接口版本 ${plugin.apiVersion}`} hint={plugin.description} stack>
        <div className="settings-hint internal-plugin-permissions" title={plugin.permissions.join("、")}>权限：{plugin.permissions.map(permission => PERMISSIONS[permission] ?? permission).join("、") || "无"}</div>
        {requirements.length > 0 && <div className="settings-hint" data-testid="internal-plugin-dependencies">
          依赖：{requirements.map(({ id, status }) => `${status?.name ?? id}（${status ? STATES[status.state].label : "本版本未提供"}）`).join("、")}
        </div>}
        {plugin.error && <div className="settings-hint error" data-testid="internal-plugin-fault">{plugin.error}</div>}
      </SettingField>
      {PREFERENCES.filter(({ permission }) => plugin.permissions.includes(permission)).map(({ key, label, hint }) => (
        <SettingField key={key} label={label} htmlFor={`${preferenceId}-${key}`} hint={hint}>
          <SettingSwitch id={`${preferenceId}-${key}`} checked={plugin.preferences[key]} disabled={busy || !plugin.installed}
            onChange={checked => void change({ action: "configure", preferences: { ...plugin.preferences, [key]: checked } })} />
        </SettingField>
      ))}
      <SettingActions below={<>
        {blockers.length > 0 && <p className="settings-hint">{blockers.join("。")}。</p>}
        {!showingConfirm && actionError}
      </>}>
        {plugin.installed ? <>
          <button type="button" className={plugin.enabled ? "btn-ghost small" : "btn-primary small"} disabled={busy || !!actions[toggleAction]} title={actions[toggleAction]} onClick={() => void change({ action: toggleAction })}>{plugin.enabled ? "停用" : "启用"}</button>
          {plugin.state === "faulted" && <button type="button" className="btn-primary small" disabled={busy || !!actions.restart} title={actions.restart} onClick={() => void change({ action: "restart" })}>重试</button>}
          {page && <button type="button" className="btn-ghost small" disabled={busy} onClick={() => onOpenPage(page.id)}>打开{page.label}</button>}
          <button type="button" className="btn-ghost small" disabled={busy || !!actions.uninstall} title={actions.uninstall} onClick={() => { setError(null); setConfirmUninstall(true); }}>卸载</button>
        </> : <button type="button" className="btn-primary small" disabled={busy || !!actions.install} title={actions.install} onClick={() => void change({ action: "install" })}>安装</button>}
      </SettingActions>
      {showingConfirm && <ConfirmDialog testId="internal-plugin-uninstall-confirm"
        title={`卸载「${plugin.name}」？`} action="确认卸载" danger busy={busy}
        onCancel={() => setConfirmUninstall(false)} onConfirm={() => void change({ action: "uninstall" })}>
        <p className="settings-hint">卸载后会保留{plugin.id === "usage" ? "原始用量记录和插件偏好" : "插件偏好"}。需要时可再次安装。</p>
        {actionError}
      </ConfirmDialog>}
    </SettingCard>
  );
}
