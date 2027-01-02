import { useEffect, useRef, useState } from "react";
import type { DeskCommand, DeviceResult, DeviceRight, DeviceSession } from "@amo-studio/protocol";
import { Bot, ChevronRight, Folder, Layers, ListChecks, MessagesSquare, Users } from "lucide-react";
import { alive, boardLabels, reason, requestId, type Bridge, type Card, type Connection } from "./model.js";
import type { Start } from "./Task.js";
import { botAvatarHue, botAvatarSrc } from "../bots/BotAvatar.js";

export type Batch={current:import("./model.js").FocusTarget;count:number;next():void;exit():void};
export function BatchBar({batch}:{batch?:Batch}){
  return batch?<div className="pf-queue">连续处理 · 剩余 {batch.count} 项<button onClick={batch.next}>跳过</button><button onClick={batch.exit}>退出</button></div>:null;
}
export interface Hub {
  batch?:Batch;
  delivery?:string;
  bridge:Bridge;
  cards:Card[];
  connections:Connection[];
  back():void;
  open(card:Card, session?:DeviceSession):void;
  start(input:Start):void;
  sync(c:Connection):Promise<void>;
  message(note:string):void;
  enter(c:Connection,reply:DeviceResult):void;
}
export const has=(c:Connection,right:DeviceRight)=>alive(c)&&!!c.data?.rights.includes(right);
export function sendDesk(bridge:Bridge,c:Connection,command:DeskCommand) {
  if(!alive(c)||!c.data?.directory?.personal)throw new Error("请连接新版电脑，并在电脑上选择「我的设备」");
  const writing=!(command.type==="bot"||command.type==="group"||command.type==="workflow"||(command.type==="groupWork"||command.type==="groupFollow")&&!command.token);
  return bridge.run(c.peer.id,{op:"desk",command,requestId:writing?requestId():undefined});
}
export function useAction(hub:Hub) {
  const [busy,setBusy]=useState(false),[error,show]=useState("");
  const lock=useRef(false);
  async function run(c:Connection,command:DeskCommand,ok?:(result:DeviceResult)=>void) {
    if(lock.current)return;
    lock.current=true;setBusy(true);show("");
    try {
      const result=await sendDesk(hub.bridge,c,command);
      await hub.sync(c);
      ok?.(result);
      if(result.sessionId)hub.enter(c,result);
    } catch(e){show(reason(e));}
    finally{lock.current=false;setBusy(false);}
  }
  return {run,busy,error,show};
}
export function useDetail(hub:Hub,c:Connection,type:"group"|"bot"|"workflow",id:string) {
  const [value,set]=useState<DeviceResult>();
  const [error,warn]=useState("");
  const [key,load]=useState(0);
  const live=alive(c)&&!!c.data?.directory?.personal;
  useEffect(()=>{
    if(!live){set(undefined);return;}
    let ready=true,timer:number;
    const poll=async()=>{
      try{
        if(!document.hidden){
          const reply=await sendDesk(hub.bridge,c,{type,id});
          if(ready&&reply.scope===c.data?.scope){set(reply);warn("");}
        }
      }catch(e){if(ready)warn(reason(e));}
      if(ready)timer=window.setTimeout(poll,type==="group"?2800:6500);
    };
    void poll();
    return()=>{ready=false;clearTimeout(timer);};
  },[live,c.peer.id,c.data?.scope,type,id,key,hub.bridge]);
  return {value,error,reload:()=>load(n=>n+1)};
}
export const kindIcons={bot:Bot,topic:Layers,project:Folder,group:Users,task:ListChecks};
export function CardGlyph({row,size,avatar=row.bot?.avatar}:{row:Card;size:number;avatar?:string|null}) {
  const [broken,setBroken]=useState<string|null>(null);
  const Icon=kindIcons[row.kind];
  // Never load arbitrary addresses supplied by a paired device.
  const src=avatar?.startsWith("mascot:")||avatar?.startsWith("data:image/png;base64,")?botAvatarSrc(avatar):null;
  return <span className="hub-glyph" data-kind={row.kind} aria-hidden="true">
    {!row.bot?<Icon size={size}/>:src&&src!==broken?<img src={src} alt="" onError={()=>setBroken(src)}/>:
      <b style={{backgroundColor:`hsl(${botAvatarHue(row.title)} 48% 85%)`}}>{Array.from(row.title.trim())[0]||"?"}</b>}
  </span>;
}
export function Entry({row,hub,detail}:{row:Card;hub:Hub;detail?:string}) {
  const status=row.task?.archived?"已归档":row.task?boardLabels[row.task.column]:row.bot?.enabled===false?"已暂停":row.running?"执行中":"";
  return <button className="rw-line hub-entry" onClick={()=>hub.open(row)}>
    <CardGlyph row={row} size={19}/>
    <span className="rw-expand"><b>{row.title}</b><small>{detail||[row.topic||row.project,row.task?.holder?.name,status].filter(Boolean).join(" · ")}</small></span>
    {row.pending.length>0&&<span className="hub-attention">{row.pending.length} 待处理</span>}
    <ChevronRight size={17}/>
  </button>;
}
export function Sessions({card,hub}:{card:Card;hub:Hub}){
  return <>{card.sessions.filter(s=>!s.archived&&s.kind!=="sub").sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt)).map(s=>
    <button key={s.id} className="rw-line hub-entry" onClick={()=>hub.open(card,s)}>
      <MessagesSquare size={18}/><span className="rw-expand"><b>{s.id===card.bot?.homeSessionId?"主聊天":s.name||card.title}</b>
      <small>{s.snippet||card.connection.data?.catalog?.profiles.find(p=>p.id===s.profileId)?.name}</small></span>
      <ChevronRight size={16}/>
    </button>)}</>;
}
export function SelectComputer({targets,value,choose}:{targets:Connection[];value:string;choose:(id:string)=>void}){
  return <label>执行电脑<select value={value} onChange={e=>choose(e.target.value)}>{targets.map(c=><option key={c.peer.id} value={c.peer.id}>{c.peer.name} · {c.peer.address}</option>)}</select></label>;
}
export function MList({label,items,value,change,render,disabled}:{label:string;items:{id:string;name:string}[];value:string[];change:(v:string[])=>void;render?:(id:string,name:string)=>React.ReactNode;disabled?:boolean}){
  return <fieldset className="hub-multi" disabled={disabled}><legend>{label} · {value.length}</legend>
    {items.map(t=><label key={t.id} className="rw-option"><input type="checkbox" checked={value.includes(t.id)} onChange={e=>change(e.target.checked?[...value,t.id]:value.filter(v=>v!==t.id))}/>{render?.(t.id,t.name)??t.name}</label>)}
    {!items.length&&<small>暂无可选项</small>}
  </fieldset>;
}
