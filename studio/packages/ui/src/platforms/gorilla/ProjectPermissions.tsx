import { Fragment, useId, useState } from "react";
import { GORILLA_CHAT_READS, GORILLA_CHAT_WRITES, type GorillaChatRead, type GorillaChatWrite, type GorillaChatWriteMode, type GorillaProjectPermissions, type Workspace } from "@amo-studio/protocol";
import { IconPlus, IconTrash } from "../../chat/icons.js";
import { SettingSwitch } from "../../settings/SettingField.js";

const reads = Object.entries(GORILLA_CHAT_READS) as Array<[GorillaChatRead, (typeof GORILLA_CHAT_READS)[GorillaChatRead]]>;
const writes = Object.entries(GORILLA_CHAT_WRITES) as Array<[GorillaChatWrite, (typeof GORILLA_CHAT_WRITES)[GorillaChatWrite]]>;

type PermissionTab = "read" | "write";

export function ProjectPermissions({ projects, workspaces, peers, busy, onChange }: {
  peers: readonly { id: string; name: string }[];
  projects: readonly GorillaProjectPermissions[];
  workspaces: readonly Workspace[];
  busy: boolean;
  onChange(projects: GorillaProjectPermissions[]): void;
}) {
  const id = useId();
  const [selectedId, setSelectedId] = useState(projects[0]?.workspaceId);
  const [tab, setTab] = useState<PermissionTab>("read");
  const [adding, setAdding] = useState(false);
  const [pending, setPending] = useState("");
  const eligible = workspaces.filter((workspace) => !workspace.archivedAt && !workspace.builtin);
  const available = eligible.filter((workspace) => !projects.some((project) => project.workspaceId === workspace.id));
  const selected = projects.find((project) => project.workspaceId === selectedId) ?? projects[0];
  const workspace = eligible.find((candidate) => candidate.id === selected?.workspaceId);
  const enabled = !!workspace && !busy;
  const reviewers = selected?.consultBotIds ?? [];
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
    edit({ ...project, write, ...(operation === "bot-consult" && !write[operation] ? { consultBotIds: undefined } : {}) });
  }

  function changeRead(project: GorillaProjectPermissions, operation: GorillaChatRead, value: string) {
    const read = value === "allow" ? [...project.read, operation] : project.read.filter((key) => key !== operation);
    if (operation === "markdown-read" && value === "off") changeWrite({ ...project, read, docRoots: undefined }, "markdown-write", "off");
    else edit({ ...project, read });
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
      <div className="gorilla-project-detail" aria-label={`${projectLabel(selected.workspaceId)}权限`}>
        <div className="gorilla-project-toolbar">
          <div className="gorilla-chat-inline">
            <select aria-label="授权项目" className="field" value={selected.workspaceId} onChange={(event) => setSelectedId(event.target.value)}>
              {projects.map((project) => <option key={project.workspaceId} value={project.workspaceId}>{projectLabel(project.workspaceId)}</option>)}
            </select>
            <button type="button" className="btn-ghost small" disabled={busy} title="移除项目" aria-label="移除项目" onClick={() => onChange(projects.filter((project) => project.workspaceId !== selected.workspaceId))}><IconTrash /></button>
          </div>
          <label className="gorilla-chat-inline">可用对话
            <select className="field" disabled={!enabled} value={selected.privateOnly ? "private" : "both"} onChange={(event) => edit({ ...selected, privateOnly: event.target.value === "private" || undefined })}>
              <option value="both">私聊和获准群聊</option><option value="private">仅私聊</option>
            </select>
          </label>
        </div>
        {!workspace && <p className="settings-hint">项目已归档或移除。请移除这项授权后再保存。</p>}
        <div className="gorilla-chat-tabs">
          <button type="button" aria-pressed={tab === "read"} onClick={() => setTab("read")}>查询 <small>{selected.read.length} / {reads.length}</small></button>
          <button type="button" aria-pressed={tab === "write"} onClick={() => setTab("write")}>修改与发送 <small>{Object.keys(selected.write).length} / {writes.length}</small></button>
        </div>
        {tab === "read" ? <>
          {reads.map(([operation, label]) => <Fragment key={operation}><div className="gorilla-permission-row">
            <label htmlFor={`${id}-${operation}`}><strong>{label.name}</strong><span>{label.hint}</span></label>
            <SettingSwitch id={`${id}-${operation}`} checked={selected.read.includes(operation)} disabled={!enabled} onChange={(checked) => changeRead(selected, operation, checked ? "allow" : "off")} />
          </div>
          {operation === "markdown-read" && selected.read.includes(operation) && <div className="gorilla-permission-row gorilla-permission-paths">
            <label htmlFor={`${id}-doc-roots`}><strong>本地文档目录</strong><span>必填，每行一个项目相对目录。与已提交的仓库文件分开授权。</span></label>
            <textarea id={`${id}-doc-roots`} className="field" rows={2} placeholder="studio/plans" disabled={!enabled} value={selected.docRoots?.join("\n") ?? ""} onChange={(event) => edit({ ...selected, docRoots: event.target.value.split("\n") })} />
          </div>}
          </Fragment>)}
        </> : <>
          {writes.map(([operation, label]) => <Fragment key={operation}><div className="gorilla-permission-row">
            <label htmlFor={`${id}-${operation}`}><strong>{label.name}</strong><span>{label.hint}</span></label>
            <select id={`${id}-${operation}`} className="field" data-mode={selected.write[operation] ?? "off"} disabled={!enabled || (operation === "markdown-write" && !selected.read.includes("markdown-read"))} value={selected.write[operation] ?? "off"} onChange={(event) => changeWrite(selected, operation, event.target.value)}>
              <option value="off">关闭</option><option value="confirm">每次确认</option>{operation !== "task-delete" && operation !== "task-run" && <option value="allow">直接执行</option>}
            </select>
          </div>
          {operation === "bot-consult" && selected.write[operation] && <div className="gorilla-permission-row gorilla-permission-paths" role="group" aria-label="可咨询的 Bot">
            <strong>可咨询的 Bot（选 1 至 3 个）</strong>
            {!peers.length && <span className="settings-hint">没有其他可用的 Bot。</span>}
            {peers.map((bot) => <label key={bot.id} className="gorilla-consult-bot"><input type="checkbox" checked={reviewers.includes(bot.id)} disabled={!enabled || (reviewers.length >= 3 && !reviewers.includes(bot.id))} onChange={(event) => edit({ ...selected, consultBotIds: event.target.checked ? [...reviewers, bot.id] : reviewers.filter((peer) => peer !== bot.id) })} />{bot.name}</label>)}
            {reviewers.filter((peer) => !peers.some((bot) => bot.id === peer)).map((peer) => <label key={peer} className="gorilla-consult-bot"><input type="checkbox" checked disabled={!enabled} onChange={() => edit({ ...selected, consultBotIds: reviewers.filter((other) => other !== peer) })} />不可用，请取消选择：{peer}</label>)}
          </div>}
          </Fragment>)}
        </>}
        {(selected.read.includes("file-search") || selected.read.includes("file-read") || selected.write["file-send"]) && <div className="gorilla-permission-row gorilla-permission-paths">
            <label htmlFor={`${id}-file-roots`}><strong>可访问的仓库目录</strong><span>每行一个 Git 相对目录，例如 Docs 或 Assets/Protocols。留空时允许整个项目的已提交内容。</span></label>
            <textarea id={`${id}-file-roots`} className="field" rows={3} disabled={!enabled} value={selected.fileRoots?.join("\n") ?? ""} onChange={(event) => edit({ ...selected, fileRoots: event.target.value.split("\n") })} />
          </div>}
      </div>}
  </section>;
}
