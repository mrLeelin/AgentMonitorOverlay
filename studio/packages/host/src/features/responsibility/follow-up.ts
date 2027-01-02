import { groupRecipients, groupSupplement, sessionExecutionMode, type Session, type SessionItem } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { deliveryRows } from "../../store/task-results.js";
import { effectiveTaskExecution, executionPolicyRevision } from "../../store/execution-policy.js";
import { botWorkOptions } from "../botdata/data.js";
import type { ContinueGroupWork, GroupJobFact, GroupRevisionSource } from "../botdata/group-dispatch.js";
import { groupOpeningReply } from "../botleads/group-work.js";
import { answerForModel } from "../bots/commission-reply.js";
import { ResponsibilitySnapshot, type ResponsibilityHost } from "./service.js";
import { changed, revision } from "./requests.js";

const RECEIPT_KEY = "task.responsibility-input:";
type Receipt = { operationId: string; stamp: string; queued?: boolean; sessionId?: string };
type FollowUp = NonNullable<Extract<SessionItem, { type: "user" }>["responsibilityFollowUp"]>;

// Rebuild the current contact and exact reply before sending. Only the isolated desktop chair sees a redacted excerpt.
export function groupJobFacts(host:ResponsibilityHost,groupId:string,workspaceId:string,posts:string[]) {
  const facts=new Map<string,GroupJobFact>();
  if (!posts.length) return facts;
  const snapshot=new ResponsibilitySnapshot(host);
  const deliveries=snapshot.deliveries("group",groupId);
  const roster=host.bots.groupRoster(host.bots.group(groupId));
  for (const postId of posts) {
    const chain=snapshot.groupContinuation(groupId,postId);
    if (!chain || chain.contact.unavailable) continue;
    const task=host.requireTask(chain.rootId);
    if (task.workspaceId!==workspaceId) continue;
    const row=deliveries.find(r=>r.taskId===task.id && r.latest && r.workspaceId===workspaceId);
    const current=row && !row.reopened && !row.withdrawn ? row : undefined;
    const targetSessionId=chain.followUp?.sessionId;
    const worker=roster.find(bot=>bot.id===task.holderBot?.id);
    const answer=worker && worker.preferences?.allowPeerCollaboration!==false && worker.preferences?.allowGroupAsk!==false &&
      !current && task.column==="doing" && targetSessionId && chain.contact.kind==="group" &&
      chain.contact.postId===postId && !chain.actions.length ? groupOpeningReply(host,groupId,task.id,targetSessionId) : undefined;
    let revisionTarget:string|undefined;
    const delivered=task.column==="done" && current?.state==="delivered";
    if (current?.pendingReview || delivered) {
      try {
        const target=host.orchestration.chatRevisionTarget(task.id,current.id);
        if (!target.team) revisionTarget=target.revision;
      } catch { /* Progress remains visible even if the original session is unavailable. */ }
    }
    const stamp=revision([groupId,postId,workspaceId,task.id,task.column,task.holderBot,task.holderGeneration,chain.followUp?.revision,revisionTarget,
      chain.outcome?.id,row?.id,row?.state,row?.reopened,row?.withdrawn,row?.checking,row?.pendingReview,row?.recognizedAt,answer?.stamp,executionPolicyRevision(host.store)]);
    facts.set(postId,{stamp,state:task.column,version:current?.version??0,pendingReview:current?.pendingReview,
      ...(delivered && {delivered:true,recognizedAt:current.recognizedAt}),
      targetTaskId:task.id,targetSessionId,reply:answerForModel(answer),
      hasImages:current?.hasImages,readOnly:effectiveTaskExecution(host.store,task.id).mode==="read-only"});
  }
  return facts;
}

type Supplement=Pick<GroupRevisionSource,"postId"|"originalId"|"changesAllowed">;
function groupContext(host:ResponsibilityHost,groupId:string,{postId,originalId}:Pick<Supplement,"postId"|"originalId">,taskId:string,action:"append"|"recognize",queuedSessionId?:string) {
  const group=host.bots.group(groupId);
  const posts=host.bots.posts(groupId);
  const post=posts.find(p=>p.id===postId), original=host.bots.workSource(groupId,originalId);
  const supplement=post && groupSupplement(posts,post);
  if (!post || !supplement) throw new HostError("conflict","无法完整核对追加内容。请确认消息还在同一段讨论中，且总计不超过 6000 字、10 张图片。");
  const {chain:inputs,text,attachments}=supplement;
  const c=post.coordination, workspaceId=post.scope?.workspaceId;
  const rule=group.policy?.mode;
  const recorded=original.coordination?.resolution;
  // A later unrelated message must not cancel queued work. Only a bound withdrawal from this same
  // conversation, addressing this original commission, invalidates a still undelivered supplement.
  if (c?.device!==original.coordination?.device || posts.slice(0,posts.indexOf(post)).some(next=>{
    const withdrawal=next.coordination;
    return !next.author && !next.rootPostId && !next.discussion && next.scope?.workspaceId===workspaceId &&
      !next.scope?.batch && !next.scope?.invite && withdrawal?.organized && withdrawal.stage==="input" &&
      withdrawal.rootId===next.id && withdrawal.resolution==="withdrawn" && withdrawal.progressRootId===originalId &&
      withdrawal.device===c?.device && withdrawal.rule===c?.rule && withdrawal.defaultWorkspaceId===c?.defaultWorkspaceId &&
      !withdrawal.stopped && !withdrawal.issue;
  })) throw changed();
  if (!workspaceId || (rule!=="direct" && rule!=="plan") || c?.resolution!==action || c.progressRootId!==originalId ||
      (recorded!=="dispatch" && recorded!=="approve" && recorded!=="assign") || [post,original].some(p=>p.author || p.rootPostId || p.discussion ||
        p.scope?.workspaceId!==workspaceId || p.scope.invite || p.scope.batch || p.scope.references?.length ||
        !p.coordination?.organized || p.coordination.stage!=="input" || p.coordination.rootId!==p.id || p.coordination.rule!==rule ||
        p.coordination.defaultWorkspaceId!==(group.policy!.workspaceId??null) || p.coordination.stopped || p.coordination.issue)) throw changed();
  const task=host.requireTask(taskId), project=host.requireLiveWorkspace(workspaceId);
  const last=deliveryRows(host.store,task.id).at(-1);
  const version=last && !last.withdrawn && !last.reopened ? last.version : 0;
  if(c.resultVersion!==undefined ? c.resultVersion!==version : queuedSessionId && last && last.createdAt>post.createdAt)throw changed();
  const worker=host.bots.groupRoster(group).find(b=>b.id===task.holderBot?.id);
  if (!worker || task.workspaceId!==workspaceId || worker.preferences?.allowPeerCollaboration===false || worker.preferences?.allowGroupAsk===false ||
      inputs.some(p=>groupRecipients(p)?.includes(worker.id)===false)) throw changed();
  return {group,task,worker,project,workspaceId,rule,inputs,text,attachments,c,last};
}

function groupInputs(host:ResponsibilityHost,groupId:string,job:Supplement,taskId:string,queuedSessionId?:string) {
  const {changesAllowed}=job;
  const {group,task,worker,project,workspaceId,rule,inputs,text,attachments,c}=groupContext(host,groupId,job,taskId,"append",queuedSessionId);
  const effective=effectiveTaskExecution(host.store,task.id).mode;
  if (!changesAllowed && effective!=="read-only")
    throw new HostError("read_only","原任务允许写入，未更改它的权限。只读检查可以作为独立工作安排。");
  if (changesAllowed && effective==="read-only")
    throw new HostError("read_only","原任务是只读工作，不能直接追加项目改动。");
  const checkMaterials=(model:Pick<Session,"profileId"|"options">)=>
    inputs.map((p,i)=>host.bots.validateChatMaterials(project,{text:p.text,attachments:i===0?attachments:undefined},model));
  const stampFor=(files:unknown,mode?:string)=>revision([group.ownerId,group.memberIds,group.policy,text,attachments,files,inputs.map(p=>[p.id,p.targetIds,...(p.coordination?.requestedIds ? [p.coordination.requestedIds] : [])]),c.hostId,project.path,project.allowedBotIds,
    worker.id,worker.profileId,worker.model,worker.effort,worker.assignmentPolicy,mode,effective,executionPolicyRevision(host.store)]);
  return {task,worker,workspaceId,rule,checkMaterials,stampFor,attachments,text};
}

// The version has already moved to doing, so recheck the post and its actual audience without requiring a second review.
export function validGroupRevision(host:ResponsibilityHost,source:GroupRevisionSource,taskId:string,session:Session) {
  const input=groupInputs(host,source.groupId,source,taskId,session.id);
  return input.stampFor(input.checkMaterials(session))===source.stamp;
}

function groupDestination(host:ResponsibilityHost,groupId:string,job:Supplement,queuedSessionId?:string) {
  const {originalId,changesAllowed}=job;
  const chain=new ResponsibilitySnapshot(host,queuedSessionId).groupContinuation(groupId,originalId);
  if (!chain) throw changed();
  const {task,worker,workspaceId,rule,checkMaterials,stampFor,attachments,text}=groupInputs(host,groupId,job,chain.rootId,queuedSessionId);
  // Only the current local submission can receive a new instruction through the original conversation.
  if (chain.outcome && (chain.outcome.pendingReview || task.column==="done") && !queuedSessionId) {
    const target=host.orchestration.chatRevisionTarget(task.id,chain.outcome.id);
    if (target.team || target.bot?.id!==worker.id) throw changed();
    const stamp=stampFor(checkMaterials(target.model));
    return {review:chain.outcome.id,rootId:task.id,revision:target.revision,text,attachments,stamp};
  }
  if (rule!=="direct") throw changed();
  if (!chain.followUp || chain.followUp.reopen) throw new HostError("conflict","原任务当前不能追加。请核对是否已交付、暂停或换了负责人。");
  const session=host.requireSession(chain.followUp.sessionId);
  const profile=host.requireProfile(session.profileId);
  const mode=sessionExecutionMode(botWorkOptions(host.store,worker,workspaceId,profile.runtime));
  if (changesAllowed && (mode==="read-only" || !task.lead && sessionExecutionMode(session.options)==="read-only"))
    throw new HostError("read_only","原任务是只读工作，不能直接追加项目改动。");
  const stamp=stampFor(checkMaterials(session),mode);
  return {rootId:task.id,route:chain.followUp,stamp,attachments,text};
}

export async function continueGroupWork(host:ResponsibilityHost, job:Parameters<ContinueGroupWork>[0]) {
  const {groupId,postId,originalId,changesAllowed}=job;
  if(!!host.bots.workSource(groupId,postId).coordination?.device!==!!job.deviceSource)throw changed();
  const destination=groupDestination(host,groupId,job);
  const fact=groupJobFacts(host,groupId,host.requireTask(destination.rootId).workspaceId,[originalId]).get(originalId);
  if (!fact || fact.stamp!==job.stamp) throw changed();
  if (host.bots.posts(groupId).find(p=>!p.rootPostId&&!p.author)?.id!==postId) throw changed();
  if (destination.review!==undefined) {
    if ((!fact.pendingReview && !fact.delivered) || !fact.version) throw changed();
    // A paired device commits only after checking the original pairing and review grant again.
    const source={groupId,postId,originalId,changesAllowed,stamp:destination.stamp};
    if (!job.deviceSource) host.orchestration.requestChatRevision(destination.rootId,destination.review,destination.revision,destination.text,destination.attachments,{source});
    return {review:true as const,resultVersion:fact.version,source};
  }
  const {rootId,route,stamp,attachments,text}=destination;
  return followUp(host,"group",groupId,{rootId,text,revision:route.revision,reopen:false,operationId:revision([groupId,postId])},
    {attachments,groupPost:{postId,originalId,stamp,changesAllowed},queuedFromDevice:job.deviceSource?.(rootId,route.sessionId)});
}

export function recognizeGroupDelivery(host:ResponsibilityHost,job:{groupId:string;postId:string;originalId:string;stamp:string;device?:true}) {
  const {groupId,postId,originalId}=job;
  const chain=new ResponsibilitySnapshot(host).groupContinuation(groupId,originalId);
  if (!chain?.outcome || host.bots.posts(groupId).find(p=>!p.rootPostId&&!p.author)?.id!==postId) throw changed();
  const {workspaceId,c,last,worker}=groupContext(host,groupId,job,chain.rootId,"recognize");
  const fact=groupJobFacts(host,groupId,workspaceId,[originalId]).get(originalId);
  if (c.device!==job.device || !fact?.delivered || !fact.version || fact.stamp!==job.stamp ||
      c.resultVersion!==fact.version || last?.id!==chain.outcome.id) throw changed();
  const target=host.orchestration.chatRevisionTarget(chain.rootId,last.id);
  if (target.team || target.bot?.id!==worker.id) throw changed();
  host.orchestration.recognizeDelivery(chain.rootId,last.id,target.revision);
  return {resultVersion:fact.version};
}

function recipient(host: ResponsibilityHost, source: FollowUp, queuedSessionId?: string) {
  const { kind, id, rootId, revision, reopen } = source;
  if (source.groupPost) {
    if (kind!=="group" || reopen || source.chatReply) return;
    try {
      const current=groupDestination(host,id,source.groupPost,queuedSessionId);
      if (current.rootId===rootId && current.stamp===source.groupPost.stamp && current.route?.revision===revision) return current.route.sessionId;
    } catch { /* Missing permissions or an obsolete source invalidate a queued supplement. */ }
    return;
  }
  const route = new ResponsibilitySnapshot(host, queuedSessionId).view(kind, id).chains.find(c => c.rootId === rootId)?.followUp;
  if (!route || route.reopen !== reopen || route.revision !== revision) return;
  if (source.chatReply) {
    const { sessionId, requestId, stamp } = source.chatReply;
    try {
      if (kind !== "bot" || reopen || host.bots.chatReplyOrigin(sessionId, requestId, id).stamp !== stamp) return;
    } catch { return; }
  }
  return route.sessionId;
}

/** Both the inbox and the native transports check this row again, including after restart and on manual resend. */
export function validateFollowUp(host: ResponsibilityHost, item: SessionItem) {
  if (item.type !== "user" || !item.responsibilityFollowUp || item.delivery === "expired" || host.stopping) return;
  const source = item.responsibilityFollowUp;
  // A paused lead has no active teamSession. Reject an early manual retry without destroying the held request.
  if (host.sessions.inbox.isPaused(item.sessionId) && host.store.getTask(source.rootId)?.lead)
    throw new HostError("conflict", "主控已暂停，请先在原任务恢复主控，再发送这条追加要求。");
  if (item.messagePurpose === (source.reopen ? "reopen" : "work") && recipient(host, source, item.sessionId) === item.sessionId) return;
  const reason = "原入口、负责人、项目或任务状态已变化，追加要求未发送。请回到责任链核对后重新发起。";
  host.sessions.inbox.expire(item.id, reason);
  throw new HostError("conflict", reason);
}

/** The person addresses the root only. Never direct work to a descendant, or fall back to another chat after a transfer. */
export async function followUp(host: ResponsibilityHost, kind: string, id: string, input: Record<string, unknown>,
  reply?: { attachments: string[];queuedFromDevice?:{account:string;device:string} } & ({ chatReply: NonNullable<FollowUp["chatReply"]> } | { groupPost: NonNullable<FollowUp["groupPost"]> }),reserve?:()=>void) {
  const { rootId, text, reopen, operationId } = input;
  // Image ids are validated against the selected recipient by the chat endpoint, never taken from a raw follow-up.
  if (input.attachments !== undefined || input.chatReply !== undefined || input.groupPost !== undefined) throw new HostError("bad_request", "请从原聊天附加图片或引用回复。");
  const attachments = reply?.attachments ?? [];
  if (typeof operationId !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(operationId) ||
      typeof rootId !== "string" || typeof input.revision !== "string" || typeof reopen !== "boolean" || typeof text !== "string" || !text.trim() || text.length > 6000)
    throw new HostError("bad_request", "请确认原任务和本次要求，最多 6000 字。");
  const responsibilityFollowUp:FollowUp = { kind, id, rootId, operationId, revision: input.revision, reopen,
    ...(reply && ("chatReply" in reply ? {chatReply:reply.chatReply} : {groupPost:reply.groupPost})) };
  const validate = () => {
    const sessionId = recipient(host, responsibilityFollowUp);
    if (!sessionId || host.stopping) throw changed();
    host.assertPlatformAvailable(rootId);
    return sessionId;
  };
  const key = RECEIPT_KEY + rootId;
  const { store } = host;
  const read = () => JSON.parse(store.getKv(key)?.value ?? "[]") as Receipt[];
  const stamp = revision([kind, id, input.revision, text, reopen, ...(reply ? [responsibilityFollowUp.chatReply ?? responsibilityFollowUp.groupPost, attachments] : [])]);
  const receipts = read(), previous = receipts.find(r => r.operationId === operationId);
  if (previous) {
    if (previous.stamp !== stamp) throw changed();
    if (previous.queued === undefined) throw new HostError("conflict", "这条追加要求已登记，请打开原会话核对送达情况。");
    // A replay must never report a cancelled or failed delivery as still queued, nor create a second user row.
    if (previous.sessionId) {
      const [item] = store.findItems(previous.sessionId, "user", { "responsibilityFollowUp.operationId": operationId }, { newest: true, limit: 1 });
      if (item?.type === "user" && (item.delivery === "expired" || item.delivery === "unsent"))
        throw new HostError("conflict", item.deliveryReason || "追加要求未送达，请在原会话核对。");
    }
    return { queued: previous.queued };
  }
  const sessionId = validate();
  // Reserve before the first await. An ambiguous transport error must never silently open a new card.
  store.transaction(()=>{
    reserve?.();
    store.setKv(key, JSON.stringify([...receipts, { operationId, stamp, sessionId }]));
  });
  const sent = await host.sessions.sendMessage(sessionId, text.trim(), attachments, [], { purpose: reopen ? "reopen" : "work", fromPerson: true, responsibilityFollowUp, beforeDispatch: validate,
    ...(reply?.queuedFromDevice ? {queuedFromDevice:reply.queuedFromDevice,afterTurn:true} : {}) });
  const queued = sent.mode === "queue";
  if (kind==="bot" && !responsibilityFollowUp.chatReply) host.bots.work.recordAddition(id,rootId,text.trim());
  const current = read();
  const receipt = current.find(r => r.operationId === operationId);
  if (receipt) {
    receipt.queued = queued;
    store.setKv(key, JSON.stringify(current));
  }
  return { queued };
}
