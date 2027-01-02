import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { removeTempDir, startMockAnthropic, TINY_PNG_BASE64, type ClaudeMockScript, type ClaudeMockServer } from "@amo-studio/testkit";
import type { ModelProfile, Session } from "@amo-studio/protocol";
import { readExecutionPlan } from "@amo-studio/protocol";
import { Store } from "../../store/store.js";
import { saveExecutionPolicy, saveTaskExecutionSetting } from "../../store/execution-policy.js";
import { amoToolsFor, botInstructions, isBotCaller } from "../../mcp/tools.js";
import { roleCard } from "../../features/guide/role.js";
import { rememberDirectWorktree } from "../../features/checkout/registry.js";
import { json } from "../../mcp/tool-kit.js";
import { HostService } from "../../service.js";
import { DeepSeekRuntime } from "../../host-runtimes.js";
import { deepSeekClient } from "./api.js";
import { visionFiles } from "./vision-files.js";
import { DEEPSEEK_MAX_OUTPUT_DEFAULT, DEEPSEEK_MAX_OUTPUT_KEY } from "./settings.js";
import { writeAutoCompactProfiles } from "../compact.js";
import { directHistory } from "./history-store.js";

const profiles: ModelProfile[] = [{ id: "dsh-deepseek", label: "DeepSeek", runtime: "deepseek", provider: null, model: "deepseek-flash" }];
let root: string, store: Store, runtime: DeepSeekRuntime, mock: ClaudeMockServer;
let workspace: ReturnType<Store["addWorkspace"]>, task: ReturnType<Store["createTask"]>;
let script: ClaudeMockScript;
let deliveryHost: HostService | undefined;
const start = (text = "hello", options = {}) => runtime.startSession({ taskId: task.id, topicId: null, workspace, profileId: profiles[0]!.id, text, options });
const replies = (s: Session) => store.listItems(s.id).filter((i) => i.type === "agent").map((i) => i.type === "agent" ? i.markdown : "");
async function until(check: () => boolean): Promise<void> { const end = Date.now() + 6000; while (!check()) { if (Date.now() > end) throw new Error("API mock did not settle"); await new Promise((r) => setTimeout(r, 10)); } }
const ended = (s: Session) => until(() => ["completed", "error", "idle"].includes(store.getSession(s.id)!.status));

const event = (type: string, body = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...body })}\n\n`;
const opened = event("message_start", { message: { id: "msg_1", type: "message", role: "assistant", model: "deepseek-flash", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } });
const finished = (stopReason: string) => event("message_delta", { delta: { stop_reason: stopReason, stop_sequence: null }, usage: { input_tokens: 15, cache_read_input_tokens: 3, output_tokens: 7, output_tokens_details: { thinking_tokens: 4 } } }) + event("message_stop");
function streamOnce(...chunks: string[]) {
  return vi.spyOn(globalThis, "fetch").mockImplementationOnce(async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } }));
}

// Rebinding a recently closed mock port can make fetch reuse a stale keep-alive socket on Windows.
beforeAll(async () => { mock = await startMockAnthropic({ script: (req) => script(req) }); });
afterAll(async () => { await mock.close(); });
beforeEach(() => {
  mock.requests.length = 0;
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-deepseek-"));
  mkdirSync(join(root, "ws"));
  // The `$` menu reads skills from disk: a temp home keeps the person's own skills out of the test.
  mkdirSync(join(root, "home", ".agents", "skills", "impeccable"), { recursive: true });
  writeFileSync(join(root, "home", ".agents", "skills", "impeccable", "SKILL.md"), "---\nname: impeccable\ndescription: 让界面更讲究\n---\n\n# 正文\n");
  mkdirSync(join(root, "ws", ".agents", "skills", "project-skill"), { recursive: true });
  writeFileSync(join(root, "ws", ".agents", "skills", "project-skill", "SKILL.md"), "---\nname: project-skill\ndescription: 项目里的技能\n---\n");
  store = new Store(":memory:");
  workspace = store.addWorkspace({ name: "direct", path: join(root, "ws") });
  task = store.createTask({ title: "API direct", workspaceId: workspace.id });
  script = (req) => ({ kind: "text", text: `reply ${req.lastUserText}`, thinking: "thinking" });
  deliveryHost = undefined;
  runtime = new DeepSeekRuntime(store, profiles, { credentials: { read: () => "test-key" }, client: (key) => deepSeekClient(key, mock.baseUrl), tools: (sessionId) => deliveryHost ? amoToolsFor(deliveryHost, { sessionId }) : [],
    instructions: (id,tools) => !deliveryHost ? "" : isBotCaller(deliveryHost,{sessionId:id}) ? botInstructions(true,tools) : roleCard(deliveryHost,id),
    skills: { home: join(root, "home"), env: {} } });
});
afterEach(async () => { vi.restoreAllMocks(); await runtime.closeAll(); store.close(); removeTempDir(root); });

function testImage() {
  const path = join(workspace.path, "sample.png"), bytes = Buffer.from(TINY_PNG_BASE64, "base64");
  writeFileSync(path, bytes);
  return { id: "image-1", name: "sample.png", mime: "image/png", size: bytes.length, path, createdAt: new Date().toISOString() };
}

function isolated(text = "可以", signal = new AbortController().signal) {
  return { profileId: profiles[0]!.id, options: {}, cwd: workspace.path, instructions: "本轮角色与聊天规则", text, signal };
}

it("runs one isolated DeepSeek reply using just the selected model, instructions and current image", async () => {
  const s = await start("原聊天不能复用"); await ended(s);
  const items = store.listItems(s.id), history = store.getKv("deepseek:history:" + s.id);
  writeFileSync(join(workspace.path, "AGENTS.md"), "不能引入本地文件");
  store.setKv(DEEPSEEK_MAX_OUTPUT_KEY, "8192");
  const input = isolated("看看这张图片 $project-skill");
  script = () => ({ kind: "text", text: '  {"action":"chat"}  ', thinking: "不能返回思考内容" });
  await expect(runtime.replyOnly({ ...input, options: { effort: "off" }, images: [testImage()] })).resolves.toBe('{"action":"chat"}');
  expect(mock.requests).toHaveLength(2);
  const call = mock.requests[1]!;
  expect(call).toMatchObject({ tools: [], images: 1, lastUserText: input.text, body: {
    model: "deepseek-flash", system: input.instructions, max_tokens: 8192, thinking: { type: "disabled" },
  } });
  expect(call.body.tools).toBeUndefined();
  expect(call.body.messages).toHaveLength(1);
  expect(JSON.stringify(call.body)).not.toMatch(/原聊天不能复用|不能引入本地文件|SKILL.md|test-key/);
  await runtime.replyOnly({ ...isolated(), options: { model: "deepseek-v4-pro", effort: "max" } });
  expect(mock.requests[2]?.body).toMatchObject({ model: "deepseek-v4-pro", output_config: { effort: "max" }, messages: [{ role: "user", content: "可以" }] });
  expect(store.listSessions().map(r => r.id)).toEqual([s.id]);
  expect(store.listItems(s.id)).toEqual(items);
  expect(store.getKv("deepseek:history:" + s.id)).toEqual(history);
});

it("rejects tool calls, refusals, incomplete output and provider errors without retrying or saving model turns", async () => {
  script = () => ({ kind: "tool_use", name: "write", input: {} });
  await expect(runtime.replyOnly(isolated())).rejects.toThrow(/完整/);
  script = () => ({ kind: "text", text: '{"action":"assign"}', refuse: true });
  await expect(runtime.replyOnly(isolated())).rejects.toThrow(/完整/);
  script = () => ({ kind: "error", status: 429, type: "rate_limit_error", message: "test-key" });
  const error = await runtime.replyOnly(isolated()).catch((e: Error) => e.message);
  expect(error).toContain("429");
  expect(error).not.toContain("test-key");
  expect(mock.requests).toHaveLength(3);
  streamOnce(opened, finished("max_tokens"));
  await expect(runtime.replyOnly(isolated())).rejects.toThrow(/完整/);
  expect(store.listSessions()).toHaveLength(0);
  expect(store.listKv("deepseek:history:")).toHaveLength(0);
});

it("never substitutes a channel or a vision model for an unsupported isolated request", async () => {
  await expect(runtime.replyOnly({ ...isolated(), profileId: "missing" })).rejects.toThrow(/渠道/);
  await expect(runtime.replyOnly({ ...isolated(), options: { model: "unavailable" } })).rejects.toThrow(/型号/);
  await expect(runtime.replyOnly({ ...isolated(), options: { model: "deepseek-v4-pro" }, images: [testImage()] })).rejects.toThrow(/图片/);
  const foreign = new DeepSeekRuntime(store, [{ ...profiles[0]!, runtime: "dsh" }], {
    credentials: { read: () => "test-key" }, client: key => deepSeekClient(key, mock.baseUrl),
  });
  await expect(foreign.replyOnly(isolated())).rejects.toThrow(/渠道/);
  await foreign.closeAll();
  expect(mock.requests).toEqual([]);
});

it("discards a late isolated answer when the same profile switches to DSH", async () => {
  const selected = { ...profiles[0]! };
  const transport = new DeepSeekRuntime(store, [selected], {
    credentials: { read: () => "test-key" }, client: key => deepSeekClient(key, mock.baseUrl),
  });
  script = () => {
    selected.runtime = "dsh";
    return { kind: "text", text: '{"action":"assign","kind":"execute","changesAllowed":true}' };
  };
  await expect(transport.replyOnly(isolated())).rejects.toThrow(/渠道/);
  expect(mock.requests).toHaveLength(1);
  await transport.closeAll();
});

it.each(["caller", "close"])("cancels a pending isolated DeepSeek reply on %s without adopting late output", async mode => {
  script = () => ({ kind: "text", text: '{"action":"assign","kind":"execute","changesAllowed":true}', chunks: 6, delayMs: 100 });
  const controller = new AbortController();
  const pending = runtime.replyOnly(isolated("模拟对话", controller.signal));
  await until(() => mock.requests.length === 1);
  const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" });
  if (mode === "caller") controller.abort();
  else await runtime.closeAll();
  await rejected;
  await expect(runtime.replyOnly(isolated("取消重发", controller.signal))).rejects.toMatchObject({ name: "AbortError" });
  expect(mock.requests).toHaveLength(1);
  expect(store.listSessions()).toEqual([]);
});

it("uses the same role and chat Skill for DeepSeek private follow-ups and a project group, without mixing their contexts", async () => {
  const host = deliveryHost = new HostService(store, runtime, profiles, { commonDir: join(root, "common") });
  const bot = host.bots.save({ name: "小夏", profileId: profiles[0]!.id, permission: "read-only", workspaceId: workspace.id, purpose: "检查布局", memory: "", enabled: true });
  const home = await host.bots.home(bot.id);
  const question = "看看卡册的布局", answer = "先核对宽屏界面，可以吗？";
  script = () => ({ kind: "text", text: answer });
  await host.sessions.sendMessage(home.id, question, [], [], { fromPerson: true, desktopInput: true });
  await ended(home);
  script = () => ({ kind: "text", text: "好，先看宽屏界面。" });
  await host.sessions.sendMessage(home.id,"可以",[],[],{fromPerson:true,desktopInput:true});
  await until(()=>mock.requests.length===2);
  await ended(home);
  const privateCall = mock.requests.at(-1)!;
  expect(privateCall.lastUserText).toContain("可以");
  expect(JSON.stringify(privateCall.body)).toContain(answer);
  expect(privateCall.tools).toContain("mcp__amo__bot_chat_action");
  const peer = host.bots.save({ ...bot, name: "同伴" });
  const group = host.bots.saveGroup({ name: "虚构项目", memberIds: [bot.id, peer.id] });
  host.bots.patchGroup(group.id, { ownerId: bot.id, policy: { mode: "direct", workspaceId: workspace.id } });
  script = () => ({ kind: "text", text: "要查看哪个页面？" });
  await host.bots.post(group.id, { id: "group", text: "可以", targetIds: [], organize: "discuss",
    natural: { mode: "direct", topicId: null, defaultWorkspaceId: workspace.id, autoDispatch: true }, scope: { workspaceId: workspace.id } });
  await until(() => !!host.bots.posts(group.id).find(p => p.rootPostId === "group")?.replies[0]?.result);
  const groupCall = mock.requests.at(-1)!;
  expect(JSON.parse(groupCall.lastUserText)).toMatchObject({ 群内工具:{tool:"bot_group_action"}, 议题: "可以" });
  expect(groupCall.tools).toEqual([]);
  expect(JSON.stringify(groupCall.body)).not.toContain(answer);
  expect(mock.requests).toHaveLength(3);
  for (const call of [privateCall, groupCall]) {
    expect(call.body.system).toContain("amo_whoami");
    expect(call.body.system).toContain(bot.name);
    expect(call.body.system).toContain("在 AMO 中承接一件事");
  }
  await host.stopWorkflows();
}, 15000);

it("lets a DeepSeek recipient inspect its own project and continue directly in the same private turn",async()=>{
  const host=deliveryHost=new HostService(store,runtime,profiles,{commonDir:join(root,"common")});
  const bot=host.bots.save({name:"小夏",profileId:profiles[0]!.id,workspaceId:workspace.id,purpose:"检查界面",memory:"",enabled:true,executionMode:"read-only"});
  const home=await host.bots.home(bot.id);
  mkdirSync(join(workspace.path,"CardLayouts"));
  const request="只看看卡册目录。";
  const isolated=vi.spyOn(runtime,"replyOnly");
  script=req=>{
    if (!req.afterToolOutput) return {kind:"tool_use",name:"mcp__amo__bot_chat_context",input:{}};
    if (req.lastTool?.name.endsWith("bot_chat_context")) {
      const result=JSON.parse(JSON.parse(req.lastTool.result).content[0].text);
      return {kind:"tool_use",name:"mcp__amo__bot_chat_action",input:{version:result.version,tool:{action:"directories",depth:1}}};
    }
    return {kind:"text",text:req.lastTool?.result.includes("CardLayouts") ? "看到了卡册布局目录。" : "没有拿到目录。"};
  };
  try {
    await host.sessions.sendMessage(home.id,request,[],[],{fromPerson:true,desktopInput:true});
    await ended(home);
    expect(replies(home)).toContain("看到了卡册布局目录。");
    expect(mock.requests.map(r=>r.lastTool?.name)).toEqual([undefined,"mcp__amo__bot_chat_context","mcp__amo__bot_chat_action"]);
    expect(mock.requests[0]!.lastUserText).toContain(request);
    expect(store.findItems(home.id,"user")).toHaveLength(1);
    expect(store.findItems(home.id,"turn")).toHaveLength(1);
    expect(isolated).not.toHaveBeenCalled();
    expect(host.bots.work.board(bot.id).cards).toHaveLength(0);
  } finally {await host.stopWorkflows();}
});

it("advertises only available Bot tools for a read-only home or group message",async()=>{
  const host = deliveryHost = new HostService(store,runtime,profiles,{commonDir:join(root,"common")});
  const bot = host.bots.save({name:"核对",profileId:profiles[0]!.id,permission:"read-only",workspaceId:workspace.id,purpose:"检查范围",memory:"",enabled:true});
  const home=await host.bots.home(bot.id);
  await runtime.sendMessage(home.id,"检查",[],{purpose:"inquiry"});
  await ended(home);
  const first = mock.requests.at(-1)!;
  expect(first.tools).toContain("mcp__amo__bot_work_find");
  expect(JSON.stringify(first.body.system)).toContain("bot_work_find");
  expect(JSON.stringify(first.body.system)).not.toMatch(/bot_work_start|bot_item_set|bot_collaborate/);
  const peer=host.bots.save({...bot,name:"同伴"});
  const group=host.bots.saveGroup({name:"审阅",memberIds:[bot.id,peer.id]});
  await host.bots.post(group.id,{id:"inquiry",text:"看看",targetIds:[bot.id]});
  await vi.waitFor(()=>expect(host.bots.posts(group.id)[0]?.replies[0]?.status).toBe("completed"));
  const second = mock.requests.at(-1)!;
  expect(second.tools).toContain("mcp__amo__bot_read_message");
  expect(JSON.stringify(second.body.system)).toContain("bot_read_message");
  expect(JSON.stringify(second.body.system)).not.toMatch(/bot_work_find|bot_work_start|bot_item_set|bot_collaborate/);
  expect(JSON.stringify(second.body.messages)).not.toMatch(/bot_group_ask|bot_contact|bot_peers/);
});

it("keeps current Bot data out of replayed user turns and binds collaboration to the native answer", async () => {
  let persona = "第一版职责";
  runtime.setBotContextResolver(async (_session, ids) => [persona, "【近期经历】" + ids.join(",")]);
  const s = await start("普通消息");
  await ended(s);
  expect(JSON.stringify(mock.requests[0]?.body.system)).toContain(persona);
  persona = "第二版职责";
  const itemId = "bot-request:dedup";
  store.appendItem({ id: itemId, sessionId: s.id, type: "user", text: "核对分支", delivery: "held", createdAt: new Date().toISOString(),
    raw: { runtime: "deepseek", method: "user/inbox" } });
  await runtime.resend(s.id, itemId, []); await ended(s);
  const request = mock.requests.at(-1)!;
  expect(JSON.stringify(request.body.system)).toContain(persona);
  expect(JSON.stringify(request.body.system)).toContain("【近期经历】" + itemId);
  expect(JSON.stringify(request.body.messages)).not.toMatch(/第一版职责|第二版职责|近期经历/);
  const turn = store.findItems(s.id, "turn", {}, { newest: true, limit: 1 })[0]!;
  expect(store.getItem(itemId)).toMatchObject({ raw: { itemId, turnId: turn.type === "turn" && turn.turnId } });
});

it("sends pixels only on the first Flash request and lets Pro revisit a prior image through its reference", async () => {
  const s = await start("");
  const image = testImage();
  await runtime.sendMessage(s.id, "原图", [image]); await ended(s);
  expect(mock.requests).toHaveLength(1);
  expect(mock.requests[0]).toMatchObject({ images: 1, stream: true });
  const row = store.listItems(s.id).find((item) => item.type === "user")!;
  await runtime.setOptions(s.id, { model: "deepseek-v4-pro" });
  script = (req) => !req.stream ? { kind: "text", text: "红色按钮" } : req.afterToolOutput ? { kind: "text", text: req.lastTool!.result } : { kind: "tool_use", name: "view_image", input: { images: [`${row.id}#1`, "sample.png"], question: "对比之前和现在的按钮颜色" } };
  await runtime.sendMessage(s.id, "对比", [image], { skillText: "看看按钮" }); await ended(s);
  expect(mock.requests.map((req) => [req.body.model, req.images, req.stream])).toEqual([
    ["deepseek-flash", 1, true], ["deepseek-flash", 1, false], ["deepseek-v4-pro", 0, true], ["deepseek-flash", 2, false], ["deepseek-v4-pro", 0, true],
  ]);
  expect(mock.requests[1]!.lastUserText).toBe("看看按钮");
  expect(mock.requests[1]!.tools).toHaveLength(0);
  expect(mock.requests[2]!.lastUserText).toContain("红色按钮");
  expect(mock.requests[3]!.lastUserText).toContain("之前和现在");
  expect(JSON.stringify(mock.requests.filter((r) => r.body.model === "deepseek-v4-pro"))).not.toContain(TINY_PNG_BASE64);
  const saved = store.getKv(`deepseek:history:${s.id}`)!.value;
  expect(saved).not.toContain(TINY_PNG_BASE64);
  expect(saved).toContain(row.id + "#1");
  expect(replies(s).at(-1)).toContain("红色按钮");
});

it("keeps old image bytes out of Flash tool loops, later turns, and recovered API history", async () => {
  const s = await start("");
  const image = testImage();
  script = req => req.afterToolOutput ? { kind: "text", text: "已查看" } : { kind: "tool_use", name: "ls", input: { path: "." } };
  await runtime.sendMessage(s.id, "核对图片和目录", [image]); await ended(s);
  expect(mock.requests.map(r => r.images)).toEqual([1, 0]);
  const key = "deepseek:history:" + s.id;
  const original = store.getKv(key)!.value;
  const row = store.listItems(s.id).find(i => i.type === "user")!;
  expect(original).not.toContain(TINY_PNG_BASE64);
  expect(original).toContain(row.id + "#1");
  await runtime.closeAll();
  // Recreate a pre-upgrade history with native pixels alongside the real stored attachment.
  const history = JSON.parse(original);
  history[0] = (mock.requests[0]!.body.messages as unknown[])[0];
  store.setKv(key, JSON.stringify(history));
  expect(store.getKv(key)!.value).toContain(TINY_PNG_BASE64);
  runtime = new DeepSeekRuntime(store, profiles, { credentials: { read: () => "test-key" },
    client: key => deepSeekClient(key, mock.baseUrl), skills: { home: join(root, "home"), env: {} } });
  script = () => ({ kind: "text", text: "继续" });
  await runtime.sendMessage(s.id, "继续上次的检查"); await ended(s);
  expect(mock.requests.at(-1)!.images).toBe(0);
  expect(store.getKv(key)!.value).not.toContain(TINY_PNG_BASE64);
  expect(store.getKv(key)!.value).toContain(row.id + "#1");
  expect(visionFiles(store, s, [row.id + "#1"])).toEqual([{ mimeType: image.mime, data: TINY_PNG_BASE64 }]);
  expect(() => visionFiles(store, s, [row.id + "#1"], "https://other.invalid")).toThrow(/当前渠道/);
});

it("migrates dozens of historical image blocks once without dropping turns or inferring an attachment grant", async () => {
  const s = await start("");
  const key = "deepseek:history:" + s.id;
  const data = TINY_PNG_BASE64.repeat(1000);
  const legacy = Array.from({ length: 60 }, (_, i) => [
    { role: "user", content: [{ type: "text", text: "历史原图 " + i + "#1" },
      { type: "image", source: { type: "base64", media_type: "image/png", data } }] },
    { role: "assistant", content: "答复 " + i },
  ]).flat();
  store.setKv(key, JSON.stringify(legacy));
  const history = directHistory(store, s.id, key);
  // Persistence must serialize only new records even inside a long tool loop.
  Object.defineProperty(history.rows[0]!, "toJSON", { value: () => { throw Error("re-encoded the old turn"); } });
  history.append({ role: "user", content: "取消这条" });
  history.discardUnsent();
  const compact = store.getKv(key)!.value;
  expect(compact.length).toBeLessThan(20_000);
  expect(compact).not.toContain(TINY_PNG_BASE64);
  expect(compact).not.toContain("取消这条");
  expect(compact).toContain("历史原图 59#1");
  expect(JSON.parse(compact)).toHaveLength(legacy.length);
  expect(() => visionFiles(store, s, ["59#1"])).toThrow(/会话/);
  const record = directHistory(store, s.id, key);
  record.append({ role: "user", content: "待发送" });
  await runtime.releaseSession(s.id);
  record.discardUnsent();
  expect(store.getKv(key)?.value).toBe("[]");
});

it("rolls back just the unsent image request and sends the same attachment exactly once on retry", async () => {
  const s = await start("上一条"); await ended(s);
  const key = "deepseek:history:" + s.id;
  const before = store.getKv(key)!.value;
  script = () => ({ kind: "error", status: 429, type: "rate_limit_error", message: "busy" });
  const image = testImage();
  await runtime.sendMessage(s.id, "看这张图", [image]); await ended(s);
  const item = store.listItems(s.id).find(i => i.type === "user" && i.text === "看这张图")!;
  expect(item).toMatchObject({ delivery: "unsent" });
  expect(store.getKv(key)?.value).toBe(before);
  expect(() => visionFiles(store, s, [item.id + "#1"])).toThrow();
  script = () => ({ kind: "text", text: "看到了" });
  await runtime.resend(s.id, item.id, [image]); await ended(s);
  const saved = store.getKv(key)!.value;
  expect(mock.requests.at(-1)!.images).toBe(1);
  expect(saved.split("看这张图")).toHaveLength(2);
  expect(saved).not.toContain(TINY_PNG_BASE64);
  expect(visionFiles(store, s, [item.id + "#1"])).toHaveLength(1);
});

it("refuses queued image replacement without recording or transmitting the changed image", async () => {
  const image = testImage();
  script = () => ({ kind: "text", text: "第一条尚未结束".repeat(20), chunks: 6, delayMs: 30 });
  const s = await start("第一条");
  await until(() => replies(s).length > 0);
  expect((await runtime.sendMessage(s.id, "第二条带图", [image])).mode).toBe("queue");
  writeFileSync(image.path, "replaced");
  await until(() => store.getSession(s.id)?.status === "error");
  expect(mock.requests).toHaveLength(1);
  expect(store.getKv("deepseek:history:" + s.id)!.value).not.toContain("第二条带图");
  const failed = store.listItems(s.id).find(i => i.type === "user" && i.text === "第二条带图")!;
  expect(failed).toMatchObject({ delivery: "unsent", deliveryReason: expect.stringContaining("图片已变化") });
  expect(() => visionFiles(store, s, [failed.id + "#1"])).toThrow();
});

it("keeps one long tool log in its original session, not in the history KV, and can page it after restart", async () => {
  const s = await start("");
  const other = await start("");
  const content = "A".repeat(26_000) + "可复核的结尾";
  writeFileSync(join(workspace.path, "log.txt"), content);
  script = req => req.afterToolOutput ? { kind: "text", text: "读取结束" } : { kind: "tool_use", name: "read", input: { path: "log.txt" } };
  await runtime.sendMessage(s.id, "读取日志"); await ended(s);
  const log = store.listItems(s.id).find(i => i.type === "tool")!;
  expect(log).toMatchObject({ detail: expect.stringContaining(content) });
  const saved = store.getKv("deepseek:history:" + s.id)!.value;
  expect(saved.length).toBeLessThan(1800);
  expect(saved).not.toContain("可复核的结尾");
  expect(mock.requests[1]!.lastTool!.result).toContain(content);
  // On upgrade only a matching native tool record may replace the full legacy result.
  const oldRows = JSON.parse(saved);
  if (log.type !== "tool") throw Error("missing log");
  oldRows[2].content[0].content = log.detail;
  store.setKv("deepseek:history:" + s.id, JSON.stringify(oldRows));
  const orphan = directHistory(store, other.id, "deepseek:history:" + other.id);
  orphan.append(oldRows[2]);
  expect(store.getKv("deepseek:history:" + other.id)?.value).toContain("可复核的结尾");
  await runtime.closeAll();
  runtime = new DeepSeekRuntime(store, profiles, { credentials: { read: () => "test-key" },
    client: key => deepSeekClient(key, mock.baseUrl), skills: { home: join(root, "home"), env: {} } });
  script = req => req.afterToolOutput ? { kind: "text", text: JSON.parse(req.lastTool!.result).text }
    : { kind: "tool_use", name: "history_read", input: { message: 3, offset: 25_000 } };
  await runtime.sendMessage(s.id, "再核对末尾"); await ended(s);
  expect(JSON.stringify(mock.requests[2]!.body)).not.toContain(log.id);
  expect(replies(s).at(-1)).toContain("可复核的结尾");
  expect(JSON.parse(store.getKv("deepseek:history:" + s.id)!.value)[2]).toEqual(JSON.parse(saved)[2]);
  // Even a transplanted row cannot fetch an item belonging to another session.
  store.setKv("deepseek:history:" + other.id, saved);
  script = req => req.afterToolOutput ? { kind: "text", text: JSON.parse(req.lastTool!.result).text }
    : { kind: "tool_use", name: "history_read", input: { message: 3 } };
  await runtime.sendMessage(other.id, "读历史"); await ended(other);
  expect(replies(other).at(-1)).toContain("原工具记录已不可用");
  store.replaceItem({ ...log, detail: "未经核验的修改" });
  await runtime.sendMessage(s.id, "再核对版本"); await ended(s);
  expect(replies(s).at(-1)).toContain("原工具记录已不可用");
});

it("keeps the previous history after a failed vision call and resends the same image row", async () => {
  const s = await start("之前的对话", { model: "deepseek-v4-pro" }); await ended(s);
  const old = store.getKv(`deepseek:history:${s.id}`)?.value;
  script = () => ({ kind: "error", status: 429, type: "rate_limit_error", message: "private test-key" });
  const image = testImage();
  await runtime.sendMessage(s.id, "看图", [image]); await ended(s);
  expect(store.getKv(`deepseek:history:${s.id}`)?.value).toBe(old);
  const row = store.listItems(s.id).find((i) => i.type === "user" && i.text === "看图")!;
  expect(row).toMatchObject({ delivery: "unsent", deliveryReason: expect.stringContaining("429") });
  expect(JSON.stringify(store.listItems(s.id))).not.toContain("test-key");
  await expect(runtime.resend(s.id, row.id, [])).rejects.toThrow(/图片不完整/);
  script = (req) => ({ kind: "text", text: req.stream ? "重发成功" : "图片描述" });
  await runtime.resend(s.id, row.id, [image]); await ended(s);
  expect(replies(s).at(-1)).toBe("重发成功");
  expect(store.listItems(s.id).filter((i) => i.type === "user" && i.text === "看图")).toHaveLength(1);
});

it("limits follow-ups to sent images of the same session and genuine workspace images, including junctions", async () => {
  const s = await start(""), other = await start("");
  const image = testImage();
  await runtime.sendMessage(s.id, "原图", [image]); await ended(s);
  const row = store.listItems(s.id).find((i) => i.type === "user")!;
  expect(() => visionFiles(store, other, [`${row.id}#1`])).toThrow(/会话/);
  expect(() => visionFiles(store, s, [`${row.id}#1`], "https://changed.example")).toThrow(/当前渠道/);
  expect(() => visionFiles(store, s, [`${row.id}#2`])).toThrow(/会话/);
  expect(visionFiles(store, s, [`${row.id}#1`])).toHaveLength(1);
  if (row.type === "user") store.replaceItem({ ...row, delivery: "unsent" });
  expect(() => visionFiles(store, s, [`${row.id}#1`])).toThrow(/会话/);
  writeFileSync(join(root, "home", "outside.png"), Buffer.from(TINY_PNG_BASE64, "base64"));
  symlinkSync(join(root, "home"), join(workspace.path, "junction"), "junction");
  writeFileSync(join(workspace.path, "fake.png"), "not an image");
  for (const ref of ["../home/outside.png", "junction/outside.png", "fake.png", "https://example.org/img.png", "sample.png:stream.png"]) expect(() => visionFiles(store, s, [ref])).toThrow();
  expect(visionFiles(store, s, ["sample.png"])).toEqual([{ mimeType: "image/png", data: TINY_PNG_BASE64 }]);
});

it("uses the HTTP API without an installed DSH, streams thinking and text, and persists usage", async () => {
  const s = await start(); await ended(s);
  expect(replies(s)).toEqual(["reply hello"]);
  expect(store.listItems(s.id)).toEqual(expect.arrayContaining([expect.objectContaining({ type: "reasoning", text: "thinking", streaming: false }), expect.objectContaining({ type: "turn", state: "completed", usage: expect.objectContaining({ output: expect.any(Number) }) })]));
  expect(store.getKv(`deepseek:history:${s.id}`)?.value).not.toContain("test-key");
});

it("replaces the enqueue turn on a child report with its actual API review turn", async () => {
  const session = await start();
  await ended(session);
  const delegationReport = { childSessionId: "child", turnId: "child-turn", outcome: "completed" as const };
  const item = store.appendItem({ id: "i-delegation-report-child-child-turn", type: "user", sessionId: session.id, createdAt: new Date().toISOString(),
    text: "子会话回传", delivery: "held", messagePurpose: "notification", delegationReport, raw: { runtime: "deepseek", method: "user/inbox", turnId: "earlier" } });
  await runtime.resend(session.id, item.id, []);
  await until(() => replies(session).length === 2);
  await ended(session);
  const turn = store.findItems(session.id, "turn", {}, { newest: true, limit: 1 })[0];
  if (turn?.type !== "turn") throw new Error("Expected parent review turn");
  expect(store.getItem(item.id)).toMatchObject({ delegationReport, raw: { method: "user/inbox", turnId: turn.turnId } });
});

it("removes the AMO checklist tool and restores it on the next direct API turn", async () => {
  deliveryHost = new HostService(store, runtime, profiles, { commonDir: join(root, "common") });
  const name = "mcp__amo__session_update_plan";
  try {
    deliveryHost.config.updateSettings({ executionPlanMode: "off" });
    const s = await start("checklist");
    await ended(s);
    expect(mock.requests[0]?.tools).not.toContain(name);
    expect(mock.requests[0]?.body.system).toContain("不使用对话执行清单");
    deliveryHost.config.updateSettings({ executionPlanMode: "required" });
    await runtime.sendMessage(s.id, "next");
    await until(() => mock.requests.length === 2);
    await ended(s);
    expect(mock.requests[1]?.tools).toContain(name);
    expect(mock.requests[1]?.body.system).toContain("多步任务开始前");
  } finally { deliveryHost.taskPlans.stop(); }
});

it.each(["read-only", "full-access"])("publishes the AMO fallback plan from a %s direct API tool call", async (permission) => {
  deliveryHost = new HostService(store, runtime, profiles, { commonDir: join(root, "common") });
  const name = "mcp__amo__session_update_plan";
  script = (req) => req.afterToolOutput ? { kind: "text", text: "reported" } :
    { kind: "tool_use", name, input: { plan: [{ step: "检查改动", status: "in_progress" }] } };
  try {
    const s = await start("checklist", { permission });
    await ended(s);
    expect(mock.requests[0]?.tools).toContain(name);
    expect(mock.requests[0]?.tools).toContain("mcp__amo__plan_review");
    expect(mock.requests[0]?.body.system).toContain(`可用 ${name} 列出执行清单`);
    if (permission === "read-only") expect(mock.requests[0]?.tools).not.toContain("shell");
    expect(store.listItems(s.id).map(readExecutionPlan).filter(Boolean)).toMatchObject([{ steps: [{ title: "检查改动", status: "in-progress" }] }]);
    await runtime.sendMessage(s.id, "next");
    await until(() => store.listItems(s.id).map(readExecutionPlan).filter(Boolean).length === 2);
    await ended(s);
  } finally { deliveryHost.taskPlans.stop(); }
});

it("offers delegated plan review on read-only work but not during an inquiry", async () => {
  deliveryHost = new HostService(store, runtime, profiles, { commonDir: join(root, "common") });
  try {
    const s = await start("核对计划", { permission: "read-only" });
    await ended(s);
    await runtime.sendMessage(s.id, "仅询问", [], { purpose: "inquiry" });
    await until(() => mock.requests.length === 2);
    await ended(s);
    expect(mock.requests[0]?.tools).toContain("mcp__amo__plan_review");
    expect(mock.requests[1]?.tools).not.toContain("mcp__amo__plan_review");
    for (const request of mock.requests) expect(request.tools).not.toContain("shell");
  } finally { deliveryHost.taskPlans.stop(); }
});

it("applies the Host checkout policy before a writable API shell executes in a child directory", async () => {
  const checkout = join(root, "worktree"), cwd = join(checkout, "src");
  mkdirSync(cwd, { recursive: true });
  rememberDirectWorktree(store, { directory: root, checkout, cwd: checkout, sparse: true, scopeGuard: true }, workspace, task.id, "task");
  script = req => req.afterToolOutput ? { kind: "text", text: req.lastTool!.result }
    : { kind: "tool_use", name: "shell", input: { command: "git -C nonexistent sparse-checkout disable" } };
  const s = await runtime.startSession({ taskId: task.id, topicId: null, workspace, cwd, profileId: profiles[0]!.id, text: "检查", options: { permission: "full-access" } });
  await ended(s);
  expect(mock.requests[0]?.tools).toContain("shell");
  expect(replies(s).at(-1)).toContain("task_worktree_add_paths");
  expect(store.listItems(s.id).find(item => item.type === "tool")).toMatchObject({ name: "shell", status: "failed" });
});

it("executes a file tool and returns its result to the model before continuing", async () => {
  script = (req) => req.afterToolOutput ? { kind: "text", text: req.lastTool!.result } : { kind: "tool_use", name: "write", input: { path: "result.txt", content: "saved" } };
  const s = await start("write", { permission: "full-access" }); await ended(s);
  expect(readFileSync(join(workspace.path, "result.txt"), "utf8")).toBe("saved");
  expect(replies(s).at(-1)).toContain("已保存");
  expect(store.listItems(s.id).find((i) => i.type === "tool")).toMatchObject({ status: "completed" });
});

it("surfaces an unnamed DeepSeek timeout split across transport chunks without exposing the key", async () => {
  streamOnce(': keep-alive\r\n\r\ndata: {"error":{"mes', 'sage":"generation request test-key timed out"}}\r', "\n\r\n");
  const s = await start(); await ended(s);
  const items = store.listItems(s.id);
  expect(items).toContainEqual(expect.objectContaining({ type: "notice", message: "DeepSeek 等待生成超时：generation request [Key] timed out" }));
  expect(items).toContainEqual(expect.objectContaining({ type: "turn", state: "failed" }));
  expect(items).toContainEqual(expect.objectContaining({ type: "user", delivery: "unsent" }));
});

it("treats a stream closed before message_stop as a failed turn", async () => {
  streamOnce(opened);
  const s = await start(); await ended(s);
  expect(store.listItems(s.id)).toContainEqual(expect.objectContaining({ type: "turn", state: "failed", error: expect.stringContaining("DeepSeek 响应流意外中断") }));
});

it("skips a tool block when the output limit stops generation and leaves no dangling call in history", async () => {
  streamOnce(opened,
    event("content_block_start", { index: 0, content_block: { type: "tool_use", id: "toolu_truncated", name: "write", input: {} } }),
    event("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ path: "truncated.txt", content: "must not write" }) } }),
    event("content_block_stop", { index: 0 }), finished("max_tokens"));
  const s = await start("write", { permission: "full-access" }); await ended(s);
  const items = store.listItems(s.id);
  expect(items.some((item) => item.type === "tool")).toBe(false);
  expect(items).toContainEqual(expect.objectContaining({ type: "notice", message: expect.stringContaining("输出上限") }));
  expect(() => readFileSync(join(workspace.path, "truncated.txt"))).toThrow();
  expect(store.getKv(`deepseek:history:${s.id}`)?.value).not.toContain("toolu_truncated");
});

it("sends the default 16384 as the single reply cap", async () => {
  const fetchMock = streamOnce(opened, finished("end_turn"));
  const s = await start("hello"); await ended(s);
  expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({ max_tokens: DEEPSEEK_MAX_OUTPUT_DEFAULT });
});

it("sends the single reply cap saved in 设置 (2026-11-30, the person: it must be adjustable)", async () => {
  store.setKv(DEEPSEEK_MAX_OUTPUT_KEY, "32768");
  const fetchMock = streamOnce(opened, finished("end_turn"));
  const s = await start("hello"); await ended(s);
  expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({ max_tokens: 32768 });
});

it("falls back to the default cap when the saved one cannot be sent", async () => {
  store.setKv(DEEPSEEK_MAX_OUTPUT_KEY, "999999");
  const fetchMock = streamOnce(opened, finished("end_turn"));
  const s = await start("hello"); await ended(s);
  expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({ max_tokens: DEEPSEEK_MAX_OUTPUT_DEFAULT });
});

it.each([["off", { thinking: { type: "disabled" } }], ["high", { output_config: { effort: "high" } }], ["max", { output_config: { effort: "max" } }]])("maps %s to DeepSeek thinking settings and reads final token usage", async (effort, expected) => {
  const fetchMock = streamOnce(opened, finished("end_turn"));
  const s = await start("hello", { effort }); await ended(s);
  const body = fetchMock.mock.calls[0]?.[1]?.body;
  expect(JSON.parse(String(body))).toMatchObject(expected);
  expect(String(body)).not.toContain("budget_tokens");
  expect(store.listItems(s.id)).toContainEqual(expect.objectContaining({ type: "turn", state: "completed", usage: { input: 18, output: 7, cachedInput: 3, reasoning: 4, context: 25 } }));
});

it("read-only omits write and shell tools and rejects a model's fabricated write", async () => {
  script = (req) => {
    expect(req.tools).toEqual(["read", "ls", "view_image"]);
    return req.afterToolOutput ? { kind: "text", text: req.lastTool!.result } : { kind: "tool_use", name: "write", input: { path: "forbidden.txt", content: "bad" } };
  };
  const s = await start(); await ended(s);
  expect(replies(s).at(-1)).toContain("当前权限不允许");
  expect(() => readFileSync(join(workspace.path, "forbidden.txt"))).toThrow();
});

it.each(["task", "project", "standard", "limited"] as const)("rechecks %s restrictions before the next turn and an already advertised write", async (scope) => {
  const session = await start("first", { permission: "full-access", executionMode: "full" });
  await ended(session);
  const writable = ["read", "ls", "write", "edit", "shell", "view_image"], readable = ["read", "ls", "view_image"];
  const path = join(workspace.path, "revoked.txt");
  writeFileSync(path, "original");
  script = req => {
    if (req.afterToolOutput) return { kind: "text", text: req.lastTool!.result };
    if (req.lastUserText === "during") {
      if (scope === "task") saveTaskExecutionSetting(store, task, { choice: "read-only" });
      else saveExecutionPolicy(store, { expected: { projects: [] }, value: { projects: [{ workspaceId: workspace.id, path: workspace.path, mode: scope === "project" ? "read-only" : scope }] } });
      return { kind: "tool_use", name: "write", input: { path, content: "overwritten" } };
    }
    return { kind: "tool_use", name: "read", input: { path } };
  };
  await runtime.sendMessage(session.id, "during"); await ended(session);
  expect(replies(session).at(-1)).toContain("当前权限不允许");
  await runtime.sendMessage(session.id, "after"); await ended(session);
  expect(mock.requests.map(req => req.tools)).toEqual([writable, writable, readable, readable, readable]);
  const receipts = store.listItems(session.id).filter(i => i.type === "turn").map(i => i.request?.execution);
  expect(receipts).toMatchObject([{ mode: "full", verified: true }, { mode: "full", verified: true }, { mode: "read-only", verified: true }]);
  expect(receipts[1]?.revision).toBeTruthy();
  expect(receipts[2]?.revision).not.toBe(receipts[1]?.revision);
  expect(readFileSync(path, "utf8")).toBe("original");
  expect(replies(session).at(-1)).toContain("original");
});

it("keeps a pinned direct session narrow until explicitly following a wider task, then proves the actual tools", async () => {
  const s = await start("", { permission: "full-access", executionMode: "full", executionPin: "standard" });
  saveTaskExecutionSetting(store, task, { choice: "full", confirmElevation: true });
  await runtime.sendMessage(s.id, "pinned"); await ended(s);
  await runtime.setOptions(s.id, { ...s.options, executionPin: undefined, followsTask: true });
  await runtime.sendMessage(s.id, "follow"); await ended(s);
  await runtime.sendMessage(s.id, "inspect", [], { purpose: "inquiry" }); await ended(s);
  expect(mock.requests.map(r => r.tools.includes("write"))).toEqual([false, true, false]);
  expect(store.listItems(s.id).filter(i => i.type === "turn").map(i => i.request?.execution)).toMatchObject([
    { mode: "read-only", verified: true, purpose: "work" }, { mode: "full", verified: true }, { mode: "read-only", verified: true, purpose: "inquiry" },
  ]);
});

it.each(["edit", "shell"] as const)("denies an already advertised %s when the global limit becomes read-only", async name => {
  const path = join(workspace.path, "unchanged.txt");
  writeFileSync(path, "original");
  script = req => {
    if (req.afterToolOutput) return { kind: "text", text: req.lastTool!.result };
    saveExecutionPolicy(store, { expected: { projects: [] }, value: { projects: [], defaultMode: "read-only" } });
    return { kind: "tool_use", name, input: name === "edit" ? { path, oldText: "original", newText: "changed" } : { command: "echo changed > unchanged.txt" } };
  };
  const session = await start("work", { permission: "full-access" }); await ended(session);
  expect(mock.requests[0]!.tools).toContain(name);
  expect(replies(session).at(-1)).toContain("当前权限不允许");
  expect(readFileSync(path, "utf8")).toBe("original");
});

it("withdraws already offered AMO writes and keeps queued read-only inputs narrow after a later grant", async () => {
  await runtime.closeAll();
  const run = vi.fn(() => json({ changed: true }));
  runtime = new DeepSeekRuntime(store, profiles, {
    credentials: { read: () => "test-key" }, client: key => deepSeekClient(key, mock.baseUrl),
    tools: () => [{ name: "modify", title: "修改", description: "修改", inputSchema: {}, readOnly: false, autoApprove: true, run }],
  });
  const s = await start("", { permission: "full-access" });
  script = req => {
    if (req.afterToolOutput || req.lastUserText === "queued") return { kind: "text", text: "done" };
    saveTaskExecutionSetting(store, task, { choice: "read-only" });
    return { kind: "tool_use", name: "mcp__amo__modify", input: {} };
  };
  await runtime.sendMessage(s.id, "first"); await ended(s);
  expect(mock.requests[0]!.tools).toContain("mcp__amo__modify");
  expect(run).not.toHaveBeenCalled();
  expect(mock.requests[1]!.tools).toEqual(["read", "ls", "view_image"]);
  const queued = runtime.sendMessage(s.id, "queued");
  saveTaskExecutionSetting(store, task, { choice: "inherit", confirmElevation: true });
  await queued; await ended(s);
  expect(mock.requests[2]!.tools).toEqual(["read", "ls", "view_image"]);
});

it("lets a coordinator call AMO management tools with the filesystem kept read-only", async () => {
  await runtime.closeAll();
  const run = vi.fn(() => json({ assigned: true }));
  runtime = new DeepSeekRuntime(store, profiles, {
    credentials: { read: () => "test-key" }, client: (key) => deepSeekClient(key, mock.baseUrl),
    tools: () => [{ name: "task_plan_propose", title: "派工", description: "安排执行任务", inputSchema: {}, readOnly: false, autoApprove: true, run }],
  });
  store.updateTask(task.id, { lead: true });
  script = (req) => {
    expect(req.tools).toEqual(["read", "ls", "mcp__amo__task_plan_propose", "view_image"]);
    return req.afterToolOutput ? { kind: "text", text: req.lastTool!.result } : { kind: "tool_use", name: "mcp__amo__task_plan_propose", input: {} };
  };
  const s = await start("派工", { permission: "full-access" });
  await ended(s);
  expect(s.options.permission).toBe("read-only");
  expect(store.getKv(`deepseek-lead-readonly:${s.id}`)?.value).toBe(s.runtimeRef);
  expect(run).toHaveBeenCalledOnce();
  expect(replies(s).at(-1)).toContain("assigned");
});

it("queues a second message and sends it only after the first reply", async () => {
  script = (req) => ({ kind: "text", text: `reply ${req.lastUserText}`, chunks: 5, delayMs: 30 });
  const s = await start("one");
  expect(await runtime.sendMessage(s.id, "two")).toEqual({ mode: "queue" });
  await until(() => replies(s).includes("reply two")); await ended(s);
  expect(replies(s)).toEqual(["reply one", "reply two"]);
});

it("stops a streaming reply and leaves queued input unsent", async () => {
  script = () => ({ kind: "text", text: "long reply".repeat(60), chunks: 30, delayMs: 80 });
  const s = await start();
  await until(() => replies(s).length > 0);
  await runtime.sendMessage(s.id, "queued"); await runtime.interrupt(s.id); await ended(s);
  expect(store.listItems(s.id).filter((i) => i.type === "turn")).toHaveLength(1);
  const stopped = store.listItems(s.id).find((i) => i.type === "turn");
  expect(stopped).toMatchObject({ state: "interrupted" });
  expect(stopped).not.toHaveProperty("error");
  expect(store.listItems(s.id).find((i) => i.type === "user" && i.text === "queued")).toMatchObject({ delivery: "unsent" });
});

it("restores native conversation history after recreating the runtime", async () => {
  const s = await start("remember"); await ended(s); await runtime.closeAll();
  runtime = new DeepSeekRuntime(store, profiles, { credentials: { read: () => "test-key" }, client: (key) => deepSeekClient(key, mock.baseUrl), skills: { home: join(root, "home"), env: {} } });
  script = (req) => ({ kind: "text", text: JSON.stringify(req.body.messages) });
  await runtime.sendMessage(s.id, "continue"); await ended(s);
  expect(replies(s).at(-1)).toContain("remember"); expect(replies(s).at(-1)).toContain("continue");
});

it("reopens long history without resending old images and reads a missing decision by its local message number", async () => {
  const s = await start("");
  await runtime.sendMessage(s.id, "最早的要求", [testImage()]); await ended(s);
  await runtime.closeAll();
  const key = "deepseek:history:" + s.id;
  const original = JSON.parse(store.getKv(key)!.value);
  for (let i = 0; i < 600; i++) {
    original.push({ role: "user", content: i === 20 ? "第 21 轮约定只核对客户端" : "模拟历史" + "约束".repeat(80) },
      { role: "assistant", content: [{ type: "text", text: "答复 " + i }] });
  }
  store.setKv(key, JSON.stringify(original));
  writeAutoCompactProfiles(store, [s.profileId], { [s.profileId]: 50_000 });
  runtime = new DeepSeekRuntime(store, profiles, { credentials: { read: () => "test-key" },
    client: key => deepSeekClient(key, mock.baseUrl), skills: { home: join(root, "home"), env: {} } });
  script = req => req.afterToolOutput ? { kind: "text", text: JSON.parse(req.lastTool!.result).text }
    : { kind: "tool_use", name: "history_read", input: { message: 43 } };
  await runtime.sendMessage(s.id, "把之前那个约定找回来。"); await ended(s);
  expect(mock.requests[1]!.tools).toContain("history_read");
  expect(mock.requests[1]!.images).toBe(0);
  expect(mock.requests[1]!.lastUserText).toBe("把之前那个约定找回来。");
  const sent = JSON.stringify(mock.requests[1]!.body.messages);
  expect(sent).toContain("最早的要求");
  expect(sent).toContain("答复 599");
  expect(sent).not.toContain("第 21 轮约定");
  expect(sent).not.toContain(TINY_PNG_BASE64);
  expect(Buffer.byteLength(sent)).toBeLessThan(100_000);
  expect(replies(s).at(-1)).toBe("第 21 轮约定只核对客户端");
  expect(store.listItems(s.id).find(i => i.type === "tool" && i.name === "history_read")).toMatchObject({ kind: "read", status: "completed" });
  expect(JSON.parse(store.getKv(key)!.value).slice(0, original.length)).toEqual(original);
});

it("remembers an interrupted invocation without executing it again", async () => {
  const s = await start("");
  const history = [{ role: "user", content: "前一个问题" },
    { role: "assistant", content: [{ type: "tool_use", name: "write", id: "dangling", input: { path: "stale.txt", content: "stale" } }] }];
  store.setKv("deepseek:history:" + s.id, JSON.stringify(history));
  await runtime.sendMessage(s.id, "进度怎样？"); await ended(s);
  expect(mock.requests[0]!.body.messages).toMatchObject([...history, { role: "user", content: [
    { type: "tool_result", tool_use_id: "dangling", is_error: true, content: expect.stringContaining("Host 已中断") },
  ] }, { role: "user", content: "进度怎样？" }]);
  expect(store.listItems(s.id).some(i => i.type === "tool")).toBe(false);
});

it("does not retry HTTP errors or expose the key in failure notices", async () => {
  let calls = 0;
  script = () => { calls++; return { kind: "error", status: 401, type: "authentication_error", message: "bad test-key" }; };
  const s = await start(); await ended(s);
  expect(store.getSession(s.id)?.status).toBe("error"); expect(calls).toBe(1);
  expect(store.listItems(s.id).find(i => i.type === "turn")?.request?.execution).toBeUndefined();
  expect(JSON.stringify(store.listItems(s.id))).not.toContain("test-key");
});

it("checks a queued dispatch again before it reaches the API", async () => {
  runtime.setDispatchValidation(() => false);
  const s = await start(); await ended(s);
  expect(store.listItems(s.id).find((i) => i.type === "user")).toMatchObject({ delivery: "expired" });
  expect(replies(s)).toEqual([]);
});

it("rejects unsupported sandbox permissions before creating a session", async () => {
  await expect(start("hello", { permission: "workspace-write" })).rejects.toThrow("权限");
  expect(store.listSessions()).toHaveLength(0);
});

it("rejects resend synchronously when a managed worker is missing delivery tools, then succeeds once restored", async () => {
  const host = new HostService(store, runtime, profiles, { commonDir: join(root, "common") });
  const lead = store.createTask({ title: "主控", lead: true, workspaceId: workspace.id });
  const workerTask = store.createTask({ title: "执行卡", managerTaskId: lead.id, workspaceId: workspace.id });
  const worker = await runtime.startSession({ taskId: workerTask.id, topicId: null, workspace, profileId: profiles[0]!.id, text: "" });
  const item = store.appendItem({ id: "i-unsent-ds", sessionId: worker.id, type: "user", text: "重试派工", messagePurpose: "work", delivery: "unsent", createdAt: new Date().toISOString() });
  await expect(runtime.resend(worker.id, item.id, [])).rejects.toThrow(/task_submit_result/);
  expect(mock.requests).toHaveLength(0);

  deliveryHost = host;
  await expect(runtime.resend(worker.id, item.id, [])).resolves.toEqual({ mode: "start" });
  await ended(worker);
  expect(replies(worker)).toEqual(["reply 重试派工"]);
});

it("maps a lead's workspace-write dispatch to DeepSeek direct writable execution without asking", async () => {
  const host = new HostService(store, runtime, profiles, { commonDir: join(root, "common") });
  deliveryHost = host;
  store.updateTask(task.id, { lead: true, leadMode: "local" });
  const lead = await start("");
  const tools = amoToolsFor(host, { sessionId: lead.id });
  const catalog = tools.find((tool) => tool.name === "task_plan_models")!;
  const propose = tools.find((tool) => tool.name === "task_plan_propose")!;
  try {
    const choices = await catalog.run({ profile: profiles[0]!.id });
    expect(JSON.parse(choices.content[0]!.text).executionPermissions).toEqual(["read-only", "workspace-write"]);
    script = (req) => req.afterToolOutput
      ? { kind: "text", text: req.lastTool!.result }
      : { kind: "tool_use", name: "write", input: { path: "dispatch-result.txt", content: "saved" } };
    const receipt = await propose.run({ summary: "验收独立执行卡写入", tasks: [
      { key: "write", title: "写入验证", firstMessage: "写入测试文件", permission: "workspace-write" },
      { key: "inspect", title: "只读复核", dependsOn: ["write"] },
    ] });
    expect(receipt.isError).toBeUndefined();
    const { created, assignments } = JSON.parse(receipt.content[0]!.text);
    expect(assignments.map(({ permission }: { permission: string }) => permission)).toEqual(["full-access", "read-only"]);
    await host.taskPlans.startReady();
    const worker = store.listSessions({ taskId: created[0].taskId })[0]!;
    await ended(worker);
    expect(worker).toMatchObject({ runtime: "deepseek", options: { permission: "full-access" } });
    expect(readFileSync(join(workspace.path, "dispatch-result.txt"), "utf8")).toBe("saved");
    const next = await host.tasks.addSession(worker.taskId!, { profileId: profiles[0]!.id });
    expect(next.options.permission).toBe("full-access");
    expect(store.getSession(lead.id)?.options.permission).toBe("read-only");
  } finally {
    host.taskPlans.stop();
    await host.taskPlans.startReady();
  }
});

it("lists the skills on disk for the $ menu, from the person's home and the project", async () => {
  const s = await start(); await ended(s);
  const list = await runtime.listCommands(s.id);
  const impeccable = list.commands.find((c) => c.name === "impeccable");
  expect(impeccable).toMatchObject({ group: "skill", skillScope: "global", description: "让界面更讲究" });
  expect(readFileSync(impeccable!.skillPath!, "utf8")).toContain("让界面更讲究");
  expect(list.commands.find((c) => c.name === "project-skill")).toMatchObject({ group: "skill", skillScope: "project" });
});

it("offers the same skills before the first message, without creating a session", async () => {
  const list = await runtime.listProfileCommands(profiles[0]!.id, workspace);
  expect(list.commands.map((c) => c.name)).toEqual(["impeccable", "project-skill"]);
  expect(store.listSessions()).toHaveLength(0);
});

it("runs a skill picked from the / menu as a $mention message", async () => {
  let system = "";
  script = (req) => { system = String(req.body.system); return { kind: "text", text: "ok" }; };
  const s = await runtime.startSession({ taskId: task.id, topicId: null, workspace, profileId: profiles[0]!.id });
  expect(await runtime.runCommand(s.id, "impeccable", "把这一页重做")).toEqual({ mode: "start" });
  await ended(s);
  expect(store.listItems(s.id).find((i) => i.type === "user")).toMatchObject({ text: "$impeccable 把这一页重做" });
  expect(system).toContain("$impeccable →");
});

it("tells the model which SKILL.md a $mention points at", async () => {
  let system = "";
  script = (req) => { system = String(req.body.system); return { kind: "text", text: "ok" }; };
  const s = await start("用 $impeccable 把这一页重做"); await ended(s);
  const path = (await runtime.listCommands(s.id)).commands.find((c) => c.name === "impeccable")!.skillPath!;
  expect(system).toContain(`- $impeccable → ${path}`);
  expect(store.listItems(s.id).find((i) => i.type === "user")).toMatchObject({ text: "用 $impeccable 把这一页重做" });
});

it("pulls remote DeepSeek models on refresh, persists them, and accepts them when starting sessions", async () => {
  const listModels = vi.fn(async () => ["deepseek-flash", "deepseek-v5-preview"]);
  runtime = new DeepSeekRuntime(store, profiles, {
    credentials: { read: () => "test-key" },
    client: (key) => deepSeekClient(key, mock.baseUrl),
    listModels,
    skills: { home: join(root, "home"), env: {} },
  });
  expect((await runtime.choices(profiles[0]!.id)).models.map((m) => m.id)).toEqual(["deepseek-flash", "deepseek-v4-pro"]);
  const refreshed = await runtime.choices(profiles[0]!.id, true);
  expect(listModels).toHaveBeenCalledWith("test-key");
  expect(refreshed.models.map((m) => m.id)).toEqual(["deepseek-flash", "deepseek-v5-preview"]);
  expect(refreshed.models[0]).toMatchObject({ id: "deepseek-flash", label: "DeepSeek Flash", isDefault: true });
  // Persisted across reads without calling remote again.
  expect((await runtime.choices(profiles[0]!.id)).models.map((m) => m.id)).toEqual(["deepseek-flash", "deepseek-v5-preview"]);
  expect(listModels).toHaveBeenCalledTimes(1);
});
