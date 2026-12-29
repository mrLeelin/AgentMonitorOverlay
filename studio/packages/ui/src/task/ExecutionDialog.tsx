import { useEffect, useState } from "react";
import { batchScope } from "./executionChange.js";
import { ShieldAlert, ShieldCheck, X } from "lucide-react";
import { EXECUTION_HINTS, EXECUTION_LABELS, type ExecutionBatch, type ExecutionChange, type ExecutionMode } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { Modal } from "../lib/Modal.js";
import { ConfirmDialog } from "../lib/ConfirmDialog.js";
import { BotAvatar } from "../bots/BotAvatar.js";
import "../settings/execution-permissions.css";

type Preview = { request: ExecutionChange; lines: string[]; full: boolean };
const modeName = (mode?: ExecutionMode) => mode ? EXECUTION_LABELS[mode] : "沿用原设置";
const label = (value: ExecutionMode, network: boolean) => modeName(value) + (value === "full" ? "（可联网）" : network ? "（沙箱可联网）" : "（沙箱断网）");

export function ExecutionDialog({ link, taskId, onClose }: { link: HostLink; taskId: string; onClose(): void }) {
  const [problem, setProblem] = useState("");
  const [saving, setSaving] = useState(false);
  const [preview, setPreview] = useState<Preview>();
  const [selection, setSelected] = useState<string[]>();
  const [choice, setMode] = useState<ExecutionMode>();
  const [future, setFuture] = useState(false);
  const [data, setData, reload] = useLiveResource<ExecutionBatch | null>({
    initial: null, reset: true, load: () => call(link, "GET /api/tasks/:id/execution", { id: taskId }),
    onError: e => setProblem(e instanceof Error ? e.message : String(e)),
    reloadOn: e => e.type === "settings.updated" || e.type === "task.upserted" || e.type === "session.upserted",
    reloadDelay: 200,
  }, [link, taskId]);
  const futureLabel = data?.futureRevoked ? "待重新确认" : modeName(data?.future ?? data?.project);
  useEffect(() => {
    if (data?.futureRevoked) setFuture(false);
  }, [data?.futureRevoked]);
  const suggested = data?.scopeId === taskId && !data.futureRevoked ? data.future ?? data.project : undefined;
  const mode = choice ?? (suggested === "full" ? "full" : "standard");
  const { cards, selected, exceeds, checked, affected, pinned, invalid } = batchScope(data, taskId, selection, mode, future);
  useEffect(() => {
    if (preview && preview.request.revision !== data?.revision && !saving) {
      setPreview(undefined);
      setProblem("卡片或权限范围已变化，请重新预览。");
    }
  }, [preview, data?.revision, saving]);
  function plan(action: ExecutionChange["action"]) {
    if (!data || action === "apply" && invalid) return;
    const revision = data.revision;
    const changes = action === "undo" ? data.last?.restore ?? [] : action === "apply" ? affected.map(c => ({ id: c.id, mode })) : [];
    const lines = changes.flatMap(change => {
      const c = cards.find(row => row.id === change.id);
      return c ? [c.title + " · " + label(c.mode, c.network) + " → " + label(change.mode, c.sandboxNetwork) + (action === "apply" && checked.length === 1 ? "（单独固定）" : "") + (c.busy ? "，等待本轮结束" : "")] : [];
    });
    const next = action === "clearFuture" ? null : action === "undo" ? data.last?.future : action === "apply" && future ? mode : undefined;
    if (next !== undefined) lines.push("此任务以后新派的开发卡 · " + futureLabel + " → " + modeName(next ?? data.project));
    if (action === "apply") {
      for (const card of cards) {
        if (affected.includes(card)) continue;
        const reason = card.blocked ?? (exceeds(card) ? "超出接单范围" : card.fixed ? "已固定" : checked.includes(card) ? "档位相同" : "未选择");
        lines.push(card.title + " · 保留" + modeName(card.mode) + "（" + reason + "）");
      }
      if (data.scopeId === taskId && !future) lines.push("后续同项目开发卡 · 保留" + futureLabel);
    }
    if (action === "cancel") {
      lines.push("取消待生效的修改 · " + data.pending?.summary);
      for (const c of cards) if (data.pending?.ids.includes(c.id)) lines.push(c.title + " · 保留" + label(c.mode, c.network));
    }
    if (action === "undo" && data.last) lines.unshift("撤销 " + new Date(data.last.at).toLocaleString() + " 的调整 · " + data.last.summary);
    setPreview({ request: action === "apply" ? { action, ids: checked.map(c => c.id), mode, revision, future, replaceFixed: pinned } : { action, revision },
      lines, full: changes.some(c => c.mode === "full") || (next !== undefined && (next ?? data.project) === "full") });
  }
  async function submit(change: Preview) {
    if (saving || change.request.revision !== data?.revision) return;
    setSaving(true);
    setProblem("");
    try {
      setData(await call(link, "PATCH /api/tasks/:id/execution", { id: taskId }, change.request));
      setFuture(false);
      setSelected([]);
    } catch (e) { setProblem(e instanceof Error ? e.message : String(e)); reload(); }
    finally { setSaving(false); setPreview(undefined); }
  }
  const modeCards = [
    { key: "standard" as const, icon: ShieldCheck, hint: "修改和越界命令需审批" },
    { key: "full" as const, icon: ShieldAlert, hint: "可联网 · 直接执行命令", risky: true },
  ];
  return <Modal portal label="执行权限" className="execution-modal" testId="execution-dialog" onClose={onClose} busy={saving}>
    <div className="execution-modal-header">
      <div className="execution-modal-lead">
        <span className="execution-head-badge" aria-hidden="true"><ShieldCheck size={17} /></span>
        <div className="execution-modal-titles">
          <strong className="modal-title">执行权限</strong>
          <small>已有卡与后续派工分别选择。主控自身、只读审核和跨项目卡不变。</small>
        </div>
      </div>
      <button type="button" className="bot-icon-button" aria-label="关闭" disabled={saving} onClick={onClose}><X size={17} /></button>
    </div>
    <div className="execution-modal-body">
    {problem && <p className="error" role="alert">{problem}</p>}
    {!data && !problem && <p>正在读取执行卡…</p>}
    {data && <>
      {data.pending ? <div className="execution-receipt" role="status">
        {data.pending.reason ? "未生效 · " + data.pending.reason : "待生效 · " + data.pending.summary + "。等本轮和后台命令结束后整批应用。"}
        {data.pending.rootOnly ? <span>请从总主控查看整批范围。</span> : <button className="link-btn" onClick={() => plan("cancel")}>取消整批</button>}</div> : <>
        <div className="execution-mode-cards" role="group" aria-label="目标权限档位">
          {modeCards.map(({ key: m, icon: Icon, hint, risky }) => (
            <button key={m} type="button" className={`execution-mode-card${risky ? " is-risky" : ""}`} aria-pressed={mode === m} onClick={() => setMode(m)}>
              <span className="execution-mode-card-icon" aria-hidden="true"><Icon size={15} /></span>
              <strong>{EXECUTION_LABELS[m]}</strong>
              <small>{hint}</small>
            </button>
          ))}
        </div>
        <select className="execution-sr-only" aria-label="调整为" value={mode} onChange={e => setMode(e.target.value as ExecutionMode)}>
          {modeCards.map(({ key: m }) => <option key={m} value={m}>{EXECUTION_LABELS[m]}</option>)}
        </select>
        {data.scopeId === taskId && <div className="execution-head execution-cards-bar">
          <span className="execution-cards-title">选择要调整的执行卡</span>
          <div className="execution-quick-actions">
            <button type="button" className="btn-ghost small" onClick={() => setSelected(cards.filter(c => !c.blocked && !c.fixed && !exceeds(c)).map(c => c.id))}>选中未固定卡</button>
            <button type="button" className="btn-ghost small" onClick={() => { setSelected([]); setFuture(false); }}>清空</button>
          </div>
        </div>}
      </>}
      {!data.pending && (mode === "full" ? <div className="execution-risk-banner" role="note"><ShieldAlert size={15} aria-hidden="true" /><span>{EXECUTION_HINTS[mode]}</span></div> : <p className="settings-hint">{EXECUTION_HINTS[mode]}</p>)}
      <div className="execution-cards">
        {!cards.length && <p className="settings-hint">还没有未完成的执行卡。</p>}
        {cards.map(c => <label key={c.id} className={`execution-check${c.blocked ? " is-blocked" : ""}`}>
          <input type="checkbox" checked={data.pending ? data.pending.ids.includes(c.id) : !!checked.find(row => row.id === c.id)}
            disabled={!!c.blocked || !!data.pending || !selected.includes(c.id) && (exceeds(c) || checked.length > 0 && (pinned || c.fixed))}
            onChange={e => { setSelected(e.target.checked ? [...selected, c.id] : selected.filter(id => id !== c.id)); if (c.fixed) setFuture(false); }} />
          <span>{c.title}<small>{c.holder && <><BotAvatar botId={null} name={c.holder.name} avatar={c.holder.avatar} size={16} /> {c.holder.name} · </>}
            {c.blocked ?? (label(c.mode, c.network) + " · " + c.source + (c.fixed ? "（已固定）" : "") + (c.busy ? " · 运行中" : ""))}
            {!c.blocked && !data.pending && exceeds(c) && " · 超过机器人接单范围"}
            {c.pending && " → " + modeName(c.pending)}</small></span>
          {c.blocked && <span className="execution-blocked-tag">不可改</span>}
        </label>)}
      </div>
      {!data.pending && <>
        {data.scopeId === taskId && <label className="execution-check execution-future-check"><input type="checkbox" disabled={pinned} checked={future} onChange={e => setFuture(e.target.checked)} />本任务以后新派的同项目开发卡也用此权限</label>}
        {data.scopeId === taskId && data.futureRevoked && <p className="settings-hint" data-testid="execution-future-revoked" role="status">后续派工待重新确认。选好档位并勾选后续开发卡后，预览并确认授权。</p>}
        {data.future && !data.futureRevoked && data.scopeId === taskId && <div className="execution-head">后续派工 · {modeName(data.future)}
          <button type="button" className="link-btn" onClick={() => plan("clearFuture")}>恢复默认规则</button></div>}
      </>}
      {data.notice && <p className="settings-hint" role="status">{data.notice}</p>}
      {data.last && !data.pending && <div className="execution-receipt" role="status">上次生效 · {data.last.summary}
        {data.last.canUndo && !(data.futureRevoked && data.last.future !== undefined) && <button type="button" className="link-btn" onClick={() => plan("undo")}>撤销最近一批</button>}</div>}
      {!!data.history?.length && <details><summary>最近调整</summary>{data.history.map((h, i) =>
        <div key={i} className="execution-log"><strong>{new Date(h.at).toLocaleString()} · {h.summary}</strong>{h.lines.map((line, k) => <small key={k}>{line}</small>)}</div>)}</details>}
    </>}
    </div>
    {data && !data.pending && <div className="execution-head execution-footer"><small>已选 {checked.length} 张{checked.length === 1 ? " · 单独调整后将固定" : checked.length > 1 ? " · " + affected.length + " 张会改变" : ""}</small>
      <button className="btn-primary" type="button" disabled={invalid || saving} onClick={() => plan("apply")}>预览变更</button></div>}
    {preview && <ConfirmDialog title={preview.request.action === "cancel" ? "取消待生效修改" : "确认执行权限"} action="确认" danger={preview.full} busy={saving}
      onCancel={() => setPreview(undefined)} onConfirm={() => void submit(preview)}>
      {preview.full && <p>{EXECUTION_HINTS.full}</p>}
      <div className="execution-preview-lines">{preview.lines.map((s, i) => <div key={i}>{s}</div>)}</div>
      <p>有卡正在运行时，整批等待本轮和后台命令结束后再核对。已有审批不会自动通过，撤销权限调整不会撤销文件改动。</p>
    </ConfirmDialog>}
  </Modal>;
}
