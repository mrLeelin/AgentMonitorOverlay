import { acceptsBotMessages, isCommon, type DiscussionDraft, type DiscussionPreview, type Id, type OutcomeLibraryPreview, type Task } from "@amo-studio/protocol";
import type { FeatureHost } from "../../core/feature.js";
import { activeManagementTerm, isLocalLeadSession, leadScopeIssue } from "../../core/bot-lead-access.js";
import { boundedText, HostError } from "../../core/shared.js";
import { obj } from "../../http/route.js";
import { workOrder } from "../../store/work-order.js";
import { isolatedOrderOwner } from "../../store/work-order-identity.js";
import { assignmentFingerprint, validateMaterials } from "./assignment.js";

type Host = FeatureHost<"bots" | "attachments">;
type Lookup = (input:Record<string,unknown>) => OutcomeLibraryPreview;
export interface DiscussionOrigin {
  kind: "chat" | "outcome";
  workspaceId: Id;
  sourceTaskId: Id;
  destinationId: Id;
  privateSession?: Id;
  itemId?: Id;
  sourceEntryId?: string;
  sourceRevision: string;
  version: string;
  image?: Id;
  fingerprint: string;
}
const conflict = (message = "讨论来源、项目或收件人已变化，请重新预览。") => new HostError("conflict",message);
const id = (v:unknown) => boundedText(v,"编号",200);
const neutral = (s: string) => s.replaceAll("@","＠").replaceAll("[[","［[").replaceAll("【","〔").replaceAll("$","＄");

function target(host: Host, t: Task) {
  const visited = new Set<string>();
  let current = t;
  for (;;) {
    if (visited.has(current.id) || current.workspaceId !== t.workspaceId || current.botId || leadScopeIssue(host.store,current,false) ||
        workOrder(host.store,current.id) || isolatedOrderOwner(host.store,current.id)) throw conflict("请从本机同项目的有效任务发起讨论。");
    visited.add(current.id);
    if (!current.managerTaskId) return current;
    current = host.requireTask(current.managerTaskId);
    if (!current.lead) throw conflict();
  }
}

function sourceInfo(host:Host, source: Record<string,unknown>, lookup:Lookup) {
  if (source.kind === "chat") {
    const session = host.requireSession(id(source.sessionId));
    const item = host.store.getItem(id(source.itemId));
    const task = session.taskId && host.requireTask(session.taskId);
    if (!task || !task.botId || task.archivedAt || session.archivedAt || session.parentId || session.kind !== "main" || session.writer !== "workbench" ||
      !host.bots.localPeerTask(task.id) || !host.bots.bot(task.botId).enabled ||
      host.store.db.prepare("SELECT 1 FROM studio_bot_group_chats WHERE session_id=?").get(session.id) ||
      host.store.db.prepare("SELECT 1 FROM studio_bot_requests WHERE session_id=? AND json_extract(data,'$.group') IS NOT NULL LIMIT 1").get(session.id) ||
      item?.sessionId !== session.id || item.type !== "agent" || item.streaming) throw conflict("请选择有效的机器人私聊回复。");
    if (!isCommon(host.requireLiveWorkspace(session.workspaceId))) host.bots.work.assertProject(task.botId,session.workspaceId);
    return { kind: "chat" as const, privateSession:session.id, itemId:item.id, workspaceId:session.workspaceId, sourceTaskId:task.id, destinationId:task.id,
      version:"私聊摘录 · " + item.id.slice(-8), sourceRevision:assignmentFingerprint([session.id,item.id,item.markdown]) };
  }
  if (source.kind !== "outcome") throw conflict();
  const view = lookup(source);
  if (view.revision !== source.revision) throw conflict("产出版本已变化，请重新打开后选择。");
  const task = host.requireTask(view.entry.taskId);
  return { kind:"outcome" as const, sourceEntryId:view.entry.id, workspaceId:task.workspaceId, sourceTaskId:task.id, destinationId:target(host,task).id,
    sourceRevision:view.revision, version:view.entry.version, image:view.image };
}

export function discussion(host:Host, raw:Record<string,unknown>, lookup:Lookup) {
  const groupId=id(raw.groupId), postId=boundedText(raw.postId,"消息编号",80);
  const source=sourceInfo(host,obj(raw.source),lookup), project=host.requireLiveWorkspace(source.workspaceId);
  const group=host.bots.group(groupId);
  if (!Array.isArray(raw.targetIds) || !raw.targetIds.length || raw.targetIds.length>30) throw conflict("请至少选择一位回复成员。");
  const targets=[...new Set(raw.targetIds.map(id))].sort();
  const text=neutral(boundedText(raw.text,"公开讨论内容",6000));
  const image=raw.includeImage && source.kind==="outcome" ? source.image : undefined;
  if (raw.includeImage && !image) throw conflict("没有可分享的图片快照，请先选用版本，或仅发送文字。");
  const check = () => {
    const members=host.bots.groupRoster(host.bots.group(groupId));
    if (targets.some(t=>!members.some(m=>m.id===t))) throw conflict();
    for (const bot of members) {
      if (!isCommon(project)) host.bots.work.assertProject(bot.id, project.id);
      if (targets.includes(bot.id)) validateMaterials(project,{text,attachments:image?[image]:[]},host.requireProfile(bot.profileId),bot.model,
        attachment => !!host.attachments.messageImages([attachment])[0]?.mime.startsWith("image/"));
    }
    return members.map(m=>[m.id,m.name,m.profileId,m.model]);
  };
  const version = source.version;
  const message = `【讨论 · ${neutral(version)}】以下内容仅供讨论，不安排执行。\n${text}`;
  const revision = assignmentFingerprint([group.id,group.name,group.memberIds,postId,targets,source,message,image,check()]);
  const result: DiscussionPreview = { revision,text:message,version,workspaceId:project.id,sourceTaskId:source.sourceTaskId,destinationId:source.destinationId,image };
  return { result, groupId, postId, targets, origin:{ ...source, image, fingerprint:revision } as DiscussionOrigin };
}

export async function sendDiscussion(host:Host, raw:Record<string,unknown>, lookup:Lookup) {
  const p=discussion(host,raw,lookup);
  if (raw.revision!==p.result.revision) throw conflict();
  await host.bots.post(p.groupId,{ id:p.postId, text:p.result.text, targetIds:p.targets }, () => {
    const check=discussion(host,raw,lookup);
    if (check.result.revision!==p.result.revision) throw conflict();
    return check.origin;
  });
  return { postId:p.postId };
}

export function returnDiscussion(host:Host, raw:Record<string,unknown>, lookup:Lookup): DiscussionDraft {
  const groupId=id(raw.groupId), postId=id(raw.postId), replyId=id(raw.replyId);
  const origin=host.bots.discussionOrigin(groupId,postId);
  const reply=host.bots.workSource(groupId,postId).replies.find(r=>r.id===replyId);
  if (!origin || !reply || reply.status!=="completed" || !reply.result || !host.bots.group(groupId).memberIds.includes(reply.botId) ||
    !acceptsBotMessages(host.bots.bot(reply.botId))) throw conflict();
  const project=host.requireLiveWorkspace(origin.workspaceId);
  if (!isCommon(project)) host.bots.work.assertProject(reply.botId,project.id);
  const task=host.requireTask(origin.sourceTaskId);
  let sessionId:string, botId:string | undefined;
  if (origin.kind==="chat") {
    const current=sourceInfo(host,{kind:"chat",sessionId:origin.privateSession,itemId:origin.itemId},lookup);
    if (current.sourceRevision!==origin.sourceRevision || current.workspaceId!==origin.workspaceId || current.sourceTaskId!==task.id) throw conflict();
    sessionId=origin.privateSession!;
    botId=task.botId!;
  } else {
    sourceInfo(host,{ kind:"outcome",workspaceId:project.id,taskId:task.id,entryId:origin.sourceEntryId,revision:origin.sourceRevision },lookup);
    const root=target(host,task);
    if (root.id!==origin.destinationId || root.workspaceId!==project.id || root.holderSwitch || root.column==="review" || root.column==="done")
      throw conflict("原任务已变化或已交付，请回到原任务核对。");
    if (root.holderBot) host.bots.work.assertProject(root.holderBot.id,project.id);
    const sessions=host.store.listSessions({taskId:root.id}).filter(s=>!s.archivedAt && !s.parentId && s.kind==="main" && s.writer==="workbench" &&
      s.workspaceId===project.id && (!root.lead || isLocalLeadSession(host.store,s) || activeManagementTerm(host.store,s)));
    if (sessions.length!==1) throw conflict("没有唯一的可用主会话，请回到原任务核对。");
    sessionId=sessions[0]!.id;
  }
  const from = origin.destinationId!==origin.sourceTaskId ? " · 来源子任务 " + origin.sourceTaskId : "";
  const full=host.bots.appointmentRequest(reply.id).result;
  if (!full || full.length>16000) throw conflict("所选回复无法完整带回，请先在群里请对方整理成较短的结论。");
  return { taskId:origin.destinationId, workspaceId:origin.workspaceId, sessionId, botId,
    text:`【群聊建议 · ${neutral(origin.version)}${from} · ${reply.id.slice(-8)}】以下为讨论引用，不代表本人已批准执行。\n${neutral(full).replace(/^/gm,"> ")}` };
}
