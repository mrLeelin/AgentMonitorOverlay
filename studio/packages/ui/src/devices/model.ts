import type { DirectTask, DirectBot, DirectGroup, DeviceCatalog, DeviceChange, DeviceMessage, DevicePeer, DeviceResult, DeviceSession, DeviceState, RemoteAction } from "@amo-studio/protocol";

export interface Vault {
  read<T>(key:string):Promise<T|undefined>;
  save(key:string,value:unknown):Promise<void>;
  clear(prefix:string):Promise<void>;
}
export type AndroidUpdate={versionName:string;versionCode:number;sha256:string;size:number;preview?:boolean};
export type FocusTarget={peer:string;task:string;session:string;item:string;page?:"focus";delivery?:boolean;id?:string};
export type FocusNotice=FocusTarget&{id:string;time:number;scope:string;kind:string;text:string;due?:number;read?:boolean;at?:string};
export type FocusSettings=Record<string,boolean|number>;
export type Inbox={items:FocusNotice[];settings:FocusSettings};
export function focusLocation(cards:Card[],target:FocusTarget):Location|undefined {
  const card=cards.find(c=>c.connection.peer.id===target.peer&&alive(c.connection)&&
    (target.session?c.sessions.some(s=>s.id===target.session&&!s.archived):c.kind==="task"&&c.taskId===target.task&&!c.task?.archived));
  if(card)return {peer:target.peer,task:card.taskId,session:target.session||undefined};
}
export function refreshDelay(c:Connection|undefined,failures:number) {
  if(c?.offline)return Math.min(60000,4000*2**Math.min(4,failures));
  if(!c?.data||c.data.sessions?.some(active))return 4000;
  return 12000;
}
export type PhoneInput={text?:string;name?:string;mime?:string;data?:string;error?:string;enabled?:boolean};
export interface Bridge {
  phone?(op:string):Promise<PhoneInput>;
  takeFocus?():FocusTarget|undefined;
  inbox?(input:{snooze?:string;minutes?:number;mark?:string;markAll?:boolean;clearHistory?:boolean;settings?:FocusSettings}):Promise<Inbox>;
  discover?(id:string):Promise<{address:string}>;
  state(): Promise<DeviceState>;
  change(input: DeviceChange): Promise<DeviceState>;
  run(id:string,action:RemoteAction): Promise<DeviceResult>;
  vault?: Vault;
  desktop?: boolean;
  version?: {code:number; name:string};
  checkGithub?(beta:boolean):Promise<Partial<AndroidUpdate>>;
  install?(id:string,sha256:string,github?:AndroidUpdate):Promise<void>;
  preview?(html:string):Promise<void>;
  copy?(text:string):Promise<void>;
}
export const reason = (e:unknown) => e instanceof Error ? e.message : "连接失败，请重试";
export const labels = { "awaiting-approval": "待审批", "awaiting-answer": "待回复", "awaiting-review": "待审阅", running: "执行中", error: "出错", completed: "已完成", idle: "空闲", interrupted: "已停止" };
export type Connection = {peer:DevicePeer;data?:DeviceResult;error?:string;last?:number;offline?:boolean};
export interface Card extends CardFields {
  key:string; taskId:string; connection:Connection; sessions:DeviceSession[];
  title:string; project:string; topic?:string; time:string; pending:DeviceSession[]; running:number; snippet:string;
}
export interface Location { peer:string; task:string; session?:string }
export interface Prefs {
  betaUpdates?:boolean;
  theme:"dark"|"system"|"light"; size:"标准"|"偏大"|"大号"; compact:boolean; resume:boolean; cache:boolean;
  showTools:boolean; preview:boolean; favorites:string[]; last?:Location;
}
export const initial:Prefs={theme:"dark",size:"标准",compact:false,resume:true,cache:true,showTools:true,preview:true,favorites:[]};
export const active=(s:DeviceSession)=>!s.archived && (s.status==="running" || s.status.startsWith("awaiting"));
export const needs=(s:DeviceSession)=>!s.archived && (s.waiting || s.status.startsWith("awaiting"));
export function label(s:DeviceSession) {
  return s.archived?"已归档":s.waiting==="approval"?"待审批":s.waiting==="question"?"待回复":labels[s.status] || "未知";
}
export function when(time:string) {
  const d = new Date(time), now=new Date();
  if (!Number.isFinite(+d)) return "";
  if (d.toDateString()===now.toDateString()) return d.toLocaleTimeString("zh-CN",{hour:"2-digit",minute:"2-digit",hour12:false});
  now.setDate(now.getDate()-1);
  return d.toDateString()===now.toDateString()?"昨天":(d.getMonth()+1)+"月"+d.getDate()+"日";
}

export const permissions={send:"发送和回答",create:"新建任务与会话",stop:"停止会话",approve:"审批操作",files:"会话图片",details:"分支与操作明细",documents:"项目文件预览",manage:"管理会话与模型",organize:"任务和专题管理",dispatch:"机器人派工与群发",configureBots:"配置机器人与团队",reviewWork:"交付与决策",upload:"发送附件",source:"源码与 Git",board:"画布批注",screen:"窗口截图",reading:"阅读接力"};
export type Kind="task"|"project"|"topic"|"bot"|"group";
export const boardLabels={todo:"待办",doing:"进行中",review:"待审阅",done:"完成"};
export interface CardFields {
  kind:Kind;entityId:string;workspaceId?:string;topicId?:string;task?:DirectTask;bot?:DirectBot;group?:DirectGroup;
  section?:DeviceCatalog["topics"][number];summary?:string;
}
export const alive=(c:Connection)=>!!c.data&&!c.offline&&!c.error;
export const projectKey=(peerId:string,id:string)=>peerId+"/project:"+id;
export function cardsFor(connections:Connection[]) {
  const index=new Map<string,Card>();
  for(const connection of connections) {
    const data=connection.data;
    if(!data)continue;
    const {catalog,directory}=data;
    const project=(id?:string)=>catalog?.projects.find(p=>p.id===id)?.name||data.project;
    const add=(taskId:string,title:string,fields:CardFields,time="")=>{
      const key=connection.peer.id+"/"+taskId;
      const card:Card={key,taskId,connection,sessions:[],title,project:project(fields.workspaceId),time,pending:[],running:0,snippet:"",...fields};
      index.set(key,card);
      return card;
    };
    if(catalog){
      for(const p of catalog.projects)add("project:"+p.id,p.name,{kind:"project",entityId:p.id,workspaceId:p.id,summary:p.description});
      for(const t of catalog.topics)add("topic:"+t.id,t.name,{kind:"topic",entityId:t.id,topicId:t.id,section:t,summary:t.description,workspaceId:t.workspaceIds[0]});
    }
    if(directory){
      for(const task of directory.tasks){
        const entry=add(task.id,task.title,{kind:"task",entityId:task.id,task,workspaceId:task.workspaceId,topicId:task.topicId,summary:task.description},task.updatedAt);
        entry.topic=catalog?.topics.find(t=>t.id===task.topicId)?.name;
      }
      for(const bot of directory.bots)add("bot:"+bot.id,bot.name,{kind:"bot",entityId:bot.id,bot,workspaceId:bot.workspaceId??catalog?.projects.find(p=>p.common)?.id});
      for(const g of directory.groups)add("group:"+g.id,g.name,{kind:"group",entityId:g.id,group:g});
    }
    for(const s of data.sessions??[]){
      const taskId=s.botId?"bot:"+s.botId:s.taskId||s.id;
      const key=connection.peer.id+"/"+taskId;
      const card=index.get(key)??add(taskId,s.title,{kind:"task",entityId:taskId,workspaceId:s.workspaceId,topicId:s.topicId});
      card.topic=card.topic??s.topic;
      card.sessions.push(s);
      if(needs(s))card.pending.push(s);
      if(!s.archived&&s.status==="running")card.running++;
      if(s.updatedAt>=card.time||!card.snippet){
        if(s.updatedAt>=card.time)card.time=s.updatedAt;
        card.snippet=s.snippet||s.name||"";
      }
    }
  }
  return Array.from(index.values()).sort((a,b)=>b.time.localeCompare(a.time));
}
export function belongs(card:Card,folder:Card) {
  if(card.connection.peer.id!==folder.connection.peer.id)return false;
  if(folder.kind==="project")return card.workspaceId===folder.entityId||!!card.section?.workspaceIds.includes(folder.entityId);
  if(folder.kind==="topic")return card.topicId===folder.entityId;
  if(folder.kind==="bot")return card.task?.holder?.id===folder.entityId;
  return false;
}

export function threadTree(rows:DeviceSession[]) {
  const ids=new Set(rows.map(s=>s.id)), groups=new Map<string,DeviceSession[]>();
  for(const s of rows) {
    const parent=s.parentId && ids.has(s.parentId) ? s.parentId:"";
    if(!groups.has(parent)) groups.set(parent,[]);
    groups.get(parent)!.push(s);
  }
  for(const group of groups.values()) group.sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt));
  return groups;
}
export const requestId=()=>crypto.randomUUID();
export function combine(old:DeviceMessage[],page:DeviceMessage[]) {
  if(!page.length)return old;
  const merged=new Map(old.map(m=>[m.seq,m]));
  let changed=false;
  for(const m of page) {
    const prev=merged.get(m.seq);
    if(!prev||JSON.stringify(prev)!==JSON.stringify(m)) {merged.set(m.seq,m);changed=true;}
  }
  return changed ? Array.from(merged.values()).sort((a,b)=>a.seq-b.seq):old;
}
export function replayAfter(rows:DeviceMessage[]){
  const last=rows.at(-1);
  if (!last) return;
  const mutable=rows.find(x=>x.streaming||x.pending||x.operation?.status==="running"||x.state==="running"||x.state==="held"||x.state==="waiting");
  return Math.max(0,(mutable??last).seq-1);
}
export async function fetchFile(bridge:Bridge,peer:string,sessionId:string,itemId:string,index:number,signal:AbortSignal,onProgress:(percent:number)=>void) {
  let position=0;
  let first:NonNullable<DeviceResult["chunk"]>|undefined;
  let bytes=new Uint8Array(0);
  do {
    if(signal.aborted)throw new Error("已取消");
    const {chunk}=await bridge.run(peer,{op:"document",sessionId,itemId,index,offset:position,sha256:first?.sha256});
    if(!chunk || chunk.offset!==position || !Number.isSafeInteger(chunk.size) || chunk.size<0 || chunk.size>20*1024*1024 || first&&(chunk.size!==first.size||chunk.sha256!==first.sha256)) throw new Error("文件内容已变化，请重试");
    if(!first){first=chunk;bytes=new Uint8Array(chunk.size);}
    const binary=atob(chunk.content);
    if((!binary.length&&chunk.size!==position)||position+binary.length>chunk.size) throw new Error("文件分块不完整");
    for(let i=0;i<binary.length;i++)bytes[position+i]=binary.charCodeAt(i);
    position+=binary.length;
    onProgress(Math.round(position/Math.max(1,chunk.size)*100));
  }while(position<bytes.length);
  const sha=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),n=>n.toString(16).padStart(2,"0")).join("");
  if(sha!==first.sha256) throw new Error("文件校验未通过");
  return {mime:first.mime,name:first.name,bytes};
}
