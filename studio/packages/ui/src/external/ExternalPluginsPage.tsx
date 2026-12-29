import { useId, useState } from "react";
import { projectWorkspaces, type ExternalChange, type ExternalPermission, type ExternalResponse, type ExternalStatus, type Workspace } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { ConfirmDialog } from "../lib/ConfirmDialog.js";
import { SettingActions, SettingCard, SettingField } from "../settings/SettingField.js";
import { PackageInfo, PluginInstaller } from "./PluginInstaller.js";
import { needsWorkspace, permissions, PluginContent, pluginKey, workspaceFor } from "./PluginContent.js";

const states = { disabled: "已停用", ready: "已启用", running: "运行中", faulted: "故障" };

type Context = { link: HostLink; workspaces: readonly Workspace[] };

export function ExternalPluginsPage({ link, plugins, workspaces, showInstaller = true }: Context & { plugins?: readonly ExternalStatus[]; showInstaller?: boolean }) {
  if (!plugins) return <p role="status" className="settings-hint">当前 Host 不支持外部插件，请在会话结束后更新工作台和 Host。</p>;
  const projects = projectWorkspaces(workspaces);
  return <div className="external-plugins" data-testid="external-plugins-page">
    {showInstaller && <PluginInstaller link={link} plugins={plugins} />}
    {!plugins.length && <div className="settings-hint">尚未安装外部插件。可在「外部插件」中选择文件，查看版本、权限和文件摘要。</div>}
    {plugins.map(plugin => <PluginCard key={pluginKey(plugin, projects)} plugin={plugin} link={link} workspaces={projects} />)}
  </div>;
}

function PluginCard({ plugin, link, workspaces }: Context & { plugin: ExternalStatus }) {
  const { manifest, revision, enabled, previous, state } = plugin;
  const { id, contributes } = manifest;
  const prefix = useId();
  const [chosen, setChosen] = useState<ExternalPermission[]>([]);
  const grants = enabled ? plugin.grants : chosen;
  const [project, setProject] = useState("");
  const workspace = workspaceFor(workspaces, enabled ? plugin.workspaceId : project);
  const missing = needsWorkspace(grants) && !workspace;
  const initial = Object.fromEntries(contributes.settings.map(f => [f.id, plugin.settings[f.id] ?? f.default]));
  const [draft, setDraft] = useState(initial);
  const dirty = contributes.settings.some(f => draft[f.id] !== initial[f.id]);
  const [confirm, setConfirm] = useState<"rollback" | "uninstall">();
  const [input, setInput] = useState("");
  const [result, setResult] = useState<ExternalResponse>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  function change(body: ExternalChange) {
    void run(async () => {
      await call(link, "PUT /api/external-plugins/:id", { id }, body);
      setResult(undefined);
      setConfirm(undefined);
    });
  }

  function invoke(commandId: string) {
    void run(async () => {
      setResult(undefined);
      setResult(await call(link, "POST /api/external-plugins/:id/invoke", { id }, { revision, kind: "command", id: commandId, input }));
    });
  }

  function createTask(proposalId: string) {
    void run(async () => {
      const { taskId } = await call(link, "POST /api/external-plugins/:id/confirm", { id }, { revision, proposalId });
      setResult({ text: "任务已创建 · " + taskId });
    });
  }

  const actionError = error && <div role="alert" className="settings-hint error">{error}</div>;
  return <SettingCard title={manifest.name} testId={`external-plugin-${id}`}
    extra={<span className={`settings-pill ${state === "faulted" ? "bad" : enabled ? "ok" : ""}`} role="status">{states[state]}</span>}>
    <PackageInfo {...plugin} />
    {plugin.error && <SettingField label="运行异常" stack><div role="alert" className="settings-hint error">{plugin.error}</div></SettingField>}
    <SettingField stack label={enabled ? "权限明细" : "启用时授权"}
      hint={enabled ? "修改授权或工作区前，请先停用插件。" : "只勾选需要的权限，也可以不授予任何权限。"}>
      {manifest.permissions.length === 0 && <span className="settings-hint">未申请权限</span>}
      {manifest.permissions.map(p => <label className="external-grant" key={p}>
        <input type="checkbox" data-testid={`external-grant-${p}`} checked={grants.includes(p)} disabled={busy || enabled}
          onChange={e => setChosen(e.target.checked ? [...chosen, p] : chosen.filter(g => g !== p))} />
        <span>{permissions[p]} <code>{p}</code></span>
      </label>)}
      {needsWorkspace(grants) && <>
        <label className="settings-hint" htmlFor={prefix}>本机工作区 · 切换看板不会改变授权范围</label>
        <select id={prefix} className="field" data-testid="external-workspace" disabled={busy || enabled}
          title={workspace?.path} value={workspace?.id ?? ""} onChange={e => setProject(e.target.value)}>
          <option value="">{enabled ? "已授权工作区不可用" : "请选择工作区"}</option>
          {workspaces.map(w => <option key={w.id} value={w.id}>{w.name} · {w.path}</option>)}
        </select>
        {missing && <div className="settings-hint error">{enabled ? "请停用后重新授权。" : workspaces.length ? "选择工作区后才能启用任务权限。" : "请先添加本机项目，或取消勾选任务权限。"}</div>}
      </>}
    </SettingField>
    {contributes.settings.length > 0 && <SettingField label="插件设置" hint="不要填写密码或密钥。" stack>
      {contributes.settings.map(f => <label key={f.id} className="external-setting">
        <bdi>{f.label}</bdi>
        <textarea className="field" rows={1} disabled={busy} maxLength={512} data-testid={`external-setting-${f.id}`}
          value={draft[f.id] ?? ""} onChange={e => { setDraft({ ...draft, [f.id]: e.target.value }); setResult(undefined); }} />
      </label>)}
      <div className="settings-row">
        <button className="btn-ghost small" data-testid="external-save" disabled={busy || !dirty}
          onClick={() => change({ action: "configure", revision, settings: draft })}>保存设置</button>
        {dirty && <button className="btn-ghost small" disabled={busy} onClick={() => setDraft(initial)}>撤销修改</button>}
      </div>
    </SettingField>}
    {enabled && contributes.commands.length > 0 && <SettingField label="运行命令" stack hint={dirty ? "请先保存或撤销设置修改。" : undefined}>
      <textarea className="field" rows={2} data-testid="external-input" aria-label="命令输入" placeholder="可选输入，最多 2048 字" maxLength={2048}
        disabled={busy} value={input} onChange={e => { setInput(e.target.value); setResult(undefined); }} />
      <div className="settings-row">{contributes.commands.map(c => <button className="btn-ghost small" key={c.id}
        disabled={busy || dirty || missing || state === "faulted"} title={c.description} data-testid={`external-command-${c.id}`}
        onClick={() => invoke(c.id)}><bdi>{c.label}</bdi></button>)}</div>
      {result && <div role="status" data-testid="external-result">
        <PluginContent result={result} />
        {result.task && result.proposalId && workspace && grants.includes("tasks.create") && <div className="external-proposal">
          <strong>插件建议在「{workspace.name}」创建任务</strong>
          <bdi>{result.task.title}</bdi>
          <div className="settings-row">
            <button className="btn-primary small" data-testid="external-confirm-task" disabled={busy} onClick={() => createTask(result.proposalId!)}>确认创建任务</button>
            <button className="btn-ghost small" disabled={busy} onClick={() => setResult(undefined)}>忽略</button>
          </div>
        </div>}
      </div>}
    </SettingField>}
    <SettingActions below={!confirm && actionError}>
      {enabled ? <button className="btn-ghost small" disabled={busy} data-testid="external-disable"
        onClick={() => change({ action: "disable", revision })}>停用</button> :
        <button className="btn-primary small" disabled={busy || missing || dirty} data-testid="external-enable"
          onClick={() => change({ action: "enable", revision, grants, workspaceId: needsWorkspace(grants) ? workspace?.id : undefined })}>
          {grants.length ? `授权 ${grants.length} 项并启用` : "无权限启用"}
        </button>}
      {enabled && state === "faulted" && <button className="btn-primary small" disabled={busy} data-testid="external-restart"
        onClick={() => change({ action: "restart", revision })}>重试</button>}
      {previous && <button className="btn-ghost small" disabled={busy} data-testid="external-rollback"
        onClick={() => { setError(""); setConfirm("rollback"); }}>回退至 v{previous.manifest.version}</button>}
      <button className="btn-ghost small" disabled={busy} data-testid="external-uninstall"
        onClick={() => { setError(""); setConfirm("uninstall"); }}>卸载</button>
    </SettingActions>
    {confirm && <ConfirmDialog title={confirm === "rollback" ? "回退插件版本？" : "卸载外部插件？"} danger busy={busy}
      actionTestId="external-confirm" action={confirm === "rollback" ? "确认回退" : "确认卸载"}
      onCancel={() => setConfirm(undefined)} onConfirm={() => change({ action: confirm, revision })}>
      <div className="external-confirm">
        <strong><bdi>{manifest.name}</bdi> · {id} · v{manifest.version}</strong>
        {confirm === "rollback" && previous ? <>
          <p>将恢复到 v{previous.manifest.version} 及升级前的设置和数据。升级后的更改会丢失，回退后需重新授权。</p>
          <div>上版申请权限 · {previous.manifest.permissions.map(p => permissions[p]).join("、") || "无"}</div>
          <code>{previous.digest}</code>
        </> : <p>将删除插件、设置、本机数据和回退快照。此操作无法撤销。</p>}
        {actionError}
      </div>
    </ConfirmDialog>}
  </SettingCard>;
}
