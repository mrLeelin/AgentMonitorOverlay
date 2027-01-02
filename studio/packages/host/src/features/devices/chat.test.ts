import { groupTool,groupCall } from "../bots/chat-tools.test-support.js";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { groupSendDecision, type DeskCommand, type DeviceRight, type ModelProfile, type RemoteAction, type StudioBot } from "@amo-studio/protocol";
import { removeTempDir, TINY_PNG_BASE64 } from "@amo-studio/testkit";
import { HostService } from "../../service.js";
import { CodexRuntime } from "../../host-runtimes.js";
import { Store } from "../../store/store.js";
import { StaticCredentialReader } from "../../runtime/credentials.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { GroupWork } from "../botleads/group-work.js";
import { bumpTaskExecutionEpoch, saveTaskExecutionSetting, usesDesktopExecution } from "../../store/execution-policy.js";
import { RESULTS_KEY } from "../../store/task-results.js";

const profiles:ModelProfile[]=[{id:"screen",label:"模拟界面",model:"screen-mock",runtime:"codex",provider:null},
  {id:"other",label:"不在收件人内",model:"other-mock",runtime:"codex",provider:null}];
const fixtures:{server:HostService;models:FakeServers}[]=[];
function deferred<T>() {
  let resolve!:(value:T)=>void;
  const promise=new Promise<T>(done=>{resolve=done;});
  return {promise,resolve};
}
let root:string,host:HostService,workspaceId:string,groupId:string,bot:StudioBot,other:StudioBot;
function start(name:string) {
  const store=new Store(join(root,name+".db")),models=new FakeServers(profiles);
  const server=new HostService(store,new CodexRuntime({store,servers:models,profiles}),profiles,
    {commonDir:join(root,name+"-common"),credentials:new StaticCredentialReader({})});
  fixtures.push({server,models});
  return server;
}
beforeEach(async()=>{
  root=mkdtempSync(join(tmpdir(),"amo-device-model-"));
  host=start("server");
  const cwd=join(root,"sample");
  mkdirSync(cwd);
  const git=(...args:string[])=>execFileSync("git",["-c","user.name=Fixture","-c","user.email=fixture@example.invalid","-c","commit.gpgsign=false",...args],{cwd,windowsHide:true});
  git("init","-qb","main");
  writeFileSync(join(cwd,"sample.txt"),"mock");
  git("add","sample.txt");
  git("commit","-qm","base");
  workspaceId=host.projects.addWorkspace({name:"相册样例",path:cwd}).id;
  bot=host.bots.save({name:"小宁",purpose:"画面",workspaceId,profileId:"screen",enabled:true,memory:"",executionMode:"standard"});
  other=host.bots.save({name:"组长",purpose:"排期",workspaceId,profileId:"other",enabled:true,memory:"",executionMode:"standard"});
  groupId=host.bots.saveGroup({name:"样例团队",memberIds:[other.id,bot.id],ownerId:other.id,policy:{mode:"direct",workspaceId}}).id;
  vi.spyOn(host.bots.completion,"assess").mockResolvedValue("wait");
  await host.devices.configure({op:"enable",address:"127.0.0.1"});
});
afterEach(async()=>{
  vi.restoreAllMocks();
  for(const {server,models} of fixtures.splice(0).reverse()){
    await server.stopWorkflows();
    await models.close();
    server.store.close();
  }
  await removeTempDir(root);
});

async function pair(rights:DeviceRight[]=["send","dispatch","create","upload"]) {
  const client=start("client"+fixtures.length);
  const {address,invitation}=await host.devices.configure({op:"invite"});
  const [peer]=(await client.devices.configure({op:"pair",name:"测试手机",code:invitation!.code,address,pin:invitation!.link.split("/")[4]})).peers;
  const id=host.devices.state().pending!.id;
  const grant={mode:"personal",workspaceId,profileId:"screen",rights};
  await host.devices.configure({op:"allow",id,check:peer!.check,personalConfirmed:true,grant});
  const update=(rights:DeviceRight[])=>host.devices.configure({op:"edit",id,personalConfirmed:true,grant:{...grant,rights}});
  const command=(action:RemoteAction)=>client.devices.command({id:peer!.id,action});
  const desk=(commandBody:DeskCommand,requestId=randomUUID())=>command({op:"desk",command:commandBody,requestId});
  const read=()=>desk({type:"group",id:groupId});
  const post=async(text:string,targetIds=[bot.id])=>{
    const revision=(await read()).groupChat!.revision,postId=randomUUID();
    await desk({type:"post",id:groupId,text,targetIds,revision},postId);
    await vi.waitFor(()=>expect(host.bots.posts(groupId).some(p=>p.rootPostId===postId && p.coordination?.stage==="summary" &&
      p.replies.some(r=>r.status==="completed"))).toBe(true),{timeout:5000});
    return postId;
  };
  const work=(postId:string,token?:string)=>desk({type:"groupWork",id:groupId,postId,token});
  const follow=(postId:string,token?:string)=>desk({type:"groupFollow",id:groupId,postId,token});
  return {id,command,desk,read,post,work,follow,update};
}

const assignment=JSON.stringify({action:"assign",kind:"execute",member:1,title:"相册首页",changesAllowed:true,request:"调整卡位，不改数量。"});
const cards=()=>new GroupWork(host,groupId).board(false).cards;

it("binds a first-turn proposal to the selected device, model and roster, then starts exactly once after review",async()=>{
  const phone=await pair(),another=await pair();
  const route=vi.spyOn(host.runtime,"replyOnly").mockImplementation(groupTool(assignment));
  const postId=await phone.post("按这套比例安排。");
  expect(route).toHaveBeenCalledTimes(1);
  const ask=route.mock.calls[0]![0];
  expect(ask.profileId).toBe(bot.profileId);
  expect(ask.instructions).toContain("本人配对设备");
  expect(ask.instructions).toContain("配对设备上的对话");
  expect(JSON.parse(ask.text).可用团队).toMatchObject([{姓名:bot.name}]);
  expect(host.bots.posts(groupId).find(p=>p.id===postId)?.coordination).toMatchObject({device:true,resolution:"assign",proposedWork:{botId:bot.id}});
  expect((await phone.read()).groupChat?.proposal).toBe(postId);
  expect((await another.read()).groupChat?.proposal).toBeUndefined();
  const prep=(await phone.work(postId)).groupPreview!;
  expect(prep).toMatchObject({botId:bot.id,title:"相册首页",action:"execute",project:"相册样例"});
  expect(prep.message).toContain("按这套比例安排。");
  expect(prep.message).toContain("调整卡位");
  const posts=host.bots.posts(groupId),policy=host.bots.group(groupId).policy!;
  expect(groupSendDecision(posts,policy,[bot.id])).toBeUndefined();
  const fromDevice=groupSendDecision(posts,policy,[bot.id],true)!;
  expect(()=>new GroupWork(host,groupId).preview({...fromDevice})).toThrow();
  await expect(another.work(postId,prep.token)).rejects.toThrow();
  await expect(phone.work(postId,randomUUID())).rejects.toThrow();
  expect(cards()).toHaveLength(0);
  const confirmed=await phone.work(postId,prep.token);
  expect(confirmed.groupReceipt?.taskId).toBeTruthy();
  expect((await phone.work(postId,prep.token)).groupReceipt).toEqual(confirmed.groupReceipt);
  expect(cards()).toMatchObject([{workspaceId,ownerId:bot.id}]);
},25000);

it("keeps adjacent answers for the same audience only and never delegates outside the manual selection",async()=>{
  const phone=await pair(),otherPhone=await pair();
  const route=vi.spyOn(host.runtime,"replyOnly").mockResolvedValueOnce("要保留首页的大图吗？")
    .mockResolvedValueOnce("我明白了。").mockResolvedValueOnce("新的问题。")
    .mockImplementationOnce(groupTool({"action":"assign","kind":"execute","member":2,"changesAllowed":true}));
  await phone.post("只是讨论开单，先别做。");
  await phone.post("对的。");
  expect(JSON.parse(route.mock.calls[1]![0].text).上下文).toContainEqual({本人:"只是讨论开单，先别做。",回复:"要保留首页的大图吗？"});
  await otherPhone.post("对的。");
  expect(route.mock.calls[2]![0].text).not.toContain("首页的大图");
  const denied=await otherPhone.post("对的。");
  expect(host.bots.posts(groupId).find(p=>p.id===denied)?.coordination?.resolution).toBe("blocked");
  expect(route.mock.calls.every(([input])=>input.profileId===bot.profileId)).toBe(true);
  expect(cards()).toHaveLength(0);
},20000);

it("refuses an obsolete preview after a new message, narrowed grants or regrant, and never inspects without source access",async()=>{
  const phone=await pair();
  vi.spyOn(host.runtime,"replyOnly").mockImplementationOnce(groupTool(assignment)).mockImplementationOnce(groupTool({"action":"directories"}))
    .mockImplementationOnce(groupTool(assignment)).mockImplementationOnce(groupTool(assignment));
  const postId=await phone.post("调一下画面。"),one=(await phone.work(postId)).groupPreview!;
  const later=await phone.post("先看目录。");
  expect(host.bots.posts(groupId).find(p=>p.id===later)?.coordination?.resolution).toBe("blocked");
  await expect(phone.work(postId,one.token)).rejects.toThrow();
  const next=await phone.post("调一下画面。"),two=(await phone.work(next)).groupPreview!;
  await phone.update(["send","dispatch"]);
  await expect(phone.work(next,two.token)).rejects.toThrow();
  const noCreate=await phone.post("继续。");
  expect(host.bots.posts(groupId).find(p=>p.id===noCreate)?.coordination?.resolution).toBe("blocked");
  await phone.update(["send","dispatch","create","upload"]);
  await expect(phone.work(next,two.token)).rejects.toThrow();
  expect(cards()).toHaveLength(0);
},20000);

it("keeps paired identity on text and one image in an existing bot chat, without desktop history",async()=>{
  const phone=await pair();
  const chat=await host.bots.home(bot.id);
  host.store.appendItem({type:"notice",level:"info",id:"bot-dialogue:desktop",sessionId:chat.id,createdAt:new Date().toISOString(),
    message:"桌面原话",botConversation:{kind:"clarify",workspaceId,botId:bot.id,binding:"desktop",question:"仅桌面的问题"}});
  for(const image of [false,true]) {
    const upload=image?randomUUID():undefined;
    if(upload)await phone.command({op:"mobile",command:{type:"upload",token:upload,name:"样例.png",mime:"image/png",offset:0,data:TINY_PNG_BASE64}});
    const text=image?"看这张图。":"先聊一下。";
    await phone.command({op:"send",sessionId:chat.id,text,upload,requestId:randomUUID()});
    const item=host.store.findItems(chat.id,"user",{},{newest:true,limit:1})[0];
    expect(item).toMatchObject({fromPerson:true,queuedFromDevice:{account:"",device:phone.id,direct:{upload:image}}});
    expect(item).not.toHaveProperty("desktopInput");
    if(item?.type!=="user")throw new Error("Missing device input");
    expect(item.images?.length??0).toBe(Number(image));
    const context=(await host.bots.botTurnContext(chat.id,[item.id]))!.join("\n");
    expect(context).toContain("本人设备消息");
    expect(context).toContain("配对设备上的对话");
    expect(context).not.toContain("仅桌面的问题");
    await vi.waitFor(()=>expect(host.store.getItem(item.id)).not.toHaveProperty("delivery"),{timeout:5000});
    await vi.waitFor(()=>expect(host.store.getSession(chat.id)?.status).toBe("idle"),{timeout:5000});
  }
  expect(cards()).toHaveLength(0);
},20000);

it.each([true,false])("keeps the pairing on a first bot input (new=%s), including a later retry",async newChat=>{
  const phone=await pair(),requestId=randomUUID();
  const result=await phone.desk({type:"botChat",id:bot.id,text:"只看这个聊天。",newChat},requestId);
  const input=host.store.getItem("bot-chat:"+requestId);
  expect(input).toMatchObject({sessionId:result.sessionId,fromPerson:true,queuedFromDevice:{device:phone.id,account:"",direct:{upload:false}}});
  expect(input).not.toHaveProperty("desktopInput");
  await vi.waitFor(()=>expect(host.store.getItem(input!.id)).not.toHaveProperty("delivery"),{timeout:5000});
  const context=await host.bots.botTurnContext(result.sessionId!,[input!.id]);
  expect(context?.join("\n")).toContain("本人设备消息");
  await expect(host.bots.newChat(bot.id,{id:requestId,text:"只看这个聊天。"})).rejects.toThrow("请求编号");
  await phone.update([]);
  expect(()=>host.devices.validateQueued(input!)).toThrow("设备授权");
},20000);

it.each([false,true])("binds recovery of an undelivered first input to the exact original pairing (regranted=%s)",async regranted=>{
  const phone=await pair(),id=randomUUID(),text="先核对这个样例。";
  const launch=vi.spyOn(host.bots,"newChat");
  vi.spyOn(host.sessions.inbox,"put").mockRejectedValueOnce(new Error("fixture delivery unavailable"));
  await expect(phone.desk({type:"botChat",id:bot.id,text,newChat:true},id)).rejects.toThrow();
  const origin=launch.mock.calls[0]![2];
  expect(origin).toMatchObject({device:phone.id});
  expect(host.store.getItem("bot-chat:"+id)).toBeUndefined();
  if(regranted){
    await phone.update([]);
    await phone.update(["send","dispatch","create","upload"]);
    await expect(host.bots.newChat(bot.id,{id,text},origin)).rejects.toThrow();
    expect(host.store.getItem("bot-chat:"+id)).toBeUndefined();
  } else {
    const accepted=await host.bots.newChat(bot.id,{id,text},origin);
    const repeated=await host.bots.newChat(bot.id,{id,text},origin);
    expect(repeated.id).toBe(accepted.id);
    expect(host.store.findItems(accepted.id,"user")).toMatchObject([{id:"bot-chat:"+id,queuedFromDevice:{device:phone.id}}]);
  }
},20000);

it("previews a short answer to the selected employee's own proposal using the original exchange",async()=>{
  const phone=await pair();
  vi.spyOn(host.runtime,"replyOnly").mockResolvedValueOnce("把首页排成三栏怎么样？")
    .mockImplementationOnce(groupTool({"action":"delegate","kind":"execute","changesAllowed":true,"round":1,"member":1,"title":"调整首页"}));
  await phone.post("相册首页太拥挤。");
  const id=await phone.post("对，安排吧。");
  expect((await phone.read()).groupChat?.proposal).toBe(id);
  const preview=(await phone.work(id)).groupPreview!;
  expect(preview.message).toContain("相册首页太拥挤。");
  expect(preview.message).toContain("把首页排成三栏怎么样？");
  expect(cards()).toHaveLength(0);
  expect((await phone.work(id,preview.token)).groupReceipt?.taskId).toBeTruthy();
  expect(cards()).toHaveLength(1);
},20000);

it("freezes the original permission at card creation when the first delivery receipt arrives late",async()=>{
  const phone=await pair();
  const factory=host.devices.groupWork!;
  host.devices.groupWork=(id,check)=>{
    const work=factory(id,check);
    return {preview:raw=>work.preview(raw),submit:async raw=>({...await work.submit(raw),state:"carded"})};
  };
  vi.spyOn(host.runtime,"replyOnly").mockImplementationOnce(groupTool(assignment)).mockImplementationOnce(groupTool({"action":"append","job":1,"changesAllowed":true}));
  const post=await phone.post("请完成首页。"),preview=(await phone.work(post)).groupPreview!;
  const first=(await phone.work(post,preview.token)).groupReceipt!;
  expect(first.state).toBe("carded");
  await vi.waitFor(async()=>expect((await phone.work(post,preview.token)).groupReceipt).toMatchObject({taskId:first.taskId,state:"delivered"}),{timeout:6000});
  const more=await phone.post("把卡位对齐。");
  expect((await phone.follow(more)).groupPreview?.action).toBe("append");
  expect(cards()).toHaveLength(1);
},20000);

it.each(["revoke","authority","review"] as const)("keeps device review and delivery authority separate (%s)",async change=>{
  const phone=await pair(change==="review"?["create","send","dispatch"]:["create","send","dispatch","reviewWork"]);
  const model=vi.spyOn(host.runtime,"replyOnly").mockImplementationOnce(groupTool(assignment)).mockImplementationOnce(groupTool({"action":"append","job":1,"changesAllowed":true}));
  const original=await phone.post("请完成首页。");
  const {taskId}=(await phone.work(original,(await phone.work(original)).groupPreview!.token)).groupReceipt!;
  const session=host.store.listSessions({taskId})[0]!;
  await vi.waitFor(()=>expect(host.store.getSession(session.id)?.status).toBe("idle"),{timeout:6000});
  if(change==="authority")bumpTaskExecutionEpoch(host.store,taskId);
  host.orchestration.setDeliveryMode(taskId,"strict");
  const first=await host.orchestration.submitAsync(session.id,"首页第一版","已核实",{acceptanceChecks:[{criterion:"卡位",status:"verified",detail:"五个卡位"}]},
    (task,s)=>host.taskPlans.worktrees.prepareDelivery(task,s),"manual");
  if(change==="revoke")host.sessions.inbox.pause(session.id);
  const post=await phone.post("把卡位对齐。");
  expect(JSON.parse(model.mock.calls[1]![0].instructions.split("\n")[1]!).当前情况.设备已获改稿权限).toBe(change!=="review");
  expect((await phone.read()).groupChat?.proposal).toBeUndefined();
  await expect(phone.follow(post)).rejects.toThrow();
  if(change!=="revoke"){
    expect(host.bots.posts(groupId).find(p=>p.id===post)?.coordination?.resolution).toBe("blocked");
    expect(host.orchestration.results(taskId).at(-1)?.state).toBe("submitted");
    return;
  }
  expect((await phone.read()).groupChat?.status).toContain("已登记");
  expect(host.orchestration.results(taskId).at(-1)).toMatchObject({id:first.id,state:"returned",chatRevision:true});
  await phone.update([]);
  host.sessions.inbox.resume(session.id);
  host.publish({type:"session.upserted",session:host.requireSession(session.id)});
  await vi.waitFor(()=>expect(host.orchestration.workflow(taskId).deliveryNotices?.find(n=>n.id==="i-"+first.id+"-return")?.state).toBe("expired"),{timeout:6000});
  expect(host.orchestration.results(taskId).at(-1)).toMatchObject({id:first.id,state:"returned"});
  expect(host.store.findItems(session.id,"user").filter(i=>i.type==="user" && !i.delivery)).toHaveLength(1);
},25000);

it.each(["doing","submitted","delivered"] as const)("continues the same authorized work, asking for a preview only before the initial delivery (%s)",async phase=>{
  const submitted=phase!=="doing";
  const phone=await pair(["create","send","dispatch","reviewWork"]);
  const route=vi.spyOn(host.runtime,"replyOnly").mockImplementationOnce(groupTool(assignment));
  const id=await phone.post("请完成首页。");
  const preview=(await phone.work(id)).groupPreview!;
  const {taskId}=(await phone.work(id,preview.token)).groupReceipt!;
  const session=host.store.listSessions({taskId})[0]!;
  await vi.waitFor(()=>expect(host.store.getSession(session.id)?.status).toBe("idle"),{timeout:6000});
  if(phase==="submitted")host.orchestration.setDeliveryMode(taskId,"strict");
  if(submitted)await host.orchestration.submitAsync(session.id,"首页第一版","已核实",{acceptanceChecks:[{criterion:"卡位",status:"verified",detail:"五个卡位"}]},
    (task,s)=>host.taskPlans.worktrees.prepareDelivery(task,s),"manual");
  if(phase==="delivered") {
    await vi.waitFor(()=>expect(host.orchestration.results(taskId).at(-1)).toMatchObject({state:"delivered",botDelivery:{status:"pending"}}),{timeout:6000});
    const workflow=async()=>(await phone.desk({type:"workflow",id:taskId})).workflow!.results[0]!;
    const focus=(await phone.command({op:"list",edition:2,directory:true,focus:true})).directory?.tasks.find(t=>t.id===taskId);
    expect(focus?.column).toBe("done");
    expect(focus?.reviewId).toBeUndefined();
    expect(await workflow()).toMatchObject({state:"delivered",reviewable:false});
    expect(host.requireTask(taskId).column).toBe("done");
    route.mockResolvedValueOnce("这只是讨论。").mockImplementationOnce(groupTool({"action":"recognize","job":1,"version":1}));
    await phone.post("“这版可以”是个例子。");
    expect(JSON.parse(route.mock.calls[1]![0].text).近期交办[0]).toMatchObject({已交付:true,交付版本:1});
    expect((await workflow()).recognizedAt).toBeUndefined();
    const recognition=await phone.post("这版可以。");
    expect(host.bots.posts(groupId).find(p=>p.id===recognition)?.coordination).toMatchObject({resolution:"recognize",progressRootId:id,resultVersion:1});
    expect(await workflow()).toMatchObject({state:"delivered",recognizedAt:expect.any(String),reviewable:false});
    const result=host.orchestration.results(taskId).at(-1)!;
    expect(result.botDelivery?.status).toBe("pending");
    expect(result.reviewedBy).toBeUndefined();
    expect(result.userReview).toBeUndefined();
    expect(host.store.findItems(session.id,"user")).toHaveLength(1);
    expect(host.requireTask(taskId).column).toBe("done");
    await expect(phone.desk({type:"reviewDelivery",taskId,id:result.id,accept:true,text:"可以。"})).rejects.toThrow();
  }
  route.mockImplementationOnce(groupTool({"action":"append","job":1,"changesAllowed":true,"request":"在原版本上修改。"}));
  const more=await phone.post("右边再空一点。");
  const details=await phone.read();
  // Generic device sends still may not borrow the card's executor grant.
  expect(usesDesktopExecution(host.store,host.requireTask(taskId))).toBe(true);
  await expect(phone.command({op:"send",sessionId:session.id,text:"不经确认的消息",requestId:randomUUID()})).rejects.toThrow("电脑端");
  const additions=()=>host.store.findItems(session.id,"user").filter(row=>row.type==="user"&&row.text.includes("右边再空一点。"));
  await expect(phone.follow(more,randomUUID())).rejects.toThrow();
  if(submitted) {
    expect(details.groupChat?.proposal).toBeUndefined();
    expect(details.groupChat?.follow).toBeUndefined();
    expect(details.groupChat?.status).toContain("第 1 版的修改要求");
    await expect(phone.follow(more)).rejects.toThrow();
    expect(host.bots.posts(groupId).find(p=>p.id===more)?.coordination).toMatchObject({resolution:"append",resultVersion:1});
    const delivery=host.orchestration.results(taskId).at(-1)!;
    expect(delivery).toMatchObject({state:"returned",chatRevision:true,review:expect.stringContaining("在原版本上修改。")});
    expect(delivery.userReview).toBeUndefined();
    expect(delivery.reviewedBy).toBeUndefined();
    expect((await phone.desk({type:"workflow",id:taskId})).workflow?.results[0]).toMatchObject({chatRevision:true,reviewable:false});
    expect(host.requireTask(taskId).column).toBe("doing");
    await expect(phone.desk({type:"post",id:groupId,text:"右边再空一点。",targetIds:[bot.id],revision:details.groupChat!.revision},more)).rejects.toThrow();
  } else {
    expect(details.groupChat).toMatchObject({proposal:more,follow:"append"});
    const target=(await phone.follow(more)).groupPreview!;
    expect(target.message).toContain("右边再空一点。");
    expect(target.message).toContain("在原版本上修改。");
    expect(additions()).toHaveLength(0);
    expect((await phone.follow(more,target.token)).groupReceipt?.taskId).toBe(taskId);
  }
  await vi.waitFor(()=>expect(additions()).toHaveLength(1),{timeout:8000});
  if(submitted){
    expect(additions()[0]).toMatchObject({queuedFromDevice:{device:phone.id},communication:{kind:"revision",deliveryReturn:{by:"chat",version:1}}});
    await vi.waitFor(()=>expect(host.store.getItem(additions()[0]!.id)).not.toHaveProperty("delivery"),{timeout:6000});
    expect((await phone.read()).groupChat?.status).toContain("已送达");
    const item=additions()[0]!;
    if(item.type!=="user")throw new Error("missing revision notification");
    expect(()=>host.devices.validateQueued({...item,id:randomUUID(),fromPerson:true})).toThrow("设备授权");
    expect(()=>host.devices.validateQueued({...item,id:randomUUID(),communication:undefined})).toThrow("设备授权");
  }
  else {
    expect(additions()[0]).toMatchObject({queuedFromDevice:{device:phone.id},responsibilityFollowUp:{rootId:taskId}});
    await vi.waitFor(()=>expect(host.store.getItem(additions()[0]!.id)).not.toHaveProperty("delivery"),{timeout:6000});
  }
  expect(cards()).toHaveLength(1);
},30000);

it.each(["grant","version","other-device","execution"] as const)("rejects recognition without current authority over the delivered version (%s)",async change=>{
  const phone=await pair(change==="grant"?["create","send","dispatch"]:["create","send","dispatch","reviewWork"]);
  const route=vi.spyOn(host.runtime,"replyOnly").mockImplementationOnce(groupTool(assignment));
  const original=await phone.post("请完成首页。");
  const {taskId}=(await phone.work(original,(await phone.work(original)).groupPreview!.token)).groupReceipt!;
  const session=host.store.listSessions({taskId})[0]!;
  await vi.waitFor(()=>expect(host.store.getSession(session.id)?.status).toBe("idle"),{timeout:6000});
  await host.orchestration.submitAsync(session.id,"首页第一版","已核实",{acceptanceChecks:[{criterion:"卡位",status:"verified",detail:"五个卡位"}]},
    (task,s)=>host.taskPlans.worktrees.prepareDelivery(task,s),"manual");
  await vi.waitFor(()=>expect(host.orchestration.results(taskId).at(-1)?.state).toBe("delivered"),{timeout:6000});
  if(change==="execution")bumpTaskExecutionEpoch(host.store,taskId);
  const actor=change==="other-device" ? await pair(["create","send","dispatch","reviewWork"]) : phone;
  route.mockImplementationOnce(groupTool({action:"recognize",job:1,version:change==="version"?2:1}));
  const postId=await actor.post("这版可以。");
  expect(host.bots.posts(groupId).find(p=>p.id===postId)?.coordination?.resolution).toBe("blocked");
  const result=host.orchestration.results(taskId).at(-1)!;
  expect(result.recognizedAt).toBeUndefined();
  expect(result.userReview).toBeUndefined();
  expect(result.botDelivery?.status).toBe("pending");
  expect(host.requireTask(taskId).column).toBe("done");
  expect(host.store.findItems(session.id,"user")).toHaveLength(1);
},25000);

it.each(["version","new-message","revoked"] as const)("rejects a device revision superseded before the final commit (%s)",async change=>{
  const phone=await pair(["create","send","dispatch","reviewWork"]);
  vi.spyOn(host.runtime,"replyOnly").mockImplementationOnce(groupTool(assignment))
    .mockResolvedValueOnce("只是讨论，保留现状。")
    .mockImplementationOnce(groupTool({"action":"append","job":1,"changesAllowed":true}))
    .mockImplementationOnce(groupTool({"action":"acknowledge"}));
  const original=await phone.post("请完成首页。");
  const {taskId}=(await phone.work(original,(await phone.work(original)).groupPreview!.token)).groupReceipt!;
  const session=host.store.listSessions({taskId})[0]!;
  await vi.waitFor(()=>expect(host.store.getSession(session.id)?.status).toBe("idle"),{timeout:6000});
  host.orchestration.setDeliveryMode(taskId,"strict");
  const first=await host.orchestration.submitAsync(session.id,"首页第一版","已核实",{acceptanceChecks:[{criterion:"卡位",status:"verified",detail:"五个卡位"}]},
    (task,s)=>host.taskPlans.worktrees.prepareDelivery(task,s),"manual");
  await phone.post("把卡位对齐，作为例子先讨论一下。");
  expect(host.orchestration.results(taskId).at(-1)?.state).toBe("submitted");
  const hold=deferred<void>(),source=host.bots.continueGroupWork!;
  const ready=deferred<void>();
  host.bots.continueGroupWork=async job=>{
    const receipt=await source(job);
    ready.resolve();
    await hold.promise;
    return receipt;
  };
  const revision=(await phone.read()).groupChat!.revision,postId=randomUUID();
  await phone.desk({type:"post",id:groupId,text:"把卡位对齐。",targetIds:[bot.id],revision},postId);
  try {
    await ready.promise;
    if(change==="version")host.store.setKv(RESULTS_KEY+taskId,JSON.stringify([{...first,id:randomUUID()}]));
    if(change==="new-message"){
      const latest=(await phone.read()).groupChat!.revision;
      await phone.desk({type:"post",id:groupId,text:"先停一下。",targetIds:[bot.id],revision:latest});
    }
    if(change==="revoked")await phone.update([]);
  } finally {hold.resolve();}
  await vi.waitFor(()=>expect(host.bots.posts(groupId).find(p=>p.id===postId)?.coordination).toSatisfy(
    (c:{resolution?:string;stopped?:boolean})=>c?.resolution==="blocked" || !!c?.stopped),{timeout:6000});
  expect(host.orchestration.results(taskId).at(-1)?.state).toBe("submitted");
  expect(host.store.findItems(session.id,"user")).toHaveLength(1);
},30000);

it("expires queued device input after revocation, even if the same rights are restored",async()=>{
  const phone=await pair();
  const chat=await host.bots.home(bot.id);
  host.sessions.inbox.canAutoDispatch=()=>false;
  await phone.command({op:"send",sessionId:chat.id,text:"排队消息",requestId:randomUUID()});
  const item=host.store.findItems(chat.id,"user",{},{newest:true,limit:1})[0]!;
  expect(item).toMatchObject({delivery:"held",queuedFromDevice:{device:phone.id}});
  await phone.update([]);
  await phone.update(["send","dispatch","create","upload"]);
  expect(()=>host.sessions.inbox.checkSource(item)).toThrow("设备授权");
  expect(host.store.getItem(item.id)).toMatchObject({delivery:"expired"});
},20000);

it("invalidates a device decision if the pairing changes while the employee is thinking",async()=>{
  const phone=await pair();
  const reply=deferred<string>();
  const route=vi.spyOn(host.runtime,"replyOnly").mockReturnValue(reply.promise);
  const revision=(await phone.read()).groupChat!.revision;
  await phone.desk({type:"post",id:groupId,text:"请出个方案。",targetIds:[bot.id],revision});
  await vi.waitFor(()=>expect(route).toHaveBeenCalledTimes(1));
  await phone.update(["send","dispatch","create","upload"]);
  reply.resolve(assignment);
  await vi.waitFor(()=>expect(host.bots.posts(groupId).find(p=>!p.rootPostId)?.coordination?.stopped).toBe(true));
  expect((await phone.read()).groupChat?.proposal).toBeUndefined();
  expect(cards()).toHaveLength(0);
},20000);

it("rechecks the grant after a confirmed lead worktree preparation before creating a card",async()=>{
  const phone=await pair();
  vi.spyOn(host.runtime,"replyOnly").mockImplementation(groupTool({"action":"assign","member":1,"kind":"lead","changesAllowed":true,"title":"整理说明"}));
  const postId=await phone.post("请你来带队。");
  const preview=(await phone.work(postId)).groupPreview!;
  expect(preview.action).toBe("lead");
  const wait=deferred<void>();
  const register=vi.fn();
  const prepare=vi.spyOn(host.taskPlans.worktrees,"planLocalLead").mockImplementationOnce(async()=>{await wait.promise;return register;});
  const attempt=phone.work(postId,preview.token);
  await vi.waitFor(()=>expect(prepare).toHaveBeenCalledOnce());
  await phone.update(["send","dispatch"]);
  const failed=expect(attempt).rejects.toThrow();
  wait.resolve();
  await failed;
  expect(register).not.toHaveBeenCalled();
  expect(cards()).toHaveLength(0);
},20000);

it.each(["bot","generation","execution","session"] as const)("does not inherit a desktop change after device confirmation (%s)",async change=>{
  const phone=await pair();
  vi.spyOn(host.runtime,"replyOnly").mockImplementationOnce(groupTool(assignment)).mockImplementationOnce(groupTool({"action":"append","job":1,"changesAllowed":true}));
  const id=await phone.post("请完成首页。"),prep=(await phone.work(id)).groupPreview!;
  const {taskId}=(await phone.work(id,prep.token)).groupReceipt!;
  const task=host.requireTask(taskId),session=host.store.listSessions({taskId})[0]!;
  await vi.waitFor(()=>expect(host.store.getSession(session.id)?.status).toBe("idle"));
  const more=await phone.post("把卡位对齐。");
  const previous=(await phone.follow(more)).groupPreview!;
  if(change==="generation")bumpTaskExecutionEpoch(host.store,task.id);
  if(change==="session")host.store.updateSession(session.id,{options:{...session.options,model:"changed-model"}});
  if(change==="execution"){
    saveTaskExecutionSetting(host.store,task,{choice:"read-only"});
    saveTaskExecutionSetting(host.store,task,{choice:"inherit",confirmElevation:true,reconfirm:true});
  }
  if(change==="bot"){
    host.bots.save({changes:{executionMode:"read-only"}},bot.id);
    host.bots.save({changes:{executionMode:"standard"}},bot.id);
  }
  await expect(phone.follow(more,previous.token)).rejects.toThrow();
  await expect(phone.follow(more)).rejects.toThrow();
  expect(host.store.findItems(session.id,"user")).toHaveLength(1);
},20000);

it.each(["device","desktop","replacement"] as const)("revalidates a held supplement after a bound withdrawal or replacement (%s)",async mode=>{
  const phone=await pair();
  const route=vi.spyOn(host.runtime,"replyOnly").mockImplementation(async args=>{
    const input=JSON.parse(args.text);
    if(input.议题==="请完成首页。")return groupCall(args,{...JSON.parse(assignment),
      member:input.可用团队.findIndex((p:{姓名:string})=>p.姓名===bot.name)+1});
    if(input.议题==="把卡位对齐。")return groupCall(args,{"action":"append","job":1,"changesAllowed":true});
    if(input.议题==="暂时别加了。")return groupCall(args,{"action":"withdraw","job":1});
    return "这是另一个话题。";
  });
  let latest:string|null=null;
  const send=async(text:string)=>{
    if(mode!=="desktop")return phone.post(text);
    const id=randomUUID();
    await host.bots.post(groupId,{id,text,targetIds:[bot.id],organize:"discuss",scope:{workspaceId},
      natural:{mode:"direct",topicId:latest,defaultWorkspaceId:workspaceId,autoDispatch:true}});
    await vi.waitFor(()=>expect(host.bots.posts(groupId).some(p=>p.rootPostId===id && p.replies[0]?.status==="completed")).toBe(true),{timeout:6000});
    latest=id;
    return id;
  };
  const original=await send("请完成首页。");
  if(mode!=="desktop")await phone.work(original,(await phone.work(original)).groupPreview!.token);
  const card=cards()[0]!;
  const s=host.store.listSessions({taskId:card.taskId})[0]!;
  await vi.waitFor(()=>expect(host.store.getSession(s.id)?.status).toBe("idle"));
  host.sessions.inbox.canAutoDispatch=()=>false;
  // Make the native transport queue exactly as it would behind a busy turn, while exercising the real inbox.
  if(mode==="desktop")vi.spyOn(host.runtime,"sendMessage").mockImplementationOnce(
    (id,text,images,options)=>host.sessions.deferMessage(id,text,images??[],{...options,afterTurn:true}));
  const addition=await send("把卡位对齐。");
  let token:string|undefined;
  if(mode!=="desktop"){
    token=(await phone.follow(addition)).groupPreview!.token;
    expect((await phone.follow(addition,token)).groupReceipt?.state).toBe("queued");
  }
  const item=host.store.findItems(s.id,"user",{delivery:"held"},{limit:1})[0]!;
  expect(item).toMatchObject({responsibilityFollowUp:{groupPost:{postId:addition,originalId:original}}});
  await send("另一个问题。");
  expect(()=>host.sessions.inbox.checkSource(item)).not.toThrow();
  if(mode==="replacement") {
    host.store.setKv(RESULTS_KEY+card.taskId,JSON.stringify([{id:"replacement",taskId:card.taskId,sessionId:s.id,
      createdAt:new Date().toISOString(),summary:"另一版",verification:"已检查",state:"returned"}]));
  } else {
    const cancel=await send("暂时别加了。");
    expect(host.bots.posts(groupId).find(p=>p.id===cancel)?.coordination).toMatchObject({resolution:"withdrawn",progressRootId:original});
  }
  expect(()=>host.sessions.inbox.checkSource(item)).toThrow("未发送");
  expect(host.store.getItem(item.id)).toMatchObject({delivery:"expired"});
  if(token)expect((await phone.follow(addition,token)).groupReceipt?.state).toBe("failed");
  expect(route).toHaveBeenCalled();
},30000);
