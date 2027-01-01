import { useState } from "react";
import type { BotGroup, BotRemovalPreview, StateSnapshot, StudioBot, Task } from "@amo-studio/protocol";
import { useLiveResource } from "../host/live.js";
import { HolderSwitchDialog } from "../task/HolderTag.js";
import { ReplaceLeadDialog } from "./LeadLifecycle.js";
import "./bot-removal.css";
import { call, type HostLink } from "../host/client.js";
import { ConfirmDialog } from "../lib/ConfirmDialog.js";
import { Modal } from "../lib/Modal.js";
import { BotDialogHeader } from "./BotDialogHeader.js";
import { BotGroupDialog } from "./BotGroupDialog.js";
import { BotAvatar } from "./BotAvatar.js";

export type BotEntity = { kind: "bot"; item: StudioBot } | { kind: "group"; item: BotGroup };
export type BotEntityEdit = { action: "rename" | "delete"; entity: BotEntity } | { action: "members"; entity: Extract<BotEntity, { kind: "group" }> };

export function BotEntityDialog({ link, bots, edit, onClose, onDeleted }: { link: HostLink; bots: readonly StudioBot[]; edit: BotEntityEdit; onClose(): void; onDeleted(entity: BotEntity): void }) {
  const { entity } = edit;
  const [name, setName] = useState(entity.item.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const group = entity.kind === "group";
  const params = { id: entity.item.id };
  const noun = group ? "团队" : " Bot";
  const removing = !group && edit.action === "delete";
  const [transfer, setTransfer] = useState<{ task: Task; state: StateSnapshot; bots: StudioBot[] }>();
  const [preview, setPreview, refresh] = useLiveResource<BotRemovalPreview | null>({
    initial: null, reset: true,
    load: removing ? () => call(link, "GET /api/bots/:id/removal", params) : null,
    reloadOn: (event): boolean => removing && (event.type === "task.upserted" || event.type === "bot-lead.changed" || event.type === "session.upserted" && (event.session.taskId === (entity.kind === "bot" && entity.item.taskId) || !!preview?.cards.some(c => c.id === event.session.taskId))),
    reloadDelay: 200, reloadStrategy: "throttle",
    onError: err => { setPreview(null); setError(String(err)); },
  }, [link.url, link.token, params.id, removing]);

  async function handover(id: string) {
    setBusy(true);
    setError("");
    try {
      const [state, candidates] = await Promise.all([call(link, "GET /api/state"), call(link, "GET /api/bots")]);
      const task = state.tasks.find(t => t.id === id && !t.archivedAt && t.holderBot?.id === params.id);
      if (!task || task.lead && task.botLead?.kind !== "appointed") throw new Error("任务归属已变化，请重新核对。");
      setTransfer({ task, state, bots: candidates });
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); refresh(); }
    finally { setBusy(false); }
  }

  async function apply(action: "rename" | "delete") {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      if (action === "delete") {
        if (group) await call(link, "DELETE /api/bot-groups/:id", params);
        else if (preview && !preview.blocked) await call(link, "POST /api/bots/:id/remove-preserving-tasks", params, { revision: preview.revision });
        else return;
        onDeleted(entity);
      } else {
        if (!name.trim()) return;
        await call(link, group ? "PATCH /api/bot-groups/:id" : "PATCH /api/bots/:id", params, { name });
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      if (removing) refresh();
    } finally { setBusy(false); }
  }

  if (edit.action === "members") return <BotGroupDialog link={link} bots={bots} group={edit.entity.item} onClose={onClose} onSaved={onClose} />;

  const problem = error && <p className="form-error" role="alert">{error}</p>;
  if (transfer) {
    const { task, state, bots } = transfer;
    const close = () => { setTransfer(undefined); setPreview(null); refresh(); };
    const directory = { link, tasks: state.tasks, profiles: state.profiles, bots };
    return task.botLead?.kind === "appointed"
      ? <ReplaceLeadDialog directory={directory} task={task} term={task.botLead.term} onClose={close} />
      : <HolderSwitchDialog {...directory} task={task} running={!!preview?.cards.find(c => c.id === task.id)?.busy} onClose={close} />;
  }
  if (edit.action === "delete") return <ConfirmDialog title={`删除${noun}`} action={preview?.cards.length ? "保留任务并删除" : "删除"} danger busy={busy} actionDisabled={removing && (!preview || !!preview.blocked)} onCancel={onClose} onConfirm={() => void apply("delete")}>
    {entity.kind === "group" ? <p>将删除「{entity.item.name}」及群聊记录。成员的会话和记忆会保留。</p>
      : <p>将删除 <BotAvatar botId={null} name={entity.item.name} avatar={entity.item.avatar} size={20}/> {entity.item.name} 的配置和记忆，并从团队中移除。历史回复仍可查看。</p>}
    {removing && !preview && !error && <p role="status">正在核对负责的任务…</p>}
    {!!preview?.cards.length && <>
      <strong>保留 {preview.cards.length} 张未完成任务卡</strong>
      <div className="bot-removal-cards">{preview.cards.map(card => <div key={card.id}>
        <div><strong>{card.title}</strong><div className="dim">{[card.topic, card.lead ? "主控" : "执行", card.busy ? "运行或排队中" : card.column === "review" ? "待验收" : "删除后待接手"].filter(Boolean).join(" · ")}</div></div>
        {(card.lead || card.column !== "review" && card.column !== "done") && <button type="button" className="btn-ghost small" disabled={busy} onClick={() => void handover(card.id)}>{card.lead ? "换任" : "转交"}</button>}
      </div>)}</div>
      <p className="side-note">可先逐张转交。其余任务和交付保留在原专题，主控与下属关系不变。</p>
    </>}
    {preview?.blocked && <p role="status" className="form-error">{preview.blocked}</p>}
    {problem}
  </ConfirmDialog>;

  const title = `重命名${noun}`;
  return <Modal portal label={title} className="bot-dialog" backdropClassName="bot-backdrop" busy={busy} onClose={onClose} onSubmit={(event) => { event.preventDefault(); void apply("rename"); }}>
    <BotDialogHeader title={title} busy={busy} onClose={onClose} />
    <label className="bot-form-field">{group ? "团队名称" : "Bot 名称"}<input className="field" autoFocus required maxLength={40} value={name} disabled={busy} onFocus={(event) => event.currentTarget.select()} onChange={(event) => setName(event.target.value)} /></label>
    {problem}
    <footer className="bot-dialog-actions">
      <button type="button" className="btn-ghost" onClick={onClose} disabled={busy}>取消</button>
      <button type="submit" className="btn-primary" disabled={busy || !name.trim() || name.trim() === entity.item.name}>保存</button>
    </footer>
  </Modal>;
}
