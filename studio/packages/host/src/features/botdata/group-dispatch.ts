import { groupExchange, groupRecipients, groupTopicHistory, GROUP_WORK_TEXT_MAX, splitAnnotationRefs, splitFileRefItems, type BotGroupPost, type GroupWorkReceipt, type Id } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { realpathSync } from "node:fs";
import { GROUP_WORK_PREFIX } from "../../store/kv-keys.js";
import type { Store } from "../../store/store.js";
import { z } from "zod";

export const workKind = z.enum(["commit","execute","lead"]);
export const round = z.number().int().positive();
export const contextRounds=z.array(round).max(12).refine(rows=>new Set(rows).size===rows.length);
const title=z.string().trim().min(1).max(100).transform(value=>value.replace(/\s+/gu," "));
const request=z.string().trim().min(1).max(3000);
const details={
  inline:z.boolean().optional(),
  confirmFirst:z.literal(true).optional(),
  contextRounds:contextRounds.optional(),
  contract:z.enum(["repair","archive-repair"]).optional(),includePreviousAnswer:z.boolean().optional(),
  title:title.optional(),request:request.optional(),evidence:z.string().trim().min(1).max(6000).optional(),
  member:z.number().int().positive().optional(),viaChair:z.boolean().optional(),
  project:z.number().int().positive().optional(),useWorktree:z.boolean().optional(),
};
export const workIntent = z.union([
  // The repair contract requires an implemented fix. A trial ends before that phase.
  z.object({...details,action:z.literal("trial"),round:round.optional(),title,request,kind:z.literal("execute").optional(),changesAllowed:z.literal(true).optional(),useWorktree:z.literal(true).optional(),contract:z.never().optional()}).strict()
    .transform(t=>({...t,kind:"execute" as const,changesAllowed:true as const})),
  z.object({...details,action:z.literal("assign"), changesAllowed:z.boolean(),kind:workKind.optional()}).strict(),
  z.object({...details,action:z.enum(["delegate","assign"]), changesAllowed:z.boolean(),kind:workKind,round}).strict()
    .transform(d=>({...d,action:"delegate" as const})),
  z.object({...details,action:z.literal("approve"), changesAllowed:z.literal(true),kind:z.enum(["lead","execute"]).optional(),round:round.optional()}).strict(),
]).refine(d=>(d.changesAllowed || d.kind==="execute" || d.kind==="lead") && (d.inline===undefined || d.kind==="commit") &&
  (!d.confirmFirst || d.kind==="commit" && d.inline!==false) &&
  !(d.kind==="commit" && d.inline!==false && (d.useWorktree || d.contract)));
export type WorkIntent = z.infer<typeof workIntent>;

export type DirectAssignment = {
  groupId:string; postId:string; workspaceId:string; decision:WorkIntent; chairId?:string; memberId:string;
  signal?:AbortSignal;
  approveCommit?:(preview:string)=>Promise<boolean>;
  beforeWrite?:()=>void;
  check():void;
};
export type StartGroupWork = (job:DirectAssignment)=>Promise<GroupWorkReceipt|{reply:string;clarify?:true}>;
export type GroupRevisionSource = {groupId:Id;postId:Id;originalId:Id;changesAllowed:boolean;stamp:string};
export type ContinueGroupWork = (job:{
  groupId:string; postId:string; originalId:string; changesAllowed:boolean;
  stamp:string;
  deviceSource?:(taskId:string,sessionId:string)=>{account:string;device:string};
})=>Promise<{queued:boolean}|{review:true;resultVersion:number;source:GroupRevisionSource}>;

export type GroupJobFact = {
  stamp:string; state:string; version:number; pendingReview?:true; delivered?:boolean; recognizedAt?:string; hasImages?:true; readOnly?:boolean;
  reply?:{回合:number;时间:string;内容:string};
  /** Host-only bindings. Never include session or task ids in the model payload. */
  targetTaskId?:string; targetSessionId?:string;
};
export type GroupJobFacts = (groupId:Id,workspaceId:Id,postIds:Id[])=>Map<Id,GroupJobFact>;

function blocked(reason:string):never { throw new HostError("conflict",reason); }

const localCommitPrefix = "task.local-commit:";
const committing=new WeakMap<Store,Set<string>>();
function checkoutKey(store:Store,id:Id) {
  const workspace=store.getWorkspace(id);
  if (!workspace) blocked("原项目已不可用。");
  const path=realpathSync.native(workspace.path);
  return process.platform==="win32" ? path.toLowerCase() : path;
}

// The Git index belongs to the directory. Two conversations cannot reserve it independently.
export function reserveChatCommit(store:Store,id:Id) {
  const locks=committing.get(store)??new Set<string>();
  const path=checkoutKey(store,id);
  assertLocalCommitAvailable(store,id);
  locks.add(path);
  committing.set(store,locks);
  return ()=>locks.delete(path);
}

// A personal chat and all groups share the original Git index. A group can be deleted while its task is still running.
export function assertLocalCommitAvailable(store:Store,workspaceId:Id,exclude?:Id) {
  const locks=committing.get(store);
  if (locks?.size && locks.has(checkoutKey(store,workspaceId))) blocked("当前项目已有本地提交正在处理，请稍后查看结果。");
  const live=store.db.prepare(`SELECT t.id, m.value AS marked FROM tasks t LEFT JOIN kv m ON m.key=? || t.id
    WHERE t.workspace_id=? AND t.archived_at IS NULL AND t.column_name IN ('todo','doing') AND t.id<>?`)
    .all(localCommitPrefix,workspaceId,exclude??"");
  if (!live.length) return;
  const reason="当前项目已有本地提交任务，请先查看它的进度。";
  if (live.some(task=>task.marked)) blocked(reason);
  // Older group commissions predate the task marker. Their original receipt remains authoritative.
  const ids=new Set(live.map(task=>String(task.id)));
  for (const row of store.listKv(GROUP_WORK_PREFIX)) {
    const links=JSON.parse(row.value) as {taskId:Id;workspaceId:Id;localCommit?:true}[];
    if (links.some(link=>link.localCommit && link.workspaceId===workspaceId && ids.has(link.taskId))) blocked(reason);
  }
}

export function markLocalCommit(store:Store,taskId:Id) {
  const task=store.getTask(taskId);
  if (!task) blocked("本地提交任务已变化，请重新核对。");
  assertLocalCommitAvailable(store,task.workspaceId,taskId);
  store.setKv(localCommitPrefix + taskId,"1");
}

// Keep quoted filenames and replacement text visible to the reviewer. Attachment and reference metadata are not prose.
export function personalRequest(text:string) {
  return splitAnnotationRefs(splitFileRefItems(text).text).text.replace(/【(?:图片|资源) \d+：[^】]*】|https?:\/\/\S+|^\s*>.*$/gmu," ").trim();
}

// Check provenance only. A quoted span cannot serve as the person's authorization by itself.
export function citesRequest(text:string, evidence:string) {
  const body=personalRequest(text);
  if (!evidence || !text.includes(evidence)) return false;
  const prose=body.replace(/「[^」]*」|“[^”]*”|『[^』]*』|‘[^’]*’|"[^"]*"|\x60[^\x60]*\x60/gu,quote=>" ".repeat(quote.length));
  for (let i=body.indexOf(evidence);i>=0;i=body.indexOf(evidence,i+1)) {
    // A symbol such as an emoji can be the entire reply. Punctuation around a quoted span is not independent evidence.
    if (/[\p{L}\p{N}\p{S}]/u.test(prose.slice(i,i+evidence.length))) return true;
  }
  return false;
}

// Preserve the original boundaries. A file reference is recognized only at the end of its own message.
export function dispatchMaterials(chain:readonly BotGroupPost[]) {
  const materials=chain.map(post=>({
    postId:post.id,text:post.text,attachments:(post.images??[]).map(({id})=>{
      if (typeof id!=="string" || !id.trim()) blocked("原图不可用，请重新附图。");
      return id;
    }),
  }));
  const attachments=[...new Set(materials.flatMap(row=>row.attachments))];
  if (attachments.length>10) blocked("相关消息中的图片超过 10 张，请只保留本次需要的图片。");
  return {materials,attachments};
}

// Rebuilt at selection and again in the creation transaction. Never take the person's words from the model.
export function dispatchSource(posts:BotGroupPost[], job:DirectAssignment) {
  const {postId,workspaceId,decision}=job;
  // Even a later message classified as an acknowledgement can withdraw consent while the chair was deciding.
  const root=posts.find(p=>!p.rootPostId && !p.author);
  const c=root?.coordination;
  if (!root || root.id!==postId || root.scope?.workspaceId!==workspaceId || root.scope.invite || root.scope.references?.length ||
    root.scope.batch || root.discussion || !c?.organized || c.stage!=="input" || c.rootId!==postId || c.rule!=="direct" ||
    c.resolution!=="dispatch" || c.stopped || c.issue) blocked("群里已有新消息或本次安排已停止。");
  const kind=decision.kind ?? (decision.action==="approve" ? "lead" : undefined);
  if (!kind || kind==="commit" && !decision.changesAllowed) blocked("未能核对本次工作类型和项目权限，未开工。");
  const earlier=posts.slice(posts.indexOf(root)+1);
  const rounds=groupTopicHistory(earlier,workspaceId);
  let prior:typeof rounds=[];
  if (decision.action!=="assign" && (decision.action!=="trial" || decision.round)) {
    if (!c.proposalId || !decision.round || rounds.at(-1)?.rootId!==c.priorId) blocked("没有找到同项目的原始要求，请说明要处理的工作。");
    if (rounds[decision.round-1]?.rootId!==c.proposalId) blocked("讨论引用已变化，请核对原消息。");
    const exchange=groupExchange(rounds,c.proposalId,c.contextIds);
    if (exchange.issue==="withdrawn") blocked("前面的要求已暂停或撤销，未开工。");
    if (!exchange.selected) blocked("这项工作已经安排或原讨论已变化，请查看原任务的进度。");
    prior=exchange.selected;
  }
  const original=prior[0];
  const chain=[...prior.map(r=>earlier.find(p=>p.id===r.rootId)!),root];
  if (chain.some(p=>p.coordination?.rule && (p.coordination.rule!=="direct" || p.coordination.defaultWorkspaceId!==c.defaultWorkspaceId)))
    blocked("开工规则或默认项目已变化，请重新说明要求。");
  const request=original?.question ?? root.text;
  const delegated=decision.action==="delegate";
  const text=delegated ? chain.map(p=>p.text).join("\n\n") : root.text;
  if (text.length>GROUP_WORK_TEXT_MAX) blocked("交办要求超过 6000 字，请精简后再发。");
  if (!personalRequest(request) || !personalRequest(root.text)) blocked("请在消息中说明要处理的工作。");
  if (decision.evidence && !citesRequest(root.text,decision.evidence)) blocked("授权引文与本轮消息不符，未开工。");
  // An explicit address remains binding unless the chair is asked to delegate.
  const viaChair=decision.viaChair;
  const addressed=chain.flatMap(p=>{const ids=groupRecipients(p);return ids?[ids]:[];});
  const recipients=addressed.filter(ids=>!(viaChair && ids.length===1 && ids[0]===job.chairId));
  return {kind,readOnly:!decision.changesAllowed,text,original,prior,...dispatchMaterials(chain),rootId:root.id,defaultWorkspaceId:c.defaultWorkspaceId,
    recipients, title:decision.title ?? request.replace(/\s+/gu," ").slice(0,40).trim()};
}
