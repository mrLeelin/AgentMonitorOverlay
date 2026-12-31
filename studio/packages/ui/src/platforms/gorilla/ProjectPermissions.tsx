import { movableDialog } from "../../lib/dialogMove.js";
import { useEffect, useId, useState } from "react";
import { GORILLA_CHAT_READS, GORILLA_CHAT_WRITES, type GorillaChatRead, type GorillaChatWrite, type GorillaChatWriteMode, type GorillaProjectPermissions, type Workspace } from "@amo-studio/protocol";
import { BotAvatar } from "../../bots/BotAvatar.js";
import { IconPlus } from "../../chat/icons.js";
import { SettingSwitch } from "../../settings/SettingField.js";

type PresetId = "readonly" | "doccollab" | "auto";

const PRESETS: Record<PresetId, { label: string; read: GorillaChatRead[]; write: Partial<Record<GorillaChatWrite, GorillaChatWriteMode>> }> = {
  readonly: {
    label: "只读答疑",
    read: ["markdown-read", "task-read", "task-detail", "topic-read", "topic-doc-read", "file-search", "file-read", "git-history"],
    write: {},
  },
  doccollab: {
    label: "文档协作",
    read: ["markdown-read", "task-read", "task-detail", "topic-read", "topic-doc-read", "file-search", "file-read", "git-history"],
    write: { "markdown-write": "allow", "topic-create": "confirm", "task-create": "confirm", "note-add": "allow", "file-send": "allow" },
  },
  auto: {
    label: "自动维护",
    read: ["markdown-read", "task-read", "task-detail", "topic-read", "topic-doc-read", "file-search", "file-read", "git-history"],
    write: { "markdown-write": "allow", "topic-create": "allow", "task-create": "allow", "task-edit": "confirm", "task-move": "allow", "note-add": "allow", "file-send": "allow" },
  },
};

type GroupDef = {
  id: "docs" | "tasks" | "repo" | "advanced";
  title: string;
  collapsible?: boolean;
  reads: GorillaChatRead[];
  writes: Array<{ key: GorillaChatWrite; ownerOnly?: boolean; confirmOnly?: boolean; dependsOn?: GorillaChatRead }>;
};

const GROUPS: readonly GroupDef[] = [
  {
    id: "docs",
    title: "方案与文档",
    reads: ["markdown-read", "topic-doc-read"],
    writes: [
      { key: "markdown-write", dependsOn: "markdown-read" },
      { key: "bot-consult", ownerOnly: true },
    ],
  },
  {
    id: "tasks",
    title: "任务与专题",
    reads: ["task-read", "task-detail", "topic-read"],
    writes: [
      { key: "topic-create" },
      { key: "task-create" },
      { key: "task-edit" },
      { key: "task-move" },
      { key: "note-add" },
    ],
  },
  {
    id: "repo",
    title: "代码仓库与文件",
    reads: ["file-search", "file-read", "git-history"],
    writes: [{ key: "file-send" }],
  },
  {
    id: "advanced",
    title: "高级执行与清理（默认关闭）",
    collapsible: true,
    reads: [],
    writes: [
      { key: "task-assign" },
      { key: "task-run", confirmOnly: true },
      { key: "task-delete", confirmOnly: true },
    ],
  },
];

function detectPreset(project: GorillaProjectPermissions): PresetId | "custom" {
  for (const [id, preset] of Object.entries(PRESETS) as Array<[PresetId, (typeof PRESETS)[PresetId]]>) {
    const readMatch = project.read.length === preset.read.length && preset.read.every((key) => project.read.includes(key));
    const writeKeys = Object.keys(project.write) as GorillaChatWrite[];
    const presetKeys = Object.keys(preset.write) as GorillaChatWrite[];
    const writeMatch = writeKeys.length === presetKeys.length && presetKeys.every((key) => project.write[key] === preset.write[key]);
    if (readMatch && writeMatch) return id;
  }
  return "custom";
}

export function ProjectPermissions({ projects, workspaces, peers, busy, onChange }: {
  peers: readonly { id: string; name: string; avatar?: string | null }[];
  projects: readonly GorillaProjectPermissions[];
  workspaces: readonly Workspace[];
  busy: boolean;
  onChange(projects: GorillaProjectPermissions[], immediate?: boolean): void;
}) {
  const id = useId();
  const [drawerId, setDrawerId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [pending, setPending] = useState("");
  const eligible = workspaces.filter((workspace) => !workspace.archivedAt && !workspace.builtin);
  const available = eligible.filter((workspace) => !projects.some((project) => project.workspaceId === workspace.id));
  const active = projects.find((project) => project.workspaceId === drawerId) ?? null;
  const activeWorkspace = eligible.find((candidate) => candidate.id === active?.workspaceId);
  const enabled = !!activeWorkspace && !busy;
  const projectLabel = (workspaceId: string) => workspaces.find((entry) => entry.id === workspaceId)?.name ?? "项目已移除";

  useEffect(() => {
    if (!drawerId) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setDrawerId(null);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [drawerId]);

  function add(workspaceId: string) {
    if (!available.some((entry) => entry.id === workspaceId)) return;
    onChange([...projects, { workspaceId, read: [...PRESETS.doccollab.read], write: { ...PRESETS.doccollab.write } }], true);
    setPending("");
    setAdding(false);
  }

  function edit(next: GorillaProjectPermissions, immediate = true) {
    onChange(projects.map((project) => project.workspaceId === next.workspaceId ? next : project), immediate);
  }

  function applyPreset(project: GorillaProjectPermissions, presetId: PresetId) {
    const preset = PRESETS[presetId];
    edit({ ...project, read: [...preset.read], write: { ...preset.write }, consultBotIds: undefined }, true);
  }

  function changeRead(project: GorillaProjectPermissions, operation: GorillaChatRead, checked: boolean) {
    const read = checked ? [...new Set([...project.read, operation])] : project.read.filter((key) => key !== operation);
    if (operation === "markdown-read" && !checked) {
      const write = { ...project.write };
      delete write["markdown-write"];
      edit({ ...project, read, write }, true);
    } else {
      edit({ ...project, read }, true);
    }
  }

  function changeWrite(project: GorillaProjectPermissions, operation: GorillaChatWrite, mode: "off" | GorillaChatWriteMode) {
    const write = { ...project.write };
    if (mode === "off") delete write[operation];
    else write[operation] = mode;
    const consultBotIds = operation === "bot-consult"
      ? (mode === "off" ? undefined : project.consultBotIds?.length ? project.consultBotIds : peers[0] ? [peers[0].id] : undefined)
      : project.consultBotIds;
    edit({ ...project, write, consultBotIds }, true);
  }

  function togglePeer(project: GorillaProjectPermissions, botId: string) {
    const current = project.consultBotIds ?? [];
    const next = current.includes(botId)
      ? current.filter((peer) => peer !== botId)
      : current.length < 3 ? [...current, botId] : current;
    edit({ ...project, consultBotIds: next.length ? next : undefined }, true);
  }

  function remove(workspaceId: string) {
    if (drawerId === workspaceId) setDrawerId(null);
    onChange(projects.filter((project) => project.workspaceId !== workspaceId), true);
  }

  const showFileRoots = !!active && (active.read.includes("file-search") || active.read.includes("file-read") || !!active.write["file-send"]);

  return <>
  <section className="gc-section" aria-labelledby={`${id}-heading`}>
    <div className="gc-section-head">
      <h2 id={`${id}-heading`}>授权项目</h2>
      <span>选档位即可生效，需要细调单个权限时点右侧「细调」</span>
    </div>

    <div className="gc-card">
      {!projects.length ? <div className="gc-empty">还没有授权项目，当前仅做公开答疑。</div> : projects.map((project) => {
        const preset = detectPreset(project);
        const live = eligible.some((candidate) => candidate.id === project.workspaceId);
        const name = projectLabel(project.workspaceId);
        return <div key={project.workspaceId} className="gc-project-row">
          <div className="gc-project-left">
            <div className="gc-project-icon" aria-hidden="true">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" /></svg>
            </div>
            <div className="gc-project-meta">
              <strong>{name}</strong>
              <span>{live ? `${project.privateOnly ? "仅私聊" : "私聊和获准群"} · 读 ${project.read.length} · 改 ${Object.keys(project.write).length}` : "项目已归档或移除，请移出授权"}</span>
            </div>
          </div>
          <div className="gc-project-right">
            {live ? <>
              <div className="gc-seg" role="group" aria-label={`${name}权限档位`}>
                {(Object.entries(PRESETS) as Array<[PresetId, (typeof PRESETS)[PresetId]]>).map(([presetId, item]) => (
                  <button key={presetId} type="button" disabled={busy} aria-pressed={preset === presetId} onClick={() => applyPreset(project, presetId)}>{item.label}</button>
                ))}
                {preset === "custom" && <button type="button" aria-pressed="true" onClick={() => setDrawerId(project.workspaceId)}>自定义</button>}
              </div>
              <button type="button" className="btn-ghost small gc-tune-btn" onClick={() => setDrawerId(project.workspaceId)} aria-label={`细调 ${name} 权限`}>
                细调
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M9 18l6-6-6-6" /></svg>
              </button>
            </> : <button type="button" className="btn-ghost small gc-danger-ghost" disabled={busy} onClick={() => remove(project.workspaceId)}>移除项目</button>}
          </div>
        </div>;
      })}

      <div className="gc-add-bar">
        {!adding ? <button type="button" className="btn-ghost small" aria-controls={`${id}-add`} aria-expanded={adding} disabled={!available.length || busy} onClick={() => { setAdding(true); setPending(available[0]?.id ?? ""); }}>
          <IconPlus />添加项目
        </button> : <div className="gc-add-inline" id={`${id}-add`}>
          <select aria-label="选择要授权的本地项目" className="field" value={pending} disabled={busy} onChange={(event) => setPending(event.target.value)}>
            <option value="">请选择项目</option>
            {available.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
          </select>
          <button type="button" className="btn-primary small" disabled={!pending || busy} onClick={() => add(pending)}>加入</button>
          <button type="button" className="btn-ghost small" disabled={busy} onClick={() => { setAdding(false); setPending(""); }}>取消</button>
        </div>}
      </div>
    </div>

    <p className="gc-footnote">
      所有快捷档位默认关闭「执行与删除」类高危能力，仅做沟通、查进度与文档整理；如需启用可在「细调」底部单独打开。
    </p>
  </section>

    {active && <>
      <div className="gc-drawer-backdrop" onClick={() => setDrawerId(null)} />
      <aside ref={movableDialog} className="gc-drawer" role="dialog" aria-label={`${projectLabel(active.workspaceId)}权限`}>
        <header className="gc-drawer-head">
          <div>
            <h3>{projectLabel(active.workspaceId)}</h3>
            <span>所有单项权限改动均会自动保存</span>
          </div>
          <button type="button" className="btn-ghost small" onClick={() => setDrawerId(null)} aria-label="关闭细调">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M18 6L6 18M6 6l12 12" /></svg>
          </button>
        </header>

        <div className="gc-drawer-body">
          <div className="gc-drawer-group">
            <div className="gc-drawer-group-title">可用对话</div>
            <div className="gc-card">
              <div className="gc-row">
                <div className="gc-row-label">
                  <strong>触发范围</strong>
                  <p>设为仅私聊时，群里无法查改该项目</p>
                </div>
                <div className="gc-seg" role="group" aria-label="可用对话">
                  <button type="button" disabled={!enabled} aria-pressed={!active.privateOnly} onClick={() => edit({ ...active, privateOnly: undefined }, true)}>私聊和获准群</button>
                  <button type="button" disabled={!enabled} aria-pressed={!!active.privateOnly} onClick={() => edit({ ...active, privateOnly: true }, true)}>仅私聊</button>
                </div>
              </div>
            </div>
          </div>

          {GROUPS.map((group) => {
            const activeWrites = group.writes.filter(({ key }) => !!active.write[key]).length;
            const content = <>
              {group.reads.map((operation) => {
                const label = GORILLA_CHAT_READS[operation];
                return <div key={operation} className="gc-row">
                  <label className="gc-row-label" htmlFor={`${id}-${operation}`}>
                    <strong>{label.name}</strong>
                    <p>{label.hint}</p>
                  </label>
                  <SettingSwitch id={`${id}-${operation}`} checked={active.read.includes(operation)} disabled={!enabled} onChange={(checked) => changeRead(active, operation, checked)} />
                </div>;
              })}

              {group.writes.map(({ key, ownerOnly, confirmOnly, dependsOn }) => {
                const label = GORILLA_CHAT_WRITES[key];
                const mode = active.write[key] ?? "off";
                const locked = !enabled || (!!dependsOn && !active.read.includes(dependsOn));
                return <div key={key} className="gc-row">
                  <div className="gc-row-label">
                    <strong>
                      {label.name}
                      {ownerOnly && <span className="gc-owner-badge">仅主人私聊</span>}
                      {confirmOnly && <span className="gc-lock-badge">仅限确认</span>}
                    </strong>
                    <p>{label.hint}</p>
                  </div>
                  <div className="gc-seg" role="group" aria-label={label.name}>
                    <button type="button" disabled={locked} aria-pressed={mode === "off"} onClick={() => changeWrite(active, key, "off")}>关</button>
                    <button type="button" disabled={locked} data-tone="confirm" aria-pressed={mode === "confirm"} onClick={() => changeWrite(active, key, "confirm")}>确认</button>
                    {!confirmOnly && <button type="button" disabled={locked} data-tone="allow" aria-pressed={mode === "allow"} onClick={() => changeWrite(active, key, "allow")}>直行</button>}
                  </div>
                </div>;
              })}

              {group.id === "docs" && active.write["bot-consult"] && <div className="gc-row gc-row-stack gc-row-tinted" role="group" aria-label="可咨询的 Bot">
                <div className="gc-row-label">
                  <strong>参与评审的本地 Bot（选 1 至 3 个）</strong>
                  <p>仅主人私聊触发，各评审一轮并汇总，不启动任务</p>
                </div>
                {!peers.length ? <span className="settings-hint">没有其他可用的 Bot。</span> : <div className="gc-chips">
                  {peers.map((bot) => {
                    const selected = !!active.consultBotIds?.includes(bot.id);
                    return <button key={bot.id} type="button" className={`gc-chip${selected ? " selected" : ""}`} disabled={!enabled || (!selected && (active.consultBotIds?.length ?? 0) >= 3)} aria-pressed={selected} onClick={() => togglePeer(active, bot.id)}>
                      <BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={18} />
                      <span>{bot.name}</span>
                    </button>;
                  })}
                  {(active.consultBotIds ?? []).filter((peer) => !peers.some((bot) => bot.id === peer)).map((peer) => (
                    <button key={peer} type="button" className="gc-chip selected" disabled={!enabled} aria-pressed="true" onClick={() => togglePeer(active, peer)}>不可用（点此取消）：{peer}</button>
                  ))}
                </div>}
                {!(active.consultBotIds?.length) && <span className="gc-warn">请至少选择 1 个 Bot，选好后自动保存。</span>}
              </div>}

              {group.id === "repo" && showFileRoots && <div className="gc-row gc-row-stack gc-row-tinted">
                <label className="gc-row-label" htmlFor={`${id}-file-roots`}>
                  <strong>限定仓库目录（选填）</strong>
                  <p>每行一个 Git 相对目录，例如 Docs 或 Assets/Protocols；留空允许整个项目的已提交内容</p>
                </label>
                <textarea id={`${id}-file-roots`} className="field" rows={2} disabled={!enabled} value={active.fileRoots?.join("\n") ?? ""} onChange={(event) => edit({ ...active, fileRoots: event.target.value.split("\n") }, false)} />
              </div>}
            </>;

            if (group.collapsible) {
              return <details key={group.id} className="gc-details" open={activeWrites > 0}>
                <summary>
                  <span>{group.title}</span>
                  <small>{activeWrites ? `已开启 ${activeWrites} / ${group.writes.length}` : "未开启"}</small>
                </summary>
                {content}
              </details>;
            }
            return <div key={group.id} className="gc-drawer-group">
              <div className="gc-drawer-group-title">{group.title}</div>
              <div className="gc-card">{content}</div>
            </div>;
          })}
        </div>

        <footer className="gc-drawer-foot">
          <button type="button" className="btn-ghost small gc-danger-ghost" disabled={busy} onClick={() => remove(active.workspaceId)}>移除此项目</button>
          <button type="button" className="btn-ghost small" onClick={() => setDrawerId(null)}>完成</button>
        </footer>
      </aside>
    </>}
  </>;
}
