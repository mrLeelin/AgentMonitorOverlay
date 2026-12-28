import { useState } from "react";
import { MessagesSquare } from "lucide-react";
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

export function Discuss({ link, source, text, image }: {link: HostLink; source: DiscussionSource; text: string; image?:string}) {
  const [open, set] = useState(false);
  const settings = useSettings(link);
  if (!settings || !settings.botsEnabled || settings.disabledFeatures.includes("botGroupWork")) return null;
  return <>
    <button type="button" className="btn-ghost small gw-discuss" onClick={()=>set(true)}><MessagesSquare size={14}/>发到群里讨论</button>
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
  return <Modal portal label="发到群里讨论" backdropClassName="gw-over-outcome" className="gw-dialog" busy={busy} closeOnBackdrop={false} onClose={close}>
    <header><MessagesSquare size={18}/><strong>发到群里讨论</strong></header>
    <div className="gw-body">
      <label className="gw-label">讨论群<select className="field" value={group?.id ?? ""} disabled={busy || !!ready} onChange={e=>{pick(e.target.value); choose([]);}}>
        <option value="" disabled>选择群组</option>
        {groups.map(g=><option key={g.id} value={g.id}>{g.name}</option>)}
      </select></label>
      {!groups.length && <small>请先在机器人侧栏创建群组。</small>}
      {group && <><div className="gw-label">邀请谁回复</div>
        <div className="gw-scroll">{members.map(b=><label key={b.id} className="gw-tree">
          <input type="checkbox" disabled={busy || !!ready} checked={ids.includes(b.id)} onChange={e=>choose(e.target.checked?[...ids,b.id]:ids.filter(id=>id!==b.id))}/>
          <BotAvatar botId={null} name={b.name} avatar={b.avatar} size={22}/>{b.name}
        </label>)}</div></>}
      <div className="gw-summary">群成员都能看到公开内容，以后加入的成员也可能读到。仅勾选的成员收到本次提问。请删去私密信息。</div>
      {ready ? <pre>{ready.plan.text}</pre> : <label className="gw-label">公开内容<textarea value={text} autoFocus disabled={busy} rows={6} maxLength={6000} className="field"
        placeholder="写清要讨论的问题，只保留必要的摘录" onChange={e=>edit(e.target.value)}/></label>}
      {image && !ready && <label className="gw-tree"><input type="checkbox" checked={includeImage} disabled={busy} onChange={e=>attach(e.target.checked)}/>附上此版图片快照</label>}
      {(ready?.plan.image || includeImage && image) && <img className="gw-image" src={attachmentUrl(link,ready?.plan.image ?? image!)} alt="本次讨论的快照"/>}
      {!image && source.kind==="outcome" && <small>只发文字和版本标记，不附当前文件。要附图，请先保存图片快照。</small>}
    </div>
    {error && <p role="alert" className="form-error">{error}</p>}
    <footer><small>{ready?.plan.version || "只讨论，不开工"}</small>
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
