import { z } from "zod";
import { randomUUID } from "node:crypto";
import { withFileRefs, type DeviceResult, type DeviceRight, type MobileCommand, type ReadingSpot, type MobileCard } from "@amo-studio/protocol";
import { denied, type Access, type DirectHost } from "./catalog.js";
import { DeviceError } from "./transport.js";
import { projectItem } from "./projection.js";
import { projectRead } from "./projectRead.js";
import type { deviceSource } from "./chat.js";

const id=z.string().min(1).max(160);
export const mobileSchema=z.discriminatedUnion("type",[
  z.object({type:z.literal("search"),query:z.string().trim().min(1).max(150),before:z.int().positive().optional()}),
  z.object({type:z.literal("context"),session:id,item:id}),
  z.object({type:z.literal("reading"),session:id,item:id.optional()}),
  z.object({type:z.enum(["files","source","git","diff"]),workspace:id,path:z.string().max(600)}),
  z.object({type:z.literal("canvas"),topic:id}),
  z.object({type:z.literal("comment"),topic:id,node:id,text:z.string().trim().min(1).max(1500),requestId:z.uuid()}),
  z.object({type:z.literal("screen"),ticket:z.uuid(),start:z.boolean().optional()}),
  z.object({type:z.literal("upload"),token:z.uuid(),offset:z.int().nonnegative(),name:z.string().min(1).max(120),mime:z.string().max(100),data:z.string().min(4).max(48000).regex(/^[a-zA-Z0-9+/]+=*$/)}),
]);

// Staging is bounded, in memory and private to a single pairing. Nothing is written before an explicit send.
export class MobileState {
  private uploads=new Map<string,{token:string;name:string;mime:string;data:string;time:number}>();
  private screens=new Map<string,{ticket:string;time:number;image?:string}>();
  private positions=new Map<string,ReadingSpot>();
  clear(){this.uploads.clear();this.screens.clear();this.positions.clear();}
  forget(peer:string){this.uploads.delete(peer);this.screens.delete(peer);}
  private expire(){
    for(const [id,u] of this.uploads)if(Date.now()-u.time>120000)this.uploads.delete(id);
    for(const [id,s] of this.screens)if(Date.now()-s.time>90000)this.screens.delete(id);
  }
  requests(){
    this.expire();
    return [...this.screens].flatMap(([peer,s])=>s.image===undefined?[{peer,ticket:s.ticket}]:[]);
  }
  share(peer:string,ticket:string,image?:string){
    this.expire();
    const s=this.screens.get(peer);
    if(!s||s.ticket!==ticket||s.image!==undefined)throw new DeviceError("截图请求已过期");
    s.image=image??"";
  }
  screen(peer:string,ticket:string,start?:boolean):Pick<DeviceResult,"screenState"|"image">{
    this.expire();
    if(start)this.screens.set(peer,{time:Date.now(),ticket});
    const s=this.screens.get(peer);
    if(!s||s.ticket!==ticket)return {screenState:"denied"};
    if(s.image===undefined)return {screenState:"waiting"};
    this.screens.delete(peer);
    return s.image?{screenState:"ready",image:s.image}:{screenState:"denied"};
  }
  read(host:DirectHost,session:string,item:string|undefined,origin:ReadingSpot["origin"]){
    if(item){
      const row=host.store.getItem(item);
      if(!row||row.sessionId!==session||!["agent","user"].includes(row.type))throw denied();
      this.positions.set(session,{session,item,origin,time:Date.now()});
    }
    return this.positions.get(session);
  }
  upload(peer:string,c:Extract<MobileCommand,{type:"upload"}>){
    this.expire();
    if(c.offset===0)this.uploads.set(peer,{token:c.token,name:c.name,mime:c.mime,data:"",time:Date.now()});
    const u=this.uploads.get(peer);
    if(!u||u.token!==c.token||u.data.length!==c.offset||c.offset+c.data.length>4194304||u.data.includes("="))throw new DeviceError("附件上传中断或超过 3 MB，请重新选择");
    u.data+=c.data;u.time=Date.now();
    return u.data.length;
  }
  async send(host:DirectHost,peer:string,session:string,text:string,token:string,queuedFromDevice:ReturnType<typeof deviceSource>){
    this.expire();
    const u=this.uploads.get(peer);
    if(!u||u.token!==token||!u.data)throw new DeviceError("附件已失效，请重新选择");
    this.uploads.delete(peer);
    const data=Buffer.from(u.data,"base64");
    const image=/^image\/(png|jpeg|gif|webp)$/.test(u.mime);
    const a=image?host.attachments.save(data,u):host.attachments.saveFile(data,u.name);
    await host.sessions.sendMessage(session,image?text:withFileRefs(text,[a.path]),image?[a.id]:[],[],{fromPerson:true,afterTurn:true,queuedFromDevice});
  }
}

export async function runMobile(host:DirectHost,access:Access,base:DeviceResult,state:MobileState,peer:string,c:MobileCommand,need:(right:DeviceRight)=>void,remember:(id:string)=>void):Promise<DeviceResult>{
  if(c.type==="screen"){
    need("screen");return {...base,...state.screen(peer,c.ticket,c.start)};
  }
  if(c.type==="upload"){
    need("upload");need("send");return {...base,cursor:state.upload(peer,c)};
  }
  if("workspace" in c){
    need("source");
    const w=access.workspaces.find(w=>w.id===c.workspace&&!w.builtin);
    if(!w)throw denied();
    return {...base,...await projectRead(w.path,c.type,c.path)};
  }
  if("topic" in c){
    need("board");
    if(!access.personal||!access.options.topics.some(t=>t.id===c.topic))throw denied();
    const doc=host.canvases.canvas(c.topic);
    const tasks=new Map(access.tasks.filter(access.canSeeTask).map(t=>[t.id,t]));
    const visible=doc.nodes.filter(n=>!("taskId" in n)||tasks.has(n.taskId));
    const edges=[...doc.edges,...doc.links??[]];
    const board:MobileCard[]=visible.map(n=>{
      const task="taskId" in n?n.taskId:undefined;
      const title=n.kind==="note"?n.text:n.kind==="item"?"#"+n.num+" "+n.title+"\n"+(n.body??""):tasks.get(n.taskId)!.title;
      const links=edges.filter(e=>e.from===n.id||e.from===task).map(e=>visible.find(x=>x.id===e.to||"taskId" in x&&x.taskId===e.to)?.id).filter((id):id is string=>!!id);
      return {id:n.id,task,title:(title||"未命名").slice(0,2000),group:doc.groups.find(g=>g.id===n.groupId)?.title,x:n.pos.x,y:n.pos.y,links};
    });
    if(c.type==="canvas")return {...base,board};
    const parent=visible.find(n=>n.id===c.node);
    if(!parent)throw denied();
    remember(c.requestId);
    const id="note-"+randomUUID();
    host.canvases.mutateCanvas(c.topic,d=>{
      let y=parent.pos.y;
      const x=parent.pos.x+(parent.size?.w??340)+48;
      while(d.nodes.some(n=>Math.abs(n.pos.x-x)<300&&Math.abs(n.pos.y-y)<170))y+=180;
      d.nodes.push({id,kind:"note",text:"手机批注\n"+c.text,pos:{x,y},groupId:null});
      d.links=[...d.links??[],{id:"link-"+randomUUID(),from:parent.id,to:id,fromSide:"right",toSide:"left"}];
      return d;
    });
    return {...base,entityId:id};
  }
  const tasks=new Map(access.tasks.map(t=>[t.id,t]));
  if(c.type==="search"){
    const allowed=new Set(host.store.listSessions().filter(s=>access.canSee(s,tasks.get(s.taskId??""))).map(s=>s.id));
    const hits:NonNullable<DeviceResult["hits"]>=[];
    const query=c.query.toLowerCase();
    const scan=host.store.db.prepare("SELECT rowid AS pos,id,session_id AS session FROM items WHERE rowid<? AND type IN ('agent','user') AND instr(lower(json_extract(body,CASE type WHEN 'agent' THEN '$.markdown' ELSE '$.text' END)),?)>0 ORDER BY rowid DESC");
    let cursor:number|undefined;
    for(const r of scan.iterate(c.before??Number.MAX_SAFE_INTEGER,query)){
      const session=String(r.session);
      if(!allowed.has(session))continue;
      const row=host.store.getItem(String(r.id));
      if(!row||row.type!=="user"&&row.type!=="agent")continue;
      const text=row.type==="agent"?row.markdown:row.text;
      const at=text.toLowerCase().indexOf(query);
      hits.push({item:row.id,session,text:text.slice(Math.max(0,at-45),at+150),time:row.createdAt});
      if(hits.length===30){cursor=Number(r.pos);break;}
    }
    return {...base,hits,cursor};
  }
  const s=host.store.getSession(c.session);
  if(!s||!access.canSee(s,tasks.get(s.taskId??"")))throw denied();
  if(c.type==="reading"){
    need("reading");return {...base,spot:state.read(host,s.id,c.item,"phone")};
  }
  const row=host.store.getItem(c.item);
  if(!row||row.sessionId!==s.id||!["agent","user"].includes(row.type))throw denied();
  const messages:NonNullable<DeviceResult["messages"]>=[];
  for(const r of host.store.db.prepare("SELECT id FROM items WHERE session_id=? AND seq BETWEEN ? AND ? AND type IN ('agent','user') ORDER BY seq").all(s.id,row.seq-6,row.seq+6)){
    const m=projectItem(host.store.getItem(String(r.id))!,{extended:true,rights:[],root:"",children:new Set()});
    if(m)messages.push({...m,text:m.text.slice(0,30000)});
  }
  return {...base,messages};
}
