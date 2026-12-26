import { useEffect, useState } from "react";
import type { DeviceChange, DeviceGrant, DeviceRight, DeviceState, StateSnapshot } from "@amo-studio/protocol";
import { useDesk } from "./useDeviceDesk.js";
import { ComputerList } from "./ComputerList.js";
import "./devices.css";
import { type Bridge, reason } from "./model.js";

const rights = {send:"发送消息和回答问题", create:"新建并执行任务", approve:"审批操作", stop:"停止会话", files:"查看会话图片", details:"历史分支、操作与差异", documents:"预览引用的项目文件",manage:"管理会话与型号、强度",organize:"管理任务、专题与事项",dispatch:"机器人派工和群组消息",configureBots:"配置机器人和群组",reviewWork:"交付验收与决策",upload:"发送图片和文件",source:"浏览项目源码和 Git 差异",board:"浏览画布及添加批注",screen:"请求窗口截图（逐次确认）",reading:"跨设备同步阅读位置"};
export function DevicesPage({ state }: {state:StateSnapshot}) {
  const desk = useDesk();
  const [remote,setRemote]=useState(desk.managePeers);
  if (!desk.enabled) return <section className="device-shell dc dc-desktop" data-testid="devices-unavailable">
    <div className="dc-host" role="status">{desk.settingsLoaded ? <>
      <h2>远程控制插件不可用</h2>
      <p>已保留配对记录。请在「设置 → 插件管理 → 内部插件」中启用远程控制。</p>
      <p>若要允许其他设备访问本机，启用插件后请在此重新开启连接。</p>
    </> : "正在读取插件状态…"}</div>
  </section>;
  return <section className="device-shell dc dc-desktop">
    <nav><button aria-pressed={!remote} onClick={()=>setRemote(false)}>允许连接本机</button><button aria-pressed={remote} onClick={()=>setRemote(true)}>连接其他电脑</button></nav>
    {remote ? <ComputerList/> : <Hosting bridge={desk.manager} snapshot={state}/>}
  </section>;
}
function WindowRequest({peer,ticket,submit}:{peer?:string;ticket:string;submit:(image?:string)=>void}){
  const [rows,set]=useState<{id:string;name:string}[]>([]),[image,show]=useState(""),[error,warn]=useState("");
  const [selected,select]=useState("");
  const capture=(window.amo as {mobileWindow?:(id:string|undefined,ticket:string)=>Promise<unknown>}|undefined)?.mobileWindow;
  async function pick(id?:string){
    show("");warn("");select(id??"");
    try{
      if(!capture)throw new Error("请使用已更新的 Studio 桌面端");
      const result=await capture(id,ticket);
      if(!id)set(result as typeof rows);
      else if(typeof result==="string"&&result.length<=1500000)show(result);
      else warn("图片过大，请缩小窗口后重试");
    }catch{warn("无法读取窗口，请在新版 Studio 选择未最小化的窗口");}
  }
  return <section className="dc-invite"><div><h3>{peer} 请求一张窗口截图</h3>
    <p>只发送下方预览的这一张图片。请检查是否包含隐私信息。</p>
    <div className="dc-line"><button onClick={()=>void pick()}>选择窗口</button>
    {rows.length>0&&<select aria-label="截图窗口" value={selected} onChange={e=>void pick(e.target.value)}><option disabled value="">选择要查看的窗口</option>{rows.map(r=><option key={r.id} value={r.id}>{r.name}</option>)}</select>}</div>
    {image&&<img style={{display:"block",maxWidth:"100%",maxHeight:"23vh",width:"auto",height:"auto",margin:"10px 0"}} src={image} alt="本次截图预览"/>}
    {error&&<p>{error}</p>}<div className="dc-line"><button onClick={()=>submit()}>拒绝</button><button className="dc-primary" disabled={!image} onClick={()=>submit(image)}>发送预览图</button></div>
  </div></section>;
}
function PairCode({link,alt="配对二维码"}:{link:string;alt?:string}) {
  const [image,setImage] = useState("");
  useEffect(()=>{
    let live=true;
    import("qrcode").then(q=>q.default.toDataURL(link,{margin:3,width:240})).then(url=>{ if(live)setImage(url); }).catch(()=>{ if(live)setImage(""); });
    return ()=>{live=false};
  },[link]);
  return image ? <img width="164" src={image} alt={alt}/> : null;
}
function Hosting({bridge,snapshot}:{bridge:Bridge;snapshot:StateSnapshot}) {
  const [state,set]=useState<DeviceState>();
  const [busy,wait]=useState(false);
  const [error,show]=useState("");
  const [ip,address]=useState("");
  const [editing,edit]=useState("");
  useEffect(()=>{
    if (busy) return;
    let live=true;
    const read=()=>bridge.state().then(s=>{if(live)set(s)}).catch(e=>{if(live)show(reason(e))});
    void read();
    const timer=setInterval(read,2000);
    return ()=>{live=false;clearInterval(timer)};
  },[busy,bridge]);

  async function act(input:DeviceChange){
    wait(true);show("");
    try {set(await bridge.change(input));if (input.op==="edit" || input.op==="revoke") edit("");}catch(e){show(reason(e))}finally{wait(false)}
  }
  if(!state) return <p>{error||"正在读取本机状态…"}</p>;
  const {pending,invitation,offer,address:active}=state;
  return <div className="dc-host">
    <h2>{state.name}</h2>
    <p>仅对同一局域网或私网开放。关闭连接会立即断开设备，已授权的任务仍在本机执行。重启后台后需重新开启。</p>
    <div className="dc-line">
      {active ? <><b className="dc-grow">已开启 · {active}</b><button disabled={busy} onClick={()=>void act({op:"disable"})}>关闭连接</button>
        {!pending && !invitation && !offer && <button disabled={busy} onClick={()=>void act({op:"offer"})}>手机安装码</button>}
        {!pending && !invitation && !offer && <button className="dc-primary" disabled={busy} onClick={()=>void act({op:"invite"})}>生成配对邀请</button>}</> :
        <><select aria-label="本机地址" value={ip || state.addresses[0] || ""} onChange={e=>address(e.target.value)}>{state.addresses.length ? state.addresses.map(a=><option key={a}>{a}</option>) : <option>没有可用的内网地址</option>}</select>
          <button className="dc-primary" disabled={busy||!state.addresses.length} onClick={()=>void act({op:"enable",address:ip||state.addresses[0]!})}>开启连接</button></>}
    </div>
    {error && <p role="alert" className="dc-alert">{error}</p>}
    {offer && <div className="dc-invite">
      <PairCode key={offer.link} link={offer.link} alt="Android 安装二维码"/>
      <div className="dc-grow">
        <h3>安装 Studio 远程 · {offer.version}</h3>
        <p>仅在可信内网扫码下载调试 APK。此码不能配对，不会授权电脑访问。已有直连版请直接更新。</p>
        <p>剩余 {Math.max(0,Math.ceil((offer.expires-Date.now())/1000))} 秒 · 已发送 {offer.downloads} 次</p>
        <details><summary>核对文件 SHA-256</summary><code style={{userSelect:"text",overflowWrap:"anywhere"}}>{offer.sha256}</code></details>
        <div className="dc-line"><button disabled={busy} onClick={()=>void act({op:"withdraw"})}>关闭安装码</button><button className="dc-primary" disabled={busy} onClick={()=>void act({op:"invite"})}>已安装，生成配对邀请</button></div>
      </div>
    </div>}
    {invitation && <div className="dc-invite">
      <PairCode key={invitation.link} link={invitation.link}/>
      <div><h3>用手机相机扫码，或输入地址和配对码</h3><b className="dc-code">{invitation.code}</b>
        <p>剩余 {Math.max(0,Math.ceil((invitation.expires-Date.now())/1000))} 秒，仅限一次。请勿转发给他人。</p>
        <div className="dc-line"><button onClick={()=>void navigator.clipboard.writeText(invitation.link).then(()=>show("已复制邀请链接"),()=>show("无法复制，请手动配对"))}>复制邀请</button><button onClick={()=>void act({op:"cancel"})}>取消邀请</button></div>
      </div>
    </div>}
    {pending && <GrantEditor key={pending.id} snapshot={snapshot} busy={busy} label={pending.name+" 请求连接 · "+pending.address}
      cancel={()=>void act({op:"cancel"})} submit={(grant,check)=>void act({op:"allow",id:pending.id,grant,check,personalConfirmed:grant.mode==='personal'})}/>}
    {state.screenRequests?.map(r=><WindowRequest key={r.ticket} ticket={r.ticket} peer={state.trusted.find(p=>p.id===r.peer)?.name} submit={image=>void act({op:"shareWindow",id:r.peer,ticket:r.ticket,image})}/>)}
    <h3>已授权设备 · {state.trusted.length}</h3>
    {!state.trusted.length && <p>配对后可在这里撤销访问权限。</p>}
    {state.trusted.map(t=>editing===t.id ? <GrantEditor key={t.id} label={"修改 "+t.name+" 的权限"} snapshot={snapshot} initial={t} busy={busy}
      cancel={()=>edit("")} submit={grant=>void act({op:"edit",id:t.id,grant,personalConfirmed:grant.mode==="personal"})}/> :
      <div key={t.id} className="dc-line"><div className="dc-grow"><strong>{t.name}</strong>
        {t.mode==="personal"?<small>我的设备 · 全部项目、专题、机器人与模型渠道（含后续新增）</small>:<small>{[t.workspaceId,...t.extraWorkspaces??[]].map(id=>snapshot.workspaces.find(w=>w.id===id)?.name||"项目不可用").join("、")} · {[t.profileId,...t.extraProfiles??[]].map(id=>snapshot.profiles.find(p=>p.id===id)?.label||"渠道不可用").join("、")}</small>}
        <small>{t.rights.map(r=>rights[r]).join("、")||"仅查看"}</small></div>
        <button disabled={busy} onClick={()=>edit(t.id)}>调整权限</button>
        <button disabled={busy} onClick={()=>void act({op:"revoke",id:t.id})}>撤销授权</button></div>)}
  </div>;
}

function GrantEditor({initial,label,snapshot,busy,cancel,submit}:{ initial?:DeviceGrant;label:string;snapshot:StateSnapshot;busy:boolean;cancel():void;submit(value:DeviceGrant,check:string):void }) {
  const [check,verify]=useState("");
  const [personal,selectPersonal]=useState(!initial||initial.mode==="personal");
  const [expanded,expand]=useState(false);
  const [confirmed,confirmPersonal]=useState(false);
  const personalOnly=new Set<DeviceRight>(["configureBots","dispatch","organize","reviewWork","board"]);
  const [workspaceId,workspace]=useState(initial?.workspaceId||"");
  const [profileId,model]=useState(initial?.profileId||"");
  const [allowed,grant]=useState<DeviceRight[]>(initial?.rights||[]);
  const [extraWorkspaces,projects]=useState(initial?.extraWorkspaces??[]);
  const [extraProfiles,profiles]=useState(initial?.extraProfiles??[]);
  const available=snapshot.workspaces.filter(w=>!w.builtin&&!w.archivedAt);
  const models=snapshot.profiles.filter(p=>!p.hidden);
  const selected=available.some(w=>w.id===workspaceId) && models.some(p=>p.id===profileId);
  const toggle=<T extends string>(items:T[],id:T,on:boolean)=>on?[...items,id]:items.filter(a=>a!==id);
  function save() {
    if(personal){if(confirmed)submit({mode:"personal",workspaceId:"",profileId:"",rights:allowed},check);return;}
    submit({mode:"selected",workspaceId,profileId,rights:allowed.filter(r=>!personalOnly.has(r)),extraWorkspaces:extraWorkspaces.filter(id=>id!==workspaceId&&available.some(w=>w.id===id)),extraProfiles:extraProfiles.filter(id=>id!==profileId&&models.some(p=>p.id===id))},check);
  }
  return <div className="dc-grant">
    <h3>{label}</h3>
    {!initial&&<label>输入对方屏幕上的 8 位校验码<input value={check} onChange={e=>verify(e.target.value.toUpperCase())} maxLength={8} autoComplete="off"/></label>}
    {initial&&<small>已生效 · {initial.mode==="personal"?"我的设备，自动包含新增项目、专题和机器人":"已限制访问，仅所选项目与模型渠道"}</small>}
    <div className="dc-mode" role="group" aria-label="访问范围">
      <button type="button" aria-pressed={personal} onClick={()=>{selectPersonal(true);expand(false);}}>我的设备</button>
      <button type="button" aria-expanded={expanded} onClick={()=>{if(personal){selectPersonal(false);confirmPersonal(false);expand(true);}else expand(!expanded);}}>限制访问范围</button>
    </div>
    {personal?<div className="dc-personal">
      <strong>可查看这台电脑的整个工作台</strong>
      <p>包含 {available.length} 个项目、{snapshot.topics.filter(t=>!t.archivedAt).length} 个专题、全部机器人、未指定项目的内容和可用模型渠道。以后新增的内容也会自动包含。</p>
      <label className="dc-choice"><input type="checkbox" checked={confirmed} onChange={e=>confirmPersonal(e.target.checked)}/>我确认这是我的设备，允许访问当前和以后新增的内容</label>
      <p>具体型号和推理强度由已授权的设备在发起任务或会话时选择。</p>
    </div>:expanded?<><p>只授权所选项目和模型渠道。限制模式下不能访问机器人和跨项目专题。</p>
    <div className="dc-line">
      <select aria-label="授权项目" value={workspaceId} onChange={e=>workspace(e.target.value)}><option value="">选择项目</option>{available.map(w=><option key={w.id} value={w.id}>{w.name}</option>)}</select>
      <select aria-label="授权模型渠道" value={profileId} onChange={e=>model(e.target.value)}><option value="">选择模型渠道</option>{models.map(p=><option key={p.id} value={p.id}>{p.label}</option>)}</select>
    </div>
    {!available.length && <p className="dc-alert">请先在工作台左侧「项目」旁点 ＋，添加一个项目。</p>}
    {selected && (available.length>1 || models.length>1) && <details><summary>更多项目与模型渠道 · 已增选 {extraWorkspaces.length+extraProfiles.length} 项</summary>
      <p>此设备可以访问所选项目与模型的所有组合。只选你信任的范围。</p>
      <div className="dc-rights">{available.filter(w=>w.id!==workspaceId).map(w=><label key={w.id} className="dc-choice"><input type="checkbox" checked={extraWorkspaces.includes(w.id)} onChange={e=>projects(toggle(extraWorkspaces,w.id,e.target.checked))}/>{w.name}</label>)}</div>
      <div className="dc-rights">{models.filter(p=>p.id!==profileId).map(p=><label key={p.id} className="dc-choice"><input type="checkbox" checked={extraProfiles.includes(p.id)} onChange={e=>profiles(toggle(extraProfiles,p.id,e.target.checked))}/>{p.label}</label>)}</div>
    </details>}
    </>:<p>已保留原来的限制。点击「限制访问范围」查看或修改项目和渠道。</p>}
    <p>{personal?"以下操作需要单独授权。":"默认只读指定项目与模型下的普通主会话。"}发送、新建或审批会动用电脑的模型和工具权限，可能产生费用。</p>
    <div className="dc-rights">{(Object.keys(rights) as DeviceRight[]).filter(r=>personal||!personalOnly.has(r)).map(r=><label key={r} className="dc-choice">
      <input type="checkbox" checked={allowed.includes(r)} onChange={e=>grant(toggle(allowed,r,e.target.checked))}/>{rights[r]}</label>)}</div>
    {personal&&allowed.includes("dispatch")&&<p>派任务还需开启「新建并执行任务」，群发还需开启「发送消息和回答问题」。机器人按电脑端已有权限工作。</p>}
    {personal&&allowed.includes("configureBots")&&<p>可修改机器人职责、默认项目和渠道，以及暂停或启用机器人。不会将本机密钥发送到其他设备。</p>}
    {(allowed.includes("details")||allowed.includes("documents")||allowed.includes("source")) && <p>操作输出、文件差异及项目文件可能包含敏感信息，仅授权给可信设备。已归档会话需开启「历史分支、操作与差异」。</p>}
    {allowed.includes("upload")&&!allowed.includes("send")&&<p>上传附件还需开启「发送消息和回答问题」。</p>}
    {allowed.includes("screen")&&<p>手机请求截图后，在本页选择窗口并确认预览。每张图片只能领取一次。</p>}
    <div className="dc-line dc-save"><button disabled={busy} onClick={cancel}>{initial?"取消":"拒绝"}</button>
      <button disabled={busy||(personal?!confirmed:!selected)||!initial&&check.length!==8} className="dc-primary" onClick={save}>{initial?"保存权限":"确认授权"}</button></div>
  </div>;
}
