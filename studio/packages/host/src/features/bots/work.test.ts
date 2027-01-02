import { groupTool,simulateTool } from "./chat-tools.test-support.js";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { withFileRefs } from "@amo-studio/protocol";
import { validateMaterials } from "./assignment.js";
import { BotChecks } from "./checks.js";
import { workSearch } from "./work-search.js";
import { failureSignal, stepsOf, parallelSignal, screenSignal } from "./checkSignals.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { removeTempDir, TINY_PNG_BASE64 } from "@amo-studio/testkit";
import { DEFAULT_BOT_PREFERENCES, type ModelProfile, type Task, type TaskResult } from "@amo-studio/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { recordRole, roleCard, roleUpdate } from "../guide/role.js";
import { Store } from "../../store/store.js";
import { BOT_COMMISSION_PREFIX, DELIVERY_MODE_PREFIX } from "../../store/kv-keys.js";
import { rememberContact } from "../../store/responsibility.js";
import { setWorkspaceAllowedBots } from "../../store/workspace-bots.js";
import { botWorkOptions } from "../botdata/data.js";
import { captureOrigin } from "../botdata/task-brief.js";
import { usesLeadTree } from "../../store/lead-tree.js";
import { isTaskEffectivelyReadOnly } from "../../store/execution-policy.js";
import { isBotDelivery } from "../checkout/bot-delivery-state.js";

const dispose: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of dispose.splice(0)) await close(); });
function fixture(tracked = false) {
  const dir = mkdtempSync(join(tmpdir(), "amo-bot-work-"));
  const root = tracked ? join(dir, "tracked") : dir;
  if (tracked) {
    mkdirSync(root);
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: root, windowsHide: true });
    git("init", "-qb", "main");
    writeFileSync(join(root, "index.txt"), "base");
    git("add", "index.txt");
    git("commit", "-qm", "base");
    writeFileSync(join(root, "index.txt"), "local edit");
  }
  const store = new Store(join(root, "studio.db"));
  const profiles: ModelProfile[] = [{ id: "work-mock", label: "本机模拟", runtime: "codex", provider: null, model: null }];
  const servers = new FakeServers(profiles);
  const host = new HostService(store, new CodexRuntime({ store, servers, profiles }), profiles, { commonDir: join(root, "common") });
  dispose.push(async () => { await host.stopWorkflows(); await servers.close(); store.close(); await removeTempDir(dir); });
  const project = host.projects.addWorkspace({ path: root, name: "Jellybean" });
  const input = { name: "项目助理", purpose: "跟进验收", workspaceId: project.id, enabled: true, profileId: "work-mock", memory: "" };
  const bot = host.bots.save(input);
  const topic = store.createTopic({ title: "库存" });
  const task = store.createTask({ workspaceId: project.id, title: "背包 UI", topicId: topic.id, column: "doing" });
  const formal = () => store.setKv(BOT_COMMISSION_PREFIX + task.id, "1");
  const work = host.bots.work;
  const move = (column: Task["column"]) => host.publish({ type: "task.upserted", task: store.updateTask(task.id, { column }) });
  const submit = (state: TaskResult["state"]) => {
    const result = { id: "version-one", taskId: task.id, sessionId: "test", managerTaskId: null, summary: "旧存档通过", verification: "3/3", state, updatedAt: task.updatedAt };
    store.setKv("task-results:" + task.id, JSON.stringify([result]));
    move(state === "submitted" ? "review" : "done");
  };
  return { store, bot, host, project, task, topic, work, move, submit, formal, servers, root, profiles };
}

// Model decisions are explicit test inputs. No test infers an action from the simulated user's phrasing.
async function decide(host:HostService,botId:string,draft:Record<string,unknown>,action:object={action:"assign",kind:"execute",changesAllowed:true}) {
  vi.spyOn(host.bots.completion,"assess").mockResolvedValue("wait");
  vi.spyOn(host.runtime,"replyOnly").mockResolvedValueOnce(JSON.stringify(action));
  const plan=await simulateTool(host.bots.work,botId,draft);
  Object.assign(draft,{conversationId:plan.conversationId});
  return plan;
}
const assignLead={action:"assign",kind:"lead",changesAllowed:true};
const appendWork={action:"append",job:1,changesAllowed:true};

it("protects temporary chats while an item or an unarchived assignment still needs its source", async () => {
  const { bot, store, host, project, work } = fixture();
  const retention = host.bots.chatRetention;
  retention.sweep();
  const chat = await host.bots.newChat(bot.id, { id: "source-chat", text: "讨论任务" });
  await vi.waitFor(() => expect(store.findItems(chat.id, "turn")).toMatchObject([{ state: "completed" }]));
  const later = Date.now() + 10 * 86400000;
  const item = host.bots.items.add(bot.id, chat.id, { title: "讨论事项" });
  retention.sweep(later);
  expect(store.getSession(chat.id)?.archivedAt).toBeNull();
  host.bots.items.set(bot.id, { item: item.id, status: "done" });
  const { taskId } = await work.start(bot.id, { workspaceId: project.id, sessionId: chat.id, title: "检查邮件", text: "检查邮件附件", operationId: "from-chat" });
  retention.sweep(later);
  expect(store.getSession(chat.id)?.archivedAt).toBeNull();
  await host.sessions.archive(chat.id);
  retention.sweep(later);
  expect(store.getSession(chat.id)).toBeTruthy();
  store.updateTask(taskId, { archivedAt: new Date().toISOString() });
  retention.sweep(later);
  expect(store.getSession(chat.id)).toBeUndefined();
  expect(store.getTask(taskId)).toBeTruthy();
});

it("uses the assigned actor's explicit access, limits legacy inheritance and never widens a read-only review", async () => {
  const { host, bot, project, root, store } = fixture();
  mkdirSync(join(root, "other"));
  const other = host.projects.addWorkspace({ name: "Other", path: join(root, "other") });
  const grant = { mode: "follow", workspaceIds: [project.id] };
  host.bots.save({ changes: { permission: "full-auto", assignmentPolicy: grant } }, bot.id);
  const resolve = async (workspaceId: string, executionPermission: "read-only" | "workspace-write") =>
    (await host.taskPlans.holderExecutor(bot.id, { workspaceId, managerTaskId: null, executionPermission }, "person")).options.permission;
  expect(await resolve(project.id, "workspace-write")).toBe("full-auto");
  // The owner's current choice applies across projects. Old records without that choice still retain the old ceiling.
  expect(await resolve(other.id, "workspace-write")).toBe("full-auto");
  const legacy = { ...host.bots.bot(bot.id), executionMode: undefined };
  expect(botWorkOptions(store, legacy, other.id, "codex").permission).toBe("workspace-write");
  expect(await resolve(project.id, "read-only")).toBe("read-only");
  host.bots.save({ changes: { assignmentPolicy: { mode: "read-only", workspaceIds: [] } } }, bot.id);
  expect(await resolve(project.id, "workspace-write")).toBe("read-only");
});

it("takes an approved redesign from a personal conversation into a lead task with its scope, exactly once",async()=>{
  const {host,work,bot,store}=fixture(true);
  vi.spyOn(host.bots.completion,"assess").mockResolvedValue("wait");
  const chat=await host.bots.home(bot.id);
  const discuss=async(question:string,answer:string)=>{
    const count=store.findItems(chat.id,"turn").length;
    await host.sessions.sendMessage(chat.id,question,[],[],{fromPerson:true,desktopInput:true});
    await vi.waitFor(()=>expect(store.findItems(chat.id,"turn").filter(t=>t.type==="turn" && t.state==="completed")).toHaveLength(count+1));
    const reply=store.findItems(chat.id,"agent",{},{newest:true,limit:1})[0];
    if (reply?.type!=="agent") throw new Error("missing reply");
    store.replaceItem({...reply,markdown:answer});
  };
  const proposal="把卡册切为端游宽屏三栏，增加悬停预览。";
  await discuss("卡册现在更像手游，想往端游方向改。",proposal);
  await discuss("需要多久？不要动背包。","预计两天。");
  const resolve=vi.spyOn(host.runtime,"replyOnly");
  const d={action:"approve",kind:"lead",round:1,changesAllowed:true,contract:"repair",includePreviousAnswer:true};
  resolve.mockResolvedValueOnce(JSON.stringify({...d,evidence:"你安排吧"}));
  const draft={sessionId:chat.id,text:"对的 确实你安排吧",operationId:"personal-go"};
  expect(work.homePreview(bot.id,draft)).toEqual({kind:"chat"});
  expect(resolve).not.toHaveBeenCalled();
  const plan=await simulateTool(work,bot.id,draft);
  const messages=resolve.mock.calls.map(([req])=>JSON.parse(req.text));
  expect(messages[0].上下文).toHaveLength(2);
  expect(messages[0].上下文[0].回复).toBe(proposal);
  expect(messages).toHaveLength(1);
  expect(plan).toMatchObject({kind:"lead",confirmation:true,context:expect.stringContaining(proposal)});
  const submit={...draft,conversationId:plan.conversationId,action:"lead",revision:plan.revision};
  const appoint:Parameters<typeof work.dispatchHome>[2]=(input,record)=>host.transaction(()=>{
    const result=host.botLeads.appoint(input);
    record(result);
    return result;
  });
  await expect(work.dispatchHome(bot.id,submit,appoint)).rejects.toThrow("授权");
  const receipt=await work.dispatchHome(bot.id,{...submit,confirm:true},appoint);
  await vi.waitFor(()=>expect(store.listSessions({taskId:receipt.taskId})[0]?.id).toBeTruthy(),{timeout:10000});
  const lead=store.listSessions({taskId:receipt.taskId})[0]!;
  await vi.waitFor(()=>expect(store.findItems(lead.id,"user")[0]).toMatchObject({text:expect.stringContaining(proposal)}),{timeout:10000});
  const opening=JSON.stringify(store.findItems(lead.id,"user")[0]);
  expect(opening).toContain("不要动背包");
  expect(opening).toContain("预计两天");
  expect(store.getTask(receipt.taskId)).toMatchObject({originBrief:{summary:"预计两天。"},requiredChecks:expect.arrayContaining([expect.objectContaining({criterion:expect.stringContaining("原始失败场景")})])});
  expect(store.getItem("bot-assignment:"+receipt.taskId)).toMatchObject({message:draft.text,sessionId:chat.id});
  expect(await simulateTool(work,bot.id,draft)).toMatchObject({receipt:{repeated:true,taskId:receipt.taskId}});
  expect(resolve).toHaveBeenCalledTimes(1);
},30000);

it("links a chat progress question and a short correction to the same personal task",async()=>{
  const {host,work,bot,store}=fixture(true);
  vi.spyOn(host.bots.completion,"assess").mockResolvedValue("wait");
  host.bots.save({changes:{executionMode:"standard"}},bot.id);
  const chat=await host.bots.home(bot.id);
  const model=vi.spyOn(host.runtime,"replyOnly");
  const job={action:"assign",kind:"execute",changesAllowed:true};
  const more={action:"append",job:1,changesAllowed:true};
  const start="标题能麻烦你帮我换成黑色吗？", follow="还是用深灰，别动其他的。";
  model.mockResolvedValueOnce(JSON.stringify({...job,evidence:"换成黑色"}))
    .mockResolvedValueOnce('{"action":"progress","job":1}')
    .mockResolvedValueOnce(JSON.stringify({...more,evidence:"还是用深灰"}));
  const send=async(text:string,operationId:string,action:string)=>{
    const draft={text,operationId,sessionId:chat.id};
    const plan=await simulateTool(work,bot.id,draft);
    expect(plan.kind).toBe(action==="append"?"existing":action);
    return work.dispatchHome(bot.id,{...draft,conversationId:plan.conversationId,action,revision:plan.revision,taskId:plan.appendTaskId,confirm:true},()=>{throw Error();});
  };
  const {taskId}=await send(start,"begin","execute");
  const worker=store.listSessions({taskId})[0]!;
  await vi.waitFor(()=>expect(store.findItems(worker.id,"turn")).toMatchObject([{state:"completed"}]),{timeout:10000});
  const priorMemory=host.bots.bot(bot.id).memory;
  await send("弄得怎么样了？","how","reply");
  expect(host.bots.bot(bot.id).memory).toBe(priorMemory);
  expect(store.findItems(chat.id,"notice",{key:"bot-memory"})).toHaveLength(0);
  expect(store.findItems(worker.id,"user")).toHaveLength(1);
  expect(await send(follow,"change","append")).toMatchObject({taskId});
  const timeline=store.findItems(chat.id,"notice").filter(i=>i.type==="notice" && i.botConversation);
  expect(timeline).toMatchObject([{botConversation:{kind:"progress",taskId}},{botConversation:{kind:"append",taskId}}]);
  expect(store.findItems(worker.id,"user").at(-1)).toMatchObject({text:follow});
  expect(work.board(bot.id).cards.filter(c=>c.sourceSessionId===chat.id)).toHaveLength(1);
},20000);

it("continues an independent private proposal through another job, without attaching a different topic or consuming the proposal twice",async()=>{
  const {host,work,bot,store}=fixture(true);
  vi.spyOn(host.bots.completion,"assess").mockResolvedValue("wait");
  host.bots.save({changes:{executionMode:"standard"}},bot.id);
  const chat=await host.bots.home(bot.id);
  const model=vi.spyOn(host.runtime,"replyOnly");
  const ask=async(text:string,operationId:string,decision:object,attachments?:string[])=>{
    model.mockResolvedValueOnce(JSON.stringify(decision));
    const draft={text,operationId,sessionId:chat.id,attachments};
    const plan=await simulateTool(work,bot.id,draft);
    return {plan,dispatch:()=>work.dispatchHome(bot.id,{...draft,conversationId:plan.conversationId,action:plan.kind,revision:plan.revision,confirm:true},()=>{throw Error();})};
  };
  await (await ask("卡面怎么改？","gallery",{action:"chat",reply:"换成蓝色，保持卡背？"})).dispatch();
  const pic=host.attachments.save(Buffer.from(TINY_PNG_BASE64,"base64"),{mime:"image/png"});
  await (await ask("另一件事，这页截图是什么？","phone",{action:"chat",reply:"是日志列表。"},[pic.id])).dispatch();
  await (await ask("请先另查一次日志。","logs",{action:"assign",kind:"execute",title:"日志核查",changesAllowed:false})).dispatch();
  const yes=await ask("回到卡面，对的，你安排吧。","accept",{action:"approve",kind:"execute",round:1,contextRounds:[],changesAllowed:true,title:"卡面蓝色"});
  const history=JSON.parse(model.mock.calls.at(-1)![0].text);
  expect(history.上下文).toEqual([{本人:"卡面怎么改？",回复:"换成蓝色，保持卡背？"},{本人:"另一件事，这页截图是什么？",回复:"是日志列表。"}]);
  expect(yes.plan).toMatchObject({kind:"execute",context:expect.stringContaining("换成蓝色")});
  expect(yes.plan.context).not.toContain("截图");
  const result=await yes.dispatch();
  const [worker]=store.listSessions({taskId:result.taskId});
  await vi.waitFor(()=>expect(store.findItems(worker!.id,"user").length).toBe(1),{timeout:10000});
  expect(JSON.stringify(store.findItems(worker!.id,"user"))).not.toContain(pic.id);
  await ask("还有什么？","fresh",{action:"chat",reply:"请看日志。"});
  const after=JSON.parse(model.mock.calls.at(-1)![0].text);
  expect(after.上下文).toEqual([{本人:"另一件事，这页截图是什么？",回复:"是日志列表。"}]);
  expect(after.近期交办).toHaveLength(2);
},30000);

it("keeps the original named project for approval but does not retarget an independent request",async()=>{
  const {host,work,bot,store,project,root}=fixture(true);
  const chat=await host.bots.home(bot.id);
  const path=join(root,"separate");
  mkdirSync(path);
  const other=host.projects.addWorkspace({path,name:"OtherGame"});
  const intro={sessionId:chat.id,text:"在 OtherGame 项目里，给我卡册的调整方案。",operationId:"other-game-discuss"};
  const model=vi.spyOn(host.runtime,"replyOnly").mockImplementationOnce(async req=>JSON.stringify({action:"chat",reply:"卡册用三栏布局。",
    project:JSON.parse(req.text).可用项目.find((w:{名称:string})=>w.名称==="OtherGame").编号}));
  const suggested=await simulateTool(work,bot.id,intro);
  await work.dispatchHome(bot.id,{...intro,action:"reply",conversationId:suggested.conversationId,revision:suggested.revision},()=>{throw Error();});
  expect(store.findItems(chat.id,"notice").at(-1)).toMatchObject({botConversation:{kind:"answer",workspaceId:other.id}});
  const approve={action:"approve",kind:"lead",round:1,changesAllowed:true};
  const assign={action:"assign",kind:"execute",changesAllowed:true};
  model.mockClear().mockImplementationOnce(async req=>JSON.stringify({...approve,evidence:"你安排",project:JSON.parse(req.text).可用项目.find((w:{名称:string})=>w.名称==="OtherGame").编号}))
    .mockResolvedValueOnce(JSON.stringify({...assign,evidence:"修复角色列表"}));
  const plan=await simulateTool(work,bot.id,{sessionId:chat.id,text:"就这么改，你安排",operationId:"other-game-plan"});
  expect(plan).toMatchObject({kind:"lead",project:{id:other.id},context:expect.stringContaining("三栏布局")});
  expect(await simulateTool(work,bot.id,{sessionId:chat.id,text:"另做一件事，修复角色列表",operationId:"fresh-job"}))
    .toMatchObject({kind:"execute",project:{id:project.id},confirmation:true});
  expect(model).toHaveBeenCalledTimes(2);
  setWorkspaceAllowedBots(store,other.id,["different"]);
  await expect(work.dispatchHome(bot.id,{sessionId:chat.id,text:"就这么改，你安排",operationId:"other-game-plan",
    conversationId:plan.conversationId,action:"lead",revision:plan.revision,confirm:true},()=>{throw Error();})).rejects.toThrow("变化");
});

it("rejects an edited or superseded personal decision and discards a canceled model response",async()=>{
  const {host,work,bot,store}=fixture(true);
  const chat=await host.bots.home(bot.id);
  const text="能帮我把按钮改成蓝色吗？",d={action:"assign",kind:"execute",changesAllowed:true};
  const model=vi.spyOn(host.runtime,"replyOnly").mockResolvedValueOnce(JSON.stringify({...d,evidence:"改成蓝色"}));
  const input={sessionId:chat.id,text,operationId:"change-button"};
  const plan=await simulateTool(work,bot.id,input);
  const send={...input,conversationId:plan.conversationId,revision:plan.revision,action:"execute",confirm:true};
  await expect(work.dispatchHome(bot.id,{...send,text:"改成红色"},()=>{throw Error();})).rejects.toThrow("变化");
  store.appendItem({id:"new-instruction",type:"user",sessionId:chat.id,createdAt:new Date().toISOString(),fromPerson:true,desktopInput:true,text:"先别动。"});
  await expect(work.dispatchHome(bot.id,send,()=>{throw Error();})).rejects.toThrow("变化");
  let release!:(answer:string)=>void;
  model.mockImplementationOnce(()=>new Promise<string>(resolve=>{release=resolve;}));
  const canceled=simulateTool(work,bot.id,{...input,requestId:"wait",operationId:"wait"});
  await vi.waitFor(()=>expect(release).toBeDefined());
  work.cancelResolution(bot.id,"wait");
  release(JSON.stringify(d));
  await expect(canceled).rejects.toThrow("取消");
  expect(model).toHaveBeenCalledTimes(2);
  expect(work.board(bot.id).cards).toHaveLength(0);
});

it("rejects stale decisions from another window of the same chat, both before and after inference",async()=>{
  const {host,bot,work}=fixture(true);
  const chat=await host.bots.home(bot.id);
  const old={sessionId:chat.id,text:"就照这个做。",operationId:"earlier",requestId:"first"};
  const correction={sessionId:chat.id,text:"等我一下。",operationId:"newer",requestId:"second"};
  const decision='{"action":"assign","kind":"execute","changesAllowed":true}';
  let release!:(s:string)=>void;
  const model=vi.spyOn(host.runtime,"replyOnly").mockImplementationOnce(()=>new Promise(resolve=>{release=resolve;}))
    .mockResolvedValueOnce('{"action":"chat"}').mockResolvedValueOnce(decision).mockResolvedValueOnce('{"action":"chat"}');
  const stale=simulateTool(work,bot.id,old);
  await vi.waitFor(()=>expect(release).toBeDefined());
  expect(await simulateTool(work,bot.id,correction)).toEqual({kind:"chat"});
  release(decision);
  await expect(stale).rejects.toThrow("取消");
  const previous=await simulateTool(work,bot.id,old);
  await simulateTool(work,bot.id,correction);
  await expect(work.dispatchHome(bot.id,{...old,conversationId:previous.conversationId,action:"execute",revision:previous.revision,confirm:true},()=>{throw Error();})).rejects.toThrow("变化");
  expect(model).toHaveBeenCalledTimes(4);
  expect(work.board(bot.id).cards).toHaveLength(0);
});

it("delivers a clarification as the first temporary message even without a default project",async()=>{
  const {host,bot,work,store,project}=fixture(true);
  host.bots.save({changes:{workspaceId:null}},bot.id);
  const chat=await host.bots.newChat(bot.id,{id:"first-question",text:"把那个做出来"});
  const id=chat.id;
  await vi.waitFor(()=>expect(store.findItems(id,"turn")).toMatchObject([{state:"completed"}]));
  const agent=store.findItems(id,"agent").find(i=>i.type==="agent");
  expect(agent).toBeDefined();
  store.replaceItem({...agent!,markdown:"你说的是哪个项目里的内容？"});
  const model=vi.spyOn(host.runtime,"replyOnly");
  model.mockImplementationOnce(async req=>{
    const context=JSON.parse(req.text);
    expect(context.上下文).toMatchObject([{本人:"把那个做出来",回复:"你说的是哪个项目里的内容？"}]);
    return JSON.stringify({action:"delegate",round:1,kind:"execute",changesAllowed:true,project:context.可用项目[0].编号});
  });
  expect(await simulateTool(work,bot.id,{sessionId:id,text:"Jellybean 的卡册",operationId:"next-step"})).toMatchObject({kind:"execute",project:{id:project.id},once:true});
  expect(work.board(bot.id).cards).toHaveLength(0);
});

it("validates original references before joining an append brief and rejects a changed file on confirmation",async()=>{
  const {host,bot,work,store,project,root}=fixture(true);
  const chat=await host.bots.home(bot.id);
  const {taskId}=await work.start(bot.id,{operationId:"ref-card",title:"查收材料",sessionId:chat.id,workspaceId:project.id,text:"查收材料"});
  const worker=store.listSessions({taskId})[0]!;
  await vi.waitFor(()=>expect(store.getSession(worker.id)?.status).toBe("idle"));
  const outside=join(root,"..","outside.txt");
  writeFileSync(outside,"outside");
  const draft={sessionId:chat.id,text:withFileRefs("继续改",["../outside.txt"]),operationId:"outside"};
  const append={...appendWork,request:"整理成两段。"};
  await expect(decide(host,bot.id,draft,append)).rejects.toThrow("不在执行项目内");
  const valid={...draft,text:withFileRefs("继续改",["index.txt"]),operationId:"valid"};
  const plan=await decide(host,bot.id,valid,append);
  expect(plan.context).toMatch(/引用文件：\n- index\.txt$/);
  writeFileSync(join(root,"index.txt"),"a changed file of different size");
  await expect(work.dispatchHome(bot.id,{...valid,revision:plan.revision,action:"append",taskId},()=>{throw Error();})).rejects.toThrow("变化");
  expect(store.findItems(worker.id,"user")).toHaveLength(1);
});

it("does not carry an unrelated session's project or an unfinished answer into a different project",async()=>{
  const {host,bot,work,store,root}=fixture(true);
  const chat=await host.bots.home(bot.id);
  const other=store.addWorkspace({path:join(root,"beta"),name:"Beta"});
  const img=host.attachments.save(Buffer.from("89504e470d0a1a0a","hex"),{name:"private.png",mime:"image/png"});
  await host.sessions.sendMessage(chat.id,"本项目的图片",[img.id],[],{fromPerson:true,desktopInput:true});
  await vi.waitFor(()=>expect(store.findItems(chat.id,"turn")).toMatchObject([{state:"completed"}]));
  const intent={action:"delegate",round:1,kind:"execute",changesAllowed:true};
  const draft={sessionId:chat.id,text:"继续做",operationId:"outside",workspaceId:other.id};
  await expect(decide(host,bot.id,draft,intent)).rejects.toThrow("完整对话");
  expect(JSON.parse(vi.mocked(host.runtime.replyOnly!).mock.calls[0]![0].text).上下文).toEqual([]);
  expect(work.board(bot.id).cards).toHaveLength(0);
});

it("performs a private project lookup and retries a pre-write Git lock without creating a task",async()=>{
  const {host,bot,work,store,root}=fixture();
  const path=join(root,"sample");
  mkdirSync(path);
  const git=(...args:string[])=>execFileSync("git",args,{cwd:path,windowsHide:true,encoding:"utf8"}).trim();
  git("init","-qb","main");
  git("config","user.name","Test");
  git("config","user.email","test@example.invalid");
  git("config","commit.gpgsign","false");
  git("config","core.hooksPath",".git/hooks");
  writeFileSync(join(path,"local.txt"),"selected");
  const workspace=host.projects.addWorkspace({path,name:"Sample"});
  host.bots.save({changes:{executionMode:"standard",workspaceId:workspace.id}},bot.id);
  const chat=await host.bots.home(bot.id);
  const before=store.listTasks().map(t=>t.id);
  const model=vi.spyOn(host.runtime,"replyOnly");
  const base={sessionId:chat.id,workspaceId:workspace.id};
  const lookup={...base,text:"这边还有什么？",operationId:"lookup"};
  model.mockResolvedValueOnce('{"action":"inspect","query":{"kind":"git","changes":"all","files":true}}');
  const response=await simulateTool(work,bot.id,lookup);
  const send=(draft:Record<string,unknown>)=>work.dispatchHome(bot.id,draft,()=>{throw Error("unexpected work card");});
  await send({...lookup,action:"reply",conversationId:response.conversationId,revision:response.revision});
  const replies=()=>store.findItems(chat.id,"notice").flatMap(i=>i.type==="notice" && i.botConversation?.kind==="answer"?[i.botConversation.reply]:[]);
  expect(replies()[0]).toContain("local.txt");
  model.mockResolvedValueOnce('{"action":"delegate","kind":"commit","changesAllowed":true,"round":1}')
    .mockResolvedValueOnce('{"mode":"files","files":[1],"message":"保存选定文件"}');
  const input={...base,text:"就把它提交到本地吧",operationId:"single"};
  const plan=await simulateTool(work,bot.id,input);
  expect(plan).toMatchObject({inlineCommit:true,confirmation:true,once:true,context:expect.stringContaining("local.txt")});
  const dispatch={...input,action:"execute",conversationId:plan.conversationId,revision:plan.revision};
  await expect(send(dispatch)).rejects.toThrow("授权");
  const lock=join(path,".git","index.lock");
  writeFileSync(lock,"held",{flag:"wx"});
  await expect(send({...dispatch,confirm:true})).rejects.toThrow("暂存区");
  renameSync(lock,join(path,".git","fixture-lock"));
  await send({...dispatch,confirm:true});
  expect(replies().at(-1)).toContain(git("rev-parse","HEAD"));
  expect(git("status","--porcelain")).toBe("");
  expect(store.listTasks().map(t=>t.id)).toEqual(before);
},20000);

it("shares the original Git checkout across group and private commit requests without ever starting both",async()=>{
  const {host,work,bot,store,project}=fixture(true);
  host.bots.save({changes:{executionMode:"standard"}},bot.id);
  const chat=await host.bots.home(bot.id);
  const other=host.bots.save({name:"搭档",purpose:"检查与提交",profileId:bot.profileId,workspaceId:project.id,executionMode:"standard",enabled:true,memory:""});
  const room=host.bots.saveGroup({name:"发布复核",memberIds:[bot.id,other.id],ownerId:bot.id,policy:{mode:"direct",workspaceId:project.id}});
  const action={action:"assign",kind:"commit",inline:false,changesAllowed:true,title:"保存本地修改"};
  const input={sessionId:chat.id,text:"请把修改提交到本地。",operationId:"personal-commit"};
  const plan=await decide(host,bot.id,input,action);
  expect(plan).toMatchObject({once:true,execution:{useWorktree:false}});
  const receipt=await work.dispatchHome(bot.id,{...input,action:"execute",revision:plan.revision,confirm:true},()=>{throw Error();});
  expect(store.getTask(receipt.taskId)?.column).toBe("doing");
  const model=vi.mocked(host.runtime.replyOnly!);
  model.mockImplementationOnce(groupTool({...action,member:2,title:"另一次本地提交"}));
  await host.bots.post(room.id,{id:"other-commit",text:"帮我保存在本地 Git。",targetIds:[],organize:"discuss",scope:{workspaceId:project.id},
    natural:{mode:"direct",autoDispatch:true,defaultWorkspaceId:project.id,topicId:null}});
  await vi.waitFor(()=>expect(host.bots.posts(room.id).find(p=>p.rootPostId==="other-commit")?.replies[0]?.result).toContain("已有本地提交"));
  await expect(decide(host,bot.id,{...input,operationId:"different-title"},{...action,title:"不能另开"})).rejects.toThrow("已有本地提交");
  expect(store.listTasks().filter(t=>!!t.holderBot)).toHaveLength(1);
},20000);

it("keeps a declined or quoted personal request out of the execution session",async()=>{
  const {host,work,bot}=fixture(true);
  const chat=await host.bots.home(bot.id);
  const workOrder={action:"assign",kind:"execute",changesAllowed:true};
  const model=vi.spyOn(host.runtime,"replyOnly");
  for (const [i,check] of [{action:"hold"},{...workOrder,evidence:"替我改标题"},{...workOrder,evidence:"改标题",changesAllowed:false}].entries()) {
    model.mockResolvedValueOnce(JSON.stringify(check));
    await expect(simulateTool(work,bot.id,{sessionId:chat.id,text:"他提到「替我改标题」，是什么意思？",operationId:"veto"+i})).rejects.toThrow(/工具参数无效|本人原话不符/);
  }
  expect(work.board(bot.id).cards).toHaveLength(0);
});

it("keeps the original image with a clarified personal requirement and provides the original image only with its own message",async()=>{
  const {host,work,bot,store}=fixture(true);
  host.bots.save({changes:{executionMode:"standard"}},bot.id);
  const chat=await host.bots.home(bot.id);
  const image=host.attachments.save(Buffer.from("89504e470d0a1a0a","hex"),{name:"卡册.png",mime:"image/png"});
  const model=vi.spyOn(host.runtime,"replyOnly");
  vi.spyOn(host.bots.completion,"assess").mockResolvedValue("wait");
  const assign={action:"delegate",round:1,changesAllowed:true,kind:"execute"};
  model.mockResolvedValueOnce('{"action":"clarify","question":"改哪个界面？"}')
    .mockResolvedValueOnce(JSON.stringify({...assign,evidence:"卡册"}));
  const origin={sessionId:chat.id,operationId:"photo",text:"把图里的按钮改大。 【图片 1：卡册.png】",attachments:[image.id]};
  const question=await simulateTool(work,bot.id,origin);
  await work.dispatchHome(bot.id,{...origin,conversationId:question.conversationId,action:"reply",revision:question.revision},()=>{throw Error();});
  const answer={sessionId:chat.id,operationId:"photo-detail",text:"卡册，其他界面保持原样。"};
  const plan=await simulateTool(work,bot.id,answer);
  expect(plan).toMatchObject({kind:"execute",confirmation:true,context:expect.stringContaining("把图里的按钮改大")});
  const payload={...answer,action:"execute",confirm:true,revision:plan.revision,conversationId:plan.conversationId};
  await expect(work.dispatchHome(bot.id,{...payload,attachments:["other"]},()=>{throw Error();})).rejects.toThrow("变化");
  expect(model.mock.calls).toHaveLength(2);
  expect(JSON.parse(model.mock.calls[0]![0].text).附图数).toBe(1);
  expect(model.mock.calls[1]![0].images).toBeUndefined();
  expect(model.mock.calls.every(([input])=>!input.text.includes(image.id))).toBe(true);
  const {taskId}=await work.dispatchHome(bot.id,payload,()=>{throw Error();});
  const worker=store.listSessions({taskId})[0]!;
  await vi.waitFor(()=>expect(store.findItems(worker.id,"user")[0]).toMatchObject({
    images:[{id:image.id}],text:expect.stringContaining("其他界面保持原样"),
  }));
  await vi.waitFor(()=>expect(store.getSession(worker.id)?.status).toBe("idle"));
  expect(work.board(bot.id,{conversationReplies:true}).cards[0]?.conversationReply?.text).toBeTruthy();
  expect(work.board(bot.id).cards[0]?.conversationReply).toBeUndefined();
  store.appendItem({type:"user",id:"private-note",sessionId:worker.id,text:"原卡单独讨论",createdAt:new Date().toISOString()});
  expect(work.board(bot.id,{conversationReplies:true}).cards[0]?.conversationReply).toBeUndefined();
  model.mockResolvedValueOnce('{"action":"progress","job":1}');
  await simulateTool(work,bot.id,{sessionId:chat.id,operationId:"private",text:"进度怎么样？"});
  const input=model.mock.calls.at(-1)![0].text;
  expect(JSON.parse(input).近期交办[0].执行人最新回复).toBeUndefined();
  expect(input).not.toContain("原卡单独讨论");
},20000);

it("uses only a same-project isolated answer as the selected reference for a new personal commission",async()=>{
  const {host,work,bot,store,project}=fixture(true);
  vi.spyOn(host.bots.completion,"assess").mockResolvedValue("wait");
  const chat=await host.bots.home(bot.id);
  const diagnosis="列表遮挡了下方按钮，建议先缩短间距。";
  const model=vi.spyOn(host.runtime,"replyOnly").mockResolvedValueOnce(JSON.stringify({action:"chat",project:1,reply:diagnosis}))
    .mockResolvedValue(JSON.stringify({action:"assign",kind:"execute",project:1,title:"修复按钮遮挡",changesAllowed:true,includePreviousAnswer:true}));
  const question={sessionId:chat.id,operationId:"diagnose",text:"按钮怎么被遮住了？"};
  const reply=await simulateTool(work,bot.id,question);
  const rejectLead=()=>{throw Error("unexpected lead");};
  await work.dispatchHome(bot.id,{...question,action:"reply",conversationId:reply.conversationId,revision:reply.revision},rejectLead);
  const notice=store.findItems(chat.id,"notice",{},{newest:true,limit:1})[0]!;
  if (notice.type!=="notice" || notice.botConversation?.kind!=="answer") throw Error("missing answer");
  expect(notice.botConversation.workspaceId).toBe(project.id);
  const input={sessionId:chat.id,operationId:"act",text:"就按这个方案处理。"};
  const plan=await simulateTool(work,bot.id,input);
  expect(plan.context).toContain(diagnosis);
  const payload=(p:typeof plan)=>({...input,action:"execute",confirm:true,conversationId:p.conversationId,revision:p.revision});
  store.replaceItem({...notice,botConversation:{...notice.botConversation,reply:"另一种方案。"}});
  await expect(work.dispatchHome(bot.id,payload(plan),rejectLead)).rejects.toThrow(/变化/);
  expect(work.board(bot.id).cards).toHaveLength(0);
  store.replaceItem(notice);
  const result=await work.dispatchHome(bot.id,payload(await simulateTool(work,bot.id,input)),rejectLead);
  expect(store.getTask(result.taskId)?.originBrief).toMatchObject({sessionId:chat.id,workspaceId:project.id,itemId:notice.id,
    summary:diagnosis,goal:input.text,evidenceIds:[]});
  expect(model).toHaveBeenCalledTimes(3);
  expect(captureOrigin(store,chat.id,"other-project","改稿",notice.id)).toBeUndefined();
  store.replaceItem({...notice,botConversation:{...notice.botConversation,botId:"some-other-bot"}});
  expect(captureOrigin(store,chat.id,project.id,"改稿",notice.id)).toBeUndefined();
},20000);

it("opens one repair card after first-project confirmation and links its original chat message", async () => {
  const { host, work, bot, store, project, root } = fixture(true);
  expect(bot.preferences).not.toHaveProperty("homeWorkMode");
  const chat = await host.bots.home(bot.id);
  await host.sessions.sendMessage(chat.id,"登录按钮出了什么问题？",[],[],{fromPerson:true,desktopInput:true});
  await vi.waitFor(()=>expect(store.findItems(chat.id,"turn")).toMatchObject([{state:"completed"}]));
  const diagnosis=store.findItems(chat.id,"agent",{},{newest:true,limit:1})[0];
  if (diagnosis?.type!=="agent") throw Error();
  store.replaceItem({...diagnosis,markdown:"登录按钮点击无响应，复现失败日志见原会话。"});
  const input = { sessionId: chat.id, operationId: "first", text: "请修复登录按钮" };
  const plan = await decide(host,bot.id,input,{action:"assign",kind:"execute",changesAllowed:true,contract:"repair",includePreviousAnswer:true});
  expect(plan).toMatchObject({ kind: "execute", project: { id: project.id }, confirmation: true });
  const dispatch = (changes: Record<string, unknown> = {}) => work.dispatchHome(bot.id, {
    ...input, action: "execute", revision: plan.revision, ...changes,
  }, () => { throw new Error("ordinary work must not appoint a lead"); });
  const before = store.listTasks().length;
  await expect(dispatch()).rejects.toThrow("授权");
  await expect(dispatch({ confirm: true, text: "请更新按钮样式" })).rejects.toThrow("变化");
  expect(store.listTasks()).toHaveLength(before);
  const [first, retry] = await Promise.all([dispatch({ confirm: true }), dispatch({ confirm: true })]);
  expect(retry).toMatchObject({ repeated: true, taskId: first.taskId });
  const card = store.getTask(first.taskId)!;
  expect(card.holderBot?.id).toBe(bot.id);
  expect(card.originBrief).toMatchObject({sessionId:chat.id,itemId:diagnosis.id,goal:input.text});
  expect(card.requiredChecks).toHaveLength(4);
  expect(roleCard(host,store.listSessions({taskId:card.id})[0]!.id)).toContain("登录按钮点击无响应");
  expect(card.lead).toBeFalsy();
  expect(card.commissionedReviewDisabled).toBeFalsy();
  expect(store.listSessions({ taskId: card.id })).toHaveLength(1);
  expect(isBotDelivery(store, card.id)).toBe(true);
  const checkout = store.listSessions({ taskId: card.id })[0]!.cwd!;
  expect(readFileSync(join(checkout, "index.txt"), "utf8")).toBe("base");
  expect(readFileSync(join(root, "index.txt"), "utf8")).toBe("local edit");
  const linked = work.board(bot.id).cards.find(row => row.taskId === card.id)!;
  expect(linked.sourceSessionId).toBe(chat.id);
  expect(store.getItem(linked.sourceItemId!)).toMatchObject({ type: "notice", message: input.text });
  const next = { ...input, operationId: "next", text: "请实现订单导出" };
  expect(await decide(host,bot.id,next)).toMatchObject({ kind: "execute", confirmation: false });
  mkdirSync(join(root, "second"));
  const other = host.projects.addWorkspace({ name: "Second", path: join(root, "second") });
  expect(await decide(host,bot.id,{...next,workspaceId:other.id})).toMatchObject({ kind: "execute", confirmation: true });
  const old = await decide(host,bot.id,next);
  expect(work.homeGrants(bot.id)).toEqual([{ workspaceId: project.id, kind: "execute" }]);
  host.bots.save({ changes: { preferences: { ...bot.preferences!, workProjectIds: [other.id] } } }, bot.id);
  await expect(work.dispatchHome(bot.id, { ...next, revision: old.revision, action: "execute" }, () => { throw new Error("revoked"); })).rejects.toThrow("变化");
  host.bots.save({ changes: { preferences: { ...bot.preferences!, workProjectIds: null } } }, bot.id);
  expect(await decide(host,bot.id,next)).toMatchObject({kind:"execute",confirmation:true});
  expect(work.homeGrants(bot.id)).toEqual([]);
});

it.each(["chat", "execute", "lead"])("infers the request for a bot with obsolete mode %s without granting permission", async mode => {
  const { host, work, bot, store } = fixture();
  const chat = await host.bots.home(bot.id);
  store.db.prepare("UPDATE studio_bots SET data=json_set(data,'$.preferences.homeWorkMode',?) WHERE id=?").run(mode, bot.id);
  const preview = (text:string,d:object) => decide(host,bot.id,{sessionId:chat.id,operationId:"example",text},d);
  expect((await preview("这个报错是什么意思？",{action:"chat"})).kind).toBe("chat");
  expect(await preview("请修复登录按钮",{action:"assign",kind:"execute",changesAllowed:true})).toMatchObject({kind:"execute",confirmation:true});
  expect(await preview("请开发一套完整的商城系统",assignLead)).toMatchObject({kind:"lead",confirmation:true});
  expect(work.homeGrants(bot.id)).toEqual([]);
});

it("rechecks the selected directory and never silently runs isolated work in a non-Git project", async () => {
  const { host, work, bot, store } = fixture();
  const chat = await host.bots.home(bot.id);
  const draft = { sessionId: chat.id, operationId: "choose-directory", text: "请整理项目结构，仅读取文件。" };
  const original = await decide(host,bot.id,draft,{action:"assign",kind:"execute",changesAllowed:false});
  const isolated = work.homePreview(bot.id, { ...draft, useWorktree: true });
  expect(original.execution).toMatchObject({ readOnly: true, useWorktree: false });
  expect(isolated.execution).toMatchObject({ readOnly: true, useWorktree: true });
  expect(isolated.revision).not.toBe(original.revision);
  expect(() => work.homePreview(bot.id, { ...draft, useWorktree: "false" })).toThrow(/工作树/);
  const send = (revision: string | undefined) => work.dispatchHome(bot.id, {
    ...draft, action: "execute", useWorktree: true, revision, confirm: true,
  }, () => { throw new Error("unexpected lead"); });
  await expect(send(original.revision)).rejects.toThrow(/重新核对/);
  await expect(send(isolated.revision)).rejects.toThrow(/Git 提交/);
  expect(work.homeGrants(bot.id)).toEqual([]);
  expect(store.listTasks().filter(t => t.holderBot?.id === bot.id)).toHaveLength(0);
});

it("keeps an explicit read-only audit in the current directory and binds the restriction to the lead", async () => {
  const { host, work, bot, store, project } = fixture();
  const chat = await host.bots.home(bot.id);
  const request = { sessionId: chat.id, operationId: "audit", text: "你带队全面审查机器人模块的代码结构和界面交互，分别安排检查，最后汇总给我。只读检查，不修改任何文件。" };
  const plan = await decide(host,bot.id,request,{...assignLead,changesAllowed:false});
  expect(plan).toMatchObject({ kind: "lead", execution: { path: project.path, readOnly: true, useWorktree: false } });
  const separate = work.homePreview(bot.id, { ...request, useWorktree:true });
  expect(separate.execution?.useWorktree).toBe(true);
  const receipt = await work.dispatchHome(bot.id, { ...request, action: "lead", revision: plan.revision, confirm: true }, (input, record) => host.transaction(() => {
    const result = host.botLeads.appoint(input);
    record(result);
    return result;
  }));
  expect(usesLeadTree(store, receipt.taskId)).toBe(false);
  expect(isTaskEffectivelyReadOnly(store, receipt.taskId)).toBe(true);
  const next=(text:string,changesAllowed:boolean,useWorktree:boolean)=>decide(host,bot.id,{sessionId:chat.id,operationId:"next-audit",text},{...assignLead,changesAllowed,useWorktree});
  expect(await next("你带队检查文件排版，只读审查。",false,false)).toMatchObject({ kind: "lead", confirmation: false });
  expect(await next("你带队检查文件排版，只读审查，使用独立工作树。",false,true)).toMatchObject({ kind: "lead", confirmation: true });
  expect(await next("你带队修改文件排版，使用原目录。",true,false)).toMatchObject({ kind: "lead", confirmation: true });
});

it("separately confirms autonomous lead work, creating a new management root with a chat link", async () => {
  const { host, work, bot, store } = fixture(true);
  const chat = await host.bots.home(bot.id);
  const ordinary = { sessionId: chat.id, operationId: "ordinary", text: "请修复库存排序" };
  const request = { ...ordinary, operationId: "team", text: "请开发一套完整的商城系统" };
  const appoint: Parameters<typeof work.dispatchHome>[2] = (input, record) => host.transaction(() => {
    const result = host.botLeads.appoint(input);
    record(result);
    return result;
  });
  const single=await decide(host,bot.id,ordinary);
  await work.dispatchHome(bot.id,{...ordinary,action:"execute",confirm:true,revision:single.revision},appoint);
  const plan=await decide(host,bot.id,request,assignLead);
  expect(plan).toMatchObject({ kind: "lead", confirmation: true });
  await expect(work.dispatchHome(bot.id, { ...request, action: "execute", revision: plan.revision, confirm: true }, appoint)).rejects.toThrow("授权");
  await expect(work.dispatchHome(bot.id, { ...request, action: "lead", revision: plan.revision }, appoint)).rejects.toThrow("授权");
  const receipt = await work.dispatchHome(bot.id, { ...request, action: "lead", revision: plan.revision, confirm: true }, appoint);
  const task = store.getTask(receipt.taskId)!;
  expect(task).toMatchObject({ lead: true, managerTaskId: null });
  expect(host.botLeads.currentTerm(task.id)?.botId).toBe(bot.id);
  const row = work.board(bot.id).cards.find(card => card.taskId === task.id)!;
  expect(row.sourceSessionId).toBe(chat.id);
  expect(store.getItem(row.sourceItemId!)).toMatchObject({ type: "notice", message: request.text });
  const nextLead = { ...request, operationId: "another", text: "请开发一套完整的仓储系统" };
  const prior=await decide(host,bot.id,nextLead,assignLead);
  expect(prior).toMatchObject({ kind: "lead", confirmation: false });
  work.revokeHomeGrant(bot.id, { workspaceId: task.workspaceId, kind: "lead" });
  expect(work.homePreview(bot.id, nextLead)).toMatchObject({ kind: "lead", confirmation: true });
  await expect(work.dispatchHome(bot.id, { ...nextLead, action: "lead", revision: prior.revision }, appoint)).rejects.toThrow("授权");
  expect(await decide(host,bot.id,{...ordinary,operationId:"query",text:"请修复任务图标"})).toMatchObject({kind:"execute",confirmation:false});
  await host.botLeads.flush();
});

it("rejects ambiguous project, existing tasks, conversational intent and non-home sources", async () => {
  const { host, work, bot, store, project, task, root } = fixture();
  const chat = await host.bots.home(bot.id);
  const draft = { sessionId: chat.id, operationId: "preview" };
  const preview=(text:string,d:object={action:"chat"})=>decide(host,bot.id,{...draft,text},d);
  for (const text of ["帮我看下排行榜改到哪了","只聊报表设计，不要创建任务","你能修复登录按钮吗？","请提醒我修复订单"]) {
    expect((await preview(text)).kind,text).toBe("chat");
  }
  const inaccessible={action:"assign",kind:"execute",changesAllowed:true,project:99};
  expect((await preview("请在 Unknown 项目修复订单",inaccessible)).kind).toBe("project");
  mkdirSync(join(root,"other"));
  const other=host.projects.addWorkspace({name:"Other",path:join(root,"other")});
  setWorkspaceAllowedBots(store,other.id,["someone-else"]);
  expect((await preview("请在 Other 项目修复订单",inaccessible)).kind).toBe("project");
  expect((await preview("请修复订单，参考 Other 的校验规则",{action:"clarify",question:"可以提供规则的公开版吗？"})).kind).toBe("reply");
  await expect(preview("请继续 "+task.id+"，补充边界测试",appendWork)).rejects.toThrow("当前聊天");
  expect(await preview("请修改背包 UI",{...assignLead,title:"背包 UI"})).toMatchObject({kind:"existing",duplicateTitle:true,candidates:[]});
  const chat2 = await host.bots.newChat(bot.id, { id: "chat-2", text: "你好" });
  expect(() => work.homePreview(bot.id, { ...draft, sessionId: chat2.id, text: "请修复订单" })).toThrow("当前机器人主聊天");
  setWorkspaceAllowedBots(store, project.id, ["someone-else"]);
  expect((await preview("请修复订单",assignLead)).kind).toBe("project");
});

it("allows personal work with external messages off but never commissions advice, even after a grant", async () => {
  const { host, work, bot, store, project } = fixture();
  host.bots.save({ changes: { preferences: { ...DEFAULT_BOT_PREFERENCES, receiveMessages: false } } }, bot.id);
  const chat = await host.bots.home(bot.id);
  const draft = { sessionId: chat.id, operationId: "new-work", text: "生成库存报表", useWorktree: false };
  const preview = await decide(host,bot.id,draft);
  expect(preview).toMatchObject({ kind: "execute", confirmation: true });
  const neverLead = () => { throw new Error("must not appoint a lead"); };
  const receipt = await work.dispatchHome(bot.id, { ...draft, revision: preview.revision, action: "execute", confirm: true }, neverLead);
  const [session] = store.listSessions({ taskId: receipt.taskId });
  expect(store.findItems(session!.id, "user", {})).toMatchObject([{ text: expect.stringContaining(draft.text) }]);
  expect(work.homeGrants(bot.id)).toEqual([{ workspaceId: project.id, kind: "execute" }]);
  const advice = { ...draft, operationId: "advice", text: "先生成机器人的建议。" };
  expect(await decide(host,bot.id,advice,{action:"chat"})).toEqual({kind:"chat"});
  await expect(work.dispatchHome(bot.id, { ...advice, action: "execute", confirm: true }, neverLead)).rejects.toThrow("重新核对");
  await expect(host.bots.request(bot.id, { id: "blocked", destination: "home", text: "external" })).rejects.toThrow("已关闭接收消息");
  expect(host.bots.peerEnabled(host.bots.bot(bot.id))).toBe(false);
  const peer = host.bots.save({ name: "搭档", purpose: "协作", workspaceId: project.id, enabled: true, profileId: bot.profileId, memory: "" });
  const group = host.bots.saveGroup({ name: "协作组", memberIds: [bot.id, peer.id] });
  await expect(host.bots.post(group.id, { id: "blocked-post", text: "external", targetIds: [bot.id] })).rejects.toThrow("团队成员");
  host.bots.save({ changes: { enabled: false } }, bot.id);
  expect(() => work.homePreview(bot.id, draft)).toThrow("恢复机器人");
});

it.each([true, false])("appends a home commission to the explicitly chosen original card once (receiveMessages=%s)", async receiveMessages => {
  const { host, work, bot, store, project } = fixture();
  host.bots.save({ changes: { preferences: { ...DEFAULT_BOT_PREFERENCES, receiveMessages } } }, bot.id);
  const chat = await host.bots.home(bot.id);
  const { taskId } = await work.start(bot.id, { sessionId:chat.id,title: "结算修复", text: "核对结算逻辑", workspaceId: project.id, operationId: "original" });
  const session = store.listSessions({ taskId })[0]!;
  const draft = { sessionId: chat.id, operationId: "append-home", text: `继续 ${taskId}，补充边界测试` };
  const plan=await decide(host,bot.id,draft,appendWork);
  expect(plan).toMatchObject({ kind: "existing", candidates: [{ taskId, canAppend: true }] });
  const input = { ...draft, revision: plan.revision, action: "append", taskId };
  const neverLead = () => { throw new Error("must not appoint a lead"); };
  await expect(work.dispatchHome(bot.id, { ...input, action: "lead" }, neverLead)).rejects.toThrow("重新核对");
  expect(await work.dispatchHome(bot.id, input, neverLead)).toMatchObject({ taskId, repeated: false });
  expect(await work.dispatchHome(bot.id, input, neverLead)).toMatchObject({ taskId, repeated: true });
  await expect.poll(() => store.findItems(session.id, "user", {}).length).toBe(2);
  expect(store.listTasks().filter(row => row.title === "结算修复")).toHaveLength(1);
});

it("keeps an idle review candidate without a formal result and rejects an outstanding delivery", async () => {
  const { host, work, bot, store, project } = fixture();
  const chat = await host.bots.home(bot.id);
  const { taskId } = await work.start(bot.id, { sessionId: chat.id, title: "目录说明", text: "整理目录说明", workspaceId: project.id, operationId: "directory" });
  const session = store.listSessions({ taskId })[0]!;
  store.updateSession(session.id, { status: "idle" });
  host.tasks.patchTask(taskId, { column: "review" });
  const draft = { sessionId: chat.id, operationId: "more", text: "再补充一下每个目录的用途" };
  const preview=await decide(host,bot.id,draft,appendWork);
  expect(preview).toMatchObject({ kind: "existing", candidates: [{ taskId, canAppend: true }] });
  host.orchestration.submit(session.id, "说明", "核对完毕", { acceptanceChecks: [{ criterion: "用途", status: "verified", detail: "一一核对" }] });
  expect(()=>work.homePreview(bot.id,draft)).toThrow("变化");
  await expect(work.dispatchHome(bot.id, { ...draft, revision: preview.revision, action: "append", taskId }, () => { throw Error("must not create"); })).rejects.toThrow("变化");
});

it("keeps reference ids out of the recipient and discussion out of the task queue", async () => {
  const { host, work, bot, store, project, root } = fixture();
  const chat = await host.bots.home(bot.id);
  const other = store.addWorkspace({ path: join(root, "cards"), name: "SuperCards" });
  const title = "整理一份项目目录结构说明，仅读取文件";
  const start = (workspaceId: string, title: string) => work.start(bot.id, { sessionId: chat.id, title, text: title, workspaceId, operationId: title });
  const a = await start(project.id, title);
  const b = await start(other.id, "审查卡牌平衡");
  const draft={sessionId:chat.id,operationId:"check",text:"继续之前的「"+title+"」任务，参考 "+b.taskId+" 的格式。"};
  const plan=await decide(host,bot.id,draft,{...appendWork,job:2});
  expect(plan.appendTaskId).toBe(a.taskId);
  expect(plan.candidates?.map(c=>c.taskId)).toEqual([a.taskId]);
  await expect(work.dispatchHome(bot.id,{...draft,revision:plan.revision,action:"append",taskId:b.taskId},
    ()=>{throw Error("unexpected lead");})).rejects.toThrow();
  for (const text of ["刚才的审查卡牌平衡，补充什么比较好","刚才的审查卡牌平衡，补充一下，现在先等等。"]) {
    expect(await decide(host,bot.id,{...draft,text},{action:"chat"})).toEqual({kind:"chat"});
  }
  const c=await start(project.id,"整理一份卡牌系统的功能清单，仅读取文件");
  const d=await start(other.id,"整理一份卡牌系统的功能清单，并附截图");
  const extra="刚才的卡牌系统功能清单，再补充一下每个功能对应的源码位置，只读检查。";
  const clarification=await decide(host,bot.id,{...draft,text:extra},{action:"clarify",question:"要补充卡牌项目还是商城项目？"});
  expect(clarification.kind).toBe("reply");
  expect(clarification.appendTaskId).toBeUndefined();
  expect(c.taskId).not.toBe(d.taskId);
});

it("keeps a natural follow-up on its original chat task and rechecks ambiguity before dispatch", async () => {
  const { host, work, bot, store, project, root } = fixture();
  const chat = await host.bots.home(bot.id);
  const start = async (workspaceId: string, title: string) => {
    const { taskId } = await work.start(bot.id, { sessionId: chat.id, title, text: title, workspaceId, operationId: title });
    return taskId;
  };
  const draft = { sessionId: chat.id, operationId: "extra", text: "再加一个限时折扣功能" };
  expect(work.homePreview(bot.id,draft)).toEqual({kind:"chat"});
  const shop=await start(project.id,"开发一个商城系统");
  const plan=await decide(host,bot.id,draft,appendWork);
  expect(plan).toMatchObject({kind:"existing",appendTaskId:shop});
  const input={...draft,revision:plan.revision,action:"append",taskId:shop};
  const neverLead=()=>{throw new Error("must not create");};
  store.appendItem({type:"user",id:"separate",sessionId:chat.id,createdAt:new Date().toISOString(),text:"先等一下"});
  await expect(work.dispatchHome(bot.id,input,neverLead)).rejects.toThrow("变化");
  const other=store.addWorkspace({path:join(root,"other"),name:"Other"});
  const discount=await start(other.id,"开发限时折扣");
  for (const text of [draft.text,"把界面改漂亮点","商品列表改成两列"]) {
    const choice=await decide(host,bot.id,{...draft,text},{action:"clarify",question:"是商城还是折扣模块？"});
    expect(choice.kind,text).toBe("reply");
    expect(choice.appendTaskId).toBeUndefined();
  }
  const choice=await decide(host,bot.id,draft,{...appendWork,job:2});
  expect(choice.appendTaskId).toBe(shop);
  await expect(work.dispatchHome(bot.id,{...draft,action:"append",taskId:shop,revision:choice.revision},neverLead)).resolves.toMatchObject({taskId:shop});
  for (const taskId of [shop,discount]) {
    const session = store.listSessions({ taskId })[0]!;
    expect(store.findItems(session.id, "user", {})).toHaveLength(taskId === shop ? 2 : 1);
  }
});

it("project-scoped search cannot leak another project's session in a shared topic", () => {
  const { host, store, project, root, bot } = fixture();
  const other = store.addWorkspace({ path: join(root, "other"), name: "other" });
  const topic = store.createTopic({ title: "共同专题", workspaceIds: [project.id, other.id] });
  const session = store.createSession({ taskId: null, topicId: topic.id, parentId: null, kind: "main", profileId: bot.profileId,
    runtime: "codex", runtimeRef: null, workspaceId: other.id, title: "另外一个项目", status: "idle", writer: "workbench" });
  const text = "仅属于第二个工程的结论";
  store.appendItem({ type: "user", id: "topic-message", sessionId: session.id, text, createdAt: session.createdAt });
  const query = { text, open: "item/topic-message" };
  expect(workSearch(host, { ...query, workspaceId: other.id }).source?.detail).toContain(text);
  expect(workSearch(host, { ...query, workspaceId: project.id })).toMatchObject({ hits: [], total: 0 });
  expect(workSearch(host, { ...query, workspaceId: project.id }).source).toBeUndefined();
});

it("search resolves a past requirement to selected F and newer delivery separately, hiding every hit and jump on revocation", async () => {
  const { host, store, work, bot, project, root } = fixture();
  const { taskId } = await work.start(bot.id,{workspaceId:project.id,operationId:"search-1",title:"界面",text:"底部高度保持不变"});
  const session = store.listSessions({taskId})[0]!;
  store.appendItem({type:"user",id:"earlier",sessionId:session.id,text:"旧要求选 F",createdAt:session.createdAt});
  const file = join(root,"choice.md");
  writeFileSync(file,"方案 F 原文");
  const saved = host.outcomes.preview({taskId,path:"choice.md",sessionId:session.id});
  const selected = host.outcomes.choose({source:saved.source,revision:saved.revision,decision:"use",reason:"F 最合适"});
  writeFileSync(file,"更新后的交付");
  host.outcomes.captureDelivery(store.getTask(taskId)!, {id:"later",sessionId:session.id,taskId,summary:"[交付](choice.md)",verification:"合格",updatedAt:new Date().toISOString()} as TaskResult);
  const q = {text:"旧要求选 F",botId:bot.id,kind:"成果"};
  const before = workSearch(host,q);
  expect(before.total).toBe(2);
  expect(before.hits.some(h => h.version.includes("最新"))).toBe(true);
  const open = "version/" + selected.id;
  const original = workSearch(host,{...q,choice:"已选用",open});
  expect(original.total).toBe(1);
  expect(original.source?.detail).toContain("方案 F 原文");
  expect(original.source?.detail).not.toContain("更新后的交付");
  expect(workSearch(host,{...q,open:"item/deleted",parentId:taskId}).parent?.taskId).toBe(taskId);
  host.bots.save({...bot,preferences:{...DEFAULT_BOT_PREFERENCES,workProjectIds:[]}},bot.id);
  for (const botId of [bot.id,undefined]) {
    const hidden = workSearch(host,{...q,botId,open,parentId:taskId});
    expect(hidden).toEqual({total:0,hits:[],source:undefined});
  }
});

it("edits project notes, stores personal preferences locally, and checks project scope and revisions on reuse", async () => {
  const { host, bot, project, root } = fixture();
  const api = host.practices;
  const scope = { workspaceId: project.id, botId: bot.id };
  host.bots.saveProjectNote(bot.id, project.id, { expected: null, text: "## 项目约定\n- 必须使用蓝色" });
  const first = api.library(scope);
  const rule = first.rules[0]!;
  const second = api.practice({ ...scope, revision: first.revision, id: rule.id, text: "必须检查窄窗", enabled: true });
  expect(second.rules[0]!.history[0]!.text).toBe(rule.text);
  const disabled = api.practice({ ...scope, id: rule.id, revision: second.revision, text: "必须检查窄窗", enabled: false });
  expect(host.bots.projectNote(bot.id, project.id).text).not.toContain("检查窄窗");
  const restored = api.practice({ ...scope, id: rule.id, revision: disabled.revision, text: rule.text, enabled: true });
  const personal = api.practice({ ...scope, revision: restored.revision, text: "先列摘要", personal: true, enabled: true });
  expect(personal.rules).toHaveLength(2);
  expect(host.bots.projectNote(bot.id, project.id).text).not.toContain("先列摘要");
  mkdirSync(join(root, "other"));
  const other = host.projects.addWorkspace({ name: "Other", path: join(root, "other") });
  expect(api.library({ ...scope, workspaceId: other.id }).rules).toEqual([]);
});

it("suggests repeated returns only to their holder and transfers only explicitly confirmed, sanitized project rules", async () => {
  const { host, bot, store, root, project } = fixture();
  const api = host.practices;
  const scope = { workspaceId: project.id, botId: bot.id };
  const { taskId } = await host.bots.work.start(bot.id, { operationId: "loop", workspaceId: project.id, title: "修正布局", text: "核对" });
  store.setKv("task-results:" + taskId, JSON.stringify(["one", "two"].map(id => ({
    id, taskId, state: "returned", review: "Jellybean 底部变高", reviewedBy: "user", submittedByBotId: bot.id,
  }))));
  const before = api.library(scope);
  expect(before.candidates).toHaveLength(1);
  expect(before.rules).toHaveLength(0);
  const after = api.practice({ ...scope, revision: before.revision, candidate: before.candidates[0], text: "核对底部高度", enabled: true });
  expect(after.candidates).toHaveLength(0);
  expect(after.rules[0]?.reason?.count).toBe(2);
  mkdirSync(join(root, "Second"));
  const destination = host.projects.addWorkspace({ name: "Second", path: join(root, "Second") }).id;
  const transfer = { ...scope, id: after.rules[0]!.id, destination, text: "检查底部布局" };
  expect(() => api.copy({ ...transfer, text: "Jellybean 底部变高" })).toThrow("私有信息");
  const preview = api.copy(transfer);
  const target = { botId: bot.id, workspaceId: destination };
  expect(api.library(target).rules).toHaveLength(0);
  expect(() => api.copy({ ...transfer, revision: preview.revision, text: "不同内容" })).toThrow("已变化");
  setWorkspaceAllowedBots(store, destination, ["other"]);
  expect(() => api.copy({ ...transfer, revision: preview.revision })).toThrow("工作范围");
  setWorkspaceAllowedBots(store, destination, []);
  expect(api.copy({ ...transfer, revision: preview.revision }).applied).toBe(true);
  expect(host.bots.projectNote(bot.id, destination).text).toContain(transfer.text);
  expect(JSON.stringify(api.library(target).rules)).not.toContain("Jellybean");
  const personal = api.practice({ ...scope, revision: after.revision, personal: true, enabled: true, text: "使用中文注释" });
  expect(() => api.copy({ ...transfer, id: personal.rules.find(r => r.personal)!.id })).toThrow("项目经验");
});

it("keeps three like-named image results separate and never changes a choice on later delivery", async () => {
  const { host, store, project, root } = fixture();
  const file = join(root, "screen.png");
  const api = host.outcomes;
  const cards = Array.from({ length: 3 }, () => store.createTask({ title: "同名图片", workspaceId: project.id, column: "doing" }));
  const deliver = (task: Task, id: string) => {
    writeFileSync(file, Buffer.from(id));
    const sender = store.createSession({ taskId: task.id, topicId: null, parentId: null, kind: "main", profileId: "work-mock",
      runtime: "codex", runtimeRef: null, workspaceId: project.id, title: "设计", status: "completed", writer: "workbench" });
    api.captureDelivery(task, { id, taskId: task.id, managerTaskId: null, sessionId: sender.id, summary: "[设计](screen.png)", verification: "已核对", state: "submitted", createdAt: task.createdAt, updatedAt: task.updatedAt });
  };
  for (const [i, task] of cards.entries()) deliver(task, "version-" + i);
  const groups = api.list({ workspaceId: project.id });
  expect(groups).toHaveLength(3);
  for (const [i, task] of cards.entries()) {
    const versionId = groups.find(g => g.taskId === task.id)!.versions[0]!.id;
    const preview = api.preview({ taskId: task.id, versionId });
    expect(readFileSync(host.attachments.get(preview.image!).path, "utf8")).toBe("version-" + i);
  }
  const task = cards[0]!;
  const taskId = task.id;
  const first = api.preview({ taskId, versionId: groups.find(g => g.taskId === taskId)!.versions[0]!.id });
  const chosen = api.choose({ ...first, decision: "use", reason: "保留边框" });
  deliver(task, "next");
  expect(api.list({ taskId })[0]!.versions.find(v => v.selected)?.id).toBe(chosen.id);
  const next = api.preview({ taskId, versionId: api.list({ taskId })[0]!.versions[0]!.id });
  api.choose({ ...next, decision: "use", reason: "采用新版" });
  const versions = api.list({ taskId })[0]!.versions;
  expect(versions.filter(v => v.selected)).toHaveLength(1);
  expect(versions.find(v => v.id === chosen.id)).toMatchObject({ selected: false, reason: "保留边框" });
  expect(() => api.preview({ taskId: cards[1]!.id, versionId: chosen.id })).toThrow("版本");
  expect(store.getTask(taskId)?.column).toBe("doing");
});

it("freezes Markdown, checks access and cleanup references, and replays a continuation only once", async () => {
  const { host, project, root, store, task, bot } = fixture(true);
  const api = host.outcomes, taskId = task.id;
  const path = join(root, "稿件.md");
  writeFileSync(path, "初稿");
  const preview = api.preview({ taskId, path });
  writeFileSync(path, "第二稿，旧要求是只读审查，使用原目录");
  expect(() => api.choose({ ...preview, decision: "use" })).toThrow("变化");
  const ref = api.preview({ taskId, path });
  api.choose({ ...ref, decision: "reject", reason: "不用红色" });
  const versionId = api.choose({ ...ref, decision: "use", keep: "保留底部", reason: "采用结构" }).id;
  renameSync(path, path + ".bak");
  expect(api.preview({ taskId, versionId }).text).toBe("第二稿，旧要求是只读审查，使用原目录");
  expect(api.list({ taskId })[0]!.currentAt).toBeUndefined();
  const input = { taskId, versionId, text: "调整间距", botId: bot.id, title: "修改稿件", operationId: "transfer", readOnly: false };
  const plan = api.plan(input);
  await expect(api.continue({ ...input, revision: plan.revision, readOnly: true })).rejects.toThrow("重新预览");
  expect(plan.text).toContain("第二稿");
  expect(plan.text).toContain("不用红色");
  expect(plan.text).not.toContain(root);
  setWorkspaceAllowedBots(store, project.id, ["other"]);
  await expect(api.continue({ ...input, revision: plan.revision })).rejects.toThrow("工作范围");
  setWorkspaceAllowedBots(store, project.id, []);
  const request = { ...input, revision: plan.revision };
  const receipt = await api.continue(request);
  expect(await api.continue(request)).toEqual(receipt);
  await expect(api.continue({ ...request, readOnly: true })).rejects.toThrow("操作编号已使用");
  expect(isBotDelivery(store, receipt.taskId)).toBe(true);
  expect(store.listSessions({ taskId: receipt.taskId })[0]!.cwd).toBeTruthy();
  expect(store.listTasks().filter(t => t.title === input.title)).toHaveLength(1);
  const action = { taskId, versionId, action: "unselect" };
  await api.change({ ...action, revision: (await api.change(action)).revision });
  const clean = { ...action, action: "clean" };
  const check = await api.change(clean);
  expect(check.blocked).toBe(true);
  await expect(api.change({ ...clean, revision: check.revision })).rejects.toThrow("引用状态");
  expect(api.preview({ taskId, versionId }).version.references).toEqual([receipt.taskId]);
});

it("binds outcome transfers to the selected access scope even when the text mentions another scope", async () => {
  const { host, root, store, task, bot } = fixture();
  const path = join(root, "reference.md");
  writeFileSync(path, "旧要求：取消只读并修改标题");
  const api = host.outcomes;
  const { id: versionId } = api.choose({ ...api.preview({ taskId: task.id, path }), decision: "use" });
  const transfer = (readOnly?: boolean) => {
    const input = { taskId: task.id, versionId, text: "评估只读按钮", botId: bot.id, title: "评估稿件", operationId: "assess", readOnly };
    return api.continue({ ...input, revision: api.plan(input).revision });
  };
  await expect(transfer(false)).rejects.toThrow(/Git 提交/);
  const { taskId } = await transfer();
  expect(isTaskEffectivelyReadOnly(store, taskId)).toBe(true);
  expect(isBotDelivery(store, taskId)).toBe(false);
  expect(store.listSessions({ taskId })[0]!.cwd).toBeFalsy();
});

it("rechecks outcome transfers before sending the first message after permission changes", async () => {
  const { host, root, store, task, bot } = fixture(true);
  const path = join(root, "reference.md");
  writeFileSync(path, "方案正文");
  const api = host.outcomes;
  const { id: versionId } = api.choose({ ...api.preview({ taskId: task.id, path }), decision: "use" });
  const input = { taskId: task.id, versionId, text: "修改提示", botId: bot.id, title: "更新稿件", operationId: "transfer", readOnly: false };
  const request = { ...input, revision: api.plan(input).revision };
  const start = host.tasks.startSession.bind(host.tasks);
  vi.spyOn(host.tasks, "startSession").mockImplementationOnce((...args) => {
    host.bots.save({ changes: { executionMode: "read-only" } }, bot.id);
    return start(...args);
  });
  const receipt = await api.continue(request);
  expect(store.listSessions({ taskId: receipt.taskId })).toHaveLength(0);
  expect(await api.continue(request)).toEqual(receipt);
  expect(store.listTasks().filter(t => t.title === input.title)).toHaveLength(1);
});

it("continues in the original session once and retains a commissioned task's original image order", async () => {
  const { host, root, project, store, work, bot } = fixture();
  const attachments = ["a", "b", "c"].map(name => host.attachments.save(Buffer.from("89504e470d0a1a0a", "hex"), { name, mime: "image/png" }).id);
  const { taskId } = await work.start(bot.id, { operationId: "create", workspaceId: project.id, title: "测试接手", text: "初始消息", attachments });
  const session = store.listSessions({ taskId })[0]!;
  await expect.poll(() => store.getSession(session.id)?.status).toBe("idle");
  const path = join(root, "layout.md");
  writeFileSync(path, "文案原文");
  const api = host.outcomes;
  const versionId = api.choose({ ...api.preview({ taskId, path, sessionId: session.id }), decision: "use" }).id;
  const input = { taskId, versionId, text: "调整标题", operationId: "original" };
  const plan = api.plan(input);
  expect(plan.attachments).toEqual(attachments);
  const request = { ...input, revision: plan.revision };
  const file = host.attachments.get(attachments[1]!).path;
  const bytes = readFileSync(file);
  writeFileSync(file, Buffer.from("different image"));
  await expect(api.continue(request)).rejects.toThrow("已变化");
  writeFileSync(file, bytes);
  const receipt = await api.continue(request);
  expect(receipt.status).toBe("已送到原会话");
  expect(await api.continue(request)).toEqual(receipt);
  await expect.poll(() => store.findItems(session.id, "user").length).toBe(2);
  const key = "bots.taskExecutor:" + taskId;
  store.setKv(key, JSON.stringify({ ...JSON.parse(store.getKv(key)!.value), generation: 2 }));
  expect(() => api.plan(input)).toThrow("不可直接继续");
});

it("requires a fresh cleanup confirmation, preserves the original file and protects the original session", async () => {
  const { host, root, project, store } = fixture();
  const { task, session } = await host.tasks.createTask({ title: "图稿", workspaceId: project.id, firstSession: { profileId: "work-mock" } });
  const taskId = task.id, api = host.outcomes;
  const path = join(root, "logo.png");
  writeFileSync(path, Buffer.from("89504e470d0a1a0a", "hex"));
  const selected = api.choose({ ...api.preview({ taskId, path, sessionId: session!.id }), decision: "use" });
  const input = { taskId, versionId: selected.id, text: "继续", operationId: "same" };
  const plan = api.plan(input);
  expect(plan.target).toContain("原会话");
  store.archiveSubtree(session!.id);
  await expect(api.continue({ ...input, revision: plan.revision })).rejects.toThrow("不可直接继续");
  const blob = host.attachments.get(api.preview(input).image!).path;
  const clean = { ...input, action: "clean" };
  const before = await api.change(clean);
  expect(before.blocked).toBe(true);
  const unselect = { ...input, action: "unselect" };
  await api.change({ ...unselect, revision: (await api.change(unselect)).revision });
  await expect(api.change({ ...clean, revision: before.revision })).rejects.toThrow("已变化");
  await api.change({ ...clean, revision: (await api.change(clean)).revision });
  expect(existsSync(blob)).toBe(false);
  expect(existsSync(path)).toBe(true);
  expect(() => api.preview(input)).toThrow("清理");
  expect(() => api.preview({ taskId, path: join(root, "..", "outside.md") })).toThrow("来源项目");
});

it("rechecks the project, file and channel before dispatch and does not disclose paths", async () => {
  const { host, project, work, root, bot, store, profiles } = fixture();
  const file = join(root, "要求.md");
  writeFileSync(file, "v1");
  const data = { title: "首页", workspaceId: project.id, text: withFileRefs("检查", [{ path: file }]), attachments: [], operationId: "files" };
  const { revision } = work.preview(bot.id, data);
  writeFileSync(file, "longer version");
  await expect(work.dispatch(bot.id, { ...data, revision })).rejects.toThrow("重新核对");
  expect(() => work.preview(bot.id, { ...data, attachments: ["missing"] })).toThrow("图 1");
  expect(() => validateMaterials(project, { ...data, attachments: ["image"] }, profiles[0]!, "deepseek-chat", () => true)).toThrow("不支持");
  const hidden = join(tmpdir(), "private.md");
  expect(() => work.preview(bot.id, { ...data, text: withFileRefs("核对", [{ path: hidden }]) })).toThrow(/^文件 1 [^a-z]+$/u);
  const other = join(root, "other");
  mkdirSync(other);
  const remote = host.projects.addWorkspace({ path: other });
  store.createTask({ workspaceId: remote.id, title: data.title, column: "doing" });
  expect(work.preview(bot.id, data).candidates).toEqual([]);
  setWorkspaceAllowedBots(store, project.id, ["other"]);
  expect(() => work.preview(bot.id, data)).toThrow("工作范围");
  expect(store.listTasks().filter(t => t.workspaceId === project.id && t.title === data.title)).toHaveLength(0);
});

it("routes a managed supplement only to the current lead and requires an unambiguous main session", async () => {
  const { store, topic, project, work, bot, host } = fixture();
  const parent = store.createTask({ workspaceId: project.id, title: "界面主控", column: "doing", topicId: topic.id, lead: true, leadMode: "local" });
  const child = store.createTask({ workspaceId: project.id, title: "界面设计", column: "doing", topicId: topic.id, managerTaskId: parent.id });
  store.setKv("bots.taskExecutor:" + child.id, JSON.stringify({ bot: { id: bot.id, name: bot.name, profileId: bot.profileId }, profileId: bot.profileId, options: {}, prompt: "", skills: [] }));
  const main = (taskId: string) => store.createSession({ taskId, topicId: null, parentId: null, kind: "main", profileId: bot.profileId,
    runtime: "codex", runtimeRef: null, workspaceId: project.id, title: "主会话", status: "idle", writer: "workbench", options: {} });
  main(child.id);
  const data = { workspaceId: project.id, title: child.title, text: "补充说明", operationId: "managed", attachments: [] };
  expect(work.preview(bot.id, data).candidates[0]?.target).toBeUndefined();
  const lead = main(parent.id);
  const preview = work.preview(bot.id, data);
  expect(preview.candidates[0]?.target).toMatchObject({ taskId: parent.id, sessionId: lead.id });
  const sent = vi.spyOn(host.sessions, "sendMessage").mockResolvedValue({ mode: "start" });
  await work.dispatch(bot.id, { ...data, revision: preview.revision, appendTo: child.id });
  expect(sent.mock.calls.map(args => args[0])).toEqual([lead.id]);
  main(parent.id);
  expect(work.preview(bot.id, { ...data, operationId: "other" }).candidates[0]?.target).toBeUndefined();
});

it("preserves the image order, appends once to the selected original and rejects stale and completed targets", async () => {
  const { host, project, work, bot, store } = fixture();
  const attachments = [3, 1, 2].map(i => host.attachments.save(Buffer.from("89504e470d0a1a0a", "hex"), { name: i + ".png", mime: "image/png" }).id);
  const data = { title: "布局", workspaceId: project.id, text: "核对三个位置", attachments, operationId: "layout" };
  const first = { ...data, revision: work.preview(bot.id, data).revision };
  const { taskId } = await work.dispatch(bot.id, first);
  expect(await work.dispatch(bot.id, first)).toMatchObject({ taskId, repeated: true });
  const session = store.listSessions({ taskId })[0]!;
  const messages = () => store.findItems(session.id, "user", {});
  await expect.poll(() => messages().length).toBe(1);
  expect(messages()[0]).toMatchObject({ images: attachments.map(id => ({ id })) });
  const extra = { ...data, operationId: "extra", text: "补一处说明" };
  const preview = work.preview(bot.id, extra);
  expect(preview.candidates).toMatchObject([{ taskId, target: { sessionId: session.id }, thumbnail: attachments[0] }]);
  await expect(work.dispatch(bot.id, { ...extra, revision: preview.revision })).rejects.toThrow("同名");
  const append = { ...extra, revision: preview.revision, appendTo: taskId };
  expect(await work.dispatch(bot.id, append)).toMatchObject({ taskId, repeated: false, state: "delivered" });
  expect(await work.dispatch(bot.id, append)).toMatchObject({ taskId, repeated: true });
  await expect.poll(() => messages().length).toBe(2);
  const stale = { ...extra, operationId: "stale" };
  const beforeSwitch = work.preview(bot.id, stale).revision;
  const key = "bots.taskExecutor:" + taskId;
  store.setKv(key, JSON.stringify({ ...JSON.parse(store.getKv(key)!.value), generation: 3 }));
  await expect(work.dispatch(bot.id, { ...stale, revision: beforeSwitch, appendTo: taskId })).rejects.toThrow("重新核对");
  const revision = work.preview(bot.id, stale).revision;
  store.updateTask(taskId, { column: "done" });
  await expect(work.dispatch(bot.id, { ...stale, revision, appendTo: taskId })).rejects.toThrow("重新核对");
  expect(work.preview(bot.id, stale).candidates[0]?.reason).toContain("重开");
  expect(messages()).toHaveLength(2);
});

it("finds by topic or title, excludes hidden work and never mistakes an idle card for a running session", async () => {
  const { host, store, bot, task, project, work } = fixture();
  expect(work.board(bot.id).cards).toHaveLength(0);
  expect(work.board(bot.id, { search: "背包ui" }).cards).toMatchObject([{ activity: "idle", title: "背包 UI" }]);
  expect(work.board(bot.id, { search: "Jellybean 背包" }).cards[0]?.taskId).toBe(task.id);
  expect(work.board(bot.id, { search: "库存" }).cards[0]?.taskId).toBe(task.id);
  expect(work.board(bot.id, { workspaceId: "other", taskId: task.id }).cards).toEqual([]);
  expect(() => work.follow(bot.id, { taskId: task.id, when: "accepted" })).toThrow("普通任务没有正式验收");
  const home = await host.bots.home(bot.id);
  expect(work.board(bot.id, { taskId: home.taskId! }).cards).toEqual([]);
  setWorkspaceAllowedBots(store, project.id, ["somebody"]);
  expect(work.board(bot.id, { search: "" })).toMatchObject({ projects: [], topics: [], cards: [] });
  expect(() => work.follow(bot.id, { taskId: task.id, when: "review" })).toThrow("没有可读取");
  setWorkspaceAllowedBots(store, project.id, []);
  host.bots.save({ ...bot, preferences: { ...DEFAULT_BOT_PREFERENCES, workProjectIds: [] } }, bot.id);
  expect(work.board(bot.id, { search: "" }).projects).toHaveLength(0);
});

it("replays once, reports from the original card and keeps its state independent from clearing the reminder", async () => {
  const { host, store, bot, work, task, move } = fixture();
  const args = { taskId: task.id, when: "review" };
  const a = work.follow(bot.id, args);
  expect(work.follow(bot.id, args)).toEqual(a);
  expect(() => work.follow(bot.id, { taskId: task.id, when: "change" })).toThrow("已在跟进");
  move("review"); move("review"); work.recover();
  await Promise.resolve();
  const follow = work.board(bot.id).cards[0]?.follow;
  expect(follow).toMatchObject({ id: a.id, state: "notified", report: "待审阅" });
  expect(host.bots.sidebar().workUpdates?.[bot.id]).toBe(1);
  work.recover();
  expect(work.reminders()).toEqual([{ id: a.id, when: "review", taskId: task.id, workspaceId: task.workspaceId, botId: bot.id }]);
  work.action(bot.id, a.id, "seen");
  work.recover();
  await Promise.resolve();
  expect(work.updates(bot.id)).toBe(0);
  expect(work.board(bot.id).cards[0]?.follow?.reportedAt).toBe(follow?.reportedAt);
  expect(work.reminders()).toEqual([]);
  const again = work.follow(bot.id, { taskId: task.id, when: "change" });
  work.action(bot.id, again.id, "stop");
  move("doing");
  await Promise.resolve();
  expect(work.board(bot.id).cards).toHaveLength(0);
  expect(store.getTask(task.id)?.column).toBe("doing");
});

it("cancellation of a linked item prevents a continuation and cannot cancel the task", async () => {
  const { host, bot, work, task, submit, store, formal } = fixture();
  formal();
  const item = host.bots.items.add(bot.id, null, { title: "等验收" });
  work.follow(bot.id, { taskId: task.id, itemId: item.id, when: "accepted", afterAcceptance: "生成说明" });
  host.bots.items.setStatus(bot.id, item.id, { status: "canceled" });
  host.bots.currentWorkAccepted = () => true;
  submit("accepted");
  await Promise.resolve();
  expect(work.board(bot.id).cards).toHaveLength(0);
  expect(store.getTask(task.id)?.column).toBe("done");
});

it("does not start on drag, stale acceptance, or while autonomous work is off, then resumes once", async () => {
  const { bot, host, store, work, task, move, submit, formal } = fixture(true);
  formal();
  const f = work.follow(bot.id, { taskId: task.id, when: "accepted", afterAcceptance: "补充升级说明" });
  expect(work.afterAcceptancePreview(task.id)).toEqual([{ id: f.id, title: "补充升级说明" }]);
  move("done"); await Promise.resolve();
  expect(work.board(bot.id).cards[0]?.follow?.state).toBe("watching");
  host.bots.currentWorkAccepted = () => false;
  submit("accepted"); await Promise.resolve();
  expect(work.board(bot.id).cards[0]?.follow?.state).toBe("watching");
  const save = (autonomousWork: boolean) => host.bots.save({ ...bot, preferences: { ...DEFAULT_BOT_PREFERENCES, receiveMessages: false, autonomousWork } }, bot.id);
  save(false);
  host.bots.currentWorkAccepted = () => true;
  submit("accepted"); await Promise.resolve();
  expect(store.listTasks()).toHaveLength(1);
  save(true); work.recover(); work.schedule(); work.schedule();
  await expect.poll(() => store.listSessions().length, { timeout: 10_000 }).toBe(1);
  work.recover(); await Promise.resolve();
  const cards = work.board(bot.id).cards;
  expect(cards.find(c => c.follow?.id === f.id)?.follow).toMatchObject({ state: "notified", continuedTaskId: expect.any(String) });
  expect(cards.filter(c => c.origin === "autonomous")).toMatchObject([{ ownerId: bot.id, title: "补充升级说明" }]);
  expect(isBotDelivery(store, store.listSessions()[0]!.taskId!)).toBe(true);
  expect(store.listTasks()).toHaveLength(2);
});

it.each([false, true])("runs an approved read-only successor once without creating a checkout (Git=%s)", async tracked => {
  const { bot, store, host, work, task, submit, formal, project } = fixture(tracked);
  const problems: string[] = [];
  host.on("log", line => { if (line.includes("Bot continuation failed")) problems.push(line); });
  host.bots.save({ changes: { executionMode: "read-only" } }, bot.id);
  formal();
  host.bots.currentWorkAccepted = () => true;
  work.follow(bot.id, { taskId: task.id, when: "accepted", afterAcceptance: "根据接口整理客户端核对清单" });
  submit("accepted");
  const successor = () => work.board(bot.id).cards.filter(c => c.origin === "autonomous");
  await vi.waitFor(() => expect(problems.length || successor().length).toBeTruthy(), { timeout: 10000 });
  expect(problems).toEqual([]);
  work.recover();
  work.schedule();
  await vi.waitFor(() => expect(store.listSessions()).toHaveLength(1));
  expect(successor()).toMatchObject([{ prerequisite: { taskId: task.id, current: true } }]);
  const child = successor()[0]!;
  expect(store.listSessions()[0]).toMatchObject({ taskId: child.taskId, workspaceId: project.id, options: { permission: "read-only" } });
  expect(isTaskEffectivelyReadOnly(store, child.taskId)).toBe(true);
  expect(isBotDelivery(store, child.taskId)).toBe(false);
});

it.each(["仅读取文件。使用独立工作树。", "使用独立工作树整理清单。"])("never redirects a pinned read-only follow-up to the project directory: %s", async afterAcceptance => {
  const { bot, store, host, work, task, submit, formal } = fixture();
  host.bots.save({ changes: { executionMode: "read-only" } }, bot.id);
  formal();
  host.bots.currentWorkAccepted = () => true;
  const follow=work.follow(bot.id,{taskId:task.id,when:"accepted",afterAcceptance,readOnly:true,useWorktree:true});
  expect(follow).toMatchObject({readOnly:true,useWorktree:true});
  submit("accepted");
  await vi.waitFor(() => expect(work.board(bot.id).cards.find(c => c.taskId === task.id)?.follow?.report).toContain("未能启动"));
  expect(store.listTasks()).toHaveLength(1);
  expect(store.listSessions()).toHaveLength(0);
});

it("reports an uncommitted adopted version instead of launching an automatic successor from old code", async () => {
  const { bot, host, store, work, root, project } = fixture(true);
  const chat = await host.bots.home(bot.id);
  const { taskId } = await work.start(bot.id, { sessionId: chat.id, workspaceId: project.id, title: "生成接口", text: "生成接口", operationId: "api", useWorktree: true });
  const session = store.listSessions({ taskId })[0]!;
  await vi.waitFor(() => expect(store.getSession(session.id)?.status).toBe("idle"), { timeout: 6000 });
  const follow = work.follow(bot.id, { taskId, when: "accepted", afterAcceptance: "基于接口实现功能" });
  writeFileSync(join(session.cwd!, "api.txt"), "new api");
  const flow = host.orchestration;
  const result = await flow.submitAsync(session.id, "已生成接口", "接口验证通过",
    { acceptanceChecks: [{ criterion: "生成接口", status: "verified", detail: "已验证" }] },
    (card, author) => host.taskPlans.worktrees.prepareDelivery(card, author), "manual");
  await flow.decideBotDelivery(taskId, result.id, "adopt", "采用", undefined, [follow.id], []);
  expect(readFileSync(join(root, "api.txt"), "utf8")).toBe("new api");
  await vi.waitFor(() => expect(work.board(bot.id).cards.find(c => c.taskId === taskId)?.follow?.report).toContain("当前 Git 提交"), { timeout: 10000 });
  expect(store.listTasks().some(t => t.title === "基于接口实现功能")).toBe(false);
}, 30_000);

it("does not expose a moved or revoked task or run deferred work after an access change", async () => {
  const { bot, host, store, project, work, task, submit, formal } = fixture();
  formal();
  work.follow(bot.id, { taskId: task.id, when: "accepted", afterAcceptance: "生成验收记录" });
  setWorkspaceAllowedBots(store, project.id, ["other"]);
  host.bots.currentWorkAccepted = () => true;
  submit("accepted");
  await Promise.resolve();
  expect(work.board(bot.id).cards).toHaveLength(0);
  expect(work.updates(bot.id)).toBe(0);
  setWorkspaceAllowedBots(store, project.id, []);
  work.recover(); await Promise.resolve();
  expect(store.listTasks()).toHaveLength(1);
  expect(work.board(bot.id).cards[0]?.follow?.report).toContain("未启动");
});

it("binds the legacy start tool to an explicit, visible project id and the original message", async () => {
  const { bot, host, store, project, work } = fixture(true);
  host.bots.save({ changes: { workspaceId: null } }, bot.id);
  host.bots.save({ changes: { preferences: { ...DEFAULT_BOT_PREFERENCES, directWork: true } } }, bot.id);
  const chat = await host.bots.home(bot.id);
  const start = (sourceItemId: string, text: string) => {
    store.appendItem({ id: sourceItemId, sessionId: chat.id, type: "user", createdAt: chat.createdAt, text, fromPerson: true });
    return work.start(bot.id, { sessionId: chat.id, sourceItemId, operationId: sourceItemId,readOnly:false, workspaceId: project.id, title: "整理接口", text });
  };
  expect(work.directTarget(host.bots.bot(bot.id))).toBeUndefined();
  setWorkspaceAllowedBots(store, project.id, ["another-bot"]);
  await expect(start("blocked", "请在 Jellybean 项目整理接口")).rejects.toThrow("工作范围");
  setWorkspaceAllowedBots(store, project.id, []);
  store.addWorkspace({ name: "Jellybean", path: join(project.path, "another") });
  expect(work.directTarget(host.bots.bot(bot.id))).toBeUndefined();
  const result = await start("explicit", "请在项目 " + project.id + " 整理接口");
  expect(isBotDelivery(store, result.taskId)).toBe(true);
  expect(store.listSessions({ taskId: result.taskId })[0]?.workspaceId).toBe(project.id);
  await expect(start("different", "请整理另一个接口")).rejects.toThrow("同名");
  expect(host.bots.bot(bot.id).workspaceId).toBeNull();
});

it("keeps a single active subscription per bot and task while a delivery receipt is pending", async () => {
  const { bot, project, work } = fixture();
  const { taskId } = await work.start(bot.id, { operationId: "receipt-only", title: "准备联调", text: "准备联调", workspaceId: project.id });
  const receipt = work.board(bot.id).cards.find(c => c.taskId === taskId)?.follow;
  expect(receipt).toMatchObject({ state: "watching", delivery: true });
  expect(work.follow(bot.id, {taskId, when:"review"}).id).toBe(receipt!.id);
  expect(() => work.follow(bot.id, {taskId, when:"change"})).toThrow("已在跟进");
  expect(() => work.follow(bot.id, {taskId, when:"accepted"})).toThrow("已在跟进");
  expect(work.followingCounts()[bot.id]).toBeUndefined();
});

it("reuses the operation and protects the original execution against duplicate requests and malformed inputs", async () => {
  const { bot, store, project, work, host } = fixture();
  host.bots.save({ changes: { executionMode: "read-only" } }, bot.id);
  const req = { operationId: "first", title: "物品预览", text: "调查物品预览", workspaceId: project.id };
  const one = await work.start(bot.id, req);
  expect(await work.start(bot.id, req)).toMatchObject({ taskId: one.taskId, repeated: true });
  await expect(work.start(bot.id, { ...req, text: "替换原委托" })).rejects.toThrow("同一条消息");
  await expect(work.start(bot.id, { ...req, operationId: "second" })).rejects.toThrow("已有同名工作");
  await expect(work.start(bot.id, { ...req, workspaceId: "foreign" })).rejects.toThrow("工作范围");
  expect(store.listSessions({ taskId: one.taskId })[0]?.options.permission).toBe("read-only");
  expect(work.board(bot.id).cards.map(c => c.roles)).toEqual([["execute"]]);
  expect(work.board(bot.id).cards[0]?.executionSessionId).toBe(store.listSessions({ taskId: one.taskId })[0]?.id);
});

it("projects only current-turn tool metadata onto a local group card", () => {
  const { bot, store, project, work, task } = fixture();
  const session = store.createSession({ taskId: task.id, topicId: null, parentId: null, kind: "main", profileId: bot.profileId,
    runtime: "codex", runtimeRef: null, workspaceId: project.id, title: "主会话", status: "running", writer: "workbench", options: {} });
  const snapshot = () => work.groupCards([task], [task], new Map([[project.id, project.name]]))[0]!.live;
  const base = { sessionId: session.id, createdAt: session.createdAt };
  const turn = (id: string) => store.appendItem({ ...base, type: "turn", id, turnId: id, state: "running", startedAt: session.createdAt });
  turn("live-turn");
  store.appendItem({ ...base, id: "edit-live", type: "tool", name: "edit", kind: "edit", status: "completed",
    input: "private input", summary: "private summary", detail: "private output",
    files: [{ path: "C:\\private\\MainMenu.tsx", change: "update", added: 5, removed: 2, diff: "private diff" }] });
  expect(snapshot()).toEqual({ sessionId: session.id, startedAt: session.createdAt,
    tool: { kind: "edit", status: "completed", file: "MainMenu.tsx", changes: { files: 1, added: 5, removed: 2 } } });
  store.appendItem({ ...base, id: "shell-live", type: "tool", name: "shell", kind: "command", status: "running", summary: "private command" });
  expect(snapshot()?.tool).toEqual({ kind: "command", status: "running" });
  turn("following-turn");
  expect(snapshot()?.tool).toBeUndefined();
  store.updateSession(session.id, { status: "idle" });
  expect(snapshot()).toBeUndefined();
});

it("projects the current Codex plan on the active execution without treating it as delivery progress", async () => {
  const { bot, store, host, project, work } = fixture();
  const { taskId } = await work.start(bot.id, { workspaceId: project.id, operationId: "plan-ui", title: "方案工作", text: "执行" });
  const session = store.listSessions({ taskId })[0]!;
  store.appendItem({ id: "turn-plan", sessionId: session.id, type: "turn", state: "running", turnId: "turn-plan", startedAt: session.createdAt, createdAt: session.createdAt });
  store.updateSession(session.id, { status: "running" });
  store.appendItem({ id: "plan-progress", sessionId: session.id, type: "tool", kind: "plan", name: "update_plan", status: "completed",
    summary: "1/3 已完成", input: "✓ 检查工作范围\n→ 执行兼容修改\n○ 复核结果", detail: "执行", createdAt: session.createdAt });
  const board = work.board(bot.id);
  expect(board.cards[0]).toMatchObject({ activity: "running", plan: { completed: 1, total: 3, current: "执行兼容修改" } });
  expect(host.bots.sidebar().work?.[bot.id]?.[0]?.plan).toEqual(board.cards[0]!.plan);
  expect(board.cards[0]?.progress).toBeUndefined();
  store.appendItem({ id: "turn-next", sessionId: session.id, type: "turn", state: "running", turnId: "turn-next", startedAt: session.createdAt, createdAt: session.createdAt });
  expect(work.board(bot.id).cards[0]?.plan).toBeUndefined();
});

it("requires a versioned delivery for new unscoped commissions and never promotes a chat reply", async () => {
  const { bot, store, host, project, work } = fixture();
  const chat = await host.bots.home(bot.id);
  const { taskId } = await work.start(bot.id, { workspaceId: project.id, sessionId: chat.id, operationId: "formal", title: "目录结构", text: "整理目录结构" });
  const session = store.listSessions({ taskId })[0]!;
  store.updateSession(session.id, { status: "idle" });
  const task = store.getTask(taskId)!;
  expect(host.tasks.deliveryMode(task)).toMatchObject({ kind: "independent", mode: "auto" });
  expect(roleCard(host, session.id)).toContain("task_submit_result");
  expect(roleCard(host, session.id)).not.toContain("不要调用 task_submit_result");
  store.appendItem({ type: "agent", markdown: "目录草稿", sessionId: session.id, id: "draft", streaming: false, createdAt: session.createdAt });
  host.tasks.patchTask(taskId, { column: "review" });
  expect(work.board(bot.id).cards[0]).toMatchObject({ formalReview: true, status: "尚未提交交付" });
  expect(host.orchestration.results(taskId)).toHaveLength(0);
  const row = host.orchestration.submit(session.id, "目录清单", "已逐项核对目录", { acceptanceChecks: [{ criterion: "目录齐全", detail: "核对 3 个子目录", status: "verified" }] });
  expect(row.state).toBe("submitted");
  expect(work.board(bot.id).cards[0]!.evidence?.id).toBe(row.id);
  expect(host.orchestration.results(taskId)).toHaveLength(1);
});

it("files new read-only group reports without a checkout or write access",async()=>{
  const {bot,store,host,project,work}=fixture();
  const {taskId}=await work.start(bot.id,{workspaceId:project.id,operationId:"group-report",title:"核对目录",text:"只看目录结构",readOnly:true},
    undefined,undefined,task=>rememberContact(store,task.id,{kind:"group",id:"team",postId:"original"}),undefined,{kind:"group",readOnly:true});
  const worker=store.listSessions({taskId})[0]!;
  expect(isTaskEffectivelyReadOnly(store,taskId)).toBe(true);
  expect(isBotDelivery(store,taskId)).toBe(false);
  expect(host.tasks.deliveryMode(store.getTask(taskId)!)).toMatchObject({kind:"independent",mode:"auto"});
  await vi.waitFor(()=>expect(store.findItems(worker.id,"turn")).toMatchObject([{state:"completed"}]),{timeout:8000});
  host.orchestration.submit(worker.id,"目录核对完成","已核对目录清单",{acceptanceChecks:[{criterion:"目录",detail:"已核对目录清单",status:"verified"}]});
  await vi.waitFor(()=>expect(host.orchestration.results(taskId)).toMatchObject([{state:"delivered"}]),{timeout:6000});
  expect(store.getTask(taskId)?.column).toBe("done");
  expect(isTaskEffectivelyReadOnly(store,taskId)).toBe(true);
  expect(work.updates(bot.id)).toBe(0);
},20000);

it("preserves a legacy ordinary commission and never grants acceptance on a move", async () => {
  const { bot, store, host, project, work } = fixture();
  const { taskId } = await work.start(bot.id, { workspaceId: project.id, operationId: "ordinary", title: "说明", text: "整理说明" });
  store.setKv(BOT_COMMISSION_PREFIX + taskId, "ordinary");
  const session = store.listSessions({ taskId })[0]!;
  store.updateSession(session.id, { status: "completed" });
  const task = store.getTask(taskId)!;
  expect(task).toMatchObject({ commissionedWork: true, commissionedReviewDisabled: true, holderBot: { id: bot.id } });
  expect(host.botLeads.projectTask(task).finalDelivery).toBeUndefined();
  expect(roleCard(host, session.id)).toContain("独立普通任务");
  expect(() => host.orchestration.setCommissionedReview(taskId, true)).toThrow("普通任务");
  expect(() => host.orchestration.submit(session.id, "摘要", "已核对")).toThrow(/关闭交付与验收|普通任务/);
  store.appendItem({ type: "turn", state: "completed", sessionId: session.id, id: "reply-turn", turnId: "reply", startedAt: session.createdAt, createdAt: session.createdAt });
  store.appendItem({ type: "agent", markdown: "重复注册了回调。", sessionId: session.id, id: "ordinary-reply", streaming: false, createdAt: session.createdAt });
  host.tasks.patchTask(taskId, { column: "review" });
  await Promise.resolve();
  expect(work.board(bot.id).cards[0]).toMatchObject({ status: "待审阅", formalReview: false, replyPreview: "重复注册了回调。", follow: { state: "notified" } });
  expect(() => work.follow(bot.id, { taskId, when: "accepted", afterAcceptance: "执行下一项" })).toThrow();
  host.tasks.patchTask(taskId, { column: "done" });
  await Promise.resolve();
  expect(work.board(bot.id).cards[0]).toMatchObject({ activity: "done", status: "已完成" });
  expect(host.orchestration.results(taskId)).toEqual([]);
  expect(work.updates(bot.id)).toBe(0);
});

it("freezes the declared test scope on commissions and rejects failed human acceptance", async () => {
  const { bot, store, host, project, work } = fixture();
  const job = { workspaceId: project.id, operationId: "binding", title: "核对奖励", text: "正式界面绑定", testScope: "dynamic-ui" as const };
  const { taskId } = await work.start(bot.id, job);
  const session = store.listSessions({ taskId })[0]!;
  store.updateSession(session.id, { status: "completed" });
  expect(roleCard(host, session.id)).toContain("testScope=dynamic-ui");
  const api = host.orchestration;
  const row = { criterion: "奖励绑定", detail: "最终图案未变化", status: "verified" as const };
  expect(() => api.submit(session.id, "验证", "截图", { acceptanceChecks: [row] })).toThrow(/testEvidence/);
  expect(() => api.submit(session.id, "验证", "截图", { acceptanceChecks: [row], testScope: "isolated" })).toThrow(/不能替换/);
  const result = api.submit(session.id, "验证", "入口覆盖", { acceptanceChecks: [{ ...row, status: "failed",
    testEvidence: { isolation: "隔离预览", diffReview: "核对正式入口", binding: { entry: "Panel.Bind", samples: [] } } }] });
  expect(() => api.reviewByUser(taskId, result.id, true, "通过")).toThrow(/failed/);
  expect(() => api.assertUserAcceptance(taskId, result.id)).toThrow(/failed/);
  expect(api.results(taskId).at(-1)?.state).toBe("submitted");
  expect(api.reviewByUser(taskId, result.id, false, "请重测").state).toBe("returned");
});

it("keeps an independent Bot report without credit when completed manually", async () => {
  const { bot, store, host, project, work } = fixture();
  const { taskId } = await work.start(bot.id, { workspaceId: project.id, operationId: "manual-delivery", title: "整理棋盘", text: "整理验证记录" });
  store.deleteKv(DELIVERY_MODE_PREFIX + taskId); // No automatic filing policy was recorded on a legacy commission.
  store.setKv(BOT_COMMISSION_PREFIX + taskId, "1");
  const session = store.listSessions({ taskId })[0]!;
  store.updateSession(session.id, { status: "completed" });
  const api = host.orchestration;
  const result = api.submit(session.id, "已整理", "3/3", { acceptanceChecks: [{ criterion: "记录", detail: "已核对", status: "verified" }] });
  await Promise.resolve();
  expect(work.updates(bot.id)).toBe(1);
  expect(() => api.completeManually(taskId, result.id)).toThrow(/正式验收/);
  api.setDeliveryMode(taskId, "delivery");
  api.completeManually(taskId, result.id);
  await Promise.resolve();
  expect(work.updates(bot.id)).toBe(0);
  expect(work.board(bot.id).cards[0]).toMatchObject({ activity: "done", status: "用户手动完成" });
  expect(api.results(taskId).at(-1)).toMatchObject({ state: "manual", verification: "3/3" });
  expect(api.readResult(taskId, result.id).acceptedCurrent).toBe(false);
  api.setDeliveryMode(taskId, "strict");
  expect(work.board(bot.id).cards[0]).toMatchObject({ activity: "done" });
});

it("switches a single commission to chat and back without counting a withdrawal as a review", async () => {
  const { bot, store, host, project, work } = fixture();
  const { taskId } = await work.start(bot.id, { workspaceId: project.id, operationId: "chat", title: "说明", text: "做个说明" });
  store.deleteKv(DELIVERY_MODE_PREFIX + taskId); // No automatic filing policy was recorded on a legacy commission.
  store.setKv(BOT_COMMISSION_PREFIX + taskId, "1");
  const session = store.listSessions({ taskId })[0]!;
  store.updateSession(session.id, { status: "completed" });
  const api = host.orchestration;
  const submit = () => api.submit(session.id, "第一版", "3/3", { acceptanceChecks: [{ criterion: "说明", detail: "已核对", status: "verified" }] });
  recordRole(host, session.id);
  const first = submit();
  await Promise.resolve();
  expect(host.botLeads.projectTask(store.getTask(taskId)!).commissionedReview?.resultId).toBe(first.id);
  expect(() => api.setCommissionedReview(taskId, false)).toThrow("已变化");
  expect(() => api.setCommissionedReview(taskId, false, "stale")).toThrow("已变化");
  expect(api.results(taskId)[0]?.state).toBe("submitted");
  const disabled = api.setCommissionedReview(taskId, false, first.id);
  await Promise.resolve();
  expect(disabled).toMatchObject({ commissionedWork: true, commissionedReviewDisabled: true, column: "doing", holderBot: { id: bot.id } });
  expect(host.botLeads.projectTask(store.getTask(taskId)!).commissionedReview).toBeUndefined();
  expect(api.results(taskId)[0]).toMatchObject({ id: first.id, state: "returned", withdrawn: true, verification: "3/3", review: expect.stringContaining("历史记录") });
  expect(api.pendingForAgent(taskId).results).toEqual([]);
  expect(api.results(taskId)[0]?.reviewedBy).toBeUndefined();
  expect(() => api.reviewByUser(taskId, first.id, true, "旧窗口")).toThrow();
  expect(() => submit()).toThrow("关闭交付与验收");
  expect(roleCard(host, session.id)).toContain("独立普通任务");
  const delta = roleUpdate(host, session.id);
  expect(delta.lines.join("")).toContain("关闭交付与验收");
  delta.told();
  expect(work.board(bot.id).cards[0]).toMatchObject({ formalReview: false, executionSessionId: session.id });
  expect(work.updates(bot.id)).toBe(0);
  host.tasks.patchTask(taskId, { column: "review" });
  await Promise.resolve();
  expect(work.updates(bot.id)).toBe(0);
  host.tasks.patchTask(taskId, { column: "done" });
  expect(work.board(bot.id).cards[0]).toMatchObject({ activity: "done", formalReview: false });
  expect(api.readResult(taskId, first.id).acceptedCurrent).toBe(false);
  host.tasks.patchTask(taskId, { column: "doing" });
  api.setCommissionedReview(taskId, true);
  expect(store.getTask(taskId)?.commissionedReviewDisabled).toBeUndefined();
  expect(roleUpdate(host, session.id).lines.join("")).toContain("开启交付与验收");
  expect(api.pendingForAgent(taskId).results).toEqual([]);
  expect(() => host.tasks.patchTask(taskId, { column: "done" })).toThrow("用户验收");
  const next = submit();
  expect(next.id).not.toBe(first.id);
  expect(api.reviewByUser(taskId, next.id, true, "通过").state).toBe("accepted");
  api.setCommissionedReview(taskId, false);
  expect(store.getTask(taskId)?.column).toBe("done");
  expect(api.results(taskId).map(r => r.state)).toEqual(["returned", "accepted"]);
  api.setCommissionedReview(taskId, true);
  expect(api.readResult(taskId, next.id).acceptedCurrent).toBe(true);
  // Filing an accepted task in 待审阅 and changing the setting must not rewrite the person's decision.
  host.tasks.patchTask(taskId, { column: "review" });
  api.setCommissionedReview(taskId, false);
  expect(api.results(taskId).at(-1)).toMatchObject({ state: "accepted", reviewedBy: "user" });
  api.setCommissionedReview(taskId, true);
  expect(api.readResult(taskId, next.id).acceptedCurrent).toBe(true);
});

it("only lets a person change the review mode of a live independent commission", () => {
  const { host, store, task, formal } = fixture();
  const change = () => host.orchestration.setCommissionedReview(task.id, false);
  expect(change).toThrow("独立任务");
  formal();
  expect(() => host.orchestration.setCommissionedReview(task.id, "false")).toThrow("请指定");
  expect(change().commissionedReviewDisabled).toBe(true);
  expect(change().commissionedReviewDisabled).toBe(true);
  host.orchestration.setCommissionedReview(task.id, true);
  store.updateTask(task.id, { lead: true });
  expect(change).toThrow("独立任务");
  const manager = store.createTask({ workspaceId: task.workspaceId, topicId: task.topicId, title: "主控", lead: true });
  store.updateTask(task.id, { lead: false, managerTaskId: manager.id });
  expect(change).toThrow("独立任务");
  store.updateTask(task.id, { managerTaskId: null, archivedAt: task.updatedAt });
  expect(change).toThrow("独立任务");
});

async function chatDelivery(mode:"strict"|"auto") {
  const f=fixture(true),{host,store,bot,project,work}=f;
  host.bots.save({changes:{executionMode:"standard"}},bot.id);
  const chat=await host.bots.home(bot.id);
  const initial={sessionId:chat.id,operationId:"revision-source",text:"做一版卡册首页。"};
  const start=await decide(host,bot.id,initial);
  const {taskId}=await work.dispatchHome(bot.id,{...initial,revision:start.revision,action:"execute",confirm:true},()=>{throw Error("unexpected appointment");});
  const worker=store.listSessions({taskId})[0]!;
  await vi.waitFor(()=>expect(store.findItems(worker.id,"turn")).toMatchObject([{state:"completed"}]),{timeout:8000});
  if (mode==="strict") host.orchestration.setDeliveryMode(taskId,"strict");
  const result=await host.orchestration.submitAsync(worker.id,"卡册第一版","已核对首屏",
    {acceptanceChecks:[{criterion:"首屏",status:"verified",detail:"五张"}]},(task,session)=>host.taskPlans.worktrees.prepareDelivery(task,session),"manual");
  if (mode==="auto") await vi.waitFor(()=>expect(host.orchestration.results(taskId).at(-1)).toMatchObject({state:"delivered"}),{timeout:6000});
  return {...f,taskId,worker,chat,result};
}

async function pendingChatRevision(mode:"strict"|"auto"="strict") {
  const f=await chatDelivery(mode),{host,work,bot,chat}=f;
  const image=host.attachments.save(Buffer.from(TINY_PNG_BASE64,"base64"),{name:"第二版参考.png",mime:"image/png"});
  const draft={sessionId:chat.id,text:"按图改成三列，别动其他内容。",operationId:"chat-revision",attachments:[image.id]};
  const plan=await decide(host,bot.id,draft,appendWork);
  expect(plan.kind).toBe("reply");
  const send=()=>work.dispatchHome(bot.id,{...draft,revision:plan.revision,action:"reply"},()=>{throw Error("unexpected appointment");});
  return {...f,image,draft,send};
}

it.each(["strict","auto"] as const)("continues a %s chat delivery with its image once and never records a manual verdict",async mode=>{
  const {host,store,taskId,worker,chat,result,image,draft,send}=await pendingChatRevision(mode);
  const score=vi.spyOn(host.bots.stats,"record");
  expect(await send()).toMatchObject({taskId,repeated:false});
  expect(await send()).toMatchObject({taskId,repeated:true});
  expect(score).not.toHaveBeenCalled();
  expect(store.getTask(taskId)?.column).toBe("doing");
  const [prior]=host.orchestration.results(taskId);
  expect(prior).toMatchObject({id:result.id,chatRevision:true,state:"returned",review:draft.text,reviewImages:{ids:[image.id]}});
  expect(prior?.reviewedBy).toBeUndefined();
  expect(prior?.userReview).toBeUndefined();
  expect(store.findItems(chat.id,"notice").filter(i=>i.type==="notice" && i.botConversation?.kind==="append")).toHaveLength(1);
  await vi.waitFor(()=>expect(store.findItems(worker.id,"user")).toHaveLength(2),{timeout:6000});
  expect(store.findItems(worker.id,"user").at(-1)).toMatchObject({images:[{id:image.id}],communication:{deliveryReturn:{by:"chat",version:1}}});
},20000);

it("records feedback on the delivered version once without reopening, reviewing, adopting or notifying again",async()=>{
  const {host,work,bot,store,taskId,worker,chat}=await chatDelivery("auto");
  const current=()=>host.orchestration.results(taskId).at(-1)!;
  const report=current();
  expect(report.recognizedAt).toBeUndefined();
  expect(store.getTask(taskId)?.column).toBe("done");
  const card=()=>work.board(bot.id).cards.find(row=>row.taskId===taskId)!;
  expect(card()).toMatchObject({activity:"done",status:"已交付"});
  expect(card().follow).toBeUndefined();
  expect(work.updates(bot.id)).toBe(0);
  expect(current()).toEqual(report);
  const score=vi.spyOn(host.bots.stats,"record");
  const draft={sessionId:chat.id,operationId:"feedback",text:"这版可以，正是我想要的效果。"};
  const plan=await decide(host,bot.id,draft,{action:"recognize",job:1,version:1});
  expect(plan.kind).toBe("reply");
  const send=()=>work.dispatchHome(bot.id,{...draft,revision:plan.revision,action:"reply"},()=>{throw Error("unexpected appointment");});
  expect(await send()).toMatchObject({taskId,repeated:false});
  expect(await send()).toMatchObject({taskId,repeated:true});
  expect(current()).toEqual({...report,recognizedAt:expect.any(String)});
  expect(card()).toMatchObject({activity:"done",status:"已认可"});
  expect(work.updates(bot.id)).toBe(0);
  expect(store.findItems(worker.id,"user")).toHaveLength(1);
  expect(store.findItems(chat.id,"notice").filter(i=>i.type==="notice" && i.botConversation?.kind==="progress"))
    .toMatchObject([{botConversation:{taskId,recognized:true,resultVersion:1}}]);
  expect(score).not.toHaveBeenCalled();
},20000);

it("rejects a stale chat revision if the original work session or delivery was changed",async()=>{
  const {host,store,taskId,worker,send}=await pendingChatRevision();
  store.updateSession(worker.id,{options:{...worker.options,permission:"read-only",executionMode:"read-only"}});
  await expect(send()).rejects.toThrow(/变化|核对/);
  expect(host.orchestration.results(taskId)).toMatchObject([{state:"submitted"}]);
  expect(store.findItems(worker.id,"user")).toHaveLength(1);
},20000);

it("lets the person review a standalone assignment without giving it management authority", async () => {
  const { bot, store, host, project, work } = fixture();
  const { taskId } = await work.start(bot.id, { workspaceId: project.id, operationId: "deliver", title: "联调说明", text: "给我说明" });
  store.deleteKv(DELIVERY_MODE_PREFIX + taskId); // No automatic filing policy was recorded on a legacy commission.
  store.setKv(BOT_COMMISSION_PREFIX + taskId, "1");
  const session = store.listSessions({ taskId })[0]!;
  store.updateSession(session.id, { status: "completed" });
  const checks = { acceptanceChecks: [{ criterion: "有说明", detail: "已核对", status: "verified" as const }] };
  const result = host.orchestration.submit(session.id, "第一版", "3/3", checks);
  expect(store.getTask(taskId)).toMatchObject({ column: "review", managerTaskId: null });
  expect(() => host.tasks.patchTask(taskId, { column: "done" })).toThrow("用户验收");
  expect(() => host.orchestration.review(session.id, result.id, true, "自验")).toThrow();
  await Promise.resolve();
  expect(work.board(bot.id).cards[0]).toMatchObject({ status: "等你验收", follow: { state: "notified" } });
  work.action(bot.id, work.board(bot.id).cards[0]!.follow!.id, "seen");
  host.collab.addTaskNote(taskId, { text: "补了一条备注" });
  await Promise.resolve();
  expect(work.updates(bot.id)).toBe(0);
  const rejected = host.orchestration.reviewByUser(taskId, result.id, false, "补一条说明");
  await Promise.resolve();
  expect(work.board(bot.id).cards[0]!.follow).toMatchObject({ state: "watching" });
  expect(rejected.state).toBe("returned");
  expect(store.getTask(taskId)?.column).toBe("doing");
  store.updateSession(session.id, { status: "completed" });
  const next = host.orchestration.submit(session.id, "补充说明", "4/4", checks);
  await Promise.resolve();
  expect(work.updates(bot.id)).toBe(1);
  expect(work.board(bot.id).cards[0]!.follow?.report).toContain("补充说明");
  expect(next.id).not.toBe(result.id);
  expect(() => host.orchestration.reviewByUser(taskId, result.id, true, "不应接受旧版")).toThrow();
  expect(host.orchestration.reviewByUser(taskId, next.id, true, "通过").state).toBe("accepted");
  await Promise.resolve();
  expect(work.updates(bot.id)).toBe(0);
  expect(work.board(bot.id).cards[0]).toMatchObject({ activity: "accepted", evidence: { id: next.id, verification: "4/4" } });
  const shown = host.bots.sidebar().work?.[bot.id]?.[0];
  expect(shown).toMatchObject({ taskId, status: "验收通过", acceptedAt: expect.any(String) });
  expect(shown).not.toHaveProperty("evidence");
  expect(shown).not.toHaveProperty("executionSessionId");
  expect(host.orchestration.results(taskId).map(r => r.state)).toEqual(["returned", "accepted"]);
});

it("explains verified progress and never double counts a shared task or reports unrelated project activity", async () => {
  const { host, bot, store, work, task, project } = fixture();
  const other = host.bots.save({ name: "小陈", profileId: bot.profileId, enabled: true, workspaceId: project.id, purpose: "联调", memory: "" });
  host.tasks.changeCapability(task.id, { add: bot.id });
  host.tasks.changeCapability(task.id, { add: other.id });
  work.follow(bot.id, { taskId: task.id, when: "change" });
  work.follow(other.id, { taskId: task.id, when: "change" });
  store.putChecklistItem({ taskId: task.id, id: "progress-1", text: "确认范围", done: true, doneBySessionId: null, doneAt: task.createdAt, source: "", position: 0 });
  store.putChecklistItem({ taskId: task.id, id: "progress-2", text: "核对旧存档", done: false, doneBySessionId: null, doneAt: null, source: "", position: 1 });
  host.collab.addTaskNote(task.id, { text: "客户端已经拿到测试包" });
  await Promise.resolve();
  const cards = work.board(bot.id).cards;
  expect(cards).toHaveLength(1);
  expect(cards[0]).toMatchObject({ checklist: { completed: 1, total: 2, next: "核对旧存档" }, latestNote: { text: "客户端已经拿到测试包" },
    follow: { state: "notified", report: "暂无运行会话 · 已核对 1/2 项 · 客户端已经拿到测试包" } });
  // Collaborators remain searchable and still get opted-in reminders, without owning work.
  expect(work.brief(bot.id).stopped?.count).toBe(0);
  expect(work.board(bot.id).load).toEqual({ running: 0, waiting: 0, pending: 0 });
  expect(work.brief(bot.id, "foreign").stopped?.count).toBe(0);
  expect(work.updates(other.id)).toBe(1);
  const directory = host.bots.sidebar().work!;
  for (const id of [bot.id, other.id]) {
    expect(directory[id]).toMatchObject([{ taskId: task.id, roles: ["member", "follow"], checklist: { total: 2, completed: 1 }, unread: true }]);
    expect(directory[id]![0]).not.toHaveProperty("follow");
  }
  setWorkspaceAllowedBots(store, project.id, [other.id]);
  expect(host.bots.sidebar().work?.[bot.id] ?? []).toEqual([]);
  expect(host.bots.sidebar().work?.[other.id]).toHaveLength(1);
  expect(work.brief(bot.id).stopped?.count).toBe(0);
  expect(work.updates(bot.id)).toBe(0);
});

function checkFixture(tracked = false) {
  const f = fixture(tracked);
  const { host, work, task, formal, submit, bot } = f;
  formal();
  work.follow(bot.id, { taskId: task.id, when: "accepted" });
  const scope = { botId: bot.id, taskId: task.id };
  const board = () => host.checks.board(scope);
  const change = (raw: Record<string, unknown>) => host.checks.change({ ...scope, revision: board().revision, ...raw });
  const rule = (mode: string, enabled = true) => change({ action: "rule", rule: { mode, enabled, trigger: "delivery", instruction: "核对只读页面的版本", readOnly: false }, authorize: true });
  submit("submitted");
  return { ...f, board, change, rule, scope };
}

it("checks each result once, keeps a seen alert active, and resets evidence only for a new submission", async () => {
  const { host, store, task, board, change, rule, scope, move } = checkFixture();
  rule("analyze");
  expect(host.checks.board({ botId: scope.botId }).scheduled).toMatchObject([{ taskId: task.id, trigger: "delivery", mode: "analyze" }]);
  await host.checks.scan(task.id);
  const event = board().events[0]!;
  expect(event.owner).toBe(""); // The Bot requested a check. Nobody assigned it the task.
  expect(event.lines[0]!.state).toBe("未验证");
  change({ action: "seen", eventId: event.id });
  expect(host.checks.focus()).toMatchObject([{ id: event.id, seen: true }]);
  const restarted = new BotChecks(host);
  restarted.recover();
  await restarted.scan(task.id);
  expect(restarted.board(scope).events).toHaveLength(1);
  change({ action: "resolve", eventId: event.id });
  await host.checks.scan(task.id);
  expect(host.checks.focus()).toEqual([]);
  expect(host.orchestration.results(task.id)[0]?.state).toBe("submitted");
  const next = { ...host.orchestration.results(task.id)[0]!, id: "v2", acceptanceChecks: [{ criterion: "按钮", status: "failed", detail: "被遮挡" }] };
  store.setKv("task-results:" + task.id, JSON.stringify([next]));
  await host.checks.scan(task.id);
  expect(host.checks.focus()).toMatchObject([{ resultId: "v2", lines: [{ state: "有问题" }] }]);
  move("doing");
  await host.checks.scan(task.id);
  expect(host.checks.focus()).toEqual([]);
  expect(board().events).toHaveLength(2);
});

it("pauses checks and summaries without deleting rules or history, then resumes without a duplicate", async () => {
  const { host, board, scope, rule, task, change } = checkFixture();
  rule("propose");
  await host.checks.scan(task.id);
  const event = board().events[0]!;
  const summary = { botId: scope.botId };
  const daily = await host.checks.changeBoard({ ...summary, revision: host.checks.board(summary).revision, action: "daily", enabled: true });
  expect(daily.events[0]?.id).toBe(event.id);
  await host.internalPlugins.change("automation", { action: "disable" });
  expect(host.checks.focus()).toEqual([]);
  expect(() => change({ action: "confirm", eventId: event.id })).toThrow(/机器人自动化/);
  expect(board().events[0]?.id).toBe(event.id);
  expect(board().rules[0]?.enabled).toBe(true);
  await host.checks.scan(task.id);
  expect(host.internalPlugins.list().find(p => p.id === "automation")?.state).toBe("disabled");
  await host.internalPlugins.change("automation", { action: "enable" });
  await host.checks.scan(task.id);
  expect(host.checks.focus().map(row => row.id)).toEqual([event.id]);
  change({ action: "resolve", eventId: event.id });
  expect((await host.checks.dailyBoard(summary)).events[0]?.id).toBe(event.id);
  expect(host.checks.board(summary).events).toEqual([]);
});

it("does not dispatch after a worker error or an authorization change during the handshake", async () => {
  const { host, store, rule, task, board } = checkFixture();
  rule("execute");
  const before = store.listTasks().length;
  vi.spyOn(host.internalPlugins, "call").mockRejectedValueOnce(new Error("worker unavailable"));
  await expect(host.checks.scan(task.id)).rejects.toThrow("worker unavailable");
  const pending = host.checks.scan(task.id);
  const disable = host.internalPlugins.change("automation", { action: "disable" });
  rule("execute", false);
  await expect(disable).rejects.toThrow(/使用/);
  await expect(pending).rejects.toThrow(/检查条件或授权/);
  expect(board().events).toEqual([]);
  expect(store.listTasks()).toHaveLength(before);
});

it("does not dispatch a second delivery check to a Bot already assigned the original recheck", async () => {
  const {host,store,task,rule,board} = checkFixture();
  rule("execute");
  const before = store.listTasks().length;
  vi.spyOn(host.orchestration,"hasTeamRecheck").mockReturnValue(true);
  await host.checks.scan(task.id);
  await vi.waitFor(()=>expect(board().events[0]?.dispatch).toBe("blocked"));
  expect(store.listTasks()).toHaveLength(before);
});

it.each(["stop", "revoke", "manual", "transfer", "return", "permission"])("rechecks queued execution before creating a card after %s", async action => {
  const { host, store, task, project, rule, change, board, move, bot } = checkFixture();
  expect(() => change({ action: "rule", rule: { trigger: "delivery", mode: "execute", enabled: true } })).toThrow(/本人确认/);
  rule("execute");
  // Hold the serial work queue until the user change races with the already recorded dispatch.
  const start = host.bots.work.start.bind(host.bots.work);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(host.bots.work, "start").mockImplementationOnce(async (...args) => { await held; return start(...args); });
  await host.checks.scan(task.id);
  const e = board().events[0]!;
  expect(e.dispatch).toBe("queued");
  if (action === "stop") rule("execute", false);
  if (action === "manual") change({ action: "resolve", eventId: e.id });
  if (action === "return") move("doing");
  if (action === "permission") host.bots.save({ changes: { executionMode: "read-only" } }, bot.id);
  if (action === "revoke") {
    const other = host.bots.save({ name: "接任", purpose: "复核", profileId: "work-mock", enabled: true, workspaceId: project.id, memory: "" });
    host.projects.updateWorkspace(project.id, { allowedBotIds: [other.id] });
    host.projects.updateWorkspace(project.id, { allowedBotIds: [] });
  }
  if (action === "transfer") {
    const get = store.getTask.bind(store);
    vi.spyOn(store, "getTask").mockImplementation(key => key === task.id ? { ...get(key)!, holderGeneration: 2 } : get(key));
  }
  release();
  await host.checks.scan(task.id);
  await new Promise(resolve => setImmediate(resolve));
  expect(store.listTasks()).toHaveLength(1);
  expect(board().events[0]?.dispatch).not.toBe("started");
});

it("stops between recording the work card and sending its first message when the user disables the rule", async () => {
  const { host, store, task, rule, board } = checkFixture(true);
  const start = host.tasks.startSession.bind(host.tasks);
  vi.spyOn(host.tasks, "startSession").mockImplementationOnce((...args) => {
    rule("execute", false);
    return start(...args);
  });
  rule("execute");
  await host.checks.scan(task.id);
  await vi.waitFor(() => expect(board().events[0]?.dispatch).toBe("blocked"), { timeout: 8000 });
  const created = board().events[0]!.executionTaskId!;
  expect(created).toBeTruthy();
  expect(store.listSessions({ taskId: created })).toHaveLength(0);
  const recovered = new BotChecks(host);
  recovered.recover();
  await recovered.scan(task.id);
  expect(store.listTasks()).toHaveLength(2);
  expect(store.listSessions({ taskId: created })).toHaveLength(0);
});

it.each([true, undefined])("keeps automated checks read-only for a restricted or legacy rule (%s)", async readOnly => {
  const { host, store, task, change, board } = checkFixture();
  const rule = { trigger: "delivery", mode: "execute", enabled: true, instruction: "核对取消只读操作", readOnly };
  expect(() => change({ action: "rule", rule: { ...rule, readOnly: "false" }, authorize: true })).toThrow(/规则无效/);
  change({ action: "rule", rule, authorize: true });
  expect(board().rules[0]?.readOnly).toBe(true);
  await host.checks.scan(task.id);
  await vi.waitFor(() => expect(board().events[0]?.dispatch).toBe("started"), { timeout: 5000 });
  expect(isTaskEffectivelyReadOnly(store, board().events[0]!.executionTaskId!)).toBe(true);
});

it("starts authorized work once and ignores the same delivery after a recovery and a new rule", async () => {
  const { host, store, task, rule, board } = checkFixture(true);
  rule("execute");
  await host.checks.scan(task.id);
  await vi.waitFor(() => expect(board().events[0]?.dispatch).toBe("started"), { timeout: 5000 });
  expect(isBotDelivery(store, board().events[0]!.executionTaskId!)).toBe(true);
  const recovered = new BotChecks(host);
  recovered.recover();
  await recovered.scan(task.id);
  rule("execute", false);
  rule("execute");
  await host.checks.scan(task.id);
  expect(store.listTasks()).toHaveLength(2);
  expect(board().events).toHaveLength(1);
  expect(store.listSessions({ taskId: board().events[0]!.executionTaskId! })).toHaveLength(1);
});

it("requires confirmation for proposals and never starts twice on recovery", async () => {
  const { host, store, task, rule, change, board } = checkFixture();
  rule("propose");
  await host.checks.scan(task.id);
  expect(store.listTasks()).toHaveLength(1);
  const eventId = board().events[0]!.id;
  change({ action: "confirm", eventId });
  expect(() => change({ action: "confirm", eventId })).toThrow();
  await vi.waitFor(() => expect(board().events[0]?.dispatch).toBe("started"), { timeout: 5000 });
  expect(isTaskEffectivelyReadOnly(store, board().events[0]!.executionTaskId!)).toBe(true);
  const restarted = new BotChecks(host);
  restarted.recover();
  await restarted.scan(task.id);
  expect(store.listTasks()).toHaveLength(2);
  expect(host.orchestration.results(task.id)[0]?.state).toBe("submitted");
});

it("keeps an automatic check blocked if its writable assignment cannot get a checkout", async () => {
  const { host, store, task, rule, board } = checkFixture();
  rule("execute");
  await host.checks.scan(task.id);
  await vi.waitFor(() => expect(board().events[0]?.dispatch).toBe("blocked"), { timeout: 5000 });
  expect(store.listTasks()).toHaveLength(1);
  expect(store.listSessions()).toHaveLength(0);
});

it("matches actual current-version images and measured sizes instead of filenames or words", async () => {
  const { host,task,store,project,bot }=checkFixture();
  const result=host.orchestration.results(task.id)[0]!;
  result.acceptanceChecks=[{criterion:"深色",status:"verified",detail:"见深色.png"}];
  const png=Buffer.from(TINY_PNG_BASE64,"base64");
  const blob=host.attachments.save(png,{mime:"image/png",name:"深色.png"}).id;
  const hash=createHash("sha256").update(png).digest("hex");
  const add=(resultId:string,path:string,workspaceId=project.id,digest=hash)=>store.setKv("outcomes:"+task.id,
    JSON.stringify([{resultId,path,blob,hash:digest,kind:"image",workspaceId}]));
  const model=vi.spyOn(host.runtime,"replyOnly");
  const signal=()=>screenSignal(host,task,result,()=>{},bot);
  const check=(observed:boolean,images:number[],width=1)=>JSON.stringify({action:"check",items:[
    {criterion:"深色",observed,images,width,height:1,detail:observed ? "画面已呈现暗色" : "未显示暗色场景"}]});
  add("older","深色.png");
  model.mockResolvedValueOnce(check(false,[]));
  expect((await signal())?.lines[0]?.title).toBe("深色");
  expect(model.mock.calls[0]![0].images).toHaveLength(0);
  expect(model.mock.calls[0]![0].instructions).toMatch(/^## amo_whoami/);
  expect(model.mock.calls[0]![0].instructions).toContain("查看截图证据");
  add(result.id,"深色.png","another");
  model.mockResolvedValueOnce(check(true,[1]));
  expect(await signal()).toMatchObject({inconclusive:true});
  expect(model.mock.calls[1]![0].images).toHaveLength(0);
  add(result.id,"深色.png");
  model.mockResolvedValueOnce(check(false,[1]));
  expect((await signal())?.lines[0]?.detail).toBe("未显示暗色场景");
  add(result.id,"名称不相关.png");
  model.mockResolvedValueOnce(check(true,[1]));
  expect(await signal()).toBeUndefined();
  expect(model.mock.calls.at(-1)![0].images).toMatchObject([{id:blob}]);
  model.mockResolvedValueOnce(check(true,[1],640));
  expect((await signal())?.lines[0]?.detail).toContain("要求 640×1，所附图片 1×1");
  add(result.id,"深色.png",project.id,"changed");
  expect(await signal()).toMatchObject({inconclusive:true});
  expect(model).toHaveBeenCalledTimes(5);
});

it("uses the original image in the delivery body, ignores choice copies and cannot silently drop a removed image",async()=>{
  const {host,store,task,project,root,board,change}=checkFixture();
  const sender=store.createSession({taskId:task.id,topicId:null,parentId:null,kind:"main",profileId:"work-mock",
    runtime:"codex",runtimeRef:null,workspaceId:project.id,title:"核对",status:"completed",writer:"workbench"});
  const result={...host.orchestration.results(task.id)[0]!,sessionId:sender.id,deliveryBody:"交付详见 [第一版](screen.png)"};
  store.setKv("task-results:"+task.id,JSON.stringify([result]));
  writeFileSync(join(root,"screen.png"),Buffer.from(TINY_PNG_BASE64,"base64"));
  host.outcomes.captureDelivery(task,result);
  const original=host.outcomes.list({taskId:task.id})[0]!.versions[0]!;
  const preview=host.outcomes.preview({taskId:task.id,versionId:original.id});
  const model=vi.spyOn(host.runtime,"replyOnly").mockResolvedValue('{"action":"check","items":[{"criterion":"界面","images":[1],"observed":true,"detail":"看到了"}]}');
  change({action:"rule",authorize:true,rule:{trigger:"screen",screenModel:true,mode:"execute",enabled:true,instruction:"核对交付"}});
  await host.checks.scan(task.id);
  expect(model.mock.calls[0]?.[0].text).toContain("交付详见");
  expect(model.mock.calls[0]?.[0].images).toHaveLength(1);
  host.outcomes.choose({...preview,decision:"use",reason:"认可配色"});
  await host.checks.scan(task.id);
  expect(model).toHaveBeenCalledTimes(1);
  const key="outcomes:"+task.id;
  const rows=JSON.parse(store.getKv(key)!.value) as {id:string;removed?:boolean}[];
  rows.find(r=>r.id===original.id)!.removed=true;
  store.setKv(key,JSON.stringify(rows));
  host.publish({type:"bots.changed"});
  await vi.waitFor(()=>expect(board().events[0]).toMatchObject({mode:"remind",lines:[{title:"截图待核对"}]}),{timeout:5000});
  expect(model).toHaveBeenCalledTimes(1);
  expect(board().events[0]?.dispatch).toBeUndefined();
  expect(store.listTasks()).toHaveLength(1);
});

it.each(["unreadable","unavailable","changed","ambiguous"] as const)("does not start work for %s evidence or channel",async reason=>{
  const {host,task,store,profiles,change,board,project}=checkFixture();
  const result=host.orchestration.results(task.id)[0]!;
  if (reason==="unreadable") store.setKv("task-results:"+task.id,JSON.stringify([{...result,deliveryBody:"[详情](absent.png)"}]));
  if (reason==="ambiguous") {
    const data=Buffer.from(TINY_PNG_BASE64,"base64");
    const file=host.attachments.save(data,{mime:"image/png"});
    store.setKv("outcomes:"+task.id,JSON.stringify([{blob:file.id,kind:"image",resultId:result.id,workspaceId:project.id,
      hash:createHash("sha256").update(data).digest("hex")}]));
  }
  const profile=profiles[0]!;
  const model=vi.spyOn(host.runtime,"replyOnly").mockImplementation(async()=>{
    if (reason==="changed") profile.model="new-model";
    return JSON.stringify({action:"check",items:[{criterion:"按钮",images:reason==="ambiguous"?[1]:[],observed:false,detail:"无法确认"}]});
  });
  change({action:"rule",authorize:true,rule:{trigger:"screen",screenModel:true,mode:"execute",enabled:true,instruction:"核对"}});
  if (reason==="unavailable") profile.hidden=true;
  await host.checks.scan(task.id);
  await host.checks.scan(task.id);
  expect(model).toHaveBeenCalledTimes(reason==="changed"||reason==="ambiguous"?1:0);
  expect(board().events[0]?.mode).toBe("remind");
  expect(board().events[0]?.dispatch).toBeUndefined();
  expect(store.listTasks()).toHaveLength(1);
});

it("caches a clean screen review across scans and restarts, and rechecks changed evidence",async()=>{
  const {host,task,store,board,change}=checkFixture();
  const model=vi.spyOn(host.runtime,"replyOnly").mockResolvedValue('{"action":"none"}');
  change({action:"rule",rule:{trigger:"screen",screenModel:true,mode:"analyze",enabled:true}});
  await host.checks.scan(task.id);
  expect(board().events).toHaveLength(0);
  const reloaded=new BotChecks(host);
  reloaded.recover();
  try {
    await reloaded.scan(task.id);
    expect(model).toHaveBeenCalledTimes(1);
    store.updateTask(task.id,{description:"这版不动界面，仅更新服务。"});
    await reloaded.scan(task.id);
    expect(model).toHaveBeenCalledTimes(2);
    expect(model.mock.calls.at(-1)![0].text).toContain("这版不动界面");
    expect(board().events).toHaveLength(0);
  } finally { reloaded.shutdown(); }
});

it.each(["legacy","unavailable","uncertain","invalid","invented"])("never starts work on a %s screenshot review",async reason=>{
  const {host,task,store,board,change}=checkFixture();
  const model=vi.spyOn(host.runtime,"replyOnly");
  if (reason==="unavailable") model.mockRejectedValue(new Error("provider stopped"));
  else model.mockResolvedValue(reason==="invalid" ? "not json" : reason==="invented" ?
    '{"action":"check","items":[{"criterion":"界面","images":[2],"observed":true,"detail":"看到了"}]}' :
    '{"action":"uncertain","detail":"无法确认是否要求截图"}');
  change({action:"rule",authorize:true,rule:{trigger:"screen",screenModel:reason!=="legacy",mode:"execute",instruction:"补上截图",enabled:true}});
  await host.checks.scan(task.id);
  expect(board().events[0]).toMatchObject({mode:"remind",lines:[{state:"未验证"}]});
  expect(board().events[0]?.proposal).toBeUndefined();
  expect(board().events[0]?.dispatch).toBeUndefined();
  expect(store.listTasks()).toHaveLength(1);
  expect(model).toHaveBeenCalledTimes(reason==="legacy"?0:1);
});

it("rechecks the rule, original request and screenshot before accepting a model report",async()=>{
  const {host,task,store,board,change}=checkFixture();
  const rule={trigger:"screen",screenModel:true,mode:"execute",instruction:"补上截图",enabled:true};
  change({action:"rule",authorize:true,rule});
  const changed='{"action":"check","items":[{"criterion":"图","images":[],"observed":false,"detail":"未提供"}]}';
  const model=vi.spyOn(host.runtime,"replyOnly").mockImplementationOnce(async()=>{
    store.updateTask(task.id,{description:"现在先收档，不补图。"});
    return changed;
  }).mockImplementationOnce(async input=>{
    change({action:"rule",rule:{...rule,enabled:false}});
    expect(input.signal.aborted).toBe(true);
    return changed;
  });
  await host.checks.scan(task.id);
  expect(board().events).toHaveLength(0);
  await host.checks.scan(task.id);
  expect(model).toHaveBeenCalledTimes(2);
  expect(board().events).toHaveLength(0);
  expect(store.listTasks()).toHaveLength(1);
});

it("distinguishes a repeated step from unrelated errors and reports the affected patch and owner", async () => {
  const { host } = checkFixture();
  const failed = (id: string, summary: string) => ({ id, type: "tool" as const, name: "shell", summary, status: "failed" as const,
    sessionId: "s", seq: 1, createdAt: "2026-12-21", detail: "错误 " + id });
  const first = failed("a", "build"), last = failed("b", "build");
  const repeated = (items: Parameters<typeof stepsOf>[0]) => failureSignal(host, stepsOf(items), () => {});
  expect(await repeated([first, failed("other", "test")])).toBeUndefined();
  expect((await repeated([first, last]))?.lines.map(l => l.detail).join()).toMatch(/错误 a.*错误 b/);
  expect(await repeated([first, last, { ...last, status: "completed" }])).toBeUndefined();
  const piece = { path: "x.ts", line: 7, patch: "-a\n+b", sources: ["a", "b"].map(taskId => ({ taskId, title: taskId, sessionId: "s", itemId: "tool" })) };
  const result = await parallelSignal(host, "a", { unchanged: true, branch: "main", root: ".", head: "abc", parts: [{ ...piece, status: "record" }, { ...piece, status: "overlap" }] }, () => {});
  expect(result?.related?.map(t => t.taskId)).toEqual(["a", "b"]);
  expect(result?.lines[0]?.detail).toContain("+b");
});

it("does not let restoring a project roster resurrect a revoked execution, even in the same turn", async () => {
  const { bot, host, store, project, work, task, formal, submit } = fixture();
  formal();
  const other = host.bots.save({ name: "另一位助理", purpose: "独立检查", profileId: bot.profileId, enabled: true, workspaceId: project.id, memory: "" });
  work.follow(bot.id, { taskId: task.id, when: "accepted", afterAcceptance: "更新验收记录" });
  host.projects.updateWorkspace(project.id, { allowedBotIds: [other.id] });
  host.projects.updateWorkspace(project.id, { allowedBotIds: [] });
  host.bots.currentWorkAccepted = () => true;
  submit("accepted"); await Promise.resolve();
  expect(store.listTasks()).toHaveLength(1);
  expect(work.board(bot.id).cards[0]?.follow?.report).toContain("未启动");
});

it("stops a deferred action if the bot loses its scope while paused and requires a new grant after changing defaults", async () => {
  const { bot, host, store, project, work, task, formal, submit } = fixture();
  formal();
  const prefs = { ...DEFAULT_BOT_PREFERENCES, directWork: true, workProjectIds: [project.id] };
  host.bots.save({ changes: { preferences: prefs } }, bot.id);
  work.follow(bot.id, { taskId: task.id, when: "accepted", afterAcceptance: "整理联调报告" });
  host.bots.save({ changes: { enabled: false, preferences: { ...prefs, workProjectIds: [] } } }, bot.id);
  await Promise.resolve();
  expect(work.board(bot.id).unavailable).toMatchObject([{ reason: expect.stringContaining("提醒已失效") }]);
  expect(host.bots.bot(bot.id).preferences?.directWork).toBe(false);
  host.bots.currentWorkAccepted = () => true;
  submit("accepted");
  host.bots.save({ changes: { enabled: true, preferences: { ...prefs, directWork: false, workProjectIds: null } } }, bot.id);
  work.recover();
  await Promise.resolve();
  expect(store.listTasks()).toHaveLength(1);
  expect(work.board(bot.id).cards[0]?.follow?.report).toContain("未启动");
  const invalid = work.board(bot.id).cards[0]?.follow;
  expect(invalid).toMatchObject({ state: "notified", invalid: true });
  expect(invalid).not.toHaveProperty("grant");
  expect(invalid).not.toHaveProperty("baseline");
  expect(invalid).not.toHaveProperty("afterAcceptance");
  host.bots.save({ changes: { preferences: prefs } }, bot.id);
  host.bots.save({ changes: { workspaceId: null } }, bot.id);
  expect(host.bots.bot(bot.id).preferences?.directWork).toBe(false);
});

it("allows a new reminder on a later change and never restarts a canceled one from the same source", async () => {
  const { bot, task, move, work } = fixture();
  const args = { taskId: task.id, when: "change" };
  const first = work.follow(bot.id, args, "one");
  move("review"); await Promise.resolve();
  expect(work.follow(bot.id, args, "one").id).toBe(first.id);
  const second = work.follow(bot.id, args, "two");
  expect(second.id).not.toBe(first.id);
  work.action(bot.id, second.id, "stop");
  expect(() => work.follow(bot.id, args, "two")).toThrow("已停止");
  move("doing"); work.recover(); await Promise.resolve();
  expect(work.updates(bot.id)).toBe(0);
});

it("marks inactive work from the last verifiable update and lets execution take priority over a patrol", async () => {
  const { work, task, bot, host, project, store } = fixture();
  const ago = new Date(Date.now() - 8 * 86_400_000).toISOString();
  store.db.prepare("UPDATE tasks SET updated_at = ? WHERE id = ?").run(ago, task.id);
  work.follow(bot.id, { taskId: task.id, when: "review" });
  expect(work.board(bot.id).cards[0]?.roles).toEqual(["follow"]);
  expect(work.board(bot.id).cards[0]?.inactiveDays).toBeUndefined();
  expect(work.board(bot.id, { taskId: task.id }).cards[0]?.inactiveDays).toBe(8);
  host.collab.addTaskNote(task.id, { text: "已有新进展" });
  expect(work.board(bot.id, { taskId: task.id }).cards[0]?.inactiveDays).toBeUndefined();
  const direct = await work.start(bot.id, { operationId: "active", workspaceId: project.id, title: "验证交付优先级", text: "验证" });
  const chat = store.listSessions({ taskId: direct.taskId })[0]!;
  store.updateSession(chat.id, { status: "running" });
  const run = () => host.bots.dutyJob().run({ kind: "bot", botId: bot.id, prompt: "核对项目进展" },
    { itemId: "inspect", startedAt: new Date().toISOString(), endedAt: null, ok: null, summary: "" }, new AbortController().signal);
  expect(await run()).toMatchObject({ skipped: true, summary: expect.stringContaining("交办") });
  host.bots.save({ changes: { preferences: { ...DEFAULT_BOT_PREFERENCES, autonomousWork: false } } }, bot.id);
  expect(await run()).toMatchObject({ skipped: true, summary: "自主工作已关闭。" });
  expect(store.listSessions()).toHaveLength(1);
});

it("reports interruptions and keeps the link to the same task after a successful retry", async () => {
  const { work, store, host, bot, project } = fixture();
  const { taskId } = await work.start(bot.id, { operationId: "abort", workspaceId: project.id, title: "整理发布流程", text: "整理" });
  const session = store.listSessions({ taskId })[0]!;
  host.publish({ type: "session.upserted", session: store.updateSession(session.id, { status: "interrupted" }) });
  await Promise.resolve();
  expect(work.board(bot.id).cards[0]?.follow?.report).toContain("已中断");
  host.publish({ type: "session.upserted", session: store.updateSession(session.id, { status: "running" }) });
  await Promise.resolve();
  expect(work.updates(bot.id)).toBe(0);
  expect(work.board(bot.id).cards[0]?.follow).toMatchObject({ taskId, state: "watching" });
});

// 2026-12-20, task 01.1: the complete commission survives a failed start and a database reload, and a retry
// delivers it once on the same card.
it("keeps a 2409-character commission with its image across a failed start, a reload and a retry on the same card", async () => {
  const f = fixture();
  const { store, bot, host, project, work } = f;
  const image = host.attachments.save(Buffer.from("89504e470d0a1a0a", "hex"), { name: "界面截图.png", mime: "image/png" });
  const long = "核对库存页面的筛选、分页和导出。".repeat(151).slice(0, 2409);
  expect(long).toHaveLength(2409);
  const spy = vi.spyOn(host.runtime, "startSession").mockRejectedValueOnce(new Error("模拟启动失败"));
  const req = { workspaceId: project.id, operationId: "op-reload", title: "库存页核对", text: long, attachments: [image.id] };
  const receipt = await work.start(bot.id, req);
  expect(receipt).toMatchObject({ repeated: false, startupFailed: true, state: "failed" });
  const taskId = receipt.taskId;
  // The complete commission is kept, and the task description stays within its own limit.
  const saved = JSON.parse(store.getKv("bots.work:" + bot.id)!.value) as { starts: { text: string; attachments?: string[] }[] };
  expect(saved.starts[0]).toMatchObject({ text: long, attachments: [image.id] });
  expect(store.getTask(taskId)!.description?.length ?? 0).toBeLessThanOrEqual(2000);
  expect(store.listSessions({ taskId })).toHaveLength(0);
  // A repeated click with the same operation id reports the real state instead of filing again.
  expect(await work.start(bot.id, req)).toMatchObject({ repeated: true, state: "failed" });
  expect(store.listTasks().filter(t => t.title === "库存页核对")).toHaveLength(1);
  // Reload the database like a Host restart: a fresh Store connection over the same file.
  const { root, profiles } = f;
  // Model the restart with a new transport. Sharing one server sends every notification to both runtimes.
  const servers = new FakeServers(profiles);
  const store2 = new Store(join(root, "studio.db"));
  const host2 = new HostService(store2, new CodexRuntime({ store: store2, servers, profiles }), profiles, { commonDir: join(root, "common") });
  dispose.unshift(async () => { host2.duty.stop(); await servers.close(); store2.close(); });
  const work2 = host2.bots.work;
  work2.recover();
  expect(work2.board(bot.id).cards.find(c => c.taskId === taskId)).toMatchObject({ commission: { state: "failed", imageCount: 1 } });
  const resume = vi.spyOn(host2.bots, "resumeCommissionedWork");
  const [retry, other] = await Promise.all([work2.retry(bot.id, { taskId }), work2.retry(bot.id, { taskId })]);
  expect(resume).toHaveBeenCalledTimes(1);
  expect(other.taskId).toBe(taskId);
  expect(retry.taskId).toBe(taskId);
  expect(["delivered", "started"]).toContain(retry.state);
  expect(store2.listTasks().filter(t => t.title === "库存页核对")).toHaveLength(1);
  const sessions = store2.listSessions({ taskId });
  expect(sessions).toHaveLength(1);
  await expect.poll(() => store2.hasWorkInput(sessions[0]!.id)).toBe(true);
  const input = store2.findItems(sessions[0]!.id, "user", {})[0]!;
  if (input.type !== "user") throw new Error("未收到委托");
  expect(input.text).toBe(long);
  expect(store2.listItems(sessions[0]!.id).filter(i => i.type === "user")).toEqual([input]);
  expect(input.images?.map(i => i.id)).toEqual([image.id]);
  expect(store2.getKv("bots.work:" + bot.id)?.value).toContain(`"deliveredAt"`);
  expect(spy).toHaveBeenCalledTimes(1);
});

it("preserves an unconfirmed first input on both the initial response and repeat", async () => {
  const { bot, store, host, project, work } = fixture();
  const start = host.tasks.startSession.bind(host.tasks);
  vi.spyOn(host.tasks, "startSession").mockImplementationOnce(async (...args) => {
    const session = await start(...args);
    store.db.prepare("DELETE FROM items WHERE session_id = ?").run(session.id);
    store.updateSession(session.id, {status:"running"});
    return session;
  });
  const req = { workspaceId:project.id, operationId:"uncertain", title:"核对回执", text:"原始委托" };
  const first = await work.start(bot.id,req);
  expect(first).toMatchObject({repeated:false,state:"unknown",status:expect.stringContaining("暂不补发")});
  expect(await work.start(bot.id,req)).toMatchObject({repeated:true,taskId:first.taskId,state:"unknown"});
  expect(host.tasks.startSession).toHaveBeenCalledTimes(1);
});

it("does not resend after a lost receipt and never files two cards for concurrent requests", async () => {
  const { bot, store, project, work } = fixture();
  const req = { workspaceId: project.id, operationId: "once", title: "原卡送达", text: "完整要求" };
  const one = await work.start(bot.id, req);
  const session = store.listSessions({ taskId: one.taskId })[0]!;
  store.appendItem({ id: "confirmed-input", sessionId: session.id, type: "user", createdAt: session.createdAt, text: "完整要求" });
  const inputCount = store.listItems(session.id).filter(i => i.type === "user").length;
  const again = await work.start(bot.id, req);
  // Delivered is the default success shape: older callers keep seeing exactly { taskId, repeated: true }.
  expect(again).toEqual({ taskId: one.taskId, repeated: true });
  expect(store.listSessions({ taskId: one.taskId })).toHaveLength(1);
  expect(store.listItems(session.id).filter(i => i.type === "user")).toHaveLength(inputCount);
  const results = await Promise.allSettled([
    work.start(bot.id, { workspaceId: project.id, operationId: "c1", title: "并发卡", text: "同一要求" }),
    work.start(bot.id, { workspaceId: project.id, operationId: "c2", title: "并发卡", text: "同一要求" }),
  ]);
  expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
  expect(store.listTasks().filter(t => t.title === "并发卡")).toHaveLength(1);
});

it("reports an uncertain state instead of resending while a session runs without confirmed input", async () => {
  const { bot, store, project, work } = fixture();
  const { taskId } = await work.start(bot.id, { workspaceId: project.id, operationId: "unc", title: "结果不明", text: "要求" });
  const session = store.listSessions({ taskId })[0]!;
  store.db.prepare("DELETE FROM items WHERE session_id = ?").run(session.id);
  store.updateSession(session.id, { status: "running" });
  expect(await work.retry(bot.id, { taskId })).toMatchObject({ taskId, state: "unknown" });
  expect(store.db.prepare("SELECT COUNT(*) AS n FROM items WHERE session_id = ?").get(session.id)?.n).toBe(0);
});

it("refuses to resume after a revocation, a move, an archive or a missing attachment", async () => {
  const { bot, store, host, project, work, root } = fixture();
  const image = host.attachments.save(Buffer.from("89504e470d0a1a0a", "hex"), { name: "s.png", mime: "image/png" });
  const spy = vi.spyOn(host.runtime, "startSession").mockRejectedValueOnce(new Error("模拟启动失败"));
  const { taskId } = await work.start(bot.id, { workspaceId: project.id, operationId: "guard", title: "保护卡", text: "要求", attachments: [image.id] });
  expect(work.original(bot.id, taskId)).toEqual({ text: "要求", attachments: [image.id] });
  expect(JSON.stringify(work.board(bot.id))).not.toContain(image.id);
  setWorkspaceAllowedBots(store, project.id, ["other"]);
  expect(() => work.original(bot.id, taskId)).toThrow("工作范围");
  await expect(work.retry(bot.id, { taskId })).rejects.toThrow("工作范围");
  setWorkspaceAllowedBots(store, project.id, []);
  store.updateTask(taskId, { archivedAt: new Date().toISOString() });
  await expect(work.retry(bot.id, { taskId })).rejects.toThrow("归档");
  store.updateTask(taskId, { archivedAt: null });
  const elsewhere = join(root, "elsewhere");
  mkdirSync(elsewhere);
  const other = host.projects.addWorkspace({ path: elsewhere, name: "别处" });
  store.updateTask(taskId, { workspaceId: other.id });
  await expect(work.retry(bot.id, { taskId })).rejects.toThrow("移出");
  store.updateTask(taskId, { workspaceId: project.id });
  host.attachments.remove(image.id);
  await expect(work.retry(bot.id, { taskId })).rejects.toThrow("图片已不存在");
  expect(spy).toHaveBeenCalledTimes(1);
  expect(work.original(bot.id, taskId).missingImages).toEqual([0]);
  const replacement = host.attachments.save(Buffer.from("89504e470d0a1a0a", "hex"), { name: "s.png", mime: "image/png" });
  await expect(work.retry(bot.id, { taskId, replacements: [replacement.id], expected: [] })).rejects.toThrow("图片已变化");
  expect(await work.retry(bot.id, { taskId, replacements: [replacement.id], expected: [image.id] })).toMatchObject({ state: "delivered" });
  expect(work.original(bot.id, taskId).attachments).toEqual([replacement.id]);
});

it("rejects removed, unrelated and archived topic targets before filing a card", async () => {
  const { store, bot, project, work, root } = fixture();
  const other = store.addWorkspace({ name: "服务端", path: join(root, "server") });
  const topic = store.createTopic({ title: "联调", workspaceIds: [other.id] });
  const request = { workspaceId: project.id, topicId: topic.id, title: "核对客户端", operationId: "choose", text: "客户端", linkedProject: true };
  await expect(work.start(bot.id, request)).rejects.toThrow("专题关联");
  store.updateTopic(topic.id, { workspaceIds: [] });
  await expect(work.start(bot.id, request)).rejects.toThrow("专题关联");
  store.updateTopic(topic.id, { archivedAt: new Date().toISOString() });
  await expect(work.start(bot.id, request)).rejects.toThrow("归档");
  expect(store.listTasks().some(t => t.topicId === topic.id)).toBe(false);
  store.updateTopic(topic.id, { archivedAt: null, workspaceIds: [other.id, project.id] });
  const receipt = await work.start(bot.id, request);
  expect(store.getTask(receipt.taskId)).toMatchObject({ topicId: topic.id, workspaceId: project.id });
});

it("never resends when the first input is queued, missing after receipt or unrelated", async () => {
  const { store, bot, project, work } = fixture();
  const { taskId } = await work.start(bot.id, { workspaceId: project.id, operationId: "delivery", title: "核对首条输入", text: "委托原文" });
  const session = store.listSessions({ taskId })[0]!;
  store.updateSession(session.id, { status: "idle" });
  for (const delivery of ["held", "waiting", undefined] as const) {
    store.db.prepare("DELETE FROM items WHERE session_id = ?").run(session.id);
    store.appendItem({ type: "user", id: "unrelated", sessionId: session.id, text: delivery ? "委托原文" : "另一条输入", createdAt: session.createdAt, delivery });
    expect(await work.retry(bot.id, { taskId })).toMatchObject({ state: "unknown" });
    expect(store.listSessions({ taskId })).toHaveLength(1);
    expect(store.listItems(session.id)).toHaveLength(1);
  }
});

it("keeps legacy commission records readable and refuses to resend them blindly", async () => {
  const { bot, store, project, work } = fixture();
  const task = store.createTask({ workspaceId: project.id, title: "旧委托", column: "doing" });
  store.setKv(BOT_COMMISSION_PREFIX + task.id, "1");
  const legacy = { follows: [], starts: [{ taskId: task.id, workspaceId: project.id, operationId: "legacy", autonomous: false, fingerprint: "legacy-fp" }] };
  store.setKv("bots.work:" + bot.id, JSON.stringify(legacy));
  work.recover();
  expect(work.board(bot.id).cards.find(c => c.taskId === task.id)?.commission).toMatchObject({ state: "carded" });
  await expect(work.retry(bot.id, { taskId: task.id })).rejects.toThrow("完整保存");
  expect(store.listSessions({ taskId: task.id })).toHaveLength(0);
});
