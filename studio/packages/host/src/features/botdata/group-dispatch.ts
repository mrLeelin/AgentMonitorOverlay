import { groupTopicHistory, GROUP_WORK_TEXT_MAX, splitAnnotationRefs, splitFileRefItems, type BotGroupPost, type GroupWorkReceipt, type Id } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { z } from "zod";

export const workKind = z.enum(["commit","execute","lead"]);
export const round = z.number().int().min(1).max(3);
export const workIntent = z.union([
  z.object({action:z.literal("assign"), changesAllowed:z.boolean(),kind:workKind.optional(),viaChair:z.literal(true).optional()}).strict(),
  z.object({action:z.literal("delegate"), changesAllowed:z.boolean(),kind:workKind,round,viaChair:z.literal(true).optional()}).strict(),
  z.object({action:z.literal("approve"), changesAllowed:z.literal(true),round:round.optional(),viaChair:z.literal(true).optional()}).strict(),
]).refine(d=>d.changesAllowed || d.kind==="execute" || d.kind==="lead");
export type WorkIntent = z.infer<typeof workIntent>;

export type DirectAssignment = {
  groupId:string; postId:string; workspaceId:string; decision:WorkIntent; chairId?:string;
  select(candidates:{编号:number;姓名:string;职责:string;群主:boolean}[],needsChairConsent:boolean):Promise<number|undefined>;
  check():void;
};
export type StartGroupWork = (job:DirectAssignment)=>Promise<GroupWorkReceipt>;
export type ContinueGroupWork = (job:{
  groupId:string; postId:string; originalId:string; changesAllowed:boolean;
  verify():Promise<boolean>;
})=>Promise<{queued:boolean}|{review:true}>;

// This can only be raised before creating a task. Never retry a launch of unknown status.
export class GroupSelectionDeclined extends HostError {
  constructor() { super("conflict","未能确认这次交办，尚未启动任务。"); }
}

function blocked(reason:string):never { throw new HostError("conflict",reason); }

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
    if (/[\p{L}\p{N}]/u.test(prose.slice(i,i+evidence.length))) return true;
  }
  return false;
}

// Rebuilt at selection and again in the creation transaction. Never take task text from the model.
export function dispatchSource(posts:BotGroupPost[], job:DirectAssignment) {
  const {postId,workspaceId,decision}=job;
  // Even a later message classified as an acknowledgement can withdraw consent while the chair was deciding.
  const root=posts.find(p=>!p.rootPostId && !p.author);
  const c=root?.coordination;
  if (!root || root.id!==postId || root.scope?.workspaceId!==workspaceId || root.scope.invite || root.scope.references?.length ||
    root.scope.batch || root.discussion || !c?.organized || c.stage!=="input" || c.rootId!==postId || c.rule!=="direct" ||
    c.resolution!=="dispatch" || c.stopped || c.issue) blocked("群里已有新消息或本次安排已停止。");
  const kind=decision.action==="approve" ? "lead" : decision.kind;
  if (!kind || kind==="commit" && !decision.changesAllowed) blocked("未能核对本次工作类型和项目权限，未开工。");
  const earlier=posts.slice(posts.indexOf(root)+1);
  const rounds=groupTopicHistory(earlier,workspaceId);
  const prior=decision.action==="assign" ? [] : rounds.slice((decision.round ?? 0)-1);
  const original=prior[0];
  if (decision.action!=="assign") {
    if (!original || !decision.round || rounds.at(-1)?.rootId!==c.priorId) blocked("没有找到同项目的原始要求，请说明要处理的工作。");
    if (prior.some(r=>r.resolution==="withdrawn")) blocked("前面的要求已暂停或撤销，未开工。");
    if (prior.some(r=>r.resolution==="dispatch" || r.resolution==="append" || r.resolution==="revision")) blocked("这项工作已经安排，请查看原任务的进度。");
    // A person may follow a project lookup with a request to observe it in action.
    // Only their words travel to the worker. A report never grants write or lead authority.
    const observe=decision.action==="delegate" && decision.kind==="execute" && !decision.changesAllowed &&
      (original.resolution==="inspection" || original.resolution==="directories");
    if (decision.action==="approve" && (original.rootId!==c.proposalId || original.resolution && original.resolution!=="assign") ||
        decision.action==="delegate" && !observe && original.resolution && original.resolution!=="blocked" && original.resolution!=="assign")
      blocked("上文没有可采用的工作要求，请说明要处理的工作。");
  }
  const chain=[...prior.map(r=>earlier.find(p=>p.id===r.rootId)!),root];
  // Historical messages may have only an image path. Never dispatch a partial set of references.
  const imageIds=new Set<Id>();
  for (const post of chain) for (const {id} of post.images??[]) {
    if (typeof id!=="string" || !id.trim()) blocked("原图不可用，请重新附图。");
    imageIds.add(id);
  }
  const attachments=[...imageIds];
  if (attachments.length>10) blocked("相关消息中的图片超过 10 张，请只保留本次需要的图片。");
  if (chain.some(p=>p.coordination?.rule && (p.coordination.rule!=="direct" || p.coordination.defaultWorkspaceId!==c.defaultWorkspaceId)))
    blocked("开工规则或默认项目已变化，请重新说明要求。");
  const request=original?.question ?? root.text;
  const delegated=decision.action==="delegate";
  const text=delegated ? chain.map(p=>p.text).join("\n\n") : root.text;
  if (text.length>GROUP_WORK_TEXT_MAX) blocked("交办要求超过 6000 字，请精简后再发。");
  if (!personalRequest(request) || !personalRequest(root.text)) blocked("请在消息中说明要处理的工作。");
  // Only a single addressed chair may organize instead of executing. The independent selection must agree.
  const viaChair=decision.viaChair;
  const addressed=chain.filter((p,i)=>(!i || p===root) && (p.coordination?.directReply || p.targetIds.length>1 && !p.replies.length));
  const recipients=addressed.filter(p=>!(viaChair && p.targetIds.length===1 && p.targetIds[0]===job.chairId));
  return {kind,readOnly:!decision.changesAllowed,text,original,prior,attachments,materials:chain.map(p=>p.text),rootId:root.id,defaultWorkspaceId:c.defaultWorkspaceId,needsChairConsent:recipients.length!==addressed.length,
    recipients:recipients.map(p=>p.targetIds), title:request.replace(/\s+/gu," ").slice(0,40).trim()};
}
