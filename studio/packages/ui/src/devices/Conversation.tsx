import { ContextRows, upload } from "./MobileTools.js";
import { Mic, Quote, Timer, Paperclip, MessageSquareQuote, Play } from "lucide-react";
import type { PhoneInput } from "./model.js";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Archive, ArchiveRestore, ArrowDown, ArrowUp, ArrowUpRight, File, ListFilter, MoreHorizontal, PencilLine, Plus, RefreshCw, Square, X } from "lucide-react";
import type { DeviceMessage, DeviceRight, DeviceSession, RemoteAction } from "@amo-studio/protocol";
import { active, when, label, reason, requestId, type Bridge, type FocusTarget, type Card, type Prefs } from "./model.js";
import { Bar, Busy, IconButton, Row, Sheet } from "./controls.js";
import { grouped, Message, Operations } from "./Content.js";
import { Viewer, type Source } from "./Viewer.js";
import { ChangeModel, tuningLabel } from "./ModelPicker.js";
import { BatchBar, type Batch } from "./hub.js";
import { useFeed, useReceipt } from "./useDevices.js";

export function Chat({shared,consumed,batch,focus,card,session:s,bridge,prefs,back,refresh,open,create,desktop=false}:{shared?:boolean;consumed?:()=>void;batch?:Batch;focus?:FocusTarget;desktop?:boolean;card:Card;session:DeviceSession;bridge:Bridge;prefs:Prefs;back:()=>void;refresh:()=>void;open:(s:DeviceSession)=>void;create:()=>void}) {
  const {peer,data,error}=card.connection;
  const {rows,outstanding,synced,older,more,busy,pageBusy,loaded,ready,send,error:problem,fetchLatest}=useFeed(bridge,card.connection,s.id,prefs.cache,refresh,focus?.item||undefined);
  const micTimer=useRef<number|undefined>(undefined),held=useRef(false);
  useEffect(()=>()=>clearTimeout(micTimer.current),[]);
  const [tools,actionMenu]=useState<"input"|"timeline"|"spot">();
  const [attachment,attach]=useState<PhoneInput>();
  const [sending,lock]=useState(false);
  const [spot,relay]=useState<{item:string;messages:DeviceMessage[]}>();
  const [menu,toggle]=useState<"actions"|"rename"|"files"|"pending">();
  const [editModel,modelPanel]=useState(false);
  const [file,view]=useState<Source>();
  const [note,say]=useState(""),[draft,write]=useState(""),[unsure,uncertain]=useState(false);
  const [checkId,check]=useState<string>();
  const jumped=useRef<FocusTarget|undefined>(undefined);
  const [title,rename]=useState(s.name||card.title);
  const [above,up]=useState(false),[unread,arrive]=useState(false);
  const [find,search]=useState(false),[q,query]=useState("");
  const pending=data?.edition===2 ? outstanding:rows.filter(r=>r.pending);
  const [limit,extend]=useState(90);
  const [until,setUntil]=useState<number>();
  const reposition=useRef<{id:string;top:number}|undefined>(undefined);
  const scroll=useRef<HTMLDivElement>(null), field=useRef<HTMLTextAreaElement>(null);
  const pinned=useRef(true), touched=useRef(false);
  const anchor=useRef(0);
  const draftKey="pc/"+peer.id+"/draft/"+s.id;
  const readingKey="pc/"+peer.id+"/reading/"+s.id;
  const restore=useRef<number | undefined>(undefined);
  const scrollPos=useRef({top:0,limit:90});
  useLayoutEffect(()=>{
    if(!desktop||!bridge.vault)return;
    let live=true;
    const vault=bridge.vault;
    void vault.read<{top:number;limit:number}>(readingKey).then(value=>{
      if(live&&value){restore.current=value.top;extend(value.limit);}
    });
    return ()=>{
      live=false;
      void vault.save(readingKey,pinned.current?null:scrollPos.current);
    };
  },[desktop,bridge,readingKey]);
  // Keep a bounded page on the phone, anchored by seq even when new turns arrive at the end.
  const matches=useMemo(()=>q?rows.filter(r=>r.text.toLowerCase().includes(q.toLowerCase())):rows,[q,rows]);
  const at=until===undefined?-1:matches.findIndex(r=>r.seq===until);
  const end=at<0?matches.length:at+1;
  const start=desktop?(q?0:Math.max(0,end-limit)):Math.max(0,end-90);
  const groups=useMemo(()=>grouped(matches.slice(start,end),prefs.showTools),[matches,start,end,prefs.showTools]);
  function shift(index:number){
    const el=scroll.current;
    const visible=el&&Array.from(el.querySelectorAll<HTMLElement>(".rw-entry")).find(n=>n.getBoundingClientRect().bottom>=el.getBoundingClientRect().top);
    if(visible)reposition.current={id:visible.id,top:visible.getBoundingClientRect().top};
    pinned.current=false;setUntil(index>=matches.length?undefined:matches[index-1]?.seq);
  }
  const model=data?.catalog?.profiles.find(p=>p.id===s.profileId)?.name||data?.model||"模型";
  const can=(r:DeviceRight)=>!!data?.rights.includes(r);
  // Keep the draft readable. A paired device may still review a delivery or a plan on this task.
  const desktopOnly=!!synced?.desktopExecutionOnly;
  const canInput=ready&&!!synced&&!desktopOnly;
  const messageAccess={desktopOnly,busy:busy||!ready||!synced||!!s.readonly};
  const writable=can("send")&&!s.readonly&&!s.archived&&(!card.bot||card.bot.enabled)&&(!(card.task?.lead||card.task?.holder||card.task?.managerId)||can("dispatch"));
  const bottom=useCallback(()=>{
    setUntil(undefined);
    if(scroll.current)scroll.current.scrollTop=scroll.current.scrollHeight;
    pinned.current=true;up(false);arrive(false);
  },[]);
  function jump(id:string) {
    const target=document.getElementById("rw-item-"+id);
    if(target){pinned.current=false;target.scrollIntoView({block:"center"});}
    else toggle("pending");
  }
  useLayoutEffect(()=>{
    const el=scroll.current;
    if(!el)return;
    if(reposition.current&&!pageBusy){
      const anchor=reposition.current;reposition.current=undefined;
      const node=document.getElementById(anchor.id);
      el.scrollTop=node?el.scrollTop+node.getBoundingClientRect().top-anchor.top:0;
      return;
    }
    if(restore.current!==undefined&&rows.length){
      el.scrollTop=restore.current;
      restore.current=undefined;
      pinned.current=el.scrollHeight-el.scrollTop-el.clientHeight<64;
      scrollPos.current={top:el.scrollTop,limit};
      up(!pinned.current);
      return;
    }
    if(anchor.current){el.scrollTop=el.scrollHeight-anchor.current;anchor.current=0;return;}
    if(pinned.current)bottom();
    else arrive(true);
  },[rows,bottom,limit,until,q,pageBusy]);
  useLayoutEffect(()=>{
    if(!focus||jumped.current===focus||!synced||synced.item!==(focus.item||undefined))return;
    jumped.current=focus;setUntil(undefined);
    view(undefined);modelPanel(false);search(false);query("");toggle(undefined);
    if(focus.item){
      if(outstanding.some(m=>m.id===focus.item))jump(focus.item);
      else say("这条请求已处理或需要在电脑上查看");
    }else if(outstanding.length)jump(outstanding[0]!.id);
    else bottom();
  },[focus,synced,outstanding,bottom]);
  useEffect(()=>{
    if(!file)return;
    const listener=(e:Event)=>{e.preventDefault();e.stopImmediatePropagation();view(undefined);};
    window.addEventListener("studio-back",listener,true);
    return()=>window.removeEventListener("studio-back",listener,true);
  },[file]);
  useEffect(()=>{
    const el=scroll.current;if(!el)return;
    const observer=new ResizeObserver(()=>{if(pinned.current)bottom();});
    observer.observe(el);
    return()=>observer.disconnect();
  },[bottom]);
  useEffect(()=>{
    if(!bridge.vault||!prefs.cache)return;
    let live=true;
    void bridge.vault.read<{draft:string;unsure:boolean;checkId?:string}>(draftKey).then(saved=>{
      if(live&&saved&&!touched.current){write(saved.draft);uncertain(saved.unsure);check(saved.checkId);}
    }).catch(()=>say("未能读取草稿"));
    return()=>{live=false;};
  },[prefs.cache,bridge,draftKey]);
  function saveDraft(text:string,waiting:boolean,id?:string) {
    touched.current=true;write(text);uncertain(waiting);check(id);
    if(prefs.cache&&bridge.vault)void bridge.vault.save(draftKey,text?{draft:text,unsure:waiting,checkId:id}:null).catch(()=>say("草稿未能保存到本机"));
  }
  useReceipt(bridge,peer.id,checkId,ready&&!busy&&unsure,()=>{
    saveDraft("",false);say("电脑已确认收到上次消息");void fetchLatest();
  });
  useLayoutEffect(()=>{
    const ta=field.current;if(!ta)return;
    ta.style.height="auto";ta.style.height=Math.min(ta.scrollHeight,144)+"px";
  },[draft]);
  const relayOn=!desktop&&ready&&can("reading")&&data?.mobileTools;
  useEffect(()=>{
    if(!relayOn)return;
    let live=true;
    void bridge.run(peer.id,{op:"mobile",command:{type:"reading",session:s.id}}).then(async r=>{
      if(!live||r.spot?.origin!=="desktop"||r.scope!==data?.scope)return;
      const item=r.spot.item,context=await bridge.run(peer.id,{op:"mobile",command:{type:"context",session:s.id,item}});
      if(live&&context.scope===r.scope)relay({item,messages:context.messages??[]});
    }).catch(()=>{});
    const el=scroll.current;let timer:number;
    const save=()=>{
      clearTimeout(timer);timer=window.setTimeout(()=>{
        if(!el||document.hidden)return;
        const box=el.getBoundingClientRect();
        const first=Array.from(el.querySelectorAll<HTMLElement>(".rw-entry")).find(n=>n.querySelector("article[data-kind=user],article[data-kind=agent]")&&n.getBoundingClientRect().bottom>box.top&&n.getBoundingClientRect().top<box.bottom);
        if(first)void bridge.run(peer.id,{op:"mobile",command:{type:"reading",session:s.id,item:first.id.slice(8)}}).catch(()=>{});
      },900);
    };
    el?.addEventListener("scroll",save);return()=>{live=false;clearTimeout(timer);el?.removeEventListener("scroll",save);};
  },[relayOn,peer.id,s.id,data?.scope,bridge]);
  function append(text:string){
    if(unsure||busy||sending)return;
    if(text.length+draft.length+1>12001){say("消息过长，请先精简草稿");return;}
    saveDraft([draft,text].filter(Boolean).join("\n"),false);actionMenu(undefined);field.current?.focus();
  }
  async function input(op:string){
    if(!bridge.phone||busy||sending||unsure)return;
    actionMenu(undefined);lock(true);
    try{
      const value=await bridge.phone(op);
      if(value.data&&!can("upload"))throw new Error("请在电脑调整权限，允许发送附件");
      if(value.data)attach(value);
      if(value.text)append(value.text);
      if(op==="shared")consumed?.();
    }catch(e){say(reason(e));}finally{lock(false);}
  }
  async function sendPhone(){
    if(busy||sending||!canInput||unsure)return;
    lock(true);
    try{
      const token=attachment?await upload(bridge,peer.id,attachment):undefined;
      await perform({op:"send",sessionId:s.id,text:draft.trim()?draft:"请查看附件 "+attachment?.name,upload:token,requestId:requestId()});
    }catch(e){say(reason(e)+"，消息未提交");}finally{lock(false);}
  }
  async function perform(action:RemoteAction) {
    if(busy||!ready)return;
    say("");
    if(action.op==="send")saveDraft(draft,true,action.requestId);
    if(menu==="pending")toggle(undefined);
    try{
      await send(action);
      if(batch&&["approve","answer","review"].includes(action.op)&&"itemId" in action&&(!batch.current.item||batch.current.item===action.itemId))batch.next();
      if(action.op==="send"){saveDraft("",false);attach(undefined);bottom();}
      if(action.op==="archive")back();
      toggle(undefined);
    }catch(e){say(reason(e).replace(/[。！？.!?]+$/,"")+"。请先刷新核实结果。");}
  }
  const doc=(m:DeviceMessage,index:number)=>{toggle(undefined);view({itemId:m.id,index,name:m.documents?.find(d=>d.index===index)?.name||"文件"});};
  const image=(m:DeviceMessage,index:number)=>{toggle(undefined);view({itemId:m.id,index,image:true,name:"图片 "+(index+1)});};
  const linked=useMemo(()=>rows.flatMap(r=>r.documents?.map(d=>({r,d}))??[]),[rows]);
  const pics=useMemo(()=>rows.flatMap(r=>Array.from({length:r.images||0},(_,i)=>({r,i}))),[rows]);
  const target=pending[0];
  const version=data?.edition===2;
  const botHome=card.bot?.homeSessionId===s.id;
  const canTune=!!synced&&!desktopOnly&&data?.modelPicker&&s.profileId&&!botHome&&can("manage")&&!s.readonly&&!s.archived&&(!(card.task?.lead||card.task?.holder||card.task?.managerId)||can("dispatch"));
  return <div className="rw-layer rw-chat">
    <Bar title={s.name||card.title} back={desktop?undefined:back} sub={<>{peer.name} · {card.project} · {label(s)}</>}>
      {desktop&&<>
        <IconButton icon={ListFilter} name="查找消息" flag={find} onClick={()=>{search(!find);query("");}}/>
        <IconButton icon={File} name="会话文件" onClick={()=>toggle("files")}/>
      </>}
      <IconButton icon={MoreHorizontal} name="会话操作" onClick={()=>toggle("actions")}/>
    </Bar>
    <BatchBar batch={batch}/>
    {spot&&<button className="rw-link" onClick={()=>actionMenu("spot")}>接着看电脑上的消息</button>}
    {((error&&!desktop)||problem||note)&&<div role="alert" className="rw-alert">{note||problem||error}
      <IconButton icon={RefreshCw} name="重新连接" onClick={()=>{say("");refresh();void fetchLatest();}}/></div>}
    {find&&<div className="rw-search"><ListFilter size={18}/><input autoFocus placeholder="在已加载的消息中查找" aria-label="查找" value={q} onChange={e=>{setUntil(undefined);query(e.target.value);}}/><IconButton name="关闭搜索" icon={X} onClick={()=>{search(false);query("");}}/></div>}
    <div className="rw-scroll rw-log" ref={scroll} onScroll={e=>{
      const el=e.currentTarget;scrollPos.current={top:el.scrollTop,limit}; pinned.current=until===undefined&&el.scrollHeight-el.scrollTop-el.clientHeight<64;
      up(!pinned.current);if(pinned.current)arrive(false);
    }}>
      {!desktop&&(older||start>0)&&<button className="rw-link" disabled={pageBusy||(!start&&!ready)} onClick={()=>{
        if(start)shift(Math.max(90,end-60));
        else{
          const el=scroll.current;
          pinned.current=false;
          if(matches.length)setUntil(matches.at(-1)?.seq);
          const first=el?.querySelector<HTMLElement>(".rw-entry");
          if(first)reposition.current={id:first.id,top:first.getBoundingClientRect().top};
          void more().finally(()=>{if(!el?.isConnected)reposition.current=undefined;});
        }
      }}>{pageBusy?"加载中…":start?"查看更早消息":"加载更早记录"}</button>}
      {desktop&&(older||!q&&rows.length>limit)&&<button className="rw-link" disabled={pageBusy||!ready&&(!!q||rows.length<=limit)} onClick={()=>{
        const el=scroll.current;anchor.current=el?el.scrollHeight-el.scrollTop:0;
        if(rows.length<=limit||q)void more();extend(n=>n+60);
      }}>{pageBusy?"加载中…":"查看更早消息"}</button>}
      {!loaded&&!problem&&!error&&<Busy text="同步对话…"/>}
      {!loaded&&desktop&&!ready&&<p className="rw-note">尚未缓存这段对话，重新连接后可查看。</p>}
      {loaded&&!groups.length&&<div className="rw-note">{q?"目前没有匹配结果":"这个会话还没有消息"}</div>}
      {groups.map(g=>{
        const m=g.items[0]!;
        return <div key={m.id} id={"rw-item-"+m.id} className="rw-entry" onContextMenu={e=>{
          if(!desktop&&writable&&!g.ops&&["agent","user"].includes(m.type)){e.preventDefault();append("> "+m.text.slice(0,600).replaceAll("\n","\n> ")+"\n");}
        }}>
          {!desktop&&writable&&["agent","user"].includes(m.type)&&<button className="pt-quote" aria-label="引用消息" disabled={busy||unsure||sending} onClick={()=>append("> "+m.text.slice(0,600).replaceAll("\n","\n> ")+"\n")}><Quote size={14}/></button>}
          {g.ops?<Operations items={g.items} open={doc} bridge={bridge}/>:<Message target={desktop?peer.name:undefined} m={m} model={model} session={s} can={can} {...messageAccess} act={a=>void perform(a)} bridge={bridge} open={doc} image={image} child={id=>{const x=card.sessions.find(x=>x.id===id);if(x)open(x);}}/>}
        </div>;
      })}
      {!desktop&&end<matches.length&&<button className="rw-link" onClick={()=>shift(end+60)}>查看后续消息</button>}
    </div>
    {(above||until!==undefined)&&<button className="rw-down" aria-label="回到最新" onClick={bottom}>{unread?"新消息":""}<ArrowDown size={18}/></button>}
    {target&&<button className="rw-prompt" onClick={()=>jump(target.id)}>{pending.length} 项等待处理 · {target.type==="approval"?"审批请求":"模型提问"}<ArrowUpRight size={17}/></button>}
    {unsure&&!busy&&<div className="rw-alert">上次发送结果未确认，请先核对历史。<button className="rw-link" onClick={()=>saveDraft(draft,false)}>已核对</button></div>}
    <div className="rw-composewrap">
      {canTune&&!can("send")&&<small>消息为只读权限，仅可调整会话设置。</small>}
      <div className="rw-composer-meta">{canTune?<button className="rw-model-link" aria-label={"调整模型与推理强度，"+model+" · "+tuningLabel(s.tuning)} disabled={!ready||busy} onClick={()=>modelPanel(true)}>{model} · {tuningLabel(s.tuning)}</button>:<span>{model} · {botHome?"跟随机器人设置":s.archived?"已归档":s.readonly?"只读会话":!can("send")?"只读权限":ready?active(s)?"正在处理":"已连接":"离线草稿"}</span>}
        {active(s)&&can("stop")&&!s.readonly&&<button className="danger" disabled={busy||!ready} onClick={()=>{if(confirm("停止 "+peer.name+" 上的当前会话？"))void perform({op:"stop",sessionId:s.id,requestId:requestId()});}}><Square size={13}/>停止</button>}
      </div>
      {writable&&desktopOnly&&<small>此任务的消息只能在工作电脑上发送。</small>}
      {writable&&!desktop&&shared&&<button className="rw-link" disabled={busy||unsure||sending} onClick={()=>void input("shared")}>导入分享</button>}
      {attachment&&<button className="rw-link" disabled={busy||sending} onClick={()=>attach(undefined)}><Paperclip size={16}/>{attachment.name} · 移除</button>}
      {writable&&<div className="rw-compose">
        {!desktop&&<button className="pt-more" aria-label="附件与快捷指令" disabled={busy||unsure||sending} onPointerDown={()=>{held.current=false;micTimer.current=window.setTimeout(()=>{held.current=true;void input("voice");},550);}}
          onPointerUp={()=>clearTimeout(micTimer.current)} onPointerCancel={()=>clearTimeout(micTimer.current)}
          onContextMenu={e=>e.preventDefault()} onClick={()=>{if(!held.current)actionMenu("input");held.current=false;}}><Plus size={21}/></button>}
        <textarea ref={field} aria-label="消息" rows={1} maxLength={12000} disabled={busy||unsure||sending} value={draft} placeholder={desktopOnly?"在此编辑草稿":!ready?"离线草稿 · 重连后请手动发送":desktop?"向 "+peer.name+" 发送消息":"发送消息到电脑"} onChange={e=>saveDraft(e.target.value,false)}
          onKeyDown={e=>{
            if(!desktop||e.nativeEvent.isComposing||e.key!=="Enter"||e.shiftKey||e.altKey)return;
            e.preventDefault();
            if(!e.repeat&&canInput&&!busy&&!unsure&&draft.trim())void perform({op:"send",sessionId:s.id,text:draft,requestId:requestId()});
          }}/>
        <button aria-label="发送" title={desktopOnly?"请在工作电脑上发送消息":desktop?"发送到 "+peer.name+"（Enter 发送，Shift+Enter 换行）":undefined} disabled={busy||sending||!canInput||unsure||(!draft.trim()&&!attachment)} onClick={()=>void sendPhone()}>{desktop?<span>{"发送到 "+peer.name}</span>:<ArrowUp size={20}/>}</button>
      </div>}
    </div>
    {tools&&<Sheet title={tools==="input"?"附件与快捷指令":tools==="spot"?"电脑阅读位置":"执行时间线"} close={()=>actionMenu(undefined)}>
      {tools==="input"?<>
        <Row icon={Paperclip} title="选择图片或文件" sub={can("upload")?"单个文件，最大 3 MB":"需要电脑授权发送附件"} action={can("upload")?()=>void input("pick"):undefined}/>
        <Row icon={Mic} title="语音输入" sub="识别后先填入草稿" action={()=>void input("voice")}/>
        {shared&&<Row icon={MessageSquareQuote} title="导入分享" action={()=>void input("shared")}/>}
        {["继续执行","检查并修复问题，修复后重新验证","总结当前进度、遗留问题和下一步"].map(t=><Row key={t} icon={Play} title={t} action={()=>append(t)}/>)}
      </>:tools==="spot"&&spot?<ContextRows items={spot.messages} item={spot.item}/>:<div className="pt-timeline">
        {older&&<button className="rw-link" disabled={pageBusy} onClick={()=>void more()}>加载更早记录</button>}
        {rows.filter(m=>m.type==="user"||m.type==="turn"||m.type==="error"||m.operation).map(m=><section key={m.id}>
          <small>{when(m.time)} · {m.type==="user"?"收到消息":m.type==="turn"?"本轮用量":m.operation?.name||"出错"} {m.usage?.duration!=null||m.operation?.durationMs!=null?((m.usage?.duration??m.operation?.durationMs??0)/1000).toFixed(1)+" 秒":""}</small>
          <p>{m.type==="turn"?m.usage?.input+" 输入 / "+m.usage?.output+" 输出":m.text.slice(0,180)}</p>
          {m.operation?.files?.map(f=><small key={f.path}>{f.path} +{f.added} −{f.removed}</small>)}
        </section>)}
      </div>}
    </Sheet>}
    {editModel&&canTune&&<ChangeModel session={s} bridge={bridge} card={card} back={()=>modelPanel(false)} refresh={refresh}/>}
    {menu==="pending"&&<Sheet title="等待处理" close={()=>toggle(undefined)}>
      <div className="rw-log">{pending.map(m=><Message key={m.id} target={desktop?peer.name:undefined} m={m} model={model} session={s} can={can} {...messageAccess} act={a=>void perform(a)} bridge={bridge} open={doc} image={image} child={()=>{}}/>)}{!pending.length&&<p>此请求已处理。</p>}</div>
    </Sheet>}
    {menu&&menu!=="pending"&&<Sheet title={menu==="files"?"会话文件":menu==="rename"?"重命名会话":"会话操作"} close={()=>toggle(undefined)}>
      {menu==="actions"?<>
        {!desktop&&<Row icon={Timer} title="执行时间线" sub={!can("details")?"查看完整操作需授权操作明细":undefined} action={()=>{toggle(undefined);actionMenu("timeline");}}/>}
        {canTune&&<Row icon={PencilLine} title="模型与推理强度" sub={model+" · "+tuningLabel(s.tuning)} action={()=>{toggle(undefined);modelPanel(true);}}/>}
        {botHome&&<p className="rw-hint">主聊天跟随机器人设置，请返回机器人页，点右上角编辑按钮修改型号和强度。</p>}
        <Row icon={RefreshCw} title="刷新会话" action={()=>{refresh();void fetchLatest();toggle(undefined);}}/>
        <Row icon={ListFilter} title="查找消息" action={()=>{search(true);toggle(undefined);}}/>
        <Row icon={File} title="会话文件" sub={"已加载 "+(linked.length+pics.length)+" 个文件"} action={()=>toggle("files")}/>
        {version&&ready&&can("create")&&(!card.bot||card.bot.enabled&&can("send"))&&<Row icon={Plus} title="新会话" action={()=>{toggle(undefined);create();}}/>}
        {version&&ready&&can("manage")&&!s.readonly&&<Row icon={PencilLine} title="重命名会话" action={()=>toggle("rename")}/>}
        {version&&ready&&can("manage")&&can("details")&&(s.archived||(!card.task&&!s.readonly))&&s.kind==="main"&&!s.parentId&&<Row icon={s.archived?ArchiveRestore:Archive} title={s.archived?"恢复会话":"归档会话"} action={()=>{
          if(confirm((s.archived?"恢复":"归档")+"这个会话及其分支？")){toggle(undefined);void perform({op:"archive",sessionId:s.id,archived:!s.archived,requestId:requestId()});}
        }}/>}
        {!can("details")&&<p className="rw-hint">在电脑端「调整权限」中开启历史分支和操作明细，即可查看工具记录。</p>}
      </>:menu==="rename"?<div className="rw-form">
        <label>会话名称<input value={title} maxLength={100} onChange={e=>rename(e.target.value)}/></label>
        <button className="rw-primary" disabled={!title.trim()||busy} onClick={()=>{toggle(undefined);void perform({op:"rename",sessionId:s.id,title,requestId:requestId()});}}>保存</button>
      </div>:<>
        {linked.map(({r,d})=><Row key={r.id+"/"+d.index} icon={File} title={d.name} action={()=>doc(r,d.index)}/>)}
        {pics.map(({r,i})=><Row key={r.id+"/img/"+i} icon={File} title={"图片 "+(i+1)} action={()=>image(r,i)}/>)}
        {!linked.length&&!pics.length&&<p className="rw-hint">已加载的消息里暂无可预览的文件。请确认电脑已授权查看图片或项目文件。</p>}
      </>}
    </Sheet>}
    {file&&<Viewer source={file} bridge={bridge} peer={peer.id} sessionId={s.id} close={()=>view(undefined)}/>}
  </div>;
}
