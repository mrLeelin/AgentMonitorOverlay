import { useState, type ComponentProps } from "react";
import { EXECUTION_HINTS, EXECUTION_LABELS, executionRule, leadFileRule, projectWorkspaces, type ExecutionMode, type ExecutionPolicy } from "@amo-studio/protocol";
import { call } from "../host/client.js";
import { ConfirmDialog } from "../lib/ConfirmDialog.js";
import { LeadPermissionsPage } from "./LeadPermissionsPage.js";
import { ExecutionDialog } from "../task/ExecutionDialog.js";
import "./execution-permissions.css";

type Props = ComponentProps<typeof LeadPermissionsPage>;
type Proposal = { expected: ExecutionPolicy; value: ExecutionPolicy; label: string; target: string; full: boolean; lead: boolean };
const mainChoices = ["read-only", "standard", "full"] as const;

export function ExecutionPermissionsPage(props: Props) {
  const { link, state, settings } = props;
  const policy = settings?.executionPolicy;
  const [projectId, setProjectId] = useState("");
  const [proposal, setProposal] = useState<Proposal>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [taskId, setTaskId] = useState("");
  const projects = projectWorkspaces(state.workspaces);
  const project = projects.find(w => w.id === projectId);
  const active = state.tasks.filter(t => t.lead && !t.managerTaskId && !t.remote && !t.archivedAt && t.column !== "done" &&
    (!projectId || t.workspaceId === projectId));
  const selected = policy?.projects.find(p => p.workspaceId === projectId);
  const inherited = !!projectId && !selected;
  const mode = project ? executionRule(policy, project)?.mode : policy?.defaultMode;
  const target = project ? project.name : "所有未单独设置的项目";
  const lead = project && settings?.leadFilePolicy ? leadFileRule(settings.leadFilePolicy, project.id) : undefined;
  async function setLead(mode: string) {
    const expected = settings?.leadFilePolicy;
    if (!expected || !project) return;
    const overrides = expected.overrides.filter(o => o.projectId !== project.id);
    if (mode === "autowrite" || mode === "readonly") overrides.push({ projectId: project.id, enabled: true, mode });
    setBusy(true);
    setError("");
    try {
      await call(link, "PUT /api/settings", {}, { leadFilePolicy: { expected, value: { ...expected, overrides } } });
      setMessage("已更新「" + project.name + "」的主控设置。");
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  }

  async function save(change: Proposal) {
    setBusy(true);
    setError("");
    try {
      await call(link, "PUT /api/execution-policy", {}, { expected: change.expected, value: change.value });
      setMessage("已保存「" + change.target + "」的设置。已有卡不会自动放宽权限。");
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setProposal(undefined); setBusy(false); }
  }

  function choose(next: ExecutionMode | undefined, lead = false) {
    if (!policy || (projectId && !project)) return;
    const value: ExecutionPolicy = { ...policy, projects: policy.projects.filter(row => row.workspaceId !== projectId) };
    if (!projectId) {
      if (next) value.defaultMode = next;
      else delete value.defaultMode;
    } else if (next && project) value.projects.push({ workspaceId: projectId, path: project.path, mode: next, ...(lead ? { leadFollows: true } : {}) });
    const effective = next ?? (project ? policy.defaultMode : undefined);
    const change = { expected: policy, value, target, label: effective ? EXECUTION_LABELS[effective] : "沿用原设置", lead, full: effective === "full" };
    setMessage("");
    if (change.full && selected?.leadFollows && !lead && next === "full") void save(change);
    else if (change.full || !next || mode === "read-only" || mode === "limited") setProposal(change);
    else void save(change);
  }

  if (!policy) return <><p className="settings-hint">{settings ? "当前后台仅支持主控设置。新版执行权限需要在空闲时由你重启加载。" : "正在读取权限…"}</p><LeadPermissionsPage {...props} /></>;
  return <div className="execution-settings" data-testid="execution-settings">
    <div className="execution-head">
      <label>应用范围<select className="field" aria-label="执行权限范围" value={projectId} disabled={busy}
        onChange={e => { setProjectId(e.target.value); setMessage(""); setError(""); }}>
        <option value="">所有项目的默认设置</option>
        {projects.map(w => <option key={w.id} value={w.id}>{w.name}{policy.projects.some(p => p.workspaceId === w.id) ? " · 单独设置" : ""}</option>)}
      </select></label>
      {(selected || (!projectId && mode)) && <button className="link-btn" type="button" disabled={busy} onClick={() => choose(undefined)}>{project ? "恢复跟随默认" : "恢复原设置"}</button>}
    </div>
    <div>
      <p className="settings-hint">新建开发任务和主控派出的开发卡用同一设置。只读审核始终只读。</p>
      <div className="execution-modes" role="group" aria-label="选择执行权限">
        {mainChoices.map(m => <button type="button" key={m} aria-pressed={mode === m} disabled={busy}
          onClick={() => choose(m, m === "full" && !!selected?.leadFollows)} data-testid={"execution-mode-" + m}>
          <strong>{EXECUTION_LABELS[m]}{m === "standard" && <small>推荐</small>}</strong><span>{EXECUTION_HINTS[m]}</span>
        </button>)}
      </div>
      <p className="settings-hint">{!mode ? "当前沿用原设置，普通任务按渠道选择，主控派出的 Codex 开发卡仅限工作目录。" :
        (inherited ? "跟随默认" : project ? "项目单独设置" : "全局默认") + " · " + EXECUTION_LABELS[mode]}　独立工作树不会自动放宽权限。</p>
      {message && <p className="execution-saved" role="status">{message}</p>}
      {error && <p className="error" role="alert">{error}</p>}
    </div>
    {!!active.length && <details className="execution-extra">
      <summary>已有任务怎么改？</summary>
      <p className="settings-hint">选中主控，调整当前任务的执行卡。运行中的卡等本轮结束。</p>
      {active.map(t => <button type="button" key={t.id} className="link-btn" onClick={() => setTaskId(t.id)}>{t.title || "未命名任务"}</button>)}
    </details>}
    <details className="execution-extra" data-testid="execution-lead-details">
      <summary>主控和机器人</summary>
      <p className="settings-hint">机器人独立接活或持有执行卡时，按机器人档案里的「接单执行权限」执行。选「跟随项目执行权限」并勾选可信项目即可沿用这里的设置。聊天、带队和审核分开处理。</p>
      {project && lead && <div className="execution-head"><label>本项目主控<select className="field" aria-label="本项目主控" disabled={busy} value={lead.source === "project" ? lead.mode : ""}
        onChange={e => void setLead(e.target.value)}>
        <option value="">跟随默认（{settings?.leadFilePolicy?.defaultMode === "autowrite" ? "自动读写" : "只读"}）</option>
        <option value="readonly">只读协调</option><option value="autowrite">无冲突时自动读写</option>
      </select></label></div>}
      {project && <p className="settings-hint">{mode === "read-only" ? "项目只读，主控不会自动修改文件。" : "只调整本项目。主控自动读写默认仅限工作目录，机器人带队的例外在全局设置里调整。"}</p>}
      {project && selected?.mode === "full" && mode === "full" && <label className="execution-check"><input type="checkbox" disabled={busy || (lead?.mode !== "autowrite" && !selected.leadFollows)} checked={!!selected.leadFollows}
        onChange={e => choose("full", e.target.checked)} />本人创建的本地主控获准自动写入时，也使用本项目的完全访问</label>}
      {!projectId && <LeadPermissionsPage {...props} />}
    </details>
    {proposal && <ConfirmDialog title={"更改执行权限 · " + proposal.label} action="确认更改" danger={proposal.full || !policy.defaultMode} busy={busy}
      onCancel={() => setProposal(undefined)} onConfirm={() => void save(proposal)}>
      <p>{proposal.target}的新开发任务和执行卡将使用「{proposal.label}」。已有执行卡不会自动放宽，只读审核保持只读。</p>
      {proposal.full && <p>{EXECUTION_HINTS.full} 选择跟随项目且获准在相应项目接单的机器人也可使用完全访问。</p>}
      {proposal.lead && <p>本地主控在本人交办且无冲突的自动写入回合也将使用完全访问。</p>}
    </ConfirmDialog>}
    {taskId && <ExecutionDialog link={link} taskId={taskId} onClose={() => setTaskId("")} />}
  </div>;
}
