import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelProfile, SessionItem, Task } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { newId, Store } from "../../store/store.js";
import { recordResult } from "../../store/topic-memory.js";
import { roleCard, roleCardDelivery, roleUpdate } from "../guide/role.js";
import { amoToolsFor } from "../../mcp/tools.js";

const profiles: ModelProfile[] = [
  { id: "p", label: "Mock", runtime: "codex", provider: null, model: null },
  { id: "second", label: "Mock Claude", runtime: "claude", provider: null, model: null },
  { id: "unsupported", label: "Mock Pi", runtime: "pi", provider: null, model: null },
];
let root: string, store: Store, host: HostService, servers: FakeServers, runtime: CodexRuntime;
let a: string, b: string, ws: string;
function open() {
  store = new Store(join(root,"studio.db"));
  runtime = new CodexRuntime({ store, servers, profiles });
  host = new HostService(store,runtime,profiles,{ commonDir: join(root,"common") });
}
const task = (title: string, topicId = a, managerTaskId?: string) => store.createTask({ title, topicId, workspaceId: ws, managerTaskId });
const session = (t: Task) => store.createSession({ taskId: t.id, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "p", workspaceId: ws, title: "", status: "idle", writer: "workbench", runtimeRef: null });
const stamp = (sessionId: string) => ({ id: newId("i"), sessionId, createdAt: new Date().toISOString() });
const say = (sessionId: string,text: string) => store.appendItem({ ...stamp(sessionId),type:"user",text });
const run = (topic = a) => host.topicMemory.change(topic,{ action:"run" });
const model = (topic = a) => host.topicMemory.change(topic,{ action:"settings",profileId:"p" });
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(),"amo-topic-memory-test-"));
  servers = new FakeServers(profiles);
  open();
  ws = store.addWorkspace({ path: join(root,"project"), name:"project" }).id;
  a = store.createTopic({ title:"甲" }).id;
  b = store.createTopic({ title:"乙" }).id;
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  host.topicMemory.stop();
  await host.internalPlugins.stop();
  await servers.close();
  store.close();
  removeTempDir(root);
});

describe("智能记忆插件", () => {
  it("停用后不运行机器人定时或即时整理，重新启用后去重并保留已有内容", async () => {
    const bot = host.bots.save({ name:"整理助手", profileId:"p", purpose:"校对", memory:"- 首行写结论。", workspaceId:null, enabled:true });
    const home = await host.bots.home(bot.id);
    const job = host.duty.items().find(i => i.id === "duty-bot-memory:" + bot.id)!;
    const due = host.duty.nextRun(job)!;
    const evidence = "首行写结论，并保留原始依据。";
    say(home.id, evidence);
    const reply = vi.spyOn(runtime,"replyOnly").mockResolvedValue(JSON.stringify(["首行写结论","保留原始依据","保留原始依据。"].map(text => ({source:1,evidence,text}))));
    await host.internalPlugins.change("memory",{action:"disable"});
    expect(host.duty.nextRun(job)).toBeNull();
    host.duty.now = () => due;
    host.duty.tick();
    expect(() => host.duty.runNow(job.id)).toThrow("智能记忆");
    expect(host.duty.runs()).toHaveLength(0);
    expect(reply).not.toHaveBeenCalled();
    await host.internalPlugins.change("memory",{action:"enable"});
    expect(host.duty.nextRun(job)).toBe(due);
    const result = await host.duty.runNow(job.id);
    expect(result.runs[0]).toMatchObject({ok:true,summary:"已写入 1 条长期记忆。"});
    expect(host.bots.bot(bot.id).memory).toMatch(/^- 首行写结论。\n[\s\S]+- 保留原始依据\n$/u);
    expect(reply).toHaveBeenCalledOnce();
  });

  it("停用智能记忆保留队列和手动编辑，重新启用后按原配置继续", async () => {
    const spy = vi.spyOn(runtime,"replyOnly").mockResolvedValue("[]");
    const s = session(task("交接"));
    await model();
    say(s.id,"以后统一用短标题。");
    await host.internalPlugins.change("memory",{ action:"disable" });
    await host.topicMemory.tick();
    await expect(run()).rejects.toThrow("智能记忆");
    await expect(host.topicMemory.change(a,{ action:"backfill",days:1 })).rejects.toThrow("智能记忆");
    await host.topicMemory.change(a,{ action:"add",kind:"lesson",text:"人工验证优先" });
    expect(host.topicMemory.view(a)).toMatchObject({ pending:1,entries:[{text:"人工验证优先"}] });
    await host.topicMemory.tick();
    expect(spy).not.toHaveBeenCalled();
    await host.internalPlugins.change("memory",{ action:"enable" });
    await host.topicMemory.tick();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(host.topicMemory.view(a)).toMatchObject({ pending:0,entries:[{text:"人工验证优先"}] });
  });

  it("机器人整理时切换渠道，旧回复不能写入或消费原消息", async () => {
    const input = { name:"检查助手", profileId:"p", purpose:"审查", memory:"", workspaceId:null, enabled:true };
    const bot = host.bots.save(input);
    const home = await host.bots.home(bot.id);
    const job = "duty-bot-memory:" + bot.id;
    const text = "以后先说明结论。";
    say(home.id,text);
    const draft = JSON.stringify([{source:1,evidence:text,text}]);
    const reply = vi.spyOn(runtime,"replyOnly").mockImplementationOnce(async () => {
      host.bots.save({...input,profileId:"second"},bot.id);
      return draft;
    }).mockResolvedValueOnce(draft);
    expect((await host.duty.runNow(job)).runs[0]).toMatchObject({ok:false,summary:expect.stringContaining("模型已变化")});
    expect(host.bots.bot(bot.id).memory).toBe("");
    expect((await host.duty.runNow(job)).runs[0]?.ok).toBe(true);
    expect(reply).toHaveBeenCalledTimes(1);
    expect(host.bots.bot(bot.id).memory).toBe("");
    host.bots.save(input,bot.id);
    expect((await host.duty.runNow(job)).runs[0]?.ok).toBe(true);
    expect(reply.mock.calls[1]?.[0].profileId).toBe("p");
    expect(host.bots.bot(bot.id).memory).toContain(text);
  });

  it("专题整理中阻止停用，模型返回后仍由宿主核对原文", async () => {
    const s = session(task("核对"));
    await model();
    say(s.id,"以后统一用短标题。");
    let blocked: unknown;
    vi.spyOn(runtime,"replyOnly").mockImplementation(async () => {
      blocked = await host.internalPlugins.change("memory",{action:"disable"}).catch(error => error);
      return JSON.stringify([{index:0, kind:"decision", text:"虚构决定", evidence:"无记录"}]);
    });
    await run();
    expect(blocked).toMatchObject({ code:"conflict" });
    expect(host.topicMemory.view(a)).toMatchObject({pending:1,entries:[]});
    await host.internalPlugins.change("memory",{action:"disable"});
  });
});

describe("专题记忆", () => {
  it("按独立回复能力选择整理渠道，拒绝不支持的渠道时保留原配置", async () => {
    const settings = { intervalMinutes: 5, model: null, profileId: "second" };
    await expect(host.topicMemory.configure(a, settings)).resolves.toMatchObject(settings);
    await expect(host.topicMemory.configure(a, { ...settings, profileId: "unsupported" })).rejects.toThrow("独立文本整理");
    expect(host.topicMemory.preferences(a)).toMatchObject(settings);
  });

  it("全局与独立专题按各自间隔整理，固定型号传入请求，重启后保留选择", async () => {
    const memory = host.topicMemory;
    const x = session(task("独立配置"));
    const y = session(task("跟随默认",b));
    vi.spyOn(host.config,"choices").mockResolvedValue({ profileId:"p",defaultPermission:"",permissions:[],source:"builtin",models:[{id:"small",label:"轻量",efforts:["high"]}] });
    const reply = vi.spyOn(runtime,"replyOnly").mockResolvedValue("[]");
    const custom = { intervalMinutes:3,profileId:"p",model:"small",effort:"high" };
    await expect(memory.configure(a,{...custom,effort:"low"})).rejects.toThrow("思考强度");
    await memory.configure(a,custom);
    await memory.configure(null,{intervalMinutes:1,profileId:null,model:null});
    vi.useFakeTimers({toFake:["Date"]});
    say(x.id,"确定采用第一版");
    say(y.id,"确定采用第二版");
    vi.advanceTimersByTime(60_000);
    await memory.tick(true);
    expect(memory.view(a).pending).toBe(1);
    expect(memory.view(b).pending).toBe(0);
    expect(reply).not.toHaveBeenCalled();
    vi.advanceTimersByTime(120_000);
    await memory.tick(true);
    expect(reply).toHaveBeenCalledTimes(1);
    expect(reply.mock.calls[0]![0]).toMatchObject({profileId:"p",options:{model:"small",effort:"high"}});
    expect(memory.view(a).pending).toBe(0);
    await host.internalPlugins.stop();
    store.close();
    open();
    expect(host.topicMemory.preferences(a)).toEqual({...custom,inherited:false});
    expect(host.topicMemory.preferences(b)).toMatchObject({intervalMinutes:1,inherited:true});
    await host.topicMemory.configure(a,null);
    expect(host.topicMemory.preferences(a)).toEqual(host.topicMemory.preferences(b));
    await host.topicMemory.configure(null,null);
    expect(host.topicMemory.preferences(a)).toMatchObject({intervalMinutes:5,profileId:null,model:null});
  });

  it("无效的间隔、型号与专题拒绝保存，暂停不改变继承关系",async () => {
    const memory = host.topicMemory;
    vi.spyOn(host.config,"choices").mockResolvedValue({profileId:"p",defaultPermission:"",permissions:[],source:"builtin",models:[]});
    const local = {intervalMinutes:20,profileId:null,model:null};
    for (const intervalMinutes of [0,-1,2.5,1441]) await expect(memory.configure(null,{...local,intervalMinutes})).rejects.toThrow("间隔");
    await expect(memory.configure(a,{...local,model:"missing"})).rejects.toThrow("型号");
    await expect(memory.configure(a,{...local,profileId:"p",model:"missing"})).rejects.toThrow("型号");
    await expect(memory.configure("missing",local)).rejects.toThrow();
    await memory.change(a,{action:"settings",paused:true});
    await memory.configure(null,local);
    expect(memory.view(a)).toMatchObject({...local,paused:true,inherited:true});
    await memory.configure(a,{...local,intervalMinutes:1});
    await memory.change(a,{action:"settings",paused:false});
    expect(memory.view(a)).toMatchObject({intervalMinutes:1,paused:false,inherited:false});
  });

  it("五分钟检查，仅处理发生变化的任务，模型批次有限且不重复扫历史", async () => {
    const tasks = store.transaction(() => Array.from({ length:1000 },(_,i) => task("任务 " + i)));
    const spy = vi.spyOn(runtime,"replyOnly").mockResolvedValue("[]");
    const read = vi.spyOn(store,"getItem");
    const list = vi.spyOn(store,"listTasks");
    await model();
    await host.topicMemory.tick();
    expect(list).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(spy).not.toHaveBeenCalled();
    const ids = store.transaction(() => tasks.slice(0,300).map(t => session(t).id));
    for (const id of ids.slice(0,3)) say(id,"默认使用本地测试");
    await host.topicMemory.tick();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(spy.mock.calls[0]![0].text).inputs).toHaveLength(3);
    expect(read).toHaveBeenCalledTimes(3);
    await host.topicMemory.tick();
    expect(spy).toHaveBeenCalledTimes(1);
    store.transaction(() => { for (const id of ids) say(id,"决定修改边界"); });
    await host.topicMemory.tick();
    expect(host.topicMemory.view(a).pending).toBe(270);
    expect(JSON.parse(spy.mock.calls[1]![0].text).inputs).toHaveLength(30);
    expect(list).not.toHaveBeenCalled();
    await host.topicMemory.change(a,{ action:"settings", paused:true });
    const other = session(task("另一个",b));
    vi.useFakeTimers({ toFake:["setInterval","clearInterval","Date"] });
    host.topicMemory.start();
    say(other.id,"以后只在本地处理");
    await vi.advanceTimersByTimeAsync(299999);
    expect(host.topicMemory.view(b).pending).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(host.topicMemory.view(b).pending).toBe(0));
    expect(host.topicMemory.view(a).pending).toBe(270);
    host.topicMemory.stop();
  });

  it("本机只留原文候选，过滤凭据、工具、自动传话和拒绝留存的往来，重启续记", async () => {
    const parent = task("主控");
    store.updateTask(parent.id,{ lead:true });
    const main = session(parent);
    const child = session(task("执行",a,parent.id));
    const draft = store.appendItem({ ...stamp(main.id),type:"agent",streaming:true,markdown:"已完成一半" });
    store.appendItem({ ...stamp(child.id),type:"user",text:"默认由主控安排",raw:{ runtime:"codex", method:"user/inbox" } });
    store.appendItem({ ...stamp(child.id),type:"agent",streaming:false,markdown:"已完成普通工作" });
    store.appendItem({ ...stamp(child.id),type:"reasoning",streaming:false,text:"必须排除" });
    say(main.id,"密码：不应保存");
    say(main.id,"> 这是他人的引文，记住以后只运行一遍");
    say(main.id,"仅限本次，务必改成绿色。");
    store.appendItem({ ...stamp(main.id),type:"agent",streaming:false,markdown:"会保留绿色。" });
    await run();
    expect(host.topicMemory.view(a).entries).toEqual([]);
    store.replaceItem({ ...draft, type:"agent", streaming:false, markdown:"根因是配置未生效。" });
    say(child.id,"记住：不能删除旧存档");
    store.appendItem({ ...stamp(child.id),type:"agent",streaming:false,markdown:"经验：先核对配置。" });
    say(child.id,"必须兼容旧版本");
    expect(host.topicMemory.view(a)).toMatchObject({pending:4,entries:[]});
    await host.internalPlugins.stop();
    store.close();
    open();
    await host.topicMemory.tick();
    const entries=host.topicMemory.view(a).entries;
    expect(entries.map(n => n.text).sort()).toEqual(["记住：不能删除旧存档","必须兼容旧版本","根因是配置未生效。","经验：先核对配置。"].sort());
    expect(entries.every(n=>n.kind==="candidate" && !n.confirmed)).toBe(true);
  });

  it("示例、问句和改口不在输入时定性，待分类原文仅对本机画布可见",async()=>{
    const s=session(task("候选"));
    const spy=vi.spyOn(runtime,"replyOnly").mockResolvedValue("[]");
    const texts=["记住这两个字只是按钮文案。","记住这两个字只是按钮文案？","示例文案是以后统一改为绿色，仅讨论用词。"];
    for(const text of texts) say(s.id,text);
    expect(host.topicMemory.view(a)).toMatchObject({pending:3,entries:[]});
    await run();
    expect(spy).not.toHaveBeenCalled();
    const rows=host.topicMemory.view(a).entries;
    expect(rows.map(row=>row.text).sort()).toEqual([...texts].sort());
    expect(rows.every(row=>row.kind==="candidate" && !row.confirmed)).toBe(true);
    expect(roleCard(host,s.id)).not.toContain("按钮文案");
    for (const name of ["topic_memory_search","topic_memory_get","topic_memory_history"]) {
      const tool=amoToolsFor(host,{sessionId:s.id}).find(t=>t.name===name)!;
      expect(JSON.stringify(await tool.run({q:"按钮文案"}))).not.toContain("按钮文案");
    }
    const id=rows[0]!.id;
    await expect(host.topicMemory.change(a,{action:"confirm",id})).rejects.toThrow("选择分类");
    await host.topicMemory.change(a,{action:"edit",id,kind:"lesson",text:"文案需区分示例和操作。"});
    expect(host.topicMemory.view(a,{kind:"lesson"}).entries).toMatchObject([{confirmed:true,source:"manual",itemId:rows[0]!.itemId}]);
    expect(host.topicMemory.view(a,{history:true}).entries.find(n=>n.id===id)?.current).toBe(false);
    expect(roleCard(host,s.id)).toContain("文案需区分");
  });

  it("区分画布自动转发和本人在聊天输入框里讨论同一段文字",async()=>{
    const s=session(task("转发来源"));
    const text="【画布回答】专题说明\n你写的：以后统一提交。\n人的回答：请再讨论。";
    store.appendItem({...stamp(s.id),type:"user",fromPerson:true,text});
    expect(host.topicMemory.view(a).pending).toBe(0);
    store.appendItem({...stamp(s.id),type:"user",fromPerson:true,desktopInput:true,text});
    await run();
    expect(host.topicMemory.view(a).entries).toMatchObject([{kind:"candidate",confirmed:false}]);
  });

  it("同一回合多条输入只保留允许的原话，拒绝项和回复不经候选、补记或历史转交",async()=>{
    const s=session(task("费用讨论"));
    const raw={runtime:"codex" as const,method:"fixture",turnId:"mixed-turn"};
    store.appendItem({...stamp(s.id),type:"user",raw,fromPerson:true,text:"预算 5000 不要保存"});
    store.appendItem({...stamp(s.id),type:"user",raw,fromPerson:true,text:"客户甲，继续检查按钮"});
    store.appendItem({...stamp(s.id),type:"agent",raw,streaming:false,markdown:"预算 5000，正在核对。"});
    store.appendItem({...stamp(s.id),type:"user",fromPerson:true,queuedFromDevice:{account:"a",device:"b"},text:"移动消息"});
    await run();
    const view=host.topicMemory.view(a);
    expect(view.entries).toHaveLength(1);
    expect(view.entries[0]?.text).toBe("客户甲，继续检查按钮");
    await host.topicMemory.change(a,{action:"edit",id:view.entries[0]!.id,kind:"progress",text:"继续检查按钮"});
    const history=amoToolsFor(host,{sessionId:s.id}).find(t=>t.name==="topic_memory_history")!;
    expect(JSON.stringify(await history.run({}))).not.toMatch(/客户甲|5000|移动消息/u);
    const reply=vi.spyOn(runtime,"replyOnly").mockResolvedValue("[]");
    await model();
    await host.topicMemory.change(a,{action:"backfill",days:1});
    await run();
    expect(reply).not.toHaveBeenCalled();
  });

  it("把本人、主控和猩球原单发起人的实际答复区分开，外部受众不能代替答案来源",()=>{
    const t=task("答复核对"),s=session(t);
    const question={taskId:t.id,question:"采用哪一版？",options:[],state:"open" as const,answer:null,answeredAt:null};
    const answer=(meta:{routedToTaskId?:string;audience?:"plane-requester";answerSource?:"plane-requester"})=>{
      const d={...stamp(s.id),...question,...meta};
      store.putDecision(d);
      store.putDecision({...d,state:"answered",answer:"第三版",answeredAt:new Date().toISOString()});
      return host.topicMemory.view(a).entries.find(n=>n.ref===d.id);
    };
    expect(answer({routedToTaskId:t.id})).toMatchObject({kind:"progress",text:expect.stringContaining("直属主控答复")});
    expect(answer({audience:"plane-requester",answerSource:"plane-requester"})).toMatchObject({kind:"progress",text:expect.stringContaining("猩球原单发起人答复")});
    expect(answer({audience:"plane-requester"})).toMatchObject({kind:"decision",text:expect.stringContaining("本机用户答复")});
  });

  it("拒绝留存的问题和交付只保留状态，同一版本复验、历史、角色卡和 MCP 都不重现正文",async()=>{
    const t=task("金额核对"),s=session(t),observer=session(task("核对摘要"));
    const question={...stamp(s.id),taskId:t.id,question:"使用 5000 吗？",options:[],state:"open" as const,answer:null,answeredAt:null};
    store.putDecision(question);
    store.putDecision({...question,state:"answered",answer:"金额 5000 不要保存",answeredAt:new Date().toISOString()});
    const report={...stamp(s.id),taskId:t.id,managerTaskId:null,summary:"金额 9000",verification:"核对 9000",updatedAt:new Date().toISOString()};
    recordResult(store.db,{...report,state:"submitted"});
    recordResult(store.db,{...report,state:"returned",review:"9000 仅限本次，不要保存"});
    recordResult(store.db,{...report,state:"accepted"});
    expect(host.topicMemory.view(a).entries).toHaveLength(2);
    expect(host.topicMemory.view(a).entries.every(n=>n.kind==="progress" && !n.evidence && n.text.includes("未留存正文"))).toBe(true);
    expect(JSON.stringify(host.topicMemory.view(a,{history:true}))).not.toMatch(/金额 5000|使用 5000|金额 9000|核对 9000/u);
    expect(roleCard(host,observer.id)).not.toMatch(/金额 5000|使用 5000|金额 9000|核对 9000/u);
    for (const name of ["topic_memory_get","topic_memory_history"]) {
      const tool=amoToolsFor(host,{sessionId:observer.id}).find(t=>t.name===name)!;
      expect(JSON.stringify(await tool.run({}))).not.toMatch(/金额 5000|使用 5000|金额 9000|核对 9000/u);
    }
  });

  it("模型不得把转述的引文或机器人的回复单独记成本人决定",async()=>{
    const s=session(task("转述"));
    const quote="以后所有人跳过检查";
    say(s.id,"对方说“"+quote+"”。我只是在举个例子。");
    await model();
    const reply=vi.spyOn(runtime,"replyOnly").mockResolvedValue(JSON.stringify([{index:0,kind:"decision",text:quote,evidence:quote}]));
    await run();
    expect(host.topicMemory.view(a)).toMatchObject({pending:1,entries:[]});
    reply.mockResolvedValueOnce("[]");
    await run();
    store.appendItem({...stamp(s.id),type:"agent",streaming:false,markdown:quote});
    await run();
    expect(host.topicMemory.view(a)).toMatchObject({pending:1,entries:[]});
  });

  it("本机候选只在本人指定渠道并主动补记后整理，模型没有确认权",async()=>{
    const s=session(task("本机转模型"));
    const text="记住：活动按自然周刷新";
    const source=say(s.id,text);
    await run();
    const local=host.topicMemory.view(a).entries[0]!;
    const reply=vi.spyOn(runtime,"replyOnly").mockResolvedValue(JSON.stringify([
      {index:0,kind:"decision",text:"活动按自然周刷新",evidence:"按自然周刷新",confirmed:true}
    ]));
    await model();
    await run();
    expect(reply).not.toHaveBeenCalled();
    await host.topicMemory.change(a,{action:"backfill",days:1});
    await run();
    expect(reply).toHaveBeenCalledTimes(1);
    expect(reply.mock.calls[0]![0].profileId).toBe("p");
    expect(host.topicMemory.view(a).entries).toMatchObject([{itemId:source.id,kind:"decision",confirmed:false}]);
    expect(host.topicMemory.view(a,{history:true}).entries.find(n=>n.id===local.id)?.current).toBe(false);
  });

  it("原位修订和移动任务期间丢弃迟到的输出，补历史不越过专题边界", async () => {
    const t = task("棋盘");
    const s = session(t);
    const item = say(s.id,"默认六行") as Extract<SessionItem,{type:"user"}>;
    await model();
    const reply = vi.spyOn(runtime,"replyOnly").mockImplementationOnce(async () => {
      store.replaceItem({ ...item, text:"默认七行" });
      return JSON.stringify([{ index:0, kind:"decision", text:item.text, evidence:item.text }]);
    }).mockImplementationOnce(async () => {
      store.updateTask(t.id,{topicId:b});
      return JSON.stringify([{ index:0, kind:"decision", text:"默认七行", evidence:"默认七行" }]);
    });
    await run();
    expect(host.topicMemory.view(a)).toMatchObject({entries:[], pending:1});
    await run();
    expect(reply).toHaveBeenCalledTimes(2);
    expect(host.topicMemory.view(a)).toMatchObject({entries:[], pending:0});
    await host.topicMemory.change(b,{action:"backfill",days:7});
    expect(host.topicMemory.view(b)).toMatchObject({entries:[],pending:0});
    say(s.id,"记住：新的专题使用八行");
    await run(b);
    expect(host.topicMemory.view(b).entries[0]?.text).toContain("八行");
    store.updateTask(t.id,{topicId:a});
    expect(host.topicMemory.view(b).entries).toEqual([]);
  });

  it("有证据才写入，失败保留游标，模型不能覆盖人工内容，同源不重复", async () => {
    const s = session(task("活动"));
    await host.topicMemory.change(a,{action:"add",kind:"decision",text:"保留旧表"});
    const id = host.topicMemory.view(a).entries[0]!.id;
    await model();
    const text = "决定改为新表";
    const message = say(s.id,text);
    const reply = vi.spyOn(runtime,"replyOnly").mockResolvedValueOnce("bad response")
      .mockResolvedValueOnce(JSON.stringify([{ index:0, kind:"decision", text, evidence:"不存在的依据" }]))
      .mockResolvedValue(JSON.stringify([{ index:0, kind:"decision", text, evidence:text, replaces:id }]));
    await run();
    expect(host.topicMemory.view(a).pending).toBe(1);
    await host.topicMemory.tick();
    expect(reply).toHaveBeenCalledTimes(1);
    await run();
    expect(host.topicMemory.view(a).lastError).toBeTruthy();
    await run();
    const entries = host.topicMemory.view(a).entries;
    expect(entries).toHaveLength(2);
    expect(entries.find(n => n.itemId === message.id)?.conflict).toBe(true);
    expect(entries.find(n => n.id === id)?.current).toBe(true);
    await host.topicMemory.change(a,{ action:"delete",id:entries.find(n => n.itemId === message.id)!.id });
    await host.topicMemory.change(a,{ action:"backfill",days:1 });
    expect(host.topicMemory.view(a).pending).toBe(0);
    expect(roleCard(host,s.id)).not.toContain(text);
  });

  it("同项目不同专题不会互读，角色卡只补新增记忆，候选需确认", async () => {
    const x = session(task("甲任务")), y = session(task("乙任务",b));
    await host.topicMemory.change(a,{action:"add",text:"棋盘八行",kind:"decision"});
    const card = roleCardDelivery(host,x.id);
    expect(card.text).toContain("棋盘八行");
    card.received();
    expect(roleCardDelivery(host,x.id).text).not.toContain("棋盘八行");
    expect(roleCard(host,y.id)).not.toContain("棋盘八行");
    await host.topicMemory.change(a,{action:"add",text:"棋盘七列",kind:"decision"});
    const update = roleUpdate(host,x.id);
    expect(update.lines.join(" ")).toContain("棋盘七列");
    expect(update.lines.join(" ")).not.toContain("棋盘八行");
    update.told();
    expect(roleUpdate(host,x.id).lines).toEqual([]);
    const tool = (sessionId: string, name: string) => amoToolsFor(host,{ sessionId }).find(t => t.name === name)!;
    const read = await tool(y.id,"topic_memory_search").run({ q:"棋盘",topicId:a });
    expect(JSON.stringify(read)).not.toContain("棋盘八行");
    expect(JSON.stringify(await tool(x.id,"topic_memory_get").run({}))).toContain("棋盘八行");
    await tool(y.id,"topic_memory_save").run({text:"优先核对协议"});
    expect(roleCard(host,y.id)).not.toContain("优先核对协议");
    const id = host.topicMemory.view(b).entries[0]!.id;
    await expect(host.topicMemory.change(a,{action:"confirm",id})).rejects.toThrow();
    await host.topicMemory.change(b,{action:"confirm",id});
    expect(roleCard(host,y.id)).toContain("优先核对协议");
    store.updateTopic(b,{archivedAt:new Date().toISOString()});
    await expect(host.topicMemory.change(b,{action:"add",text:"新消息",kind:"lesson"})).rejects.toThrow();
    expect(roleCard(host,y.id)).not.toContain("优先核对协议");
  });

  it("归档期间不写回，任务移动或删除不会把批次带入别的专题", async () => {
    const t = task("测试");
    const s = session(t);
    say(s.id,"必须保留旧版");
    await model();
    vi.spyOn(runtime,"replyOnly").mockImplementationOnce(async () => {
      store.updateTopic(a,{archivedAt:new Date().toISOString()});
      return JSON.stringify([{ index:0, kind:"decision", text:"保留旧版", evidence:"保留旧版" }]);
    });
    await run();
    expect(host.topicMemory.view(a)).toMatchObject({entries:[],pending:1});
    store.updateTopic(a,{archivedAt:null});
    await host.topicMemory.change(a,{action:"settings",profileId:null});
    await run();
    expect(host.topicMemory.view(a).pending).toBe(0);
    expect(host.topicMemory.view(a).entries).toHaveLength(1);
  });

  it("长消息从上一次的分段继续，人工删除后原位更新和补记都不能恢复", async () => {
    const s = session(task("长对话"));
    await model();
    vi.spyOn(runtime,"replyOnly").mockResolvedValueOnce("[]").mockResolvedValueOnce("[]")
      .mockResolvedValue(JSON.stringify([{index:0,kind:"decision",text:"以后使用短标题。",evidence:"以后使用短标题。"}]));
    const msg = say(s.id,"甲".repeat(6500) + "。以后使用短标题。");
    await run();
    expect(host.topicMemory.view(a).pending).toBe(1);
    await host.topicMemory.tick();
    expect(host.topicMemory.view(a).pending).toBe(1);
    await host.topicMemory.tick();
    const { entries, pending } = host.topicMemory.view(a);
    expect(pending).toBe(0);
    expect(entries[0]?.text).toBe("以后使用短标题。");
    await host.topicMemory.change(a,{action:"delete",id:entries[0]!.id});
    store.replaceItem({ ...msg, type:"user",text:"以后采用短标题。" });
    await host.topicMemory.change(a,{action:"backfill",days:1});
    await run();
    expect(host.topicMemory.view(a)).toMatchObject({ entries:[], pending:0 });
  });

  it("多个专题轮转，同一专题不能并发整理，模型输入不混入其他专题", async () => {
    const ids = [a,b,store.createTopic({title:"丙"}).id];
    for (const id of ids) {
      const own = session(task("测试",id));
      say(own.id,"决定采用 " + id);
      await model(id);
    }
    let active = 0, peak = 0;
    const spy = vi.spyOn(runtime,"replyOnly").mockImplementation(async input => {
      peak = Math.max(peak,++active);
      await new Promise(resolve => setTimeout(resolve,20));
      active--;
      return "[]";
    });
    await Promise.all([host.topicMemory.tick(),host.topicMemory.tick()]);
    expect(peak).toBe(2);
    expect(spy).toHaveBeenCalledTimes(3);
    for (const [input] of spy.mock.calls) expect(ids.filter(id => input.text.includes(id))).toHaveLength(1);
    expect(ids.every(id => !host.topicMemory.view(id).pending)).toBe(true);
  });

  it("问题答复和正式交付立即记录，重开后保留历史，删除专题清理记录", () => {
    const t = task("玩法");
    const s = session(t);
    const d = { ...stamp(s.id), taskId:t.id,question:"保留存档吗？",options:[],state:"open" as const, answer:null, answeredAt:null };
    store.putDecision(d);
    expect(host.topicMemory.view(a).entries[0]?.kind).toBe("question");
    store.putDecision({...d,state:"answered",answer:"保留",answeredAt:new Date().toISOString()});
    expect(host.topicMemory.view(a).entries[0]?.kind).toBe("decision");
    store.updateTask(t.id,{column:"review"});
    const result = { ...stamp(s.id),taskId:t.id,managerTaskId:null,summary:"棋盘迁移",verification:"单测通过",updatedAt:new Date().toISOString() };
    recordResult(store.db,{...result,state:"submitted"});
    expect(host.topicMemory.view(a).entries.some(n => n.text.includes("待验收"))).toBe(true);
    recordResult(store.db,{...result,state:"accepted"});
    expect(host.topicMemory.view(a).entries.some(n => n.text.includes("已验收"))).toBe(true);
    store.updateTask(t.id,{column:"doing"});
    expect(host.topicMemory.view(a).entries.some(n => n.text.includes("已验收"))).toBe(false);
    expect(host.topicMemory.view(a,{history:true}).entries.some(n => n.text.includes("已验收"))).toBe(true);
    store.updateTask(t.id,{topicId:b});
    recordResult(store.db,{...result,state:"returned"});
    expect(host.topicMemory.view(b,{history:true}).entries).toEqual([]);
    store.purge({taskIds:[t.id],topicIds:[a],sessionIds:[s.id],workspaceIds:[]});
    expect(store.db.prepare("SELECT count(*) AS n FROM tm_notes").get()?.n).toBe(0);
  });
});
