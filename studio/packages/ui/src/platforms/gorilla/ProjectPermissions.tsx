import { useId, useState } from "react";
import { GORILLA_CHAT_READS, GORILLA_CHAT_WRITES, type GorillaChatRead, type GorillaChatWrite, type GorillaChatWriteMode, type GorillaProjectPermissions, type Workspace } from "@amo-studio/protocol";
import { IconFolder, IconPlus } from "../../chat/icons.js";

const reads = Object.entries(GORILLA_CHAT_READS) as Array<[GorillaChatRead, (typeof GORILLA_CHAT_READS)[GorillaChatRead]]>;
const writes = Object.entries(GORILLA_CHAT_WRITES) as Array<[GorillaChatWrite, (typeof GORILLA_CHAT_WRITES)[GorillaChatWrite]]>;

function summary(project: GorillaProjectPermissions): string {
  const changes = Object.keys(project.write).length;
  return project.read.length || changes ? `${project.read.length} 项查询 · ${changes} 项修改` : "尚未授权";
}

export function ProjectPermissions({ projects, workspaces, busy, onChange }: {
  projects: readonly GorillaProjectPermissions[];
  workspaces: readonly Workspace[];
  busy: boolean;
  onChange(projects: GorillaProjectPermissions[]): void;
}) {
  const id = useId();
  const [selectedId, setSelectedId] = useState(projects[0]?.workspaceId);
  const [adding, setAdding] = useState(false);
  const [pending, setPending] = useState("");
  const eligible = workspaces.filter((workspace) => !workspace.archivedAt && !workspace.builtin);
  const available = eligible.filter((workspace) => !projects.some((project) => project.workspaceId === workspace.id));
  const selected = projects.find((project) => project.workspaceId === selectedId) ?? projects[0];
  const workspace = eligible.find((candidate) => candidate.id === selected?.workspaceId);
  const enabled = !!workspace && !busy;
  const projectLabel = (workspaceId: string) => workspaces.find((entry) => entry.id === workspaceId)?.name ?? "项目已移除";

  function add(workspaceId: string) {
    if (!available.some((entry) => entry.id === workspaceId)) return;
    onChange([...projects, { workspaceId, read: [], write: {} }]);
    setSelectedId(workspaceId);
    setPending("");
    setAdding(false);
  }

  function edit(next: GorillaProjectPermissions) {
    onChange(projects.map((project) => project.workspaceId === next.workspaceId ? next : project));
  }

  function changeWrite(project: GorillaProjectPermissions, operation: GorillaChatWrite, value: string) {
    const write = { ...project.write };
    if (value === "confirm" || value === "allow") write[operation] = value as GorillaChatWriteMode;
    else delete write[operation];
    edit({ ...project, write });
  }

  return <section className="gorilla-project-authorization" aria-labelledby={`${id}-heading`}>
    <header className="gorilla-project-toolbar">
      <div><h3 id={`${id}-heading`}>项目权限</h3><p className="settings-hint">每个项目的授权独立生效。</p></div>
      <button type="button" className="btn-ghost small" aria-controls={`${id}-add`} aria-expanded={adding} disabled={!available.length || busy} onClick={() => { setAdding(!adding); setPending(""); }}><IconPlus />添加项目</button>
    </header>
    {adding && <div className="gorilla-project-add" id={`${id}-add`}>
      <label htmlFor={`${id}-workspace`}>本地项目</label>
      <select id={`${id}-workspace`} className="field" value={pending} disabled={busy} onChange={(event) => setPending(event.target.value)}>
        <option value="">请选择</option>{available.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
      </select>
      <button type="button" className="btn-primary small" disabled={!pending || busy} onClick={() => add(pending)}>加入</button>
    </div>}
    {!selected ? <p className="gorilla-project-empty settings-hint">还没有授权项目。添加项目后，可以打开查询或修改权限。当前仅公开答疑。</p> :
      <div className="gorilla-project-editor">
        <nav className="gorilla-project-list" aria-label="授权项目">
          {projects.map((project) => <button key={project.workspaceId} type="button" title={projectLabel(project.workspaceId)} aria-pressed={project.workspaceId === selected.workspaceId} onClick={() => setSelectedId(project.workspaceId)}><IconFolder /><span><strong>{projectLabel(project.workspaceId)}</strong><small>{summary(project)}</small></span></button>)}
        </nav>
        <div className="gorilla-project-detail" aria-label={`${projectLabel(selected.workspaceId)}权限`}>
          <header className="gorilla-project-toolbar">
            <div><h3>{projectLabel(selected.workspaceId)}</h3><p className="settings-hint">{summary(selected)}</p></div>
            <button type="button" className="btn-ghost small" disabled={busy} onClick={() => onChange(projects.filter((project) => project.workspaceId !== selected.workspaceId))}>移除项目</button>
          </header>
          {!workspace && <p className="settings-hint">项目已归档或移除。请移除这项授权后再保存。</p>}
          <div className="gorilla-permission-row">
            <label htmlFor={`${id}-project-visibility`}><strong>可用对话</strong><span>控制这个项目的权限在哪些对话里生效。</span></label>
            <select id={`${id}-project-visibility`} className="field" disabled={!enabled} value={selected.privateOnly ? "private" : "both"} onChange={(event) => edit({ ...selected, privateOnly: event.target.value === "private" || undefined })}>
              <option value="both">私聊和获准群聊</option><option value="private">仅私聊</option>
            </select>
          </div>
          <h4>查询</h4>
          {reads.map(([operation, label]) => <div key={operation} className="gorilla-permission-row">
            <label htmlFor={`${id}-${operation}`}><strong>{label.name}</strong><span>{label.hint}</span></label>
            <select id={`${id}-${operation}`} className="field" data-mode={selected.read.includes(operation) ? "allow" : "off"} disabled={!enabled} value={selected.read.includes(operation) ? "allow" : "off"} onChange={(event) => edit({ ...selected, read: event.target.value === "allow" ? [...selected.read, operation] : selected.read.filter((entry) => entry !== operation) })}>
              <option value="off">关闭</option><option value="allow">允许查看</option>
            </select>
          </div>)}
          {(selected.read.includes("file-search") || selected.read.includes("file-read") || selected.write["file-send"]) && <div className="gorilla-permission-row gorilla-permission-paths">
            <label htmlFor={`${id}-file-roots`}><strong>可访问的仓库目录</strong><span>每行一个 Git 相对目录，例如 Docs 或 Assets/Protocols。留空时允许整个项目的已提交内容。</span></label>
            <textarea id={`${id}-file-roots`} className="field" rows={3} disabled={!enabled} value={selected.fileRoots?.join("\n") ?? ""} onChange={(event) => edit({ ...selected, fileRoots: event.target.value.split("\n") })} />
          </div>}
          <h4>修改与发送</h4>
          {writes.map(([operation, label]) => <div key={operation} className="gorilla-permission-row">
            <label htmlFor={`${id}-${operation}`}><strong>{label.name}</strong><span>{label.hint}</span></label>
            <select id={`${id}-${operation}`} className="field" data-mode={selected.write[operation] ?? "off"} disabled={!enabled} value={selected.write[operation] ?? "off"} onChange={(event) => changeWrite(selected, operation, event.target.value)}>
              <option value="off">关闭</option><option value="confirm">每次确认</option>{operation !== "task-delete" && operation !== "task-run" && <option value="allow">直接执行</option>}
            </select>
          </div>)}
        </div>
      </div>}
  </section>;
}
