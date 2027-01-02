import { expect } from "@playwright/test";
import type { BotChatApproval,BotWorkBoard } from "@amo-studio/protocol";
import type { Studio } from "./studio.js";
import type { MockModelRequest,MockReply,MockScript,ClaudeMockRequest,ClaudeMockReply,ClaudeMockScript } from "@amo-studio/testkit";

type Input=MockModelRequest|ClaudeMockRequest;
type Reply=MockReply|ClaudeMockReply;
type Facts=Record<string,any>;
const text=(text:string)=>({kind:"text" as const,text});
function data(s:string):Facts|undefined {
  try {
    const value=JSON.parse(s);
    if (typeof value==="string") return data(value);
    if (Array.isArray(value)) return value.flatMap(row=>row.text?[data(row.text)]:[]).find(Boolean);
    if (value?.content?.[0]?.text) return data(value.content[0].text);
    if (value?.text && Object.keys(value).length<=2) return data(value.text);
    return value;
  } catch { return; }
}
function invoke(r:Input,name:string,args:Facts):Reply {
  const tool=r.tools.find(t=>t.endsWith("__"+name)||t.endsWith("."+name));
  if (!tool) return text("找不到聊天工具 "+name);
  if ("subagent" in r) return {kind:"tool_use",name:tool,input:args};
  const dot=tool.lastIndexOf(".");
  return {kind:"function_call",name:tool.slice(dot+1),...(dot>=0 && {namespace:tool.slice(0,dot)}),arguments:args};
}
export async function commission(studio:Studio,botId:string,sessionId:string,body:string,kind:"execute"|"lead") {
  const {api}=studio,base="/api/bots/"+botId;
  const cards=async()=>(await api<BotWorkBoard>("GET",base+"/work")).cards;
  const before=new Set((await cards()).map(c=>c.taskId));
  await api("POST","/api/sessions/"+sessionId+"/messages",{text:body});
  let taskId:string|undefined;
  await expect.poll(async()=>{
    const pending=await api<BotChatApproval|null>("GET",base+"/home-work/pending?sessionId="+sessionId);
    if (pending && pending.request.text===body) {
      expect(pending.preview.kind).toBe(kind);
      expect(pending.preview.execution?.useWorktree).toBe(true);
      const reply=await api<{taskId:string}>("POST",base+"/home-work/dispatch",{...pending.request,action:kind,revision:pending.preview.revision,confirm:true});
      taskId=reply.taskId;
    }
    taskId??=(await cards()).find(c=>!before.has(c.taskId) && c.sourceSessionId===sessionId)?.taskId;
    return taskId;
  },{timeout:20000}).toBeTruthy();
  return taskId!;
}

export function roomTool(room:Facts,args:object) {
  const tool=room.群内工具??room.组织工具;
  if (!tool) throw Error("Missing group tool");
  return text(JSON.stringify({...tool,args}));
}

// Explicit fixture goals only. Ordinary turns bypass this script. The model must read real
// tool output before selecting a project or submitting a version-bound operation.
function recipient(matches:(original:string)=>boolean,choose:(facts:Facts)=>object,other:(r:any)=>Reply,git?:(facts:Facts)=>object) {
  const pending=new Map<string,{request:Facts;tool:Facts}>();
  return (r:Input):Reply=>{
    const raw=r.lastUserText;
    const room=raw.startsWith("{") && data(raw);
    if (room && room.群内工具 && matches(room.议题)) {
      const action:Facts=choose(room);
      if (action.action==="chat") return action.reply ? text(action.reply):other(r);
      return roomTool(room,action);
    }
    if (room && room.本地提交 && git) return text(JSON.stringify(git(room)));
    if (!r.tools.some(t=>t.endsWith("bot_chat_context"))) return other(r);
    if (r.lastTool && r.afterToolOutput && r.lastTool.name.endsWith("bot_chat_context")) {
      const output="output" in r.lastTool?r.lastTool.output:r.lastTool.result;
      const facts=data(output);
      if (!facts?.version) return text("无法读取本轮聊天 "+output.slice(0,250));
      if (facts.本地提交 && git) {
        const original=pending.get(facts.version)!;
        const selection=git({...original.request,...facts});
        return invoke(r,"bot_chat_action",{version:facts.version,tool:original.tool,commit:{manifest:facts.manifest,selection}});
      }
      const tool:Facts=choose(facts);
      if (tool.action==="chat") return tool.reply ? text(tool.reply):other({...r,afterToolOutput:false,lastTool:null});
      if (tool.action==="clarify") return text(tool.question);
      if (tool.kind==="commit" && tool.inline!==false && git) {
        pending.set(facts.version,{request:facts,tool});
        return invoke(r,"bot_chat_context",{version:facts.version,gitProject:tool.project??facts.可用项目.find((p:Facts)=>p.当前).编号});
      }
      return invoke(r,"bot_chat_action",{version:facts.version,tool});
    }
    if (r.lastTool && r.afterToolOutput && r.lastTool.name.endsWith("bot_chat_action")) {
      const output="output" in r.lastTool?r.lastTool.output:r.lastTool.result;
      const result=data(output);
      if (!result) return text("操作未完成 "+output.slice(0,350));
      return text(result.status==="waiting"?"请核对这次操作。":result.repeated?"已核对原记录。":"已收到工具回执。");
    }
    if (!r.afterToolOutput && matches(raw)) return invoke(r,"bot_chat_context",{});
    return other(r);
  };
}
export function chatScript(matches:(s:string)=>boolean,choose:(facts:Facts)=>object,other:MockScript=()=>text("已收到。"),git?:(facts:Facts)=>object):MockScript {
  return recipient(matches,choose,other,git) as MockScript;
}
export function claudeChatScript(matches:(s:string)=>boolean,choose:(facts:Facts)=>object,other:ClaudeMockScript=()=>text("已收到。")):ClaudeMockScript {
  return recipient(matches,choose,other) as ClaudeMockScript;
}
