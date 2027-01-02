import { randomUUID } from "node:crypto";
import { completedGroupRound, groupApprovalRounds, groupSendDecision, groupSupplement, latestGroupTopic, splitRoleUpdate, type BotGroup, type BotGroupPost, type DeviceGrant, type DeviceBotBinding,
  type DeviceGroupChat, type DeviceGroupPreview, type DeviceResult, type GroupWorkPreview, type GroupWorkReceipt, type SessionItem } from "@amo-studio/protocol";
import { executionPolicyRevision, relayExecutionStamp, usesDesktopExecution, withdrawalVersion } from "../../store/execution-policy.js";
import { HostError } from "../../core/shared.js";
import { archived, child, ordinary, reviewableDelivery, scope, type DirectHost } from "./catalog.js";
import { DeviceError, hash } from "./transport.js";

type AccessGrant=DeviceGrant & {generation?:string};
type InitialExecution=NonNullable<Parameters<typeof usesDesktopExecution>[2]>["initial"];
type Source={account:"";device:string;direct:{stamp:string;upload:boolean;initial?:InitialExecution;returnId?:string}};
type WorkFactory=(groupId:string,check:()=>void)=>{preview(raw:Record<string,unknown>):GroupWorkPreview;submit(raw:Record<string,unknown>):Promise<GroupWorkReceipt>};
type Follow={originalId:string;changesAllowed:boolean;stamp:string};
type Posted={binding:string;targets:string[];preview?:{token:string;revision:string};confirmedToken?:string;receipt?:GroupWorkReceipt;follow?:Follow;
  returned?:{version:number;resultId:string};initial?:InitialExecution;opening?:string};

/** This in-memory channel is replaced on grant changes, including revoking and granting the same rights again. */
export class DeviceChannel {
  readonly id=randomUUID();
  readonly posts=new Map<string,Posted>();
  remember(id:string,post:Posted) {
    this.posts.set(id,post);
    if(this.posts.size>128)this.posts.delete(this.posts.keys().next().value!);
  }
}

export type DeviceContext={channel:DeviceChannel;check():void;work?:WorkFactory;
  bot(botId:string,create:boolean,organize?:boolean):DeviceBotBinding;
  source(sessionId:string):Source;
};
const stale=()=>new DeviceError("这次交办的授权、成员或对话已变化，尚未开工。请刷新后重新预览。");

// Keep changed-then-restored model/permission settings from reviving a previously issued device grant.
function roleVersions(host:DirectHost):Record<string,string> {
  return JSON.parse(host.store.getKv("devices.direct.v1")?.value??"{}").roleVersions??{};
}

export function botBinding(host:DirectHost,grant:AccessGrant,device:string,id:string,create:boolean,organize=false):DeviceBotBinding {
  const access=scope(host,grant),bot=host.bots.bot(id),profile=host.requireProfile(bot.profileId);
  const home=!create && bot.homeSessionId ? host.store.getSession(bot.homeSessionId) : undefined;
  if(!access.personal || !access.send || !access.bots.some(b=>b.id===id && b.enabled) || profile.hidden || profile.unavailable ||
     !create && (!home || archived(home) || home.taskId!==bot.taskId) || create && !grant.rights.includes("create") ||
     organize && !grant.rights.includes("organize"))
    throw new DeviceError("设备已无权使用该机器人或模型，请刷新授权。");
  const stamp=hash(JSON.stringify([device,grant.generation,grant.mode,grant.rights,id,roleVersions(host)[id],bot.workspaceId,bot.profileId,bot.model,
    bot.effort,bot.executionMode,profile.model,profile.reasoningEffort,create,organize,home?.id]));
  return {device,stamp,create,organize};
}

// A direct pairing has no signed-in account. Keep the peer and a non-secret revision on the queued input.
export function deviceSource(host:DirectHost,grant:AccessGrant,device:string,sessionId:string,upload:boolean):Source {
  const s=host.requireSession(sessionId);
  const task=s.taskId ? host.store.getTask(s.taskId) : undefined;
  const id=task?.botId??task?.holderBot?.id;
  const bot=id ? host.bots.bot(id) : undefined;
  const stamp=hash(JSON.stringify([device,grant.generation,grant.mode,grant.rights,s.id,s.taskId,s.workspaceId,s.profileId,s.options,s.runtime,s.cwd,
    bot?.id,id && roleVersions(host)[id],bot?.profileId,bot?.model,bot?.effort,bot?.executionMode,bot?.assignmentPolicy,task?.holderGeneration,upload]));
  return {account:"",device,direct:{stamp,upload}};
}

export function mayDeliver(host:DirectHost,grant:AccessGrant,item:Extract<SessionItem,{type:"user"}>) {
  const from=item.queuedFromDevice as Source|undefined;
  const access=scope(host,grant);
  const s=host.store.getSession(item.sessionId),task=s?.taskId ? host.store.getTask(s.taskId) : undefined;
  if(from?.direct?.returnId) {
    if(!task || !s || item.fromPerson || item.desktopInput || item.communication?.kind!=="revision")return false;
    const receipt=item.communication.deliveryReturn;
    const current=host.orchestration.results(task.id).at(-1);
    return !!receipt && current?.id===from.direct.returnId && current.state==="returned" && !current.withdrawn && !current.reopened &&
      receipt.by===(current.chatRevision?"chat":current.reviewedBy) && receipt.review===current.review &&
      validReturn(host,grant,from,task.id,s.id,from.direct.returnId);
  }
  if(!from?.direct || !s || !item.fromPerson || item.desktopInput || !access.send || !access.canSee(s,task) || archived(s) || child(s) ||
      s.holderRetired || task?.archivedAt ||
      task?.botId && !access.bots.some(b=>b.id===task.botId && b.enabled) ||
      task && !task.botId && !ordinary(task) && !grant.rights.includes("dispatch") ||
      (from.direct.upload || item.images?.length) && !grant.rights.includes("upload")) return false;
  const current=deviceSource(host,grant,from.device,s.id,from.direct.upload);
  if(current.direct.stamp!==from.direct.stamp)return false;
  const initial=from.direct.initial;
  if(initial && (!item.responsibilityFollowUp?.groupPost || item.responsibilityFollowUp.rootId!==task?.id || initial.sessionId!==s.id))return false;
  return !task || !usesDesktopExecution(host.store,task,initial ? {initial,device:from.device,grant:current.direct.stamp} : undefined);
}

export function validReturn(host:DirectHost,grant:AccessGrant,binding:{account:string;device:string},taskId:string,sessionId:string,resultId:string) {
  const from=binding as Source;
  const initial=from.direct?.initial;
  if(!initial || from.direct.returnId!==resultId || initial.sessionId!==sessionId || initial.taskId!==taskId ||
     !grant.rights.includes("reviewWork") || !grant.rights.includes("dispatch") || !grant.rights.includes("send"))return false;
  const access=scope(host,grant),task=host.requireTask(taskId),s=host.requireSession(sessionId);
  if(!access.personal || !access.canSee(s,task) || !access.bots.some(b=>b.id===initial.botId && b.enabled))return false;
  const live=deviceSource(host,grant,from.device,sessionId,false);
  return live.direct.stamp===from.direct.stamp && !usesDesktopExecution(host.store,task,{initial,device:from.device,grant:live.direct.stamp});
}

function binding(host:DirectHost,group:BotGroup,targets:readonly string[]) {
  const project=group.policy?.workspaceId ? host.requireLiveWorkspace(group.policy.workspaceId) : undefined;
  const versions=roleVersions(host);
  return hash(JSON.stringify([group.id,group.name,group.policy,group.ownerId,group.memberIds,project?.path,project?.allowedBotIds,
    [...targets].sort().map(id=>{
      const b=host.bots.bot(id),profile=host.requireProfile(b.profileId);
      return [id,versions[id],b.enabled,b.name,b.purpose,b.profileId,b.model,b.effort,b.executionMode,b.assignmentPolicy,b.preferences,profile.model,profile.reasoningEffort,profile.unavailable,profile.hidden];
    })]));
}

function mayPropose(host:DirectHost,base:DeviceResult,context:DeviceContext,group:BotGroup) {
  return !!(context.work && group.policy?.workspaceId && group.policy.mode!=="review" && host.config.featureOn("botGroupWork") &&
    base.rights.includes("send") && base.rights.includes("dispatch") && base.rights.includes("create"));
}

export function groupChat(host:DirectHost,base:DeviceResult,context:DeviceContext,group:BotGroup,posts:BotGroupPost[]):DeviceGroupChat {
  const last=latestGroupTopic(posts);
  const project=group.policy?.workspaceId ? host.requireLiveWorkspace(group.policy.workspaceId) : undefined;
  const revision=hash(JSON.stringify([context.channel.id,binding(host,group,group.memberIds),last?.id,last?.coordination?.resolution]));
  const state:DeviceGroupChat={revision,project:project?.name,canPropose:mayPropose(host,base,context,group)};
  if(!last?.coordination?.device)return state;
  const posted=context.channel.posts.get(last.id);
  const c=last.coordination;
  if(c.issue || c.stopped)state.status=c.issue ? "本轮讨论未完成，请检查成员和授权后重试。" : "本轮讨论已停止。";
  else if(posted?.receipt)state.status=postStatus(host,context.channel,last.id);
  else if(posted?.follow && project && completedGroupRound(posts,last,project.id)){
    try {
      state.follow=followTarget(host,base,context,group,posted,posted.follow).action;
      state.proposal=last.id;
    } catch {state.status="原任务、交付版本或权限已变化，请在原任务核对。";}
  }
  else if(c.proposedWork && project && completedGroupRound(posts,last,project.id)){
    if(!posted && host.bots.groupJobFacts?.(group.id,project.id,[last.id]).has(last.id))state.status="该提案已有对应任务，请在原工作台核对进度。";
    else if(state.canPropose && posted && posted.binding===binding(host,group,posted.targets)) state.proposal=last.id;
    else state.status="本次提案需要在原发送设备核对权限后确认，未自动开工。";
  }
  return state;
}

function currentReceipt(host:DirectHost,channel:DeviceChannel,postId:string,posted:Posted):GroupWorkReceipt {
  const receipt=posted.receipt!;
  if(posted.returned){
    const id="i-"+posted.returned.resultId+"-return";
    const notice=host.orchestration.workflow(receipt.taskId).deliveryNotices?.find(n=>n.id===id);
    return {...receipt,state:notice?.state==="delivered"?"delivered":notice?.state==="expired"||notice?.state==="failed"?"failed":"queued"};
  }
  if(!posted.follow){
    if(!posted.initial || !posted.opening || receipt.state!=="carded" && receipt.state!=="queued")return receipt;
    const [item]=host.store.findItems(posted.initial.sessionId,"user",{},{limit:1});
    if(!item)return receipt;
    if(item.type!=="user" || item.messagePurpose==="notification" || item.messagePurpose==="inquiry" ||
       hash(splitRoleUpdate(item.text).text)!==posted.opening)return {...receipt,state:"unknown"};
    return {...receipt,state:item.queueCancelled || item.delivery==="expired" || item.delivery==="unsent" ? "failed" : item.delivery ? "queued" : "delivered"};
  }
  const origin=channel.posts.get(posted.follow.originalId)?.initial;
  const [item]=origin ? host.store.findItems(origin.sessionId,"user",{"responsibilityFollowUp.groupPost.postId":postId},{newest:true,limit:1}) : [];
  if(!origin || item?.type!=="user" || item.responsibilityFollowUp?.rootId!==receipt.taskId || item.queuedFromDevice?.device!==origin.device)
    return {...receipt,state:"unknown"};
  return {...receipt,state:item.queueCancelled || item.delivery==="expired" || item.delivery==="unsent" ? "failed" : item.delivery ? "queued" : "delivered"};
}

function postStatus(host:DirectHost,channel:DeviceChannel,id:string) {
  const posted=channel.posts.get(id);
  if(!posted?.receipt)return posted?.follow ? "补充要求待本人确认，尚未发送。" : undefined;
  const receipt=currentReceipt(host,channel,id,posted);
  if(posted.returned)return "第 "+posted.returned.version+" 版的修改要求"+(receipt.state==="failed"?"未送达，请在原任务核对。":
    receipt.state==="delivered"?"已送达原负责人。":"已登记，等待送入执行会话。");
  if(posted.follow)return {carded:"补充要求已登记。",queued:"补充要求已在原任务排队。",delivered:"补充要求已送达原任务。",
    failed:"补充要求已取消或失效，未送达。",unknown:"请在原任务核对补充要求的送达情况。"}[receipt.state];
  return {carded:"已创建任务，正在安排启动。",queued:"已在原工作台排队。",delivered:"工作要求已送达。",
    failed:"任务已记录，启动失败，请在原工作台核对。",unknown:"已记录交办，送达状态待核对。"}[receipt.state];
}

export async function sendGroup(host:DirectHost,base:DeviceResult,context:DeviceContext,group:BotGroup,request:string,
  command:{text:string;targetIds:string[];revision?:string}) {
  const posts=host.bots.posts(group.id);
  const chat=groupChat(host,base,context,group,posts);
  if(command.revision!==undefined && command.revision!==chat.revision)throw new DeviceError("项目、成员或上文已变化，消息未发出。请刷新核对原稿。");
  const targets=[...new Set(command.targetIds)].sort();
  if(!targets.length || targets.length!==command.targetIds.length)throw new DeviceError("请核对接收成员。");
  const stamp=binding(host,group,targets);
  const posted:Posted={binding:stamp,targets};
  const check=()=>{
    context.check();
    if(binding(host,host.bots.group(group.id),targets)!==stamp)throw stale();
  };
  const natural=group.policy?.workspaceId ? {mode:group.policy.mode,topicId:latestGroupTopic(posts)?.id??null,defaultWorkspaceId:group.policy.workspaceId} : undefined;
  const submitted:Promise<void>=host.bots.post(group.id,{id:request,text:command.text,targetIds:targets,organize:"discuss",natural},undefined,{
    check,canReadSource:base.rights.includes("source"),canPropose:chat.canPropose && !!command.revision,
    canRevise:base.rights.includes("reviewWork") && !!command.revision,
    owns:id=>context.channel.posts.get(id)?.binding===stamp,
    status:id=>postStatus(host,context.channel,id),
    recognize:async(originalId,stamp)=>{
      await submitted;
      try {
        if(!command.revision || !host.bots.recognizeGroupDelivery)throw stale();
        const follow={originalId,stamp};
        const {target}=inspectFollow(host,base,context,group,request,posted,follow,true);
        if(target.action!=="return" || target.report.state!=="delivered")throw stale();
        return host.bots.recognizeGroupDelivery({...follow,groupId:group.id,postId:request,device:true});
      } catch(error) {
        if(error instanceof DeviceError) throw new HostError("conflict",error.message);
        throw error;
      }
    },
    revise:async(originalId,changesAllowed,stamp)=>{
      // Wait for this post's device binding, not the future summary that will report the outcome.
      await submitted;
      try {
        if(!command.revision || !host.bots.continueGroupWork)throw stale();
        const follow={originalId,changesAllowed,stamp};
        const inspect=()=>inspectFollow(host,base,context,group,request,posted,follow,true);
        const {target,revision,text}=inspect();
        if(target.action!=="return")throw stale();
        // A change of version must not turn this request into an unrelated ordinary append.
        const result=await host.bots.continueGroupWork({...follow,groupId:group.id,postId:request,deviceSource:()=>{throw stale();}});
        if(!("review" in result) || result.resultVersion!==target.version || inspect().revision!==revision)throw stale();
        host.orchestration.requestChatRevision(target.task.id,target.report.id,target.stamp,text,[],
          {source:result.source,deviceReturn:{sessionId:target.sessionId,source:target.source}});
        posted.returned={version:target.version,resultId:target.report.id};
        posted.receipt={taskId:target.task.id,action:"append",state:"queued"};
      } catch(error) {
        if(error instanceof DeviceError) throw new HostError("conflict",error.message);
        throw error;
      }
    },
    proposeFollowUp:(originalId,changesAllowed,stamp)=>{
      if(!command.revision)return "请更新设备端后再预览补充要求，本次没有追加。";
      const next={originalId,changesAllowed,stamp};
      try {followTarget(host,base,context,group,posted,next);}
      catch(error){return error instanceof DeviceError ? error.message : "原工作已变化，未发送补充要求。请在原任务核对。";}
      posted.follow=next;
      return undefined;
    },
  }).then(()=>{
    check();
    context.channel.remember(request,posted);
  });
  await submitted;
}

// A message can only reach the exact job previously confirmed by this pairing, never a task id from the device.
type DeviceFeedback=Follow | Pick<Follow,"originalId"|"stamp">;
function followTarget(host:DirectHost,base:DeviceResult,context:DeviceContext,group:BotGroup,posted:Posted,follow:DeviceFeedback) {
  context.check();
  const workspaceId=group.policy?.workspaceId;
  const original=context.channel.posts.get(follow.originalId);
  if(!workspaceId || !original?.receipt || original.binding!==posted.binding || posted.binding!==binding(host,group,posted.targets) ||
     !base.rights.includes("send") || !base.rights.includes("dispatch") || !host.config.featureOn("botGroupWork"))throw stale();
  if(currentReceipt(host,context.channel,follow.originalId,original).state!=="delivered")
    throw new DeviceError("原任务的启动尚未确认，未追加。请先在原工作台核对送达情况。");
  const fact=host.bots.groupJobFacts?.(group.id,workspaceId,[follow.originalId]).get(follow.originalId);
  if(!fact || fact.stamp!==follow.stamp || fact.targetTaskId!==original.receipt.taskId)throw stale();
  const task=host.requireTask(fact.targetTaskId);
  const holder=task.holderBot;
  if(!holder || !posted.targets.includes(holder.id) || task.workspaceId!==workspaceId || task.archivedAt || task.holderSwitch ||
    "changesAllowed" in follow && follow.changesAllowed===!!fact.readOnly)throw new DeviceError("原任务的负责人或执行范围与本次补充不一致，未追加。");
  // Returning a report can restart work too. Both routes need the same original execution proof.
  const initial=original.initial;
  if(!initial)throw new DeviceError("这项工作需要在原电脑确认执行授权，尚未追加。");
  const session=host.requireSession(initial.sessionId);
  const source=context.source(session.id);
  source.direct.initial=initial;
  if(usesDesktopExecution(host.store,task,{initial,device:source.device,grant:source.direct.stamp}) ||
     session.taskId!==task.id || session.workspaceId!==workspaceId || session.holderRetired || child(session) || archived(session) ||
     session.writer!=="workbench" || session.runtime==="remote")throw new DeviceError("原任务的执行授权已变化，请在电脑上核对。");
  if(fact.pendingReview || fact.delivered) {
    if(!base.rights.includes("reviewWork"))throw new DeviceError("此设备没有处理交付的权限，未提交反馈。请在电脑上核对授权。");
    const report=host.orchestration.workflow(task.id).results.filter(r=>r.taskId===task.id).at(-1);
    if(!report || report.sessionId!==session.id || (fact.delivered ? report.state!=="delivered" : !reviewableDelivery(task,report)))throw stale();
    const target=host.orchestration.chatRevisionTarget(task.id,report.id);
    if(target.team || target.bot?.id!==holder.id)throw stale();
    source.direct.returnId=report.id;
    return {action:"return" as const,task,holder,model:target.model,version:fact.version,report,stamp:target.revision,source,sessionId:session.id};
  }
  if(fact.targetSessionId!==session.id || group.policy?.mode!=="direct")
    throw new DeviceError("原任务目前不能从设备追加。请在电脑上核对会话和执行授权。");
  return {action:"append" as const,task,holder,model:session,sessionId:session.id,stamp:fact.stamp,source};
}

function inspectFollow(host:DirectHost,base:DeviceResult,context:DeviceContext,group:BotGroup,postId:string,posted:Posted,follow:DeviceFeedback,inProgress:boolean) {
  const live=host.bots.group(group.id),posts=host.bots.posts(group.id),root=latestGroupTopic(posts);
  const resolution="changesAllowed" in follow ? "append" : "recognize";
  if(inProgress && posts.find(p=>!p.author && !p.rootPostId)?.id!==postId)throw stale();
  if(context.channel.posts.get(postId)!==posted || posted.receipt || root?.id!==postId || !root.coordination?.device ||
     root.coordination.stopped || root.coordination.issue || root.coordination.resolution!==resolution ||
     root.coordination.progressRootId!==follow.originalId || !inProgress && !completedGroupRound(posts,root,live.policy?.workspaceId))throw stale();
  const supplement=groupSupplement(posts,root);
  if(!supplement || supplement.attachments.length || supplement.chain.some(p=>context.channel.posts.get(p.id)?.binding!==posted.binding))throw stale();
  const target=followTarget(host,base,context,live,posted,follow);
  if(resolution==="recognize" && (target.action!=="return" || root.coordination.resultVersion!==target.version))throw stale();
  const profile=host.requireProfile(target.model.profileId);
  if(profile.unavailable || profile.hidden)throw stale();
  const revision=hash(JSON.stringify([postId,follow,target.task.title,target.stamp,target.holder.id,target.model.profileId,target.model.options,supplement.text]));
  return {target,revision,profile,text:supplement.text};
}

export async function deviceFollowUp(host:DirectHost,base:DeviceResult,context:DeviceContext,group:BotGroup,command:{postId:string;token?:string}):Promise<DeviceResult> {
  const {postId,token}=command;
  const posted=context.channel.posts.get(postId);
  if(!posted?.follow || !host.bots.continueGroupWork)throw stale();
  if(posted.receipt) {
    context.check();
    if(token!==posted.confirmedToken || posted.binding!==binding(host,group,posted.targets))throw stale();
    return {...base,groupReceipt:currentReceipt(host,context.channel,postId,posted)};
  }
  const follow=posted.follow;
  const inspect=()=>inspectFollow(host,base,context,group,postId,posted,follow,false);
  const {target,revision,profile,text}=inspect();
  if(!token) {
    const key=randomUUID();
    posted.preview={token:key,revision};
    return {...base,groupPreview:{postId,token:key,title:target.task.title,project:host.requireLiveWorkspace(target.task.workspaceId).name,
      action:target.action,version:target.version,summary:target.report?.summary,botId:target.holder.id,name:target.holder.name,message:text,
      profile:profile.label,model:target.model.options?.model??profile.model??undefined,effort:target.model.options?.effort??profile.reasoningEffort}};
  }
  if(token!==posted.preview?.token || posted.preview.revision!==revision)throw stale();
  delete posted.preview;
  const result=await host.bots.continueGroupWork({...follow,groupId:group.id,postId,deviceSource:(taskId,sessionId)=>{
    if(target.action!=="append" || target.task.id!==taskId || target.sessionId!==sessionId || inspect().revision!==revision)throw stale();
    return target.source;
  }});
  if("review" in result) {
    if(target.action!=="return" || result.resultVersion!==target.version || inspect().revision!==revision)throw stale();
    host.orchestration.requestChatRevision(target.task.id,target.report.id,target.stamp,text,[],
      {source:result.source,deviceReturn:{sessionId:target.sessionId,source:target.source}});
    posted.returned={version:target.version,resultId:target.report.id};
  }
  posted.receipt={taskId:target.task.id,action:"append",state:"review" in result || result.queued ? "queued" : "delivered"};
  posted.confirmedToken=token;
  return {...base,groupReceipt:currentReceipt(host,context.channel,postId,posted)};
}

export async function deviceGroupWork(host:DirectHost,base:DeviceResult,context:DeviceContext,group:BotGroup,command:{postId:string;token?:string}):Promise<DeviceResult> {
  const posted=context.channel.posts.get(command.postId);
  if(!posted || !context.work || !group.policy?.workspaceId || !mayPropose(host,base,context,group))throw stale();
  const check=()=>{
    context.check();
    const live=host.bots.group(group.id);
    if(!mayPropose(host,base,context,live) || posted.binding!==binding(host,live,posted.targets) ||
      latestGroupTopic(host.bots.posts(group.id))?.id!==command.postId || context.channel.posts.get(command.postId)!==posted)throw stale();
  };
  check();
  if(posted.receipt){
    if(command.token && command.token!==posted.confirmedToken)throw stale();
    return {...base,groupReceipt:currentReceipt(host,context.channel,command.postId,posted)};
  }
  const posts=host.bots.posts(group.id),root=latestGroupTopic(posts)!;
  const proposed=root.coordination?.proposedWork;
  if(!proposed || !root.coordination?.device || !posted.targets.includes(proposed.botId) ||
     root.coordination.resolution==="approve" && groupApprovalRounds(posts,root,group.policy.workspaceId).some(r=>context.channel.posts.get(r.rootId)?.binding!==posted.binding))throw stale();
  const draft=groupSendDecision(posts,group.policy,posted.targets,true);
  if(!draft || (draft.target.action!=="execute" && draft.target.action!=="lead") || draft.target.botId!==proposed.botId)throw stale();
  const work=context.work(group.id,check);
  const preview=work.preview({...draft});
  if(preview.receipt)return {...base,groupReceipt:posted.receipt=preview.receipt};
  if(preview.botId!==proposed.botId || !preview.useWorktree) throw stale();
  const b=host.bots.bot(proposed.botId),profile=host.requireProfile(b.profileId);
  if(b.assignmentPolicy?.mode==="project")throw new DeviceError("该成员需电脑端项目执行授权，尚未开工。");
  if(!command.token) {
    const token=randomUUID();
    posted.preview={token,revision:preview.revision};
    const groupPreview:DeviceGroupPreview={postId:root.id,token,title:preview.title,message:preview.message,project:preview.project,
      botId:b.id,name:b.name,action:draft.target.action,profile:profile.label,model:b.model??profile.model??undefined,
      effort:b.effort??profile.reasoningEffort??undefined};
    return {...base,groupPreview};
  }
  if(command.token!==posted.preview?.token || posted.preview.revision!==preview.revision)throw stale();
  delete posted.preview;
  check();
  posted.receipt=await work.submit({...draft,revision:preview.revision});
  posted.confirmedToken=command.token;
  if(posted.receipt.action==="execute" && posted.receipt.state!=="failed" && posted.receipt.state!=="unknown" && b.executionMode) {
    // This proof is minted only after the original device's single-use confirmation. Never reconstruct
    // it from a task chosen later, or from a task id, mode or grant supplied by a client.
    context.check();
    const task=host.requireTask(posted.receipt.taskId);
    const sessions=host.store.listSessions({taskId:task.id}).filter(s=>s.kind==="main" && !s.parentId && !s.startedBy);
    const session=sessions.length===1 ? sessions[0] : undefined;
    if(session && task.holderBot?.id===b.id && task.holderGeneration && session.options.executionMode===b.executionMode) {
      const source=context.source(session.id);
      const initial={device:source.device,grant:source.direct.stamp,taskId:task.id,botId:b.id,generation:task.holderGeneration,
        sessionId:session.id,mode:b.executionMode,scope:relayExecutionStamp(host.store,task.id),
        policy:executionPolicyRevision(host.store),withdrawn:withdrawalVersion(host.store,task.id)};
      if(!usesDesktopExecution(host.store,task,{initial,device:source.device,grant:source.direct.stamp})){
        posted.initial=initial;
        posted.opening=hash(preview.message);
      }
    }
  }
  return {...base,groupReceipt:posted.receipt};
}
