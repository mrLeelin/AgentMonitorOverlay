import { useState } from "react";
import type { BotGroup, StudioBot } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { ConfirmDialog } from "../lib/ConfirmDialog.js";
import { Modal } from "../lib/Modal.js";
import { BotDialogHeader } from "./BotDialogHeader.js";
import { BotGroupDialog } from "./BotGroupDialog.js";
import { useLiveResource } from "../host/live.js";
import { LibraryEntryPoint } from "./BotLibrary.js";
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
  const check=edit.action==="delete"&&group;
  const [impact,,reload]=useLiveResource<{messages:number;knowledge:number;skills:number;pending:number;summaries:string[]}|null>({
    initial:null,reset:true,load:check?()=>call(link,"GET /api/bot-groups/:id/library-impact",params):null,
    reloadOn:e=>e.type==="bot-library.changed"||e.type==="bot-group-posts.changed"&&e.groupId===params.id,
    onError:()=>setError("暂时无法读取团队影响范围。"),
  },[link.url,link.token,params.id,check]);

  async function apply(action: "rename" | "delete") {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      if (action === "delete") {
        await call(link, group ? "DELETE /api/bot-groups/:id" : "DELETE /api/bots/:id", params);
        onDeleted(entity);
      } else {
        if (!name.trim()) return;
        await call(link, group ? "PATCH /api/bot-groups/:id" : "PATCH /api/bots/:id", params, { name });
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally { setBusy(false); }
  }

  if (edit.action === "members") return <BotGroupDialog link={link} bots={bots} group={edit.entity.item} onClose={onClose} onSaved={onClose} />;

  const problem = error && <p className="form-error" role="alert">{error}</p>;
  if (edit.action === "delete") return <ConfirmDialog title={`删除${noun}`} action="删除" danger busy={busy} actionDisabled={group&&!impact} onCancel={onClose} onConfirm={() => void apply("delete")}>
    {entity.kind==="group"?<>
      <p>将删除「{entity.item.name}」及其群聊记录。成员各自的会话可从 Bot 聊天记录查看。</p>
      {impact?<div className="gp-impact">
        <p>将删除 · {impact.messages} 条消息及相关回复，群设置一并清除。</p>
        <p>独立保留 · 已从本群整理 {impact.knowledge} 条知识、{impact.skills} 项技能，其中 {impact.pending} 项待确认。</p>
        {impact.summaries.length>0&&<details open><summary>尚未单独保存的讨论（最近 4 条）</summary>
          <ul>{impact.summaries.map((s,i)=><li key={i}>{s}</li>)}</ul>
          请先取消删除，回到原消息整理需要保留的结论。</details>}
        {!!(impact.knowledge+impact.skills)&&<LibraryEntryPoint link={link}/>}
      </div>:error?<button className="link-btn" type="button" onClick={()=>{setError("");reload();}}>重试</button>:<p>正在核对资料和讨论…</p>}
    </>:<p>将删除 <BotAvatar botId={null} name={entity.item.name} avatar={entity.item.avatar} size={20}/> {entity.item.name} 的配置和记忆，并从团队中移除。已保存的知识、技能及其他成员的分配保留。历史回复仍可查看。</p>}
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
