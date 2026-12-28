import { useState } from "react";
import { ArrowUp, Check, CheckCheck, ChevronRight, CirclePause, FilePlus2, MessageCircle, MessagesSquare, Pause, Pencil, Play, Plus, Send, Users } from "lucide-react";
import type { DirectBotConfig, DirectBotItem, DirectBotPage, DeviceResult } from "@amo-studio/protocol";
import { ModelPicker } from "./ModelPicker.js";
import { Bar, Busy, Empty, IconButton, Sheet, Switch } from "./controls.js";
import { belongs, when, type Card, type Connection } from "./model.js";
import { CardGlyph, Entry, has, MList, SelectComputer, Sessions, useAction, useDetail, type Hub } from "./hub.js";

export function BotEditor({hub,targets,close,card,detail}:{hub:Hub;targets:Connection[];close:()=>void;card?:Card;detail?:DirectBotPage}){
  const [pc,select]=useState(targets[0]?.peer.id);
  const c=targets.find(t=>t.peer.id===pc);
  const catalog=c?.data?.catalog;
  const [initial]=useState(detail);
  const [form,edit]=useState<DirectBotConfig>(initial?.config??{name:"",purpose:"",workspaceId:null,profileId:"",allowGroupAsk:true});
  const patch=(v:Partial<DirectBotConfig>)=>edit(prev=>({...prev,...v}));
  const choices=catalog?.profiles.filter(p=>p.bots&&!p.unavailable&&(!["antigravity","pi"].includes(p.runtime||"")||p.id===initial?.config?.profileId))??[];
  const selected=form.profileId||choices[0]?.id;
  const {run,error,busy}=useAction(hub);
  const save=()=>{
    if(!c||!selected)return;
    void run(c,{type:"saveBot",id:card?.entityId,revision:initial?.revision,config:{...form,profileId:selected}},()=>{
      close();hub.message(card?"已更新机器人配置":"机器人已创建");
    });
  };
  return <Sheet title={card?"机器人设置":"新建机器人"} close={close}>
    <form className="rw-form" onSubmit={e=>{e.preventDefault();save();}}>
      {targets.length>1&&<SelectComputer targets={targets} value={pc!} choose={id=>{select(id);patch({workspaceId:null,profileId:"",model:null,effort:null,fast:null});}}/>}
      <label>名称<input aria-label="名称" placeholder="例如，项目助手" value={form.name} maxLength={40} onChange={e=>patch({name:e.target.value})}/></label>
      <label>职责<textarea aria-label="职责" rows={3} placeholder="说明它负责什么、什么时候需要问你" maxLength={8000} value={form.purpose} onChange={e=>patch({purpose:e.target.value})}/></label>
      <label>默认项目<select aria-label="默认项目" value={form.workspaceId??""} onChange={e=>patch({workspaceId:e.target.value||null})}>
        <option value="">未指定项目</option>{catalog?.projects.filter(p=>!p.common).map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
      <label>模型渠道<select aria-label="模型渠道" value={selected||""} onChange={e=>patch({profileId:e.target.value,model:null,effort:null,fast:null})}>{choices.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
      {selected&&c?.data?.modelPicker&&<ModelPicker bridge={hub.bridge} target={c} profileId={selected}
        value={{model:form.model??undefined,effort:form.effort??undefined,fast:form.fast??undefined}}
        onChange={v=>patch({model:v.model??null,effort:v.effort??null,fast:v.fast??null})}/>}
      {c&&!c.data?.modelPicker&&<small>此电脑尚不支持读取型号。当前机器人使用 {form.model||"电脑默认型号"}。</small>}
      <Switch title="允许群成员转问" value={!!form.allowGroupAsk} change={v=>patch({allowGroupAsk:v})}/>
      <small>{card?"切换渠道后，机器人聊天恢复只读。接单执行权限请在电脑端核对。":"新机器人默认只读，自动接单关闭。需要其他执行权限时请在电脑调整。"}</small>
      {!choices.length&&<div className="rw-alert">这台电脑上没有可用于新建只读机器人的渠道。</div>}
      {error&&<div className="rw-alert" role="alert">{error}</div>}
      <button className="rw-primary" disabled={!c||!form.name.trim()||!form.purpose.trim()||!selected||busy||!has(c,"configureBots")}>{busy?"正在保存…":card?"保存机器人设置":"创建机器人"}</button>
    </form>
  </Sheet>;
}

const itemLabel={planned:"计划中",working:"进行中",waiting:"等外部",needs_you:"等你决定",done:"已完成",canceled:"已取消"};
function WorkItem({item,card,hub,reload}:{item:DirectBotItem;card:Card;hub:Hub;reload:()=>void}){
  const {run,busy,error}=useAction(hub);
  const [text,edit]=useState("");
  const c=card.connection;
  const closed=item.status==="done"||item.status==="canceled";
  const session=card.sessions.find(s=>s.id===item.sessionId);
  function act(op:"answer"|"comment"|"canceled"|"done"|"planned") {
    if(op==="canceled"&&!confirm("取消事项「"+item.title+"」？"))return;
    void run(c,{type:"item",botId:card.entityId,id:item.id,version:item.version,op,text:op==="comment"||op==="answer"?text:undefined},()=>{edit("");reload();});
  }
  return <details className="hub-item" open={!!item.ask||undefined}>
    <summary><b>#{item.number} {item.title}</b><span className={item.ask?"hub-attention":""}>{itemLabel[item.status]}</span></summary>
    {item.description&&<p>{item.description}</p>}{item.doneMeans&&<p>完成标准 · {item.doneMeans}</p>}{item.waitNote&&<small>{item.waitNote}</small>}
    {item.comments.map((m,i)=><p key={m.at+i}><small>{m.by==="bot"?card.title:"你"} · {when(m.at)}</small>{m.text}</p>)}
    {item.ask&&<><strong>{item.ask.question}</strong><div className="hub-tags">{item.ask.options.map(o=><button key={o} aria-pressed={o===text} onClick={()=>edit(o)}>{o}</button>)}</div></>}
    {(has(c,"organize")||item.ask&&has(c,"send"))&&<textarea aria-label="事项回复" placeholder={item.ask?"填写决定或补充评论":"添加评论"} rows={2} value={text} maxLength={2000} onChange={e=>edit(e.target.value)}/>}
    <div className="hub-tags">
      {item.ask&&has(c,"send")&&<button className="rw-primary" disabled={busy||!text.trim()||!card.bot?.enabled} onClick={()=>act("answer")}>提交回答</button>}
      {has(c,"organize")&&<>
        <button disabled={busy||!text.trim()} onClick={()=>act("comment")}>评论</button>
        <button disabled={busy} onClick={()=>act(closed?"planned":"done")}>{closed?"重开":"标记完成"}</button>
        {!closed&&<button disabled={busy} onClick={()=>act("canceled")}>取消事项</button>}
      </>}
      {session&&<button onClick={()=>hub.open(card,session)}>相关对话</button>}
    </div>
    {error&&<p className="rw-alert">{error}</p>}
  </details>;
}

export function RobotPage({hub,card}:{hub:Hub;card:Card}){
  const c=card.connection,b=card.bot!;
  const [tab,select]=useState(b.waiting?"事项":"对话");
  const [edit,settings]=useState(false);
  const [message,compose]=useState<{fresh:boolean;suggestion?:string}>();
  const [text,write]=useState("");
  const {value,error:failure,reload}=useDetail(hub,c,"bot",b.id);
  const {error,run,busy,show}=useAction(hub);
  const detail=value?.bot;
  const tasks=hub.cards.filter(t=>t.kind==="task"&&belongs(t,card));
  const home=card.sessions.find(s=>s.id===b.homeSessionId&&!s.archived);
  const old=card.sessions.filter(s=>s.archived);
  const model=c.data?.catalog?.profiles.find(p=>p.id===b.profileId)?.name;
  const talk=has(c,"send")&&b.enabled&&!busy;
  function chat(){
    if(!text.trim()||!message)return;
    const done=()=>{write("");compose(undefined);reload();};
    if(message.suggestion)void run(c,{type:"suggestion",botId:b.id,id:message.suggestion,op:"adopt",text},done);
    else void run(c,{type:"botChat",id:b.id,newChat:message.fresh,text},done);
  }
  const suggestions=detail?.suggestions??[];
  return <div className="rw-layer">
    <Bar title={card.title} sub={c.peer.name+" · 机器人"} back={hub.back}>
      {has(c,"configureBots")&&detail?.config&&<IconButton name="机器人设置" icon={Pencil} onClick={()=>settings(true)}/>}
    </Bar>
    <div className="rw-scroll rw-board hub-bot">
      <div className="hub-profile"><CardGlyph row={card} size={27} avatar={b.avatar??detail?.avatar}/>
        <div className="rw-expand"><strong>{card.title}</strong><small>{card.project} · {model||"渠道不可用"}{b.model?" / "+b.model:""}</small></div>
        {has(c,"configureBots")?<button className="rw-link" disabled={busy} onClick={()=>{
          if(confirm((b.enabled?"暂停":"启用")+"「"+b.name+"」？"+(b.enabled?"已执行的任务不会自动停止。":"启用后会按电脑的日程和已有配置运行。")))
            void run(c,{type:"pauseBot",id:b.id,enabled:!b.enabled},reload);
        }}>{b.enabled?<Pause size={15}/>:<Play size={15}/>}{b.enabled?"暂停":"启用"}</button>:<small>{b.enabled?"已启用":"已暂停"}</small>}
      </div>
      {!b.enabled&&<p className="rw-alert">已暂停，仍可查看已有记录。{!has(c,"configureBots")?"请在电脑启用或授权配置机器人。":""}</p>}
      {detail?.config?.purpose&&<p className="hub-desc">{detail.config.purpose.slice(0,220)}</p>}
      {detail&&<small>聊天权限 · {detail.permission==="read-only"||detail.permission==="plan"?"只读":detail.permission||"机器人默认"}{detail.skillNames.length?"　技能 · "+detail.skillNames.join("、"):""}</small>}
      <div className="hub-primary">
        {(home||has(c,"send")&&has(c,"create"))&&<button className="rw-primary" disabled={!home&&!talk} onClick={()=>home?hub.open(card,home):compose({fresh:false})}><MessageCircle size={18}/>主聊天</button>}
        {has(c,"dispatch")&&has(c,"create")&&<button disabled={!b.enabled} onClick={()=>hub.start({computer:c.peer.id,botId:b.id,workspaceId:b.workspaceId||undefined})}><Send size={17}/>派任务</button>}
      </div>
      <div className="hub-tags">{["对话","任务","事项","建议"].map((name,index)=><button key={name} aria-pressed={tab===name} onClick={()=>select(name)}>{name} {[card.sessions.length,tasks.length,b.open,suggestions.length][index]}</button>)}</div>
      {(failure||error&&!message||c.error)&&<p className="rw-alert">{failure||error||c.error}</p>}
      {tab==="对话"&&<>
        {talk&&has(c,"create")&&<button className="rw-link" onClick={()=>compose({fresh:true})}><Plus size={17}/>新建聊天</button>}
        <Sessions card={card} hub={hub}/>
        {old.length>0&&<details><summary>已归档 · {old.length}</summary>{old.map(s=><button key={s.id} className="rw-line" onClick={()=>hub.open(card,s)}>{s.name||"历史会话"}</button>)}</details>}
        {!card.sessions.length&&<p className="rw-hint">还没有聊天。主聊天可持续追问，派任务会在项目中创建独立任务。</p>}
      </>}
      {tab==="任务"&&(tasks.length?tasks.map(t=><Entry key={t.key} row={t} hub={hub}/>):<p className="rw-hint">这位机器人还没有负责的任务。</p>)}
      {tab==="事项"&&(!detail?(failure||c.error?null:<Busy/>):detail.items.length?detail.items.map(i=><WorkItem hub={hub} card={card} item={i} key={i.id} reload={reload}/>):<p className="rw-hint">暂无待办事项</p>)}
      {tab==="建议"&&(suggestions.length?suggestions.map(a=><section className="hub-item" key={a.id}>
        <strong>{a.title}</strong><p>{a.reason}</p>
        {has(c,"organize")&&<div className="hub-tags"><button disabled={busy} onClick={()=>void run(c,{type:"suggestion",op:"dismiss",botId:b.id,id:a.id},reload)}>忽略</button>
          {talk&&has(c,"create")&&<button onClick={()=>{write(a.action);compose({fresh:true,suggestion:a.id});}}>采纳并编辑</button>}</div>}
      </section>):<p className="rw-hint">暂无新建议</p>)}
    </div>
    {edit&&<BotEditor card={card} detail={detail} targets={[c]} hub={hub} close={()=>{settings(false);reload();}}/>}
    {message&&<Sheet title={message.suggestion?"采纳建议":message.fresh?"新建机器人聊天":"主聊天"} close={()=>{compose(undefined);show("");write("");}}>
      <div className="rw-form"><p>{b.name} · {model} · {card.project}</p>
        <textarea aria-label="发给机器人" rows={5} maxLength={12000} value={text} placeholder="告诉机器人需要做什么" onChange={e=>write(e.target.value)}/>
        {error&&<p className="rw-alert">{error}</p>}
        <button className="rw-primary" disabled={!talk||!text.trim()} onClick={chat}><Send size={18}/>发送给机器人</button></div>
    </Sheet>}
  </div>;
}

export function GroupEditor({targets,close,hub,card}:{targets:Connection[];close():void;hub:Hub;card?:Card}){
  const [pc,choose]=useState(targets[0]?.peer.id);
  const [name,rename]=useState(card?.title||"");
  const [members,pick]=useState<string[]>(card?.group?.memberIds||[]);
  const c=targets.find(t=>t.peer.id===pc);
  const {run,busy,error}=useAction(hub);
  return <Sheet title={card?"编辑群组":"创建机器人群组"} close={close}>
    <div className="rw-form">
      {targets.length>1&&<SelectComputer targets={targets} value={pc!} choose={v=>{choose(v);pick([]);}}/>}
      <label>群组名称<input value={name} onChange={e=>rename(e.target.value)} maxLength={40}/></label>
      <MList label="群成员" value={members} items={c?.data?.directory?.bots??[]} change={pick}/>
      {error&&<p className="rw-alert">{error}</p>}
      <button className="rw-primary" disabled={!c||busy||!name.trim()||members.length<2} onClick={()=>void run(c!,{type:"saveGroup",id:card?.entityId,memberIds:members,name},close)}>保存群组</button>
    </div>
  </Sheet>;
}
export function GroupPage({hub,card}:{hub:Hub;card:Card}){
  const g=card.group!,c=card.connection;
  const [editing,edit]=useState(false),[message,write]=useState(""),[members,pick]=useState<string[]>([]);
  const [sheet,compose]=useState(false);
  const {value,error:problem,reload}=useDetail(hub,c,"group",g.id);
  const {run,busy,error}=useAction(hub);
  const targets=c.data?.directory?.bots.filter(b=>g.memberIds.includes(b.id)&&b.enabled)??[];
  return <div className="rw-layer">
    <Bar title={g.name} sub={c.peer.name+" · "+g.memberIds.length+" 位成员"} back={hub.back}>
      {has(c,"configureBots")&&<IconButton name="编辑群组" icon={Pencil} onClick={()=>edit(true)}/>}
    </Bar>
    <div className="rw-scroll rw-board">
      <div className="hub-tags">{hub.cards.filter(x=>x.connection.peer.id===c.peer.id&&x.bot&&g.memberIds.includes(x.entityId)).map(b=><button key={b.key} onClick={()=>hub.open(b)}><CardGlyph row={b} size={15}/>{b.title}</button>)}</div>
      {(problem||error)&&<p className="rw-alert">{problem||error}</p>}
      {value?.posts?.length?value.posts.map(p=><section key={p.id} className="hub-item">
        <small>{p.author||"你"} · {when(p.createdAt)}</small><p>{p.text}</p>
        {p.replies.map(r=><div key={r.botId}><b>{r.botName}</b><p>{r.result||({queued:"已排队",running:"正在回复",waiting:"等待处理",stopped:"已停止",failed:"回复失败",completed:"已完成"})[r.status]}</p>
        {has(c,"stop")&&["running","waiting","queued"].includes(r.status)&&<button disabled={busy} className="rw-link" onClick={()=>{if(confirm("停止此回复？"))void run(c,{type:"stopReply",id:g.id,postId:p.id,botId:r.botId},reload);}}>停止回复</button>}</div>)}
      </section>):<p className="rw-hint">暂无群组消息</p>}
    </div>
    {has(c,"dispatch")&&has(c,"send")&&<button className="rw-fab" onClick={()=>compose(true)}><Send size={18}/>发群消息</button>}
    {editing&&<GroupEditor card={card} hub={hub} targets={[c]} close={()=>edit(false)}/>}
    {sheet&&<Sheet title="发送到机器人群组" close={()=>compose(false)}><div className="rw-form">
      <MList label="接收机器人" items={targets} value={members} change={pick}/>
      <textarea aria-label="群消息" maxLength={12000} value={message} onChange={e=>write(e.target.value)} rows={4}/>
      {error&&<p className="rw-alert">{error}</p>}
      <button className="rw-primary" disabled={busy||!message.trim()||!members.length} onClick={()=>{
        if(confirm("发送给 "+members.length+" 个机器人？可能分别消耗模型额度。"))void run(c,{type:"post",id:g.id,text:message,targetIds:members},()=>{compose(false);write("");pick([]);reload();});
      }}>确认发送</button>
    </div></Sheet>}
  </div>;
}
