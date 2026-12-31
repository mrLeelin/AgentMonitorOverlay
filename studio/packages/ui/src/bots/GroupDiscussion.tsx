import { useState, type ReactNode } from "react";
import { MessagesSquare, X } from "lucide-react";
import { acceptsBotMessages, type BotGroupPost, type BotRequest, type DiscussionInput, type DiscussionPreview, type DiscussionSource } from "@amo-studio/protocol";
import { call, type HostLink } from "../host/client.js";
import { useSettings } from "../settings/useSettings.js";
import { attachmentUrl } from "../lib/attachments.js";
import { Modal } from "../lib/Modal.js";
import { showError, showToast } from "../lib/toast.js";
import { BotAvatar } from "./BotAvatar.js";
import { useBotGroups, useBots } from "./roster.js";
import { appendOutcomeDraft } from "./outcomeDraft.js";
import "./groupWork.css";

export function Discuss({ link, source, text, image, trigger }: {link: HostLink; source: DiscussionSource; text: string; image?:string; trigger?(open: () => void): ReactNode}) {
  const [open, set] = useState(false);
  const settings = useSettings(link);
  if (!settings || !settings.botsEnabled || settings.disabledFeatures.includes("botGroupWork")) return null;
  return <>
    {trigger ? trigger(() => set(true)) : <button type="button" className="btn-ghost small gw-discuss" onClick={()=>set(true)}><MessagesSquare size={14}/>发到群里讨论</button>}
    {open && <DiscussionDialog link={link} origin={source} original={text} image={image} close={()=>set(false)}/>}
  </>;
}

function DiscussionDialog({link,origin,original,image,close}:{link:HostLink;origin:DiscussionSource;original:string;image?:string;close():void}) {
  const groups = useBotGroups(link), bots = useBots(link);
  const [source] = useState(origin);
  const [postId] = useState(() => crypto.randomUUID());
  const [groupId, pick] = useState<string>();
  const group = groupId ? groups.find(g=>g.id===groupId) : groups.length===1 ? groups[0] : undefined;
  const members = bots.filter(b => group?.memberIds.includes(b.id) && acceptsBotMessages(b));
  const [ids, choose] = useState<string[]>([]);
  const [text, edit] = useState(original.slice(0,6000)), [includeImage, attach] = useState(false);
  const [busy, block] = useState(false), [error, fail] = useState("");
  const [ready, confirm] = useState<{plan:DiscussionPreview; data:DiscussionInput}>();
  async function submit() {
    if (!group || !ids.length || !text.trim() || busy) return;
    block(true); fail("");
    try {
      if (!ready) {
        const data = {source,groupId:group.id,postId,targetIds:ids,text,includeImage};
        const plan = await call(link,"POST /api/bot-discussions/preview",{},data);
        confirm({plan,data});
      } else {
        await call(link,"POST /api/bot-discussions/send",{},{...ready.data,revision:ready.plan.revision});
        close();
        showToast({text:"已发到「" + group.name + "」，可在群中选一条回复带回。"});
        window.dispatchEvent(new CustomEvent("amo:open-discussion-group",{detail:group.id}));
      }
    } catch (e) { fail(e instanceof Error ? e.message : String(e)); confirm(undefined); }
    finally { block(false); }
  }
  return <Modal portal placementKey="group-discussion" label="发到群里讨论" backdropClassName="gw-over-outcome" className="gw-dialog gw-work-studio" busy={busy} closeOnBackdrop={false} onClose={close}>
    <header className="gw-studio-head">
      <span className="gw-head-badge" aria-hidden="true"><MessagesSquare size={17}/></span>
      <div className="gw-head-text">
        <strong>发到群里讨论</strong>
        <small>{ready ? "核对即将公开到群里的讨论摘要" : "摘录问题发到群聊，选定成员回复后可带回原处"}</small>
      </div>
      <button type="button" className="bot-icon-button" aria-label="关闭" disabled={busy} onClick={close}><X size={17}/></button>
    </header>
    <div className="gw-studio-split">
      <div className="gw-studio-main">
        {ready ? <div className="gw-preview-box gw-review-message"><span className="gw-preview-label">将发送的内容</span><pre>{ready.plan.text}</pre></div> :
          <label className="gw-label gw-req-field"><span>公开内容</span><textarea value={text} autoFocus disabled={busy} rows={7} maxLength={6000} className="field"
            placeholder="写清要讨论的问题，只保留必要的摘录" onChange={e=>edit(e.target.value)}/></label>}
        {image && !ready && <label className="gw-tree-card"><input type="checkbox" checked={includeImage} disabled={busy} onChange={e=>attach(e.target.checked)}/>
          <span className="gw-tree-copy"><strong>附上此版图片快照</strong><small>随讨论消息一并展示给群成员</small></span></label>}
        {(ready?.plan.image || includeImage && image) && <img className="gw-image" src={attachmentUrl(link,ready?.plan.image ?? image!)} alt="本次讨论的快照"/>}
        {!image && source.kind==="outcome" && <small>只发文字和版本标记，不附当前文件。要附图，请先保存图片快照。</small>}
      </div>
      <aside className="gw-studio-rail" aria-label="讨论对象">
        <label className="gw-label"><span>讨论群</span><select className="field" value={group?.id ?? ""} disabled={busy || !!ready} onChange={e=>{pick(e.target.value); choose([]);}}>
          <option value="" disabled>选择团队</option>
          {groups.map(g=><option key={g.id} value={g.id}>{g.name}</option>)}
        </select></label>
        {!groups.length && <small>请先点击侧栏「机器人团队」旁的加号创建团队。</small>}
        {group && <div className="gw-rail-section gw-rail-grow"><span className="gw-rail-heading">邀请谁回复</span>
          <div className="gw-scroll gw-check-list">{members.map(b=><label key={b.id} className="gw-tree">
            <input type="checkbox" disabled={busy || !!ready} checked={ids.includes(b.id)} onChange={e=>choose(e.target.checked?[...ids,b.id]:ids.filter(id=>id!==b.id))}/>
            <BotAvatar botId={null} name={b.name} avatar={b.avatar} size={22}/><span>{b.name}</span>
          </label>)}</div></div>}
        <div className="gw-summary gw-notice">群成员都能看到公开内容，以后加入的成员也可能读到。仅勾选的成员收到本次提问。请删去私密信息。</div>
      </aside>
    </div>
    {error && <p role="alert" className="form-error">{error}</p>}
    <footer className="gw-studio-foot"><small>{ready?.plan.version || "只讨论，不开工"}</small>
      <button className="btn-ghost" type="button" disabled={busy} onClick={()=>{if (ready) confirm(undefined); else close();}}>{ready?"返回修改":"取消"}</button>
      <button className="btn-primary" type="button" disabled={busy || !text.trim() || !group || !ids.length || ids.some(id=>!members.some(m=>m.id===id))}
        onClick={()=>void submit()}>{ready?"确认发到群里":"预览讨论"}</button>
    </footer>
  </Modal>;
}

export function BringBack({link,groupId,post,reply,open}:{link:HostLink;groupId:string;post:BotGroupPost;reply:BotRequest;open:(id:string,session?:string,bot?:string)=>void}) {
  const [busy,block] = useState(false);
  async function back() {
    block(true);
    try {
      const target=await call(link,"POST /api/bot-discussions/return",{},{groupId,postId:post.id,replyId:reply.id});
      appendOutcomeDraft(target);
      showToast({text:"所选意见已放入原会话草稿，尚未发送。"});
      open(target.taskId,target.sessionId,target.botId);
    } catch(e) { showError(e instanceof Error ? e.message : String(e)); }
    finally { block(false); }
  }
  return <button type="button" className="link-btn gw-adopt" disabled={busy} onClick={()=>void back()} title="只带回这条回复，先放进原会话草稿">
    {post.discussion?.kind==="chat" ? "带回原对话" : "带回原任务"}</button>;
}
