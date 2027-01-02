import { z } from "zod";
import { splitAnnotationRefs, splitRoleUpdate, type ReleaseRequest, type Session, type SessionItem, type StudioBot } from "@amo-studio/protocol";
import type { HostCore } from "../../core/feature.js";
import { botChatSkill, botChatWhoami } from "../../core/bot-chat-skill.js";
import { HostError } from "../../core/shared.js";
import type { Store } from "../../store/store.js";
import { jsonAnswer } from "../botdata/conversation.js";

export type ChatRequest = {id:string; text:string; retryId?:string; recipients?:string[]};
function directMessage(item:SessionItem|undefined) {
  if (item?.type!=="user" || !item.fromPerson || item.delivery || item.queueCancelled || item.relayFromSessionId ||
      item.answersDecisionId || item.queuedFromDevice || item.delegationReport || item.id.startsWith("bot-request:") ||
      item.botLetter && item.botLetter.kind!=="mention") return;
  const letter=item.botLetter;
  return {id:item.id,seq:item.seq,text:letter?.text ?? splitAnnotationRefs(splitRoleUpdate(item.text).text).text.trim(),
    recipients:letter ? [letter.botId,...letter.others?.map(r=>r.botId)??[]] : undefined};
}

export function latestPerson(store:Store,sessionId:string) {
  return directMessage(store.findItems(sessionId,"user",{},{newest:true,limit:1})[0]);
}

// Only failed calls in this conversation can supply a retry source. A question or
// correction in between belongs to the model's context, never a local word list.
export function collaborationContext(store:Store,sessionId:string,current:NonNullable<ReturnType<typeof latestPerson>>) {
  const history: {本人?:string;回复?:string;接力回执?:string;失败原话编号?:number}[]=[];
  const failed:ChatRequest[]=[];
  let eligible=true, pending=false, budget=24000;
  for (const row of store.db.prepare(
    "SELECT id FROM items WHERE session_id=? AND seq<? AND (type IN ('user','agent') OR "+
    "(type='tool' AND json_extract(body,'$.name') IN ('amo.bot_collaborate','mcp__amo__bot_collaborate','bot_collaborate'))) ORDER BY seq DESC LIMIT 96"
  ).iterate(sessionId,current.seq)) {
    const item=store.getItem(String(row.id));
    if (item?.type==="tool") {
      if (item.status!=="failed") eligible=false;
      pending=eligible && item.status==="failed";
      history.unshift({接力回执:item.status});
    } else if (item?.type==="agent") {
      if (item.streaming) continue;
      if ((budget-=item.markdown.length)<0) break;
      history.unshift({回复:item.markdown});
    } else {
      const prior=directMessage(item);
      if (!prior || (budget-=prior.text.length)<0) break;
      history.unshift({本人:prior.text,失败原话编号:pending ? failed.push(prior) : undefined});
      pending=false;
    }
  }
  return {history,failed};
}

const scope=z.discriminatedUnion("permit",[
  z.object({permit:z.literal(true),evidence:z.string().trim().min(1),retry:z.number().int().positive().optional(),followUp:z.string().trim().min(1).max(300).optional()}),
  z.object({permit:z.literal(false),reason:z.string().trim().min(1).max(300)}),
]);
const uncertain=()=>new HostError("conflict","未能核实这次接力的授权。原话已保留，没有派卡。");

/** The calling agent already chose the work. Resolve only permissions absent from
 * the tool arguments, including the source of a retry. Never ask for a second plan. */
export async function collaborationScope(host:HostCore,session:Session,owner:StudioBot|undefined,project:string,
    current:NonNullable<ReturnType<typeof latestPerson>>,request:ReleaseRequest,members:string[]) {
  const {history,failed}=collaborationContext(host.store,session.id,current);
  if (request.jobs?.every(j=>!j.write) && !failed.length) return {person:current};
  if (!host.runtime.replyOnly || host.stopping) throw uncertain();
  const identity=owner ? botChatWhoami(owner,{项目:project,对话对象:"本人",接力成员:members,执行权限:owner.permission}) :
    "## amo_whoami · 本人当前本地任务的协作助手\n"+JSON.stringify({项目:project,接力成员:members});
  const instructions=[identity,botChatSkill("collaboration"),
    '本轮只核对操作授权，返回一个 JSON 对象。范围相符返回 {"permit":true,"evidence":"本轮本人授权的连续原话"}。重试未派出的普通接力时，加 retry 指向最初交办的失败原话编号。本人另有后续工作缺授权时，可加 followUp 写一个面向本人的具体问题。',
    '范围不符或缺依据时返回 {"permit":false,"reason":"具体缺少的授权或冲突"}。',
  ].join("\n");
  const input={接力授权:true,项目:project,对话:history,本人:current.text,受托人:members,
    操作:request.jobs?.map(j=>({要求:j.instruction,可修改:j.write})) ?? {文件:request.paths,提交:request.commit,推送:request.push,发布:request.releases,公开说明:request.notes}};
  const response=await host.trackWorkflow(()=>host.runtime.replyOnly!({
    cwd:host.commonWorkspace().path,profileId:session.profileId,options:{model:session.options.model,effort:session.options.effort},
    instructions,text:JSON.stringify(input),signal:AbortSignal.timeout(60000),
  })).catch(()=>{throw uncertain();});
  const result=scope.safeParse(jsonAnswer(response));
  if (!result.success || host.stopping) throw uncertain();
  const d=result.data;
  if (!d.permit) throw new HostError("conflict",d.reason);
  if (!current.text.includes(d.evidence)) throw uncertain();
  const origin=d.retry && failed[d.retry-1];
  if (d.retry && !origin) throw uncertain();
  if (origin && !request.jobs) throw new HostError("conflict","重试派单只可用 jobs 接续原任务，不能据此提交、推送或发布。");
  if (!request.jobs) {
    if (request.paths.some(path=>!current.text.includes(path))) throw new HostError("conflict","请按本人指定的文件范围安排。");
    if (request.releases.some(r=>!current.text.includes(r.version)) || request.notes && !current.text.includes(request.notes))
      throw new HostError("conflict","请按本人指定的版本和公开说明安排。");
  }
  return {person:origin ? {...origin,retryId:current.id} : current,followUp:request.jobs ? d.followUp : undefined};
}
