import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelProfile, SessionItem } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { afterEach, expect, it, vi } from "vitest";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { amoToolsFor } from "../../mcp/tools.js";
import { Store } from "../../store/store.js";
import { setWorkspaceAllowedBots } from "../../store/workspace-bots.js";
import { rememberDiscussion, recallDiscussion } from "./recent.js";
import { groupAskId } from "./group-coordination.js";

const profiles: ModelProfile[] = [{ id: "mock", label: "Mock", runtime: "codex", provider: null, model: null }];
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

const question = "刚才群里测试说了什么？";
const heading = "【近期经历】";

function tools(host:HostService, sessionId:string) {
  const list = amoToolsFor(host,{sessionId});
  const call = async (name:string,args:Record<string,unknown>)=>{
    const result = await list.find(t=>t.name===name)!.run(args);
    return result.isError ? undefined : JSON.parse(result.content[0]!.text);
  };
  return {search:(query:string,notesOffset?:number)=>call("memory_search",{query,notesOffset}),
    recent:(workspaceId?:string)=>call("memory_search",{recent:true,workspaceId}),read:(id:string)=>call("memory_read",{id})};
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), "amo-group-recall-"));
  const store = new Store(join(root, "studio.db"));
  const servers = new FakeServers(profiles);
  const runtime = new CodexRuntime({ store, servers, profiles });
  const host = new HostService(store, runtime, profiles, { commonDir: join(root, "common") });
  let closed = false;
  async function stop() {
    if (closed) return;
    host.bots.stopCoordinations();
    host.duty.stop();
    await host.stopWorkflows();
    await servers.close();
    store.close();
    closed = true;
  }
  cleanup.push(async () => { await stop(); await removeTempDir(root); });
  const addProject = (name: string) => {
    const path = join(root, name);
    mkdirSync(path);
    return host.projects.addWorkspace({ name, path });
  };
  const project = addProject("Client");
  const addBot = (name: string, workspaceId: string | null = null) =>
    host.bots.save({ name, workspaceId, profileId: "mock", purpose: name, memory: "私人偏好", enabled: true });
  const a = addBot("策划"), b = addBot("测试", project.id), observer = addBot("美术");
  const group = host.bots.saveGroup({ name: "战斗讨论", memberIds: [a.id, b.id, observer.id] });
  host.bots.patchGroup(group.id, { ownerId: a.id, policy: { mode: "review", workspaceId: project.id } });
  const posts = () => host.bots.posts(group.id);
  const send = (id: string, text: string, targetIds = [a.id, b.id], workspaceId = project.id) =>
    host.bots.post(group.id, { id, text, targetIds, coordination: { mode: "discuss", hostId: targetIds[0] }, scope: { workspaceId } });
  const finish = (id: string) => vi.waitFor(() => expect(posts().find(p => p.rootPostId === id && p.coordination?.stage === "summary")?.replies[0]?.status).toBe("completed"));
  let seq = 0;
  const ask = async (botId: string, text = question, extra: Partial<Extract<SessionItem, { type: "user" }>> = {}) => {
    const home = await host.bots.home(botId);
    const id = "personal-" + ++seq;
    store.appendItem({ id, sessionId: home.id, createdAt: new Date().toISOString(), type: "user", text, fromPerson: true, ...extra });
    const parts = await host.bots.botTurnContext(home.id, [id]);
    expect(parts?.join("\n")).toContain("私人偏好");
    return parts!.join("\n");
  };
  return { root, stop, host, store, runtime, servers, project, addProject, addBot, group, a, b, observer, send, finish, ask, posts };
}

it("scopes active and automatic recall to the same project, and rechecks permissions on old handles",async()=>{
  const {host,project,addProject,a,b,store,send,finish,runtime,ask} = setup();
  const other = addProject("Server");
  vi.spyOn(runtime,"replyOnly").mockResolvedValue("美术提议改用蓝色。");
  await send("blue","新的盾牌是蓝宝石。");
  await finish("blue");
  host.bots.saveProjectNote(b.id,project.id,{expected:null,text:"蓝宝石采用渐变色。"});
  host.bots.saveProjectNote(b.id,other.id,{expected:null,text:"服务端使用孔雀石。"});
  await ask(b.id,"Client 的蓝宝石是什么颜色？");
  const home = await host.bots.home(b.id);
  const client = tools(host,home.id);
  const {hits} = await client.search("蓝宝石");
  expect(hits.map((r:{source:string})=>r.source).sort()).toEqual(["工程笔记","群聊摘录"].sort());
  expect((await client.search("Server 孔雀石")).hits).toEqual([]);
  expect(await client.recent(other.id)).toBeUndefined();
  expect((await client.recent(project.id)).hits[0].source).toBe("群聊摘录");
  expect((await client.read(hits[0].id)).text).toContain("蓝宝石");
  setWorkspaceAllowedBots(store,project.id,[a.id]);
  for (const hit of hits) expect(await client.read(hit.id)).toBeUndefined();
  expect(await client.search("蓝宝石")).toBeUndefined();
  expect(await ask(b.id,"蓝宝石")).not.toContain(heading);
});

it("refuses a fresh personal memory even with a live tool when its project access was revoked",async()=>{
  const {host,store,a,b,project}=setup();
  const home=await host.bots.home(b.id);
  const evidence="以后给我标出步骤";
  await host.sessions.sendMessage(home.id,evidence+" [[slow]]",[],[],{fromPerson:true,desktopInput:true});
  await vi.waitFor(()=>expect(store.getSession(home.id)?.status).toBe("running"));
  const tool=amoToolsFor(host,{sessionId:home.id}).find(t=>t.name==="memory_save")!;
  setWorkspaceAllowedBots(store,project.id,[a.id]);
  expect((await tool.run({note:evidence,evidence})).isError).toBe(true);
  expect(host.bots.bot(b.id).memory).not.toContain(evidence);
  await host.sessions.interrupt(home.id);
});

it("retrieves omitted engineering notes in a participating task without exposing private memories or search tools",async()=>{
  const {host,store,a,project,servers} = setup();
  const note = "矿井入口仅保留矿灯。\n" + Array.from({length:200},(_,index)=>"布景记录第"+index+"条。").join("\n");
  host.bots.saveProjectNote(a.id,project.id,{expected:null,text:note});
  const {task} = await host.tasks.createTask({title:"关卡",workspaceId:project.id,capabilityBotIds:[a.id]});
  const session = await host.tasks.addSession(task.id,{profileId:"mock",text:"检查一般事项"});
  await vi.waitFor(()=>expect(store.getSession(session.id)?.status).toBe("idle"),{timeout:5000});
  const last = ()=>JSON.stringify(servers.fakes.get("mock")!.calls.filter(c=>c.method==="turn/start").at(-1)?.params);
  expect(last()).not.toMatch(/矿井入口|私人偏好/);
  expect(amoToolsFor(host,{sessionId:session.id}).map(t=>t.name)).not.toContain("memory_search");
  await host.sessions.sendMessage(session.id,"矿井入口怎么布置？",[],[],{fromPerson:true,desktopInput:true});
  await vi.waitFor(()=>expect(last()).toContain("仅保留矿灯"));
  expect(last()).not.toMatch(/私人偏好|布景记录第199条/);
  await vi.waitFor(()=>expect(store.getSession(session.id)?.status).toBe("idle"));
});

it("loads archive notes in bounded batches and revokes cached tools and hits after a plugin change",async()=>{
  const {host,a,ask} = setup();
  for(let i=0;i<5;i++) host.bots.saveNote(a.id,"记录"+i+".md",{expected:null,text:"莲花色版本"+i+"。\nAPI Key = private-test"});
  expect(await ask(a.id,"莲花色版本")).not.toContain("莲花色");
  const home = await host.bots.home(a.id);
  const client = tools(host,home.id);
  const first = await client.search("莲花色");
  expect(first.hits).toHaveLength(3);
  expect(first.nextNotesOffset).toBe(4);
  const last = await client.search("莲花色",first.nextNotesOffset);
  expect(last.hits).toHaveLength(1);
  expect(last.nextNotesOffset).toBeUndefined();
  expect((await client.search("private-test")).hits).toEqual([]);
  await host.internalPlugins.change("memory",{action:"disable"});
  expect(await client.search("莲花色")).toBeUndefined();
  expect(amoToolsFor(host,{sessionId:home.id}).map(t=>t.name)).not.toContain("memory_search");
  await host.internalPlugins.change("memory",{action:"enable"});
  expect(await client.read(first.hits[0].id)).toBeUndefined();
  expect(await tools(host,home.id).read(first.hits[0].id)).toBeUndefined();
});

it("makes a later public reply available to an earlier speaker during independent discussion, before review or summary finishes", async () => {
  const { runtime, a, b, observer, send, finish, ask, posts } = setup();
  let publish!: (text: string) => void, resume!: (text: string) => void;
  const delayed = new Promise<string>(resolve => { publish = resolve; });
  const review = new Promise<string>(resolve => { resume = resolve; });
  const model = vi.spyOn(runtime, "replyOnly").mockImplementation(async ({ text }) => {
    const input = JSON.parse(text);
    if (input.已有意见.length) return input.成员 === b.name ? review : "先等进一步验证。";
    return input.成员 === b.name ? delayed : "建议保留首播。";
  });
  await send("first", "讨论跳过动画的方案。");
  try {
    await vi.waitFor(() => expect(posts()[0]?.replies.find(r => r.botId === a.id)?.status).toBe("completed"));
    expect(await ask(a.id)).not.toContain("复播可跳过");
    publish("复播可跳过");
    await vi.waitFor(() => expect(posts().find(p => p.coordination?.stage === "review")?.replies[0]?.status).toBe("running"));
    const context = await ask(a.id);
    expect(context).toContain(heading);
    expect(context).toContain(b.name);
    expect(context).toContain("复播可跳过");
    expect(await ask(b.id)).toContain("建议保留首播");
    expect(await ask(observer.id)).not.toMatch(/近期经历|跳过动画|复播可跳过/);
    expect(model).toHaveBeenCalledTimes(3);
    for (const [input] of model.mock.calls.slice(0, 2)) expect(input.text).not.toMatch(/私人偏好|建议保留首播|复播可跳过/);
  } finally {
    publish("复播可跳过");
    resume("需要补充回归。");
  }
  await finish("first");
});

it("honors the current home input, current project permissions and the home workspace even after disbanding", async () => {
  const { host, store, runtime, project, addProject, group, a, b, send, finish, ask } = setup();
  vi.spyOn(runtime, "replyOnly").mockResolvedValue("已收到。");
  await send("client", "客户端的标记是青铜盾。");
  await finish("client");
  await send("server", "服务端的标记是橙雨伞。", [a.id, b.id], addProject("Server").id);
  await finish("server");
  await host.bots.removeGroup(group.id);
  const personal = await ask(a.id);
  expect(personal).toContain("橙雨伞");
  expect(await ask(a.id,"Client 群里我说了什么？")).toContain("青铜盾");
  expect(await ask(a.id,question,{fromPerson:false})).not.toContain(heading);
  expect(await ask(a.id,question,{delivery:"expired"})).not.toContain(heading);
  expect(await ask(b.id)).toContain("青铜盾");
  expect(await ask(b.id)).not.toContain("橙雨伞");
  expect(await ask(a.id, "帮我看看今天的日历")).not.toMatch(/近期经历|橙雨伞|青铜盾/);
  expect(await ask(a.id,"之前日历同步怎么配置？")).not.toContain(heading);
  expect(await ask(a.id,"群里可以添加新成员吗？")).not.toContain(heading);
  expect(await ask(a.id, question, { relayFromSessionId: (await host.bots.home(b.id)).id })).not.toMatch(/近期经历|橙雨伞|青铜盾/);
  expect(await ask(a.id, question, { botLetter: { kind: "request", heading: "同事转问", text: question } })).not.toMatch(/近期经历|橙雨伞|青铜盾/);
  setWorkspaceAllowedBots(store, project.id, [a.id]);
  expect(await ask(b.id)).not.toMatch(/近期经历|橙雨伞|青铜盾/);
});

it("preserves only the member's excerpts when reopening isolated data after disbanding, then clears them on bot deletion", async()=>{
  const {root,stop,host,store,runtime,group,a,send,finish} = setup();
  vi.spyOn(runtime,"replyOnly").mockResolvedValue("蓝色需要再试一下。");
  await send("keep","首播保留星光效果。",[a.id]);
  await finish("keep");
  await host.bots.patchGroup(group.id,{memberIds:group.memberIds.filter(id=>id!==a.id)});
  await host.bots.removeGroup(group.id);
  await stop();
  const reopened = new Store(store.path);
  const servers = new FakeServers(profiles);
  const restarted = new HostService(reopened,new CodexRuntime({store:reopened,servers,profiles}),profiles,{commonDir:join(root,"common")});
  try {
    expect(recallDiscussion(reopened,restarted.bots.bot(a.id))).toContain("星光效果");
    await restarted.bots.remove(a.id);
    expect(reopened.getKv("bots.recentDiscussion:"+a.id)).toBeUndefined();
  } finally {
    restarted.duty.stop();
    await restarted.stopWorkflows();
    await servers.close();
    reopened.close();
  }
});

it("does not turn a temporary invitation into personal history", async () => {
  const { host, runtime, project, addBot, group, a, send, finish, ask } = setup();
  const guest = addBot("临时专家");
  vi.spyOn(runtime, "replyOnly").mockResolvedValue("专家意见是延迟转场。");
  await send("source", "不要向临时成员分享海棠色。", [a.id]);
  await finish("source");
  await host.bots.post(group.id, { id: "guest", targetIds: [guest.id], text: "摘要只含落叶动画。",
    scope: { workspaceId: project.id, invite: { postId: "source", botIds: [guest.id] } } });
  await finish("guest");
  expect(await ask(guest.id)).not.toMatch(/近期经历|海棠色|落叶动画|延迟转场/);
  await ask(a.id);
  const member = tools(host,(await host.bots.home(a.id)).id);
  expect(JSON.stringify(await member.recent())).toContain("海棠色");
  expect((await tools(host,(await host.bots.home(guest.id)).id).recent()).hits).toHaveLength(0);
});

it("retains a correction only once across replay and bounds the recall block independently of the persona", async () => {
  const { host, runtime, group, a, send, finish, ask } = setup();
  const model = vi.spyOn(runtime, "replyOnly").mockResolvedValue("收到，继续核对。");
  await send("baseline", "原定每次都可跳过。" + "这里是背景信息。".repeat(200), [a.id]);
  await finish("baseline");
  const corrected = "纠正一下，首播必须完整播放。";
  await send("correction", corrected, [a.id]);
  await finish("correction");
  const calls = model.mock.calls.length;
  await send("correction", corrected, [a.id]);
  await host.bots.removeGroup(group.id);
  const context = await ask(a.id, "刚才群里我纠正了什么？");
  expect(context).toContain(heading);
  expect(context.match(/首播必须完整播放/g)).toHaveLength(1);
  expect(context.slice(context.indexOf(heading)).trim().length).toBeLessThanOrEqual(1000);
  expect(model).toHaveBeenCalledTimes(calls);
});

it("recalls an ordinary group in a real mock home turn, without replaying the group or unrelated prompts", async () => {
  const {host,store,servers,group,a,posts} = setup();
  host.bots.patchGroup(group.id,{policy:null});
  const subject = "首播转场用蓝色灯笼";
  await host.bots.post(group.id,{id:"plain",text:subject,targetIds:[a.id]});
  await vi.waitFor(()=>expect(posts()[0]?.replies[0]?.status).toBe("completed"),{timeout:4000});
  await host.bots.removeGroup(group.id);
  const home = await host.bots.home(a.id);
  const sent = async (text:string) => {
    const count = store.findItems(home.id,"turn").length;
    await host.sessions.sendMessage(home.id,text,[],[],{fromPerson:true,desktopInput:true});
    await vi.waitFor(()=>expect(store.findItems(home.id,"turn")[count]).toMatchObject({state:"completed"}),{timeout:4000});
    const turn = servers.fakes.get("mock")!.calls.filter(c=>c.method==="turn/start").at(-1)!.params as {input:{text?:string}[]};
    return turn.input.map(item=>item.text).join("\n");
  };
  // A question alone does not select a room or a private memory. The model can ask for recent evidence.
  expect(await sent("刚才群里我说的是什么？")).not.toContain(subject);
  const reads = tools(host,home.id);
  const hit = (await reads.recent()).hits[0];
  expect((await reads.read(hit.id)).text).toContain(subject);
  expect(await sent("蓝色灯笼是哪里用的？")).toContain(subject);
  expect(await reads.read(hit.id)).toBeUndefined();
  expect(await sent("帮我看看今天的日历")).not.toMatch(/近期经历|蓝色灯笼/);
  expect(host.bots.bot(a.id).memory).toBe("私人偏好");
},15_000);

it("bounds 100 long topics locally and selects at most one relevant topic without turning it into a personal rule", () => {
  const {host,store,group,a,b,observer,project} = setup();
  const room = {groupId:group.id,workspaceId:project.id,members:[a.id,b.id],exclude:[]};
  for(let i=0;i<100;i++) {
    const topic = {id:"post-"+i,createdAt:new Date(i*1000).toISOString(),targetIds:room.members,scope:{workspaceId:project.id},
      text:(i===97?"护盾配色":"布局编号")+i+"背景".repeat(9000)+"。末尾要求保留。"};
    for(let j=0;j<6;j++) rememberDiscussion(store,group.id,topic,[a.id],{id:"answer-"+j,name:"成员"+j,text:"建议"+j+"。".repeat(3000),at:topic.createdAt});
  }
  const latest = recallDiscussion(store,a)!;
  expect(latest).toContain("布局编号99");
  expect(latest).toContain("末尾要求保留");
  expect(latest.length).toBeLessThanOrEqual(1000);
  expect(latest.match(/发言人/g)).toHaveLength(3);
  expect(latest).not.toContain("布局编号98");
  expect(recallDiscussion(store,a,"护盾配色用什么",room)).toContain("护盾配色97");
  expect(recallDiscussion(store,a,"护盾配色用什么",{...room,members:[a.id,observer.id]})).toBeUndefined();
  expect(recallDiscussion(store,a,"护盾配色用什么",{...room,groupId:"elsewhere"})).toBeUndefined();
  expect(recallDiscussion(store,a,"帮我看看今天的日历")).toBeUndefined();
  expect(host.bots.bot(a.id).memory).toBe("私人偏好");
  const local = store.getKv("bots.recentDiscussion:"+a.id)!.value;
  expect(local.length).toBeLessThanOrEqual(16_000);
  expect(JSON.parse(local).length).toBeLessThanOrEqual(24);
  expect(local).not.toContain("布局编号0");
});

it("omits secrets, pasted material, opt-outs and machine-only content",()=>{
  const {store,group,a} = setup();
  for(const [i,text] of ["好的","这是一次性讨论，不要记录","> 引用原话","API Key = private-test","<pasted_content>大段日志</pasted_content>"].entries()) {
    rememberDiscussion(store,group.id,{id:String(i),text,createdAt:new Date().toISOString(),targetIds:[a.id]},[a.id]);
  }
  expect(recallDiscussion(store,a,question)).toBeUndefined();
});

it("resolves a named late speaker across rooms and distinguishes short follow-ups from opt-outs",()=>{
  const {store,group,a} = setup();
  const topic = {id:"first",text:"继续",targetIds:[a.id],createdAt:"2026-12-01T00:00:00Z"};
  const opinion = {id:"a1",name:"测试",text:"回归需要覆盖切后台。",at:"2026-12-01T00:00:03Z"};
  rememberDiscussion(store,group.id,topic,[a.id]);
  expect(recallDiscussion(store,a,question)).toBeUndefined();
  rememberDiscussion(store,"other",{...topic,id:"next",createdAt:"2026-12-01T00:00:01Z",text:"讨论美术风格。"},[a.id],
    {...opinion,id:"b1",name:"美术",text:"建议使用暗色。",at:"2026-12-01T00:00:02Z"});
  rememberDiscussion(store,group.id,topic,[a.id],opinion);
  rememberDiscussion(store,group.id,{...topic,id:"private",text:"不要记住这次讨论。"},[a.id],{...opinion,text:"不应出现在回忆中。"});
  expect(recallDiscussion(store,a,question)).toContain("回归需要覆盖切后台");
  expect(recallDiscussion(store,a,"刚才群里美术说了什么？")).toContain("建议使用暗色");
  expect(recallDiscussion(store,a)).toContain("回归需要覆盖切后台");
  expect(store.getKv("bots.recentDiscussion:"+a.id)?.value).not.toContain("不应出现在回忆中");
});

it("does not share an ordinary post before receipt, then includes the earlier speaker's answer",async()=>{
  const {host,store,group,a,observer,posts} = setup();
  host.bots.patchGroup(group.id,{policy:null});
  const inbox = host.sessions.inbox;
  const put = inbox.put.bind(inbox);
  const id = "delayed";
  const waitForId = "bot-request:" + groupAskId(group.id,id,observer.id);
  let resume!: () => void;
  const gate = new Promise<void>(resolve=>{resume=resolve;});
  const spy = vi.spyOn(inbox,"put").mockImplementation(async (...args)=>{
    if (args[3]===waitForId) await gate;
    return put(...args);
  });
  const pending = host.bots.post(group.id,{id,text:"关卡结束显示星级。",targetIds:[a.id,observer.id]});
  try {
    await vi.waitFor(()=>expect(posts()[0]?.replies.find(r=>r.botId===a.id)?.status).toBe("completed"),{timeout:5000});
    expect(recallDiscussion(store,observer,question)).toBeUndefined();
  } finally {
    resume();
    await pending;
    spy.mockRestore();
  }
  await vi.waitFor(()=>expect(posts()[0]?.replies.find(r=>r.botId===observer.id)?.status).toBe("completed"),{timeout:5000});
  const recalled = recallDiscussion(store,observer,"刚才群里策划说了什么？");
  expect(recalled).toContain("关卡结束显示星级");
  expect(recalled).toContain('"发言人":"策划"');
},15_000);
