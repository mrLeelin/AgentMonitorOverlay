import { useState } from "react";
import type { Session } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { Modal } from "../lib/Modal.js";
import { ArchiveIcon, formatDay } from "./Archived.js";

const versions = (rows: Session[]) => rows.map(({ id, updatedAt }) => ({ id, updatedAt }));

export function ArchiveChildren({ taskId, link }: { taskId: string; link: HostLink }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [days, setDays] = useState(1);
  const [rows, setRows] = useState<Session[]>([]);
  const [picked, setPicked] = useState(new Set<string>());
  const [batch, setBatch] = useState<Session[]>([]);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const visible = rows.filter((s) => Date.parse(s.updatedAt) <= Date.now() - days * 86400000);
  const selected = visible.filter((s) => picked.has(s.id));
  const params = { id: taskId };
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try { await action(); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  }
  function preview() {
    setOpen(true);
    setMessage("");
    setRows([]);
    setPicked(new Set());
    void run(async () => setRows(await call(link, "GET /api/tasks/:id/archive-children", params)));
  }
  function archive() {
    void run(async () => {
      const result = await call(link, "POST /api/tasks/:id/archive-children", params, { days, selected: versions(selected) });
      setBatch(result);
      setMessage(`已归档 ${result.length} 个子会话。关闭后可在「已归档」中逐个恢复。`);
    });
  }
  function undo() {
    void run(async () => {
      const result = await call(link, "POST /api/tasks/:id/restore-children", params, { selected: versions(batch) });
      const skipped = batch.length - result.length;
      setBatch([]);
      setMessage(`已恢复 ${result.length} 个子会话。${skipped ? `另有 ${skipped} 个状态已变化，已跳过。` : ""}`);
    });
  }
  const close = () => { setOpen(false); setBatch([]); };
  return <>
    <button type="button" className="archived-toggle" onClick={preview}><ArchiveIcon size={14} />批量归档子会话</button>
    {open && <Modal portal label="批量归档子会话" className="archive-children" busy={busy} onClose={close}>
      <div data-dialog-grip="" className="archived-dialog-head"><ArchiveIcon size={18} /><span className="modal-title">批量归档子会话</span></div>
      {message ? <p className="archived-dialog-body" role="status">{message}</p> : <>
        <p className="archived-dialog-body">只列出本任务中已结束且没有下级的子会话和委派会话。运行中、待唤醒、有待处理消息或未完成目标的会话会保留。</p>
        <div className="archive-child-filters">
          <select aria-label="闲置时间" disabled={busy} value={days} onChange={(e) => { setDays(Number(e.target.value)); setPicked(new Set()); }}>
            {[0, 1, 3, 7, 14].map((n) => <option key={n} value={n}>{n ? `闲置至少 ${n} 天` : "不限闲置时间"}</option>)}
          </select>
          <button type="button" className="link-btn" disabled={busy} onClick={preview}>刷新</button>
          <label><input type="checkbox" disabled={busy || !visible.length} checked={!!visible.length && selected.length === visible.length}
            onChange={(e) => setPicked(new Set(e.target.checked ? visible.map((s) => s.id) : []))} /> 全选（{visible.length}）</label>
        </div>
        <div className="archive-child-list">
          {!visible.length && <p className="settings-hint">{busy ? "正在检查会话…" : "没有符合条件的子会话"}</p>}
          {visible.map((s) => <label key={s.id}>
            <input type="checkbox" disabled={busy} checked={picked.has(s.id)} onChange={(e) => {
              const next = new Set(picked);
              if (e.target.checked) next.add(s.id); else next.delete(s.id);
              setPicked(next);
            }} />
            <span title={s.title}>{s.title || "未命名会话"}</span>
            <small>{s.kind === "sub" ? "子会话" : "委派"} · {formatDay(s.updatedAt)}</small>
          </label>)}
        </div>
      </>}
      {error && <div role="alert" className="error">{error}</div>}
      <div className="archived-dialog-actions">
        <button type="button" className="btn-ghost" disabled={busy} onClick={close}>{message ? "关闭" : "取消"}</button>
        {batch.length > 0 && <button type="button" className="btn-primary" disabled={busy} onClick={undo}>撤销本次归档</button>}
        {!message && <button type="button" className="btn-primary" disabled={busy || !selected.length} onClick={archive}>归档所选（{selected.length}）</button>}
      </div>
    </Modal>}
  </>;
}
