import { botCanSeeProject, checkingDelivery, collaborationRoles, managementRoot, type CollaborationDecisionTarget, type ReleaseRequest, type ResponsibilityChain, type Session, type TaskResult } from "@amo-studio/protocol";
import type { FeatureHost } from "../../core/feature.js";
import { COLLABORATION_NOTICE_PREFIX } from "../../store/kv-keys.js";
import { workOrder } from "../../store/work-order.js";
import { isolatedOrderOwner } from "../../store/work-order-identity.js";
import { excerpt } from "../botdata/task-brief.js";
import { assignmentFingerprint } from "./assignment.js";
import type { CollaborationRun } from "./release-plan.js";

export type CollaborationReportHost = FeatureHost<"bots"|"orchestration"|"taskPlans"|"sharedContext"> & {
  collaborationChain(taskId:string): ResponsibilityChain | undefined;
};

// This is a reminder only. In particular, a mention of an operation in free text is never a grant.
export function missingDetails(request:ReleaseRequest) {
  if (!request.jobs?.some(job=>job.write)) return "";
  const text=request.request;
  const publish=/(?:[，,。\s]|然后|再|并|后|继续)(?:发版|公开发布|发布版本)(?!工具|脚本|流程|页面|问题|失败)/u.test(text);
  const push=/(?:[，,。\s]|然后|再|并|后|继续|提交)推送(?!通知|消息|提醒)/u.test(text);
  const commit=/(?:[，,。\s]|然后|再|并|后|继续)提交(?:代码|并?推送|[，,。\s]|$)/u.test(text);
  if (!commit && !push && !publish) return "";
  const missing:string[]=[];
  if (!/[\w./-]+\.[a-zA-Z]\w*\b/u.test(text)) missing.push("允许提交的文件范围");
  if (!commit) missing.push("是否允许提交");
  if (publish && !push) missing.push("是否允许推送到同名分支");
  if (publish) {
    if (!/公开发布/u.test(text)) missing.push("是否允许公开发布");
    if (!/Studio|Android/iu.test(text)) missing.push("发布产品");
    if (!/\bv?\d+\.\d+\.\d+\b/u.test(text)) missing.push("版本号");
    if (!/正式版|测试版/u.test(text)) missing.push("正式版或测试版");
    if (!/发布说明[：:]\s*\S/u.test(text)) missing.push("公开发布说明");
  }
  return missing.length ? "请只补充"+missing.join("、")+"。":"请核对后续操作与实际交付范围是否一致。";
}

function delivery(result:TaskResult) {
  return excerpt(result.summary).slice(0,450)+"。验证记录："+excerpt(result.verification).slice(0,280);
}

const reportId=(run:CollaborationRun,event:unknown)=>"i-collaboration-"+run.request.operation+"-"+assignmentFingerprint(event);

/** A release run pins the authorization and the old chat. It cannot keep that chat subscribed after a transfer. */
function currentSource(host:CollaborationReportHost,run:CollaborationRun) {
  const {store}=host;
  const {original,source,managerId}=run;
  if (run.queued || run.stopped || !host.bots.localPeerTask(original) || workOrder(store,original) || isolatedOrderOwner(store,original)) return;
  const chat=store.getSession(source), origin=store.getTask(original), workspace=store.getWorkspace(run.workspaceId);
  if (!chat || chat.archivedAt || chat.holderRetired || chat.writer!=="workbench" || chat.taskId!==original ||
      !workspace || workspace.archivedAt || !origin || origin.holderSwitch || origin.holderGeneration!==run.generation) return;
  if (origin.botId) {
    const bot=host.bots.bot(origin.botId);
    if (!bot.enabled || !botCanSeeProject(bot,workspace) ||
        (run.request.jobs ? run.cwd !== workspace.path : bot.workspaceId !== workspace.id)) return;
  } else if (origin.workspaceId!==run.workspaceId || chat.workspaceId!==run.workspaceId) return;
  // Before creation there is only a dispatch error to report. Once a coordinator exists, resolve its own tree.
  if (!managerId && origin.botId) return { chain:undefined };
  if (managerId) {
    const manager=store.getTask(managerId);
    if (!manager?.lead || manager.archivedAt || manager.remote || manager.workspaceId!==workspace.id || manager.topicId!==run.topic ||
        run.managerSession && host.orchestration.teamSession(managerId)!==run.managerSession) return;
  }
  const chain=host.collaborationChain(managerId ?? original);
  if (!chain || chain.contact.unavailable) return;
  const contact=chain.contact;
  if (contact.kind==="bot") {
    if (contact.id!==origin.botId || contact.sessionId!==source) return;
  } else if (contact.kind!=="task" || contact.id!==original ||
      (contact.sessionId ? contact.sessionId!==source : chain.rootId!==original || managerId && run.managerSession!==source)) return;
  return {chain};
}

function decisionTarget(run:CollaborationRun,chain:ResponsibilityChain|undefined,decisionId:string):CollaborationDecisionTarget|null {
  if (!chain || run.error || chain.rootId!==run.managerId || chain.nodes[0]?.column==="done" ||
      (chain.contact.kind!=="bot" && chain.contact.kind!=="task")) return null;
  const action=chain.actions.find(a=>a.taskId===run.managerId && a.request.kind==="decision" &&
    a.request.decision.id===decisionId && a.request.decision.sessionId===run.managerSession && a.request.decision.createdAt>=run.authorizedAt);
  return action ? {kind:chain.contact.kind,id:chain.contact.id,taskId:action.taskId,decisionId,revision:action.revision} : null;
}

/** Old notices have no stored grant. Resolve the same operation, source session, question and live responsibility path again. */
export function collaborationDecision(host:CollaborationReportHost,run:CollaborationRun,itemId:string,decisionId:string) {
  if (reportId(run,["decision",decisionId])!==itemId || host.store.getItem(reportId(run,"done"))) return null;
  return decisionTarget(run,currentSource(host,run)?.chain,decisionId);
}

// Reconcile persisted facts on startup and after transitions. The transcript item itself is the receipt,
// so a crash cannot separate a delivery from its deduplication marker or leave a synthetic user instruction.
export function reportCollaboration(host:CollaborationReportHost, run:CollaborationRun, validate:()=>void) {
  const {source,request,managerId,cards}=run;
  const {store,orchestration}=host;
  const receiptId=(event:unknown)=>reportId(run,event);
  // A shared lead can later receive unrelated work. A completed operation must not follow it.
  if (run.queued || run.stopped || store.getItem(receiptId("done"))) return;
  let recipient:ReturnType<typeof currentSource>|null;

  function send(event:unknown, message:string, level:"info"|"warning"="info", collaborationDecisionId?:string) {
    const id=receiptId(event);
    if (store.getItem(id)) return;
    // Most model updates have no new receipt. Resolve at most once for the pending notices of this synchronous pass.
    if (recipient===undefined) recipient=currentSource(host,run) ?? null;
    if (!recipient) return;
    if (collaborationDecisionId) {
      if (!decisionTarget(run,recipient.chain,collaborationDecisionId)) return;
      try { validate(); } catch { return; }
    }
    host.transaction(()=>{
      const createdAt=new Date().toISOString();
      const item=store.appendItem({id,sessionId:source,type:"notice",level,message,createdAt,...(collaborationDecisionId && {collaborationDecisionId})});
      store.setKv(COLLABORATION_NOTICE_PREFIX+source,createdAt);
      host.publish({type:"item.appended",item});
      host.publish({type:"session.upserted",session:store.getSession(source)!});
    });
  }
  function blocked(where:string, reason:string, action:string, basis?:string) {
    send(["blocked",where,reason,basis,run.retry],"协作受阻 · "+where+"。"+excerpt(reason).slice(0,400)+" "+action,"warning");
  }
  function waiting(session:Session|undefined, where:string) {
    if (!session) return;
    if (session.status==="error" || session.status==="interrupted") {
      const error=store.findItems(session.id,"error",{},{newest:true,limit:1})[0];
      const turn=store.findItems(session.id,"turn",{},{newest:true,limit:1})[0];
      const detail=session.status==="interrupted"?"运行中断。":error?.type==="error" && error.seq>(turn?.seq??0)?error.message:
        turn?.type==="turn" && turn.error || "执行失败。";
      blocked(where,detail,"请在该会话核对错误和已有结果，排除问题后继续。",turn?.id);
    } else if (session.status==="awaiting-approval" || session.status==="awaiting-answer" || session.status==="awaiting-review") {
      const reason=session.status==="awaiting-approval"?"需要操作审批。":session.status==="awaiting-answer"?"有待答复的问题。":"需要审阅。";
      const last=store.findItems(session.id,session.status==="awaiting-approval"?"approval":session.status==="awaiting-answer"?"question":"turn",{},{newest:true,limit:1})[0];
      blocked(where,reason,"请在原执行会话处理待办。",last?.id);
    }
  }
  if (run.error) return blocked(run.started==="git"?"提交或推送":run.started==="publish"?"发布":"派单或续办",run.error,"请先核对权限和已有回执，排除问题后再恢复协作。");
  if (!managerId || !run.managerSession || !Object.keys(cards).length) return;
  const manager=store.getTask(managerId);
  if (manager?.lead && !manager.managerTaskId && !manager.remote && manager.workspaceId===run.workspaceId && manager.topicId===run.topic && manager.column!=="done") {
    for (const d of store.listDecisions({state:"open"})) {
      if (d.sessionId===run.managerSession && d.taskId===managerId && !d.routedToTaskId && d.audience!=="plane-requester" && d.createdAt>=run.authorizedAt)
        send(["decision",d.id],"协作主控提问 · "+excerpt(d.question).slice(0,350),"info",d.id);
    }
  }
  const accepted:TaskResult[]=[];
  for (const role of collaborationRoles(request)) {
    const taskId=cards[role];
    if (!taskId) return;
    const task=store.getTask(taskId), result=orchestration.results(taskId).at(-1);
    if (task?.column==="done" && task.managerTaskId===managerId && result?.state==="accepted" && result.reviewedBy==="manager" && result.managerTaskId===managerId) {
      accepted.push(result);
      continue;
    }
    const step="第 "+(accepted.length+1)+" 步";
    try { validate(); } catch (error) {
      return blocked(step,error instanceof Error?error.message:"协作权限已变化。","请核对项目权限、持卡人和主控，恢复原分工后继续。");
    }
    const failure=host.taskPlans.pendingStartError(taskId);
    const previous=accepted.at(-1);
    const mismatch=previous && host.sharedContext.prerequisiteIssue(taskId,previous.taskId);
    if (mismatch) return blocked(step,mismatch,"后续已暂停。请由负责人重新核对前置交付，再按原顺序继续，不必重发原要求。",previous.id);
    if (failure) return blocked(step,failure,"请核对该任务的启动记录，恢复工具后从原任务继续。");
    const session=store.listSessions({taskId}).find(s=>s.kind==="main" && !s.archivedAt);
    if (run.started===role && session?.status!=="running")
      return blocked(step,"操作回执尚未确认。","请先核对实际执行记录，再决定是否恢复协作。");
    const failed=result?.acceptanceChecks?.find(c=>c.status==="failed");
    if (failed && result?.state==="submitted") return blocked(step,failed.criterion+"："+failed.detail,"请在主控任务中核对失败项和返工安排。",result.id);
    if (result?.state!=="submitted") waiting(session,step);
    waiting(store.getSession(run.managerSession),"主控");
    return;
  }
  if (!manager?.lead || manager.workspaceId!==run.workspaceId || manager.topicId!==run.topic || manager.remote) return;
  const root=manager.managerTaskId ? managementRoot(store.listTasks(),managerId) : manager;
  if (!root || root.workspaceId!==run.workspaceId) return;
  const result=orchestration.results(root.id).at(-1);
  const linked=result && !result.managerTaskId && accepted.every(r=>result.includedResultIds?.includes(r.id));
  const details=missingDetails(request);
  const stages=["stages",accepted.map(r=>r.id)];
  const followUp=details && !store.getItem(receiptId(stages)) ? "后续操作尚未执行。"+details : "";
  if (linked && checkingDelivery(result)) return;
  if (linked && (result.state==="delivered" && root.column==="done" || result.state==="accepted" && result.reviewedBy==="user" && (root.column==="done" || root.column==="review"))) {
    const proof=[run.sha && "提交 "+run.sha, ...Object.values(run.proofs).map(p=>p.url && excerpt(p.url))].filter(Boolean).join(" · ");
    const pending=followUp && !store.getItem(receiptId(["review",result.id])) ? "。"+details : "";
    const label=result.state==="delivered" ? (details?"修复与验证已交付，后续操作未执行":"协作已交付") : (details?"本次修复与验证已验收，后续操作未执行":"协作已完成");
    return send("done",label+" · "+delivery(result)+(proof?" · "+proof:"")+pending);
  }
  if (linked && result.state==="submitted" && root.column==="review") {
    if (store.getItem(receiptId(["review",result.id]))) return;
    const gate=orchestration.rootReviewGate(root.id);
    if (gate?.blockers.length) return blocked("最终验收",gate.blockers.join("。"),"请在主控任务中核对交付证据，处理后再验收。",result.id);
    return send(["review",result.id],"协作待你验收 · "+delivery(result)+"。请打开主控任务「"+excerpt(root.title).slice(0,80)+"」验收或退回。"+followUp);
  }
  if (linked && result.state==="returned") {
    send(["returned",result.id],"协作已退回 · "+excerpt(result.review??"")+"。主控重新交付后会再次提醒。");
  } else {
    send(stages,"主控已验收全部协作步骤 · "+accepted.length+" 项。"+(followUp||"等待主控提交最终交付。"));
  }
  waiting(store.getSession(run.managerSession),"主控");
}
