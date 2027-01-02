import { botCanSeeProject, supportsIsolatedReply, type Session, type Task, type StudioBot, type Workspace } from "@amo-studio/protocol";
import { lstatSync, realpathSync } from "node:fs";
import { relative } from "node:path";
import { HostError } from "../../core/shared.js";
import type { HostCore } from "../../core/feature.js";
import { BotLeadStore } from "../../store/bot-leads.js";
import { taskResults } from "../../store/task-results.js";
import { executionPolicyRevision } from "../../store/execution-policy.js";
import { collaborationContact } from "../../store/responsibility.js";
import { workOrder } from "../../store/work-order.js";
import { isOrderOwnedTask } from "../../store/work-order-identity.js";
import { assertBotsEnabled } from "../botdata/data.js";
import { chatAccess } from "./chat-access.js";
import { botDeliverySource, isBotDelivery } from "../checkout/bot-delivery-state.js";
import { assignmentFingerprint } from "./assignment.js";

export type Origin={kind:"bot";sessionId:string}|{kind:"group";id:string;postId:string;originalId?:string};
export const changed=()=>new HostError("conflict","这次操作的项目、权限、原会话或工作版本已变化，请核对后再试。");
export function roomBinding(ids:string[]) { return assignmentFingerprint([...ids].sort()); }

function directory(path:string) {
  try {
    const s=lstatSync(path,{bigint:true});
    if (s.isDirectory() && !s.isSymbolicLink() && !relative(path,realpathSync.native(path))) return [path,String(s.dev),String(s.ino)];
  } catch { /* Missing or recycled worktrees cannot fall back to the original project. */ }
  throw changed();
}

export function visibleJob(host:HostCore,bot:StudioBot,project:Workspace,origin:Origin,jobId:string) {
  const task=host.requireTask(jobId),{store}=host;
  if (!task.holderBot || task.holderBot.id!==bot.id || task.workspaceId!==project.id || task.archivedAt || task.remote ||
      task.managerTaskId || task.holderSwitch || task.botId || isOrderOwnedTask(store,jobId) || workOrder(store,jobId)) throw changed();
  host.assertPlatformAvailable(jobId);
  if (task.topicId) host.requireLiveTopic(task.topicId);
  const contact=collaborationContact(store,task,origin.kind==="bot"?origin.sessionId:"");
  if (origin.kind==="bot" ? contact.kind!=="bot" || contact.id!==bot.id || contact.sessionId!==origin.sessionId :
      contact.kind!=="group" || contact.id!==origin.id || contact.postId!==origin.originalId) throw changed();
  return {task,contact};
}

// Only a verified original commission may supply a checkout. No path or session id comes from a model.
export function operationScope(host:HostCore,bot:StudioBot,project:Workspace,origin:Origin,jobId?:string,verify?:(task:Task,session:Session)=>string) {
  const {store}=host;
  assertBotsEnabled(store);
  if (host.stopping || !bot.enabled || project.archivedAt || project.builtin || !botCanSeeProject(bot,project)) throw changed();
  const profile=host.requireProfile(bot.profileId);
  if (profile.hidden || profile.unavailable || (origin.kind==="bot" ? profile.runtime==="remote" : !supportsIsolatedReply(profile.runtime))) throw changed();
  const {mode,approval}=chatAccess(store,bot,project.id,profile.runtime,origin.kind==="bot"?origin.sessionId:undefined);
  let cwd=project.path;
  let version:unknown;
  if (jobId) {
    const {task,contact}=visibleJob(host,bot,project,origin,jobId);
    const term=task.lead ? new BotLeadStore(store).currentTerm(jobId) : undefined;
    const latest=taskResults(store,jobId).at(-1);
    const source=term?.sessionId ?? (latest && !latest.reopened && !latest.withdrawn ? latest.sessionId : undefined);
    const mains=store.listSessions({taskId:jobId}).filter(s=>!s.archivedAt && !s.holderRetired && !s.parentId && !s.startedBy &&
      s.kind==="main" && s.runtime!=="remote" && s.writer==="workbench" && s.workspaceId===project.id);
    const session=source ? mains.find(s=>s.id===source) : mains.length===1 ? mains[0] : undefined;
    if (!session || term && term.state!=="active") throw changed();
    cwd=session.cwd??project.path;
    if (verify && relative(verify(task,session),cwd)) throw changed();
    if (isBotDelivery(store,jobId) && botDeliverySource(store,task,session)?.cwd!==cwd) throw changed();
    // A validated managed checkout can have a registered ReFS mount. Use its physical root for every tool.
    if (relative(project.path,cwd)) cwd=realpathSync.native(cwd);
    version=[jobId,task.column,task.holderGeneration,term?.termId,contact,session.id,session.profileId,session.options,latest?.id,latest?.state,latest?.updatedAt];
  }
  const root=directory(cwd);
  const binding=assignmentFingerprint([project.id,project.path,project.name,project.allowedBotIds,root,version,origin,
    bot.id,bot.name,bot.purpose,bot.profileId,bot.model,bot.effort,bot.assignmentPolicy,bot.executionMode,bot.permission,bot.preferences,
    mode,approval,executionPolicyRevision(store)]);
  return {cwd,mode:jobId?"read-only" as const:mode,approval,binding};
}
