import { z } from "zod";
import { DEFAULT_BOT_PREFERENCES, supportsFast, supportsReadOnlyBotRuntime, type DeviceResult, type DeviceRight, type DirectBotConfig, type StudioBot } from "@amo-studio/protocol";
import { reviewableDelivery, type Access, type DirectHost } from "./catalog.js";
import { DeviceError, hash } from "./transport.js";
import { forNewSession, tuningSchema } from "./models.js";
import { HostError, sessionMoving } from "../../core/shared.js";
import { deviceFollowUp, deviceGroupWork, groupChat, sendGroup, type DeviceContext } from "./chat.js";

const id=z.string().trim().min(1).max(160);
const title=z.string().trim().min(1).max(100);
const text=z.string().trim().min(1).max(12000);
const workspaceIds=z.array(id).max(250);
const column=z.enum(["todo","doing","review","done"]);
const config=z.object({
  name:title.max(40),purpose:text.max(8000),workspaceId:id.nullable(),profileId:id,
  model:z.string().trim().max(256).nullable().optional(),effort:z.string().trim().max(50).nullable().optional(),
  fast:z.boolean().nullable().optional(),allowGroupAsk:z.boolean().optional(),
}).strict();
const commands=z.discriminatedUnion("type",[
  z.object({type:z.literal("createTopic"),title,workspaceIds}),
  z.object({type:z.literal("editTopic"),id,title,description:z.string().max(2000),workspaceIds}),
  z.object({type:z.literal("topicChat"),id,workspaceId:id,profileId:id,text,options:tuningSchema.optional()}),
  z.object({type:z.literal("fileTask"),title,workspaceId:id,topicId:id.optional(),description:z.string().max(2000).optional()}),
  z.object({type:z.literal("editTask"),id,title,column,description:z.string().max(2000).optional(),topicId:id.nullable(),updatedAt:id}),
  z.object({type:z.literal("archiveTask"),id,archived:z.boolean()}),
  z.object({type:z.literal("workflow"),id}),
  z.object({type:z.literal("decision"),id,taskId:id,text}),
  z.object({type:z.literal("reviewDelivery"),id,taskId:id,accept:z.boolean(),text}),
  z.object({type:z.literal("bot"),id}),
  z.object({type:z.literal("saveBot"),id:id.optional(),revision:id.optional(),config}),
  z.object({type:z.literal("pauseBot"),id,enabled:z.boolean()}),
  z.object({type:z.literal("botChat"),id,newChat:z.boolean(),text}),
  z.object({type:z.literal("dispatch"),id,text,title:title.optional(),workspaceId:id,topicId:id.optional()}),
  z.object({type:z.literal("item"),botId:id,id,version:z.int().positive(),op:z.enum(["comment","answer","done","canceled","planned","working"]),text:text.max(4000).optional()}),
  z.object({type:z.literal("suggestion"),botId:id,id,op:z.enum(["adopt","dismiss"]),text:text.optional()}),
  z.object({type:z.literal("group"),id}),
  z.object({type:z.literal("saveGroup"),id:id.optional(),name:title.max(40),memberIds:z.array(id).min(1).max(100)}),
  z.object({type:z.literal("post"),id,text,targetIds:z.array(id).min(1).max(100),revision:id.optional()}).strict(),
  z.object({type:z.literal("groupWork"),id,postId:id,token:z.uuid().optional()}).strict(),
  z.object({type:z.literal("groupFollow"),id,postId:id,token:z.uuid().optional()}).strict(),
  z.object({type:z.literal("stopReply"),id,postId:id,botId:id}),
]);
export const deskSchema=z.object({op:z.literal("desk"),command:commands,requestId:z.uuid().optional()});
function editFields(b:StudioBot):DirectBotConfig {
  return {name:b.name,workspaceId:b.workspaceId,profileId:b.profileId,purpose:b.purpose,model:b.model,effort:b.effort,fast:b.fast,allowGroupAsk:b.preferences?.allowGroupAsk??true};
}
const revision=(b:StudioBot)=>hash(JSON.stringify(editFields(b)));
function disabled():never{throw new DeviceError("请在电脑设置中启用机器人，并检查此设备的授权");}
function invalid():never{throw new DeviceError("目标不存在或不在当前授权范围内，请刷新");}
export async function executeDesk(host:DirectHost,access:Access,base:DeviceResult,action:z.infer<typeof deskSchema>,remember:(id:string)=>void,context?:DeviceContext):Promise<DeviceResult> {
  if(!access.personal)throw new DeviceError("这项操作需要在电脑的设备连接中确认「我的设备」");
  const command=action.command;
  const can=(r:DeviceRight)=>base.rights.includes(r);
  const write=(...rights:DeviceRight[])=>{
    if(!action.requestId||!rights.every(can))throw new DeviceError("电脑未授权这项操作，请在「设备连接」调整权限");
    remember(action.requestId);
    return action.requestId;
  };
  const workspace=(id:string)=>access.workspaces.find(w=>w.id===id)??invalid();
  const profile=(id:string)=>access.models.find(p=>p.id===id&&!p.unavailable)??invalid();
  const topic=(id:string)=>access.options.topics.find(t=>t.id===id)??invalid();
  const task=(id:string)=>{
    const t=access.tasks.find(t=>t.id===id);
    return t && !t.botId && access.canSeeTask(t) ? t:invalid();
  };
  const bot=(id:string)=>{
    if(!access.enabled)disabled();
    if(!access.bots.some(b=>b.id===id))invalid();
    return host.bots.bot(id);
  };
  const group=(id:string)=>access.enabled&&host.bots.groups().find(g=>g.id===id)||invalid();
  try {
    switch(command.type) {
      case "createTopic":
      case "editTopic": {
        if(command.workspaceIds.some(w=>workspace(w).builtin))invalid();
        if(command.type==="editTopic")topic(command.id);
        write("organize");
        const data={title:command.title,workspaceIds:command.workspaceIds};
        const result=command.type==="editTopic"?host.topics.updateTopic(command.id,{...data,description:command.description}):host.topics.createTopic(data);
        return {...base,entityId:result.id};
      }
      case "topicChat": {
        const t=topic(command.id),w=workspace(command.workspaceId);
        if(!w.builtin&&!t.workspaceIds.includes(w.id))invalid();
        profile(command.profileId);
        const options=await forNewSession(host,access,command.profileId,command.options);
        write("create");
        const session=await host.topics.addTopicSession(t.id,{profileId:command.profileId,workspaceId:w.id,text:command.text,options});
        return {...base,sessionId:session.id};
      }
      case "fileTask": {
        workspace(command.workspaceId);
        if(command.topicId)topic(command.topicId);
        write("organize");
        const {task:created}=await host.tasks.createTask({title:command.title,description:command.description,workspaceId:command.workspaceId,topicId:command.topicId,column:"todo"});
        return {...base,entityId:created.id};
      }
      case "editTask": {
        const t=task(command.id);
        if(t.updatedAt!==command.updatedAt||t.archivedAt)throw new DeviceError("任务已发生变化，请刷新后再编辑");
        if(command.topicId)topic(command.topicId);
        write("organize");
        host.tasks.updateTask(t.id,{title:command.title,column:command.column,topicId:command.topicId,description:command.description});
        return {...base,entityId:t.id};
      }
      case "archiveTask": {
        const t=task(command.id);
        if(!!t.archivedAt===command.archived||host.store.listSessions({taskId:t.id}).some(sessionMoving))throw new DeviceError("任务状态已变或仍在运行，请在电脑上核对");
        write("organize","details");
        if(command.archived)await host.tasks.archiveTask(t.id);else await host.tasks.unarchiveTask(t.id);
        return base;
      }
      case "workflow": {
        const t=task(command.id);
        const workflow=host.orchestration.workflow(t.id);
        const results=workflow.results.filter(r=>r.taskId===t.id).slice(-6).reverse().map((r,i)=>({
          id:r.id,summary:r.summary.slice(0,16000),verification:r.verification.slice(0,10000),state:r.state,review:r.review?.slice(0,4000),
          recognizedAt:r.recognizedAt,chatRevision:r.chatRevision,
          reviewable:!i&&can("reviewWork")&&reviewableDelivery(t,r),
        }));
        const decisions=host.store.listDecisions({state:"open"}).filter(d=>d.taskId===t.id&&d.state==="open"&&!d.routedToTaskId&&!t.managerTaskId).map(d=>({id:d.id,question:d.question,options:d.options,detail:d.detail?.slice(0,12000)}));
        return {...base,workflow:{decisions,results}};
      }
      case "reviewDelivery": {
        const t=task(command.taskId);
        const latest=host.orchestration.workflow(t.id).results.filter(r=>r.taskId===t.id).at(-1);
        if(!latest||latest.id!==command.id||!reviewableDelivery(t,latest))throw new DeviceError("交付已变化或内容过长，请在电脑上核对完整结果");
        write("reviewWork");
        host.orchestration.reviewByUser(t.id,command.id,command.accept,command.text);
        return base;
      }
      case "decision": {
        const t=task(command.taskId);
        if(host.store.getDecision(command.id)?.taskId!==t.id)invalid();
        write("reviewWork","send");
        host.orchestration.answerDecisionByUser(command.id,command.text);
        return base;
      }
      case "bot": {
        const b=bot(command.id);
        const items=host.bots.items.list(b.id).slice(0,100).map(i=>({
          id:i.id,number:i.number,status:i.status,title:i.title,version:i.version,description:i.description?.slice(0,1500),doneMeans:i.doneMeans,waitNote:i.waitNote,
          ask:i.ask?{question:i.ask.question,options:i.ask.options}:undefined,sessionId:i.sessionId,
          comments:i.comments.slice(-5).map(c=>({by:c.by,text:c.text.slice(0,500),at:c.at})),
        }));
        const suggestions=host.bots.suggestions.list(b.id).filter(s=>s.status==="open").map(s=>({id:s.id,reason:s.reason,title:s.title,action:s.action}));
        return {...base,bot:{items,suggestions,avatar:b.avatar,skillNames:b.skills?.map(s=>s.name)??[],permission:b.permission,
          ...(can("configureBots")?{config:editFields(b),revision:revision(b)}:{})}};
      }
      case "saveBot": {
        if(!access.enabled)disabled();
        const c=command.config;
        const p=profile(c.profileId);
        const previous=command.id?bot(command.id):undefined;
        if(previous&&command.revision!==revision(previous))throw new DeviceError("电脑上的机器人配置已经更改，请重新打开");
        const newChannel=!previous||previous.profileId!==c.profileId;
        if(newChannel&&!supportsReadOnlyBotRuntime(p.runtime))throw new DeviceError("此渠道不支持只读默认权限，请在电脑端选择");
        if(c.workspaceId&&workspace(c.workspaceId).builtin)invalid();
        const changes={
          name:c.name,purpose:c.purpose,workspaceId:c.workspaceId,profileId:p.id,model:c.model||null,effort:c.effort||null,
          // The paired editor cannot grant desktop execution. Leave an unchanged channel's explicit setting alone.
          ...(newChannel?{executionMode:"read-only" as const}:{}),
          fast:supportsFast(p.runtime)?c.fast??null:null,
          preferences:{...DEFAULT_BOT_PREFERENCES,allowPlaneIntake:false,...previous?.preferences,allowGroupAsk:c.allowGroupAsk??true},
        };
        if(!can("configureBots"))throw new DeviceError("电脑未授权配置机器人");
        if(newChannel||(previous.model??null)!==(c.model||null)||(previous.effort??null)!==(c.effort||null)||(previous.fast??null)!==(c.fast??null)){
          await forNewSession(host,access,p.id,{model:c.model||undefined,effort:c.effort||undefined,fast:c.fast??undefined});
          if(previous&&revision(bot(previous.id))!==command.revision)throw new DeviceError("电脑上的机器人配置已经更改，请重新打开");
        }
        write("configureBots");
        const result=previous?await host.bots.updateSettings({changes,expectedFiles:{purpose:previous.purpose}},previous.id):host.bots.save({...changes,memory:"",enabled:true});
        return {...base,entityId:result.id};
      }
      case "pauseBot": {
        bot(command.id);write("configureBots");
        host.bots.patch(command.id,{enabled:command.enabled});
        return base;
      }
      case "botChat": {
        const b=bot(command.id);
        if(!b.enabled)throw new DeviceError("机器人已暂停，请先启用");
        if(!context)invalid();
        const request=write("send",...(command.newChat||!b.homeSessionId?["create" as const]:[]));
        const origin=context.bot(b.id,command.newChat||!b.homeSessionId);
        if(command.newChat) {
          const session=await host.bots.newChat(b.id,{id:request,text:command.text},origin);
          return {...base,sessionId:session.id};
        }
        const sent=await host.bots.request(b.id,{id:request,destination:"home",text:command.text},false,undefined,undefined,origin);
        if(sent.status==="failed")throw new DeviceError("消息未能送达，请在电脑查看机器人状态");
        return {...base,sessionId:sent.sessionId??undefined};
      }
      case "dispatch": {
        const b=bot(command.id);
        if(!b.enabled)throw new DeviceError("机器人已暂停");
        profile(b.profileId);
        workspace(command.workspaceId);
        if(command.topicId)topic(command.topicId);
        write("dispatch","create");
        const {session,task:created}=await host.tasks.createTask({workspaceId:command.workspaceId,topicId:command.topicId,title:command.title||command.text.slice(0,60),
          executorBotId:b.id,firstSession:{text:command.text,profileId:b.profileId}});
        return {...base,entityId:created.id,sessionId:session?.id};
      }

      case "item": {
        const b=bot(command.botId);
        const item=host.bots.items.list(b.id).find(i=>i.id===command.id);
        if(!item||item.version!==command.version)throw new DeviceError("事项已发生变化，请刷新后再操作");
        const body={text:command.text,expectedVersion:command.version};
        if(command.op==="answer"){
          if(!command.text)invalid();
          write("send");
          await host.bots.answerItem(b.id,item.id,body);
        }else{
          write("organize");
          if(command.op==="comment")host.bots.items.note(b.id,item.id,body);
          else host.bots.items.setStatus(b.id,item.id,{status:command.op,reason:command.text,expectedVersion:item.version});
        }
        return base;
      }
      case "suggestion": {
        const b=bot(command.botId);
        const suggestion=host.bots.suggestions.list(b.id).find(i=>i.id===command.id&&i.status==="open");
        if(!suggestion)throw new DeviceError("建议已处理");
        if(command.op==="dismiss"){
          write("organize");
          host.bots.suggestions.settle(b.id,command.id,"dismiss");
          return base;
        }
        if(!command.text)invalid();
        if(!context)invalid();
        const request=write("organize","send","create");
        const session=await host.bots.newChat(b.id,{id:request,text:command.text},context.bot(b.id,true,true));
        host.bots.suggestions.settle(b.id,command.id,"adopt");
        return {...base,sessionId:session.id};
      }
      case "group": {
        const g=group(command.id);
        const history=host.bots.posts(g.id).slice(0,50);
        // The Host lists newest first. Never display an internal stage prompt as a message by the person.
        const posts=history.filter(p=>!p.coordination || p.coordination.stage==="input").reverse().map(p=>({
          id:p.id,text:p.text.slice(0,6000),createdAt:p.createdAt,author:p.author?.botName,
          replies:(p.coordination ? history.filter(s=>s.coordination?.rootId===p.id).reverse() : [p]).flatMap(stage=>stage.replies.map(r=>({
            postId:stage.id,botId:r.botId,botName:r.botName,status:r.status,
            result:!can("source") && (p.coordination?.resolution==="inspection" || p.coordination?.resolution==="directories" || !!p.coordination?.operation || !!p.coordination?.projectEvidence)
              ? "项目资料请在授权设备上查看。" : r.result?.slice(0,3000),
          }))),
        }));
        return {...base,posts,...(context?{groupChat:groupChat(host,base,context,g,history)}:{})};
      }
      case "saveGroup": {
        if(command.id)group(command.id);
        for(const id of command.memberIds)bot(id);
        write("configureBots");
        return {...base,entityId:host.bots.saveGroup({name:command.name,memberIds:command.memberIds},command.id).id};
      }
      case "post": {
        const g=group(command.id);
        if(!context || command.targetIds.some(id=>!g.memberIds.includes(id)))invalid();
        const request=write("send","dispatch");
        await sendGroup(host,base,context,g,request,command);
        return base;
      }
      case "groupWork": {
        if(!context || !can("send") || !can("dispatch") || !can("create"))throw new DeviceError("本设备没有确认派工的权限。");
        if(command.token)write("send","dispatch","create");
        return await deviceGroupWork(host,base,context,group(command.id),command);
      }
      case "groupFollow": {
        if(!context || !can("send") || !can("dispatch"))throw new DeviceError("本设备没有追加工作的权限。");
        if(command.token)write("send","dispatch");
        return await deviceFollowUp(host,base,context,group(command.id),command);
      }
      case "stopReply": {
        group(command.id);
        write("stop");
        await host.bots.stopGroupReply(command.id,command.postId,command.botId);
        return base;
      }
    }
  } catch(error) {
    if(error instanceof DeviceError)throw error;
    // Do not leak model credentials, local paths, command output or a raw provider error to the phone.
    if(error instanceof HostError) {
      if(error.code==="conflict")throw new DeviceError("状态已变化、名称重复或存在任务限制，请刷新并核对电脑上的提示");
      if(error.code==="read_only")throw new DeviceError("当前对象只读或机器人已暂停，请在电脑上检查");
      if(error.code==="bad_request")throw new DeviceError("电脑未接受这次操作，请检查项目、模型、机器人和输入内容");
    }
    throw error;
  }
}
