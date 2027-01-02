import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { z } from "zod";
import { botChatSkill, botChatWhoami } from "../../core/bot-chat-skill.js";
import { knownImageInput } from "../../runtime/deepseek/vision.js";
import { deliveryLinks } from "./outcome-paths.js";
import { jsonAnswer } from "../botdata/conversation.js";
import { activeWorkSession, MAX_ATTACHMENT_BYTES, supportsIsolatedReply, type Attachment, type StudioBot, type CheckLine, type SessionItem, type Task, type TaskRehearsal, type TaskResult, type WorkCheck } from "@amo-studio/protocol";
import type { FeatureHost } from "../../core/feature.js";
import { callPlugin } from "../../plugins/ports.js";
import type { FailureStep } from "../../plugins/automation.js";

type Host = FeatureHost<"attachments">;
export const fingerprint = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
export type Signal = Pick<WorkCheck, "key" | "resultId" | "at" | "lines" | "related"> & { inconclusive?:true };
const short = (value: string) => value.replace(/\s+/gu, " ").trim().slice(0, 500);

function criteria(result: TaskResult) {
  return (result.acceptanceChecks ?? []).map(({ criterion, detail, status }) => ({ criterion, detail, status }));
}

export async function deliverySignal(host: Host, result: TaskResult, verify: () => void): Promise<Signal> {
  const lines = await callPlugin(host.store, "automation", "automation.delivery", () => {
    verify();
    return { criteria: criteria(result), verification: short(result.verification) };
  });
  return { key: "result:" + result.id, at: result.updatedAt, resultId: result.id, lines };
}

const pixel=z.number().int().positive().max(1_000_000);
const finding=z.object({
  criterion:z.string().trim().min(1).max(1200),detail:z.string().trim().min(1).max(1800),observed:z.boolean(),
  images:z.array(z.number().int().positive()).max(10),width:pixel.optional(),height:pixel.optional(),
}).strict().refine(v=>!!v.width===!!v.height && (!v.observed || !!v.images.length) && new Set(v.images).size===v.images.length);
const review=z.discriminatedUnion("action",[
  z.object({action:z.literal("check"),items:z.array(finding).min(1).max(60)}).strict(),
  z.object({action:z.literal("uncertain"),detail:z.string().trim().min(1).max(1200)}).strict(),
  z.object({action:z.literal("none")}).strict(),
]);

function evidence(host:Host,task:Task,result:TaskResult) {
  const entries:{blob?:string;hash?:string;kind:string;decision?:string;removed?:boolean;workspaceId:string;resultId?:string;sessionId?:string}[]=
    JSON.parse(host.store.getKv("outcomes:"+task.id)?.value ?? "[]");
  return entries.filter(v=>!v.decision && v.workspaceId===task.workspaceId && v.resultId===result.id && v.kind==="image" &&
    (!v.sessionId || v.sessionId===result.sessionId)).map(v=>{
    try {
      const file=!v.removed && v.blob && host.attachments.get(v.blob);
      if (file && file.mime.startsWith("image/")) {
        const stat=statSync(file.path);
        if (stat.isFile() && stat.size===file.size && stat.size<=MAX_ATTACHMENT_BYTES)
          return {file,hash:v.hash,stamp:[file.id,v.hash,stat.size,stat.mtimeMs,stat.ctimeMs,stat.ino]};
      }
    } catch { /* A missing image cannot be interpreted as a missing requirement. */ }
    return {file:undefined,hash:v.hash,stamp:[v.blob,v.hash,null]};
  });
}

function reviewerProfile(host:Host,bot:StudioBot) {
  try {
    const profile=host.requireProfile(bot.profileId);
    return !profile.hidden && !profile.unavailable && supportsIsolatedReply(profile.runtime) ? profile : undefined;
  } catch { return; }
}

// Preserve the channel the person enabled, including the real default model. Never use a replacement as a fallback.
export function screenChannel(host:Host,bot:StudioBot) {
  const p=reviewerProfile(host,bot);
  return p ? fingerprint([bot.id,p.id,p.runtime,p.provider,bot.model??p.model,bot.effort??p.reasoningEffort]) : undefined;
}

export function screenRevision(host:Host,task:Task,result:TaskResult,bot:StudioBot) {
  return fingerprint([task.id,task.title,task.description,task.firstMessage,task.workspaceId,result.id,result.updatedAt,result.sessionId,
    result.summary,result.verification,result.deliveryBody,criteria(result),evidence(host,task,result).map(v=>v.stamp),screenChannel(host,bot),bot.purpose]);
}

export async function screenSignal(host:Host,task:Task,result:TaskResult,verify:()=>void,bot:StudioBot,
    signal:AbortSignal=AbortSignal.timeout(120000)):Promise<Signal|undefined> {
  verify();
  const base={key:"result:"+result.id,resultId:result.id,at:result.updatedAt};
  const uncertain=(detail:string):Signal=>({...base,inconclusive:true,lines:[{title:"截图待核对",state:"未验证",detail}]});
  const profile=reviewerProfile(host,bot);
  if (!host.runtime.replyOnly || !profile) return uncertain("当前检查渠道不可用，尚未判断是否缺图。");
  const entries=evidence(host,task,result);
  const links=deliveryLinks(result);
  if (links.length>24 || links.filter(link=>link.image).length>entries.length) return uncertain("本版交付里的图片没有全部保存为可核对的快照，请人工核对。");
  if (entries.length>10 || entries.some(v=>!v.file || !v.hash)) return uncertain("本版截图过多或原始证据不完整，请人工核对。");
  if (entries.length && knownImageInput(bot.model||profile.model||"")===false) return uncertain("当前机器人模型无法查看图片，请人工核对。");
  const images:Attachment[]=[],snapshots:{size?:string}[]=[];
  for (const row of entries) {
    const file=row.file!;
    try {
      const data=readFileSync(file.path);
      if (createHash("sha256").update(data).digest("hex")!==row.hash) return uncertain("截图内容与交付时不一致，请核对原版。");
      const png=data.length>=24 && data.toString("hex",0,8)==="89504e470d0a1a0a" && data.toString("ascii",12,16)==="IHDR";
      snapshots.push({size:png ? data.readUInt32BE(16)+"×"+data.readUInt32BE(20) : undefined});
      images.push(file);
    } catch { return uncertain("无法读取本版截图，请核对原版。"); }
  }
  const identity=botChatWhoami(bot,{入口:"本版交付截图核对",项目:host.requireLiveWorkspace(task.workspaceId).name,交付:result.id,权限:"只读核对"});
  const instructions=[identity,botChatSkill(),botChatSkill("review")].join("\n\n");
  const text=JSON.stringify({截图核对:true,标题:task.title,要求:task.description,首次委托:task.firstMessage,
    本版交付:result.summary,完整交付:result.deliveryBody,验证:result.verification,完成标准:criteria(result),本版图片:snapshots.map((row,i)=>({序号:i+1,像素:row.size}))});
  let reply:string;
  try {
    reply=await host.runtime.replyOnly({profileId:profile.id,cwd:host.commonWorkspace().path,options:{model:bot.model??undefined,effort:bot.effort??undefined},
      instructions,text,images,signal});
  } catch {
    verify();
    return uncertain("本次截图检查未完成，请人工核对或重新启用规则。");
  }
  verify();
  if (signal.aborted) return uncertain("本次截图检查已停止。");
  const parsed=review.safeParse(jsonAnswer(reply));
  if (!parsed.success) return uncertain("未取得可靠的截图结论，请人工核对。");
  if (parsed.data.action==="none") return;
  if (parsed.data.action==="uncertain") return uncertain(parsed.data.detail);
  const {items}=parsed.data;
  if (items.some(item=>item.images.some(i=>!snapshots[i-1] || item.width && !snapshots[i-1]!.size)))
    return uncertain("无法核实所引用的本版图片或像素尺寸，请人工核对。");
  const lines=await callPlugin(host.store,"automation","automation.screen",()=>{
    verify();
    return {items,snapshots};
  });
  verify();
  return lines.length ? {...base,lines,...(items.some(i=>!i.observed && i.images.length) && {inconclusive:true as const})} : undefined;
}

// Only opaque step identifiers and status reach the worker. Tool arguments and errors stay with the Host.
export function stepsOf(items: SessionItem[]) {
  const steps: (FailureStep & { id: string; error?: string; at?: string; last?: string })[] = [];
  let recent = "";
  for (const i of items) {
    if (i.type === "tool") {
      recent = short(i.summary);
      const step = fingerprint(i.name + " " + recent);
      if (i.status === "failed") steps.push({ kind: "failed", id: i.id, step, error: short(i.detail || i.summary), at: i.createdAt, last: recent });
      else if (i.status === "completed") steps.push({ kind: "completed", id: i.id, step });
    }
    if (i.type === "turn" && i.state === "failed" && i.error) steps.push({ kind: "failed", id: i.id, step: fingerprint(short(i.error)), error: short(i.error), at: i.endedAt, last: recent || short(i.error) });
    if (i.type === "turn" && i.state === "completed") steps.push({ kind: "reset", id: i.id, step: "" });
  }
  return steps;
}

export function failureSteps(host: Host, task: Task) {
  const session = host.store.listSessions({ taskId: task.id }).filter(s => activeWorkSession(s) && s.kind === "main")
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  if (!session) return [];
  const turns = host.store.findItems(session.id, "turn", {}, { newest: true, limit: 64 });
  const tools = host.store.findItems(session.id, "tool", {}, { newest: true, limit: 128 });
  return stepsOf([...turns, ...tools].sort((a, b) => a.seq - b.seq));
}

export async function failureSignal(host: Host, steps: ReturnType<typeof failureSteps>, verify: () => void): Promise<Signal | undefined> {
  if (!steps.length) return;
  const run = await callPlugin(host.store, "automation", "automation.failures", () => {
    verify();
    return { steps: steps.map(({ kind, step }) => ({ kind, step })) };
  });
  if (!run) return;
  const first = steps[run.first], last = steps[run.last];
  if (first?.kind !== "failed" || last?.kind !== "failed" || first.step !== last.step || run.last - run.first + 1 < run.count)
    throw new Error("连续失败检查的记录无效。");
  return { key: "failure:" + first.id, at: first.at, lines: [
    { title: "首个错误", state: "有问题", detail: first.error! },
    { title: "最近尝试 · 连续 " + run.count + " 次", state: "有问题", detail: last.last + " · " + last.error },
    { title: "下一步", state: "未验证", detail: "先核对失败步骤的输入、环境和权限，修正原因后再决定是否重试。" },
  ] };
}

export async function parallelSignal(host: Host, taskId: string, report: TaskRehearsal, verify: () => void): Promise<Signal | undefined> {
  const indices = await callPlugin(host.store, "automation", "automation.parallel", () => {
    verify();
    // The rule compares file identities. Never send the working directory, patches or task titles.
    const files = new Map<string, number>();
    return { parts: report.parts.map(p => {
      if (!files.has(p.path)) files.set(p.path, files.size);
      return { file: files.get(p.path)!, status: p.status, own: p.sources.some(s => s.taskId === taskId) };
    }) };
  });
  const affected = indices.map((index, i) => {
    if (!report.parts[index] || i && index <= indices[i - 1]!) throw new Error("并行修改检查的记录无效。");
    return report.parts[index]!;
  });
  if (report.unchanged && !affected.length) return;
  const related = [...new Map(affected.flatMap(p => p.sources.map(s => [s.taskId, { taskId: s.taskId, title: s.title }] as const))).values()];
  const lines: CheckLine[] = affected.slice(0, 30).map(p => ({
    title: (p.status === "other" ? "同文件不同片段" : p.status === "overlap" ? "片段重叠" : "记录已过期") + " · " + p.path + " 行 " + p.line,
    state: p.status === "overlap" ? "有问题" : "未验证", detail: p.sources.map(s => s.title).join("、") + "\n" + p.patch.slice(0, 600),
  }));
  if (!report.unchanged) lines.push({ title: "预演已过期", state: "未验证", detail: "核对时工作区已变化，请重新预演。" });
  return { key: "git:" + fingerprint([report.root, report.head, report.unchanged, affected.map(p => [p.path, p.line, p.patch, p.sources.map(s => s.taskId).sort()])]), related, lines };
}
