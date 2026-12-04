import { useCallback, useEffect, useRef, useState } from "react";
import { PLANE_WORKTREE_RETENTION_DAYS, type PlaneWorktreeRetentionDays, type StudioWorktreeEntry, type StudioWorktreeState } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { ConfirmDialog } from "../lib/ConfirmDialog.js";
import { Modal } from "../lib/Modal.js";
import { SettingsPageActions } from "./PageActions.js";
import { SettingField } from "./SettingField.js";
import "./worktrees.css";

const STATES = { all: "全部", using: "正在使用", ready: "可删除", dirty: "有本地改动", unmerged: "待接入", blocked: "暂不可删" } as const;
const KINDS = { task: "任务独立工作树", fork: "会话分支工作树", lead: "主控共享执行树", plane: "Plane 工单执行树", unity: "Unity 全量验收树" } as const;
const DATE = new Intl.DateTimeFormat("sv-SE", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

function Time({ value }: { value: string }) {
  return <time dateTime={value}>{DATE.format(new Date(value))}</time>;
}

function Release({ entry }: { entry: StudioWorktreeEntry }) {
  return <>
    {entry.state === "using" ? <span className="worktree-muted">尚未释放</span> : entry.releasedAt ? <Time value={entry.releasedAt} /> : <span className="worktree-muted">暂无记录</span>}
    {entry.reclaimAt && <div className="worktree-muted">预计回收 <Time value={entry.reclaimAt} /></div>}
  </>;
}

function WorktreeDetails({ entry }: { entry: StudioWorktreeEntry }) {
  return <>
    <div className="worktree-dialog-path">{entry.path}</div>
    <dl className="worktree-facts">
      <dt>所属项目</dt><dd>{entry.workspace}</dd><dt>关联任务</dt><dd>{entry.owner}</dd><dt>类型</dt><dd>{KINDS[entry.kind]}</dd>
      <dt>分支</dt><dd>{entry.branch ?? "分离 HEAD"}</dd><dt>提交</dt><dd title={entry.head}><code>{entry.head.slice(0, 12)}</code></dd>
      <dt>释放时间</dt><dd><Release entry={entry} /></dd>
    </dl>
    <p className="worktree-hint" data-state={entry.state}>{entry.reason}</p>
    {!!entry.occupants.length && <ul className="worktree-occupants">
      {entry.occupants.map((occupant, index) => <li key={index}><span>{occupant.name}</span><span className="worktree-muted">{occupant.status}</span></li>)}
    </ul>}
  </>;
}

export function WorktreesPage({ link, retentionDays }: { link: HostLink; retentionDays?: PlaneWorktreeRetentionDays | null }) {
  const [entries, setEntries] = useState<StudioWorktreeEntry[] | null>(null);
  const [filter, setFilter] = useState<StudioWorktreeState | "all">("all");
  const [project, setProject] = useState("");
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(false);
  const [working, setWorking] = useState(false);
  const [message, setMessage] = useState<{ text: string; error?: boolean }>();
  const [dialog, setDialog] = useState<{ id: string; remove: boolean }>();
  const [policy, setPolicy] = useState<{ days: PlaneWorktreeRetentionDays | null }>();
  const request = useRef(0);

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

  async function remove(entry: StudioWorktreeEntry) {
    setWorking(true);
    setMessage(undefined);
    try {
      await call(link, "DELETE /api/worktrees/:id", { id: entry.id });
      setDialog(undefined);
      setEntries((current) => current?.filter((item) => item.id !== entry.id) ?? []);
      setMessage({ text: `已删除工作树「${entry.name}」` });
    } catch (error) {
      setDialog(undefined);
      setMessage({ text: errorText(error), error: true });
    } finally {
      setWorking(false);
      void refresh();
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
  const query = search.trim().toLocaleLowerCase();
  const shown = scoped.filter((entry) => (filter === "all" || entry.state === filter) &&
    [entry.name, entry.owner, entry.path, entry.branch, entry.workspace].some((text) => text?.toLocaleLowerCase().includes(query)));
  const selected = all.find((entry) => entry.id === dialog?.id);

  return <section className="settings-section worktrees-page" aria-label="工作树管理">
    <SettingsPageActions>
      {retentionDays !== undefined && <button type="button" className="btn-ghost small" onClick={() => { setMessage(undefined); setPolicy({ days: retentionDays }); }}>回收设置</button>}
      <button type="button" className="btn-ghost small" disabled={loading || working} onClick={() => { setMessage(undefined); void refresh(); }}>刷新状态</button>
    </SettingsPageActions>
    <div className="worktree-toolbar">
      <div role="group" aria-label="状态筛选" className="chips">
        {(Object.keys(STATES) as (keyof typeof STATES)[]).map((state) => <button type="button" key={state} className="chip"
          aria-pressed={filter === state} onClick={() => setFilter(state)}>{STATES[state]} {state === "all" ? scoped.length : scoped.filter((entry) => entry.state === state).length}</button>)}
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
    <div className="worktree-list-heading"><strong>已创建的工作树</strong><span className="worktree-muted" aria-live="polite">显示 {shown.length} / {scoped.length} 棵</span></div>
    {loading && entries === null ? <p className="settings-hint">读取工作树…</p> : shown.length ? (
      <div className="worktree-scroll" tabIndex={0} aria-label="工作树列表"><table className="worktree-table">
        <thead><tr><th scope="col">工作树 / 路径</th><th scope="col">项目</th><th scope="col">来源 / 归属</th><th scope="col">状态</th><th scope="col">释放时间</th><th scope="col">操作</th></tr></thead>
        <tbody>{shown.map((entry) => <tr key={entry.id}>
          <td><button type="button" className="worktree-name" onClick={() => setDialog({ id: entry.id, remove: false })}>{entry.name}</button>
            <code className="worktree-path" title={entry.path}>{entry.path}</code></td>
          <td>{entry.workspace}</td>
          <td>{entry.owner}<div className="worktree-muted">{KINDS[entry.kind]}</div></td>
          <td><span className="worktree-status" data-state={entry.state}>{STATES[entry.state]}</span></td>
          <td><Release entry={entry} /></td>
          <td><button type="button" className={`btn-ghost small${entry.state === "ready" ? " danger" : ""}`} aria-label={`删除 ${entry.name}`}
            disabled={working} onClick={() => setDialog({ id: entry.id, remove: true })}>删除</button></td>
        </tr>)}</tbody>
      </table></div>
    ) : <p className="settings-hint">{entries === null && message?.error ? "暂时无法读取工作树。" : all.length ? "没有符合条件的工作树。" : "还没有 AMO 创建的工作树。"}</p>}
    <p className="settings-hint">释放时间是最后一项占用结束的时间。目录能否删除还取决于 Git 状态。</p>

    {selected && dialog?.remove && selected.state === "ready" && <ConfirmDialog title="删除工作树？" action="确认删除" danger busy={working}
      onCancel={() => setDialog(undefined)} onConfirm={() => void remove(selected)} testId="worktree-delete-confirm">
      <p>将删除这棵工作树的目录和 Git 工作树登记。分支、提交和任务历史会保留。</p>
      <div className="worktree-dialog-path">{selected.path}</div>
    </ConfirmDialog>}
    {selected && (!dialog?.remove || selected.state !== "ready") && <Modal portal backdropClassName="confirm-backdrop" className="confirm-modal"
      label={dialog?.remove ? selected.state === "using" ? "工作树正在使用" : "当前不能删除工作树" : "工作树详情"} onClose={() => setDialog(undefined)}>
      <span className="modal-title">{dialog?.remove ? selected.state === "using" ? "工作树正在使用" : "当前不能删除工作树" : selected.name}</span>
      <WorktreeDetails entry={selected} />
      <div className="settings-row end"><button type="button" className="btn-ghost small" onClick={() => setDialog(undefined)}>{dialog?.remove ? "我知道了" : "关闭"}</button></div>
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
