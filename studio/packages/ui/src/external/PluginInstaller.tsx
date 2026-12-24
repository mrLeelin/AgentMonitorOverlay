import { useState, type ReactNode } from "react";
import type { ExternalManifest, ExternalPreview, ExternalStatus } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { SettingActions, SettingCard, SettingField } from "../settings/SettingField.js";
import { permissions } from "./PluginContent.js";

export function PackageInfo({ manifest, digest }: ExternalPreview) {
  const { commands, sidebar, tools, events, settings } = manifest.contributes;
  return <SettingField stack label={<><bdi>{manifest.id}</bdi> · v{manifest.version}</>} hint={<bdi>{manifest.description}</bdi>}>
    <div className="settings-hint" data-testid="external-dependencies">依赖 Studio 插件接口 v{manifest.apiVersion} · 已支持</div>
    <details className="external-details">
      <summary>命令 {commands.length} · 工具 {tools.length} · 设置 {settings.length}{sidebar && " · 侧栏"}{events.length > 0 && " · 事件"} · 包摘要</summary>
      {commands.map(c => <div key={c.id}>命令 · <bdi>{c.label}</bdi>（{c.id}）<br />{c.description}</div>)}
      {tools.map(t => <div key={t.id}>工具 · <bdi>{t.label}</bdi>（ext_{manifest.id.replaceAll(".", "_")}_{t.id}）<br />{t.description}</div>)}
      {settings.map(s => <div key={s.id}>设置 · <bdi>{s.label}</bdi>（{s.id}）</div>)}
      {sidebar && <div>侧栏 · <bdi>{sidebar.label}</bdi></div>}
      {events.length > 0 && <div>事件 · 任务变更（{events.join("、")}）</div>}
      <div>文件摘要 <code>{digest}</code></div>
    </details>
  </SettingField>;
}

type Candidate = ExternalPreview & { source: string; prior?: ExternalStatus };

export function PluginInstaller({ link, plugins, children }: { link: HostLink; plugins: readonly ExternalStatus[]; children?: ReactNode }) {
  const [candidate, setCandidate] = useState<Candidate>();
  const [pending, setPending] = useState("");
  const [error, setError] = useState("");
  const prior = candidate?.prior;
  const stale = candidate && plugins.find(p => p.manifest.id === candidate.manifest.id)?.revision !== prior?.revision;

  async function preview(file: File) {
    setError("");
    setCandidate(undefined);
    setPending("正在检查文件…");
    try {
      if (file.size > 512 * 1024) throw new Error("文件超过 512 KiB，请选择更小的插件包。");
      const source = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
      const pkg = await call(link, "POST /api/external-plugins/preview", {}, { source });
      setCandidate({ ...pkg, source, prior: plugins.find(p => p.manifest.id === pkg.manifest.id) });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending("");
    }
  }

  async function install() {
    if (!candidate || pending || stale) return;
    setPending("正在安装…");
    setError("");
    try {
      await call(link, "PUT /api/external-plugins/:id", { id: candidate.manifest.id }, {
        action: "install", source: candidate.source, digest: candidate.digest, revision: prior?.revision,
      });
      setCandidate(undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending("");
    }
  }

  return <>
    <div className="settings-row">
      {children}
      <label className="external-file btn-ghost small">
        从本地安装…
        <input type="file" accept=".json,application/json" disabled={!!pending} data-testid="external-file" onChange={e => {
          const file = e.currentTarget.files?.[0];
          e.currentTarget.value = "";
          if (file) void preview(file);
        }} />
      </label>
      <span role="status" className="settings-hint">{pending || "UTF-8 JSON · 最大 512 KiB"}</span>
    </div>
    {candidate && <SettingCard title={candidate.manifest.name} extra={<span className="settings-pill brand">{prior ? "升级预览" : "安装预览"}</span>} testId="external-preview">
      <PackageInfo {...candidate} />
      <SettingField stack label="申请权限" hint="安装后默认停用，启用时逐项授权。">
        {candidate.manifest.permissions.map(p => <div key={p} className="settings-hint">{prior && !prior.manifest.permissions.includes(p) && <strong>新增 · </strong>}{permissions[p]}（{p}）</div>)}
        {!candidate.manifest.permissions.length && <span className="settings-hint">无</span>}
        <code className="external-digest">文件摘要 {candidate.digest}</code>
      </SettingField>
      <SettingActions>
        {prior && <div>将替换 <bdi>{prior.manifest.name}</bdi> v{prior.manifest.version}，仅保留这次升级前的版本、设置和数据。</div>}
        {stale && <div role="alert">已安装的版本或设置发生变化，请重新选择文件。</div>}
        <button className="btn-primary small" data-testid="external-install" disabled={!!pending || stale} onClick={install}>{prior ? "确认升级" : "确认安装"}</button>
        <button className="btn-ghost small" disabled={!!pending} onClick={() => { setCandidate(undefined); setError(""); }}>取消</button>
      </SettingActions>
    </SettingCard>}
    {error && <div role="alert" className="settings-hint error">{error}</div>}
  </>;
}
