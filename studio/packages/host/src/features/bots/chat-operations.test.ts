import { simulateTool } from "./chat-tools.test-support.js";
import { existsSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach,beforeEach,expect,it,vi } from "vitest";
import { withFileRefs,type ModelProfile,type Session,type StudioBot,type Workspace } from "@amo-studio/protocol";
import { removeTempDir,TINY_PNG_BASE64 } from "@amo-studio/testkit";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { setWorkspaceAllowedBots } from "../../store/workspace-bots.js";
import { readExecutionPolicy,saveExecutionPolicy } from "../../store/execution-policy.js";
import { withRecall } from "./chat-recall.js";
import { chatWindow } from "./chat-window.js";
import { chatAccess,chatWriteNeedsApproval } from "./chat-access.js";

let folder:string,store:Store,project:Workspace,servers:FakeServers,host:HostService,bot:StudioBot,chat:Session;
const profiles:ModelProfile[]=[{id:"actions",runtime:"codex",label:"测试",provider:null,model:"example"}];
const responses:object[]=[],requests:string[]=[];
beforeEach(async()=>{
  folder=mkdtempSync(join(tmpdir(),"amo-bot-actions-"));
  store=new Store(join(folder,"db.sqlite"));
  servers=new FakeServers(profiles);
  host=new HostService(store,new CodexRuntime({store,servers,profiles}),profiles,{commonDir:join(folder,"common")});
  const path=join(folder,"project");
  mkdirSync(path);
  project=host.projects.addWorkspace({path,name:"书架"});
  bot=host.bots.save({name:"助理",purpose:"整理书架",profileId:"actions",workspaceId:project.id,enabled:true,memory:"",executionMode:"standard"});
  chat=await host.bots.home(bot.id);
  responses.length=0;requests.length=0;
  vi.spyOn(host.runtime,"replyOnly").mockImplementation(async input=>{
    expect(input.instructions).toMatch(/^## amo_whoami/);
    expect(input.text.length).toBeLessThanOrEqual(32000);
    requests.push(input.text);
    const next=responses.shift();
    if (!next) throw Error("unexpected model turn");
    return JSON.stringify(next);
  });
});
afterEach(async()=>{await host.stopWorkflows();await servers.close();store.close();await removeTempDir(folder);});
const send=(request:Record<string,unknown>)=>host.bots.work.dispatchHome(bot.id,request,()=>{throw Error("no lead");});
async function prepare(id:string,text:string) {
  const draft={operationId:id,sessionId:chat.id,text,requestId:id};
  const plan=await simulateTool(host.bots.work,bot.id,draft);
  return {plan,dispatch:{...draft,action:plan.kind,conversationId:plan.conversationId,revision:plan.revision}};
}
const answers=()=>store.findItems(chat.id,"notice").flatMap(i=>i.type==="notice" && i.botConversation?.kind==="answer" ? [i.botConversation]:[]);
function history(n:number,workspaceId:string|undefined=project.id) {
  store.transaction(()=>{
    for (let i=1;i<=n;i++) store.appendItem({sessionId:chat.id,id:"bot-dialogue:old-"+i,type:"notice",level:"info",createdAt:new Date().toISOString(),
      message:withFileRefs("旧问题-"+i+"-"+("示例".repeat(300))+"-条件"+i,["private-file-"+i+".md"]),
      botConversation:{botId:bot.id,workspaceId,binding:"test",kind:"answer",reply:"旧答复-"+i+"-"+("段落".repeat(350))+"-结论"+i}});
  });
}

it("bounds 1000 private turns, retrieves the original constraints without file metadata, then drops the supplemental payload",async()=>{
  history(1000);
  const original="继续看看之前说的事。"+"之前已核对。".repeat(250)+"只作说明，先不要修改。";
  responses.push({action:"recall",source:"earlier",index:1},{action:"recall",source:"archive",index:0},{action:"chat",reply:"继续按原约定处理。"});
  const {plan,dispatch}=await prepare("long",original);
  expect(plan.kind).toBe("reply");
  const first=JSON.parse(requests[0]!),second=JSON.parse(requests[1]!);
  expect(first.本人).toBe(original);
  expect(first.上下文.length).toBe(12);
  expect(first.早前对话[0].本人).toContain("旧问题-953-");
  expect(requests.join("")).not.toContain("private-file-");
  expect(second.本轮补读.原记录).toContain("条件953");
  expect(second.本轮补读.原记录).toContain("结论953");
  expect(second.本人).toBe(original);
  const beginning=JSON.parse(requests[2]!);
  expect(beginning.本轮补读.原记录).toContain("旧问题-1-");
  expect(beginning.本轮补读.原记录).toContain("结论1");
  expect(beginning.本轮补读.此前补读[0].原记录).toContain("条件953");
  expect(beginning.本轮补读.相邻原话.at(-1).倒数轮次).toBe(1000);
  await send(dispatch);
  responses.push({action:"chat",reply:"可以继续讨论。"});
  await prepare("later","然后呢");
  expect(requests.at(-1)).not.toContain("本轮补读");
  expect(host.bots.work.board(bot.id).cards).toHaveLength(0);
});

it("never reads through a different project when asked for the start of a private chat",async()=>{
  const path=join(folder,"earlier");
  mkdirSync(path);
  const other=host.projects.addWorkspace({name:"另一个项目",path});
  history(2,other.id);
  store.appendItem({sessionId:chat.id,id:"bot-dialogue:current",type:"notice",level:"info",createdAt:new Date().toISOString(),
    message:"本项目规则：慢慢来。",botConversation:{botId:bot.id,workspaceId:project.id,binding:"test",kind:"answer",reply:"收到。"}});
  responses.push({action:"recall",source:"archive",index:0},{action:"chat",reply:"先慢慢来。"});
  await prepare("earliest","这个项目一开始怎么说？");
  const page=JSON.parse(requests[1]!).本轮补读;
  expect(page.原记录).toContain("慢慢来");
  expect(page.相邻原话).toHaveLength(1);
  expect(JSON.stringify(page)).not.toContain("旧问题");
});

it("stops the early index and full lookup at the same project switch even after returning to the default project",async()=>{
  const path=join(folder,"middle");
  mkdirSync(path);
  const middle=host.projects.addWorkspace({name:"中途切换",path});
  const add=(id:string,workspaceId:string)=>store.appendItem({sessionId:chat.id,id:"bot-dialogue:"+id,type:"notice",level:"info",
    createdAt:new Date().toISOString(),message:id,botConversation:{botId:bot.id,workspaceId,binding:"test",kind:"answer",reply:"好"}});
  add("已离开的第一段",project.id);
  add("中途的消息",middle.id);
  history(13);
  responses.push({action:"recall",source:"archive",index:0},{action:"chat",reply:"从回来时的约定继续。"});
  await prepare("return","回来后从哪儿开始的？");
  const first=JSON.parse(requests[0]!);
  expect(first.可用项目.find((p:{当前:boolean})=>p.当前)).toMatchObject({名称:"书架",执行权限:"standard"});
  expect(first.早前对话).toHaveLength(1);
  expect(first.早前对话[0].本人).toContain("旧问题-1-");
  expect(JSON.parse(requests[1]!).本轮补读.原记录).toContain("旧问题-1-");
  expect(requests.join("")).not.toMatch(/已离开的第一段|中途的消息/);
});

it("keeps two files available to the same operation, and sends only its receipt until the model asks for details",async()=>{
  writeFileSync(join(project.path,"a.txt"),"left-check-11");
  writeFileSync(join(project.path,"b.txt"),"right-check-22");
  responses.push({action:"operate",step:{tool:"read",path:"a.txt"}},{action:"step",step:{tool:"read",path:"b.txt"}},
    {action:"finish",reply:"两份配置的数量不同。"});
  const {dispatch}=await prepare("compare","比较两个文件");
  expect(requests[2]).toContain("left-check-11");
  expect(requests[2]).toContain("right-check-22");
  await send(dispatch);
  expect(await send(dispatch)).toMatchObject({repeated:true});
  const row=answers().at(-1)!;
  expect(row.reply).toBe("两份配置的数量不同。");
  const key=row.operation!.id;
  expect(host.bots.operations.records.read(key,"detail").detail).toContain("right-check-22");
  expect(JSON.stringify(answers())).not.toContain("left-check-11");
  responses.push({action:"recall",source:"round",index:1,part:"detail"},{action:"chat",reply:"左侧较小。"});
  await send((await prepare("read","哪个小？")).dispatch);
  expect(requests[3]).not.toContain("left-check-11");
  expect(requests[4]).toContain("left-check-11");
  expect(answers().at(-1)?.workspaceId).toBe(project.id);
  expect(()=>host.bots.operations.records.read(key,"detail",{kind:"bot",sessionId:"elsewhere"})).toThrow();
  setWorkspaceAllowedBots(store,project.id,["other"]);
  expect(()=>host.bots.operations.records.read(key,"detail")).toThrow();
  responses.push({action:"chat",reply:"收到。"});
  await prepare("revoked","下一条");
  expect(requests.at(-1)).not.toContain("左侧较小");
});

it("uses a genuine original checkout for read-only follow-up without reopening the private card",async()=>{
  const file=join(project.path,"only.txt");
  writeFileSync(file,"original bytes");
  responses.push({action:"assign",kind:"execute",changesAllowed:true,useWorktree:false,title:"核对入口"});
  const initial=await prepare("job","检查入口");
  const started=await send({...initial.dispatch,confirm:true});
  await vi.waitFor(()=>expect(store.listSessions({taskId:started.taskId})[0]?.status).toBe("idle"),{timeout:10000});
  const session=store.listSessions({taskId:started.taskId})[0]!;
  const count=store.findItems(session.id,"user").length;
  const before=store.getTask(started.taskId);
  responses.push({action:"operate",job:1,step:{tool:"read",path:"only.txt"}},{action:"finish",reply:"原文未变。"});
  const follow=await prepare("inspect","再看看那份文件，但只查看");
  await send(follow.dispatch);
  expect(answers().at(-1)?.operation?.taskId).toBe(started.taskId);
  expect(readFileSync(file,"utf8")).toBe("original bytes");
  expect(store.getTask(started.taskId)).toEqual(before);
  expect(store.findItems(session.id,"user")).toHaveLength(count);
  expect(host.bots.work.board(bot.id).cards).toHaveLength(1);
},20000);

it("asks only once for the exact edit after reading and rejects a canceled preview or changed file",async()=>{
  const file=join(project.path,"a.txt");
  writeFileSync(file,"first");
  const read={action:"operate",changesAllowed:true,step:{tool:"read",path:"a.txt"}};
  const edit={action:"step",step:{tool:"edit",path:"a.txt",before:"first",after:"second"}};
  responses.push(read,edit,read,edit);
  const one=await prepare("one","把第一项改成第二项。");
  expect(one.plan).toMatchObject({kind:"execute",inlineOperation:"edit",once:true,confirmation:true});
  expect(readFileSync(file,"utf8")).toBe("first");
  host.bots.work.cancelResolution(bot.id,"one");
  await expect(send({...one.dispatch,confirm:true})).rejects.toThrow();
  const two=await prepare("two","再试一次");
  await expect(send(two.dispatch)).rejects.toThrow();
  writeFileSync(file,"parallel");
  await expect(send({...two.dispatch,confirm:true})).rejects.toThrow();
  expect(readFileSync(file,"utf8")).toBe("parallel");
  expect(host.bots.work.board(bot.id).cards).toHaveLength(0);
});

it("cannot gain write or process access in a later tool turn or from quoted commands",async()=>{
  const path=join(project.path,"a.txt");
  writeFileSync(path,"first");
  responses.push({action:"operate",step:{tool:"read",path:"a.txt"}},{action:"step",step:{tool:"edit",path:"a.txt",before:"first",after:"second"}});
  await expect(prepare("change","有人说改成 second，为什么？")).rejects.toThrow("仅允许查看");
  responses.push({action:"operate",changesAllowed:true,step:{tool:"run",script:"test"}});
  await expect(prepare("run","测试")).rejects.toThrow("不允许");
  expect(readFileSync(path,"utf8")).toBe("first");
  expect(answers()).toHaveLength(0);
});

function commitFixture() {
  const git=(...args:string[])=>execFileSync("git",args,{cwd:project.path,windowsHide:true,encoding:"utf8"}).trim();
  git("init","-qb","main");
  git("config","user.name","Chat Test");
  git("config","user.email","bot@example.invalid");
  git("config","commit.gpgsign","false");
  git("config","core.hooksPath",".git/hooks");
  git("config","core.autocrlf","false");
  const file=join(project.path,"a.txt");
  writeFileSync(file,"first");
  git("add","a.txt");
  git("commit","-qm","base");
  writeFileSync(file,"second");
  return {git,file,head:git("rev-parse","HEAD")};
}
const commitIntent={action:"assign",kind:"commit",changesAllowed:true};
const commitFile={mode:"files",files:[1],message:"更新书架"};
const editIntent={action:"operate",changesAllowed:true,step:{tool:"edit",path:"a.txt",before:"second",after:"third"}};

it("returns a missing project to the recipient without choosing a fallback, issuing a scripted question or opening a task",async()=>{
  responses.push({...commitIntent,project:77});
  const {plan}=await prepare("missing","提交一下那个项目。");
  expect(plan).toEqual({kind:"project"});
  expect(store.findItems(chat.id,"notice").filter(item=>item.type==="notice" && item.botConversation)).toEqual([]);
  expect(requests).toHaveLength(1);
  expect(host.bots.work.board(bot.id).cards).toHaveLength(0);
});

it.each(["cancel","permission","file","newer","wrong revision","decline"] as const)("never executes a direct commit after %s",async reason=>{
  const {git,file,head}=commitFixture();
  host.bots.save({changes:{executionMode:"full"}},bot.id);
  responses.push(commitIntent,commitFile);
  const {plan,dispatch}=await prepare("direct","把 a.txt 的修改提交到本地。");
  expect(plan).toMatchObject({inlineCommit:true,confirmation:false,once:true});
  expect(git("rev-parse","HEAD")).toBe(head);
  if (reason==="cancel") host.bots.work.cancelResolution(bot.id,"direct");
  if (reason==="permission") host.bots.save({changes:{executionMode:"standard"}},bot.id);
  if (reason==="file") writeFileSync(file,"concurrent edit");
  if (reason==="newer") {
    responses.push({action:"chat",reply:"好的，先不提交。"});
    await prepare("correction","先别提交。");
  }
  await expect(send({...dispatch,...(reason==="wrong revision" && {revision:"other"}),...(reason==="decline" && {confirm:false})})).rejects.toThrow();
  expect(git("rev-parse","HEAD")).toBe(head);
  expect(git("diff","--cached","--name-only")).toBe("");
  expect(readFileSync(file,"utf8")).toBe(reason==="file"?"concurrent edit":"second");
  expect(host.bots.work.homeGrants(bot.id)).toEqual([]);
  expect(answers()).toHaveLength(0);
},15000);

it("keeps a requested preview bound to the next edit even after a read, then forgets that one-off review",async()=>{
  const file=join(project.path,"a.txt");
  writeFileSync(file,"second");
  host.bots.save({changes:{executionMode:"full"}},bot.id);
  responses.push({...editIntent,confirmFirst:true,step:{tool:"read",path:"a.txt"}},{action:"step",step:editIntent.step});
  const review=await prepare("preview","把 second 改成 third，写入前给我看一眼。");
  expect(review.plan).toMatchObject({confirmation:true,inlineOperation:"edit"});
  await expect(send({...review.dispatch,confirmation:false})).rejects.toThrow("授权");
  host.bots.work.cancelResolution(bot.id,"preview");
  await expect(send({...review.dispatch,confirm:true})).rejects.toThrow();
  expect(readFileSync(file,"utf8")).toBe("second");
  responses.push(editIntent);
  const direct=await prepare("direct","直接把 second 改成 third。");
  expect(direct.plan).toMatchObject({confirmation:false,inlineOperation:"edit"});
  await send(direct.dispatch);
  expect(readFileSync(file,"utf8")).toBe("third");
  writeFileSync(file,"another edit");
  expect(await send(direct.dispatch)).toMatchObject({repeated:true});
  expect(readFileSync(file,"utf8")).toBe("another edit");
  expect(answers()).toHaveLength(1);
  expect(host.bots.work.homeGrants(bot.id)).toEqual([]);
});

it("does not lend a newly elevated Bot grant to an older temporary conversation",async()=>{
  const {file,git,head}=commitFixture();
  const temp=await host.bots.newChat(bot.id,{id:"personal",text:"先聊聊。"});
  await vi.waitFor(()=>expect(store.getSession(temp.id)?.status).toBe("idle"),{timeout:10000});
  const actor=host.bots.save({changes:{executionMode:"full"}},bot.id);
  const access=()=>chatAccess(store,actor,project.id,temp.runtime,temp.id);
  expect(access()).toEqual({mode:"standard",approval:true});
  const resolve=(id:string)=>simulateTool(host.bots.work,bot.id,{sessionId:temp.id,text:"处理这项修改",operationId:id});
  responses.push(commitIntent,commitFile,editIntent);
  expect(await resolve("commit")).toMatchObject({inlineCommit:true,confirmation:true});
  expect(await resolve("edit")).toMatchObject({inlineOperation:"edit",confirmation:true});
  store.updateSession(temp.id,{options:{...temp.options,executionMode:"read-only",permission:"read-only"}});
  responses.push(commitIntent,editIntent);
  await expect(resolve("commit2")).rejects.toThrow("没有本地提交权限");
  await expect(resolve("edit2")).rejects.toThrow("仅允许查看");
  expect(git("rev-parse","HEAD")).toBe(head);
  expect(readFileSync(file,"utf8")).toBe("second");
  expect(JSON.parse(requests.at(-1)!).可用项目[0].执行权限).toBe("read-only");
},20000);

it("keeps the directory limit independent of approval, and never suppresses script review",()=>{
  saveExecutionPolicy(store,{expected:readExecutionPolicy(store),value:{ownerBased:true,defaultMode:"full",projects:[]}});
  const limited={...host.bots.bot(bot.id),executionMode:undefined,assignmentPolicy:{mode:"workspace-write" as const,workspaceIds:[project.id]}};
  const access=chatAccess(store,limited,project.id,"codex");
  expect(access).toEqual({mode:"limited",approval:false});
  expect(chatWriteNeedsApproval("edit",access)).toBe(false);
  expect(chatWriteNeedsApproval("commit",access,true)).toBe(true);
  expect(chatWriteNeedsApproval("run",{approval:false})).toBe(true);
});

it("never mixes two projects through a supplemental record or copies a private source into the next workspace",async()=>{
  const dir=join(folder,"other");
  mkdirSync(dir);
  const alternate=host.projects.addWorkspace({name:"其他项目",path:dir});
  history(1,alternate.id);
  const first=store.listWorkspaces().filter(w=>!w.builtin).findIndex(w=>w.id===project.id)+1;
  responses.push({action:"recall",source:"round",index:1},{action:"operate",project:first,step:{tool:"read",path:"file.txt"}});
  const selected=await prepare("other","按原项目核对");
  expect(selected.plan.kind).toBe("project");
  expect(requests).toHaveLength(2);
});

it("keeps prior pages and distinct selected records for comparison without sending archived image bytes",async()=>{
  const first="最初限制"+"很长".repeat(4300)+"最后更正 data:image/png;base64,"+TINY_PNG_BASE64;
  const context={rounds:[{question:"问题甲",answer:first},{question:"问题乙",answer:"另一份材料"}],older:[]};
  const steps=[{action:"recall",source:"round",index:1},{action:"recall",source:"round",index:1,offset:8000},
    {action:"recall",source:"round",index:2},{action:"chat",reply:"核对完成。"}];
  const seen:string[]=[];
  await withRecall(context,async data=>{seen.push(chatWindow(data));return JSON.stringify(steps.shift());},value=>JSON.parse(value));
  expect(seen[2]).toContain("最初限制");
  expect(seen[2]).toContain("最后更正");
  expect(seen[3]).toContain("另一份材料");
  expect(seen[3]).toContain("最初限制");
  expect(seen.join("")).not.toContain(TINY_PNG_BASE64);
  expect(seen.every(raw=>raw.length<=32000)).toBe(true);
});

it("includes operation screenshots in scoped cleanup, keeping detached chat details out of the session transcript",async()=>{
  const records=host.bots.operations.records;
  const save=(messageId:string,origin:Parameters<typeof records.prepare>[0]["origin"])=>{
    const source={origin,messageId,workspaceId:project.id,path:project.path,botId:bot.id};
    const receipt=records.prepare(source,"version").save({summary:"短答",detail:"原始详情",image:Buffer.from(TINY_PNG_BASE64,"base64"),mime:"image/png"});
    const key="bots.operation:"+receipt.operation.id;
    const imageId=JSON.parse(store.getKv(key)!.value).imageId;
    return {key,imageId,path:host.attachments.get(imageId).path};
  };
  const group=host.bots.saveGroup({name:"截图组",memberIds:[bot.id]});
  const personal=save("home-example",{kind:"bot",sessionId:chat.id});
  const team=save("room-example",{kind:"group",id:group.id,postId:"room-example"});
  expect(store.countItems([chat.id]).attachmentIds).toContain(personal.imageId);
  expect(store.countItems([chat.id]).attachmentIds).not.toContain(team.imageId);
  await host.bots.removeGroup(group.id);
  expect(store.getKv(team.key)).toBeUndefined();
  expect(existsSync(team.path)).toBe(false);
  expect(existsSync(personal.path)).toBe(true);
  expect(store.getKv(personal.key)).toBeDefined();
  const other=store.addWorkspace({name:"其他",path:join(folder,"elsewhere")});
  store.purge({taskIds:[],sessionIds:[],topicIds:[],workspaceIds:[other.id]});
  expect(store.getKv(personal.key)).toBeDefined();
});

it("recovers an omitted middle from a native answer",async()=>{
  const now=new Date().toISOString();
  store.appendItem({sessionId:chat.id,id:"question",createdAt:now,type:"user",text:"本轮的细节呢？",desktopInput:true,fromPerson:true});
  store.appendItem({sessionId:chat.id,id:"turn",createdAt:now,type:"turn",turnId:"native",state:"completed",startedAt:now,endedAt:now});
  store.appendItem({sessionId:chat.id,id:"answer",createdAt:now,type:"agent",streaming:false,
    markdown:"前言".repeat(1200)+"中间限制：只在本地预览。"+"后文".repeat(1000),raw:{runtime:chat.runtime,method:"item/completed",turnId:"native"}});
  responses.push({action:"recall",source:"round",index:1},{action:"chat",reply:"只在本地预览。"});
  await prepare("expand","之前还有什么限制？");
  expect(requests[0]).not.toContain("中间限制");
  expect(requests[0]).toContain("可补读");
  expect(requests[1]).toContain("中间限制");
});
