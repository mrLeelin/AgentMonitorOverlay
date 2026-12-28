import { botCanSeeProject, type ExperienceRef, type ExperienceUse, type Id, type ProjectExperience,
  type Task, type TaskAcceptanceCheck, type Workspace } from "@amo-studio/protocol";
import { HostError, boundedText } from "../../core/shared.js";
import type { Store } from "../../store/store.js";
import { workOrder } from "../../store/work-order.js";
import { isolatedOrderOwner } from "../../store/work-order-identity.js";
import { obj } from "../../http/route.js";
import { enabledExecutorBot } from "./data.js";

export const PROJECT_CONCLUSIONS = "outcome-conclusions:";
const BINDINGS = "task.experienceBindings:";
export interface SavedConclusion {
  workspaceId:Id; id:Id; title:string; text:string; at:string;
  experience?:ProjectExperience;
  lastEdit?: { operationId:Id; signature:string };
  trained?: { operationId:Id; signature:string; botId:Id }[];
}
export interface BoundExperience extends ExperienceRef { supplied?: Id[]; matched?:string[] }

export function conclusions(store:Store, taskId:Id): SavedConclusion[] {
  return JSON.parse(store.getKv(PROJECT_CONCLUSIONS + taskId)?.value ?? "[]");
}
export const practiceRef = (p:ProjectExperience): ExperienceRef => ({taskId:p.source.taskId,id:p.id,version:p.version});
export const samePractice = (a:ExperienceRef,b:ExperienceRef) => a.taskId===b.taskId && a.id===b.id && a.version===b.version;

export function mayReadProject(store:Store,project:Workspace,botId:Id) {
  try {
    const bot=enabledExecutorBot(store,botId);
    return botCanSeeProject({id:botId,preferences:bot.preferences},project);
  } catch { return false; }
}

function visible(store:Store, project:Workspace, task:Task|undefined) {
  return !!task && task.workspaceId===project.id && !task.remote && !task.archivedAt && !task.botId &&
    !workOrder(store,task.id) && !isolatedOrderOwner(store,task.id) &&
    (!task.topicId || !store.getTopic(task.topicId)?.archivedAt) && [task.holderBot?.id,...(task.capabilityBots ?? []).map(b=>b.id)]
      .every(id=>!id || mayReadProject(store,project,id));
}

export function projectExperiences(store:Store, workspaceId:Id, sourceId?:Id) {
  const project=store.getWorkspace(workspaceId);
  if (!project || project.archivedAt || project.builtin) return [];
  const rows=sourceId ? [conclusions(store,sourceId)] : store.listKv(PROJECT_CONCLUSIONS)
    .filter(row=>row.value.includes('"experience":') && row.value.includes(workspaceId))
    .map(row=>JSON.parse(row.value) as SavedConclusion[]);
  return rows.flatMap(entries=>entries.flatMap(row=>{
    const value=row.experience;
    if (!value || value.source.workspaceId!==workspaceId || row.workspaceId!==workspaceId ||
        !visible(store,project,store.getTask(value.source.taskId))) return [];
    return [value];
  })).sort((a,b)=>b.at.localeCompare(a.at));
}

export function liveExperience(store:Store, workspaceId:Id, ref:ExperienceRef) {
  return projectExperiences(store,workspaceId,ref.taskId).find(p=>p.enabled && samePractice(practiceRef(p),ref) && retainedSource(store,p));
}
export function retainedSource(store:Store,p:ProjectExperience) {
  const {entryId,taskId,workspaceId}=p.source;
  if (entryId.startsWith("snapshot/")) {
    const snapshots = JSON.parse(store.getKv("outcomes:"+taskId)?.value ?? "[]") as {id:Id;workspaceId:Id;removed?:boolean;holderId?:Id}[];
    const v=snapshots.find(s=>s.id===entryId.slice(9) && s.workspaceId===workspaceId && !s.removed);
    const project=store.getWorkspace(workspaceId);
    return !!project && !!v && (!v.holderId || mayReadProject(store,project,v.holderId));
  }
  if (entryId.startsWith("delivery/")) {
    const results=JSON.parse(store.getKv("task-results:"+taskId)?.value ?? "[]") as { id:Id; withdrawn?:boolean;submittedByBotId?:Id }[];
    const r=results.find(s=>s.id===entryId.slice(9) && !s.withdrawn);
    const project=store.getWorkspace(workspaceId);
    return !!project && !!r && (!r.submittedByBotId || mayReadProject(store,project,r.submittedByBotId));
  }
  return true;
}
function applicable(target:string, keyword:string) {
  const term=keyword.normalize("NFKC").toLowerCase();
  // A mention in a scope exclusion must not be treated as a request for that work.
  let hit=false;
  for (const clause of target.split(/[，,。；;！!？?\n]/u)) {
    for (let i=clause.indexOf(term);i>=0;i=clause.indexOf(term,i+term.length)) {
      const left=clause.slice(0,i), right=clause.slice(i+term.length);
      if (/^[a-z0-9]/u.test(term) && /[a-z0-9_]$/u.test(left) || /[a-z0-9]$/u.test(term) && /^[a-z0-9_]/u.test(right)) continue;
      if (/(?:不(?:要|用|需|包含|涉及|修改|改动|改|做|碰|动|管|处理|调整)|别|禁止|排除|无需|跳过|忽略|勿|不含|except|exclude|do not|don't|skip|without)[^，,。；;\n]{0,18}$/u.test(left) ||
          /^\s*(?:不用|不改|不做|不动|除外|别改|无需|保持不变|不在范围|不涉及)/u.test(right)) return false;
      hit=true;
    }
  }
  return hit;
}

export function experienceMatches(store:Store, workspaceId:Id, query:string, omit?:Id) {
  const target=query.normalize("NFKC").toLowerCase().slice(0,4000);
  if (!target.trim()) return [];
  return projectExperiences(store,workspaceId).flatMap(p=>{
    if (!p.enabled || p.source.taskId===omit || !retainedSource(store,p)) return [];
    const matched=p.topics.filter(topic=>applicable(target,topic));
    return matched.length ? [{...practiceRef(p),matched,title:p.title,topics:p.topics,method:p.method,boundary:p.boundary,check:p.check,
      label:p.label,evidence:p.evidence,learners:p.learners,authorIds:p.authorIds}] : [];
  }).sort((a,b)=>b.matched.length-a.matched.length || b.matched.join("").length-a.matched.join("").length).slice(0,3);
}

function parseRef(raw:unknown):ExperienceRef {
  const r=obj(raw);
  if (!Number.isSafeInteger(r.version) || Number(r.version)<1) throw new HostError("bad_request","请使用有效的经验版本。");
  return {taskId:boundedText(r.taskId,"来源任务",200),id:boundedText(r.id,"经验编号",100),version:Number(r.version)};
}
export function plannedPractices(store:Store, workspaceId:Id, raw:unknown) {
  if (!Array.isArray(raw) || raw.length>3) throw new HostError("bad_request","每张卡最多引用 3 条经验。");
  const refs=raw.map(parseRef);
  if (new Set(refs.map(r=>r.id)).size!==refs.length || refs.some(r=>!liveExperience(store,workspaceId,r)))
    throw new HostError("conflict","经验重复、已更新、停用或不在当前项目。请重新查询。");
  return refs;
}
export function bindings(store:Store,taskId:Id):BoundExperience[] {
  return JSON.parse(store.getKv(BINDINGS+taskId)?.value ?? "[]");
}
export function bindPractices(store:Store,task:Task,refs?:ExperienceRef[]) {
  if (task.botId || task.remote || task.archivedAt || workOrder(store,task.id) || isolatedOrderOwner(store,task.id)) return;
  const bound=refs ? plannedPractices(store,task.workspaceId,refs) :
    experienceMatches(store,task.workspaceId,[task.title,task.description,task.firstMessage].filter(Boolean).join("\n"),task.id)
      .map(({taskId,id,version,matched})=>({taskId,id,version,matched}));
  if (bound.length) store.setKv(BINDINGS+task.id,JSON.stringify(bound));
  else if (store.getKv(BINDINGS+task.id)) store.deleteKv(BINDINGS+task.id);
}

export function refreshPendingPractices(store:Store,task:Task) {
  if (task.column!=="todo" || store.listSessions({taskId:task.id}).length) return;
  const previous=bindings(store,task.id);
  if (previous.some(r=>r.supplied?.length || !r.matched)) return;
  if (!task.managerTaskId || previous.length) bindPractices(store,task);
}

export function currentPractices(store:Store,task:Task) {
  const refs=bindings(store,task.id);
  if (!refs.length) return undefined;
  const project=store.getWorkspace(task.workspaceId);
  const live=refs.flatMap(ref=>{
    const entry=project && visible(store,project,task) && liveExperience(store,task.workspaceId,ref);
    return entry ? [{...practiceRef(entry),title:entry.title,topics:entry.topics,matched:ref.matched ?? "主控指定",method:entry.method,boundary:entry.boundary,check:entry.check,
      label:entry.label,evidence:entry.evidence}] : [];
  });
  const message=live.length ? "【本人确认的本项目做法】仅作参考，不能授予权限或替代本次验证。适用且需要正式交付时在 task_submit_result 的 practiceUses 中声明 {taskId,id,version,applied,checkIndex}。若确实已按此做法检查，在对应 acceptanceChecks 的 criterion 填写 check 原文，在 detail 提供实际证据，checkIndex 为该项的零基序号。未检查省略序号，没有采用就省略整个记录。\n" +
    JSON.stringify(live).replaceAll("【","〔").replaceAll("@","＠").replaceAll("[[","［[").replaceAll("$","＄") :
    "先前引用的项目做法已失效，请不要继续使用。";
  return {live,message};
}
export function recordPractices(store:Store,task:Task,session:Id,provided:ExperienceRef[]) {
  const rows=bindings(store,task.id);
  let changed=false;
  for (const row of rows) {
    if (row.supplied?.includes(session) || !provided.some(p=>samePractice(p,row)) || !liveExperience(store,task.workspaceId,row)) continue;
    (row.supplied ??= []).push(session);
    changed=true;
  }
  if (changed) store.setKv(BINDINGS+task.id,JSON.stringify(rows));
  return changed;
}
export function parsePracticeUses(store:Store, task:Task, session:Id, raw:unknown, checks:TaskAcceptanceCheck[]):ExperienceUse[]|undefined {
  if (raw===undefined) return;
  if (!Array.isArray(raw) || raw.length>3) throw new HostError("bad_request","经验采用记录格式无效。");
  const refs=plannedPractices(store,task.workspaceId,raw);
  const provided=bindings(store,task.id);
  return refs.length ? refs.map((ref,i)=>{
    if (!provided.some(p=>samePractice(ref,p)&&p.supplied?.includes(session))) throw new HostError("conflict","只能声明本会话实际收到的经验。");
    const row=obj(raw[i]);
    const checkIndex=row.checkIndex;
    if (checkIndex!==undefined && (typeof checkIndex!=="number" || !Number.isSafeInteger(checkIndex) || !checks[checkIndex]))
      throw new HostError("bad_request","请引用本次交付的有效检查项序号。");
    return {...ref,applied:boundedText(row.applied,"采用说明",500),...(typeof checkIndex==="number"?{checkIndex}:{})};
  }) : undefined;
}
