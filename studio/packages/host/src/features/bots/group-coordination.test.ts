import { groupTool,groupCall } from "./chat-tools.test-support.js";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_BOT_PREFERENCES, type ModelProfile } from "@amo-studio/protocol";
import { removeTempDir, TINY_PNG_BASE64 } from "@amo-studio/testkit";
import { afterEach, expect, it, vi } from "vitest";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { setWorkspaceAllowedBots } from "../../store/workspace-bots.js";
import { GroupCoordinations } from "./group-coordination.js";
import { projectToolArgs } from "./group-intent.js";
import { directoryRecord, panelMembers, panelSummary } from "./group-panel.js";

const profiles: ModelProfile[] = [
  { id: "mock", label: "Mock", runtime: "codex", provider: null, model: null },
  { id: "dsh", label: "DSH", runtime: "dsh", provider: null, model: null },
];
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

function setup() {
  const root = mkdtempSync(join(tmpdir(), "amo-coordination-"));
  const store = new Store(join(root, "studio.db"));
  const servers = new FakeServers(profiles);
  const runtime = new CodexRuntime({ store, servers, profiles });
  const host = new HostService(store, runtime, profiles, { commonDir: join(root, "common") });
  cleanup.push(async () => { host.bots.stopCoordinations(); host.duty.stop(); await servers.close(); store.close(); await removeTempDir(root); });
  const input = { name: "设计", profileId: "mock", purpose: "设计", memory: "私人记忆", workspaceId: null, enabled: true };
  const a = host.bots.save(input);
  const b = host.bots.save({ ...input, name: "测试" });
  const group = host.bots.saveGroup({ name: "讨论", memberIds: [a.id, b.id] });
  const post = { id: "first", text: "讨论布局，先别开工", targetIds: group.memberIds, coordination: { mode: "collaborate", hostId: a.id } };
  return { root, store, host, input, runtime, servers, a, b, group, post, posts: () => host.bots.posts(group.id) };
}

it("团队附图随讨论和普通消息送达，重试校验图片顺序且不重复派发", async () => {
  const { host, group, posts, runtime, store, a, post } = setup();
  const save = (name: string) => host.attachments.save(Buffer.from(TINY_PNG_BASE64, "base64"), { name, mime: "image/png" });
  const first = save("版式.png"), second = save("图标.png");
  const files = [first, second];
  const attachments = files.map(image => image.id);
  const model = vi.spyOn(runtime, "replyOnly").mockResolvedValue("已核对两张图");
  const payload = { ...post, text: "核对【图片 1：版式.png】【图片 2：图标.png】", attachments };
  const invalid = host.attachments.saveFile(Buffer.from("text"), "file.txt");
  for (const bad of [[invalid.id], [first.id, first.id], ["missing"], [1]]) {
    await expect(host.bots.post(group.id, { ...payload, attachments: bad })).rejects.toMatchObject({ code: "bad_request" });
  }
  expect(posts()).toHaveLength(0);
  const root = await host.bots.post(group.id, payload);
  expect(root.images).toEqual(files.map(({id,path}) => ({id,path})));
  await vi.waitFor(() => expect(posts().some(row => row.coordination?.stage === "summary" && row.replies[0]?.status === "completed")).toBe(true));
  expect(model.mock.calls.length).toBeGreaterThanOrEqual(2);
  for (const [input] of model.mock.calls) expect(input.images).toEqual(files);
  expect(posts().find(row => row.id === root.id)?.images).toEqual(root.images);
  await expect(host.bots.post(group.id, { ...payload, attachments: [...attachments].reverse() })).rejects.toMatchObject({ code: "conflict" });
  const plain = { id: "plain", targetIds: [a.id], text: "【图片 1：图标.png】", attachments: [second.id] };
  const sent = await host.bots.post(group.id, plain);
  await host.bots.post(group.id, plain);
  const session = sent.replies[0]!.sessionId!;
  await vi.waitFor(() => expect(store.findItems(session, "user").flatMap(item => item.type === "user" ? item.images?.map(image => image.id) ?? [] : [])).toEqual([second.id]));
});

function projectGroup() {
  const env = setup();
  const { host, root, a, group, posts } = env;
  const path = join(root,"SuperCards");
  mkdirSync(join(path,"Assets","SceneShelf"),{recursive:true});
  const file = join(path,"Assets","unshared.txt");
  writeFileSync(file,"不应进入模型的内容");
  const project = host.projects.addWorkspace({name:"SuperCards",path});
  host.bots.save({...env.input,name:"小夏",executionMode:"read-only"},a.id);
  host.bots.patchGroup(group.id,{ownerId:a.id,policy:{mode:"direct",workspaceId:project.id}});
  const message = (id:string, text:string, topicId:string|null = null) => ({
    id, text, organize:"discuss", targetIds:[], natural:{mode:"direct",topicId}, scope:{workspaceId:project.id},
  });
  const send = async (id:string, text:string, topicId:string|null = null, targetIds:string[] = []) => {
    await host.bots.post(group.id,{...message(id,text,topicId),targetIds});
    const result = () => posts().find(p=>p.rootPostId===id && p.coordination?.stage==="summary")?.replies[0]?.result;
    await vi.waitFor(()=>expect(result()).toBeTruthy());
    return result()!;
  };
  return {...env,project,file,message,send};
}

it("answers casual project chat directly with its context, without inviting specialists or creating work",async()=>{
  const {runtime,store,send,posts,project,a}=projectGroup();
  const model=vi.spyOn(runtime,"replyOnly").mockResolvedValueOnce("你觉得哪一回合最慢？")
    .mockResolvedValueOnce("那就先聊开局的等待时间。");
  await send("one","这战斗节奏有点慢");
  expect(await send("two","第一回合吧","one")).toBe("那就先聊开局的等待时间。");
  expect(model).toHaveBeenCalledTimes(2);
  const input=JSON.parse(model.mock.calls.at(-1)![0].text);
  expect(input.上下文).toEqual([{本人:"这战斗节奏有点慢",回复:"你觉得哪一回合最慢？"}]);
  expect(input.候选成员).toBeUndefined();
  expect(posts().every(p=>p.targetIds.length===1 && p.targetIds[0]===a.id)).toBe(true);
  expect(store.listTasks().filter(t=>t.workspaceId===project.id)).toHaveLength(0);
});

it("answers a named read-only directory check from real paths and keeps the original scope through two natural follow-ups",async()=>{
  const {host,runtime,store,group,posts,project,file,message,send,a} = projectGroup();
  const before = readdirSync(project.path,{recursive:true});
  const model = vi.spyOn(runtime,"replyOnly").mockImplementation(async ({text})=>{
    const input = JSON.parse(text);
    if (input.群内工具) return groupCall({text},{action:"directories",depth:2});
    return JSON.stringify([{index:input.实际目录.indexOf("Assets/SceneShelf")+1,purpose:"可能存放场景"}]);
  });
  const original = "@小夏 帮我检查一下当前项目的目录结构，简单介绍一下主要目录分别是做什么的。只读查看，不修改任何文件，300字以内。";
  const follow = "直接看就行。";
  const last = "确认，按原来的要求，只查看目录结构。";
  const first = await send("one",original,null,[a.id]);
  expect(first).toContain("Assets/SceneShelf");
  expect(first).toContain("可能存放场景");
  expect(first.length).toBeLessThanOrEqual(300);
  expect(posts()[1]?.coordination).toMatchObject({directReply:true,resolution:"directories"});
  const second = await send("two",follow,"one");
  expect(await send("three",last,"two")).toContain("Assets/SceneShelf");
  await host.bots.post(group.id,message("three",last,"two"));
  expect(model).toHaveBeenCalledTimes(6);
  const requests = model.mock.calls.map(([args])=>JSON.parse(args.text));
  expect(requests[0]).toMatchObject({成员:"小夏",项目:"SuperCards",群内工具:{tool:"bot_group_action"},议题:original});
  expect(requests[1].实际目录).toEqual(["Assets","Assets/SceneShelf"]);
  expect(requests[4].上下文).toEqual([{本人:original,回复:first},{本人:follow,回复:second}]);
  for (const secret of [project.path,"unshared.txt","不应进入模型的内容","私人记忆"]) expect(JSON.stringify(requests)).not.toContain(secret);
  expect(posts()).toHaveLength(6);
  expect(posts().flatMap(p=>p.replies).every(r=>!r.taskId && !r.sessionId)).toBe(true);
  expect(store.listTasks().filter(t=>t.workspaceId===project.id)).toHaveLength(0);
  expect(readdirSync(project.path,{recursive:true})).toEqual(before);
  expect(readFileSync(file,"utf8")).toBe("不应进入模型的内容");
});

it("keeps the person's full constraints but avoids replaying long prior replies to every panel member", async () => {
  const { runtime, send, host, input, group, a, b } = projectGroup();
  const c = host.bots.save({...input, name:"策划"});
  host.bots.patchGroup(group.id,{memberIds:[a.id,b.id,c.id]});
  const earlier = "请只给建议，" + "背景".repeat(100) + "。末尾要求：禁止修改文件";
  const long = "以往意见".repeat(740) + "末尾标识";
  const model = vi.spyOn(runtime, "replyOnly").mockResolvedValueOnce(long);
  await send("old", "小夏，" + earlier);
  model.mockImplementationOnce(groupTool({"action":"collaborate","panel":{"chair":1,"speakers":[2,3],"standalone":true}}))
    .mockResolvedValueOnce("第一条意见").mockResolvedValueOnce("第二条意见").mockResolvedValueOnce('{"summary":"检查影响"}');
  await send("new","请测试和策划分别讨论，沿用原限制。","old");
  const prompts = model.mock.calls.slice(1).map(([args]) => args.text);
  expect(prompts).toHaveLength(4);
  if (process.env.AMO_MESSAGE_BENCHMARK) console.log({ panelChars: prompts.join("").length });
  for (const prompt of prompts) expect(prompt).toContain(earlier);
  expect(prompts[0]).toContain(long);
  expect(prompts[3]).toContain(long);
  for (const prompt of prompts.slice(1,3)) expect(JSON.parse(prompt).上下文).toEqual([{ 本人: "小夏，" + earlier }]);
});

it.each(["请策划比较刚才第二种方案。","请策划评估测试的建议。"])("preserves the former speaker's own words on a named follow-up even when the router says standalone (%s)", async text => {
  const {runtime,send,host,input,group,a,b}=projectGroup();
  const c=host.bots.save({...input,name:"策划"});
  host.bots.patchGroup(group.id,{memberIds:[a.id,b.id,c.id]});
  const model=vi.spyOn(runtime,"replyOnly").mockImplementationOnce(groupTool({"action":"collaborate","panel":{"chair":1,"speakers":[2]}}))
    .mockResolvedValueOnce("第二种方案用分组计时").mockResolvedValueOnce('{"summary":"两种都可以"}');
  await send("prior","请测试提方案");
  model.mockImplementationOnce(groupTool({"action":"collaborate","panel":{"chair":1,"speakers":[3],"standalone":true}}))
    .mockResolvedValueOnce("应对照计时").mockResolvedValueOnce('{"summary":"核对计时"}');
  await send("change",text,"prior");
  const speaker=JSON.parse(model.mock.calls.at(-2)![0].text);
  expect(speaker.成员).toBe("策划");
  expect(speaker.上下文[0].回复).toContain("两种都可以");
  expect(speaker.上轮原话).toEqual([{成员:"测试",意见:"第二种方案用分组计时"}]);
});

it("does not publish a late directory result when the chair loses project access",async()=>{
  const {host,runtime,store,group,posts,project,b,message} = projectGroup();
  const waiting = delayedReply();
  const model = vi.spyOn(runtime,"replyOnly").mockImplementationOnce(groupTool({"action":"directories"})).mockImplementation(()=>waiting.promise);
  await host.bots.post(group.id,message("one","请介绍项目目录"));
  await vi.waitFor(()=>expect(model).toHaveBeenCalledTimes(2));
  setWorkspaceAllowedBots(store,project.id,[b.id]);
  waiting.resolve('[{"index":1,"purpose":"迟到的说明"}]');
  await vi.waitFor(()=>expect(posts()[0]?.coordination?.stopped).toBe(true));
  expect(posts()).toHaveLength(1);
  expect(JSON.stringify(posts())).not.toMatch(/迟到的说明|SceneShelf/);
});

it("declines an out-of-policy assignment in a plan-first room without a second routing pass",async()=>{
  const {host,runtime,group,project,message,posts,store}=projectGroup();
  host.bots.patchGroup(group.id,{policy:{mode:"plan",workspaceId:project.id}});
  const model=vi.spyOn(runtime,"replyOnly").mockImplementationOnce(groupTool({action:"assign",kind:"lead",changesAllowed:true,member:2}));
  const root=message("proposal","先规划，再决定是否开工。");
  await host.bots.post(group.id,{...root,natural:{mode:"plan",topicId:null}});
  await vi.waitFor(()=>expect(posts()[0]?.replies[0]?.result).toContain("先给出方案"));
  expect(model).toHaveBeenCalledOnce();
  expect(posts()[0]?.coordination?.resolution).toBe("blocked");
  expect(store.listTasks().filter(t=>t.workspaceId===project.id)).toHaveLength(0);
});

it("sends one ordinary answer per explicitly selected project group member",async()=>{
  const {host,runtime,group,message,posts,a,b}=projectGroup();
  const model=vi.spyOn(runtime,"replyOnly").mockImplementation(async input=>JSON.parse(input.text).成员+"独立答复");
  await host.bots.post(group.id,{...message("pair","你们分别怎么看？"),targetIds:[a.id,b.id]});
  await vi.waitFor(()=>expect(posts().flatMap(p=>p.replies).filter(r=>r.status==="completed")).toHaveLength(2));
  expect(model).toHaveBeenCalledTimes(2);
  expect(posts().flatMap(p=>p.replies.map(r=>r.botId)).sort()).toEqual([a.id,b.id].sort());
  expect(model.mock.calls.map(([r])=>JSON.parse(r.text).议题)).toEqual(["你们分别怎么看？","你们分别怎么看？"]);
});

it("settles a directory request addressed to several members without leaving phantom work in the group",async()=>{
  const {host,runtime,group,posts,message,a,b} = projectGroup();
  const model = vi.spyOn(runtime,"replyOnly").mockImplementationOnce(groupTool({"action":"directories","depth":2})).mockResolvedValueOnce("[]");
  await host.bots.post(group.id,{...message("multi","@小夏 @测试 只读查看目录"),targetIds:[a.id,b.id]});
  await vi.waitFor(()=>expect(posts()[0]?.replies[0]?.result).toContain("SceneShelf"));
  expect(posts().flatMap(p=>p.replies).map(r=>r.status)).toEqual(["completed"]);
  expect(model).toHaveBeenCalledTimes(2);
  model.mockImplementationOnce(groupTool({action:"discuss"})).mockResolvedValueOnce("测试意见").mockResolvedValueOnce('{"summary":"检查结果"}');
  await host.bots.post(group.id,{...message("discuss","@小夏 @测试 讨论测试方法","multi"),targetIds:[a.id,b.id]});
  await vi.waitFor(()=>expect(posts()[0]?.replies[0]?.result).toContain("检查结果"));
  expect(posts()[1]?.replies).toMatchObject([{botId:b.id,status:"completed",result:"测试意见"}]);
  expect(posts()[0]?.replies[0]?.botId).toBe(a.id);
  expect(model.mock.calls[3]![0].text).not.toContain("SceneShelf");
});

it("keeps malformed intent, forged paths and unconfirmed writes out of both the directory reader and work queue",async()=>{
  const {runtime,store,posts,send} = projectGroup();
  const model = vi.spyOn(runtime,"replyOnly").mockResolvedValueOnce("同意开工")
    .mockImplementationOnce(groupTool({"action":"directories","path":"../"})).mockImplementationOnce(groupTool({"action":"assign"}));
  await send("one","看看");
  await send("two","再看看","one");
  await send("three","评估一下","two");
  expect(model).toHaveBeenCalledTimes(3);
  expect(posts().find(p=>p.rootPostId==="one")?.replies[0]?.result).toBe("同意开工");
  expect(posts().filter(p=>p.id!=="one" && p.rootPostId!=="one").every(p=>p.coordination?.resolution==="blocked")).toBe(true);
  expect(store.listTasks().filter(t=>t.lead)).toHaveLength(0);
});

it("rejects natural routing for stale drafts, guest summaries or batches and never carries the project transcript to ordinary chat",async()=>{
  const {host,runtime,group,project,b,message,send,posts} = projectGroup();
  const model = vi.spyOn(runtime,"replyOnly").mockImplementationOnce(groupTool({"action":"directories","depth":2})).mockResolvedValueOnce("无效说明").mockResolvedValue("普通答复");
  expect(await send("one","只读目录")).toContain("SceneShelf");
  await expect(host.bots.post(group.id,message("stale","确认"))).rejects.toThrow("新话题");
  const batch = {id:"00000000-0000-4000-8000-000000000001",index:0,count:2};
  await expect(host.bots.post(group.id,{...message(batch.id+"-0","看看","one"),scope:{workspaceId:project.id,batch}})).rejects.toThrow();
  const invite = {postId:"one",botIds:[b.id]};
  await expect(host.bots.post(group.id,{...message("guest","看看","one"),targetIds:[b.id],scope:{workspaceId:project.id,invite}})).rejects.toThrow();
  await expect(host.bots.post(group.id,{...message("no-organize","看看","one"),organize:undefined})).rejects.toThrow();
  expect(model).toHaveBeenCalledTimes(2);
  host.bots.patchGroup(group.id,{policy:null});
  await host.bots.post(group.id,{id:"ordinary",text:"你有什么看法？",targetIds:[],organize:"discuss"});
  await vi.waitFor(()=>expect(posts()[0]?.replies[0]?.result).toBe("普通答复"));
  expect(model.mock.calls[2]![0].text).not.toMatch(/上下文|SceneShelf|只读目录|实际目录|意图判断/);
});

it("keeps the inspection schema closed and never promotes evidence to an approved plan",async()=>{
  for (const query of [{kind:"source",terms:["../secret"]},{kind:"source",terms:["C:/src"]},{kind:"diff",revision:"HEAD~3"},
    {kind:"git",command:"git push"},{kind:"git",limit:999},{kind:"files",terms:[]}])
    expect(projectToolArgs({action:"inspect",query})).toBeUndefined();
  const {project,runtime,posts,send,store}=projectGroup();
  const model=vi.spyOn(runtime,"replyOnly").mockImplementationOnce(groupTool({"action":"inspect","query":{"kind":"files","terms":["unshared"]}}))
    .mockImplementationOnce(groupTool({"action":"approve","changesAllowed":true,"round":1}));
  expect(await send("list","查找 unshared 文件")).toContain("Assets/unshared.txt");
  expect(await send("follow","继续","list")).toContain("没有可直接采用");
  expect(JSON.stringify(model.mock.calls)).not.toContain("不应进入模型的内容");
  expect(posts().find(p=>p.id==="follow")?.coordination?.resolution).toBe("blocked");
  expect(store.listTasks().filter(t=>t.workspaceId===project.id)).toHaveLength(0);
});

it("rejects working-file names supplied only by the model or a previous reply",async()=>{
  const {send,runtime,store,project}=projectGroup();
  const model=vi.spyOn(runtime,"replyOnly").mockResolvedValueOnce("建议查看 Other.ts。")
    .mockImplementationOnce(groupTool({"action":"inspect","query":{"kind":"git","workingFiles":["Other.ts"]}}));
  await send("reply","小夏，你有什么建议？");
  expect(await send("file","请查 Entry.ts 是否有改动","reply")).toContain("未能在本人消息中核对指定文件");
  expect(model).toHaveBeenCalledTimes(2);
  expect(store.listTasks().filter(t=>t.workspaceId===project.id)).toHaveLength(0);
});

it("supports a live source follow-up and sharing a previous conclusion without rescanning the project",async()=>{
  const {project,send,posts,runtime,b}=projectGroup();
  const path=join(project.path,"Scene.ts");
  writeFileSync(path,"const level = 17;");
  const query='{"action":"inspect","query":{"kind":"source","terms":["Scene.ts"]}}';
  const model=vi.spyOn(runtime,"replyOnly").mockImplementationOnce(groupTool(query)).mockResolvedValueOnce("第 1 行是 17")
    .mockImplementationOnce(groupTool(query)).mockResolvedValueOnce("第 1 行是 28")
    .mockImplementationOnce(groupTool({"action":"inspect","query":{"kind":"previous"},"panel":{"chair":1,"speakers":[2]}}))
    .mockResolvedValueOnce("沿用 28").mockResolvedValueOnce('{"summary":"原结果为 28"}');
  expect(await send("inspect","读 Scene.ts")).toContain("第 1 行是 17");
  writeFileSync(path,"const level = 28;");
  expect(await send("again","再看一次","inspect")).toContain("第 1 行是 28");
  writeFileSync(path,"const level = 39;");
  expect(await send("panel","让测试讨论刚才的结果，不重新读","again")).toContain("原结果为 28");
  const calls=model.mock.calls.map(([req])=>JSON.parse(req.text));
  expect(calls[1].只读依据.excerpts).toEqual(["Scene.ts L1\n1 const level = 17;"]);
  expect(calls[3].只读依据.excerpts).toEqual(["Scene.ts L1\n1 const level = 28;"]);
  expect(calls[5].只读依据.excerpts[0]).toContain("第 1 行是 28");
  expect(calls[6].只读依据).toEqual(calls[5].只读依据);
  expect(JSON.stringify(calls)).not.toMatch(/level = 39|私人记忆|不应进入模型/);
  expect(posts().find(p=>p.id==="panel")?.replies[0]).toMatchObject({botId:b.id,result:"沿用 28"});
  expect(JSON.stringify(posts())).not.toContain("const level");
});

it.each(["RewardClock","NotInEvidence","../../private"])("only traces an identifier from the first source excerpt (%s)",async symbol=>{
  const {project,runtime,send,posts}=projectGroup();
  writeFileSync(join(project.path,"Entry.ts"),"const ready = RewardClock.canClaim();");
  writeFileSync(join(project.path,"RewardClock.ts"),"export class RewardClock { static canClaim() { return false; } }");
  const model=vi.spyOn(runtime,"replyOnly").mockImplementationOnce(groupTool({"action":"inspect","query":{"kind":"source","terms":["Entry.ts"],"trace":true}}))
    .mockResolvedValueOnce(symbol).mockResolvedValueOnce("检查领取条件");
  const answer=await send("trace","检查 Entry.ts 中无法领取的原因");
  const calls=model.mock.calls.map(([req])=>JSON.parse(req.text));
  expect(calls[1].只读依据.excerpts).toEqual(["Entry.ts L1\n1 const ready = RewardClock.canClaim();"]);
  const linked=symbol==="RewardClock";
  expect(calls[2].只读依据.excerpts).toHaveLength(linked?2:1);
  expect(JSON.stringify(calls[2]).includes("return false")).toBe(linked);
  expect(answer.includes("RewardClock.ts")).toBe(linked);
  expect(JSON.stringify(posts())).not.toContain("return false");
});

it("does not disclose a project query to a room with a restricted non-speaking member",async()=>{
  const {project,send,posts,runtime,store,a}=projectGroup();
  setWorkspaceAllowedBots(store,project.id,[a.id]);
  const model=vi.spyOn(runtime,"replyOnly").mockImplementation(groupTool({"action":"inspect","query":{"kind":"source","terms":["unshared.txt"]}}));
  expect(await send("one","小夏，查一下项目源码")).toContain("受限项目资料");
  expect(model).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(posts())).not.toContain("不应进入模型");
});

it.each(["stop","permission"])("drops source analysis when cancelled or access changes (%s)",async reason=>{
  const {project,host,posts,runtime,store,a,group,message}=projectGroup();
  const waiting=delayedReply();
  const model=vi.spyOn(runtime,"replyOnly").mockImplementationOnce(groupTool({"action":"inspect","query":{"kind":"source","terms":["unshared.txt"]}}))
    .mockImplementation(()=>waiting.promise);
  await host.bots.post(group.id,message("inspection","小夏，查一下源码"));
  await vi.waitFor(()=>expect(model).toHaveBeenCalledTimes(2));
  if(reason==="stop") host.bots.stopCoordination(group.id,"inspection");
  else setWorkspaceAllowedBots(store,project.id,[a.id]);
  waiting.resolve("不应回群的原文");
  await vi.waitFor(()=>expect(posts()[0]?.coordination?.stopped).toBe(true));
  expect(posts()).toHaveLength(1);
  expect(JSON.stringify(posts())).not.toMatch(/不应回群|不应进入模型/);
});

function delayedReply() {
  let resolve!: (value: string) => void;
  const promise = new Promise<string>(done => { resolve = done; });
  return { promise, resolve };
}

it("uses the real former speakers and an older directory record without rescanning or inventing attributions",async()=>{
  const {host,runtime,group,input,a,b,posts,send,message,project,store}=projectGroup();
  const c=host.bots.save({...input,name:"小绘"}), d=host.bots.save({...input,name:"小策"}), extra=host.bots.save({...input,name:"小管"});
  host.bots.patchGroup(group.id,{memberIds:[a.id,b.id,c.id,d.id,extra.id]});
  const panel=(speakers:number[]|"previous",directories=false)=>JSON.stringify({action:"collaborate",panel:{chair:1,speakers,directories,standalone:speakers==="previous"}});
  const model=vi.spyOn(runtime,"replyOnly").mockImplementationOnce(groupTool({"action":"directories","depth":2})).mockResolvedValueOnce("[]");
  await send("read","只读查看项目目录");
  mkdirSync(join(project.path,"CreatedLater"));
  for(const id of ["one","two","three"]) {
    model.mockResolvedValueOnce("已讨论"+id);
    await send(id,"小夏，讨论一下"+id, id==="one"?"read":id==="two"?"one":"two");
  }
  model.mockImplementationOnce(groupTool(panel([2,3,4]))).mockResolvedValueOnce("测试意见").mockResolvedValueOnce("美术意见")
    .mockResolvedValueOnce("策划意见").mockResolvedValueOnce('{"summary":"先体验再核对。","note":"选取同一场对局。"}');
  await host.bots.post(group.id,{...message("named","@测试 @小绘 @小策 分别说说入门方法，由小夏汇总","three"),targetIds:[b.id,c.id,d.id]});
  await vi.waitFor(()=>expect(posts()[0]?.replies[0]?.result).toContain("主持人补充"));
  expect(posts()[1]?.replies.map(r=>r.botId)).toEqual([b.id,c.id,d.id]);
  expect(posts()[0]?.replies[0]?.botId).toBe(a.id);
  const offset=model.mock.calls.length;
  model.mockImplementation(async({text})=>{
    const req=JSON.parse(text);
    if (req.群内工具) return groupCall({text},panel("previous",true));
    if (req.已有意见.length) return '{"summary":"小绘选择了不存在的目录。","speakers":[{"name":"小绘","text":"选择另一个目录"}]}';
    return req.成员+"选择 SceneShelf";
  });
  const result=await send("again","小夏，请刚才三位成员结合之前的目录继续讨论，只讨论。","named");
  const calls=model.mock.calls.slice(offset).map(([v])=>JSON.parse(v.text));
  expect(calls).toHaveLength(5);
  expect(calls[0].上轮发言人).toEqual(["测试","小绘","小策"]);
  for(const req of calls.slice(1,4)) {
    expect(req.目录记录.当时的结果).toContain("Assets/SceneShelf");
    expect(req.目录记录.当时的结果).not.toContain("CreatedLater");
    expect(req.上轮原话.map((r:{意见:string})=>r.意见)).toEqual(["测试意见","美术意见","策划意见"]);
    expect(req.已有意见).toEqual([]);
    expect(req.上下文.at(-1).本人).toContain("入门方法");
    expect(req.上下文.at(-1).回复).toBeTruthy();
  }
  const instructions=model.mock.calls.at(-1)![0].instructions;
  expect(instructions).toContain("只用本轮成员明确表达的内容");
  expect(instructions).toContain("不要代写成员发言");
  expect(calls.at(-1).已有意见).toEqual(["测试","小绘","小策"].map(name=>({name,text:name+"选择 SceneShelf"})));
  expect(result).not.toContain("不存在");
  expect(result).toContain("原文");
  expect(posts()[1]?.replies.map(r=>r.result)).toEqual(["测试选择 SceneShelf","小绘选择 SceneShelf","小策选择 SceneShelf"]);
  expect(store.listTasks().filter(t=>t.workspaceId===project.id)).toHaveLength(0);
  host.bots.patchGroup(group.id,{memberIds:[a.id,b.id,c.id,extra.id]});
  const count=model.mock.calls.length;
  expect(await send("removed","刚才三人继续","again")).toContain("无法按要求");
  expect(model.mock.calls).toHaveLength(count+1);
});

it("separates an addressed chair from four speakers and refuses unverified directory references",async()=>{
  const {host,runtime,group,input,a,b,posts,send}=projectGroup();
  const team=[a,b,...["策划","程序","美术"].map(name=>host.bots.save({...input,name}))];
  host.bots.patchGroup(group.id,{memberIds:team.map(r=>r.id)});
  const model=vi.spyOn(runtime,"replyOnly").mockImplementation(async({text})=>{
    const req=JSON.parse(text);
    if (req.群内工具) return groupCall({text},{action:"collaborate",panel:{chair:1,speakers:[2,3,4,5],directories:req.议题==="结合以前的目录"}});
    if (req.已有意见.length) return '{"summary":"分别核对规则和交互。"}';
    return req.成员+"独立发言";
  });
  await send("four","小夏，你组织一下策划、程序、美术、测试讨论");
  expect(posts()[1]?.coordination?.directReply).toBeUndefined();
  expect(posts()[1]?.replies.map(r=>r.botId)).toEqual(team.slice(1).map(b=>b.id));
  expect(posts()[0]?.replies[0]?.botId).toBe(a.id);
  expect(model).toHaveBeenCalledTimes(6);
  expect(await send("missing","结合以前的目录","four")).toContain("没有找到");
  expect(model).toHaveBeenCalledTimes(7);
});

it("does not let a chair simulate an explicitly requested team when no speakers were selected",async()=>{
  const {host,runtime,group,posts,message}=projectGroup();
  const model=vi.spyOn(runtime,"replyOnly").mockImplementationOnce(groupTool({"action":"collaborate"}));
  await host.bots.post(group.id,message("missing","小夏，请组织讨论。"));
  await vi.waitFor(()=>expect(posts()[0]?.coordination?.issue).toContain("未能邀请"));
  expect(model).toHaveBeenCalledOnce();
  expect(posts().flatMap(p=>p.replies)).toEqual([]);
});

it("rejects unrequested speakers, duplicate roles, stale roster numbers and synthetic member lists",()=>{
  const {host,a,b,input}=setup();
  const c=host.bots.save({...input,name:"策划"}),d=host.bots.save({...input,name:"小绘"});
  const team=[a,b,c,d];
  const select=(speakers:number[])=>panelMembers({chair:1,speakers},team,[b.id,c.id],a.id,[]);
  expect(select([2,3])?.map(p=>p.id)).toEqual([a.id,b.id,c.id]);
  for (const ids of [[2],[2,3,4],[2,2,3],[2,3,1],[2,3,9]]) expect(select(ids)).toBeUndefined();
  expect(panelMembers({chair:4,speakers:[2,3]},team,[b.id,c.id],a.id,[])).toBeUndefined();
  expect(panelMembers({chair:1,speakers:"previous"},team,[],a.id,[])).toBeUndefined();
  for (const raw of ["小绘：虚构意见", '{"summary":"各自阅读","speakers":["冒名"]}'])
    expect(panelSummary(raw)).toContain("请查看讨论过程中的原文");
  expect(panelSummary('{"summary":"需要核对策划文档的日期。"}')).toContain("需要核对策划文档的日期");
});

it("does not reuse a directory list across projects, guest invitations, batch messages or a stopped observation",async()=>{
  const {runtime,posts,project,send}=projectGroup();
  vi.spyOn(runtime,"replyOnly").mockImplementationOnce(groupTool({"action":"directories","depth":2})).mockResolvedValueOnce("[]");
  await send("dirs","读取目录");
  const [summary,root]=posts();
  expect(directoryRecord(posts(),project.id)?.当时的结果).toContain("SceneShelf");
  expect(directoryRecord(posts(),"other")).toBeUndefined();
  for(const scope of [{workspaceId:"other"},{workspaceId:project.id,invite:{postId:"dirs",botIds:["a"]}},
    {workspaceId:project.id,batch:{id:"batch",index:0,count:2}}])
    expect(directoryRecord([{...root!,id:"barrier",scope},...posts()],project.id)).toBeUndefined();
  expect(directoryRecord([summary!,{...root!,coordination:{...root!.coordination!,stopped:true}}],project.id)).toBeUndefined();
});

const automatic = { id: "auto", text: "需要增加进入战斗的 Timeline，整套 UI 也不像游戏", organize: "discuss", targetIds: [] };

it.each(['{"invite":[1]}','{"ask":1,"question":"举例"}','{"action":"assign","kind":"execute"}'])("shows a quoted example without inviting or assigning anyone: %s",async example=>{
  const {host,runtime,group,posts,a}=setup();
  const model=vi.spyOn(runtime,"replyOnly").mockResolvedValueOnce(example);
  await host.bots.post(group.id,{...automatic,text:"原样展示这段示例 "+example});
  await vi.waitFor(()=>expect(posts()[0]?.replies[0]?.result).toBe(example));
  expect(model).toHaveBeenCalledOnce();
  expect(posts().flatMap(p=>p.replies.map(r=>r.botId))).toEqual([a.id]);
});

it("lets only the chair select speakers, reuses the answer as the summary and never replays a retry", async () => {
  const { host, runtime, group, input, a, b, posts } = setup();
  const c = host.bots.save({ ...input, name: "客户端" });
  const d = host.bots.save({ ...input, name: "未邀请" });
  host.bots.patchGroup(group.id, { memberIds: [a.id,b.id,c.id,d.id] });
  const model = vi.spyOn(runtime, "replyOnly").mockImplementation(async ({text}) => {
    const { 候选成员, 成员, 已有意见 } = JSON.parse(text);
    if (候选成员) return groupCall({text},{invite:[1,2]});
    return 已有意见.length ? "最终方案" : 成员 + "独立建议";
  });
  await Promise.all([host.bots.post(group.id, automatic),host.bots.post(group.id, automatic)]);
  await vi.waitFor(() => expect(posts()[0]?.replies[0]?.result).toBe("最终方案"));
  expect(host.bots.groupsWithActivity()).toEqual([expect.objectContaining({ id: group.id, latestMessageAt: posts()[0]!.replies[0]!.settledAt })]);
  expect(posts().map(p => p.coordination?.stage)).toEqual(["summary","input"]);
  expect(posts()[1]?.replies.map(r => r.botId)).toEqual([b.id,c.id]);
  expect((await host.bots.post(group.id, automatic)).targetIds).toEqual([a.id,b.id,c.id]);
  expect(model.mock.calls.map(([args]) => JSON.parse(args.text).已有意见.length)).toEqual([0,0,0,2]);
  expect(model.mock.calls.map(([args]) => JSON.parse(args.text).成员)).toEqual([a.name,b.name,c.name,a.name]);
  expect(JSON.stringify(posts())).not.toContain("invite");
  expect(model.mock.calls.map(([args]) => args.text).join("")).not.toContain("私人记忆");
  await expect(host.bots.post(group.id, {...automatic, targetIds:[a.id]})).rejects.toThrow("消息编号");
  await expect(host.bots.post(group.id, {...automatic, organize:undefined})).rejects.toThrow("消息编号");
});

it("addresses only one disagreement to one invited speaker and caps the discussion", async () => {
  const { host, runtime, group, input, a, b, posts } = setup();
  const c = host.bots.save({ ...input, name: "客户端" });
  host.bots.patchGroup(group.id, { memberIds:[a.id,b.id,c.id] });
  const model = vi.spyOn(runtime, "replyOnly").mockImplementationOnce(groupTool({invite:[1,2]}))
    .mockResolvedValueOnce("不允许跳过").mockResolvedValueOnce("应允许跳过")
    .mockImplementationOnce(groupTool({ask:2,question:"跳过如何重置状态？"})).mockResolvedValueOnce("恢复镜头").mockResolvedValueOnce("最终方案");
  await host.bots.post(group.id, automatic);
  await vi.waitFor(() => expect(posts()[0]?.replies[0]?.result).toBe("最终方案"));
  expect(model).toHaveBeenCalledTimes(6);
  expect(posts()[1]).toMatchObject({ coordination:{stage:"review"}, targetIds:[c.id], text:expect.stringContaining("跳过如何重置状态") });
  expect(posts()[0]?.replies[0]?.botId).toBe(a.id);
});

it("leaves thanks and bare names to the chair, honors an explicit recipient and temporarily replaces an unavailable owner", async () => {
  const { host, runtime, group, input, a, b, posts } = setup();
  const model = vi.spyOn(runtime, "replyOnly").mockResolvedValueOnce("不客气！").mockResolvedValue("直接回答");
  await host.bots.post(group.id, {...automatic, text:"好的，谢谢！"});
  await vi.waitFor(() => expect(posts()[0]?.replies[0]?.result).toBe("不客气！"));
  expect(posts()[1]?.targetIds).toEqual([a.id]);
  await host.bots.post(group.id, {...automatic,id:"one",text:"@测试 怎么测？",targetIds:[b.id]});
  await vi.waitFor(() => expect(posts()[0]?.replies[0]?.result).toBe("直接回答"));
  expect(posts()[1]?.coordination).toMatchObject({directReply:true,hostId:b.id});
  await host.bots.post(group.id, {...automatic,id:"two",text:"测试，这里怎么测？"});
  await vi.waitFor(() => expect(posts().filter(p=>p.coordination?.stage==="summary" && p.replies[0]?.result)).toHaveLength(3));
  expect(posts()[1]?.coordination?.directReply).toBeUndefined();
  expect(posts()[1]?.targetIds).toEqual([a.id]);
  expect(JSON.parse(model.mock.calls[2]![0].text).上下文.at(-1)).toEqual({本人:"@测试 怎么测？",回复:"直接回答"});
  host.bots.save({...input,enabled:false},a.id);
  await host.bots.post(group.id, {...automatic,id:"three"});
  await vi.waitFor(() => expect(posts()[0]?.replies[0]?.result).toBe("直接回答"));
  expect(posts()[1]?.coordination).toMatchObject({acting:true,hostId:b.id});
  expect(host.bots.group(group.id).ownerId).toBe(a.id);
  await expect(host.bots.post(group.id, {...automatic,id:"disabled",text:"@设计 看看",targetIds:[a.id]})).rejects.toThrow("请核对成员");
  await host.bots.post(group.id, {...automatic,id:"quoted",text:"@设计 看看"});
  await vi.waitFor(()=>expect(posts().find(p=>p.rootPostId==="quoted")?.replies[0]?.result).toBe("直接回答"));
  expect(posts().find(p=>p.id==="quoted")?.coordination).toMatchObject({acting:true,hostId:b.id});
  expect(model.mock.calls.map(([args])=>JSON.parse(args.text).成员)).toEqual([a.name,b.name,a.name,b.name,b.name]);
});

it("only a model acknowledgement leaves project chat without a reply",async()=>{
  const { runtime, host, group, posts, send, message } = projectGroup();
  const model=vi.spyOn(runtime,"replyOnly").mockResolvedValueOnce("还有一处需要核对。")
    .mockImplementationOnce(groupTool({"action":"acknowledge"}));
  const text="好的，谢谢！";
  expect(await send("reply",text)).toBe("还有一处需要核对。");
  await host.bots.post(group.id,message("ack",text,"reply"));
  await vi.waitFor(()=>expect(posts()[0]).toMatchObject({id:"ack",acknowledgement:true,targetIds:[],replies:[]}));
  expect(model).toHaveBeenCalledTimes(2);
  expect(JSON.parse(model.mock.calls[1]![0].text).上下文).toEqual([{本人:text,回复:"还有一处需要核对。"}]);
});

it("rejects invalid invitations, a revoked candidate and late routing after stop without waking anyone else", async () => {
  const { host, runtime, group, input, b, posts } = setup();
  const waiting = delayedReply();
  const model = vi.spyOn(runtime, "replyOnly").mockImplementationOnce(groupTool({invite:[99]})).mockImplementation(async input=>groupCall(input,await waiting.promise));
  await host.bots.post(group.id, automatic);
  await vi.waitFor(()=>expect(posts()[0]?.coordination?.stopped).toBe(true));
  await host.bots.post(group.id, {...automatic,id:"stop"});
  host.bots.stopCoordination(group.id,"stop");
  await host.bots.post(group.id, {...automatic,id:"revoke"});
  host.bots.save({...input,name:b.name,enabled:false},b.id);
  waiting.resolve('{"invite":[1]}');
  await vi.waitFor(()=>expect(posts().every(p=>p.coordination?.stopped)).toBe(true));
  expect(model).toHaveBeenCalledTimes(3);
  expect(posts().flatMap(p=>p.replies)).toEqual([]);
});

it("runs an isolated round, one independent critique and a host summary exactly once, with reusable completed sources", async () => {
  const { host, runtime, group, post, posts, a, b } = setup();
  const reply = vi.spyOn(runtime, "replyOnly").mockImplementation(async ({ text }) => {
    const { 成员, 已有意见 } = JSON.parse(text);
    return 成员 + "·" + 已有意见.length + " @测试";
  });
  await Promise.all([host.bots.post(group.id, post), host.bots.post(group.id, post)]);
  await vi.waitFor(() => expect(posts()[0]?.replies[0]?.result).toBe("设计·3 @测试"));
  const [summary, review, first] = posts();
  expect(first).toMatchObject({ id: "first", coordination: { stage: "input" } });
  expect(review).toMatchObject({ rootPostId: "first", targetIds: [b.id], coordination: { stage: "review" } });
  expect(summary).toMatchObject({ rootPostId: "first", targetIds: [a.id], coordination: { stage: "summary" } });
  expect(reply).toHaveBeenCalledTimes(4);
  expect(reply.mock.calls.map(([args]) => JSON.parse(args.text).已有意见.length)).toEqual([0, 0, 2, 3]);
  expect(reply.mock.calls.map(([args]) => args.text).join("")).not.toContain("私人记忆");
  expect(host.bots.appointmentRequest(summary!.replies[0]!.id)).toMatchObject({ result: "设计·3 @测试", sessionId: null });
  expect(host.bots.bot(a.id).taskId).toBeFalsy();
  await expect(host.bots.post(group.id, { ...post, coordination: undefined })).rejects.toThrow("协作方式");
  await expect(host.bots.post(group.id, { ...post, coordination: { ...post.coordination, hostId: b.id } })).rejects.toThrow("汇总成员");
});

it("uses the actual mock Codex reply-only path and skips critique with one participant", async () => {
  const { host, runtime, servers, group, post, posts, a } = setup();
  const reply = vi.spyOn(runtime, "replyOnly");
  const image = host.attachments.save(Buffer.from(TINY_PNG_BASE64, "base64"), { name: "参考图.png", mime: "image/png" });
  await host.bots.post(group.id, { ...post, attachments: [image.id], targetIds: [a.id], coordination: { mode: "discuss", hostId: a.id } });
  await reply.mock.results[0]?.value;
  await vi.waitFor(() => expect(posts()[0]).toMatchObject({ coordination: { stage: "summary" }, replies: [{ status: "completed" }] }), { timeout: 3000 });
  expect(posts()).toHaveLength(2);
  const threads = servers.fakes.get("mock")!.calls.filter(call => call.method === "thread/start");
  expect(threads).toHaveLength(2);
  for (const call of threads) expect(call.params).toMatchObject({ ephemeral: true, sandbox: "read-only", environments: [] });
  const turns = servers.fakes.get("mock")!.calls.filter(call => call.method === "turn/start");
  expect(turns).toHaveLength(2);
  for (const call of turns) expect(call.params).toMatchObject({ input: [{ type: "text" }, { type: "localImage", path: image.path }] });
});

it("stops the entire run and ignores a late reply even after the feature is disabled", async () => {
  const { host, runtime, group, post, posts } = setup();
  const waiting = delayedReply();
  const reply = vi.spyOn(runtime, "replyOnly").mockImplementation(() => waiting.promise);
  await host.bots.post(group.id, post);
  await expect(host.bots.removeGroup(group.id)).rejects.toThrow("停止");
  host.bots.stopCoordination(group.id, post.id);
  host.config.updateSettings({ disabledFeatures: ["botGroupWork"] });
  host.bots.stopCoordination(group.id, post.id);
  expect(reply.mock.calls.every(([args]) => args.signal.aborted)).toBe(true);
  waiting.resolve("迟到");
  await host.bots.post(group.id, post);
  expect(posts()[0]?.coordination?.stopped).toBe(true);
  expect(posts()[0]?.replies.every(r => r.status === "stopped" && !r.result)).toBe(true);
  await expect(host.bots.post(group.id, { ...post, id: "another" })).rejects.toThrow("群聊交办已关闭");
  expect(reply).toHaveBeenCalledTimes(2);
});

it("does not continue on a missing reply, a private exception or changed membership", async () => {
  const { host, runtime, group, post, posts, a } = setup();
  const reply = vi.spyOn(runtime, "replyOnly").mockRejectedValue(new Error("隐私信息"));
  await host.bots.post(group.id, post);
  await vi.waitFor(() => expect(posts()[0]?.coordination?.stopped).toBe(true));
  expect(JSON.stringify(posts())).not.toContain("隐私信息");
  const waiting = delayedReply();
  reply.mockImplementation(() => waiting.promise);
  await host.bots.post(group.id, { ...post, id: "changed" });
  host.bots.patchGroup(group.id, { memberIds: [a.id] });
  waiting.resolve("已完成");
  await vi.waitFor(() => expect(posts()[0]?.coordination?.stopped).toBe(true));
  expect(posts()).toHaveLength(2);
  expect(reply).toHaveBeenCalledTimes(4);
});

it("checks opt-in, membership, channel support and call budget before sending", async () => {
  const { host, runtime, group, post, posts, input, b } = setup();
  const reply = vi.spyOn(runtime, "replyOnly");
  await expect(host.bots.post(group.id, { ...post, coordination: { mode: "relay", hostId: "outsider" } })).rejects.toThrow("汇总");
  await expect(host.bots.post(group.id, { ...post, targetIds: [...post.targetIds, "c", "d", "e", "f", "g"] })).rejects.toThrow("6");
  host.bots.save({ ...input, name: b.name, preferences: { ...DEFAULT_BOT_PREFERENCES, allowPeerCollaboration: false } }, b.id);
  await expect(host.bots.post(group.id, post)).rejects.toThrow("主动协作");
  const other = host.bots.save({ ...input, name: "外部", profileId: "dsh" });
  const next = { ...post, targetIds: [other.id], coordination: { mode: "relay", hostId: other.id } };
  await expect(host.bots.post(group.id, next)).rejects.toThrow("仍在本群");
  host.bots.patchGroup(group.id, { memberIds: [other.id] });
  await expect(host.bots.post(group.id, next)).rejects.toThrow("独立文本");
  expect(reply).not.toHaveBeenCalled();
  expect(posts()).toHaveLength(0);
});

it("keeps the user request and critique available when the page cuts through a summary", async () => {
  const { host, runtime, store, group, post, posts } = setup();
  vi.spyOn(runtime, "replyOnly").mockResolvedValue("意见");
  await host.bots.post(group.id, post);
  await vi.waitFor(() => expect(posts()[0]?.coordination?.stage).toBe("summary"));
  const insert = store.db.prepare("INSERT INTO studio_bot_group_posts (id,group_id,created_at,data,dispatched) VALUES (?,?,?,?,1)");
  const createdAt = new Date(Date.now() + 1000).toISOString();
  store.transaction(() => {
    for (let i = 1; i <= 99; i++) {
      const id = "new-" + i;
      insert.run(id, group.id, createdAt, JSON.stringify({ id, text: "普通消息", targetIds: [], createdAt }));
    }
  });
  expect(posts().slice(-3).map(p => p.coordination?.stage)).toEqual(["summary", "review", "input"]);
});

it("marks an interrupted discussion as stopped on recovery and never replays an ordinary group request", async () => {
  const { host, runtime, store, group, post, posts } = setup();
  const reply = vi.spyOn(runtime, "replyOnly").mockResolvedValue("意见");
  await host.bots.post(group.id, post);
  await vi.waitFor(() => expect(posts()[0]?.coordination?.stage).toBe("summary"));
  const summary = posts()[0]!;
  store.db.prepare("UPDATE studio_bot_group_posts SET data=json_set(data,'$.coordinationPending',json('true')) WHERE id=?").run(post.id);
  store.db.prepare("UPDATE studio_bot_requests SET data=json_remove(json_set(data,'$.status','running'),'$.result') WHERE id=?").run(summary.replies[0]!.id);
  const recovered = new GroupCoordinations(host, host.bots);
  recovered.recover();
  recovered.recover();
  await host.bots.post(group.id, post);
  expect(posts().at(-1)?.coordination).toMatchObject({ stopped: true, issue: expect.stringContaining("中断") });
  expect(posts()[0]?.replies[0]?.status).toBe("failed");
  expect(reply).toHaveBeenCalledTimes(4);
  expect(store.db.prepare("SELECT count(*) AS n FROM studio_bot_group_posts WHERE dispatched=0").get()).toMatchObject({ n: 0 });
});
