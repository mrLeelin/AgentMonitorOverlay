import { statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { acceptsBotMessages, botCanSeeProject, isCommon, sessionExecutionMode, splitFileRefItems, supportsIsolatedReply, type BotMentionDecision, type BotRecipient, type Id, type StudioBot } from "@amo-studio/protocol";
import { z } from "zod";
import { botChatSkill, botChatWhoami } from "../../core/bot-chat-skill.js";
import type { FeatureHost } from "../../core/feature.js";
import { HostError, boundedText, isRemoteCopy } from "../../core/shared.js";
import { personalChatContact } from "../../store/responsibility.js";
import { assertBotsEnabled, isBotTask } from "../botdata/data.js";
import { jsonAnswer } from "../botdata/conversation.js";
import { assignmentFingerprint, validateMaterials } from "./assignment.js";
import { personalRounds } from "./home-conversation.js";

const decision = z.union([
  z.object({action:z.enum(["message","preview"])}).strict(),
  z.object({action:z.literal("clarify"),question:z.string().trim().min(1).max(1000)}).strict(),
]);

type Clarification = {
  source: string; scope: string; expires: number; last: string;
  turns: { 本人: string; 追问: string }[];
};

// The editor sends the complete draft. Recipient and file reference blocks may follow the user's addition.
function addedText(previous: string, current: string) {
  if (current.length <= previous.length) return;
  let start = 0;
  while (start < previous.length && current[start] === previous[start]) start++;
  const end = start + current.length - previous.length;
  if (previous.slice(start) === current.slice(end)) return current.slice(start, end);
}

export function mentionImages(raw:unknown):Id[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length>10 || new Set(raw).size!==raw.length || raw.some(id=>typeof id!=="string" || !id.trim()))
    throw new HostError("bad_request","请核对附件，单条消息最多可发 10 张图片。");
  return [...raw];
}

/** Only the current conversation's model can see its history. This call has no tools and never sends a letter. */
export class MentionResolver {
  private readonly pending=new Set<AbortController>();
  private readonly clarifications=new Map<Id,Clarification>();
  constructor(private host:FeatureHost<"attachments">, private bot:(id:Id)=>StudioBot) {}

  stop() { for (const call of this.pending) call.abort(); this.clarifications.clear(); }

  async resolve(raw:Record<string,unknown>,recipients:BotRecipient[]):Promise<BotMentionDecision> {
    const host=this.host;
    const id=boundedText(raw.id,"发送编号",100);
    if (typeof raw.delegated!=="boolean" || (raw.sourceSessionId===undefined)===(raw.sourceBotId===undefined))
      throw new HostError("bad_request","请从原会话选择收件人和投递方式。");
    const delegated=raw.delegated;
    const draftId=raw.draftId===undefined ? undefined : boundedText(raw.draftId,"联系草稿编号",100);
    const source=assignmentFingerprint([raw.sourceSessionId,raw.sourceBotId,draftId,recipients,delegated]);
    const clarificationId=raw.clarificationId===undefined ? undefined : boundedText(raw.clarificationId,"追问编号",100);
    for (const [key,entry] of this.clarifications) if (entry.expires<=Date.now()) this.clarifications.delete(key);
    const previous=clarificationId ? this.clarifications.get(clarificationId) : undefined;
    if (clarificationId && (!previous || previous.source!==source)) return { action:"expired" };
    if (raw.dismiss===true) {
      if (clarificationId) this.clarifications.delete(clarificationId);
      return { action:"dismissed" };
    }
    const text=boundedText(raw.text,"消息",20_000), attachments=mentionImages(raw.attachments);
    const body=splitFileRefItems(text);
    const addition=previous && addedText(previous.last,body.text);
    if (previous && previous.last!==body.text && addition===undefined) return { action:"expired" };
    const changed=new HostError("conflict","会话、材料或收件人已变化，请核对后重试。草稿已保留。");
    const snapshot=()=>{
      assertBotsEnabled(host.store);
      const session=raw.sourceSessionId===undefined ? undefined : host.requireSession(boundedText(raw.sourceSessionId,"发起会话",200));
      const owner=session ? personalChatContact(host.store,session.id)?.id : boundedText(raw.sourceBotId,"发起机器人",200);
      const actor=owner ? this.bot(owner) : undefined;
      if (session && (session.archivedAt || session.holderRetired || session.kind==="sub" || session.writer!=="workbench" || isRemoteCopy(session) ||
          isBotTask(host.store,session.taskId) && !actor || delegated && !!actor) ||
          actor && !actor.enabled || !session && (!actor || delegated)) throw changed;
      const task=session?.taskId ? host.requireTask(session.taskId) : undefined;
      if (task?.archivedAt || task?.remote) throw changed;
      const workspaceId=session?.workspaceId ?? actor?.workspaceId;
      const project=workspaceId ? host.requireLiveWorkspace(workspaceId) : host.commonWorkspace();
      if (actor && !isCommon(project) && !botCanSeeProject(actor,project)) throw changed;
      const profile=host.requireProfile(session ? session.profileId : actor!.profileId);
      if (profile.hidden || profile.unavailable || !supportsIsolatedReply(profile.runtime))
        throw new HostError("conflict","当前会话的模型暂时不能核对这条消息，草稿已保留。");
      const options=session ? {model:session.options.model,effort:session.options.effort} : {model:actor!.model??undefined,effort:actor!.effort??undefined};
      const images=host.attachments.messageImages(attachments);
      const files=validateMaterials(project,{text,attachments},profile,options.model,i=>images.some(a=>a.id===i && a.mime.startsWith("image/")));
      const stamps=images.map(image=>{const stat=statSync(image.path); return [image.id,stat.size,stat.mtimeMs,stat.ino];});
      const targets=recipients.map(({botId,destination})=>{
        const who=this.bot(botId);
        const target=typeof destination==="string" ? undefined : host.requireSession(destination.sessionId);
        if (!acceptsBotMessages(who) || actor?.id===who.id || session?.taskId && session.taskId===who.taskId ||
            target && (!who.taskId || target.taskId!==who.taskId || target.archivedAt || target.holderRetired || isRemoteCopy(target) || target.kind!=="main") ||
            (files.length || images.length) && !isCommon(project) && !botCanSeeProject(who,project)) throw changed;
        return {id:who.id,name:who.name,purpose:who.purpose,destination,profile:who.profileId,model:who.model,home:destination==="home"?who.homeSessionId:undefined};
      });
      const history=session ? personalRounds(host.store,actor,{sessionId:session.id,operationId:id,text},[project]) : [];
      const latest=session && host.store.db.prepare("SELECT id,seq FROM items WHERE session_id=? AND type IN ('user','turn','handoff','compaction') ORDER BY seq DESC LIMIT 1").get(session.id);
      const identity=botChatWhoami(actor ?? {id:session!.id,name:"本会话助手",purpose:task?.title || "协助本人处理当前会话的请求"},
        {入口:"带材料联系已选成员",项目:project.name,转交:delegated,权限:session ? sessionExecutionMode(session.options) : actor?.executionMode??actor?.permission,当前步骤:"只判断本轮意图，尚未发信"});
      const scope=assignmentFingerprint([source,actor?.profileId,profile.id,profile.runtime,profile.provider,profile.model,options,project.id,project.path,
        identity,targets,body.refs,files,stamps]);
      const input=JSON.stringify({带材料联系已选成员:true,text,收件人:targets.map(({name,purpose,destination})=>({name,purpose,投递:typeof destination==="string" ? destination : "指定聊天"})),
        最近对话:history.map(({question,answer})=>({question,answer})),图片数:attachments.length,文件数:body.refs.length,
        本轮澄清:previous?.turns,本人补充:addition});
      const stamp=assignmentFingerprint([scope,input,latest]);
      return {profileId:profile.id,options,images,identity,input,stamp,scope};
    };
    const before=snapshot();
    if (previous && previous.scope!==before.scope) return {action:"expired"};
    if (previous && clarificationId && previous.last===body.text)
      return {action:"clarify",question:previous.turns.at(-1)!.追问,clarificationId};
    const unavailable=new HostError("conflict","暂时无法确认如何处理这条消息，草稿已保留，请重试。");
    if (!host.runtime.replyOnly || host.stopping) throw unavailable;
    const control=new AbortController();
    this.pending.add(control);
    try {
      const result=await host.runtime.replyOnly({profileId:before.profileId,options:before.options,cwd:host.commonWorkspace().path,
        instructions:[before.identity,botChatSkill(),botChatSkill("recipients")].join("\n\n"),text:before.input,images:before.images,
        signal:AbortSignal.any([control.signal,AbortSignal.timeout(120000)])}).catch(()=>{throw unavailable;});
      if (control.signal.aborted || host.stopping || before.stamp!==snapshot().stamp ||
          clarificationId && this.clarifications.get(clarificationId)!==previous) throw changed;
      const choice=decision.safeParse(jsonAnswer(result));
      if (!choice.success) throw unavailable;
      if (clarificationId) this.clarifications.delete(clarificationId);
      if (choice.data.action==="clarify") {
        const key=randomUUID();
        const turns=[...previous?.turns??[],{本人:addition??body.text,追问:choice.data.question}];
        if (this.clarifications.size>=128) this.clarifications.delete(this.clarifications.keys().next().value!);
        this.clarifications.set(key,{source,scope:before.scope,expires:Date.now()+30*60_000,last:body.text,turns});
        return {...choice.data,clarificationId:key};
      }
      return choice.data;
    } finally { this.pending.delete(control); }
  }
}
