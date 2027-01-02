import { activeWorkSession, type SessionItem } from "@amo-studio/protocol";
import type { Store } from "../../store/store.js";
import { pendingRequests } from "../../store/pending-requests.js";
import { redactedTaskText } from "../botdata/task-brief.js";
import { finalReply } from "../sessions/reports.js";
import { assignmentFingerprint } from "./assignment.js";
import { visibleText } from "./memory.js";

type Input=Extract<SessionItem,{type:"user"}>;
export const completionPrefix="i-chat-completion-";

/** Reconstruct the exact follow-up id from the previous turn. A prefix alone never proves origin. */
export function completionMessageId(taskId:string,sessionId:string,previousTurn:string,first:boolean) {
  return completionPrefix+taskId+(first ? "" : "-"+assignmentFingerprint([sessionId,previousTurn]));
}

export type CommissionAnswer={text:string;stamp:string;round:number;at:string};

/** Tool output, quoted material, credentials and local paths stay in the workbench. */
export function answerForModel(answer:CommissionAnswer|undefined) {
  if (!answer) return;
  const text=redactedTaskText(visibleText(answer.text)).replace(/https?:\/\/\S+|(?:[a-z]:[\\/]|\\\\)\S+/giu,"（路径已隐藏）").trim();
  if (!text) return;
  return {回合:answer.round,时间:answer.at,内容:text.length<=1800 ? text : text.slice(0,880)+"\n（中间已省略）\n"+text.slice(-880)};
}

// Only a completed response to a verified commission can travel back to its chat.
// If anyone intervened in the worker's own session, keep that conversation there.
export function commissionReply(store:Store,sessionId:string,ownsInput:(input:Input,index:number)=>boolean):CommissionAnswer|undefined {
  const session=store.getSession(sessionId);
  if (!session?.taskId || !activeWorkSession(session) || session.kind!=="main" || session.parentId || session.writer!=="workbench" ||
      session.status!=="idle" && session.status!=="completed" || pendingRequests(store,[session],store.listDecisions({state:"open"})).size) return;
  const inputs=store.findItems(sessionId,"user");
  if (!inputs.length) return;
  const turns=store.findItems(sessionId,"turn",{},{limit:inputs.length+1});
  const last=turns.at(-1);
  if (last?.type!=="turn" || turns.length!==inputs.length || turns.some((t,i)=>t.type!=="turn" || t.state!=="completed" ||
        t.messagePurpose && t.messagePurpose!=="work" || i>0 && t.seq<=inputs[i-1]!.seq)) return;
  for (const [i,item] of inputs.entries()) {
    const turn=turns[i]!,prior=turns[i-1];
    if (turn.type!=="turn" || item.type!=="user" || item.delivery || item.queueCancelled || item.relayFromSessionId ||
        item.botLetter || item.delegationReport || item.answersDecisionId || item.queuedFromDevice || item.asyncAnswer || item.replyRef ||
        item.messagePurpose && item.messagePurpose!=="work" || prior && item.seq<=prior.seq ||
        item.raw?.turnId && item.raw.turnId!==turn.turnId) return;
    const automatic=prior && !item.fromPerson && !item.responsibilityFollowUp &&
      (!item.communication || item.communication.kind==="notice" && item.communication.id===item.id) &&
      item.id===completionMessageId(session.taskId,sessionId,prior.id,i===1);
    if (!automatic && !ownsInput(item,i)) return;
  }
  const reply=finalReply(store,last);
  if (!reply || reply.seq<=inputs.at(-1)!.seq || store.pendingOrLaterTool(sessionId,last.turnId,last.seq,reply.seq)) return;
  const text=reply.markdown.trim();
  const stamp=assignmentFingerprint([session.id,session.runtimeRef,session.profileId,session.options,session.workspaceId,
    last.id,last.turnId,inputs.at(-1)!.id,reply.id,reply.createdAt,text]);
  return {text,stamp,round:turns.length,at:reply.createdAt};
}

export function displayAnswer(answer:CommissionAnswer) {
  return answer.text.length>4000 ? answer.text.slice(0,1950)+"\n…（完整回复见原任务）\n"+answer.text.slice(-1950) : answer.text;
}
