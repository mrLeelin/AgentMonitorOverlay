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

let expectedCards=0;
beforeEach(async()=>{
  expectedCards=0;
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
    expect(work().board(bot.id).cards).toHaveLength(expectedCards);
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

it.each([false,true])("starts one private commission without a grant and replays its receipt (write %s)",async changesAllowed=>{
  vi.spyOn(host.bots.completion,"watch").mockImplementation(()=>{});
  deliver("new","在原目录处理这次卡册工作");
  const {version}=await context();
  const tool={action:"assign",kind:"execute",title:"处理卡册",changesAllowed,useWorktree:false};
  const receipt=await action(version,tool);
  expectedCards=1;
  expect(receipt.taskId).toBeTruthy();
  expect(pending()).toBeNull();
  expect(work().homeGrants(bot.id)).toEqual([]);
  expect(await action(version,tool)).toMatchObject({taskId:receipt.taskId,repeated:true});
  const session=store.listSessions({taskId:receipt.taskId})[0]!;
  expect(session.options.permission).toBe(changesAllowed?"workspace-write":"read-only");
  expect(store.getTask(receipt.taskId)?.workspaceId).toBe(project.id);
});

it.each(["read-only","standard"] as const)("does not borrow broader access in a %s temporary chat",async mode=>{
  chat=await host.bots.newChat(bot.id,{id:"temporary",text:"只聊当前方案"});
  await vi.waitFor(()=>expect(store.getSession(chat.id)?.status).toBe("idle"));
  if (mode==="read-only") store.updateSession(chat.id,{options:{...chat.options,executionMode:mode,permission:"read-only"}});
  host.bots.save({changes:{executionMode:"full"}},bot.id);
  deliver("later","调整卡册");
  const {version}=await context();
  for(const kind of ["lead","execute"])
    await action(version,{action:"assign",kind,changesAllowed:true,title:"调整卡册",useWorktree:false},/当前聊天不能/);
  expect(pending()).toBeNull();
  expect(work().homeGrants(bot.id)).toEqual([]);
});

it("does not silently exclude uncommitted changes or switch to the original directory",async()=>{
  git("init");git("add",".");git("commit","-m","base");
  writeFileSync(path(),"未提交");
  deliver();
  const answer=await action((await context()).version,{action:"assign",kind:"execute",title:"处理卡册",changesAllowed:true});
  expect(answer).toMatchObject({kind:"clarify",reply:expect.stringContaining("未提交")});
  expect(pending()).toBeNull();
  expect(readFileSync(path(),"utf8")).toBe("未提交");
});

it("keeps the selected checkout when reopening approval and refuses the earlier window's revision",async()=>{
  deliver();
  const {version}=await context();
  const request={action:"assign",kind:"execute",changesAllowed:false,title:"卡册评估",useWorktree:false,confirmFirst:true};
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

async function firstBatch(single=false) {
  git("init","-q","-b","main");
  git("config","user.name","Fixture");
  git("config","user.email","test@example.invalid");
  git("config","commit.gpgsign","false");
  git("add","cards.txt"); git("commit","-qm","base");
  writeFileSync(path(),"宽屏");
  writeFileSync(join(project.path,"second.txt"),"第二批");
  deliver("batch",single?"只提交卡册":"把这两项分别提交到本地。");
  const {version,可用项目}=await context();
  const number=可用项目.find((p:{名称:string})=>p.名称===project.name).编号;
  const list=()=>context({version,gitProject:number});
  const send=(manifest:string,previous:string|null,error?:RegExp)=>call("bot_chat_action",{version,
    tool:{action:"assign",kind:"commit",changesAllowed:true,project:number},
    commit:{manifest,...(single && previous===null?{}:{previous}),selection:{mode:"files",files:[1],message:previous?"第二批":"第一批"}}},error);
  const {manifest}=await list();
  await send(manifest,"0".repeat(40),/变化|核对/);
  expect(await send(manifest,null)).toMatchObject({status:"waiting"});
  const first=pending()!;
  await confirm(first);
  const sha=git("rev-parse","HEAD");
  expect(git("show","--format=","--name-only")).toBe("cards.txt");
  expect(await send(manifest,null)).toMatchObject({repeated:true});
  const next=await list();
  expect(next.previous).toBe(single?undefined:sha);
  if (!single) await send(manifest,sha,/清单已变化/);
  return {first,sha,version,number,list,second:(error?:RegExp)=>send(next.manifest,sha,error)};
}

it("requires separate content review even with full access",async()=>{
  host.bots.save({changes:{executionMode:"full"}},bot.id);
  git("init","-q","-b","main");
  git("add","cards.txt"); git("commit","-qm","base");
  const sensitive="sk-proj-"+"r9Yk".repeat(10);
  writeFileSync(path(),"token="+sensitive);
  deliver("review","分两笔提交，先提交卡册");
  const {version}=await context();
  const list=await context({version,gitProject:1});
  expect(JSON.stringify(list)).not.toContain(sensitive);
  const result=await call("bot_chat_action",{version,tool:{action:"assign",kind:"commit",changesAllowed:true},
    commit:{manifest:list.manifest,previous:null,selection:{mode:"files",files:[1],message:"卡册"}}});
  expect(result.status).toBe("waiting");
  expect(pending()?.preview.context).toContain("敏感信息");
  expect(git("rev-list","--count","HEAD")).toBe("1");
});

it("keeps explicit confirmation for ordinary files with full access",async()=>{
  host.bots.save({changes:{executionMode:"full"}},bot.id);
  git("init","-q","-b","main");
  git("add","cards.txt"); git("commit","-qm","base");
  writeFileSync(path(),"type Input = {token: string}");
  deliver("explicit","提交前让我确认。");
  const {version}=await context();
  const {manifest}=await context({version,gitProject:1});
  const result=await call("bot_chat_action",{version,tool:{action:"assign",kind:"commit",changesAllowed:true,confirmFirst:true},
    commit:{manifest,selection:{mode:"files",files:[1],message:"调整接口"}}});
  expect(result.status).toBe("waiting");
  expect(pending()?.preview.context).not.toContain("敏感信息");
  expect(git("rev-list","--count","HEAD")).toBe("1");
});

it("auto-commits only ordinary files and waits once for a mixed staged batch",async()=>{
  host.bots.save({changes:{executionMode:"full"}},bot.id);
  git("init","-q","-b","main");
  git("config","user.name","Fixture"); git("config","user.email","test@example.invalid");
  git("config","commit.gpgsign","false");
  git("add","cards.txt"); git("commit","-qm","base");
  writeFileSync(path(),"task-abcdefghijklmnop");
  writeFileSync(join(project.path,"review.test.ts"),'const token = "fixture-only";');
  writeFileSync(join(project.path,"guide.md"),"password = <YOUR_PASSWORD>");
  const value="github_pat_"+"6qXa".repeat(15);
  writeFileSync(join(project.path,"other.spec.ts"),value);
  writeFileSync(join(project.path,"other.md"),"ordinary");
  git("add","other.spec.ts","other.md");
  deliver("mixed","分两批提交，先未暂存，再暂存。");
  const {version}=await context();
  const list=()=>context({version,gitProject:1});
  const tool={action:"assign",kind:"commit",changesAllowed:true};
  const first=await list();
  const files=first.仓库.files.filter((f:{staged:string})=>!f.staged).map((f:{id:number})=>f.id);
  expect(files).toHaveLength(3);
  await call("bot_chat_action",{version,tool,commit:{manifest:first.manifest,previous:null,selection:{mode:"files",files,message:"普通改动"}}});
  expect(pending()).toBeNull();
  expect(git("show","--format=","--name-only").split("\n")).toEqual(["cards.txt","guide.md","review.test.ts"]);
  const next=await list();
  expect(next.previous).toBe(git("rev-parse","HEAD"));
  const args={version,tool,commit:{manifest:next.manifest,previous:next.previous,selection:{mode:"staged",message:"暂存改动"}}};
  const result=await call("bot_chat_action",args);
  expect(result.status).toBe("waiting");
  const approval=pending()!;
  expect(approval.preview.context).toContain("敏感信息");
  expect(JSON.stringify([first,next,result,approval])).not.toContain(value);
  expect((await call("bot_chat_action",args)).status).toBe("waiting");
  expect(pending()?.requestId).toBe(approval.requestId);
  expect(git("rev-parse","HEAD")).toBe(next.previous);
  work().cancelResolution(bot.id,approval.requestId);
  await call("bot_chat_action",args,/已取消/);
  expect(git("rev-list","--count","HEAD")).toBe("2");
});

it("does not upgrade an ordinary commit to a batch",async()=>{
  const {second,sha}=await firstBatch(true);
  await second(/变化|核对/);
  expect(pending()).toBeNull();
  expect(git("rev-parse","HEAD")).toBe(sha);
});

it("rejects a different project and a different branch at the same SHA",async()=>{
  const other=join(root,"other");
  mkdirSync(other);
  host.projects.addWorkspace({path:other,name:"其他"});
  const {version,number,sha,list}=await firstBatch();
  const {manifest}=await list();
  const tool={action:"assign",kind:"commit",changesAllowed:true,project:number===1?2:1};
  await call("bot_chat_action",{tool,version,commit:{manifest,previous:sha,selection:{mode:"files",files:[1],message:"不能换项目"}}},/变化|核对/);
  git("branch","alternate");
  git("symbolic-ref","HEAD","refs/heads/alternate");
  await context({version,gitProject:number},/变化|核对/);
  expect(pending()).toBeNull();
  expect(git("rev-parse","HEAD")).toBe(sha);
});

it("chains two local commits, serializes retries and never transfers approval",async()=>{
  const {first,sha,second}=await firstBatch();
  const [a,b]=await Promise.all([second(),second()]);
  expect(a.status).toBe("waiting");
  expect(b.operationId).toBe(a.operationId);
  const approval=pending()!;
  expect(approval.requestId).not.toBe(first.requestId);
  expect(approval.request.operationId).not.toBe(first.request.operationId);
  expect((await context()).operation.phase).toBe("waiting");
  await confirm(approval);
  expect(git("rev-parse","HEAD^")).toBe(sha);
  expect(git("show","--format=","--name-only")).toBe("second.txt");
  expect(await second()).toMatchObject({repeated:true,reply:expect.stringContaining(git("rev-parse","HEAD"))});
  expect(git("rev-list","--count","HEAD")).toBe("3");
  expect((await context()).operation).toMatchObject({operationId:a.operationId,phase:"recorded",previous:git("rev-parse","HEAD")});
});

it.each(["cancel","revoke","change"] as const)("stops a pending second batch on %s",async reason=>{
  const {sha,second}=await firstBatch();
  await second();
  const approval=pending()!;
  if (reason==="cancel") {
    work().cancelResolution(bot.id,approval.requestId);
    await second(/已取消/);
    expect((await context()).operation.phase).toBe("cancelled");
  } else if (reason==="revoke") setWorkspaceAllowedBots(store,project.id,["another"]);
  else writeFileSync(join(project.path,"second.txt"),"审批后又修改");
  await expect(confirm(approval)).rejects.toThrow();
  expect(git("rev-parse","HEAD")).toBe(sha);
  expect(git("diff","--cached","--name-only")).toBe("");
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
