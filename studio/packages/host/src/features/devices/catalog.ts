import { checkingDelivery, supportsBotRuntime, topicWorkspaceIds, type DeviceCatalog, type DeviceGrant, type DeviceSession, type DirectDirectory, type Session, type Task, type TaskResult } from "@amo-studio/protocol";
import type { FeatureHost } from "../../core/feature.js";
import { usesDesktopExecution } from "../../store/execution-policy.js";
import { DeviceError } from "./transport.js";

export type DirectHost=FeatureHost<"config" | "sessions" | "tasks" | "attachments" | "topics" | "bots" | "orchestration" | "canvases">;
export const ordinary=(t:Task)=>!t.remote&&!t.archivedAt&&!t.botId&&!t.executorBot&&!t.holderBot&&!t.managerTaskId&&!t.lead;
export const child=(s:Session)=>s.kind!=="main"||!!s.startedBy;
export const archived=(s:Session)=>!!s.archivedAt||s.writer==="archived";
export const denied=()=>new DeviceError("会话不可用或未授权");
const botEnabled=(host:DirectHost)=>host.store.getKv("bots.enabled")?.value!=="0";

export function scope(host:DirectHost,grant:DeviceGrant) {
  const personal=grant.mode==="personal";
  const projects=new Set([grant.workspaceId,...grant.extraWorkspaces??[]]);
  const profiles=new Set([grant.profileId,...grant.extraProfiles??[]]);
  const all=host.store.listWorkspaces();
  const workspaces=all.filter(w=>!w.archivedAt&&(personal||projects.has(w.id)&&!w.builtin));
  const models=host.profiles.filter(p=>!p.hidden&&(personal||profiles.has(p.id)));
  const project=workspaces.find(w=>w.id===grant.workspaceId)??workspaces.find(w=>!w.builtin)??workspaces[0];
  const model=models.find(p=>p.id===grant.profileId)??models[0];
  if(!project||!model)throw new DeviceError("项目或模型已不可用，请在电脑上调整授权");
  const activeProjects=new Set(workspaces.map(w=>w.id));
  const tasks=host.store.listTasks();
  const topics=host.store.listTopics().flatMap(t=>{
    if(t.archivedAt)return [];
    const ids=topicWorkspaceIds(t,tasks,all);
    // A partially visible topic must not leak a hidden project, task or topic transcript.
    if(!personal&&(!ids.length||ids.some(id=>!activeProjects.has(id))||t.workspaceIds.some(id=>!activeProjects.has(id))))return [];
    return [{id:t.id,name:t.title,workspaceIds:ids.filter(id=>activeProjects.has(id)),explicit:t.workspaceIds.filter(id=>activeProjects.has(id)),description:personal?t.description:undefined}];
  });
  const options:DeviceCatalog={
    projects:workspaces.map(w=>({id:w.id,name:w.builtin?"未指定项目":w.name,common:!!w.builtin,description:personal?w.description?.slice(0,500):undefined})),
    profiles:models.map(p=>({id:p.id,name:p.label,bots:supportsBotRuntime(p.runtime),runtime:p.runtime,unavailable:!!p.unavailable})),
    topics,
  };
  const enabled=personal&&botEnabled(host);
  // No file reads for the four-second poll. Only load the Bot's editable profile after opening its page.
  const bots=enabled ? host.store.db.prepare(
    "SELECT id,task_id AS taskId,home_session_id AS homeSessionId,json_extract(data,'$.name') AS name,json_extract(data,'$.avatar') AS avatar,json_extract(data,'$.enabled') AS enabled,json_extract(data,'$.workspaceId') AS workspaceId,json_extract(data,'$.profileId') AS profileId,json_extract(data,'$.model') AS model FROM studio_bots WHERE json_extract(data,'$.deletedAt') IS NULL ORDER BY name_key"
  ).all().map(r=>({id:String(r.id),taskId:r.taskId?String(r.taskId):null,homeSessionId:r.homeSessionId?String(r.homeSessionId):null,name:String(r.name),avatar:typeof r.avatar==="string"?r.avatar:null,enabled:!!r.enabled,workspaceId:r.workspaceId?String(r.workspaceId):null,profileId:String(r.profileId),model:r.model?String(r.model):null})) : [];
  const validBotIds=new Set(bots.map(b=>b.id));
  const topicIds=new Set(topics.map(t=>t.id));
  const canSeeTask=(t:Task)=>!t.remote&&activeProjects.has(t.workspaceId)&&
    (personal?(!t.archivedAt||grant.rights.includes("details"))&&(!t.botId||validBotIds.has(t.botId)):ordinary(t));
  const canSee=(s:Session,t?:Task)=>{
    if(s.runtime==="remote"||!activeProjects.has(s.workspaceId)||(!personal&&!models.some(m=>m.id===s.profileId)))return false;
    if((archived(s)||child(s)||s.holderRetired)&&!grant.rights.includes("details"))return false;
    if(!t)return personal&&!s.taskId&&!!s.topicId&&topicIds.has(s.topicId);
    if(t.id!==s.taskId||!canSeeTask(t))return false;
    return personal||s.workspaceId===t.workspaceId&&!s.botConversation&&!s.botLeadTerm&&!s.holderRetired;
  };
  return {personal,review:grant.rights.includes("reviewWork"),send:grant.rights.includes("send"),enabled,workspaces,models,project,model,options,canSee,canSeeTask,tasks,bots};
}
export type Access=ReturnType<typeof scope>;
/** The periodic directory, detail and final write must agree on which complete report can be reviewed. */
export function reviewableDelivery(task:Task,result:TaskResult) {
  return !task.managerTaskId&&!task.archivedAt&&result.state==="submitted"&&!checkingDelivery(result)&&result.summary.length<=16000&&result.verification.length<=10000;
}
export function directory(host:DirectHost, access:Access, sessions:Session[], focus=false):DirectDirectory {
  const {personal,enabled,bots,tasks,canSee,canSeeTask,options}=access;
  const taskIndex=new Map(tasks.map(t=>[t.id,t]));
  const decisions=new Map<string,string[]>();
  if(personal&&access.review)for(const d of host.store.listDecisions({state:"open"})){
    if(d.taskId&&!d.routedToTaskId)decisions.set(d.taskId,[...decisions.get(d.taskId)??[],d.id]);
  }
  const known=new Set(sessions.map(s=>s.taskId));
  const visible=new Set(sessions.filter(s=>s.taskId&&canSee(s,taskIndex.get(s.taskId))).map(s=>s.taskId));
  // Bound uploaded images in the periodic poll. The individual bot page also serves its own avatar.
  let pngBudget=focus?0:256*1024;
  return {
    personal,botsEnabled:enabled,
    tasks:tasks.filter(t=>!t.botId&&canSeeTask(t)&&(personal||!known.has(t.id)||visible.has(t.id))).map(t=>{
      const b=t.holderBot??t.executorBot;
      const root=!t.managerTaskId&&!t.archivedAt;
      const canReview=personal&&access.review&&root;
      // Read-only peers also show review-column reminders. Only the flag is shared without the right to review.
      const delivery=root&&(canReview||t.column==="review")?host.orchestration.results(t.id).at(-1):undefined;
      return {id:t.id,title:(t.title||t.firstMessage||"未命名任务").slice(0,180),workspaceId:t.workspaceId,
        topicId:t.topicId&&options.topics.some(topic=>topic.id===t.topicId)?t.topicId:undefined,
        checkingDelivery:checkingDelivery(delivery)?true as const:undefined,
        reviewId:canReview&&delivery&&reviewableDelivery(t,delivery)?delivery.id:undefined,
        decisionIds:canReview&&access.send?decisions.get(t.id):undefined,
        archived:!!t.archivedAt,column:t.column,updatedAt:t.updatedAt,lead:personal&&!!t.lead,
        managerId:personal?t.managerTaskId??undefined:undefined,description:personal&&!focus?t.description?.slice(0,600):undefined,
        holder:personal&&b?{id:b.id,name:b.name}:undefined};
    }),
    bots:focus?[]:bots.map(b=>{
      let open=0,waiting=0;
      try {for(const item of host.bots.items.list(b.id)){
        if(item.status==="needs_you")waiting++;
        if(!["canceled","done"].includes(item.status))open++;
      }}catch{ /* One damaged item must not hide the other Bots. */ }
      let avatar=b.avatar;
      if(avatar?.startsWith("data:image/png;base64,")){
        if(avatar.length>pngBudget)avatar=null;
        else pngBudget-=avatar.length;
      }
      return {...b,avatar,open,waiting};
    }),
    groups:enabled&&!focus?host.bots.groups().map(g=>({id:g.id,name:g.name,memberIds:g.memberIds})):[],
  };
}
export function list(host:DirectHost, access:Access, extended:boolean, withDirectory:boolean, sessions:Session[], focus=false) {
  const tasks=new Map(access.tasks.map(t=>[t.id,t]));
  const topics=new Map(access.options.topics.map(t=>[t.id,t]));
  const filtered=sessions.filter(s=>{
    const t=s.taskId?tasks.get(s.taskId):undefined;
    if(!withDirectory&&(!t||!ordinary(t)))return false;
    return access.canSee(s,t)&&(extended||!child(s)&&!archived(s));
  });
  const ids=new Set(filtered.map(s=>s.id));
  const last=host.store.db.prepare("SELECT substr(json_extract(body,'$.markdown'),1,150) AS text FROM items WHERE session_id=? AND type='agent' ORDER BY seq DESC LIMIT 1");
  const activity=host.store.db.prepare("SELECT created_at AS at FROM items WHERE session_id=? ORDER BY seq DESC LIMIT 1");
  const turn=host.store.db.prepare("SELECT created_at AS at FROM items WHERE session_id=? AND type='turn' ORDER BY seq DESC LIMIT 1");
  const pending=host.store.db.prepare("SELECT id,type FROM items WHERE session_id=? AND type IN ('approval','question') AND json_extract(body,'$.state')='pending' ORDER BY seq DESC");
  return filtered.map((s):DeviceSession=>{
    const t=s.taskId?tasks.get(s.taskId):undefined;
    const topic=topics.get(s.topicId||t?.topicId||"");
    const base={id:s.id,title:t?.title||topic?.name||s.title||"未命名任务",name:s.title,status:s.status,updatedAt:s.updatedAt};
    if(!extended)return base;
    const parent=s.parentId||s.startedBy;
    const requests=archived(s)?[]:pending.all(s.id) as NonNullable<DeviceSession["requests"]>;
    const waiting=requests[0]?.type;
    if(access.send&&!child(s)&&!s.holderRetired&&s.writer==="workbench"&&!t?.archivedAt&&requests.some(r=>r.type==="question")&&
        !(t&&usesDesktopExecution(host.store,t)))for(const r of requests){
      if(r.type!=="question")continue;
      const item=host.store.getItem(r.id);
      if(item?.type!=="question"||item.form||item.plan||item.questions?.length!==1)continue;
      const q=item.questions[0]!;
      if(!q.secret&&!q.options.length&&q.question.trim()&&q.question.length<=180){r.reply=q.id;r.prompt=q.question;}
    }
    const running=s.status==="running";
    const lastActivity=running?String(activity.get(s.id)?.at??s.updatedAt):undefined;
    const startedAt=running?String(turn.get(s.id)?.at??s.updatedAt):undefined;
    const state={...base,startedAt,lastActivity,endedAt:s.endedAt,requests:requests.length?requests:undefined};
    if(focus)return {...state,taskId:s.taskId??undefined,kind:s.kind,archived:archived(s)||!!t?.archivedAt,
      waiting:waiting==="approval"||waiting==="question"?waiting:undefined};
    const preview=last.get(s.id)?.text;
    return {...state,tuning:{model:s.options.model,effort:s.options.effort,fast:s.options.fast},taskId:s.taskId||"topic:"+s.topicId,topicId:topic?.id,botId:t?.botId,profileId:s.profileId,workspaceId:s.workspaceId,kind:s.kind,
      parentId:parent&&ids.has(parent)?parent:undefined,archived:archived(s),
      readonly:archived(s)||!!t?.archivedAt||!!s.holderRetired||child(s)||s.writer!=="workbench",topic:topic?.name,
      waiting:waiting==="approval"||waiting==="question"?waiting:undefined,snippet:typeof preview==="string"?preview:undefined};
  });
}
