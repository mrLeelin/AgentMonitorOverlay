import type { SessionItem } from "@amo-studio/protocol";
import type { Store } from "../../store/store.js";
import { finalReply } from "../sessions/reports.js";
import { completionPrefix } from "./chat-completion.js";

type Input=Extract<SessionItem,{type:"user"}>;

// Only a completed response to a verified commission can travel back to its chat.
// If anyone intervened in the worker's own session, keep that conversation there.
export function commissionReply(store:Store,sessionId:string,ownsInput:(input:Input,index:number)=>boolean) {
  const inputs=store.findItems(sessionId,"user",{},{limit:13});
  if (!inputs.length || inputs.length>12 || inputs.some((item,i)=>item.type!=="user" || item.delivery || item.queueCancelled ||
      item.relayFromSessionId || item.botLetter || item.delegationReport || item.answersDecisionId || item.queuedFromDevice ||
      item.messagePurpose && item.messagePurpose!=="work" ||
      !(i===1 && item.id===completionPrefix+store.getSession(sessionId)?.taskId && !item.fromPerson) && !ownsInput(item,i))) return;
  const turns=store.findItems(sessionId,"turn",{},{limit:inputs.length+1});
  const last=turns.at(-1);
  if (last?.type!=="turn" || turns.length!==inputs.length || turns.some((t,i)=>t.type!=="turn" || t.state!=="completed" ||
        t.messagePurpose && t.messagePurpose!=="work" || i>0 && t.seq<=inputs[i-1]!.seq)) return;
  const reply=finalReply(store,last);
  if (!reply || reply.seq<=inputs.at(-1)!.seq) return;
  const text=reply.markdown.trim();
  return text.length>4000 ? text.slice(0,4000)+"…（完整回复见原任务）" : text;
}
