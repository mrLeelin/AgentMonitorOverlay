import { botCanSeeProject, executionRule, type BotGroup, type DirectGroupInvite, type GroupPolicy, type GroupProject, type GroupScope, type StudioBot } from "@amo-studio/protocol";
import { z } from "zod";
import type { HostCore } from "../../core/feature.js";
import { HostError } from "../../core/shared.js";
import type { BotsFeature } from "./service.js";
import { readExecutionPolicy } from "../../store/execution-policy.js";
import { assertBotsEnabled } from "../botdata/data.js";

const id=z.string().regex(/^[\w-]{1,200}$/u);
const policySchema=z.object({mode:z.enum(["review","plan","direct"]), workspaceId:id.optional()}).strict();
const invitedIds = z.array(id).min(1).max(6);
const scopeSchema=z.object({
  workspaceId:id.optional(),
  invite:z.union([
    z.object({postId:id,groupId:id.optional(),botIds:invitedIds}).strict(),
    z.object({direct:z.literal(true),botIds:invitedIds,teams:z.array(z.object({id,name:z.string().min(1).max(40),botIds:invitedIds}).strict()).max(6)}).strict(),
  ]).optional(),
  batch:z.object({id:z.string().uuid(),index:z.number().int().min(0),count:z.number().int().min(2).max(6)}).strict().optional(),
}).strict();

export function groupProjects(host: Pick<HostCore,"store">): GroupProject[] {
  assertBotsEnabled(host.store);
  const policy = readExecutionPolicy(host.store);
  return host.store.listWorkspaces().filter(p => !p.builtin && !p.archivedAt)
    .map(p => ({id:p.id, name:p.name, permission:policy.ownerBased ? undefined : executionRule(policy,p)?.mode, allowedBotIds:p.allowedBotIds}));
}

export function parseGroupPolicy(host:HostCore, input:unknown): GroupPolicy {
  const parsed=policySchema.safeParse(input);
  if(!parsed.success) throw new HostError("bad_request","群工作方式无效。");
  if(parsed.data.workspaceId && host.requireLiveWorkspace(parsed.data.workspaceId).builtin) throw new HostError("bad_request","请选择实际项目。");
  return parsed.data;
}

export function checkInvitedTeams(bots: Pick<BotsFeature,"group">, group: BotGroup, invite: DirectGroupInvite) {
  for (const picked of invite.teams) {
    const team = bots.group(picked.id);
    if (team.id === group.id || team.name !== picked.name || team.memberIds.length !== picked.botIds.length ||
        !team.memberIds.every(id => picked.botIds.includes(id) && invite.botIds.includes(id)))
      throw new HostError("conflict", "受邀团队成员已变化，请重新选择团队。");
  }
}

export function groupScope(host:HostCore, bots:Pick<BotsFeature,"group"|"workSource">, group:BotGroup, raw:unknown, targets:string[], text:string):GroupScope|undefined {
  if(!group.policy && raw === undefined) return;
  const parsed=scopeSchema.safeParse(raw ?? {workspaceId:group.policy?.workspaceId});
  if(!parsed.success) throw new HostError("bad_request","本次项目或邀请信息无效。");
  const {workspaceId,invite,batch}=parsed.data;
  if(!group.policy && (!invite || !("direct" in invite) || workspaceId)) throw new HostError("conflict","本群没有启用项目协作，请刷新后重试。");
  if(batch&&(!workspaceId||invite||batch.index>=batch.count))throw new HostError("bad_request","跨项目消息分组无效。");
  if(workspaceId && host.requireLiveWorkspace(workspaceId).builtin) throw new HostError("bad_request","请选择实际项目。");
  if(invite && "direct" in invite) {
    if (targets.length !== invite.botIds.length || !targets.every(id => invite.botIds.includes(id)))
      throw new HostError("conflict","受邀成员不一致，请重新选择。");
    checkInvitedTeams(bots, group, invite);
  } else if(invite){
    const source=bots.workSource(group.id,invite.postId);
    if(source.scope?.references?.length) throw new HostError("conflict","原讨论引用的旧资料已失效，请根据当前项目重新讨论。");
    if(!source.scope || source.scope.invite || source.scope.workspaceId!==workspaceId || source.author || text.length>1200 ||
      targets.length!==invite.botIds.length || !targets.every(t=>invite.botIds.includes(t)))
      throw new HostError("conflict","请核对原消息、邀请成员和项目。分享摘要限 1200 字。");
    if(invite.groupId && (invite.groupId===group.id || !targets.every(t=>bots.group(invite.groupId!).memberIds.includes(t))))
      throw new HostError("conflict","受邀团队成员已变化。");
  }
  return {workspaceId,invite,batch};
}

export function scopedProject(host:HostCore, scope:GroupScope|undefined, members:StudioBot[]): string {
  if(!scope) return "";
  const project=scope.workspaceId ? host.requireLiveWorkspace(scope.workspaceId):undefined;
  if(project && members.some(b=>!botCanSeeProject(b,project))) throw new HostError("read_only","有成员无权访问此项目，请调整参与成员。");
  if(scope.invite?.direct) return "仅就本条消息及随附图片给出意见。不得要求更多权限或引用其他项目。";
  if(scope.invite) return "仅就本次分享的摘要给出意见。不得要求更多权限或引用其他项目。";
  return project ? "本次项目 "+project.name : "通用讨论，未关联项目。";
}
