import { simulateTool } from "./chat-tools.test-support.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BotGroupPost, ModelProfile } from "@amo-studio/protocol";
import { removeTempDir, startMockAnthropic } from "@amo-studio/testkit";
import { afterEach, expect, it, vi } from "vitest";
import { botChatSkill } from "../../core/bot-chat-skill.js";
import { CodexRuntime, DeepSeekRuntime } from "../../host-runtimes.js";
import { amoToolsFor } from "../../mcp/tools.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { deepSeekClient } from "../../runtime/deepseek/api.js";
import { HostService } from "../../service.js";
import { BOT_COMMISSION_PREFIX } from "../../store/kv-keys.js";
import { rememberContact } from "../../store/responsibility.js";
import { Store } from "../../store/store.js";
import { saveTaskExecutor } from "../botdata/data.js";
import { currentGroupCommission } from "./chat-completion.js";
import { answerForModel, commissionReply, completionMessageId } from "./commission-reply.js";

const at = "2027-01-01T00:01:00.000Z";
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0)) await close(); });

function room(workspaceId = "p") {
  const base = { text:"一条普通原话", createdAt:at, targetIds:[], replies:[], scope:{workspaceId} };
  const coordination = { mode:"discuss", stage:"input", hostId:"chair", rootId:"job", organized:true, rule:"direct",
    resolution:"dispatch", defaultWorkspaceId:workspaceId } as const;
  const job: BotGroupPost = { ...base, id:"job", coordination };
  const ack: BotGroupPost = { ...base, id:"ack", acknowledgement:true };
  function lookup(id:string, priorId:string) {
    const c = { ...coordination, rootId:id, priorId, resolution:"progress", progressRootId:"job" } as const;
    const query: BotGroupPost = { ...base, id, coordination:c };
    const summary: BotGroupPost = { ...base, id:id+"-answer", rootPostId:id, coordination:{...c,stage:"summary"},
      replies:[{ id:"reply-"+id, botId:"chair", botName:"主创", sourceSessionId:null, destination:"new", sessionId:null, text:"进展",
        createdAt:at, status:"completed", result:"还在核对。" }] };
    return [summary,query] as const;
  }
  return { job, ack, lookup };
}

it("preserves the original group grant and exposes subsequent visible exchanges for a contextual decision", () => {
  const { job, ack, lookup } = room();
  const [summary, query] = lookup("status","job");
  const valid = (...posts: BotGroupPost[]) => !!currentGroupCommission([...posts,job],"job","p","p");
  expect(valid()).toBe(true);
  expect(valid(...lookup("again","status"),ack,summary,query)).toBe(true);
  expect(valid(query)).toBe(false);
  expect(valid({...summary,replies:[]},query)).toBe(false);
  expect(valid({...ack,scope:{workspaceId:"other"}})).toBe(false);
  expect(valid({...ack,acknowledgement:undefined})).toBe(false);
  expect(valid(...lookup("again","unrelated"),summary,query)).toBe(false);
  for (const change of [{resolution:"append"},{resolution:"revision"},{resolution:"withdrawn"},
    {defaultWorkspaceId:"other"},{issue:"中断"},{stopped:true}] as const)
    expect(valid(summary,{...query,coordination:{...query.coordination!,...change}})).toBe(false);
  expect(valid(summary,{...query,coordination:{...query.coordination!,resolution:"withdrawn",progressRootId:"another"}})).toBe(true);
  expect(valid(summary,{...query,coordination:{...query.coordination!,resolution:"dispatch"}})).toBe(true);
  expect(valid(summary,{...query,scope:{workspaceId:"p",revoked:true}})).toBe(false);
  expect(currentGroupCommission([summary,query],"job","p","p")).toBeUndefined();
});

function setup() {
  const root=mkdtempSync(join(tmpdir(),"amo-finish-"));
  const store=new Store(join(root,"studio.db"));
  const profiles:ModelProfile[]=[{id:"mock",label:"隔离渠道",runtime:"codex",model:null,provider:null}];
  const servers=new FakeServers(profiles);
  const host=new HostService(store,new CodexRuntime({store,servers,profiles}),profiles,{commonDir:join(root,"common")});
  cleanup.push(async()=>{host.duty.stop();await host.stopWorkflows();await servers.close();store.close();await removeTempDir(root);});
  const workspace=store.addWorkspace({name:"样稿",path:root});
  const bot=host.bots.save({name:"小秋",profileId:"mock",memory:"私人记忆",purpose:"制作样稿",workspaceId:workspace.id,enabled:true,executionMode:"full"});
  const group=host.bots.saveGroup({name:"虚构团队",memberIds:[bot.id],policy:{mode:"direct",workspaceId:workspace.id}});
  const task=store.createTask({title:"第一版",workspaceId:workspace.id,column:"doing"});
  saveTaskExecutor(store,task.id,host.tasks.botExecutor(bot.id));
  store.setKv(BOT_COMMISSION_PREFIX+task.id,"1");
  rememberContact(store,task.id,{kind:"group",id:group.id,postId:"job"});
  const session=store.createSession({title:task.title,taskId:task.id,workspaceId:workspace.id,profileId:"mock",runtime:"codex",runtimeRef:"local",
    topicId:null,parentId:null,kind:"main",writer:"workbench",status:"idle",options:{permission:"full-auto"}});
  const input={sessionId:session.id,createdAt:at};
  const first="先看效果。\n本人此前要求\n> 只做样稿，不接入正式项目。";
  store.appendItem({...input,id:"request",type:"user",text:first});
  const turn=store.appendItem({...input,id:"first",type:"turn",turnId:"turn",state:"completed",startedAt:at,endedAt:at});
  const raw={runtime:"codex",method:"tool",turnId:"turn"} as const;
  const model=vi.spyOn(host.runtime,"replyOnly").mockResolvedValue('{"action":"wait"}');
  const send=vi.spyOn(host.sessions.inbox,"put").mockResolvedValue({delivered:true,waiting:0});
  const {job,ack,lookup}=room(workspace.id);
  const timeline=[job];
  vi.spyOn(host.bots,"posts").mockImplementation(()=>timeline);
  return {host,store,session,input,raw,first,task,turn,model,send,timeline,ack,lookup,bot,workspace,group};
}

function recordSends({host,store,input,send}:ReturnType<typeof setup>) {
  send.mockImplementation(async(sessionId,text,_,id)=>{
    const item=store.appendItem({...input,id:id!,sessionId,type:"user",text,messagePurpose:"work",delivery:"held"});
    host.bots.completion.validate(item);
    if (item.type==="user") store.replaceItem({...item,delivery:undefined});
    return {delivered:true,waiting:0};
  });
}

it("lets the model inspect both ends of a long answer and only the current turn's tool facts",async()=>{
  const {host,store,session,input,raw,first,model}=setup();
  store.appendItem({...input,id:"foreign",type:"tool",status:"completed",kind:"list",name:"list",summary:"其他轮次",raw:{...raw,turnId:"before"}});
  store.appendItem({...input,id:"check",type:"tool",status:"failed",kind:"command",name:"shell",summary:"命令摘要",exitCode:7,
    input:"命令参数",detail:"命令输出",cwd:"私有目录",raw});
  store.appendItem({...input,id:"edit",type:"tool",status:"completed",kind:"edit",name:"edit",summary:"修改明细",
    files:[{path:"图稿路径",change:"update",added:1,removed:0,diff:"代码片段"}],raw});
  const answer=["开头结论","API Key = private-value","~~~","原始代码","~~~","长段落".repeat(900),"末尾还要核对。"].join("\n");
  model.mockResolvedValueOnce('{"action":"continue"}');
  expect(await host.bots.completion.assess(session,answer,new AbortController().signal)).toBe("continue");
  const [call]=model.mock.calls[0]!;
  expect(call.instructions).toContain(botChatSkill("finish"));
  expect(call.instructions).toMatch(/amo_whoami[\s\S]*小秋/);
  expect(call.instructions).not.toContain("私人记忆");
  const payload=JSON.parse(call.text);
  expect(payload.原委托).toBe(first);
  expect(payload.执行人回复).toMatch(/^开头结论[\s\S]*末尾还要核对。$/);
  expect(payload.执行人回复.length).toBeLessThanOrEqual(1800);
  expect(payload.本轮工具记录).toMatchObject([{类型:"command",状态:"failed",退出码:7},{类型:"edit",状态:"completed",已记录文件变更:1}]);
  expect(call.text).not.toMatch(/private-value|原始代码|命令摘要|命令参数|命令输出|私有目录|图稿路径|代码片段/);
});

it.each(["progress","ack","withdraw","new-message","late-tool","interrupted","unclear"] as const)("rechecks the live timeline before following up (%s)",async mode=>{
  const {host,store,input,raw,task,first,model,send,timeline,lookup,ack,turn}=setup();
  store.appendItem({...input,id:"answer",type:"agent",markdown:"先核对上一版。",phase:"final_answer",streaming:false,raw});
  let finish!:(s:string)=>void;
  model.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
  model.mockResolvedValue('{"action":"report"}');
  host.bots.completion.watch(task.id,"operation",first);
  await vi.waitFor(()=>expect(model).toHaveBeenCalledOnce());
  if (mode==="ack") timeline.unshift(ack);
  else if (mode==="progress") timeline.unshift(...lookup("check","job"));
  else if (mode==="withdraw") timeline.unshift({...ack,acknowledgement:undefined,coordination:{...timeline[0]!.coordination!,rootId:ack.id,resolution:"withdrawn"}});
  else if (mode==="new-message") store.appendItem({...input,id:"next",type:"user",text:"另有安排"});
  else if (mode==="late-tool") store.appendItem({...input,id:"edit",type:"tool",name:"edit",summary:"稍后写入的结果",status:"completed",kind:"edit",raw});
  else if (mode==="interrupted" && turn.type==="turn") store.replaceItem({...turn,state:"interrupted"});
  finish(mode==="unclear" ? "我再想一想。" : '{"action":"report"}');
  await new Promise(resolve=>setImmediate(resolve));
  expect(send).toHaveBeenCalledTimes(mode==="progress"||mode==="ack" ? 1 : 0);
  if (mode==="progress" || mode==="ack") expect(model).toHaveBeenCalledTimes(2);
});

it.each(["continue","wait"] as const)("asks the model whether an ordinary later exchange changes the original job (%s)",async action=>{
  const {host,store,input,raw,task,first,model,send,timeline,lookup,session}=setup();
  store.appendItem({...input,id:"answer",type:"agent",markdown:"准备核对上一版。",phase:"final_answer",streaming:false,raw});
  const [summary,post]=lookup("later","job");
  post.coordination!.resolution=undefined;
  post.coordination!.progressRootId=undefined;
  post.text=action==="continue" ? "另一页尺寸是多少？" : "这张稿子先放着。";
  summary.replies[0]!.result=action==="continue" ? "另一页是宽屏。" : "收到，先暂停。";
  timeline.unshift(summary,post);
  model.mockResolvedValueOnce(JSON.stringify({action}));
  const completed=store.updateSession(session.id,{status:"completed"});
  host.bots.completion.watch(task.id,"operation",first);
  await new Promise(resolve=>setImmediate(resolve));
  expect(model).toHaveBeenCalledOnce();
  expect(JSON.parse(model.mock.calls[0]![0].text).原聊天后续对话).toMatchObject([{本人:post.text,回复:summary.replies[0]!.result}]);
  expect(send).toHaveBeenCalledTimes(action==="continue"?1:0);
  host.bots.completion.changed(completed);
  expect(model).toHaveBeenCalledOnce();
});

it("drops stale approval when a later exchange changes the scope during assessment",async()=>{
  const {host,store,input,raw,task,first,model,send,timeline,lookup}=setup();
  store.appendItem({...input,id:"answer",type:"agent",markdown:"我准备开工。",streaming:false,raw});
  model.mockImplementationOnce(async()=>{
    const [summary,post]=lookup("new","job");
    post.coordination!.resolution=undefined;
    post.text="先把方案拿来讨论，别再改。";
    timeline.unshift(summary,post);
    return '{"action":"continue"}';
  });
  host.bots.completion.watch(task.id,"operation",first);
  await new Promise(resolve=>setImmediate(resolve));
  expect(model).toHaveBeenCalledTimes(2);
  expect(JSON.parse(model.mock.calls[1]![0].text).原聊天后续对话[0].本人).toContain("别再改");
  expect(send).not.toHaveBeenCalled();
});

it("allows further follow-up on new evidence and refuses to loop on receipts of the same work",async()=>{
  const fixture=setup();
  const {host,store,input,raw,task,first,model,send,session}=fixture;
  store.appendItem({...input,id:"answer",type:"agent",markdown:"我先调整布局。",streaming:false,raw});
  model.mockResolvedValueOnce('{"action":"continue"}').mockResolvedValue('{"action":"report"}');
  recordSends(fixture);
  host.bots.completion.watch(task.id,"operation",first);
  await new Promise(resolve=>setImmediate(resolve));
  expect(send).toHaveBeenCalledOnce();
  for (const id of ["second","third"]) {
    const turnId="turn-"+id;
    store.appendItem({...input,id,type:"turn",turnId,state:"completed",startedAt:at,endedAt:at});
    store.appendItem({...input,id:"tool-"+id,type:"tool",status:"completed",kind:"edit",name:"edit",summary:"布局",
      files:[{path:"图稿",change:"update",added:1,removed:0,diff:"已修改"}],raw:{...raw,turnId}});
    store.appendItem({...input,id:"reply-"+id,type:"agent",markdown:"已经处理完了。",streaming:false,raw:{...raw,turnId}});
    host.bots.completion.changed(session);
    await new Promise(resolve=>setImmediate(resolve));
    expect(send).toHaveBeenCalledTimes(2);
  }
  expect(send.mock.calls[1]![1]).toContain("只补齐正式交付");
  expect(send.mock.calls[1]![3]).not.toBe(send.mock.calls[0]![3]);
  expect(model).toHaveBeenCalledTimes(2);
  expect(JSON.parse(model.mock.calls[1]![0].text).此前跟进).toMatchObject([{操作:"continue",当时回复:"我先调整布局。"}]);
  expect(commissionReply(store,session.id,item=>item.id==="request")).toMatchObject({round:3,text:"已经处理完了。"});
});

it.each(["exact","forged-suffix","foreign-turn","human","device","pending","replayed"] as const)("proves the origin of later work replies before showing them (%s)",mode=>{
  const {store,session,input,raw,task}=setup();
  const first=completionMessageId(task.id,session.id,"first",true);
  store.appendItem({...input,id:first,type:"user",text:"第一轮跟进",messagePurpose:"work"});
  store.appendItem({...input,id:"second",type:"turn",turnId:"two",state:"completed",startedAt:at,endedAt:at});
  const id=completionMessageId(task.id,session.id,mode==="foreign-turn" ? "wrong" : "second",false)+(mode==="forged-suffix"?"-arbitrary":"");
  store.appendItem({...input,id,type:"user",text:"第二轮跟进",messagePurpose:"work",fromPerson:mode==="human",
    ...(mode==="device" ? {queuedFromDevice:{account:"test",device:"other"}} : {}),
    ...(mode==="replayed" ? {raw:{...raw,turnId:"two"}} : {})});
  store.appendItem({...input,id:"third",type:"turn",turnId:"three",state:"completed",startedAt:at,endedAt:at});
  store.appendItem({...input,id:"agent",type:"agent",markdown:"先展示宽屏样稿吗？\nAPI Key = private-value\n> 这是引用，不是本次操作。\nE:\\Private\\report.txt",streaming:false,raw:{...raw,turnId:"three"}});
  if (mode==="pending") store.appendItem({...input,id:"ask",type:"question",state:"pending",source:"codex-async"});
  const verified=commissionReply(store,session.id,item=>item.id==="request");
  if (mode!=="exact") return expect(verified).toBeUndefined();
  expect(verified).toMatchObject({round:3});
  const context=answerForModel(verified);
  expect(context?.内容).toContain("先展示宽屏样稿吗");
  expect(JSON.stringify(context)).not.toMatch(/private-value|Private|这是引用|i-chat-completion/);
});

it.each(["active","paused","usageLimited","budgetLimited","blocked","complete",null] as const)("respects native goal ownership and budgets (%s)",async status=>{
  const {host,store,input,raw,task,first,model,send,session}=setup();
  store.updateSession(session.id,{goal:status ? {threadId:"local",objective:"按约定执行",status,tokenBudget:50,tokensUsed:50,
    timeUsedSeconds:2,createdAt:10,updatedAt:12} : null});
  store.appendItem({...input,id:"answer",type:"agent",markdown:"计划开始处理。",streaming:false,raw});
  model.mockResolvedValue('{"action":"continue"}');
  host.bots.completion.watch(task.id,"operation",first);
  await new Promise(resolve=>setImmediate(resolve));
  const expected=status===null || status==="complete" ? 1 : 0;
  expect(model).toHaveBeenCalledTimes(expected);
  expect(send).toHaveBeenCalledTimes(expected);
});

it("does not wake a session waiting for a native decision even if its status was already reset",async()=>{
  const {host,store,input,raw,task,first,model,send}=setup();
  store.appendItem({...input,id:"answer",type:"agent",markdown:"继续处理。",streaming:false,raw});
  store.appendItem({...input,id:"ask",type:"question",source:"codex-async",state:"pending",questions:[{id:"a",question:"确认范围",options:[],multiSelect:false}]});
  host.bots.completion.watch(task.id,"operation",first);
  await new Promise(resolve=>setImmediate(resolve));
  expect(model).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it("limits repeated assessments including retries and gives a new commission its own budget",async()=>{
  const fixture=setup();
  const {host,store,input,raw,task,first,model,send,session,bot,group,workspace,timeline,lookup}=fixture;
  recordSends(fixture);
  store.appendItem({...input,id:"answer",type:"agent",markdown:"开始核对。",streaming:false,raw});
  model.mockImplementationOnce(async()=>{
    timeline.unshift(...lookup("status","job"));
    return '{"action":"continue"}';
  }).mockResolvedValue('{"action":"continue"}');
  host.bots.completion.watch(task.id,"operation",first);
  await new Promise(resolve=>setImmediate(resolve));
  for (let index=0;index<15;index++) {
    const turnId="turn-"+index;
    store.appendItem({...input,id:"round-"+index,type:"turn",turnId,state:"completed",startedAt:at,endedAt:at});
    store.appendItem({...input,id:"check-"+index,type:"tool",status:"completed",kind:"command",name:"shell",
      summary:"核对文件",input:"file-"+index,exitCode:0,raw:{...raw,turnId}});
    store.appendItem({...input,id:"reply-"+index,type:"agent",markdown:"还要继续。",streaming:false,raw:{...raw,turnId}});
    host.bots.completion.changed(session);
    await new Promise(resolve=>setImmediate(resolve));
  }
  expect(model).toHaveBeenCalledTimes(12);
  expect(send).toHaveBeenCalledTimes(11);
  const next=store.createTask({title:"另一版",workspaceId:workspace.id,column:"doing"});
  saveTaskExecutor(store,next.id,host.tasks.botExecutor(bot.id));
  store.setKv(BOT_COMMISSION_PREFIX+next.id,"1");
  rememberContact(store,next.id,{kind:"group",id:group.id,postId:"another"});
  const origin=room(workspace.id).job;
  timeline.unshift({...origin,id:"another",coordination:{...origin.coordination!,rootId:"another",priorId:"status"}});
  const fresh=store.createSession({...session,id:undefined,taskId:next.id,runtimeRef:"fresh"});
  store.appendItem({...input,sessionId:fresh.id,id:"fresh-input",type:"user",text:first});
  store.appendItem({...input,sessionId:fresh.id,id:"fresh-turn",type:"turn",turnId:"fresh",state:"completed",startedAt:at,endedAt:at});
  store.appendItem({...input,sessionId:fresh.id,id:"fresh-final",type:"agent",markdown:"先看布局。",streaming:false,raw:{...raw,turnId:"fresh"}});
  host.bots.completion.watch(next.id,"another",first);
  await new Promise(resolve=>setImmediate(resolve));
  expect(model).toHaveBeenCalledTimes(13);
  expect(send.mock.calls.at(-1)?.[0]).toBe(fresh.id);
});

it.each(["unrelated","withdraw","revoked","forwarded","different-project"] as const)("checks the personal commission against its own later conversation (%s)",async mode=>{
  const {host,store,model,send,bot,workspace}=setup();
  const chat=await host.bots.home(bot.id);
  const work=host.bots.work;
  let decide!:(reply:string)=>void;
  model.mockResolvedValueOnce(JSON.stringify({action:"assign",kind:"execute",changesAllowed:true,useWorktree:false,title:"核对版式"}))
    .mockImplementationOnce(()=>new Promise(resolve=>{decide=resolve;}))
    .mockResolvedValue(mode==="unrelated" ? '{"action":"continue"}' : '{"action":"wait"}');
  const draft={sessionId:chat.id,text:"微调版式并核对",operationId:"personal"};
  const plan=await simulateTool(work,bot.id,draft);
  const receipt=await work.dispatchHome(bot.id,{...draft,conversationId:plan.conversationId,action:"execute",confirm:true,revision:plan.revision},
    ()=>{throw Error("unexpected lead");});
  await vi.waitFor(()=>expect(decide).toBeDefined(),{timeout:8000});
  const source={sessionId:chat.id,createdAt:at};
  if (mode==="revoked") work.revokeHomeGrant(bot.id,{kind:"execute",workspaceId:workspace.id});
  else if (mode==="different-project") store.appendItem({...source,type:"notice",id:"bot-dialogue:foreign",level:"info",message:"别的项目",
    botConversation:{kind:"answer",botId:bot.id,workspaceId:"other",binding:"other",reply:"其他项目的私有资料"}});
  else {
    const raw={runtime:"codex" as const,turnId:"other",method:"mock"};
    store.appendItem({...source,type:"user",id:"other-message",fromPerson:true,desktopInput:true,raw,
      text:mode==="unrelated" ? "另外，另一页尺寸如何？" : "先暂停版式工作",...(mode==="forwarded" ? {relayFromSessionId:"elsewhere"} : {})});
    store.appendItem({...source,type:"turn",id:"other-turn",state:"completed",turnId:"other",startedAt:at,endedAt:at});
    store.appendItem({...source,type:"agent",id:"other-answer",markdown:"已收到这条消息。",streaming:false,raw});
  }
  decide('{"action":"continue"}');
  await new Promise(resolve=>setImmediate(resolve));
  const checks=model.mock.calls.map(([c])=>JSON.parse(c.text)).filter(c=>c.收尾核对);
  expect(checks).toHaveLength(mode==="unrelated" || mode==="withdraw" ? 2 : 1);
  if (checks.length>1) expect(checks[1].原聊天后续对话).toMatchObject([{回复:"已收到这条消息。"}]);
  const calls=send.mock.calls.filter(args=>args[3]?.startsWith("i-chat-completion-"));
  expect(calls).toHaveLength(mode==="unrelated" ? 1 : 0);
  if (mode==="unrelated") expect(store.getSession(calls[0]![0])?.taskId).toBe(receipt.taskId);
},15000);

it("returns a confirmed DeepSeek follow-up question to its original chat and binds the next answer to that turn",async()=>{
  const root=mkdtempSync(join(tmpdir(),"amo-finish-direct-"));
  const mock=await startMockAnthropic({script:({lastUserText:text})=>{
    if (text.includes('"可用项目":')) return {kind:"text",text:JSON.stringify(JSON.parse(text).近期交办.length ?
      {action:"append",job:1,changesAllowed:true} : {action:"assign",kind:"execute",changesAllowed:true,useWorktree:false,title:"绘制稿件"})};
    if (text.includes('"收尾核对":true')) return {kind:"text",text:'{"action":"continue"}'};
    if (text.includes("上轮停在了计划")) return {kind:"text",text:"先做视觉样稿给你看吗？"};
    return {kind:"text",text:"我会先整理一下。"};
  }});
  const store=new Store(join(root,"studio.db"));
  const profiles:ModelProfile[]=[{id:"mock-direct",label:"模拟直连",runtime:"deepseek",model:"deepseek-flash",provider:null}];
  const runtime=new DeepSeekRuntime(store,profiles,{credentials:{read:()=>"test-key"},client:key=>deepSeekClient(key,mock.baseUrl),
    tools:sessionId=>amoToolsFor(host,{sessionId}),skills:{home:root,env:{}}});
  const host:HostService=new HostService(store,runtime,profiles,{commonDir:join(root,"common")});
  cleanup.push(async()=>{host.duty.stop();await host.stopWorkflows();await runtime.closeAll();await mock.close();store.close();await removeTempDir(root);});
  const workspace=store.addWorkspace({name:"虚构项目",path:root});
  const bot=host.bots.save({name:"小夏",workspaceId:workspace.id,profileId:"mock-direct",enabled:true,executionMode:"full",purpose:"制作样稿",memory:""});
  const chat=await host.bots.home(bot.id);
  const draft={sessionId:chat.id,operationId:"test",text:"做个示例稿。"};
  const plan=await simulateTool(host.bots.work,bot.id,draft);
  const receipt=await host.bots.work.dispatchHome(bot.id,{...draft,action:"execute",confirm:true,conversationId:plan.conversationId,revision:plan.revision},
    ()=>{throw Error("unexpected lead");});
  const sessionId=store.listSessions({taskId:receipt.taskId})[0]!.id;
  await vi.waitFor(()=>expect(store.findItems(sessionId,"turn")).toHaveLength(2),{timeout:7000});
  await vi.waitFor(()=>expect(store.getSession(sessionId)?.status).not.toBe("running"));
  expect(store.findItems(sessionId,"turn").map(t=>t.type==="turn" ? t.error??t.state : null)).toEqual(["completed","completed"]);
  expect(store.getSession(sessionId)?.status).toBe("completed");
  expect(mock.requests.filter(r=>r.lastUserText.includes('"收尾核对":true'))).toHaveLength(1);
  expect(store.findItems(sessionId,"user")).toHaveLength(2);
  expect(host.bots.work.board(bot.id,{conversationReplies:true}).cards[0]?.conversationReply?.text).toBe("先做视觉样稿给你看吗？");
  const answer={sessionId:chat.id,operationId:"answer",text:"对的，你安排吧。"};
  const plan2=await simulateTool(host.bots.work,bot.id,answer);
  expect(plan2.appendTaskId).toBe(receipt.taskId);
  const page=JSON.parse(mock.requests.at(-1)!.lastUserText);
  expect(page.近期交办[0].执行人最新回复).toMatchObject({回合:2,内容:"先做视觉样稿给你看吗？"});
  const latest=store.findItems(sessionId,"agent",{},{newest:true,limit:1})[0]!;
  if (latest.type!=="agent") throw Error("missing direct reply");
  store.replaceItem({...latest,markdown:"已改问标题颜色。"});
  const append=(p:typeof plan2)=>host.bots.work.dispatchHome(bot.id,{...answer,action:"append",taskId:receipt.taskId,conversationId:p.conversationId,
    revision:p.revision},()=>{throw Error("unexpected lead");});
  await expect(append(plan2)).rejects.toThrow(/变化/);
  expect(store.findItems(sessionId,"user")).toHaveLength(2);
  const updated=await simulateTool(host.bots.work,bot.id,answer);
  await expect(append(updated)).resolves.toMatchObject({taskId:receipt.taskId,repeated:false});
  await vi.waitFor(()=>expect(store.findItems(sessionId,"user").at(-1)).toMatchObject({text:answer.text}));
  expect(store.findItems(chat.id,"notice").filter(r=>r.id.startsWith("bot-assignment:"))).toHaveLength(1);
},15000);
