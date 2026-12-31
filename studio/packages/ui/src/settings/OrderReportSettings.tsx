import { useEffect, useId, useState } from "react";
import type { InternalPluginChange, InternalPluginStatus } from "@amo-studio/protocol";
import { SettingField, SettingSwitch } from "./SettingField.js";

type Association = "enabled" | "disabled" | "other" | "unavailable";
type ReportBridge = { reportLinks?(action: "status" | "enable" | "disable"): Promise<Association> };

export function OrderReportSettings({ plugin, busy, onChange }: {
  plugin: InternalPluginStatus;
  busy: boolean;
  onChange(body: InternalPluginChange): void;
}) {
  const id = useId();
  const bridge = (globalThis.window?.amo as ReportBridge | undefined)?.reportLinks;
  const [state, setState] = useState<Association>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const active = plugin.enabled && !plugin.stopping;
  const prefs = plugin.preferences;
  const report = !!prefs.deliveryReport;
  useEffect(() => {
    let current = true;
    if (!bridge || !active) { setState("unavailable"); return; }
    setState(undefined);
    void bridge("status").then(value => { if (current) setState(value); }, () => { if (current) setState("unavailable"); });
    return () => { current = false; };
  }, [bridge, active]);
  async function toggle(enabled: boolean) {
    if (saving || !bridge || !active) return;
    setSaving(true);
    setError(false);
    try {
      const value = await bridge(enabled ? "enable" : "disable");
      setState(value);
      setError(value !== (enabled ? "enabled" : "disabled"));
    } catch {
      setError(true);
      setState(await bridge("status").catch(() => "unavailable" as const));
    } finally { setSaving(false); }
  }
  const hint = !active ? "请先启用团队工单。" : !state ? "正在检查本机关联…" :
    state === "other" ? "已有其他程序关联此链接，保留现有设置。" :
    state === "unavailable" ? "当前桌面版本不支持设置，请使用新版 Windows 工作台。" :
    "仅对当前 Windows 用户生效。停用插件后仍可打开已下载的报告。";
  return <div className="ip-drawer-section">
    <div className="ip-drawer-section-title">交付报告</div>
    <div className="settings-card-body">
      <SettingField label="随工单附上 HTML 报告" htmlFor={id + "-html"} hint="送审时将摘要、验收结果和本轮验收图片附到猩球原单。">
        <SettingSwitch id={id + "-html"} checked={report} disabled={!active || busy}
          onChange={checked => onChange({ action: "configure", preferences: { ...prefs, deliveryReport: checked, reportCode: false } })} />
      </SettingField>
      <SettingField label="报告包含代码差异" htmlFor={id + "-code"} hint="工单读者可查看本次已推送的代码改动。仅在允许分享源码时开启。">
        <SettingSwitch id={id + "-code"} checked={report && !!prefs.reportCode} disabled={!active || busy || !report}
          onChange={checked => onChange({ action: "configure", preferences: { ...prefs, reportCode: checked } })} />
      </SettingField>
      <SettingField label="允许浏览器唤起 AMO" htmlFor={id + "-links"} hint={hint}>
        <SettingSwitch id={id + "-links"} checked={state === "enabled"} disabled={!active || saving || !bridge || (state !== "enabled" && state !== "disabled")}
          onChange={checked => void toggle(checked)} />
      </SettingField>
    </div>
    {error && <p role="alert" className="settings-hint error">未能更改浏览器关联，请检查 Windows 默认应用设置。</p>}
  </div>;
}
