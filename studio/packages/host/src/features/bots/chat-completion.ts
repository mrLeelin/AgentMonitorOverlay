import { botCanSeeProject, completedGroupRound, hasFormalReview, recordedFileEdits, sessionExecutionMode, splitAnnotationRefs, splitFileRefItems, splitRoleUpdate, supportsIsolatedReply, type BotGroupPost, type Session, type SessionItem, type Task } from "@amo-studio/protocol";
import { z } from "zod";
import { botChatSkill, botChatWhoami } from "../../core/bot-chat-skill.js";
import type { FeatureHost } from "../../core/feature.js";
import { DISABLED_FEATURES_KEY, HostError, textPreview } from "../../core/shared.js";
import { BotLeadStore } from "../../store/bot-leads.js";
import { executionPolicyRevision, isTaskEffectivelyReadOnly } from "../../store/execution-policy.js";
import { collaborationContact } from "../../store/responsibility.js";
import type { Store } from "../../store/store.js";
import { botsEnabled } from "../botdata/data.js";
import { jsonAnswer } from "../botdata/conversation.js";
import { redactedTaskText } from "../botdata/task-brief.js";
import { safeBotMaterial, visibleText } from "./memory.js";
import { pendingRequests } from "../../store/pending-requests.js";
import { finalReply } from "../sessions/reports.js";
import { assignmentFingerprint } from "./assignment.js";
import { completionMessageId, completionPrefix } from "./commission-reply.js";
export { completionPrefix } from "./commission-reply.js";
import { personalInput } from "./home-conversation.js";
import type { BotsFeature } from "./service.js";

const decision=z.object({action:z.enum(["continue","report","wait"])}).strict();
type Turn=Extract<SessionItem,{type:"turn"}>;
type Exchange={本人:string;回复?:string;记录?:string;附图数?:number};
type Context={source:string;stamp:string;later:Exchange[]};
type Sent={id:string;turn:string;action:"continue"|"report";answer:string};
type Watch={operation:string;opening:string;scope:string;sent:Sent[];proof:Set<string>;remaining:number;sessionId?:string};
// Match the per-commission collaboration ceiling. Revalidation spends the same budget as the first check.
const maxAssessments=12;

// Never drop a correction from the middle of a discussion to make the context fit.
function context(source: unknown, later:Exchange[], ids:string[]):Context|undefined {
  if (later.some(row=>!row.本人) || JSON.stringify(later).length>24000) return;
  return {source:assignmentFingerprint(source),stamp:assignmentFingerprint([ids,later]),later};
}

function personText(text:string) {
  const user=splitAnnotationRefs(splitFileRefItems(splitRoleUpdate(text).text).text).text;
  return redactedTaskText(safeBotMaterial(user));
}

// A later exchange can qualify or withdraw the original commission, never grant new access.
export function currentGroupCommission(posts:BotGroupPost[], sourceId:string, workspaceId:string, defaultWorkspaceId:string|null) {
  const roots=posts.filter(p=>!p.rootPostId && !p.author);
  const index=roots.findIndex(p=>p.id===sourceId);
  if (index<0) return;
  const later:Exchange[]=[], ids:string[]=[];
  let prior=sourceId;
  for (const post of roots.slice(0,index+1).reverse()) {
    const c=post.coordination;
    if (post.scope?.workspaceId!==workspaceId || post.scope.invite || post.scope.revoked || post.scope.batch ||
        post.scope.references?.length || post.discussion) return;
    if (post.acknowledgement && post.id!==sourceId && !c) {
      ids.push(post.id);
      later.push({本人:personText(post.text),记录:"群消息"});
      continue;
    }
    if (!c || c.stage!=="input" || c.rootId!==post.id || !c.organized || c.rule!=="direct" || c.stopped || c.issue ||
        c.defaultWorkspaceId!==defaultWorkspaceId) return;
    if (post.id===sourceId) {
      if (c.resolution!=="dispatch") return;
      continue;
    }
    if (c.priorId!==prior || c.resolution==="withdrawn" && (!c.progressRootId || c.progressRootId===sourceId) ||
        (c.resolution==="append" || c.resolution==="revision") && c.progressRootId===sourceId) return;
    const round=completedGroupRound(posts,post,workspaceId);
    if (!round) return;
    ids.push(post.id,round.source.replyId!);
    // Keep file inspections and other tasks' results inside their own scope.
    const reply=!c.resolution || c.clarification ? completionText(round.answer) : undefined;
    later.push({本人:personText(round.question),回复:reply,记录:c.resolution,附图数:post.images?.length});
    prior=post.id;
  }
  const origin=roots[index]!;
  return context([origin.id,origin.text,origin.scope,origin.targetIds,origin.coordination],later,ids);
}

function privateContext(store:Store,task:Task,sessionId:string,botId:string) {
  const origin=store.getItem("bot-assignment:"+task.id);
  const chat=store.getSession(sessionId);
  if (origin?.type!=="notice" || origin.sessionId!==sessionId || !chat || chat.archivedAt) return;
  const rows=store.db.prepare(`SELECT id FROM items WHERE session_id=? AND seq>? AND
    (type IN ('user','turn','handoff','compaction') OR type='notice' AND (id LIKE 'bot-assignment:%' OR id LIKE 'bot-dialogue:%'))
    ORDER BY seq LIMIT 49`).all(sessionId,origin.seq);
  if (rows.length>48) return;
  const later:Exchange[]=[], ids=rows.map(r=>String(r.id));
  for (let i=0;i<ids.length;i++) {
    const item=store.getItem(ids[i]!);
    if (item?.type==="notice") {
      const c=item.botConversation;
      if (c) {
        if (c.botId!==botId || c.workspaceId && c.workspaceId!==task.workspaceId ||
            (c.kind==="append" || c.kind==="revision") && c.taskId===task.id) return;
        later.push({本人:personText(item.message),记录:c.kind,
          回复:c.kind==="answer" ? completionText(c.reply) : c.kind==="clarify" ? completionText(c.question) : undefined,
          附图数:c.kind==="answer" || c.kind==="clarify" ? c.attachments?.length : undefined});
      } else {
        const other=item.id.startsWith("bot-assignment:") && store.getTask(item.id.slice("bot-assignment:".length));
        if (!other || other.archivedAt || other.remote || other.workspaceId!==task.workspaceId || other.holderBot?.id!==botId) return;
        const contact=collaborationContact(store,other,sessionId);
        if (contact.kind!=="bot" || contact.id!==botId || contact.sessionId!==sessionId) return;
        later.push({本人:personText(item.message),记录:"另行交办"});
      }
      continue;
    }
    if (!ids[i+1] || chat.workspaceId!==task.workspaceId && !store.getWorkspace(chat.workspaceId)?.builtin) return;
    // Claude starts its turn before recording the input. Other runtimes normally record it first.
    const adjacent=store.getItem(ids[++i]!);
    const [turn,user]=item?.type==="turn" ? [item,adjacent] : [adjacent,item];
    if (!personalInput(user) || turn?.type!=="turn" || turn.state!=="completed" ||
        turn.messagePurpose && turn.messagePurpose!=="work" || user.raw?.turnId && user.raw.turnId!==turn.turnId) return;
    const reply=finalReply(store,turn);
    if (!reply || reply.seq<=user.seq) return;
    later.push({本人:personText(user.text),回复:completionText(reply.markdown),附图数:user.images?.length});
  }
  return context([origin.id,origin.message,chat.id,chat.profileId,chat.runtime,chat.runtimeRef],later,ids);
}

// Redact the whole passage before clipping. The end often contains the actual blocker or remaining step.
function completionText(value:string) {
  // The original job may quote the person's agreed scope. Keep the quote marks and its attribution.
  const text=redactedTaskText(safeBotMaterial(value));
  if (text.length<=1800) return text;
  return textPreview(text,890)+"\n（中间已省略）\n"+text.slice(-890).replace(/^[\uDC00-\uDFFF]/u,"");
}

function toolFacts(store:Store,turn:Turn) {
  const records=store.findItems(turn.sessionId,"tool",{"raw.turnId":turn.turnId},{afterSeq:turn.seq,newest:true,limit:13});
  // Only the digest stays in the Host. A repeat of the same operation isn't new evidence just because it has a new id.
  const proof=records.flatMap(t=>t.type==="tool" && t.status==="completed" && (t.exitCode==null || t.exitCode===0) ?
    [assignmentFingerprint([t.kind,t.name,t.input??t.summary,recordedFileEdits(t),t.images?.length])] : []);
  const tools=records.slice(0,12).reverse().flatMap(t=>t.type==="tool" ? [{
    类型:t.kind??"other",状态:t.status,退出码:t.exitCode??undefined,已记录文件变更:recordedFileEdits(t).length,图片数:t.images?.length??0,
  }] : []);
  return {proof,tools,truncated:records.length>12,stamp:assignmentFingerprint([proof,tools,records.map(t=>t.id)])};
}

const finished=(status:Session["status"]|undefined)=>status==="idle" || status==="completed";

// Watches live only for the current Host. A new turn must contain fresh evidence to earn another follow-up.
export class ChatCompletion {
  private readonly watches=new Map<string,Watch>();
  private readonly sending=new Map<string,()=>boolean>();
  private readonly stopping=new AbortController();
  constructor(private readonly host:FeatureHost<"sessions"|"tasks">,private readonly bots:BotsFeature) {}

  stop() {
    this.stopping.abort();
    this.watches.clear();
    this.sending.clear();
  }

  async assess(session:Session,answer:string,signal:AbortSignal,later:Exchange[]=[],sent:Sent[]=[]) {
    if (!this.host.runtime.replyOnly) return "wait" as const;
    const task=session.taskId && this.host.store.getTask(session.taskId);
    if (!task || !task.holderBot) return "wait" as const;
    const bot=this.bots.bot(task.holderBot.id);
    const [turn]=this.host.store.findItems(session.id,"turn",{},{newest:true,limit:1});
    const [first]=this.host.store.findItems(session.id,"user",{},{limit:1});
    const reply=completionText(answer);
    if (!reply || turn?.type!=="turn" || turn.state!=="completed" || first?.type!=="user") return "wait" as const;
    const {tools,truncated}=toolFacts(this.host.store,turn);
    const instructions=[botChatWhoami({id:bot.id,name:visibleText(bot.name),purpose:completionText(bot.purpose)},
      {入口:"交付前自查",项目:visibleText(this.host.store.getWorkspace(task.workspaceId)?.name??""),
      当前任务:completionText(task.title),进展:task.column,职责:task.lead?"带队验收":"执行",权限:sessionExecutionMode(session.options)}),
      botChatSkill(),botChatSkill("finish")].join("\n\n");
    const result=await this.host.runtime.replyOnly({cwd:this.host.commonWorkspace().path,profileId:session.profileId,
      options:{model:session.options.model,effort:session.options.effort},instructions,signal,
      text:JSON.stringify({收尾核对:true,原委托:personText(first.text),任务说明:task.description ? completionText(task.description) : undefined,
        原聊天后续对话:later,此前跟进:sent.slice(-4).map(row=>({操作:row.action,当时回复:row.answer})),
        执行人回复:reply,本轮工具记录:tools,工具记录已截断:truncated})});
    const choice=decision.safeParse(jsonAnswer(result));
    return choice.success ? choice.data.action : "wait" as const;
  }

  validate(item:SessionItem) {
    if (item.type!=="user" || !item.id.startsWith(completionPrefix) || !item.delivery || item.delivery==="expired") return;
    try { if (this.sending.get(item.id)?.()) return; } catch { /* Missing source or permissions. */ }
    this.sending.delete(item.id);
    const reason="原任务已变化，未自动续办。";
    this.host.sessions.inbox.expire(item.id,reason);
    throw new HostError("conflict",reason);
  }

  settled(item:SessionItem) {
    if (item.type==="user" && item.id.startsWith(completionPrefix) && (!item.delivery || item.delivery==="expired" || item.delivery==="unsent")) this.sending.delete(item.id);
  }

  private scope(taskId:string,operation:string) {
    const {store}=this.host;
    const task=store.getTask(taskId);
    if (!task?.holderBot || task.archivedAt || task.remote || task.managerTaskId || task.holderSwitch || !hasFormalReview(task) ||
        !botsEnabled(store) || this.host.stopping || this.host.platformUnavailable(task.id) || isTaskEffectivelyReadOnly(store,task.id) ||
        task.topicId && store.getTopic(task.topicId)?.archivedAt || this.host.tasks.latestDelivery(task.id)) return;
    const contact=collaborationContact(store,task,"");
    const bot=this.bots.bot(task.holderBot.id);
    const ws=store.getWorkspace(task.workspaceId);
    if (!bot.enabled || !ws || ws.archivedAt || !botCanSeeProject(bot,ws) || bot.preferences?.autonomousWork===false) return;
    const profile=this.host.requireProfile(bot.profileId);
    if (profile.hidden || profile.unavailable || !supportsIsolatedReply(profile.runtime)) return;
    let team:unknown,view:Context|undefined;
    if (contact.kind==="group") {
      const group=this.bots.group(contact.id);
      team=[group.ownerId,group.memberIds,group.policy];
      if (!contact.postId || group.policy?.mode!=="direct" || JSON.parse(store.getKv(DISABLED_FEATURES_KEY)?.value??"[]").includes("botGroupWork") ||
          !this.bots.groupRoster(group).some(b=>b.id===bot.id) || bot.preferences?.allowPeerCollaboration===false || bot.preferences?.allowGroupAsk===false) return;
      view=currentGroupCommission(this.bots.posts(group.id),contact.postId,ws.id,group.policy.workspaceId??null);
    } else if (contact.kind==="bot" && contact.id===bot.id && contact.sessionId &&
        this.bots.work.currentCommission(bot.id,taskId,contact.sessionId,operation)) {
      view=privateContext(store,task,contact.sessionId,bot.id);
    }
    if (!view) return;
    const binding=assignmentFingerprint([view.source,task.id,task.title,task.description,task.holderGeneration,task.holderBot.id,task.topicId,task.lead,contact,team,ws.id,ws.path,ws.allowedBotIds,
      bot.profileId,profile.runtime,bot.model,bot.effort,bot.permission,bot.assignmentPolicy,bot.executionMode,executionPolicyRevision(store)]);
    return {binding,stamp:view.stamp,later:view.later};
  }

  watch(taskId:string,operation:string,firstMessage:string) {
    try {
      const scope=this.scope(taskId,operation);
      if (!scope || this.stopping.signal.aborted) return;
      if (this.watches.size>=128) this.watches.delete(this.watches.keys().next().value!);
      this.watches.set(taskId,{operation,scope:scope.binding,opening:assignmentFingerprint(firstMessage),sent:[],proof:new Set(),remaining:maxAssessments});
      for (const session of this.host.store.listSessions({taskId})) this.changed(session);
    } catch { /* A best-effort check can never turn an existing card into a failed dispatch. */ }
  }

  changed(session:Session) {
    const taskId=session.taskId;
    if (!taskId || !this.watches.has(taskId) || session.kind!=="main" || session.parentId || session.status==="running") return;
    const [turn]=this.host.store.findItems(session.id,"turn",{},{newest:true,limit:1});
    if (!turn || turn.type!=="turn" || turn.state==="running") return;
    const watch=this.watches.get(taskId)!;
    if (watch.sent.at(-1)?.turn===turn.id) return;
    this.watches.delete(taskId);
    if (!finished(session.status) || turn.state!=="completed" || turn.messagePurpose && turn.messagePurpose!=="work" ||
        watch.sessionId && watch.sessionId!==session.id) return;
    void this.host.trackWorkflow(async()=>{
      const {store}=this.host;
      const reply=finalReply(store,turn);
      if (!reply || !supportsIsolatedReply(session.runtime)) return;
      const facts=toolFacts(store,turn);
      if (watch.sent.length && !facts.proof.some(p=>!watch.proof.has(p))) return;
      const messageId=completionMessageId(taskId,session.id,turn.id,!watch.sent.length);
      const pauseVersion=this.host.sessions.inbox.pauseVersion(session.id);
      const same=(sending=false)=>{
        const live=store.getSession(session.id);
        const task=store.getTask(taskId);
        const current=store.getItem(turn.id);
        if (current?.type!=="turn" || current.state!=="completed" || current.turnId!==turn.turnId ||
            current.sessionId!==session.id || current.messagePurpose!==turn.messagePurpose) return;
        const answer=finalReply(store,current);
        if (!answer || answer.id!==reply.id || answer.markdown!==reply.markdown ||
            store.pendingOrLaterTool(session.id,current.turnId,current.seq,answer.seq) || toolFacts(store,current).stamp!==facts.stamp) return;
        if (!task || task.column!=="doing" || !live || live.archivedAt || live.holderRetired || live.writer!=="workbench" ||
            !task.lead && sessionExecutionMode(live.options)==="read-only" || live.cwd!==session.cwd ||
            assignmentFingerprint(live.options)!==assignmentFingerprint(session.options) ||
            live.taskId!==taskId || live.workspaceId!==task.workspaceId || live.profileId!==session.profileId || live.runtimeRef!==session.runtimeRef ||
            live.runtime!==session.runtime || this.host.requireProfile(live.profileId).runtime!==live.runtime ||
            // A paused, blocked or exhausted native Goal must never be resumed by an ordinary follow-up.
            live.goal && live.goal.status!=="complete" || this.host.sessions.inbox.isPaused(session.id) || this.host.sessions.inbox.pauseVersion(session.id)!==pauseVersion ||
            store.listTasks().some(t=>t.managerTaskId===taskId && !t.archivedAt) ||
            store.listSessions({taskId}).some(s=>s.id!==session.id && !s.archivedAt) ||
            pendingRequests(store,[live],store.listDecisions({state:"open"})).size) return;
        // Only the original opening and this watch's own receipts can precede the next nudge.
        // A separate human input in the worker's session already has its own turn.
        const expected=watch.sent.length+1;
        const [first,...rest]=store.findItems(live.id,"user",{},{limit:expected+2});
        if (first?.type!=="user" || first.delivery || first.queueCancelled || rest.length!==watch.sent.length+Number(sending) ||
            rest.some((r,i)=>r.type!=="user" || r.queueCancelled || (i<watch.sent.length ? !!r.delivery || r.id!==watch.sent[i]!.id : r.id!==messageId))) return;
        const turns=store.findItems(live.id,"turn",{},{limit:expected+2});
        // API direct validates again after it has staged the new turn, before the first HTTP request.
        if (sending && turns.length===expected+1) {
          const starting=turns.pop()!;
          if (starting.type!=="turn" || starting.state!=="running" || starting.seq<=rest.at(-1)!.seq ||
              starting.messagePurpose && starting.messagePurpose!=="work") return;
        }
        if (turns.length!==expected || turns.some((r,i)=>r.type!=="turn" || r.state!=="completed" || r.id!==(watch.sent[i]?.turn??turn.id))) return;
        if (task.lead ? new BotLeadStore(store).operation(watch.operation)?.delivery?.messageId!==first.id :
          assignmentFingerprint(splitRoleUpdate(first.text).text)!==watch.opening) return;
        const view=this.scope(taskId,watch.operation);
        return view?.binding===watch.scope ? view : undefined;
      };
      const signal=AbortSignal.any([this.stopping.signal,AbortSignal.timeout(30000)]);
      let view=same();
      if (!view) return;
      let next:"continue"|"report"|"wait";
      const assessed=new Set<string>();
      for (;;) {
        if (!watch.remaining || assessed.has(view.stamp)) return;
        assessed.add(view.stamp);
        watch.remaining--;
        next=await this.assess(session,reply.markdown,signal,view.later,watch.sent);
        if (signal.aborted || !finished(store.getSession(session.id)?.status)) return;
        const fresh=same();
        if (!fresh) return;
        if (view.stamp===fresh.stamp) break;
        // The previous answer no longer covers the conversation. Reassess the new context without dispatching it.
        view=fresh;
      }
      if (next==="wait") return;
      const text=(next==="report" ? "请核对刚才的结果和证据，只补齐正式交付，不重复执行已完成的工作。" :
        "上轮停在了计划或已有进展。请接着完成本人已经交办且授权的工作，核对实际结果。")+
        "保持原范围、权限和限制。先核对最新指示，不重试结果不明的操作，不提交 Git、不推送或发布。已完成才用 task_submit_result 提交证据。已停止、缺授权或有阻塞时说明情况。确需本人决定时，使用本轮可用的原生提问或 decision_request 提交问题并等待。";
      if (store.getItem(messageId) || !this.host.sessions.inbox.canAutoDispatch(session.id)) return;
      if (this.sending.size>=128) return;
      const stamp=view.stamp;
      this.sending.set(messageId,()=>same(true)?.stamp===stamp);
      try {
        await this.host.sessions.inbox.put(session.id,text,undefined,messageId,{purpose:"work",afterTurn:true});
      } finally {
        const pending=store.getItem(messageId);
        if (pending?.type!=="user" || !pending.delivery || pending.delivery==="expired" || pending.delivery==="unsent") this.sending.delete(messageId);
      }
      const row=store.getItem(messageId);
      if (!watch.remaining || this.stopping.signal.aborted || row?.type!=="user" || row.sessionId!==session.id || row.queueCancelled ||
          row.delivery==="expired" || row.delivery==="unsent") return;
      const sent=[...watch.sent,{id:messageId,turn:turn.id,action:next,answer:completionText(reply.markdown)}];
      this.watches.set(taskId,{...watch,sent,sessionId:session.id,proof:new Set([...watch.proof,...facts.proof])});
      const latest=store.getSession(session.id);
      if (latest) this.changed(latest);
    }).catch(()=>{ /* Keep the worker's original reply visible. Never retry an uncertain turn. */ });
  }
}
