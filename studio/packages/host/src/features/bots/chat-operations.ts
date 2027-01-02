import { type StudioBot,type Workspace,type Session,type Task } from "@amo-studio/protocol";
import { botChatSkill,botChatWhoami } from "../../core/bot-chat-skill.js";
import type { FeatureHost } from "../../core/feature.js";
import { HostError } from "../../core/shared.js";
import { jsonAnswer } from "../botdata/conversation.js";
import { assignmentFingerprint } from "./assignment.js";
import { chatWindow } from "./chat-window.js";
import { chatWriteNeedsApproval } from "./chat-access.js";
import { inspectFiles,safeEvidence } from "./group-files.js";
import { inspectGit } from "./group-git.js";
import { projectDirectories } from "./group-directories.js";
import { runRead,planEdit } from "./operation-file.js";
import { runPreview } from "./operation-preview.js";
import { planRun,runScripts } from "./operation-script.js";
import { operationNext,type OperationIntent } from "./operation-intent.js";
import { changed,operationScope,roomBinding,type Origin } from "./operation-scope.js";
import { OperationRecords,type Output,type Receipt } from "./operation-record.js";
import type { BotsFeature } from "./service.js";

type Host=FeatureHost<"attachments">;
type Check=()=>void;
type Caller={native?:boolean;actor:StudioBot;project:Workspace;origin:Origin;jobId?:string;intent:OperationIntent;
  text:string;history:{本人:string;回复:string}[];supplement?:object;canWrite:boolean;
  check:Check;signal:AbortSignal;options?:{model?:string;effort?:string}};
type Apply=(guard:Check,beforeWrite:Check,signal:AbortSignal)=>Promise<Output>;
export type OperationPlan={
  kind:"read"|"edit"|"run";preview?:string;stamp:string;confirmation:boolean;
  validate:Check;
  perform:(source:{messageId:string;sessionId?:string},check:Check,signal?:AbortSignal,beforeWrite?:Check)=>Promise<Receipt>;
};
const stop=(message:string)=>new HostError("conflict",message);
const excerpt=(text:string,limit:number)=>text.length<=limit ? text : text.slice(0,limit-8)+"〔已省略〕";
const visible=(text:string,limit=8000)=>safeEvidence(text)?excerpt(text.replace(/data:image\/[\w.+-]+;base64,[a-z0-9+/=_-]+/gi,"〔内嵌图片已省略〕"),limit):"〔内容包含敏感资料，未展示〕";
type Step=OperationIntent["step"];
type Trace={步骤:number;工具:Step["tool"];摘要:string;详情?:string};

async function lookup(cwd:string,step:Exclude<Step,{tool:"edit"|"run"|"preview"}>,check:Check,signal:AbortSignal) {
  if (step.tool==="read") return runRead(cwd,step,check,signal);
  if (step.tool==="scripts") return runScripts(cwd,step,check,signal);
  if (step.tool==="directories") {
    const list=await projectDirectories(cwd,signal,step.depth??2);
    return {summary:"已查看 "+list.paths.length+" 个目录。"+(list.truncated?"仅列出部分目录。":""),detail:list.paths.join("\n")};
  }
  const query=step.query;
  if (query.kind==="previous") throw stop("请从原对话补读之前的操作记录。");
  const result=query.kind==="git" || query.kind==="diff" ? await inspectGit(cwd,query,check)
    : await inspectFiles(cwd,query.terms,query.kind==="source",check,undefined,signal);
  return {summary:excerpt(result.report,300),detail:[result.report,...result.excerpts??[]].join("\n\n")};
}

// Host owns the tool handles. The model never sees approval tokens, executable commands, session ids or a writable runtime.
export class ChatOperations {
  readonly records:OperationRecords;
  checkout?:(task:Task,session:Session)=>string;
  private readonly stopping=new AbortController();
  constructor(private readonly host:Host,private readonly bots:BotsFeature) {
    this.records=new OperationRecords(host,bots);
  }
  stop() { this.stopping.abort(); }

  async plan(input:Caller):Promise<OperationPlan> {
    const {host,bots}=this;
    const {actor,origin,project,jobId,intent}=input;
    const actorNow=()=>{
      const current=bots.bot(actor.id);
      if (origin.kind!=="bot" || origin.sessionId===current.homeSessionId) return current;
      const session=host.requireSession(origin.sessionId);
      if (session.taskId!==current.taskId || session.archivedAt || session.holderRetired) throw changed();
      return {...current,profileId:session.profileId};
    };
    const scope=(full=true)=>{
      const now=actorNow();
      if (now.profileId!==actor.profileId || jobId && !this.checkout) throw changed();
      return operationScope(host,now,host.requireLiveWorkspace(project.id),origin,jobId,full?this.checkout:undefined);
    };
    const start=scope();
    const audience=origin.kind==="group" ? roomBinding(bots.group(origin.id).memberIds) : undefined;
    const validate=(full=true)=>{
      if (this.stopping.signal.aborted || scope(full).binding!==start.binding ||
          origin.kind==="group" && roomBinding(bots.group(origin.id).memberIds)!==audience) throw changed();
    };
    // Check registered checkout ownership at each tool boundary, not for every byte/asset read.
    const check=()=>{input.signal.throwIfAborted();input.check();validate(false);};
    const mutable=!jobId && input.canWrite && intent.changesAllowed===true && start.mode!=="read-only";
    const trace:Trace[]=[];
    const detail:string[]=[];
    let step=intent.step;
    const ready=(kind:OperationPlan["kind"],apply:Apply,preview?:string):OperationPlan=>{
      const stamp=assignmentFingerprint([origin,actor.id,input.text,intent,start.binding,step,kind,preview]);
      const confirmation=kind!=="read" && chatWriteNeedsApproval(kind,start,intent.confirmFirst);
      return {kind,preview,stamp,confirmation,validate,perform:async(source,guard,cancel,beforeWrite)=>{
        const signal=AbortSignal.any([this.stopping.signal,...(cancel?[cancel]:[])]);
        const live=()=>{signal.throwIfAborted();guard();validate();};
        live();
        const location=origin.kind==="bot" && source.sessionId ? {...origin,sessionId:source.sessionId} : origin;
        const record=this.records.prepare({origin:location,messageId:source.messageId,botId:actor.id,workspaceId:project.id,
          path:project.path,jobId,audience},stamp);
        if (record.previous) return record.previous;
        let attempted=false;
        const reserve=()=>{live();record.reserve();attempted=true;beforeWrite?.();};
        let output:Output;
        const interrupted=new AbortController();
        // After an authorized start, a later conversation is not cancellation. Keep checking scope and explicit stops.
        const timer=kind==="run" ? setInterval(()=>{try {validate();} catch {interrupted.abort();}},1000).unref() : undefined;
        try {
          output=await apply(live,reserve,AbortSignal.any([signal,interrupted.signal]));
        } catch(error) {
          if (!attempted) throw error;
          const message=error instanceof HostError ? error.message : "操作已经开始，但未能核实最终结果。请先核对实际状态。";
          output={summary:message,detail:message};
        } finally {clearInterval(timer);}
        if (!attempted) live();
        else {
          try { validate(); } catch {
            const notice="操作已经启动，权限或工作范围随后发生变化。请先核对项目现状。";
            output={summary:notice,detail:notice};
          }
        }
        const audit=[...detail,output.detail].map(line=>visible(line,16000)).join("\n\n");
        const receipt=record.save({...output,summary:visible(output.summary,1800),detail:excerpt(audit,64000)});
        return receipt;
      }};
    };
    const complete=(result:Output)=>ready("read",async()=>result);
    for (let n=1;n<=6;n++) {
      check();
      if (n>1) validate();
      if (step.tool==="edit" || step.tool==="run") {
        if (!mutable) throw new HostError("read_only","本次仅允许查看。修改已有工作请沿用原任务，不能扩大当前授权。");
        if (step.tool==="run" && start.mode!=="full") throw new HostError("read_only","当前权限不允许在本机运行项目脚本，尚未启动。");
        const plan=step.tool==="edit" ? await planEdit(start.cwd,step,check,input.signal) : await planRun(start.cwd,step,check,input.signal);
        check();
        return ready(step.tool,plan.apply,plan.preview);
      }
      if (step.tool==="preview") {
        const result=await runPreview(start.cwd,step,check,input.signal);
        check();
        validate();
        if (step.html) detail.push("临时样稿，未写入项目\n"+step.html);
        return complete(result);
      }
      const result=await lookup(start.cwd,step,check,input.signal);
      check();
      validate();
      const line:Trace={步骤:n,工具:step.tool,摘要:visible(result.summary,320),详情:visible(result.detail)};
      detail.push("第 "+n+" 步　"+line.摘要+"\n"+line.详情);
      trace.push(line);
      // A native caller receives this tool's evidence and continues in its own transcript.
      if (input.native) return complete({summary:line.摘要,detail:""});
      if (!host.runtime.replyOnly) throw stop("当前模型不能继续这次操作，未创建任务。");
      const answer=await host.runtime.replyOnly({
        profileId:actor.profileId,options:input.options??{model:actor.model??undefined,effort:actor.effort??undefined},
        cwd:host.commonWorkspace().path,signal:input.signal,
        instructions:[botChatWhoami(actor,{入口:origin.kind==="bot"?"私聊":"项目群",项目:project.name,对话对象:"本机本人",
          本轮能力:"按工具回执继续办理",位置:jobId?"原任务工作目录":"当前项目",权限:start.mode,
          可申请修改:mutable,可申请脚本:mutable && start.mode==="full",剩余步骤:6-n}),botChatSkill(),botChatSkill("operations")].join("\n\n"),
        text:chatWindow({办理中:true,本人:input.text,项目:project.name,要求摘要:intent.request,
          上下文:input.history,本轮补读:input.supplement,工具回执:trace}),
      });
      check();
      const next=operationNext.safeParse(jsonAnswer(answer));
      if (!next.success) return complete({summary:line.摘要+" 其余步骤尚未确认。",detail:"未收到可用的下一步，已停止。"});
      if (next.data.action==="finish") return complete({summary:next.data.reply,detail:""});
      step=next.data.step;
    }
    return complete({summary:"已完成本轮查询，仍有操作尚未执行。",detail:"已保留本次查到的依据。"});
  }
}
