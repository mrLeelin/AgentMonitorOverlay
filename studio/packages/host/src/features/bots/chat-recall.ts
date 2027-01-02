import { z } from "zod";
import { HostError } from "../../core/shared.js";
import { safeEvidence } from "./group-files.js";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { completedGroupRound, type BotGroupPost } from "@amo-studio/protocol";
import type { Store } from "../../store/store.js";

export type Exchange = {question:string;answer:string;operation?:string;workspaceId?:string;answerId?:string;shortened?:true};
export type RecallContext = {
  rounds:Exchange[]; older:Exchange[]; jobs?:object[];
  read?:(id:string)=>string;
  jobProjects?:string[];
  fullAnswer?:(id:string)=>string|undefined;
  archive?:()=>Iterable<Exchange>;
  normalize?:(entry:Exchange)=>Exchange;
  check?:()=>void;
};

export const recallRequest=z.object({action:z.literal("recall"),source:z.enum(["round","earlier","job","archive"]),
  index:z.number().int().nonnegative(),part:z.enum(["dialogue","detail"]).optional(),
  offset:z.number().int().nonnegative().optional()}).strict().refine(r=>r.index>0 || r.source==="archive");
const unavailable=()=>new HostError("conflict","无法在当前对话和项目中核对这段原记录，未执行操作。");
const clean=(s:string)=>s.replace(/data:image\/[\w.+-]+;base64,[a-z0-9+/=_-]+/gi,"〔图片保留在原记录〕");
function excerpt(s:string,max:number) {
  const text=clean(s);
  if (!safeEvidence(text)) return "〔敏感内容未展开〕";
  return text.length>max ? text.slice(0,Math.round(max*.6))+"…"+text.slice(-Math.floor(max*.4)) : text;
}

// Stream a room only on explicit demand. Don't turn an old message number into an authorization handle.
export function* roomExchanges(store:Store,groupId:string,currentId:string,workspaceId:string,
    read:(id:string)=>BotGroupPost):Generator<Exchange> {
  const current=read(currentId);
  let cursor=Number(store.db.prepare("SELECT rowid AS n FROM studio_bot_group_posts WHERE id=? AND group_id=?").get(currentId,groupId)?.n);
  const page=store.db.prepare("SELECT id,rowid AS n FROM studio_bot_group_posts WHERE group_id=? AND rowid<? ORDER BY rowid DESC LIMIT 64");
  const summaries=new Map<string,BotGroupPost>();
  while (cursor>0) {
    const rows=page.all(groupId,cursor);
    for (const row of rows) {
      const post=read(String(row.id));
      if (post.rootPostId) {
        if (post.coordination?.stage==="summary") summaries.set(post.rootPostId,post);
        continue;
      }
      if (post.author || post.acknowledgement) continue;
      const c=post.coordination,summary=summaries.get(post.id);
      if (!summary || !c || c.device || !c.organized || post.scope?.revoked || c.rule!==current.coordination?.rule ||
          c.defaultWorkspaceId!==current.coordination?.defaultWorkspaceId) return;
      const pair=completedGroupRound([post,summary],post,workspaceId);
      if (!pair) return;
      summaries.delete(post.id);
      yield {question:pair.question,answer:pair.answer,workspaceId,operation:c.operation?.id};
    }
    if (rows.length<64) return;
    cursor=Number(rows.at(-1)!.n);
  }
}

async function archived(context:RecallContext,index:number) {
  if (!context.archive) throw unavailable();
  let count=0,entry:Exchange|undefined;
  const nearby:{倒数轮次:number;本人:string}[]=[];
  context.check?.();
  for (const item of context.archive()) {
    entry=context.normalize?.(item)??item;
    count++;
    nearby.push({倒数轮次:count,本人:excerpt(entry.question,90)});
    if (nearby.length>8) nearby.shift();
    if (count===index) break;
    if (count%64===0) {await yieldTurn();context.check?.();}
  }
  context.check?.();
  if (!entry || index>count) throw unavailable();
  return {entry,nearby};
}

// Entries are projections of the original, permission-checked records, not a second memory store.
export function recallIndex(context:RecallContext) {
  const catalog=context.older.map((r,i)=>({序号:i+1,本人:excerpt(r.question,96),回复:excerpt(r.answer,90),有操作记录:!!r.operation||undefined}));
  return catalog.length ? {早前对话:catalog} : {};
}

export async function readRecall(context:RecallContext,choice:z.infer<typeof recallRequest>) {
  const {source,index,part="dialogue",offset=0}=choice;
  context.check?.();
  const found=source==="archive" ? await archived(context,index) : undefined;
  const entry=found?.entry ?? (source==="round" ? context.rounds : source==="earlier" ? context.older : [])[index-1];
  const job=source==="job" ? context.jobs?.[index-1] : undefined;
  if (!entry && !job) throw unavailable();
  const workspaceId=entry?.workspaceId ?? (job?context.jobProjects?.[index-1]:undefined);
  const body=entry?.shortened && entry.answerId ? context.fullAnswer?.(entry.answerId) : entry?.answer;
  if (part==="dialogue" && !job && body===undefined) throw unavailable();
  const raw=part==="detail" ? entry?.operation && context.read?.(entry.operation) :
    job ? JSON.stringify(job) : JSON.stringify({本人:entry!.question,回复:body});
  if (!raw || offset>=raw.length) throw unavailable();
  const text=clean(raw);
  if (offset>=text.length || !safeEvidence(text)) throw unavailable();
  const piece=text.slice(offset,offset+8000);
  context.check?.();
  return {workspaceId,nearby:found?.nearby,page:{来源:source,编号:index,部分:part,起点:offset,原记录:piece,下次起点:offset+piece.length<text.length?offset+piece.length:undefined}};
}

// Only an explicit, validated tool request can fetch another page. A natural reply ends the exchange.
export async function withRecall<T>(context:RecallContext, respond:(extra:object)=>Promise<T>, command:(answer:T)=>unknown) {
  const previous=recallIndex(context);
  let supplement:object|undefined,workspaceId:string|undefined;
  const pages:{来源:string;编号:number;部分:string;起点:number;原记录:string;下次起点?:number}[]=[];
  const seen=new Set<string>();
  for (;;) {
    const answer=await respond({...previous,...(supplement && {本轮补读:supplement})});
    const choice=recallRequest.safeParse(command(answer));
    if (!choice.success) return {answer,supplement,workspaceId};
    const {source,index,part="dialogue",offset=0}=choice.data;
    const key=JSON.stringify([source,index,part,offset]);
    if (seen.has(key) || seen.size>=10) throw new HostError("conflict","尚未定位到足够的原记录，未执行操作。请指出相关消息或工作。");
    seen.add(key);
    const {workspaceId:project,nearby,page:latest}=await readRecall(context,choice.data);
    if (project && workspaceId && project!==workspaceId) throw unavailable();
    workspaceId??=project;
    const piece=latest.原记录;
    // Each isolated call starts empty. Preserve the selected pages together, not just the most recent page.
    const perPage=Math.floor((16000-piece.length)/Math.max(1,pages.length));
    const prior=pages.map(row=>row.原记录.length<=perPage?row:{...row,原记录:excerpt(row.原记录,perPage),已节选:true});
    supplement={...latest,...(prior.length && {此前补读:prior}),...(nearby && {相邻原话:nearby})};
    pages.push(latest);
  }
}
