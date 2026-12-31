import { useMovableRef } from "../lib/dialogMove.js";
import { useEffect, useRef, type ReactNode } from "react";
import { ArrowLeft, Check, ChevronRight, LoaderCircle, X, type LucideIcon } from "lucide-react";
import type { DeviceSession } from "@amo-studio/protocol";
import { label, needs } from "./model.js";

export function IconButton({name,icon:Icon,onClick,disabled=false,flag=false}:{name:string;icon:LucideIcon;onClick:()=>void;disabled?:boolean;flag?:boolean}) {
  return <button type="button" className={"rw-icon"+(flag?" is-on":"")} title={name} aria-label={name} disabled={disabled} onClick={onClick}><Icon size={21}/></button>;
}
export function Bar({back,title,sub,children}:{back?:()=>void;title:string;sub?:ReactNode;children?:ReactNode}) {
  return <header className="rw-bar">{back&&<IconButton name="返回" icon={ArrowLeft} onClick={back}/>}
    <div className="rw-expand"><strong>{title}</strong>{sub&&<small>{sub}</small>}</div>{children}</header>;
}
export function State({s}:{s:DeviceSession}) {
  const tone=s.archived?"quiet":needs(s)?"attention":s.status==="running"?"run":s.status==="error"?"bad":"quiet";
  return <span className="rw-state" data-tone={tone}><i/>{label(s)}</span>;
}
export function Busy({text="正在连接"}:{text?:string}) {
  return <div className="rw-note" role="status"><LoaderCircle className="rw-spin" size={18}/>{text}</div>;
}
export function Empty({icon:Icon,title,hint,children}:{icon:LucideIcon;title:string;hint:string;children?:ReactNode}) {
  return <div className="rw-empty"><div><Icon size={32}/></div><strong>{title}</strong><p>{hint}</p>{children}</div>;
}
export function Sheet({title,close,children}:{title:string;close:()=>void;children:ReactNode}) {
  const dialog=useRef<HTMLDialogElement>(null);
  const movableRef = useMovableRef(dialog);
  const onClose=useRef(close); onClose.current=close;
  useEffect(()=>{
    const el=dialog.current!;
    el.showModal();
    const handler=(e:Event)=>{e.preventDefault();e.stopImmediatePropagation();onClose.current();};
    window.addEventListener("studio-back",handler,true);
    return ()=>{el.close();window.removeEventListener("studio-back",handler,true);};
  },[]);
  return <dialog ref={movableRef} aria-label={title} className="rw-sheet" onCancel={e=>{e.preventDefault();close();}} onClick={e=>{if(e.target===e.currentTarget)close();}}>
    <section><header data-dialog-grip=""><h2>{title}</h2><IconButton name="关闭" icon={X} onClick={close}/></header>{children}</section>
  </dialog>;
}
export function Row({icon:Icon,title,sub,action,value,danger=false}:{icon:LucideIcon;title:string;sub?:ReactNode;action?:()=>void;value?:ReactNode;danger?:boolean}) {
  const content=<><Icon size={20}/><span className="rw-expand">{title}{sub&&<small>{sub}</small>}</span>{value}{action&&<ChevronRight size={17}/>}</>;
  return action?<button className={"rw-row"+(danger?" danger":"")} onClick={action}>{content}</button>:<div className="rw-row">{content}</div>;
}
export function Choices<T extends string>({title,items,selected,choose}:{title:string;items:[T,string][];selected:T;choose:(v:T)=>void}) {
  return <div className="rw-selection"><span>{title}</span><div className="rw-segments" role="group" aria-label={title}>{items.map(([key,label])=>
    <button key={key} aria-pressed={key===selected} onClick={()=>choose(key)}>{key===selected&&<Check size={15}/>}{label}</button>)}</div></div>;
}
export function Switch({title,sub,value,change}:{title:string;sub?:string;value:boolean;change:(on:boolean)=>void}) {
  return <button type="button" className="rw-row" role="switch" aria-checked={value} onClick={()=>change(!value)}><span className="rw-expand">{title}{sub&&<small>{sub}</small>}</span><span aria-hidden="true" className="rw-switch"/></button>;
}
