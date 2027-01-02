import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ModelProfile, Session, SessionItem, StudioBot, Workspace } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { CodexRuntime } from "../../host-runtimes.js";
import { amoToolsFor } from "../../mcp/tools.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { setWorkspaceAllowedBots } from "../../store/workspace-bots.js";

const profiles: ModelProfile[] = [{ id:"chat-tools", runtime:"codex", label:"测试", provider:null, model:"example" }];
let root:string, store:Store, servers:FakeServers, host:HostService, bot:StudioBot, chat:Session, project:Workspace;
const path=()=>join(project.path,"cards.txt");
const text="把它改成宽屏。";
const edit={action:"operate",changesAllowed:true,step:{tool:"edit",path:"cards.txt",before:"竖屏",after:"宽屏"}};
const read={action:"operate",step:{tool:"read",path:"cards.txt"}};
const work=()=>host.bots.work;
const pending=()=>work().pendingApproval(bot.id,chat.id);
const git=(...args:string[])=>execFileSync("git",["-c","user.name=Fixture","-c","user.email=test@example.invalid","-c","commit.gpgsign=false",...args],{cwd:project.path,encoding:"utf8",windowsHide:true}).trim();

beforeEach(async()=>{
  root=mkdtempSync(join(tmpdir(),"amo-personal-chat-tools-"));
  store=new Store(join(root,"studio.db"));
  servers=new FakeServers(profiles);
  host=new HostService(store,new CodexRuntime({store,servers,profiles}),profiles,{commonDir:join(root,"common")});
  mkdirSync(join(root,"cards"));
  project=host.projects.addWorkspace({path:join(root,"cards"),name:"卡册"});
  writeFileSync(path(),"竖屏");
  bot=host.bots.save({name:"小舟",purpose:"界面",memory:"",profileId:profiles[0]!.id,workspaceId:project.id,executionMode:"standard",enabled:true});
  chat=await host.bots.home(bot.id);
  vi.spyOn(host.runtime,"replyOnly").mockRejectedValue(Error("private chat must never consult a second model"));
});
afterEach(async()=>{
  try {
    expect(host.runtime.replyOnly).not.toHaveBeenCalled();
    expect(work().board(bot.id).cards).toHaveLength(0);
  } finally {
    await host.stopWorkflows(); await servers.close(); store.close(); await removeTempDir(root);
  }
});

function deliver(id="first",body=text,overrides:Partial<Extract<SessionItem,{type:"user"}>>={}) {
  const input={sessionId:chat.id,createdAt:new Date().toISOString()};
  const turn=store.appendItem({...input,id:"turn-"+id,type:"turn",turnId:id,state:"running",startedAt:input.createdAt});
  const user=store.appendItem({...input,id:"user-"+id,type:"user",text:body,desktopInput:true,fromPerson:true,raw:{runtime:"codex",method:"chat",turnId:id},...overrides});
  if (turn.type!=="turn" || user.type!=="user") throw Error("missing fixture turn");
  return {turn,user};
}
async function call(name:"bot_chat_context"|"bot_chat_action",args:Record<string,unknown>,error?:RegExp) {
  const entry=amoToolsFor(host,{sessionId:chat.id}).find(t=>t.name===name)!;
  expect(entry.autoApprove).toBe(true);
  const result=await entry.run(args);
  const value=result.content[0]!.text;
  if (error) {
    expect(result.isError,value).toBe(true);
    expect(value).toMatch(error);
    return {};
  }
  expect(result.isError,value).toBeFalsy();
  return JSON.parse(value);
}
const context=(args={},error?:RegExp)=>call("bot_chat_context",args,error);
const action=(version:string,tool:object,error?:RegExp)=>call("bot_chat_action",{version,tool},error);
const confirm=({request,preview}:NonNullable<ReturnType<typeof pending>>)=>work().dispatchHome(bot.id,
  {...request,revision:preview.revision,confirm:true,action:preview.kind},()=>{throw Error("no work card");});

it("exposes no actionable draft and gives only the actual recipient its current message, history and version",async()=>{
  await context({},/当前私聊/);
  const {turn,user}=deliver("first","要改成宽屏吗？");
  const facts=await context();
  expect(facts).toMatchObject({本人:user.text,项目:project.name,上下文:[],可用项目:[{编号:1,当前:true,名称:project.name}]});
  expect(facts.工具说明).toContain("bot_chat_action");
  expect(facts.version).toHaveLength(64);
  store.appendItem({id:"proposal",type:"agent",sessionId:chat.id,createdAt:user.createdAt,streaming:false,markdown:"可以用宽屏三栏。",raw:user.raw});
  store.replaceItem({...turn,state:"completed",endedAt:user.createdAt});
  await action(facts.version,edit,/当前私聊/);
  deliver("next","按这个改。");
  const next=await context();
  expect(next.上下文).toEqual([{本人:user.text,回复:"可以用宽屏三栏。"}]);
  expect(next.version).not.toBe(facts.version);
  await action(facts.version,edit,/变化/);
  expect(pending()).toBeNull();
  expect(readFileSync(path(),"utf8")).toBe("竖屏");
});

it.each([{desktopInput:undefined},{fromPerson:false},{queuedFromDevice:{account:"fixture",device:"paired"}},{relayFromSessionId:"elsewhere"},{queueCancelled:true},
  {id:"bot-request:forwarded"},{messagePurpose:"notification" as const},{raw:{runtime:"codex" as const,method:"chat",turnId:"other"}}])
("refuses to borrow authority from an indirect or unconsumed message %j",async overrides=>{
  deliver("first",text,overrides);
  await context({},/当前私聊|未送达/);
  await action("0".repeat(64),edit,/当前私聊|未送达/);
  expect(pending()).toBeNull();
});

it("keeps identical words in chat until the recipient requests a tool, deduplicates reads and binds the one write to its actual parameters",async()=>{
  deliver();
  const {version}=await context();
  expect(pending()).toBeNull();
  const [first,retry]=await Promise.all([action(version,read),action(version,read)]);
  expect(first.operationId).toMatch(/^chat-/);
  expect(retry).toMatchObject({operationId:first.operationId,version});
  expect(first.detail).toContain("竖屏");
  expect(retry).toMatchObject({repeated:true,detail:first.detail});
  expect(pending()).toBeNull();
  const submitted=await action(version,edit);
  expect(submitted).toMatchObject({status:"waiting",version});
  expect(submitted.operationId).not.toBe(first.operationId);
  expect((await context()).operation).toEqual({operationId:submitted.operationId,phase:"waiting"});
  const approval=pending()!;
  expect(approval.preview.inlineOperation).toBe("edit");
  expect(await action(version,edit)).toMatchObject({status:"waiting"});
  expect(pending()?.requestId).toBe(approval.requestId);
  const other={...edit,step:{...edit.step,after:"另一版"}};
  await action(version,other,/待确认/);
  expect(readFileSync(path(),"utf8")).toBe("竖屏");
  await confirm(approval);
  expect(readFileSync(path(),"utf8")).toBe("宽屏");
  expect(await action(version,edit)).toMatchObject({repeated:true,operationId:submitted.operationId});
  expect((await context()).operation).toEqual({operationId:submitted.operationId,phase:"recorded"});
  await action(version,other,/变化|其他要求/);
  expect(store.findItems(chat.id,"notice").filter(i=>i.type==="notice" && i.botSourceItemId==="user-first")).toHaveLength(2);
});

it.each(["cancel","replace","next","revoke","retire"] as const)("invalidates an outstanding write after %s",async reason=>{
  const {user}=deliver();
  const {version}=await context();
  await action(version,edit);
  const approval=pending()!;
  expect(work().pendingApproval(bot.id,"some-other-chat")).toBeNull();
  if (reason==="cancel") {
    work().cancelResolution(bot.id,approval.requestId);
    expect((await context()).operation.phase).toBe("cancelled");
    await action(version,edit,/取消/);
  } else if (reason==="replace") store.replaceItem({...user,text:"不要改。"});
  else if (reason==="next") deliver("second","不用改了。");
  else if (reason==="revoke") setWorkspaceAllowedBots(store,project.id,["another"]);
  else store.archiveSubtree(chat.id);
  await expect(confirm(approval)).rejects.toThrow();
  expect(pending()).toBeNull();
  expect(readFileSync(path(),"utf8")).toBe("竖屏");
});

it("keeps the selected checkout when reopening approval and refuses the earlier window's revision",async()=>{
  deliver();
  const {version}=await context();
  const request={action:"assign",kind:"execute",changesAllowed:false,title:"卡册评估",useWorktree:false};
  await action(version,request);
  const original=pending()!;
  expect(original.preview.execution?.useWorktree).toBe(false);
  const change={...original.request,useWorktree:true};
  const plan=work().homePreview(bot.id,change);
  expect(plan.execution?.useWorktree).toBe(true);
  expect(plan.revision).not.toBe(original.preview.revision);
  expect(pending()).toMatchObject({requestId:original.requestId,request:change,preview:{revision:plan.revision}});
  await expect(confirm(original)).rejects.toThrow("重新核对");
  expect(pending()?.preview.revision).toBe(plan.revision);
  work().cancelResolution(bot.id,original.requestId);
  expect(pending()).toBeNull();
});

it("returns a missing project to the recipient and permits a corrected tool call on the same message",async()=>{
  deliver();
  const {version}=await context();
  await action(version,{...edit,project:77},/目标项目/);
  expect(pending()).toBeNull();
  expect(store.findItems(chat.id,"notice").filter(i=>i.type==="notice" && i.botConversation)).toHaveLength(0);
  await action(version,{...edit,project:1});
  expect(pending()?.preview.project?.id).toBe(project.id);
  work().cancelResolution(bot.id,pending()!.requestId);
});

it("requires the same Git manifest and current rights before even offering approval",async()=>{
  git("init","-q","-b","main"); git("add","cards.txt"); git("commit","-qm","base");
  const before=git("rev-parse","HEAD");
  writeFileSync(path(),"宽屏");
  deliver("commit","只提交这次的卡册修改。");
  const {version}=await context();
  const {manifest}=await context({version,gitProject:1});
  const tool={action:"assign",kind:"commit",changesAllowed:true};
  const commit={manifest,selection:{mode:"files",files:[1],message:"调整卡册"}};
  await action(version,tool,/manifest/);
  writeFileSync(path(),"宽屏第三版");
  await call("bot_chat_action",{version,tool,commit},/清单已变化/);
  expect(pending()).toBeNull();
  setWorkspaceAllowedBots(store,project.id,["another"]);
  await context({version,gitProject:1},/变化|可见/);
  expect(git("rev-parse","HEAD")).toBe(before);
  expect(git("diff","--cached","--name-only")).toBe("");
  expect(readFileSync(path(),"utf8")).toBe("宽屏第三版");
});
