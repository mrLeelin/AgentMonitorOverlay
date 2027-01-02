import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { DEFAULT_BOT_PREFERENCES } from "@amo-studio/protocol";
import { join } from "node:path";
import { botSkillRefs, portableSkillId } from "../botdata/skills.js";
import type { ExperienceBoard, ExperienceDraft, ExperienceRevision, ExperienceSource, ExperienceText, Id, OutcomeLibraryPreview, OutcomePreview,
  ProjectExperience, Task, TaskResult } from "@amo-studio/protocol";
import type { FeatureHost } from "../../core/feature.js";
import { boundedText, HostError } from "../../core/shared.js";
import { obj } from "../../http/route.js";
import { workOrder } from "../../store/work-order.js";
import { isolatedOrderOwner } from "../../store/work-order-identity.js";
import { bindings, conclusions, liveExperience, mayReadProject, practiceRef, PROJECT_CONCLUSIONS, projectExperiences, retainedSource, samePractice } from "../botdata/experience.js";
import { matchedTerms } from "../botdata/team-choice.js";
import { assignmentFingerprint } from "./assignment.js";
import { deliveryMembers } from "./stats.js";

type Host = FeatureHost<"bots" | "orchestration">;
type Input = Record<string,unknown>;
const id = (value:unknown) => boundedText(value,"编号",200);
const stale = () => new HostError("conflict","项目、原成果或经验版本已变化，请重新打开。");
const restricted = /(?:[a-z]:[\\/]|\\\\|(?:^|\s)\/[^\s/]+\/|https?:\/\/|att-[a-f0-9-]{20,}|(?:密码|密钥|凭据|令牌|token|api[_ -]?key|password|secret)\s*[:=：]|Bearer\s+|sk-[a-z0-9_-]{12,}|\[\[amo:)/iu;
function plain(value: unknown, field:string, max:number) {
  const text=boundedText(value,field,max);
  if (restricted.test(text)) throw new HostError("bad_request",field+"请移除路径、链接和私有信息。");
  return text;
}
const summary=(text?:string,max=400)=>text?.split(/\r?\n/u).filter(s=>!restricted.test(s)).join(" ").trim().slice(0,max) ?? "";
const ids=(v:unknown)=> {
  if (!Array.isArray(v) || v.length>50) throw new HostError("bad_request","请核对成员名单。");
  return [...new Set(v.map(id))].sort();
};
const fields=(value:ExperienceRevision):ExperienceRevision=>{
  const {topics,method,check,title,boundary,version,at,enabled,learners}=value;
  return {topics,method,check,title,boundary,version,at,enabled,learners};
};
const combined=(r:ExperienceRevision)=>[r.method,"适用于 "+r.topics.join("、"),r.boundary && "使用限制 "+r.boundary,"核对方式 "+r.check].filter(Boolean).join("\n");

export class Experiences {
  constructor(private readonly host:Host, private readonly open:(raw:Input)=>OutcomeLibraryPreview, private readonly snapshot:(raw:Input)=>OutcomePreview) {}
  private get store(){ return this.host.store; }

  private project(value:unknown) {
    const project=this.host.requireLiveWorkspace(id(value));
    if (project.builtin) throw stale();
    return project;
  }

  private sourceTask(workspaceId:Id,value:unknown) {
    const t=this.host.requireTask(id(value));
    if (t.workspaceId!==workspaceId || t.archivedAt || t.remote || t.botId || t.topicId && this.store.getTopic(t.topicId)?.archivedAt ||
        workOrder(this.store,t.id) || isolatedOrderOwner(this.store,t.id)) throw stale();
    return t;
  }

  private accepted(task:Task,result?:TaskResult) {
    return !!result && result.state==="accepted" && this.host.bots.currentWorkAccepted(task,result,this.store.listTasks());
  }

  train(raw:Input) {
    const project=this.project(raw.workspaceId), r=obj(raw.ref), draft=obj(raw.draft);
    const operationId=id(raw.operationId), taskId=id(r.taskId);
    const signature=assignmentFingerprint([r,draft,project.id]);
    return this.host.transaction(()=>{
      const rows=conclusions(this.store,taskId);
      const row=rows.find(x=>x.id===r.id && x.workspaceId===project.id);
      const current=projectExperiences(this.store,project.id,taskId).find(x=>x.id===r.id);
      if (!row || !current) throw stale();
      const prior=row.trained?.find(t=>t.operationId===operationId);
      if (prior) {
        if (prior.signature!==signature || !current.learners.includes(prior.botId) || !mayReadProject(this.store,project,prior.botId)) throw stale();
        return { bot:this.host.bots.bot(prior.botId), record:current };
      }
      if (project.allowedBotIds?.length) throw new HostError("read_only","项目有指定的接单名单，请直接教给已授权的机器人。");
      if (current.version!==r.version || !current.enabled || current.learners.length>=50 || !liveExperience(this.store,project.id,practiceRef(current))) throw stale();
      // The creation form may choose a name, role and model. It cannot import private history or a different workspace.
      const {name,purpose,profileId,model,effort,fast,permission,avatar}=draft;
      // A teaching request with no execution grant must not inherit a writable workstation default.
      const bot=this.host.bots.save({name,purpose,profileId,model,effort,fast,permission,avatar,...(permission==null?{executionMode:"read-only"}:{}),
        workspaceId:project.id,enabled:true,memory:"",preferences:{...DEFAULT_BOT_PREFERENCES,workProjectIds:[project.id]}},undefined,botId=>{
        // Enrol inside the Bot file transaction so a failed save rolls back the new files, too.
        row.experience={...current,at:new Date().toISOString(),version:current.version+1,
          learners:[...current.learners,botId],history:[fields(current),...current.history]};
        row.at=row.experience.at;
        (row.trained ??= []).push({operationId,signature,botId});
        this.store.setKv(PROJECT_CONCLUSIONS+taskId,JSON.stringify(rows));
      });
      return {bot,record:row.experience!};
    });
  }

  skill(raw:Input) {
    const project=this.project(raw.workspaceId), ref=obj(raw.ref);
    const p=liveExperience(this.store,project.id,{taskId:id(ref.taskId),id:id(ref.id),version:Number(ref.version)});
    if (!p) throw stale();
    const slug=boundedText(raw.slug,"技能名称",60);
    if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(slug) || /^(con|nul|aux|prn|com[0-9]|lpt[0-9])$/i.test(slug))
      throw new HostError("bad_request","请用小写英文字母开头，仅使用小写字母、数字和短横线。");
    const root=realpathSync(project.path);
    const path=join(root,".agents","skills",slug,"SKILL.md");
    const bot=raw.botId ? this.host.bots.bot(id(raw.botId)) : undefined;
    if (bot && !mayReadProject(this.store,project,bot.id)) throw stale();
    if (bot) {
      const profile=this.host.requireProfile(bot.profileId);
      if (profile.unavailable || profile.hidden) throw new HostError("conflict","机器人渠道不可用，未导出。");
      if (bot.workspaceId) this.host.requireLiveWorkspace(bot.workspaceId);
    }
    const skillId=portableSkillId(join(slug,"SKILL.md"),project.id);
    const skillRef={id:skillId,name:slug,source:"project",label:"项目 · 公共 Agent"};
    const skills=bot && botSkillRefs([...(bot.skills ?? []).filter(s=>s.id!==skillId),skillRef]);
    const markdown=["---","name: "+slug,"description: "+JSON.stringify("仅适用于 "+p.topics.join("、")+"。"+p.title),"---","",
      "# "+p.title,"","## 适用范围","",p.topics.join("、"),"",p.boundary || "只在本项目中使用，按本次实际需求判断。","",
      "## 做法","",p.method,"","## 检查","",p.check,"","只报告有证据支持的结果。未验证的部分单独说明。",""].join("\n");
    const revision=assignmentFingerprint([project.id,practiceRef(p),path,markdown,bot?.id,bot?.profileId,bot?.workspaceId,bot?.skills]);
    const result={path,markdown,revision,saved:false,attached:false};
    if (raw.confirm===undefined) return result;
    if (raw.confirm!==revision) throw stale();
    // Refuse redirected directories and never merge a new instruction with an existing skill.
    let dir=root;
    for (const segment of [".agents","skills",slug]) {
      dir=join(dir,segment);
      if (!lstatSync(dir,{throwIfNoEntry:false})) mkdirSync(dir);
      const info=lstatSync(dir);
      if (!info.isDirectory() || info.isSymbolicLink() || realpathSync(dir)!==dir) throw new HostError("conflict","技能目录存在重定向，未写入。");
      if (segment==="skills" && dir===join(root,".agents","skills") && lstatSync(join(dir,"SKILL.md"),{throwIfNoEntry:false}))
        throw new HostError("conflict","技能根目录已有 SKILL.md，工具无法发现子技能，未写入。");
    }
    const previous=lstatSync(path,{throwIfNoEntry:false});
    if (previous) {
      if (!previous.isFile() || previous.isSymbolicLink() || previous.size!==Buffer.byteLength(markdown) ||
          readdirSync(dir).length!==1 || readFileSync(path,"utf8")!==markdown)
        throw new HostError("conflict","已有同名技能，未覆盖。请换一个名称。");
    } else {
      if (readdirSync(dir).length) throw new HostError("conflict","已有同名目录，未写入。");
      writeFileSync(path,markdown,{flag:"wx"});
    }
    if (bot && skills && !bot.skills?.some(s=>s.id===skillId)) {
      const written=lstatSync(path);
      try {
        this.host.bots.save({changes:{skills},expectedSkills:{profileId:bot.profileId,workspaceId:bot.workspaceId,skills:bot.skills ?? []}},bot.id);
      } catch(e) {
        if (!previous) {
          try {
            const now=lstatSync(path);
            if (realpathSync(path)!==path || now.dev!==written.dev || now.ino!==written.ino || readFileSync(path,"utf8")!==markdown) throw stale();
            unlinkSync(path);
          } catch { throw new HostError("conflict","未能挂载，文件可能已变化并保留，请在项目技能目录核对。"); }
        }
        throw e;
      }
    }
    this.host.bots.invalidateSkillCache();
    return {...result,saved:true,attached:!!bot};
  }

  draft(input:Input):ExperienceDraft {
    const project=this.project(input.workspaceId);
    const task=this.sourceTask(project.id,input.taskId);
    const source:ExperienceSource={workspaceId:project.id,taskId:task.id,entryId:boundedText(input.entryId,"来源",8000),revision:id(input.revision)};
    const preview=this.open({...source});
    if (preview.revision!==source.revision) throw stale();
    const entry=preview.entry;
    const snap=entry.id.startsWith("snapshot/") ? this.snapshot({taskId:task.id,versionId:entry.id.slice(9)}).version : undefined;
    const resultId=snap?.resultId ?? (entry.id.startsWith("delivery/") ? entry.id.slice(9) : undefined);
    const all=this.host.orchestration.results(task.id);
    const result=resultId ? all.find(r=>r.id===resultId) : undefined;
    const accepted=this.accepted(task,result);
    const people=this.host.bots.list().filter(b=>mayReadProject(this.store,project,b.id));
    const authors = result && accepted ? deliveryMembers(result) : [];
    const checks=result?.acceptanceChecks ?? [];
    const unresolved=checks.filter(c=>c.status!=="verified").map(c=>summary(c.criterion,120));
    const returns=all.slice(0,result?all.indexOf(result):0).reverse().find(r=>r.state==="returned" && r.reviewedBy && r.review);
    const label=summary(task.title,90)+" · "+summary(entry.version,90);
    const evidence=[accepted?"来源交付已验收":snap?.selected?"本人选用的版本，仅供参考":"未经正式验收，仅供参考",
      unresolved.length ? "未通过或未验证 "+unresolved.join("、") : "", summary(result?.verification,220)].filter(Boolean).join(" · ").slice(0,600);
    const method=summary([snap?.keep,snap?.reason,result?.summary,entry.kind==="结论" ? preview.text : undefined].filter(Boolean).join("\n"),1200);
    const check=summary(checks.map(c=>c.criterion).join("、"),400);
    const boundary=summary([unresolved.length ? "仍需验证 "+unresolved.join("、") : "", returns?.review && "曾退回 "+returns.review].filter(Boolean).join("\n"),500);
    const related=people.flatMap(b=>{
      const terms=matchedTerms(task.title+" "+method,b.name+"\n"+b.purpose);
      if (!terms.length && !authors.includes(b.id)) return [];
      return [{id:b.id,name:b.name,reason:authors.includes(b.id)?"曾参与这版交付":"职责匹配 "+terms.join("、")}];
    });
    return {source,label,evidence,contributors:people.filter(b=>authors.includes(b.id)).map(({id,name})=>({id,name})),related,
      title:summary(entry.kind==="交付" ? task.title : entry.title,80),method,check,boundary,topics:[]};
  }

  save(raw:Input):ProjectExperience {
    const requested=obj(raw.source), project=this.project(requested.workspaceId);
    const task=this.sourceTask(project.id,requested.taskId);
    const before=conclusions(this.store,task.id);
    const operationId=id(raw.operationId);
    const signature=assignmentFingerprint(raw);
    const replay=before.find(n=>n.lastEdit?.operationId===operationId);
    if (replay) {
      if (replay.lastEdit?.signature!==signature || !replay.experience || replay.workspaceId!==project.id ||
          !projectExperiences(this.store,project.id,task.id).some(p=>p.id===replay.id)) throw stale();
      return replay.experience;
    }
    const expected=raw.expected===undefined?null:obj(raw.expected);
    const previous=expected ? projectExperiences(this.store,project.id,task.id).find(p=>p.id===expected.id && p.version===expected.version && expected.taskId===task.id) : undefined;
    if (expected && !previous) throw stale();
    const origin=previous ?? this.draft(requested);
    const { source,label,evidence }=origin;
    if (source.entryId!==requested.entryId || source.revision!==requested.revision) throw stale();
    const authorIds=ids(raw.authorIds), learners=ids(raw.learners);
    const contributors=origin.contributors ?? [];
    const authors=contributors.map(c=>c.id);
    if (authorIds.some(a=>!authors.includes(a))) throw new HostError("bad_request","不能把旧交付算给未参与的成员。");
    if (learners.some(b=>!mayReadProject(this.store,project,b))) throw new HostError("read_only","请核对学习者的项目权限。");
    if (!Array.isArray(raw.topics) || !raw.topics.length || raw.topics.length>10 || typeof raw.enabled!=="boolean")
      throw new HostError("bad_request","请填写 1 至 10 个具体的适用关键词。");
    const topics=[...new Set(raw.topics.map(t=>plain(t,"关键词",48)))];
    if (topics.some(t=>t.length<2 || !/[\p{L}\p{N}]/u.test(t))) throw new HostError("bad_request","关键词要能定位实际工作，至少两个字符。");
    const content:ExperienceText={topics,title:plain(raw.title,"标题",100),method:plain(raw.method,"做法",1400),
      check:plain(raw.check,"检查项",600),boundary:raw.boundary ? plain(raw.boundary,"使用限制",600) : ""};
    if (before.some(row=>row.experience && row.experience.id!==previous?.id && row.experience.source.entryId===source.entryId &&
        row.experience.title===content.title)) throw new HostError("conflict","这条成果已有同名经验，请编辑原记录。");
    const p:ProjectExperience={...content,id:previous?.id ?? randomUUID(),source,label,evidence,contributors,authorIds,learners,enabled:raw.enabled,
      version:(previous?.version ?? 0)+1,at:new Date().toISOString(),history:previous?[fields(previous),...previous.history]:[]};
    const row={id:p.id,workspaceId:project.id,title:"经验 · "+p.title,at:p.at,text:combined(p),experience:p,lastEdit:{operationId,signature},
      trained:before.find(n=>n.id===p.id)?.trained};
    this.store.setKv(PROJECT_CONCLUSIONS+task.id,JSON.stringify([row,...before.filter(n=>n.id!==p.id)]));
    this.host.publish({type:"bots.changed"});
    return p;
  }

  list(raw:Input):ExperienceBoard {
    const p=this.project(raw.workspaceId);
    const task=raw.taskId ? this.sourceTask(p.id,raw.taskId) : undefined;
    const botId=raw.botId ? id(raw.botId) : undefined;
    if (botId) this.host.bots.work.assertProject(botId,p.id);
    const records=projectExperiences(this.store,p.id).filter(r=>!botId || r.learners.includes(botId) || r.authorIds.includes(botId));
    const uses:ExperienceBoard["uses"]=[];
    if (task) {
      const latest=this.host.orchestration.results(task.id).at(-1);
      const accepted=this.accepted(task,latest);
      for (const ref of bindings(this.store,task.id)) {
        if (!projectExperiences(this.store,p.id,ref.taskId).some(r=>r.id===ref.id)) continue;
        const live=liveExperience(this.store,p.id,ref);
        const adopted=latest?.practiceUses?.find(r=>samePractice(r,ref));
        const check=adopted?.checkIndex===undefined ? undefined : latest?.acceptanceChecks?.[adopted.checkIndex];
        const proof=accepted && live && check?.status==="verified" && check.criterion.trim()===live.check.trim() &&
          check.detail.trim() && check.detail.trim()!==check.criterion.trim() && latest?.verification.trim()
          ? check.criterion+" · "+check.detail : undefined;
        uses.push({ref:{taskId:ref.taskId,id:ref.id,version:ref.version},title:live?.title ?? "旧版经验",label:live?.label ?? "来源不可用或已修订",
          state:!live?"disabled":proof?"verified":adopted?"adopted":ref.supplied?.length?"provided":"pending",
          ...(live?{applied:adopted?.applied,proof,method:live.method,boundary:live.boundary,check:live.check,evidence:live.evidence}:{} )});
      }
    }
    return {records:records.map(r=>retainedSource(this.store,r) ? r : {...r,sourceUnavailable:true}),uses};
  }
}
