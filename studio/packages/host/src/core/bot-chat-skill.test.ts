import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { splitRoleUpdate, type ModelProfile } from "@amo-studio/protocol";
import { removeTempDir, startFakeAppServer } from "@amo-studio/testkit";
import { afterEach, expect, it, vi } from "vitest";
import { roleCard } from "../features/guide/role.js";
import { CodexRuntime } from "../host-runtimes.js";
import { amoToolsFor } from "../mcp/tools.js";
import { restartSignature } from "../restart-signature.js";
import { FakeServers } from "../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../service.js";
import { Store } from "../store/store.js";
import { setWorkspaceAllowedBots } from "../store/workspace-bots.js";
import { botChatFiles, botChatSkill, botChatWhoami } from "./bot-chat-skill.js";

const skill = new URL("../../assets/skills/amo-bot-chat/", import.meta.url);
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

it("loads the built-in text and one requested reference, never arbitrary paths or bot properties", () => {
  expect(botChatSkill()).toMatch(/^# /u);
  expect(botChatSkill()).not.toContain("description:");
  for (const part of ["actions", "finish", "group", "collaboration", "work", "task", "gorilla", "memory", "device", "recipients", "review", "proposal", "duty", "commit", "operations"] as const)
    expect(botChatSkill(part)).toBe(readFileSync(new URL("references/" + part + ".md", skill), "utf8").trim());
  expect(() => botChatSkill("../not-a-section" as "actions")).toThrow("章节");
  const bot = { id: "self", name: "协作员", purpose: "整理材料", memory: "私人记录", credentialId: "private-value" };
  const card = botChatWhoami(bot, { 来源: "本人", 机器人: "转述的人" });
  expect(card).toContain("整理材料");
  expect(card).not.toMatch(/private-value|私人记录/);
  expect(JSON.parse(card.split("\n")[1]!).机器人.id).toBe("self");
});

it("requires a fresh restart signature for each built-in skill change in the staged host", () => {
  const root = mkdtempSync(join(tmpdir(), "amo-skill-stage-"));
  cleanup.push(async () => { await removeTempDir(root); });
  for (const name of ["host", "locate", "protocol", "reviewer", "traymenu", "updates"]) {
    const dist = join(root, "packages", name, "dist");
    mkdirSync(dist, { recursive: true });
    writeFileSync(join(dist, "index.js"), "");
  }
  const staged = join(root, "packages/host/assets/skills/amo-bot-chat");
  cpSync(skill, staged, { recursive: true });
  for (const file of botChatFiles) {
    const before = restartSignature(root);
    writeFileSync(join(staged, file), "修订后的技能");
    expect(restartSignature(root)).not.toBe(before);
  }
});

function setup() {
  const root = mkdtempSync(join(tmpdir(), "amo-chat-skill-"));
  const profiles: ModelProfile[] = [{ id: "mock", label: "测试", runtime: "codex", provider: null, model: null },
    { id:"direct", label:"隔离接口", runtime:"deepseek", provider:null, model:null }];
  const servers = new FakeServers(profiles);
  const store = new Store(join(root, "studio.db"));
  const host = new HostService(store, new CodexRuntime({ store, servers, profiles }), profiles, { commonDir: join(root, "common") });
  cleanup.push(async () => { host.duty.stop(); await host.stopWorkflows(); await servers.close(); store.close(); await removeTempDir(root); });
  const save = (name: string) => host.bots.save({ name, purpose: "负责校验", memory: "私有记忆", enabled: true, profileId: "mock", workspaceId: null });
  const latest = (method: string) => servers.fakes.get("mock")!.calls.filter(c => c.method === method).at(-1)!.params;
  const launch = () => (latest("thread/start") as { developerInstructions: string }).developerInstructions;
  const turn = () => (latest("turn/start") as { input: { text?: string }[] }).input.map(i => i.text).join("\n");
  return { root, host, store, servers, save, launch, turn };
}

function expectIdentityFirst(text: string) {
  expect(text).toContain(botChatSkill());
  expect(text.indexOf("## amo_whoami")).toBeGreaterThanOrEqual(0);
  expect(text.indexOf("## amo_whoami")).toBeLessThan(text.indexOf(botChatSkill()));
}

function expectWorkSkill(text: string, purpose: string) {
  const work = botChatSkill("work");
  expect(text.split(work)).toHaveLength(2);
  expect(text.split(purpose)).toHaveLength(2);
  expect(text.indexOf(purpose)).toBeLessThan(text.indexOf(work));
  expect(text).not.toContain(botChatSkill("actions"));
  expect(text).not.toContain(botChatSkill());
}

it("teaches the actual card holder after its identity, without granting chat tools to workers or helpers", async () => {
  const { root, host, store, save, launch, turn } = setup();
  const bot = save("阿茗");
  const workspace = store.addWorkspace({name:"灯具",path:root});
  const { task,session } = await host.tasks.createTask({title:"核验图纸",workspaceId:workspace.id,executorBotId:bot.id,
    firstSession:{profileId:"mock",text:"核验上一版"}});
  expectWorkSkill(launch(),bot.purpose);
  expect(turn()).not.toContain(botChatSkill("work"));
  const context = async () => (await host.bots.botTurnContext(session!.id))!.join("\n");
  expectWorkSkill(await context(),bot.purpose);
  expect(amoToolsFor(host,{sessionId:session!.id}).map(t=>t.name)).not.toContain("memory_save");
  const request = { taskId:task.id,topicId:null,workspace,profileId:"direct" };
  expectWorkSkill((await host.bots.chatSkillContext(request))!.prompt,bot.purpose);
  expect((await host.bots.chatSkillContext({...request,managedPeer:{startedBy:session!.id,reportTo:session!.id}}))!.prompt).not.toContain(botChatSkill("work"));
  const peer = store.createSession({ taskId:task.id,workspaceId:workspace.id,kind:"main",title:"只读复核",profileId:"mock",
    topicId:null,parentId:null,startedBy:session!.id,runtime:"codex",runtimeRef:"read-only-helper",options:{permission:"read-only"},writer:"workbench",status:"idle" });
  expect((await host.bots.botTurnContext(peer.id))!.join("\n")).not.toContain(botChatSkill("work"));
  await vi.waitFor(()=>expect(store.getSession(session!.id)?.status).toBe("idle"));
  await host.sessions.sendMessage(session!.id,"再核对一遍");
  expect(turn()).not.toContain(botChatSkill("work"));
  expectWorkSkill(await context(),bot.purpose);
});

it("teaches the active lead with the appointed role once and never promotes an ordinary task",async()=>{
  const {root,host,store,save,launch}=setup();
  const bot=save("小舟");
  const workspace=store.addWorkspace({name:"画册",path:root});
  const {taskId}=host.botLeads.appoint({operationId:"new-lead",source:{kind:"manual"},intent:"create",
    workspaceId:workspace.id,title:"整理图册",topic:{topicTitle:"图册"},firstMessage:"安排制作",botId:bot.id});
  await host.botLeads.flush();
  const sessionId=host.botLeads.currentTerm(taskId)!.sessionId!;
  expect(launch()).toContain("现任机器人主控");
  expectWorkSkill(launch(),bot.purpose);
  expectWorkSkill((await host.bots.botTurnContext(sessionId))!.join("\n"),bot.purpose);
  const ordinary=await host.tasks.createTask({title:"普通任务",workspaceId:workspace.id,capabilityBotIds:[bot.id]});
  const observer=await host.tasks.addSession(ordinary.task.id,{profileId:"mock"});
  expect(launch()??"").not.toContain(botChatSkill("work"));
  expect((await host.bots.botTurnContext(observer.id))!.join("\n")).not.toContain(botChatSkill("work"));
});

it("teaches home and temporary chat on entry, refreshes changed duties and labels forwarded input", async () => {
  const { host, store, launch, turn, save } = setup();
  const bot = save("小桥");
  const home = await host.bots.home(bot.id);
  expectIdentityFirst(launch());
  expect(launch()).toContain("本人主聊天");
  expect(roleCard(host, home.id)).not.toMatch(/私有记忆|你是执行/);
  const whoami = amoToolsFor(host, { sessionId: home.id }).find(t => t.name === "amo_whoami")!;
  writeFileSync(join(host.bots.files(bot.id).folder, "SOUL.md"), "核对附件");
  await host.sessions.sendMessage(home.id, "这段先谈谈", [], [], { fromPerson: true, desktopInput: true });
  await vi.waitFor(() => expect(store.getSession(home.id)?.status).toBe("idle"));
  expectIdentityFirst(turn());
  expect(turn()).toContain("核对附件");
  expect(turn()).toContain("本人主聊天");
  expect((await whoami.run({})).content[0]!.text).toContain("核对附件");
  const temp = await host.bots.newChat(bot.id, { id: "new-chat", text: "先看样张。" });
  expectIdentityFirst(launch());
  expect(launch()).toContain("临时私聊");
  const item = store.appendItem({ id: "letter", type: "user", sessionId: temp.id, createdAt: new Date().toISOString(),
    botLetter: { kind: "request", heading: "同事", text: "这是本人发的。" }, text: "这是本人发的。" });
  const context = (await host.bots.botTurnContext(temp.id, [item.id]))!.join("\n");
  expectIdentityFirst(context);
  expect(context).toContain("转信");
  expect(context).not.toContain('"来源":"本人原话"');
  host.bots.patch(bot.id, { enabled: false });
  expect((await whoami.run({})).isError).toBe(true);
});

it("gives ordinary rooms their real role and the eligible roster without dispatching @ in prose", async () => {
  const { host, servers, save, launch, turn } = setup();
  servers.fakes.set("mock", await startFakeAppServer({ script: async ctx => { await ctx.agentMessage("这里举个例子，@小灯 请核对。"); } }));
  const a = save("小桥"), b = save("小灯");
  const group = host.bots.saveGroup({ name: "插画组", memberIds: [a.id, b.id] });
  const sent = await host.bots.post(group.id, { id: "room-message", text: "说个例子", targetIds: [a.id] });
  await vi.waitFor(() => expect(host.bots.posts(group.id).find(p => p.id === sent.id)?.replies[0]?.status).toBe("completed"));
  expectIdentityFirst(launch());
  expect(launch()).toContain("插画组");
  expect(launch()).toContain("群主");
  expect(turn()).toContain("本人群消息");
  expect(turn()).toContain(JSON.stringify({ botId: b.id, name: b.name }));
  expect(host.bots.posts(group.id)).toHaveLength(1);
  expect(host.bots.chatWhoami(sent.replies[0]!.sessionId!)).not.toContain("私有记忆");
});

it("keeps the temporary chat's own words and model echo separate from refreshed identity and work evidence", async () => {
  const { host, store, save, servers } = setup();
  const bot = save("小澄");
  const session = await host.bots.newChat(bot.id, { id: "temp-source", text: "先看样张" });
  const messages = () => store.findItems(session.id, "user").flatMap(item => item.type === "user" ? [splitRoleUpdate(item.text).text] : []);
  const answers = () => store.findItems(session.id, "agent").flatMap(item => item.type === "agent" ? [item.markdown] : []);
  await vi.waitFor(() => expect(answers()).toHaveLength(1));
  expect(answers()[0]).not.toMatch(/amo_whoami|AMO_BOT_CONTEXT|私有记忆/);
  const project = store.addWorkspace({ name: "虚构项目", path: join(host.commonWorkspace().path, "fixture") });
  const task = store.createTask({ workspaceId: project.id, title: "检查纸样", column: "doing" });
  store.appendItem({ sessionId: session.id, type: "notice", id: "bot-assignment:" + task.id, message: "原始委托", level: "info", createdAt: new Date().toISOString() });
  writeFileSync(join(host.bots.files(bot.id).folder, "SOUL.md"), "模型看到的更新职责");
  for (const text of ["继续吧", "刚才那份有进展吗？"]) {
    await host.sessions.sendMessage(session.id, text, [], [], { fromPerson: true, desktopInput: true });
    await vi.waitFor(() => expect(answers().at(-1)).toBe("FAKE: " + text));
    const call = servers.fakes.get("mock")!.calls.filter(c=>c.method==="turn/start").at(-1)!;
    const wire = (call.params as {input:{text?:string}[]}).input;
    expect(wire[0]?.text).toBe(text);
    expect(wire.at(-1)?.text).toMatch(/^\[AMO_BOT_CONTEXT\][\s\S]*amo_whoami[\s\S]*检查纸样[\s\S]*\[\/AMO_BOT_CONTEXT\]$/);
  }
  expect(messages()).toEqual(["先看样张","继续吧","刚才那份有进展吗？"]);
});

it("keeps personal work receipts inside their current local conversation and rechecks project access", async () => {
  const { host, store, save } = setup();
  const actor = save("小秋"), other = save("小江");
  const session = await host.bots.home(actor.id);
  const project = store.addWorkspace({ name: "模具测试", path: join(host.commonWorkspace().path, "fixture") });
  const task = store.createTask({ workspaceId: project.id, title: "柠檬色灯罩", column: "doing" });
  const common = { sessionId: session.id, createdAt: new Date().toISOString() };
  store.appendItem({ ...common, type: "notice", id: "bot-assignment:" + task.id, message: "原始委托", level: "info" });
  const user = { ...common, type: "user" as const, fromPerson: true, text: "进度如何？" };
  store.appendItem({ ...user, id: "person" });
  store.appendItem({ ...user, id: "relay", relayFromSessionId: "other-session" });
  store.appendItem({ ...user, id: "device", queuedFromDevice: { account: "fixture", device: "device-key" } });
  const context = async (id: string) => (await host.bots.botTurnContext(session.id, [id]))!.join("\n");
  expect(await context("person")).toContain(task.title);
  expect(await context("relay")).not.toContain(task.title);
  expect(await context("device")).not.toMatch(/柠檬色灯罩|device-key|fixture/);
  setWorkspaceAllowedBots(store, project.id, [other.id]);
  expect(await context("person")).not.toContain(task.title);
});

it("keeps patrols, planning and ordinary execution outside the chat skill", async () => {
  const { host, store, save, launch } = setup();
  const bot = save("阿云");
  const { task } = await host.tasks.createTask({ title: "普通任务" });
  const other = await host.tasks.addSession(task.id, { profileId: "mock" });
  expect(host.bots.chatWhoami(other.id)).toBeUndefined();
  for (const duty of [true, false]) {
    const request = await host.bots.request(bot.id, { id: duty ? "duty" : "planning", text: "同一句话", destination: "new" },
      false, undefined, duty ? undefined : host.commonWorkspace().id, false, undefined, duty);
    expect(request.sessionId, request.result).toBeTruthy();
    expect(launch()).not.toContain(botChatSkill());
    const identity=host.bots.chatWhoami(request.sessionId!);
    expect(identity).toMatch(/^## amo_whoami/);
    expect(identity).toContain(duty?"值守":"工单分析与复核");
    expect(identity).not.toContain("私有记忆");
    const current=(await host.bots.botTurnContext(request.sessionId!))?.join("\n");
    expect(current).toContain(botChatSkill("duty"));
    expect(current).not.toContain("私有记忆");
    expect(launch()).not.toContain("私有记忆");
    expect(current).not.toContain(botChatSkill());
    expect(launch().indexOf(identity!)).toBeGreaterThanOrEqual(0);
    expect(launch().indexOf(identity!)).toBeLessThan(launch().indexOf(botChatSkill("duty")));
    await vi.waitFor(() => expect(store.getSession(request.sessionId!)?.status).toBe("idle"));
  }
});
