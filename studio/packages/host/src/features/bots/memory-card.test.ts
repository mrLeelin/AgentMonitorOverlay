import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { composeHandoffContext, planeTicketChatId, type ModelProfile } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { afterEach, expect, it, vi } from "vitest";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { botInstructions, cardMemory, runtimeTaskExecutor, saveTaskExecutor, selectAdditionalMemory, selectProjectNote, taskExecutor, withProjectNote } from "../botdata/data.js";
import { rankMemory } from "../botdata/memory-rank.js";
import { memoryEvidence } from "./memory.js";
import { directQuery } from "./recent.js";

const input = { name: "审查员", purpose: "核对项目", profileId: "mock", workspaceId: null, enabled: true };
const history = Array.from({ length: 300 }, (_, index) => `- 既往安排第 ${index} 条`).join("\n");
const memory = "优先中文答复\n## 自动整理 · 2026-12-01\n- 冷启动保留首播帧耗时。\n- 设备统一使用 Pixel8。\n" +
  history + "\n- 优先中文答复。\n- 最新决定\n## 本人指定 · 2026-12-30\n- 保留验收记录";

it("keeps short Markdown and prefers authored settings over recent repeated automatic entries", () => {
  const short = "## 自己写的\r\n\r\n1. 简明\r\n2. 用中文";
  expect(cardMemory(short)).toBe(short);
  expect(selectAdditionalMemory(short, "简明")).toBe("");
  expect(selectProjectNote(short)).toBe(short);
  const stable = cardMemory(memory);
  expect(stable.length).toBeLessThanOrEqual(300);
  expect(stable.startsWith("优先中文答复\n")).toBe(true);
  expect(stable.match(/优先中文答复/gu)).toHaveLength(1);
  expect(stable).not.toContain("最新决定");
  expect(stable).toContain("保留验收记录");
  expect(stable).not.toContain("冷启动");
  expect(stable).not.toContain("Pixel8");
});

it("retrieves only relevant omitted lines without resending the stable card", () => {
  const extra = selectAdditionalMemory(memory, "冷启动首播帧、验收记录、pixel8");
  expect(extra).toContain("冷启动保留首播帧耗时");
  expect(extra).toContain("Pixel8");
  expect(extra).not.toMatch(/保留验收记录|既往安排|优先中文答复/u);
  expect(extra.length).toBeLessThanOrEqual(500);
  expect(selectAdditionalMemory(memory, "素描")).toBe("");
  expect(selectAdditionalMemory(memory, "  ")).toBe("");
  const query = "既往安排第";
  expect(cardMemory(memory, query)).toBe(cardMemory(memory) + "\n" + selectAdditionalMemory(memory, query));
  expect(cardMemory(memory, query).length).toBeLessThanOrEqual(800);
  expect(botInstructions({ ...input, memory }, "冷启动")).toContain("首播帧");
});

it("bounds an unbroken paragraph without splitting surrogate pairs and can find late evidence", () => {
  const text = "简".repeat(7) + "🍃".repeat(4100) + "实机录屏必须留档。";
  const selected = cardMemory(text, "实机录屏");
  expect(selected.length).toBeLessThanOrEqual(800);
  expect(selected).toContain("实机录屏必须留档");
  expect(selected).not.toMatch(/[\uD800-\uDFFF]/u);
  expect(selectProjectNote(text).length).toBeLessThanOrEqual(300);
});

it("does not fill the core with transient history even when the whole file fits",()=>{
  const archive = "## 自动整理 · 2026-10-01\n- 迎宾页已切换到月桂色。\n- 默认使用中文。";
  expect(cardMemory(archive)).not.toContain("月桂");
  expect(cardMemory(archive)).not.toContain("默认使用中文");
  expect(cardMemory(archive+"\n## 常驻约定 · 2026-10-01\n- 月桂色背景搭配白字。")).toContain("月桂色背景搭配白字。");
  expect(selectAdditionalMemory(archive,"迎宾页配色")).toContain("月桂");
  const rules = Array.from({length:500},(_,i)=>"手写条目第"+i+"项").join("\n") + "\n## 本人指定 · 2026-12-12\n- 先核对源码。";
  expect(cardMemory(rules).length).toBeLessThanOrEqual(300);
  expect(cardMemory(rules)).toContain("先核对源码");
});

it("uses source sections, not words, to choose durable entries and limits an opt-out to its own message",()=>{
  const lines="## 自动整理 · 2026-10-01\n- 示例里必须写深蓝\n- 颜色改用深蓝";
  expect(cardMemory(lines)).toBe("");
  expect(cardMemory(lines.replace("自动整理","常驻约定"))).toContain("颜色改用深蓝");
  expect(memoryEvidence("这次只用深蓝，不要保存。","只用深蓝")).toBe(false);
  expect(memoryEvidence("以下不要保存，密码：测试占位\n以后汇报使用中文","以后汇报使用中文")).toBe(false);
  expect(memoryEvidence("他说‘请记住这条约定’。","请记住这条约定")).toBe(false);
  expect(memoryEvidence("请记住按钮名是‘不要保存’。","请记住按钮名")).toBe(true);
  expect(memoryEvidence("以后统一用深蓝。","以后统一用深蓝")).toBe(true);
});

it("never imports team-ticket, device, scheduled or injected handoff text into a personal memory batch",async()=>{
  const {store,host,runtime,bot,home}=await setup();
  const session=(id:string)=>store.createSession({id,taskId:home.taskId,topicId:null,parentId:null,kind:"main",runtime:"codex",profileId:home.profileId,
    workspaceId:home.workspaceId,title:"隔离模拟",status:"idle",writer:"workbench",runtimeRef:null});
  const createdAt=new Date().toISOString();
  const add=(sessionId:string,id:string,text:string)=>store.appendItem({id,createdAt,sessionId,type:"user",fromPerson:true,text});
  const ticket=session(planeTicketChatId("fixture"));
  add(ticket.id,"ticket-question","工单内的资料");
  const request=(id:string,data:object)=>{
    const chat=session("s-"+id);
    store.db.prepare("INSERT INTO studio_bot_requests(id,bot_id,session_id,data,created_at) VALUES(?,?,?,?,?)")
      .run(id,bot.id,chat.id,JSON.stringify({id,botId:bot.id,destination:"new",...data}),createdAt);
    return chat;
  };
  const duty=request("duty",{duty:true});
  add(duty.id,"duty-text","值守内的资料");
  const mobile=request("phone",{direct:true,directOrigin:"device"});
  // Historical direct chats used bot-chat: and had no queuedFromDevice metadata.
  const first=add(mobile.id,"bot-chat:phone","设备首句的资料");
  expect(directQuery(store,mobile,[first.id])).toBeFalsy();
  const missing=add(mobile.id,"bot-chat:unknown","来源已失效");
  expect(directQuery(store,mobile,[missing.id])).toBeFalsy();
  const desktop=request("desktop",{direct:true,directOrigin:"desktop"});
  const typed=add(desktop.id,"bot-chat:desktop","本人桌面首句");
  expect(directQuery(store,desktop,[typed.id])).toBe("本人桌面首句");
  add(mobile.id,"bot-request:phone","设备传话");
  const local=add(home.id,"fresh",composeHandoffContext("继续核对","历史发言：请记住隐藏内容"));
  expect(directQuery(store,home,[local.id])).toBe("继续核对");
  const model=vi.spyOn(runtime,"replyOnly").mockResolvedValue("[]");
  await host.duty.runNow("duty-bot-memory:"+bot.id);
  expect(model).toHaveBeenCalledTimes(1);
  const chats=JSON.parse(model.mock.calls[0]![0].text).chats as {user:string}[];
  expect(chats.map(row=>row.user).sort()).toEqual(["本人桌面首句","继续核对"].sort());
});

it("ranks rare keywords, normalizes lengths, and never boosts an unrelated record into the results",()=>{
  const doc = (text:string)=>({source:"个人记忆",text});
  const repeated = doc("转场".repeat(100));
  const rare = doc("转场使用霓虹");
  const unrelated = {...doc("采购日历"),importance:0.25,date:new Date().toISOString()};
  const docs = [repeated,doc("转场淡入"),doc("转场淡出"),rare,unrelated];
  const hits = rankMemory(docs,"霓虹转场");
  expect(hits[0]?.doc).toBe(rare);
  expect(hits.some(hit=>hit.doc===unrelated)).toBe(false);
  expect(rankMemory([doc("背景".repeat(80)+"甲板"),doc("甲板")],"甲板")[0]?.doc.text).toBe("甲板");
  expect(rankMemory([doc("调用Ｐｉｘｅｌ８测试")],"pixel8")).toHaveLength(1);
  expect(rankMemory(docs,"请问怎么讨论这个项目")).toEqual([]);
  expect(rankMemory(docs,"场","search")).toHaveLength(4);
  expect(rankMemory(docs,"场")).toHaveLength(0);
  const newer = {...doc("甲板"),date:new Date().toISOString()};
  expect(rankMemory([doc("甲板"),newer],"甲板")[0]?.doc).toBe(newer);
  const authored = {...doc("甲板"),importance:0.25};
  expect(rankMemory([newer,authored],"甲板")[0]?.doc).toBe(authored);
});

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

async function setup() {
  const root = mkdtempSync(join(tmpdir(), "amo-memory-card-"));
  const store = new Store(join(root, "studio.db"));
  const profiles: ModelProfile[] = [{ id: "mock", label: "模拟", runtime: "codex", provider: null, model: null }];
  const servers = new FakeServers(profiles);
  const runtime = new CodexRuntime({ store, servers, profiles });
  const host = new HostService(store, runtime, profiles, { commonDir: join(root, "common") });
  cleanup.push(async () => { await host.stopWorkflows(); await servers.close(); store.close(); await removeTempDir(root); });
  const bot = host.bots.save({ ...input, memory });
  const home = await host.bots.home(bot.id);
  return { store, host, runtime, bot, home, servers };
}

it("keeps the same identity across questions and adds only the requested private memory", async () => {
  const { store, host, home } = await setup();
  const ask = (id: string, text: string) => {
    store.appendItem({ id, sessionId: home.id, type: "user", text, fromPerson: true, createdAt: new Date().toISOString() });
    return host.bots.botTurnContext(home.id, [id]);
  };
  const cold = await ask("cold", "冷启动怎样记录？");
  const device = await ask("device", "设备型号");
  expect(cold?.[0]).toBe(device?.[0]);
  expect(cold?.[0]).not.toMatch(/首播帧|Pixel8/u);
  expect(cold?.join("\n")).toContain("首播帧");
  expect(cold?.join("\n")).not.toContain("Pixel8");
  expect(device?.join("\n")).toContain("Pixel8");
  expect(device?.join("\n")).not.toContain("首播帧");
});

it("sends only the 300-character core and one bounded relevant supplement on the mock wire",async()=>{
  const {host,store,servers,bot,home} = await setup();
  const archive = "答复简洁。\n## 自动整理 · 2026-12-01\n- " + "背景".repeat(15000) + "轨道校准使用紫色标记。\n- 音效采用木琴。";
  host.bots.save({...input,memory:archive},bot.id);
  const fresh = await host.bots.home(bot.id,true,home.id);
  const calls = servers.fakes.get("mock")!.calls;
  const start = calls.filter(c=>c.method==="thread/start").at(-1)!.params as {developerInstructions:string};
  expect(start.developerInstructions).toContain("答复简洁");
  expect(start.developerInstructions).not.toMatch(/紫色标记|背景|木琴/);
  const send = async (text:string)=>{
    const count = store.findItems(fresh.id,"turn").length;
    await host.sessions.sendMessage(fresh.id,text,[],[],{fromPerson:true,desktopInput:true});
    await vi.waitFor(()=>expect(store.findItems(fresh.id,"turn")[count]).toMatchObject({state:"completed"}),{timeout:4000});
    const turn = calls.filter(c=>c.method==="turn/start").at(-1)!.params as {input:{text?:string}[]};
    return turn.input.map(i=>i.text).join("\n");
  };
  const unrelated = await send("今天的日历怎么看？");
  expect(unrelated).not.toMatch(/近期经历|紫色标记|背景|木琴/);
  const recalled = await send("轨道校准用什么颜色？");
  expect(recalled).toContain("紫色标记");
  expect(recalled).not.toMatch(/木琴|答复简洁/);
  expect(recalled.slice(recalled.indexOf("【近期经历】")).length).toBeLessThanOrEqual(550);
  expect(host.bots.bot(bot.id).memory).toBe(archive);
},15_000);

it("bounds the legacy executor prompt and project notes only at dispatch", async () => {
  const { store, host, bot, home } = await setup();
  const task = store.createTask({ workspaceId: home.workspaceId, column: "todo", title: "保持旧卡" });
  const prefix = "你是 旧名。\n\n【职责】\n" + "旧职责".repeat(600) + "\n\n【记忆】\n";
  const prompt = prefix + memory;
  saveTaskExecutor(store, task.id, { ...host.tasks.botExecutor(bot.id), prompt });
  expect(runtimeTaskExecutor(store, task.id)?.prompt).toBe(prefix + cardMemory(memory));
  expect(taskExecutor(store, task.id)?.prompt).toBe(prompt);
  const custom = "自定义职责\n\n【记忆】\n" + memory;
  expect(withProjectNote(store, bot.id, task.workspaceId, custom)).toBe(custom);
  host.bots.saveProjectNote(bot.id, task.workspaceId, { expected: null, text: history });
  const note = selectProjectNote(history);
  expect(note.length).toBeLessThanOrEqual(300);
  expect(note).toContain("既往安排第 299 条");
  const injected = withProjectNote(store, bot.id, task.workspaceId, prompt);
  expect(injected.startsWith(prefix + cardMemory(memory))).toBe(true);
  expect(injected.endsWith(note)).toBe(true);
  expect(host.bots.projectNote(bot.id, task.workspaceId).text).toBe(history);
});

it("limits each organization batch, excludes late opt-outs and checks the entire archive for duplicates", async () => {
  const { store, host, runtime, bot, home } = await setup();
  const createdAt = new Date().toISOString();
  const add = (id: string, text: string) => store.appendItem({ id, sessionId: home.id, type: "user", text, createdAt });
  add("opt-out", "不要入库的内容".repeat(205) + "仅限本次");
  for (let i = 0; i < 7; i++) add("source-" + i, "用简体字" + String(i) + "补".repeat(1_195));
  const run = () => host.duty.runNow("duty-bot-memory:" + bot.id);
  const reply = vi.spyOn(runtime, "replyOnly").mockResolvedValueOnce(JSON.stringify([
    { source: 1, evidence: "用简体字", text: "冷启动保留首播帧耗时。" },
    { source: 1, evidence: "用简体字", text: "答复使用简体字。", resident:true },
  ])).mockResolvedValue("[]");
  expect((await run()).runs[0]).toMatchObject({ ok: true, summary: "已写入 1 条长期记忆。" });
  await run();
  await run();
  expect(reply).toHaveBeenCalledTimes(2);
  const batches = reply.mock.calls.map(([{ text }]) => JSON.parse(text) as { memory: string; chats: {user: string}[] });
  expect(batches.map(batch => batch.chats.length)).toEqual([5, 2]);
  for (const batch of batches) {
    expect(batch.memory.length).toBeLessThanOrEqual(800);
    expect(batch.memory).not.toContain("首播帧");
    expect(batch.chats.map(chat => chat.user).join("").length).toBeLessThanOrEqual(6_000);
  }
  expect(batches.flatMap(batch => batch.chats.map(chat => chat.user.slice(0, 5)))).toEqual(Array.from({ length: 7 }, (_, i) => "用简体字" + i));
  const disk = readFileSync(join(host.bots.files(bot.id).folder, "MEMORY.md"), "utf8");
  expect(disk.startsWith(memory)).toBe(true);
  expect(disk.match(/冷启动保留首播帧耗时/gu)).toHaveLength(1);
  expect(disk).toContain("答复使用简体字。");
  expect(cardMemory(disk)).toContain("答复使用简体字。");
});

it("discards an automatic draft when its source was corrected or opted out during the model call",async()=>{
  const {store,host,runtime,bot,home}=await setup();
  const text="每次汇报都标注交付版本。";
  const initial=store.appendItem({id:"corrected",sessionId:home.id,type:"user",text,createdAt:new Date().toISOString()});
  const reply=vi.spyOn(runtime,"replyOnly").mockImplementation(async()=>{
    store.replaceItem({...initial,type:"user",text:"只在本次说明版本，不要保存。"});
    return JSON.stringify([{source:1,evidence:text,text,resident:true}]);
  });
  const run=()=>host.duty.runNow("duty-bot-memory:"+bot.id);
  expect((await run()).runs[0]).toMatchObject({ok:false,summary:expect.stringContaining("来源消息已变化")});
  expect(host.bots.bot(bot.id).memory).not.toContain(text);
  await run();
  expect(reply).toHaveBeenCalledTimes(1);
});
