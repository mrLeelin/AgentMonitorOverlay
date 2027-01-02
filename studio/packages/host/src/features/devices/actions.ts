import { z } from "zod";
import { readFileSync, lstatSync } from "node:fs";
import { join } from "node:path";
import type { DeviceGrant, DeviceResult, DeviceRight } from "@amo-studio/protocol";
import { archived, child, denied, directory, list, ordinary, scope, type DirectHost } from "./catalog.js";
import { choicesFor, verified, forNewSession, tuningSchema } from "./models.js";
import { deskSchema, executeDesk } from "./desk.js";
import { sessionMoving } from "../../core/shared.js";
import { DeviceError, hash } from "./transport.js";
import { deviceRight } from "../../plugins/remote.js";
import { usesDesktopExecution } from "../../store/execution-policy.js";
import { missed } from "./watch.js";
import { history, projectItem } from "./projection.js";
import { companion, readDocument } from "./documents.js";

import { mobileSchema, runMobile, type MobileState } from "./mobile.js";
import { deviceSource, type DeviceContext } from "./chat.js";

const id = z.string().min(1).max(160);
const text = z.string().trim().min(1).max(12000);
const title = z.string().trim().min(1).max(100);
const requestId = z.uuid();
const edition = z.literal(2).optional();
const offset = z.number().int().min(0).max(20*1024*1024);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/).optional();
export const grantSchema = z.object({
  mode:z.enum(["selected","personal"]).optional(),workspaceId:z.string().max(160),profileId:z.string().max(160),extraWorkspaces:z.array(id).max(50).optional(),extraProfiles:z.array(id).max(50).optional(),
  rights:z.array(deviceRight).max(17),
});
export const actionSchema = z.discriminatedUnion("op", [
  deskSchema,
  z.object({op:z.literal("mobile"),command:mobileSchema}),
  z.object({ op:z.literal("receipt"), checkId:requestId }),
  z.object({ op:z.literal("models"),profileId:id,sessionId:id.optional() }),
  z.object({ op:z.literal("setModel"),sessionId:id,profileId:id,previousProfileId:id,options:tuningSchema,requestId }),
  z.object({ op:z.literal("list"), edition, directory:z.boolean().optional(), focus:z.boolean().optional(), watch:z.object({since:z.int().nonnegative(),scope:z.string().max(128)}).optional() }),
  z.object({ op:z.literal("history"), sessionId:id, focusItem:id.optional(), before:z.int().positive().optional(), after:z.int().nonnegative().optional(), edition }),
  z.object({ op:z.literal("image"), sessionId:id, itemId:id, index:z.int().nonnegative() }),
  z.object({ op:z.literal("document"), sessionId:id, itemId:id, index:z.int().nonnegative(), offset, sha256 }),
  z.object({ op:z.literal("appUpdate"), offset:offset.optional(), sha256 }),
  z.object({ op:z.literal("create"), text, requestId, options:tuningSchema.optional(), title:title.optional(), workspaceId:id.optional(), profileId:id.optional(), topicId:id.optional() }),
  z.object({ op:z.literal("start"), taskId:id, profileId:id, text, options:tuningSchema.optional(), requestId }),
  z.object({ op:z.literal("rename"), sessionId:id, title, requestId }),
  z.object({ op:z.literal("archive"), sessionId:id, archived:z.boolean(), requestId }),
  z.object({ op:z.literal("send"), upload:z.uuid().optional(), sessionId:id, text, requestId }),
  z.object({ op:z.literal("stop"), startedAt:z.string().max(80).optional(), sessionId:id, requestId }),
  z.object({ op:z.literal("approve"), sessionId:id, itemId:id, decision:z.enum(["accept","decline"]), requestId }),
  z.object({ op:z.literal("review"), sessionId:id, itemId:id, decision:z.enum(["approve","revise","dismiss"]), feedback:text.optional(), requestId }),
  z.object({ op:z.literal("answer"), inlineScope:sha256, sessionId:id, itemId:id, requestId, answers:z.array(z.object({id:z.string().max(4096),selected:z.array(z.string().max(1000)).max(30),other:z.string().max(4096).optional()})).min(1).max(20) }),
]);

export async function operate(host: DirectHost, grant: DeviceGrant, name: string, raw: unknown, remember: (id: string) => void, confirmed:readonly string[]=[], mobile?:MobileState, peer="", context?:DeviceContext): Promise<DeviceResult> {
  const action=actionSchema.parse(raw);
  const permitted=scope(host,grant);
  const {options,canSee,workspaces,models,project,model}=permitted;
  const rights=grant.rights;
  // The cache identity changes when any permission is removed, even if this connection remains open.
  const base={name,mobileTools:true,modelPicker:true,project:project.builtin?"未指定项目":project.name,model:model.label,rights,edition:2 as const,
    scope:hash(JSON.stringify([grant.mode??"selected",permitted.personal?null:options.projects.map(p=>p.id),permitted.personal?null:options.profiles.map(p=>p.id),rights]))};
  const need=(right:DeviceRight)=>{ if (!rights.includes(right)) throw new DeviceError("电脑未授权这项操作"); };
  if(action.op==="mobile"){
    if(!mobile)throw denied();
    return runMobile(host,permitted,base,mobile,peer,action.command,need,remember);
  }
  if (action.op==="receipt")return {...base,confirmed:confirmed.includes(action.checkId)};
  if (action.op==="desk")return executeDesk(host,permitted,base,action,remember,context);
  if (action.op==="list") {
    const full=action.edition===2&&!!action.directory;
    const sessions=host.store.listSessions();
    const focus=full&&!!action.focus;
    const result:DeviceResult={...base,eventSeq:full?host.store.lastEventSeq():undefined,focusSnapshot:full||undefined,catalog:action.edition===2&&!focus?options:undefined,sessions:list(host,permitted,action.edition===2,full,sessions,focus),
      directory:full?directory(host,permitted,sessions,focus):undefined};
    if(focus&&action.watch?.scope===base.scope)Object.assign(result,missed(host,action.watch.since,result));
    return result;
  }
  if(action.op==="models"){
    if(!rights.some(r=>r==="create"||r==="manage"||r==="configureBots")) throw new DeviceError("未授权选择型号");
    const session=action.sessionId?host.store.getSession(action.sessionId):undefined;
    if(action.sessionId&&(!session||!canSee(session,session.taskId?host.store.getTask(session.taskId):undefined)))throw denied();
    const {models,defaultFast}=await choicesFor(host,permitted,action.profileId,session);
    return {...base,choices:{models,defaultFast}};
  }
  if (action.op==="appUpdate") return {...base,chunk:await companion(action.offset,action.sha256)};
  if (action.op==="create" || action.op==="start") {
    need("create");
    const profileId=action.profileId??model.id;
    if (!models.some(p=>p.id===profileId)) throw denied();
    if (action.op==="create") {
      const workspaceId=action.workspaceId??project.id;
      if (!workspaces.some(w=>w.id===workspaceId) || action.topicId && !options.topics.some(t=>t.id===action.topicId&&(permitted.personal||t.workspaceIds.includes(workspaceId)))) throw denied();
      const tuning=await forNewSession(host,permitted,profileId,action.options);
      remember(action.requestId);
      const {session}=await host.tasks.createTask({workspaceId,topicId:action.topicId,title:action.title||action.text.slice(0,60),firstSession:{profileId,text:action.text,options:tuning}});
      return {...base,sessionId:session?.id};
    }
    const task=host.store.getTask(action.taskId);
    if(!task||!permitted.canSeeTask(task)||task.botId||task.archivedAt||task.holderSwitch)throw denied();
    const previous=host.store.listSessions({taskId:task.id});
    if(previous.length&&!previous.some(s=>canSee(s,task)))throw denied();
    if(!ordinary(task))need("dispatch");
    const tuning=await forNewSession(host,permitted,profileId,action.options);
    const before=host.store.getTask(task.id);
    if(!before||!permitted.canSeeTask(before)||before.workspaceId!==task.workspaceId||before.updatedAt!==task.updatedAt)throw denied();
    const checkAccess=()=>{
      const current=host.store.getTask(task.id);
      if(!current||!permitted.canSeeTask(current)||usesDesktopExecution(host.store,current))throw new DeviceError("此任务使用电脑端执行授权，请在电脑上启动。");
    };
    checkAccess();
    remember(action.requestId);
    const session=await host.tasks.addSession(task.id,{profileId,text:action.text,...(tuning?{options:tuning}:{})},checkAccess);
    return {...base,sessionId:session.id};
  }
  const s=host.store.getSession(action.sessionId);
  const task=s?.taskId?host.store.getTask(s.taskId):undefined;
  if (!s || !canSee(s,task)) throw denied();
  const related=()=>host.store.listSessions(task?{taskId:task.id}:{topicId:s.topicId!});
  const view={rights,extended:true,root:workspaces.find(w=>w.id===s.workspaceId)!.path,children:new Set<string>()};
  if (action.op==="history") {
    view.extended=action.edition===2;
    if (!view.extended && (child(s)||archived(s))) throw denied();
    if (rights.includes("details")) for (const other of related()) if (canSee(other,task)) view.children.add(other.id);
    // A device can have the approve grant while an individual task still requires its own desktop.
    const desktopExecutionOnly=view.extended&&task&&usesDesktopExecution(host.store,task)?true:undefined;
    return {...base,desktopExecutionOnly,...history(host.store,s.id,action,view)};
  }
  if (action.op==="document"||action.op==="image") {
    need(action.op==="document"?"documents":"files");
    const item=host.store.getItem(action.itemId);
    if (!item || item.sessionId!==s.id || !projectItem(item,view)) throw new DeviceError(action.op==="image"?"图片不存在":"文件不可用或未授权");
    if (action.op==="document") return {...base,chunk:await readDocument(item,view.root,action.index,action.offset,action.sha256)};
    const imageId=item.type==="user" && item.images?.filter(i=>i.id)[action.index]?.id;
    if (!imageId) throw new DeviceError("图片不存在");
    const a=host.attachments.get(imageId);
    const ext=new Map([["image/png",".png"],["image/jpeg",".jpg"],["image/gif",".gif"],["image/webp",".webp"]]).get(a.mime);
    if (!ext || a.path!==join(host.attachments.dir(),imageId+ext)) throw new DeviceError("仅支持会话图片");
    const stat=lstatSync(a.path);
    if (!stat.isFile() || stat.nlink!==1 || stat.size>2500000) throw new DeviceError("请在电脑上查看大图");
    return {...base,image:"data:"+a.mime+";base64,"+readFileSync(a.path).toString("base64")};
  }
  if (child(s)||s.holderRetired||task?.archivedAt) throw new DeviceError("此会话仅可查看");
  // Device send/dispatch grants do not include a desktop project's execution consent.
  // Check before dispatching either attachment or text, including input to a running turn.
  if (["send","answer","approve","setModel"].includes(action.op) && task && usesDesktopExecution(host.store,task)) {
    throw new DeviceError("这个任务使用了电脑端的执行授权，请在电脑上处理。");
  }
  if (task?.botId&&!permitted.bots.find(b=>b.id===task.botId)?.enabled) throw new DeviceError("机器人已暂停");
  if (task&&!ordinary(task)&&!task.botId&&["send","answer"].includes(action.op)) need("dispatch");
  if (action.op==="archive") {
    need("manage"); need("details");
    if (archived(s)===action.archived) throw new DeviceError("归档状态已变化，请刷新");
    // The runtime may archive a whole tree. Refuse a mixed-scope tree or an active task, even with stop permission.
    const all=related();
    if (all.some(x=>!canSee(x,task)||sessionMoving(x))) throw new DeviceError("任务含运行中或未授权的会话，请在电脑上操作");
    remember(action.requestId);
    if (action.archived) await host.sessions.archive(s.id); else await host.sessions.unarchive(s.id);
    return base;
  }
  if (archived(s)||s.writer!=="workbench") throw new DeviceError("这个会话只能查看");
  if(action.op==="setModel"){
    need("manage");
    if (s.profileId!==action.previousProfileId) throw new DeviceError("会话渠道已变化，请刷新后重试");
    if (sessionMoving(s))throw new DeviceError("请等本轮结束再修改模型和推理强度");
    if (task?.botId && permitted.bots.some(b=>b.homeSessionId===s.id))throw new DeviceError("主聊天跟随机器人配置，请在机器人设置调整");
    if (task&&!ordinary(task)&&!task.botId)need("dispatch");
    const switching=action.profileId!==s.profileId;
    if (switching && (task&&!ordinary(task)||!rights.includes("send")))throw new DeviceError("此会话只能在当前渠道内选择型号");
    const catalog=await choicesFor(host,permitted,action.profileId,s);
    const chosen=verified(catalog.models,action.options);
    const next=await host.tasks.withDefaults(action.profileId,chosen);
    const now=host.store.getSession(s.id);
    const owner=now?.taskId?host.store.getTask(now.taskId):undefined;
    if (!now || now.profileId!==s.profileId || now.updatedAt!==s.updatedAt || sessionMoving(now)||!canSee(now,owner)||now.writer!=="workbench"||owner?.archivedAt) throw new DeviceError("会话状态已变化，请刷新后重试");
    remember(action.requestId);
    try {
      if(switching)await host.sessions.switchProfile(s.id,{profileId:action.profileId,model:next.model},next);
      else await host.sessions.updateSessionOptions(s.id,{model:next.model??null,effort:next.effort??null,fast:next.fast??null});
    }catch{throw new DeviceError("当前会话无法更改设置，请检查渠道和执行状态");}
    return base;
  }
  if (action.op==="rename") {
    need("manage");remember(action.requestId);
    await host.sessions.renameSession(s.id,action.title);
    return base;
  }
  need(action.op==="answer"?"send":action.op==="review"?"approve":action.op);
  if(action.op==="stop"&&action.startedAt){
    const at=host.store.db.prepare("SELECT created_at AS at FROM items WHERE session_id=? AND type='turn' ORDER BY seq DESC LIMIT 1").get(s.id)?.at??s.updatedAt;
    if(s.status!=="running"||at!==action.startedAt)throw new DeviceError("本轮已变化，请重新查看");
  }
  if(action.op==="send"&&action.upload){
    need("upload");
    if(!mobile)throw denied();
    remember(action.requestId);
    await mobile.send(host,peer,s.id,action.text,action.upload,deviceSource(host,grant,peer,s.id,true));
    return base;
  }
  remember(action.requestId);
  if (action.op==="send") await host.sessions.sendMessage(s.id,action.text,[],[],{fromPerson:true,afterTurn:true,queuedFromDevice:deviceSource(host,grant,peer,s.id,false)});
  else if (action.op==="stop") await host.sessions.interrupt(s.id);
  else {
    const item=host.store.getItem(action.itemId);
    if (!item||item.sessionId!==s.id||(item.type!=="approval"&&item.type!=="question")||item.state!=="pending") throw new DeviceError("该请求已失效");
    const shown=projectItem(item,view);
    if (!shown?.pending || Buffer.byteLength(JSON.stringify(shown))>500000) throw new DeviceError("请在电脑上处理该请求");
    if(action.op==="answer"&&action.inlineScope){
      const q=shown.questions?.[0],a=action.answers[0];
      if(action.inlineScope!==base.scope||shown.questions?.length!==1||!q||q.options.length||!q.question.trim()||q.question.length>180||
        action.answers.length!==1||a?.id!==q.id||a.selected.length||!a.other?.trim())throw new DeviceError("提问已变化，请在手机上重新查看");
    }
    if (action.op==="approve"&&item.type==="approval") await host.sessions.respondApproval(s.id,item.approvalId,action.decision);
    else if (action.op==="answer"&&item.type==="question"&&shown.questions?.length) await host.sessions.answerQuestion(s.id,item.id,{action:"answer",answers:action.answers});
    else if (action.op==="review"&&item.type==="question"&&shown.plan) await host.sessions.answerQuestion(s.id,item.id,{action:action.decision,feedback:action.feedback});
    else throw new DeviceError("请在电脑上处理该请求");
  }
  return base;
}
