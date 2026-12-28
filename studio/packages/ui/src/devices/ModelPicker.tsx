import { useEffect, useState } from "react";
import type { DeviceModel, DeviceSession, DeviceTuning } from "@amo-studio/protocol";
import { Sheet, Switch } from "./controls.js";
import { reason, requestId, type Bridge, type Card, type Connection } from "./model.js";

const labels:Record<string,string>={none:"不思考",off:"不思考",minimal:"极低",low:"低",medium:"中",high:"高",xhigh:"超高",max:"最高",ultra:"极致",persistent:"持续"};
export const effortName=(v?:string)=>v?labels[v]??v:"默认";
export function tuningLabel(value?:DeviceTuning){
  return [value?.model,value?.effort?effortName(value.effort):null,value?.fast?"快速":null].filter(Boolean).join(" · ")||"跟随电脑";
}

type Props={bridge:Bridge;target:Connection;profileId:string;sessionId?:string;value:DeviceTuning;onChange:(v:DeviceTuning)=>void};

/** Fetch only the channel in use. Late replies from a prior selection must not replace the current list. */
export function ModelPicker({bridge,target,profileId,sessionId,value,onChange}:Props){
  const [catalog,update]=useState<{key:string;models:DeviceModel[];defaultFast?:boolean}>();
  const [issue,show]=useState(""),[retry,reload]=useState(0);
  const key=[target.peer.id,profileId,sessionId,target.data?.scope].join("/");
  useEffect(()=>{
    if(!profileId||!target.data?.modelPicker)return;
    let live=true;
    show("");update(undefined);
    void bridge.run(target.peer.id,{op:"models",profileId,sessionId}).then(result=>{
      if(!live)return;
      if(!result.choices?.models.length)throw new Error("渠道没有提供可选型号");
      update({...result.choices,key});
    }).catch(e=>{if(live)show(reason(e));});
    return()=>{live=false;};
  },[bridge,key,retry,target.data?.modelPicker]);
  if(!target.data?.modelPicker)return <small>电脑端尚未支持型号选择，本次使用电脑默认设置。</small>;
  if(issue)return <div className="hub-tip"><span>{issue}</span> <button type="button" className="rw-link" onClick={()=>reload(n=>n+1)}>重新读取</button></div>;
  if(!catalog||catalog.key!==key)return <small role="status">正在读取型号和推理强度…</small>;
  const fallback=catalog.models.find(m=>m.isDefault)??catalog.models[0]!;
  const current=value.model?catalog.models.find(m=>m.id===value.model):fallback;
  const efforts=current?.efforts||[];
  const defaultEffort=current?.defaultEffort;
  const unsupported=!!value.effort&&!efforts.includes(value.effort);
  return <div className="rw-model-picker">
    <label>具体型号<select aria-label="具体型号" value={value.model||""} onChange={e=>onChange({model:e.target.value||undefined})}>
      <option value="">跟随电脑 · {fallback.label}</option>
      {!current&&value.model&&<option disabled value={value.model}>先前型号 · {value.model}</option>}
      {catalog.models.map(m=><option key={m.id} value={m.id}>{m.label}</option>)}
    </select></label>
    {efforts.length>0?<label>推理强度<select aria-label="推理强度" value={unsupported?"":value.effort||""} onChange={e=>onChange({...value,model:e.target.value?current?.id:value.model,effort:e.target.value||undefined})}>
      <option value="">默认{defaultEffort?" · "+effortName(defaultEffort):""}</option>
      {efforts.map(e=><option key={e} value={e}>{effortName(e)}</option>)}
    </select></label>:<small>{current?"这个型号没有可选的推理强度":"当前型号已隐藏或不可用，请重新选择"}</small>}
    {unsupported&&<button type="button" className="rw-link" onClick={()=>onChange({model:current?.id})}>原强度已失效，恢复默认</button>}
    {current?.fast&&<Switch title="快速模式" sub="可能消耗更多额度" value={value.fast??catalog.defaultFast??false} change={fast=>onChange({...value,model:current.id,fast})}/>}
  </div>;
}

export function ChangeModel({bridge,card,session,back,refresh}:{bridge:Bridge;card:Card;session:DeviceSession;back:()=>void;refresh:()=>void}) {
  const c=card.connection;
  const [origin]=useState(session.profileId!);
  const [selected,change]=useState(origin);
  const [value,set]=useState<DeviceTuning>(session.tuning??{});
  const [busy,lock]=useState(false),[error,show]=useState("");
  const switching=selected!==origin;
  const switchable=!card.bot&&!card.task?.lead&&!card.task?.holder&&!card.task?.managerId&&c.data?.rights.includes("send");
  const channel=c.data?.catalog?.profiles.find(p=>p.id===selected);
  async function save(){
    if(busy||!channel||session.profileId!==origin)return;
    if(switching&&!confirm("将此会话切换到「"+channel.name+"」？下一次发消息时，已有上下文可能发送到目标渠道。"))return;
    lock(true);show("");
    try{
      await bridge.run(c.peer.id,{op:"setModel",profileId:selected,previousProfileId:origin,sessionId:session.id,options:value,requestId:requestId()});
      refresh();back();
    }catch(e){show(reason(e));lock(false);}
  }
  return <Sheet title="模型与推理强度" close={()=>{if(!busy)back();}}>
    <div className="rw-form">
      <small>{c.peer.name} · 只修改当前会话，下一轮使用新设置。</small>
      <label>模型渠道<select aria-label="模型渠道" value={selected} disabled={!switchable||busy} onChange={e=>{change(e.target.value);set(e.target.value===origin?session.tuning??{}:{});show("");}}>
        {c.data?.catalog?.profiles.map(p=><option key={p.id} value={p.id} disabled={p.unavailable}>{p.name}</option>)}
      </select></label>
      <ModelPicker bridge={bridge} target={c} profileId={selected} sessionId={session.id} value={value} onChange={set}/>
      {switching&&<small>切换渠道仍受当前会话和电脑端执行权限限制。</small>}
      {session.profileId!==origin&&<p className="rw-alert">当前渠道已在其他设备更改，请关闭后重新打开。</p>}
      {error&&<div role="alert" className="rw-alert">{error}</div>}
      <button className="rw-primary" disabled={busy||!channel||session.profileId!==origin||!!c.error} onClick={()=>void save()}>{busy?"正在保存…":"保存模型设置"}</button>
    </div>
  </Sheet>;
}
