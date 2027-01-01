import { groupSupplement, sessionExecutionMode, type SessionItem } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { effectiveTaskExecution, executionPolicyRevision } from "../../store/execution-policy.js";
import { botWorkOptions } from "../botdata/data.js";
import type { ContinueGroupWork } from "../botdata/group-dispatch.js";
import { ResponsibilitySnapshot, type ResponsibilityHost } from "./service.js";
import { changed, revision } from "./requests.js";

const RECEIPT_KEY = "task.responsibility-input:";
type Receipt = { operationId: string; stamp: string; queued?: boolean; sessionId?: string };
type FollowUp = NonNullable<Extract<SessionItem, { type: "user" }>["responsibilityFollowUp"]>;

function groupDestination(host: ResponsibilityHost, groupId:string, job:Pick<Parameters<ContinueGroupWork>[0],"postId"|"originalId"|"changesAllowed">, queuedSessionId?:string) {
  const {postId,originalId,changesAllowed}=job;
  const group=host.bots.group(groupId);
  const posts=host.bots.posts(groupId);
  const post=posts.find(p=>p.id===postId), original=host.bots.workSource(groupId,originalId);
  const supplement=post && groupSupplement(posts,post);
  if (!post || !supplement) throw new HostError("conflict","无法完整核对追加内容。请确认消息还在同一段讨论中，且总计不超过 6000 字、10 张图片。");
  const {chain:inputs,text,attachments}=supplement;
  const c=post.coordination, workspaceId=post.scope?.workspaceId;
  if (!workspaceId || group.policy?.mode!=="direct" || c?.resolution!=="append" || c.progressRootId!==originalId ||
      original.coordination?.resolution!=="dispatch" || [post,original].some(p=>p.author || p.rootPostId || p.discussion ||
        p.scope?.workspaceId!==workspaceId || p.scope.invite || p.scope.batch || p.scope.references?.length ||
        !p.coordination?.organized || p.coordination.stage!=="input" || p.coordination.rootId!==p.id || p.coordination.rule!=="direct" ||
        p.coordination.defaultWorkspaceId!==(group.policy!.workspaceId??null) || p.coordination.stopped || p.coordination.issue)) throw changed();
  const chain=new ResponsibilitySnapshot(host,queuedSessionId).groupContinuation(groupId,originalId);
  if (!chain) throw changed();
  const task=host.requireTask(chain.rootId), project=host.requireLiveWorkspace(workspaceId);
  const worker=host.bots.groupRoster(group).find(b=>b.id===task.holderBot?.id);
  if (!worker || task.workspaceId!==workspaceId || worker.preferences?.allowPeerCollaboration===false || worker.preferences?.allowGroupAsk===false ||
      inputs.some(p=>(p.coordination?.directReply || p.targetIds.length>1) && !p.targetIds.includes(worker.id))) throw changed();
  // A proposed edit to a submitted version is a draft for the person, never an automatic review.
  if (chain.outcome?.pendingReview && !queuedSessionId) return {review:chain.outcome.id,rootId:task.id};
  if (!chain.followUp || chain.followUp.reopen) throw new HostError("conflict","原任务当前不能追加。请核对是否已交付、暂停或换了负责人。");
  const session=host.requireSession(chain.followUp.sessionId);
  const profile=host.requireProfile(session.profileId);
  const mode=sessionExecutionMode(botWorkOptions(host.store,worker,workspaceId,profile.runtime));
  const effective=effectiveTaskExecution(host.store,task.id).mode;
  if (changesAllowed && (mode==="read-only" || effective==="read-only" || !task.lead && sessionExecutionMode(session.options)==="read-only"))
    throw new HostError("read_only","原任务是只读工作，不能直接追加项目改动。");
  const files=inputs.map((p,i)=>host.bots.validateChatMaterials(project,{text:p.text,attachments:i===0?attachments:undefined},session));
  const stamp=revision([group.ownerId,group.memberIds,group.policy,text,attachments,files,inputs.map(p=>[p.id,p.targetIds]),c.hostId,project.path,project.allowedBotIds,
    worker.id,worker.profileId,worker.model,worker.effort,worker.assignmentPolicy,mode,effective,executionPolicyRevision(host.store)]);
  return {rootId:task.id,route:chain.followUp,stamp,attachments,text};
}

export async function continueGroupWork(host:ResponsibilityHost, job:Parameters<ContinueGroupWork>[0]) {
  const {groupId,postId,originalId,changesAllowed}=job;
  const destination=groupDestination(host,groupId,job);
  if (!await job.verify()) throw new HostError("conflict","还没确定要把这条补充发给哪项工作，未修改原任务。");
  if (host.bots.posts(groupId).find(p=>!p.rootPostId&&!p.author)?.id!==postId) throw changed();
  if (destination.review!==undefined) {
    if (groupDestination(host,groupId,job).review!==destination.review) throw changed();
    return {review:true as const};
  }
  const {rootId,route,stamp,attachments,text}=destination;
  return followUp(host,"group",groupId,{rootId,text,revision:route.revision,reopen:false,operationId:revision([groupId,postId])},
    {attachments,groupPost:{postId,originalId,stamp,changesAllowed}});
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
  reply?: { attachments: string[] } & ({ chatReply: NonNullable<FollowUp["chatReply"]> } | { groupPost: NonNullable<FollowUp["groupPost"]> })) {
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
  store.setKv(key, JSON.stringify([...receipts, { operationId, stamp, sessionId }]));
  const sent = await host.sessions.sendMessage(sessionId, text.trim(), attachments, [], { purpose: reopen ? "reopen" : "work", fromPerson: true, responsibilityFollowUp, beforeDispatch: validate });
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
