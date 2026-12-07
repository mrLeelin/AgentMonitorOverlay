import { useCallback, useEffect, useRef, useState } from "react";
import { PLANE_WORKTREE_RETENTION_DAYS, type PlaneWorktreeRetentionDays, type StudioWorktreeEntry, type StudioWorktreeState, type WorktreeSettings, type Workspace } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { openReview } from "../gitreview/open.js";
import { ConfirmDialog } from "../lib/ConfirmDialog.js";
import { Modal } from "../lib/Modal.js";
import { copyWorktreePath, isSharedWorktree, openWorktreeCode, openWorktreeDir, SHARED_KIND_LABELS, sortSharedWorktrees, useHasVsCode } from "../worktrees/ProjectSharedTrees.js";
import { SettingsPageActions } from "./PageActions.js";
import { SettingField } from "./SettingField.js";
import { WorktreesSettingsPanel } from "./WorktreesSettingsPanel.js";
import "./worktrees.css";

const STATES = { all: "全部", using: "正在使用", ready: "可删除", dirty: "有本地改动", unmerged: "待接入", blocked: "暂不可删",
  removing: "后台删除中", "remove-failed": "删除失败" } as const;
const KINDS = { task: "任务独立工作树", fork: "会话分支工作树", lead: "主控共享执行树", plane: "Plane 工单执行树", unity: "Unity 全量验收树" } as const;
const DATE = new Intl.DateTimeFormat("sv-SE", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

type WorktreeDialog = { entry: StudioWorktreeEntry; mode: "details" | "remove" | "force"; error?: string };
type WorktreeFilter = StudioWorktreeState | "all" | "removing" | "remove-failed";

function worktreeState(entry: StudioWorktreeEntry): Exclude<WorktreeFilter, "all"> {
  if (entry.removal) return entry.removal.error === undefined ? "removing" : "remove-failed";
  return entry.state;
}

function Time({ value }: { value: string }) {
  return <time dateTime={value}>{DATE.format(new Date(value))}</time>;
}

function Release({ entry }: { entry: StudioWorktreeEntry }) {
  return <>
    {entry.state === "using" ? <span className="worktree-muted">尚未释放</span> : entry.releasedAt ? <Time value={entry.releasedAt} /> : <span className="worktree-muted">暂无记录</span>}
    {entry.reclaimAt && <div className="worktree-muted">预计回收 <Time value={entry.reclaimAt} /></div>}
  </>;
}

function WorktreeDetails({ entry, error }: { entry: StudioWorktreeEntry; error?: string }) {
  const failure = error ?? entry.removal?.error;
  return <>
    <div className="worktree-dialog-path">{entry.path}</div>
    <dl className="worktree-facts">
      <dt>所属项目</dt><dd>{entry.workspace}</dd><dt>关联任务</dt><dd>{entry.owner}</dd><dt>类型</dt><dd>{KINDS[entry.kind]}</dd>
      <dt>分支</dt><dd>{entry.branch ?? "分离 HEAD"}</dd><dt>提交</dt><dd title={entry.head}><code>{entry.head.slice(0, 12)}</code></dd>
      <dt>释放时间</dt><dd><Release entry={entry} /></dd>
    </dl>
    <p className="worktree-hint" data-state={entry.state} role={failure === entry.reason ? "alert" : undefined}>{entry.reason}</p>
    {failure && failure !== entry.reason && <p className="form-error worktree-delete-error" role="alert">{failure}</p>}
    {!!entry.occupants.length && <ul className="worktree-occupants">
      {entry.occupants.map((occupant, index) => <li key={index}><span>{occupant.name}</span><span className="worktree-muted">{occupant.status}</span></li>)}
    </ul>}
  </>;
}

export function WorktreesPage({ link, retentionDays, worktreeSettings, workspaces = [], initialProject = "", onOpenTask }: {
  link: HostLink;
  retentionDays?: PlaneWorktreeRetentionDays | null;
  worktreeSettings?: WorktreeSettings;
  workspaces?: Workspace[];
  initialProject?: string;
  onOpenTask?: (taskId: string, sessionId?: string) => void;
}) {
  const [tab, setTab] = useState<"list" | "settings">("list");
  const [entries, setEntries] = useState<StudioWorktreeEntry[] | null>(null);
  const [filter, setFilter] = useState<WorktreeFilter>("all");
  const [project, setProject] = useState(initialProject);
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(false);
  const [working, setWorking] = useState(false);
  const [message, setMessage] = useState<{ text: string; error?: boolean }>();
  const [dialog, setDialog] = useState<WorktreeDialog>();
  const [policy, setPolicy] = useState<{ days: PlaneWorktreeRetentionDays | null }>();
  const vscode = useHasVsCode(link);
  const request = useRef(0);

  useEffect(() => {
    if (initialProject) setProject(initialProject);
  }, [initialProject]);

  const refresh = useCallback(async () => {
    const id = ++request.current;
    setLoading(true);
    try {
      const found = await call(link, "GET /api/worktrees");
      if (id === request.current) setEntries(found);
    } catch (error) {
      if (id === request.current) setMessage({ text: errorText(error), error: true });
    } finally {
      if (id === request.current) setLoading(false);
    }
  }, [link]);

  useEffect(() => {
    setEntries(null);
    setMessage(undefined);
    void refresh();
    return () => { request.current++; };
  }, [refresh]);

  useEffect(() => {
    const pending = entries?.filter(({ removal }) => removal && removal.error === undefined) ?? [];
    if (!pending.length) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const statuses = new Map((await call(link, "GET /api/worktrees/removals")).map((status) => [status.id, status]));
        if (!active) return;
        const completed = pending.filter(({ id }) => !statuses.has(id));
        const failed = pending.some(({ id }) => statuses.get(id)?.error !== undefined);
        if (completed.length || failed) {
          if (completed.length) setMessage({ text: completed.length === 1 ? `已删除工作树「${completed[0]!.name}」` : `已删除 ${completed.length} 棵工作树` });
          await refresh();
        }
      } catch {
        // A Host restart can temporarily interrupt polling.
      }
      if (active) timer = setTimeout(poll, 1500);
    }
    timer = setTimeout(poll, 1500);
    return () => { active = false; clearTimeout(timer); };
  }, [entries, link, refresh]);

  async function remove(entry: StudioWorktreeEntry, force = false) {
    setWorking(true);
    setMessage(undefined);
    try {
      const result = await call(link, "DELETE /api/worktrees/:id", { id: entry.id }, undefined, force ? { force: "true", head: entry.head, background: "true" } : undefined);
      setDialog(undefined);
      if (result.queued) {
        // Invalidate any list request started before the Host accepted this deletion.
        request.current++;
        setLoading(false);
        setFilter("all");
        setEntries((current) => {
          const rows = current ?? [];
          const pending = { ...entry, removal: { id: entry.id } };
          return rows.some(({ id }) => id === entry.id) ? rows.map((item) => item.id === entry.id ? pending : item) : [...rows, pending];
        });
      } else {
        setEntries((current) => current?.filter((item) => item.id !== entry.id) ?? []);
        setMessage({ text: `已删除工作树「${entry.name}」` });
        void refresh();
      }
    } catch (error) {
      setDialog({ entry, mode: "force", error: errorText(error) });
      void refresh();
    } finally {
      setWorking(false);
    }
  }

  async function savePolicy() {
    if (!policy) return;
    setWorking(true);
    setMessage(undefined);
    try {
      await call(link, "PUT /api/settings", {}, { planeWorktreeRetentionDays: policy.days });
      setPolicy(undefined);
      void refresh();
    } catch (error) {
      setMessage({ text: errorText(error), error: true });
    } finally { setWorking(false); }
  }

  const all = entries ?? [];
  const projects = new Map(all.map((entry) => [entry.workspaceId, entry.workspace]));
  const scoped = all.filter((entry) => !project || !projects.has(project) || entry.workspaceId === project);
  const counts = new Map<WorktreeFilter, number>([["all", scoped.length]]);
  for (const entry of scoped) {
    const state = worktreeState(entry);
    counts.set(state, (counts.get(state) ?? 0) + 1);
  }
  const query = search.trim().toLocaleLowerCase();
  const shown = scoped.filter((entry) => (filter === "all" || worktreeState(entry) === filter) &&
    [entry.name, entry.owner, entry.path, entry.branch, entry.workspace].some((text) => text?.toLocaleLowerCase().includes(query)));
  const workspacePaths = new Map(workspaces.map((workspace) => [workspace.id, workspace.path]));
  const sharedGroups = [...shown.filter(isSharedWorktree).reduce((map, entry) => {
    const group = map.get(entry.workspaceId) ?? { workspaceId: entry.workspaceId, workspace: entry.workspace, entries: [] as StudioWorktreeEntry[] };
    group.entries.push(entry);
    map.set(entry.workspaceId, group);
    return map;
  }, new Map<string, { workspaceId: string; workspace: string; entries: StudioWorktreeEntry[] }>()).values()].map((group) => ({
    ...group,
    entries: sortSharedWorktrees(group.entries),
  }));
  const selected = dialog && (all.find((entry) => entry.id === dialog.entry.id) ?? dialog.entry);

  return <section className="settings-section worktrees-page" aria-label="工作树管理">
    <SettingsPageActions>
      {tab === "list" && retentionDays !== undefined && <button type="button" className="btn-ghost small" onClick={() => { setMessage(undefined); setPolicy({ days: retentionDays }); }}>回收设置</button>}
      {tab === "list" && <button type="button" className="btn-ghost small" disabled={loading || working} onClick={() => { setMessage(undefined); void refresh(); }}>刷新状态</button>}
    </SettingsPageActions>
    <div className="worktree-tabs" role="tablist" aria-label="工作树视图">
      <button type="button" role="tab" aria-selected={tab === "list"} className="worktree-tab" onClick={() => setTab("list")}>工作树列表</button>
      <button type="button" role="tab" aria-selected={tab === "settings"} className="worktree-tab" onClick={() => setTab("settings")}>工作树设置</button>
    </div>
    {tab === "settings" ? (
      <WorktreesSettingsPanel link={link} value={worktreeSettings} workspaces={workspaces} retentionDays={retentionDays} onCleaned={() => { void refresh(); }} />
    ) : <>
    <div className="worktree-toolbar">
      <div role="group" aria-label="状态筛选" className="chips">
        {(Object.keys(STATES) as WorktreeFilter[]).filter((state) => state === filter || counts.has(state) || (state !== "removing" && state !== "remove-failed"))
          .map((state) => <button type="button" key={state} className="chip"
            aria-pressed={filter === state} onClick={() => setFilter(state)}>{STATES[state]} {counts.get(state) ?? 0}</button>)}
      </div>
      <div className="worktree-filters">
        <select className="field" aria-label="按项目筛选" value={projects.has(project) ? project : ""} onChange={(event) => setProject(event.target.value)}>
          <option value="">全部项目</option>
          {[...projects].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select>
        <input type="search" className="field" aria-label="搜索工作树" placeholder="搜索名称、分支或路径" value={search} onChange={(event) => setSearch(event.target.value)} />
      </div>
    </div>
    {message && <p className={message.error ? "form-error" : "settings-hint"} role={message.error ? "alert" : "status"}>{message.text}</p>}
    {sharedGroups.length > 0 && (
      <section className="worktree-shared-section" aria-label="项目级共享树" data-testid="worktree-shared-section">
        <div className="worktree-list-heading">
          <strong>项目级共享树</strong>
          <span className="worktree-muted">{sharedGroups.reduce((sum, group) => sum + group.entries.length, 0)} 棵 · 点击路径或按钮直接跳转</span>
        </div>
        <div className="worktree-shared-groups">
          {sharedGroups.map((group) => {
            const repoPath = workspacePaths.get(group.workspaceId);
            return (
              <div key={group.workspaceId} className="worktree-shared-project" data-testid={`worktree-shared-project-${group.workspaceId}`}>
                <div className="worktree-shared-project-head">
                  <div className="worktree-shared-project-title">
                    <strong>{group.workspace}</strong>
                    <span className="worktree-shared-badge">共享树 {group.entries.length}</span>
                    {repoPath && <code className="worktree-path" title={repoPath}>{repoPath}</code>}
                  </div>
                  {repoPath && (
                    <button type="button" className="btn-ghost small" onClick={() => openWorktreeDir(link, repoPath)}>
                      打开原项目目录
                    </button>
                  )}
                </div>
                <div className="worktree-shared-cards">
                  {group.entries.map((entry) => {
                    const state = worktreeState(entry);
                    const failure = entry.removal?.error;
                    const action = failure ? "重试删除" : "删除";
                    return (
                      <div key={entry.id} className="worktree-shared-card" data-kind={entry.kind}>
                        <div className="shared-tree-card-top">
                          <div className="shared-tree-card-name">
                            <button type="button" className="worktree-name" onClick={() => setDialog({ entry, mode: "details" })}>{entry.name}</button>
                            <span className="shared-tree-kind" data-kind={entry.kind}>{SHARED_KIND_LABELS[entry.kind]}</span>
                          </div>
                          <span className="worktree-status" data-state={state} title={failure}>{STATES[state]}</span>
                        </div>
                        <div className="shared-tree-path-row">
                          <button
                            type="button"
                            className="shared-tree-path-btn"
                            title={`点击在资源管理器中打开：${entry.path}`}
                            onClick={() => openWorktreeDir(link, entry.path)}
                          >
                            {entry.path}
                          </button>
                          <button type="button" className="btn-ghost small" onClick={() => copyWorktreePath(entry.path)}>复制</button>
                        </div>
                        <div className="worktree-shared-card-foot">
                          <span className="worktree-muted">
                            {entry.branch ?? "分离 HEAD"} · <code>{entry.head.slice(0, 7)}</code>
                            {entry.occupants.length > 0 ? ` · 占用：${entry.occupants.map((o) => o.name).join("、")}` : ""}
                          </span>
                          <div className="shared-tree-actions">
                            <button type="button" className="btn-ghost small shared-tree-primary" onClick={() => openWorktreeDir(link, entry.path)}>
                              打开目录
                            </button>
                            {vscode && (
                              <button type="button" className="btn-ghost small" onClick={() => openWorktreeCode(link, entry.path)}>
                                VS Code
                              </button>
                            )}
                            {entry.sessionId && (
                              <button
                                type="button"
                                className="btn-ghost small"
                                onClick={() => openReview({ workspaceId: entry.workspaceId, sessionId: entry.sessionId, worktreeSessionId: entry.sessionId })}
                              >
                                查看 Diff
                              </button>
                            )}
                            {entry.taskId && onOpenTask && (
                              <button type="button" className="btn-ghost small" onClick={() => onOpenTask(entry.taskId!, entry.sessionId)}>
                                跳到任务 →
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn-ghost small danger"
                              disabled={working || state === "removing"}
                              onClick={() => { setMessage(undefined); setDialog({ entry, mode: state === "ready" ? "remove" : "force" }); }}
                            >
                              {action}
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      </section>
    )}
    <div className="worktree-list-heading"><strong>已创建的工作树</strong><span className="worktree-muted" aria-live="polite">显示 {shown.length} / {scoped.length} 棵</span></div>
    {loading && entries === null ? <p className="settings-hint">读取工作树…</p> : shown.length ? (
      <div className="worktree-scroll" tabIndex={0} aria-label="工作树列表"><table className="worktree-table">
        <thead><tr><th scope="col">工作树 / 路径</th><th scope="col">项目</th><th scope="col">来源 / 归属</th><th scope="col">状态</th><th scope="col">释放时间</th><th scope="col">操作</th></tr></thead>
        <tbody>{shown.map((entry) => {
          const state = worktreeState(entry);
          const failure = entry.removal?.error;
          const action = failure ? "重试删除" : "删除";
          return <tr key={entry.id}>
          <td><button type="button" className="worktree-name" onClick={() => setDialog({ entry, mode: "details" })}>{entry.name}</button>
            <button type="button" className="worktree-path worktree-path-btn" title={`点击在资源管理器中打开：${entry.path}`} onClick={() => openWorktreeDir(link, entry.path)}>{entry.path}</button></td>
          <td>{entry.workspace}</td>
          <td>{entry.owner}<div className="worktree-muted">{KINDS[entry.kind]}</div></td>
          <td><span className="worktree-status" data-state={state} title={failure}>{STATES[state]}</span></td>
          <td><Release entry={entry} /></td>
          <td>
            <div className="worktree-row-actions">
              <button type="button" className="btn-ghost small" title={`在资源管理器中打开：${entry.path}`} onClick={() => openWorktreeDir(link, entry.path)}>打开目录</button>
              <button type="button" className="btn-ghost small danger" aria-label={`${action} ${entry.name}`}
                disabled={working || state === "removing"} onClick={() => { setMessage(undefined); setDialog({ entry, mode: state === "ready" ? "remove" : "force" }); }}>{action}</button>
            </div>
          </td>
        </tr>;
        })}</tbody>
      </table></div>
    ) : <p className="settings-hint">{entries === null && message?.error ? "暂时无法读取工作树。" : all.length ? "没有符合条件的工作树。" : "还没有 AMO 创建的工作树。"}</p>}
    <p className="settings-hint">释放时间是最后一项占用结束的时间。目录能否删除还取决于 Git 状态。</p>
    </>}

    {selected && dialog?.mode === "remove" && <ConfirmDialog title="删除工作树？" action="确认删除" danger busy={working}
      onCancel={() => setDialog(undefined)} onConfirm={() => void remove(selected)} testId="worktree-delete-confirm">
      <p>将删除这棵工作树的目录和 Git 工作树登记。分支、提交和任务历史会保留。</p>
      <div className="worktree-dialog-path">{selected.path}</div>
    </ConfirmDialog>}
    {selected && dialog?.mode === "force" && <ConfirmDialog key="force" title="强制删除工作树？" action="强制删除" danger busy={working}
      onCancel={() => setDialog(undefined)} onConfirm={() => void remove(selected, true)} testId="worktree-force-delete-confirm">
      <WorktreeDetails entry={selected} error={dialog.error} />
      <p>这会删除工作树目录、未提交的改动及本地文件。使用该目录的会话、终端或项目可能出错。Git 分支、当前提交和任务历史会保留。</p>
    </ConfirmDialog>}
    {selected && dialog?.mode === "details" && <Modal portal backdropClassName="confirm-backdrop" className="confirm-modal"
      label="工作树详情" onClose={() => setDialog(undefined)}>
      <span className="modal-title">{selected.name}</span>
      <WorktreeDetails entry={selected} />
      <div className="settings-row end">
        <button type="button" className="btn-ghost small" onClick={() => openWorktreeDir(link, selected.path)}>打开目录</button>
        <button type="button" className="btn-ghost small" onClick={() => copyWorktreePath(selected.path)}>复制路径</button>
        {selected.taskId && onOpenTask && (
          <button type="button" className="btn-ghost small" onClick={() => { setDialog(undefined); onOpenTask(selected.taskId!, selected.sessionId); }}>
            跳到任务 →
          </button>
        )}
        <button type="button" className="btn-ghost small" onClick={() => setDialog(undefined)}>关闭</button>
      </div>
    </Modal>}
    {policy && <Modal portal backdropClassName="confirm-backdrop" className="confirm-modal" label="工单工作树自动回收" busy={working} onClose={() => setPolicy(undefined)}>
      <span className="modal-title">工单工作树自动回收</span>
      <SettingField label="归档后多久回收" htmlFor="worktree-retention" hint="仅适用于已接入本地分支、专题已归档的 Plane 工单执行树。工作树被占用或有本地改动时保留目录。">
        <select className="field" id="worktree-retention" value={policy.days ?? ""} disabled={working}
          onChange={(event) => setPolicy({ days: PLANE_WORKTREE_RETENTION_DAYS.find((value) => String(value) === event.target.value) ?? null })}>
          <option value="">关闭自动回收</option>
          {PLANE_WORKTREE_RETENTION_DAYS.map((days) => <option key={days} value={days}>{days} 天后</option>)}
        </select>
      </SettingField>
      {message?.error && <p role="alert" className="form-error">{message.text}</p>}
      <div className="settings-row end"><button type="button" className="btn-ghost small" disabled={working} onClick={() => setPolicy(undefined)}>取消</button>
        <button type="button" className="btn-primary small" disabled={working} onClick={() => void savePolicy()}>保存设置</button></div>
    </Modal>}
  </section>;
}
