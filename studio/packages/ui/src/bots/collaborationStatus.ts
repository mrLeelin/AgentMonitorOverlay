import type { ReleaseProgress, Session, Task, Topic } from "@amo-studio/protocol";
import { collaborationRoles } from "@amo-studio/protocol";

export type StepTone = "queued" | "waiting" | "running" | "review" | "done" | "blocked" | "stopped";

/**
 * Only the originating conversation and reopened task can navigate to the collaboration:
 * once inside the spawned topic, lead and step cards belong to the normal lead/canvas workflow.
 */
export function isCollaborationOrigin(row:ReleaseProgress|null|undefined, session:Pick<Session,"id"|"taskId">|undefined, task:Pick<Task,"botId">|undefined) {
  return !!row && !row.preview && !!session && (row.source===session.id || !task?.botId && row.original===session.taskId);
}

export function collaborationLinks(row:ReleaseProgress, session:Pick<Session,"id"|"taskId">, tasks:readonly Pick<Task,"id"|"topicId">[], topics:readonly Pick<Topic,"id"|"archivedAt">[]) {
  const manager = row.managerId ? tasks.find(t=>t.id===row.managerId) : undefined;
  const canvasTopicId = manager?.topicId && topics.some(t=>t.id===manager.topicId && !t.archivedAt) ? manager.topicId : undefined;
  return {
    canvasTopicId,
    showManager: !!row.managerId && row.managerId!==session.taskId,
    showOriginal: session.id!==row.source,
  };
}
export function stepState(status:string):{tone:StepTone;label:string;detail?:string} {
  switch(status) {
    case "已验收": return {tone:"done",label:status};
    case "正在执行": return {tone:"running",label:status};
    case "待启动": case "待派卡": return {tone:"queued",label:status};
    case "等待上一步验收。": return {tone:"waiting",label:"等待上一步验收"};
    case "等待修复逐项验证并由主控验收。": return {tone:"waiting",label:"等待修复验收"};
    case "等待推送回读和主控验收。": return {tone:"waiting",label:"等待推送验收"};
    case "等待继续": return {tone:"review",label:"本轮结束，未交付"};
    case "等待答复": case "等待审阅": case "等待批准": case "待主控验收": case "待原机器人核对": case "核对交付中": return {tone:"review",label:status};
    case "已提交，待交付": case "已回读推送，待交付": case "已回读发布，待交付": return {tone:"review",label:status};
    case "运行中断": case "执行出错": case "回执待核对": case "已退回": case "已归档": return {tone:"blocked",label:status};
    case "用户已停止后续工作。": return {tone:"stopped",label:"后续已停"};
    default: return {tone:"blocked",label:"受阻",detail:status};
  }
}

export function collaborationStatus(row:ReleaseProgress) {
  const steps=collaborationRoles(row.request).map(role=>{
    const stage=row.stages.find(s=>s.role===role);
    const status=stage?.status==="已验收" ? stage.status : row.stopped ? "用户已停止后续工作。" :
      stage?.status ?? (row.request.jobs && !row.managerId && role!=="job0" ? "等待上一步验收。" : "待派卡");
    return {role,stage,...stepState(status)};
  });
  const count=steps.filter(s=>s.tone==="done").length;
  const shared=new Set(steps.map(s=>row.request.members[s.role]).filter(Boolean)).size>1;
  const subject=shared?"协作":"任务";
  const complete=count===steps.length && count>0;
  const blocked=steps.findIndex(s=>s.tone==="blocked");
  const current=row.stopped || complete || !row.stages.length ? -1 : blocked>=0 ? blocked : steps.findIndex(s=>s.tone!=="done");
  const active=steps[current];
  const tone:StepTone=row.stopped?"stopped":row.error?"blocked":complete?"done":active?.tone??"queued";
  const label=row.stopped?"后续工作已停止":row.error?subject+"待核对":complete?subject+"已验收":row.queued?"本轮结束后自动派卡":
    active?.detail?subject+"受阻":active?.label??"正在派卡";
  const error=row.stopped ? row.error : row.error || active?.detail;
  const canRetry=!row.queued && !row.stopped && !complete && (!!row.error || active?.label==="回执待核对");
  return {steps,current,count,complete,tone,label,error,canRetry,shared};
}
