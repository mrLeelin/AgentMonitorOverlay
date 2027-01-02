import { narrowerExecutionMode, sessionExecutionMode, type ExecutionMode, type SessionRuntime, type StudioBot } from "@amo-studio/protocol";
import type { Store } from "../../store/store.js";
import { botWorkOptions } from "../botdata/data.js";

// The current home follows the Bot's settings. An existing temporary chat still has its
// original ceiling, even if the Bot has since been granted wider access.
export function chatAccess(store:Store,bot:StudioBot,workspaceId:string,runtime:SessionRuntime,sessionId?:string) {
  const project=sessionExecutionMode(botWorkOptions(store,bot,workspaceId,runtime))??"read-only";
  let sessionMode:ExecutionMode|undefined;
  if (sessionId && sessionId!==bot.homeSessionId) {
    const session=store.getSession(sessionId);
    if (!session || session.archivedAt || session.holderRetired || session.taskId!==bot.taskId || session.runtime!==runtime)
      return {mode:"read-only" as const,approval:true};
    sessionMode=sessionExecutionMode(session.options)??"read-only";
  }
  // Directory limits and the user's approval setting are independent. Neither cancels the other.
  const mode=narrowerExecutionMode(project,sessionMode)??"read-only";
  return {mode,approval:mode==="read-only" || project==="standard" || sessionMode==="standard"};
}

// The model can request extra review, never waive it. Scripts run arbitrary project code
// with the user's network and file access, so present the command and lifecycle hooks first.
export function chatWriteNeedsApproval(kind:"commit"|"edit"|"run",access:{approval:boolean},confirmFirst?:true) {
  return access.approval || confirmFirst===true || kind==="run";
}
