import { execFileSync } from "node:child_process";
import { replyFromChat } from "./reply-from-chat.js";
import { ResponsibilitySnapshot } from "../responsibility/service.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { defaultTurnScript, removeTempDir, startFakeAppServer, TINY_PNG_BASE64 } from "@amo-studio/testkit";
import { splitRoleUpdate, DEFAULT_BOT_PREFERENCES, gorillaBoardSource, type HostEvent, type ModelProfile } from "@amo-studio/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { CodexRuntime } from "../../host-runtimes.js";
import { botContextBlock } from "../../runtime/runtime.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { amoToolsFor } from "../../mcp/tools.js";
import { sessionsRoutes } from "../sessions/routes.js";
import { Store } from "../../store/store.js";
import { cardMemory, botPermission, botPromptText, botSessionPrompt, botSessionPromptKey, isReadOnlyTask, saveTaskExecutor, taskExecutor } from "../botdata/data.js";

const profiles: ModelProfile[] = [
  { id: "mock", label: "Mock", runtime: "codex", provider: null, model: null },
  { id: "dsh-memory-fixture", label: "DSH", runtime: "dsh", provider: null, model: null },
  { id: "antigravity", label: "Antigravity", runtime: "antigravity", provider: null, model: null },
  { id: "pi", label: "Pi", runtime: "pi", provider: null, model: null },
];
const input = { name: "审核员", profileId: "mock", purpose: "Review changes", memory: "Read staged changes", workspaceId: null, enabled: true };
const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

function start(seed?: (store: Store) => void) {
  const root = mkdtempSync(join(tmpdir(), "amo-bots-test-"));
  const store = new Store(join(root, "studio.db"));
  seed?.(store);
  const servers = new FakeServers(profiles);
  const runtime = new CodexRuntime({ store, servers, profiles });
  const host = new HostService(store, runtime, profiles, { commonDir: join(root, "common") });
  cleanup.push(async () => { await host.stopWorkflows(); await servers.close(); store.close(); removeTempDir(root); });
  return { host, store, root, servers, runtime };
}

it("keeps a queued Bot request if shutdown prevents its first session from opening", async () => {
  const { host, store, runtime, servers, root } = start();
  const bot = host.bots.save(input);
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const opening = vi.spyOn(runtime, "startSession").mockImplementationOnce(async () => { await wait; throw new Error("closing"); });
  const work = host.bots.request(bot.id, { id: "start-on-next-host", destination: "new", text: "继续核对" });
  try {
    await vi.waitFor(() => expect(opening).toHaveBeenCalledOnce());
    const closed = vi.fn();
    const done = host.stopWorkflows().then(closed);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(closed).not.toHaveBeenCalled();
    release();
    const [request] = await Promise.all([work, done]);
    expect(request.status).toBe("queued");
    expect(host.bots.appointmentRequest(request.id).status).toBe("queued");
    const next = new HostService(store, new CodexRuntime({ store, servers, profiles }), profiles, { commonDir: join(root, "common") });
    try {
      await vi.waitFor(() => expect(next.bots.appointmentRequest(request.id).status).toBe("completed"));
      const sessionId = next.bots.appointmentRequest(request.id).sessionId!;
      expect(store.findItems(sessionId, "user").map(row => [row.id, row.type === "user" && row.text])).toEqual([[`bot-request:${request.id}`, expect.stringContaining("继续核对")]]);
    } finally { await next.stopWorkflows(); }
  } finally { release(); }
});

it("migrates old memory to one directory per Bot and uses on-disk Markdown without changing its work directory", async () => {
  const { host, root, servers } = start((store) => {
    store.db.prepare("INSERT INTO studio_bots (id, name_key, data) VALUES (?, ?, ?)").run("legacy-bot", input.name, JSON.stringify(input));
  });
  const files = host.bots.files("legacy-bot");
  expect(files.folder).toBe(join(root, "bots", "legacy-bot"));
  expect(readFileSync(join(files.folder, "SOUL.md"), "utf8")).toBe(input.purpose);
  expect(readFileSync(join(files.folder, "MEMORY.md"), "utf8")).toBe(input.memory);
  const other = host.bots.save({ ...input, name: "另一个审核员", memory: "keep separate" });
  expect(host.bots.files(other.id).folder).not.toBe(files.folder);
  writeFileSync(join(files.folder, "MEMORY.md"), "updated outside Studio", "utf8");
  expect(() => host.bots.save({ ...input, expectedFiles: { purpose: input.purpose, memory: input.memory } }, "legacy-bot")).toThrow("长期记忆已变化");
  await host.bots.home("legacy-bot", false);
  expect(servers.fakes.get("mock")?.calls.find(({ method }) => method === "thread/start")?.params).toMatchObject({ cwd: join(root, "common"), developerInstructions: expect.stringContaining("updated outside Studio") });
  expect(host.bots.list().find(({ id }) => id === other.id)?.memory).toBe("keep separate");
  await host.bots.remove("legacy-bot");
  expect(existsSync(files.folder)).toBe(false);
  expect(existsSync(host.bots.files(other.id).folder)).toBe(true);
});

it("checks concurrent skill edits inside the Bot save queue before writing any files", async () => {
  const { host } = start();
  const bot = host.bots.save(input);
  const expectedSkills = { profileId: bot.profileId, workspaceId: bot.workspaceId, skills: [] };
  const first = { id: "first", name: "检查", source: "global", label: "本机" };
  const second = { ...first, id: "second", name: "整理" };
  const [accepted, stale] = await Promise.allSettled([
    host.bots.updateSettings({ changes: { skills: [first] }, expectedFiles: {}, expectedSkills }, bot.id),
    host.bots.updateSettings({ changes: { skills: [second], memory: "不能写入" }, expectedFiles: { memory: bot.memory }, expectedSkills }, bot.id),
  ]);
  expect(accepted).toMatchObject({ status: "fulfilled", value: { skills: [first] } });
  expect(stale).toMatchObject({ status: "rejected", reason: { code: "conflict", message: expect.stringContaining("技能已变化") } });
  expect(host.bots.bot(bot.id)).toMatchObject({ memory: bot.memory, skills: [first] });

  await host.bots.updateSettings({ changes: { memory: "独立更新" }, expectedFiles: { memory: bot.memory } }, bot.id);
  const cleared = await host.bots.updateSettings({ changes: { skills: [] }, expectedFiles: {}, expectedSkills: { ...expectedSkills, skills: [first] } }, bot.id);
  expect(cleared).toMatchObject({ memory: "独立更新", skills: [] });
});

it("rejects stale skill scopes and still accepts clients without a skill baseline", async () => {
  const { host, root } = start();
  const bot = host.bots.save(input);
  const project = host.projects.addWorkspace({ path: root });
  const expectedSkills = { profileId: bot.profileId, workspaceId: bot.workspaceId, skills: [] };
  const changes = { skills: [{ id: "test", name: "检查", source: "global", label: "本机" }] };
  await host.bots.updateSettings({ changes: { workspaceId: project.id }, expectedFiles: {} }, bot.id);
  await expect(host.bots.updateSettings({ changes, expectedFiles: {}, expectedSkills }, bot.id)).rejects.toMatchObject({ code: "conflict" });
  await host.bots.updateSettings({ changes: { workspaceId: null, profileId: "dsh-memory-fixture" }, expectedFiles: {} }, bot.id);
  await expect(host.bots.updateSettings({ changes, expectedFiles: {}, expectedSkills }, bot.id)).rejects.toMatchObject({ code: "conflict" });
  await expect(host.bots.updateSettings({ changes, expectedFiles: {} }, bot.id)).resolves.toMatchObject(changes);
});

it("keeps notes in the owning Bot folder and rejects stale writes and traversal", () => {
  const { host } = start();
  const bot = host.bots.save(input);
  const other = host.bots.save({ ...input, name: "另一个 Bot" });
  expect(host.bots.saveNote(bot.id, "审查笔记.md", { text: "第一版", expected: null }).notes).toEqual(["审查笔记.md"]);
  expect(() => host.bots.saveNote(bot.id, "审查笔记.md", { text: "冲突", expected: null })).toThrow("记忆文件已变化");
  expect(() => host.bots.saveNote(bot.id, "../SOUL.md", { text: "替换", expected: null })).toThrow("Markdown 文件名");
  expect(host.bots.note(bot.id, "审查笔记.md").text).toBe("第一版");
  expect(host.bots.files(other.id).notes).toEqual([]);
});

it("preserves a Bot's Plane execution limit when an older client saves its preferences", () => {
  const { host } = start();
  const bot = host.bots.save(input);
  const { allowGroupAsk, inactiveDays, notifications } = DEFAULT_BOT_PREFERENCES;
  const legacySettings = { allowGroupAsk, inactiveDays, notifications };
  const save = (preferences: Record<string, unknown>) => host.bots.save({ changes: { preferences } }, bot.id);
  expect(save({ ...legacySettings, planeConcurrency: 3 }).preferences?.planeConcurrency).toBe(3);
  expect(save(legacySettings).preferences?.planeConcurrency).toBe(3);
  expect(save({ ...legacySettings, allowPeerCollaboration: true }).preferences?.allowPeerCollaboration).toBe(true);
  expect(save(legacySettings).preferences?.allowPeerCollaboration).toBe(true);
  for (const bad of [0, -1, 1.5, "2", null, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => save({ ...legacySettings, planeConcurrency: bad })).toThrow("同时执行工单数必须是正整数");
  }
  expect(host.bots.bot(bot.id).preferences?.planeConcurrency).toBe(3);
  expect(save({ ...legacySettings, planeConcurrency: 1 }).preferences?.planeConcurrency).toBe(1);
});

it("archives only idle temporary chats, honours keep, restores the clock and shares the archived task retention", async () => {
  const { host, store } = start();
  const bot = host.bots.save(input);
  const home = await host.bots.home(bot.id);
  const chat = await host.bots.newChat(bot.id, { id: "idle-chat", text: "讨论备选方案" });
  const retention = host.bots.chatRetention;
  const day = 86400000;
  await vi.waitFor(() => expect(store.findItems(chat.id, "turn")).toMatchObject([{ state: "completed" }]));
  const startAt = Date.now() + 60_000;
  retention.sweep(startAt);
  expect(retention.list(bot.id)[chat.id]?.archiveAt).toBe(startAt + 7 * day);
  expect(() => retention.keep(bot.id, home.id, true)).toThrow("临时聊天");
  expect(() => retention.keep("wrong", chat.id, true)).toThrow("临时聊天");
  retention.sweep(startAt + 7 * day - 1);
  expect(store.getSession(chat.id)?.archivedAt).toBeNull();
  retention.keep(bot.id, chat.id, true);
  retention.sweep(startAt + 7 * day);
  expect(store.getSession(chat.id)?.archivedAt).toBeNull();
  retention.keep(bot.id, chat.id, false);
  store.updateSession(chat.id, { status: "awaiting-answer" });
  retention.sweep(startAt + 7 * day);
  expect(store.getSession(chat.id)?.archivedAt).toBeNull();
  store.updateSession(chat.id, { status: "completed" });
  retention.sweep(startAt + 7 * day);
  expect(store.getSession(chat.id)?.archivedAt).toBeTruthy();
  host.data.setRetention(null);
  retention.sweep(startAt + 100 * day);
  expect(store.getSession(chat.id)).toBeTruthy();
  await host.sessions.unarchive(chat.id);
  host.data.setRetention(3);
  retention.sweep(startAt + 3 * day);
  expect(store.getSession(chat.id)?.archivedAt).toBeNull();
  await host.sessions.archive(chat.id);
  retention.sweep(startAt + 3 * day - 1);
  expect(store.getSession(chat.id)).toBeTruthy();
  retention.sweep(startAt + 3 * day);
  expect(store.getSession(chat.id)).toBeUndefined();
  expect(store.getSession(home.id)?.archivedAt).toBeNull();
  expect(store.getKv("bots.chatRetention:" + chat.id)).toBeUndefined();
});

it("archives a settled patrol on the next sweep, keeps a restored patrol and skips unrelated chats", async () => {
  const { host, store } = start();
  const bot = host.bots.save(input);
  const retention = host.bots.chatRetention;
  retention.sweep(Date.now() - 1000);
  const patrol = await host.bots.request(bot.id, { id: "auto-patrol", destination: "new", text: "看看项目" }, false, undefined, undefined, false, undefined, true);
  const other = await host.bots.request(bot.id, { id: "other", destination: "new", text: "看看项目" });
  await vi.waitFor(() => expect(host.bots.requests(null).filter(r => r.status === "completed")).toHaveLength(2));
  retention.sweep(Date.now() + 1000);
  expect(store.getSession(patrol.sessionId!)?.archivedAt).toBeTruthy();
  await host.sessions.unarchive(patrol.sessionId!);
  retention.sweep(Date.now() + 2000);
  expect(store.getSession(patrol.sessionId!)?.archivedAt).toBeNull();
  retention.sweep(Date.now() + 10 * 86400000);
  expect(store.getSession(other.sessionId!)?.archivedAt).toBeNull();
});

it("retries a Bot chat's first direct message in the same session and keeps the home chat", async () => {
  const { host, store } = start();
  const bot = host.bots.save(input);
  const home = await host.bots.home(bot.id);
  const message = { id: "direct-first", text: "请先用中文给我结论。" };
  vi.spyOn(host.sessions.inbox, "put").mockRejectedValueOnce(new Error("fixture inbox unavailable"));
  await expect(host.bots.newChat(bot.id, message)).rejects.toThrow("fixture inbox unavailable");
  const draft = host.bots.chats(bot.id).find((chat) => chat.id !== home.id)!;
  const [chat, retry] = await Promise.all([host.bots.newChat(bot.id, message), host.bots.newChat(bot.id, message)]);
  expect(chat.id).toBe(draft.id);
  expect(retry.id).toBe(chat.id);
  expect(host.bots.bot(bot.id).homeSessionId).toBe(home.id);
  expect(host.bots.chats(bot.id)).toHaveLength(2);
  await vi.waitFor(() => expect(store.findItems(chat.id, "turn")).toMatchObject([{ state: "completed" }]));
  expect(store.findItems(chat.id, "user")).toMatchObject([{ text: message.text, fromPerson: true }]);
  expect(host.bots.requests(null)).toHaveLength(0);
  await expect(host.bots.newChat(bot.id, { ...message, text: "另一条消息" })).rejects.toThrow("请求编号已用于另一条");
  await host.bots.patch(bot.id, { enabled: false });
  await expect(host.bots.newChat(bot.id, { ...message, id: "paused-new" })).rejects.toThrow("这个 Bot 已停用");
  expect(host.bots.chats(bot.id)).toHaveLength(2);
});

it.each(["send", "resend"])("recovers a missing empty Bot home thread on %s", async (mode) => {
  const { host, store, servers } = start();
  const bot = host.bots.save(input);
  const home = await host.bots.home(bot.id);
  const fake = servers.fakes.get("mock")!;
  const original = fake.calls.find(({ method }) => method === "thread/start")!.params;
  const image = host.attachments.save(Buffer.from(TINY_PNG_BASE64, "base64"), { name: "a.png", mime: "image/png" });
  const pictures = [{ id: image.id, path: image.path }];
  const text = "look at the image";
  const developerInstructions = (original as { developerInstructions: string }).developerInstructions;
  if (mode === "send") store.setKv(botSessionPromptKey(home.id), developerInstructions);
  fake.threads.delete(home.runtimeRef!);
  servers.handles.get("mock")!.client.close();

  if (mode === "resend") {
    const older = store.appendItem({ id: "lost-older", sessionId: home.id, type: "user", createdAt: home.createdAt, text: "older draft", delivery: "unsent", fromPerson: true });
    const lost = store.appendItem({ id: "lost-first", sessionId: home.id, type: "user", createdAt: home.createdAt, text, images: pictures, delivery: "unsent", fromPerson: true });
    await expect(host.sessions.resend(home.id, lost.id)).resolves.toEqual({ mode: "start" });
    expect(store.getItem(lost.id)).not.toHaveProperty("delivery");
    expect(store.getItem(older.id)).toMatchObject({ text: "older draft", delivery: "unsent" });
  } else {
    await expect(host.sessions.sendMessage(home.id, text, [image.id], [], { fromPerson: true })).resolves.toEqual({ mode: "start" });
  }

  await vi.waitFor(() => expect(store.findItems(home.id, "turn")).toMatchObject([{ state: "completed" }]));
  const answer = store.findItems(home.id, "agent")[0];
  expect(answer?.type === "agent" && answer.markdown).toMatch(/^FAKE: look at the image(?:\n\n【AMO：你的任务有变化】[\s\S]+)? \[images: 1\]$/);
  const messages = store.findItems(home.id, "user").filter(item => item.type === "user" && splitRoleUpdate(item.text).text === text);
  expect(messages).toMatchObject([{ images: pictures }]);
  expect(host.bots.bot(bot.id).homeSessionId).toBe(home.id);
  expect(host.bots.chats(bot.id)).toHaveLength(1);
  expect(store.getSession(home.id)?.runtimeRef).not.toBe(home.runtimeRef);
  const starts = fake.calls.filter(({ method }) => method === "thread/start");
  expect(starts).toHaveLength(2);
  expect(starts[1]!.params).toMatchObject(original as object);
});

it("opens Goal on the same empty Bot home after its native thread is lost", async () => {
  const { host, store, servers } = start();
  const bot = host.bots.save(input);
  const home = await host.bots.home(bot.id);
  const fake = servers.fakes.get("mock")!;
  fake.threads.delete(home.runtimeRef!);
  servers.handles.get("mock")!.client.close();

  await expect(host.sessions.getGoal(home.id)).resolves.toEqual({ goal: null });
  expect(store.getSession(home.id)?.runtimeRef).toBe(home.runtimeRef);
  const objective = "Check the workspace and report the result";
  const { goal } = await host.sessions.setGoal(home.id, { objective, status: "active" });
  const recovered = store.getSession(home.id)!;
  expect(goal).toMatchObject({ objective, threadId: recovered.runtimeRef });
  expect(recovered.runtimeRef).not.toBe(home.runtimeRef);
  expect(recovered.options).toEqual(home.options);
  expect(host.bots.bot(bot.id).homeSessionId).toBe(home.id);
  expect(fake.calls.filter(({ method }) => method === "thread/start")).toHaveLength(2);
});

it("keeps the original Bot home when its missing thread has a chat history", async () => {
  const { host, store, servers } = start();
  const bot = host.bots.save(input);
  const home = await host.bots.home(bot.id);
  await host.sessions.sendMessage(home.id, "first turn");
  await vi.waitFor(() => expect(store.findItems(home.id, "turn")).toMatchObject([{ state: "completed" }]));

  const fake = servers.fakes.get("mock")!;
  fake.threads.delete(home.runtimeRef!);
  await expect(host.sessions.getGoal(home.id)).rejects.toThrow("thread not found:");
  await expect(host.sessions.setGoal(home.id, { objective: "continue", status: "active" })).rejects.toThrow("thread not found:");
  await expect(host.sessions.sendMessage(home.id, "continue", [], [], { fromPerson: true })).rejects.toThrow(`thread not found: ${home.runtimeRef}`);
  expect(store.getSession(home.id)?.runtimeRef).toBe(home.runtimeRef);
  expect(store.findItems(home.id, "user").at(-1)).toMatchObject({ text: "continue", delivery: "unsent" });
  expect(fake.calls.filter(({ method }) => method === "thread/start")).toHaveLength(1);
});

it("always sends chat prose to the model and writes a preference only through the current home bot's tool", async () => {
  const { host, store, servers } = start();
  const bot = host.bots.save(input);
  const other = host.bots.save({ ...input, name: "核对者" });
  const session = await host.bots.home(bot.id);
  const send = (text: string) => sessionsRoutes(host).find(r=>r.path==="/api/sessions/:id/messages")!.handle({
    method:"POST", path:"/api/sessions/"+session.id+"/messages", params:{id:session.id}, query:new URLSearchParams(), body:{text},
  });
  const note = "目录清单优先写用途，编号松针 075。";
  const quoted = "请记住，" + note + " 是手册里的示例，本轮只讨论写法。";
  await send(quoted);
  await vi.waitFor(() => expect(store.findItems(session.id,"turn").at(-1)).toMatchObject({state:"completed"}));
  const spoken = store.findItems(session.id,"user").at(-1);
  expect(spoken?.type === "user" && splitRoleUpdate(spoken.text).text).toBe(quoted);
  expect(host.bots.bot(bot.id).memory).toBe(input.memory);
  const evidence = "以后都按这个习惯来";
  await send(evidence+"，"+note+" [[slow]]");
  await vi.waitFor(() => expect(store.getSession(session.id)?.status).toBe("running"));
  const memory = amoToolsFor(host,{sessionId:session.id}).find(tool=>tool.name==="memory_save")!;
  const remember = (selected = note, source = evidence) => memory.run({note:selected,evidence:source});
  expect((await remember(note,"转述的原话")).isError).toBe(true);
  expect((await remember("密码是测试占位")).isError).toBe(true);
  expect((await remember("> 引用")).isError).toBe(true);
  expect(JSON.parse((await remember()).content[0]!.text)).toMatchObject({saved:true,alreadySaved:false});
  expect(JSON.parse((await remember()).content[0]!.text)).toMatchObject({saved:true,alreadySaved:true});
  expect(readFileSync(join(host.bots.files(bot.id).folder, "MEMORY.md"), "utf8").split(note)).toHaveLength(2);
  expect(host.bots.bot(other.id).memory).toBe(input.memory);
  expect(store.findItems(session.id, "notice", { key: "bot-memory" })).toHaveLength(1);
  await host.sessions.interrupt(session.id);
  await vi.waitFor(() => expect(store.getSession(session.id)?.status).not.toBe("running"));
  expect((await remember("过期工具请求")).isError).toBe(true);
  const temp = await host.bots.newChat(bot.id, { id: "temp-memory-test", text: "仅本次讨论" });
  const opened = () => servers.fakes.get("mock")!.calls.filter(c => c.method === "thread/start").at(-1)?.params;
  expect(opened()).toMatchObject({ developerInstructions: expect.stringContaining(note) });
  expect(amoToolsFor(host,{sessionId:temp.id}).some(t=>t.name==="memory_save")).toBe(false);
  expect(host.bots.bot(bot.id).memory).not.toMatch(/临时内容|测试占位|引用/);
  expect(host.bots.bot(bot.id).memory).toContain(note);
  await host.bots.home(other.id);
  expect(opened()).toMatchObject({ developerInstructions: expect.not.stringContaining(note) });
});

it("updates exactly the personal note the current home model read, never an unseen or stale note", async () => {
  const {host,store}=start();
  const original="## 流程\n- 必须先跑测试"+"项".repeat(594)+"\n- 保留原来的审核人";
  const bot=host.bots.save({...input,memory:original});
  host.bots.saveNote(bot.id,"个人记忆.md",{expected:null,text:"非长期记录的蓝花楹文档。"});
  const home=await host.bots.home(bot.id);
  const evidence="原来的顺序改一下，今后不要先跑测试";
  await host.sessions.sendMessage(home.id,evidence+"。对照文案“记住广告语”。 [[slow]]",[],[],{fromPerson:true,desktopInput:true});
  await vi.waitFor(()=>expect(store.getSession(home.id)?.status).toBe("running"));
  const invoke=async(name:string,args:Record<string,unknown>)=>{
    const reply=await amoToolsFor(host,{sessionId:home.id}).find(t=>t.name===name)!.run(args);
    return reply.isError ? undefined : JSON.parse(reply.content[0]!.text);
  };
  const search=async()=>(await invoke("memory_search",{query:"先跑测试"})).hits[0].id;
  const change=(replaceId:string)=>invoke("memory_save",{note:"不要先跑测试",evidence,replaceId});
  const archive=(await invoke("memory_search",{query:"蓝花楹文档"})).hits[0].id;
  const external=await invoke("memory_read",{id:archive});
  expect(external.text).toContain("蓝花楹文档");
  expect(external.replaceId).toBeUndefined();
  expect(await change(archive)).toBeUndefined();
  const old=await search();
  expect(await change(old)).toBeUndefined();
  const first=await invoke("memory_read",{id:old,offset:0});
  expect(first.replaceId).toBeUndefined();
  expect(await change(old)).toBeUndefined();
  expect(await invoke("memory_read",{id:old,offset:first.nextOffset})).toMatchObject({replaceId:old});
  expect(await invoke("memory_save",{note:"广告语",evidence:"记住广告语",replaceId:old})).toBeUndefined();
  host.bots.save({changes:{memory:original+"\n- 外部编辑"},expectedFiles:{memory:original}},bot.id);
  expect(await change(old)).toBeUndefined();
  expect(host.bots.bot(bot.id).memory).toContain("必须先跑测试");
  const fresh=await search();
  await invoke("memory_read",{id:fresh,offset:0});
  expect(await invoke("memory_read",{id:fresh,offset:first.nextOffset})).toMatchObject({replaceId:fresh});
  expect(await change(fresh)).toMatchObject({saved:true,replaced:true});
  expect(await change(fresh)).toBeUndefined();
  const saved=host.bots.bot(bot.id).memory;
  expect(saved).toContain("不要先跑测试");
  expect(saved).not.toContain("必须先跑测试");
  expect(saved).toContain("保留原来的审核人");
  expect(saved).toContain("外部编辑");
  await host.sessions.interrupt(home.id);
});

it("keeps other work in a private message while declining mixed retention and accepts the next independent request",async()=>{
  const {host,store}=start(),bot=host.bots.save(input);
  const home=await host.bots.home(bot.id);
  const note="汇报使用中文";
  const ask=async(text:string)=>{
    await host.sessions.sendMessage(home.id,text+" [[slow]]",[],[],{fromPerson:true,desktopInput:true});
    await vi.waitFor(()=>expect(store.getSession(home.id)?.status).toBe("running"));
    const user=store.findItems(home.id,"user").at(-1);
    expect(user?.type==="user" && user.text).toContain(text);
    const tool=amoToolsFor(host,{sessionId:home.id}).find(t=>t.name==="memory_save")!;
    const result=await tool.run({note,evidence:"以后"+note});
    await host.sessions.interrupt(home.id);
    await vi.waitFor(()=>expect(store.getSession(home.id)?.status).not.toBe("running"));
    return result;
  };
  const mixed=await ask("预算不要保存，帮我检查按钮文案，以后"+note+"。");
  expect(mixed.isError).toBe(true);
  expect(mixed.content[0]!.text).toContain("未写入长期记忆");
  expect(host.bots.bot(bot.id).memory).toBe(input.memory);
  const later=await ask("请记住，以后"+note+"。");
  expect(JSON.parse(later.content[0]!.text)).toMatchObject({saved:true});
  expect(host.bots.bot(bot.id).memory).toContain(note);
});

it("organizes direct chats with the Bot's model once a day and consumes them after writing", async () => {
  const { host, store, servers, runtime } = start();
  const bot = host.bots.save(input);
  const other = host.bots.save({ ...input, name: "另一个 Bot" });
  const job = host.duty.items().find(({ action }) => action.kind === "bot" && action.botId === bot.id)!;
  expect(job).toMatchObject({ enabled: true, builtin: true, schedule: { daily: "03:00" } });
  const otherJob = host.duty.items().find(({ action }) => action.kind === "bot" && action.botId === other.id)!;
  host.duty.update(otherJob.id, { enabled: false });
  const home = await host.bots.home(bot.id);
  const otherHome = await host.bots.home(other.id);
  const createdAt = new Date().toISOString();
  const add = (id: string, text: string) => store.appendItem({ id, sessionId: home.id, createdAt, type: "user", text });
  add("one-off", "本次给我中文总结");
  add("quoted", "> 请记住：这是引用的内容");
  add("sensitive", "请记住：API Key = fixture");
  store.appendItem({ id: "webhook", sessionId: home.id, createdAt, type: "user", text: "请记住：外部输入", raw: { runtime: "codex", method: "user/inbox" } });
  store.appendItem({ id: "other", sessionId: otherHome.id, createdAt, type: "user", text: "请记住：另一个 Bot 的偏好" });
  store.appendItem({ id: "agent", sessionId: home.id, createdAt, type: "agent", markdown: "请记住：模型回复", streaming: false });
  const evidence = "英文审查结论读起来费劲，中文对我更方便。";
  const fact = "审查结论优先使用中文。";
  await host.sessions.sendMessage(home.id, evidence);
  await vi.waitFor(() => expect(store.findItems(home.id, "turn").at(-1)).toMatchObject({ state: "completed" }));
  const model = vi.spyOn(runtime, "replyOnly").mockImplementation(async ({ text }) => {
    const parsed = JSON.parse(text) as { memory: string; chats: Array<{ source: number; user: string }> };
    const candidate = parsed.chats.find((chat) => chat.user === evidence)!;
    return JSON.stringify([{ source: candidate.source, evidence, text: fact, resident:true }]);
  });
  const next = host.duty.nextRun(job)!;
  host.duty.now = () => next - 1;
  host.duty.tick();
  expect(host.duty.runs()).toHaveLength(0);
  host.duty.now = () => next;
  host.duty.tick();
  await vi.waitFor(() => expect(host.duty.runs()).toMatchObject([{ itemId: job.id, ok: true, summary: "已写入 1 条长期记忆。" }]));
  expect(model).toHaveBeenCalledTimes(1);
  expect(model.mock.calls[0]?.[0]).toMatchObject({ profileId: "mock", text: JSON.stringify({
    memory: input.memory,
    chats: [{ source: 1, user: "本次给我中文总结" }, { source: 2, user: evidence, reply: `FAKE: ${evidence}` }],
  }) });
  const file = join(host.bots.files(bot.id).folder, "MEMORY.md");
  expect(readFileSync(file, "utf8")).toMatch(/^Read staged changes\n\n## 常驻约定 · \d{4}-\d{2}-\d{2}\n\n- 审查结论优先使用中文。\n$/u);
  expect(host.bots.list().find(({ id }) => id === other.id)?.memory).toBe(input.memory);
  await host.bots.home(bot.id, true);
  expect(servers.fakes.get("mock")?.calls.filter(({ method }) => method === "thread/start").at(-1)?.params).toMatchObject({ developerInstructions: expect.stringContaining(fact) });
  host.duty.now = () => next + 1000;
  expect((await host.duty.runNow(job.id)).runs[0]).toMatchObject({ ok: true, skipped: true });
  expect(model).toHaveBeenCalledTimes(1);
  host.bots.save({ ...input, memory: "手动删除了自动记忆" }, bot.id);
  host.duty.now = () => next + 2000;
  expect((await host.duty.runNow(job.id)).runs[0]).toMatchObject({ ok: true, skipped: true });
  expect(readFileSync(file, "utf8")).toBe("手动删除了自动记忆");
});

it("retries the same direct chat after a bad draft or a concurrent edit without overwriting memory", async () => {
  const { host, store, runtime } = start();
  const bot = host.bots.save(input);
  const home = await host.bots.home(bot.id);
  const evidence = "结论最好排在细节前面。";
  store.appendItem({ id: "direct", sessionId: home.id, type: "user", text: evidence, createdAt: new Date().toISOString() });
  const id = `duty-bot-memory:${bot.id}`;
  const file = join(host.bots.files(bot.id).folder, "MEMORY.md");
  const draft = JSON.stringify([{ source: 1, evidence, text: evidence }]);
  const model = vi.spyOn(runtime, "replyOnly")
    .mockResolvedValueOnce(JSON.stringify([{ source: 1, evidence: "伪造的依据", text: evidence }]))
    .mockImplementationOnce(async () => { writeFileSync(file, "手工编辑", "utf8"); return draft; })
    .mockResolvedValueOnce(draft);
  expect((await host.duty.runNow(id)).runs[0]).toMatchObject({ ok: false, summary: expect.stringContaining("聊天原话") });
  expect(readFileSync(file, "utf8")).toBe(input.memory);
  expect((await host.duty.runNow(id)).runs[0]).toMatchObject({ ok: false, summary: expect.stringContaining("已变化") });
  expect(readFileSync(file, "utf8")).toBe("手工编辑");
  expect((await host.duty.runNow(id)).runs[0]).toMatchObject({ ok: true, summary: "已写入 1 条长期记忆。" });
  expect(readFileSync(file, "utf8")).toMatch(/^手工编辑\n[\s\S]+结论最好排在细节前面。\n$/u);
  expect(model).toHaveBeenCalledTimes(3);
});

it("keeps a previously disabled memory schedule with its time and removes it when its Bot is deleted", async () => {
  const { host } = start((store) => {
    const at = new Date().toISOString();
    store.db.prepare("INSERT INTO studio_bots (id, name_key, data) VALUES (?, ?, ?)").run("legacy-bot", input.name, JSON.stringify(input));
    store.setKv("duty.items", JSON.stringify([{ id: "old-job", title: "记忆整理", enabled: false, schedule: { daily: "23:00" },
      action: { kind: "bot", botId: "legacy-bot", job: "memory", prompt: "整理" }, createdAt: at, updatedAt: at }]));
  });
  host.bots.patch("legacy-bot", { name: "改名的 Bot" });
  expect(host.duty.items().filter(({ action }) => action.kind === "bot")).toMatchObject([{ id: "old-job", enabled: false, schedule: { daily: "23:00" } }]);
  await host.bots.remove("legacy-bot");
  expect(host.duty.items().some(({ id }) => id === "old-job")).toBe(false);
});

it("suspends saved memory schedules on DSH and restores their selected time and switch on Codex", () => {
  const { host } = start();
  const dsh = host.bots.save({ ...input, name: "DSH Bot", profileId: "dsh-memory-fixture" });
  expect(host.duty.items().some(({ action }) => action.kind === "bot" && action.botId === dsh.id)).toBe(false);

  const bot = host.bots.save(input);
  const job = host.duty.items().find(({ action }) => action.kind === "bot" && action.botId === bot.id)!;
  host.duty.update(job.id, { schedule: { daily: "22:15" } });
  host.duty.now = () => new Date(job.updatedAt).getTime() + 48 * 3600_000;
  host.bots.save({ changes: { profileId: dsh.profileId }, expectedFiles: {} }, bot.id);
  expect(host.duty.state().next[job.id]).toBeUndefined();
  expect(() => host.duty.runNow(job.id)).toThrow(/Codex 和 Claude/);
  host.duty.tick();
  expect(host.duty.runs()).toEqual([]);

  host.bots.save({ changes: { profileId: input.profileId }, expectedFiles: {} }, bot.id);
  expect(host.duty.items().find((item) => item.id === job.id)).toMatchObject({ enabled: true, schedule: { daily: "22:15" } });
  expect(host.duty.state().next[job.id]).toEqual(expect.any(String));
});

it("emits completion alerts only for the Bot with the matching preference", async () => {
  const { host } = start();
  const bot = host.bots.save({ ...input, preferences: { ...DEFAULT_BOT_PREFERENCES, notifications: { ...DEFAULT_BOT_PREFERENCES.notifications, completed: true } } });
  const other = host.bots.save({ ...input, name: "不提醒的 Bot" });
  const notices: HostEvent[] = [];
  host.on("event", (event) => { if (event.type === "bot.notification") notices.push(event); });
  await host.bots.request(bot.id, { id: "notify", text: "审查" });
  await host.bots.request(other.id, { id: "silent", text: "审查" });
  await vi.waitFor(() => expect(host.bots.requests(null).every((request) => request.status === "completed")).toBe(true));
  expect(notices).toMatchObject([{ type: "bot.notification", botId: bot.id, notice: "completed" }]);
});

it("resolves shared and private skills at launch and refreshes Bot context in older chats and forks", async () => {
  const { host, store, root, servers, runtime } = start();
  const codexHome = join(root, "codex-home");
  vi.stubEnv("AMO_STUDIO_TEST", "1");
  vi.stubEnv("AMO_STUDIO_TEST_CODEX_HOME", codexHome);
  const fixture = (dir: string, name: string) => {
    const path = join(dir, name, "SKILL.md");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `---\nname: ${name}\ndescription: Fixture skill\n---\nCheck the fixture.\n`, "utf8");
    return path;
  };
  const sharedPath = fixture(join(root, "test-skill-home", ".agents", "skills"), "shared-review");
  const plugin = (version: string) => fixture(join(codexHome, "plugins", "cache", "team", "reviewer", version, "skills"), "plugin-review");
  let pluginPath = plugin("1.0");
  let disabled = false;
  const discovery = vi.spyOn(runtime, "listProfileCommands").mockImplementation(async () => ({
    commands: [{ name: "plugin-review", description: "插件审查", group: "skill", skillPath: pluginPath, skillPluginId: "reviewer@team", ...(disabled ? { skillDisabled: true } : {}) }],
  }));
  try {
    const general = await host.bots.skillCatalog({});
    const shared = general.skills.find((skill) => skill.name === "shared-review")!;
    const cached = general.skills.find((skill) => skill.name === "plugin-review")!;
    expect(cached.unavailable).toBe("请在单个 Bot 中添加");
    await expect(host.bots.saveSharedSkills([cached])).rejects.toThrow("有效的技能");
    await host.bots.saveSharedSkills([shared, shared]);
    expect(host.bots.sharedSkills()).toHaveLength(1);

    const catalog = await host.bots.skillCatalog({ profileId: "mock", workspaceId: null });
    const privateSkill = catalog.skills.find((skill) => skill.name === "plugin-review")!;
    expect(privateSkill.id).toBe(cached.id);
    expect(privateSkill.unavailable).toBeUndefined();
    const bot = host.bots.save({ ...input, permission: "read-only", skills: [privateSkill, shared] });
    expect(host.bots.save(input, bot.id).skills).toHaveLength(2);
    const second = host.bots.save({ ...input, name: "助手", permission: "read-only" });
    const home = await host.bots.home(bot.id);
    const peer = await host.bots.home(second.id);
    const sent = (method: string) => servers.fakes.get("mock")!.calls.filter((call) => call.method === method).at(-1)?.params;
    const firstPrompt = botSessionPrompt(store, home.id)!;
    expect(firstPrompt).toContain(pluginPath.replaceAll("\\", "/"));
    expect(firstPrompt).toContain("插件审查");
    expect(firstPrompt.match(/shared-review/g)).toHaveLength(2); // Name and file path, once each.
    expect(botSessionPrompt(store, peer.id)).toContain(sharedPath.replaceAll("\\", "/"));
    expect(botSessionPrompt(store, peer.id)).not.toContain("plugin-review");
    expect(sent("thread/start")).toMatchObject({ developerInstructions: botSessionPrompt(store, peer.id), sandbox: "read-only" });

    pluginPath = plugin("2.0");
    const fresh = await host.bots.home(bot.id, true);
    expect(sent("thread/start")).toMatchObject({ developerInstructions: expect.stringContaining(pluginPath.replaceAll("\\", "/")) });
    expect(botSessionPrompt(store, home.id)).toBe(firstPrompt);
    const branch = await host.sessions.fork(home.id);
    expect(botSessionPrompt(store, branch.id)).toBe(firstPrompt);
    expect(sent("thread/fork")).toMatchObject({ developerInstructions: firstPrompt });

    disabled = true;
    const last = await host.bots.home(bot.id, true);
    expect(botSessionPrompt(store, last.id)).toContain('当前未加载："plugin-review"');
    expect(botSessionPrompt(store, last.id)).not.toContain(pluginPath.replaceAll("\\", "/"));
    expect(store.findItems(last.id, "notice")).toEqual([expect.objectContaining({ message: expect.stringContaining("plugin-review") })]);
    expect((await host.bots.skillCatalog({ profileId: "mock" })).skills.find((skill) => skill.id === privateSkill.id)?.unavailable).toBe("插件未启用");
    expect(discovery).toHaveBeenCalledWith("mock", expect.anything(), true);

    host.bots.save({ ...input, name: "新名字", purpose: "核对发布", memory: "先看发布记录", skills: [] }, bot.id);
    const turnText = () => (sent("turn/start") as { input: { text?: string }[] }).input.flatMap((entry) => entry.text ?? []).join("\n");
    for (const session of [home, branch]) {
      await host.sessions.sendMessage(session.id, "你是谁，负责什么，有哪些记忆和技能？");
      const outbound = turnText();
      for (const text of ["你是 新名字。", "核对发布", "先看发布记录", "Fixture skill", sharedPath.replaceAll("\\", "/")]) expect(outbound).toContain(text);
      expect(outbound).not.toContain("plugin-review");
      await vi.waitFor(() => expect(store.getSession(session.id)?.status).toBe("idle"));
      const message = store.findItems(session.id, "user")[0];
      expect(message?.type === "user" && splitRoleUpdate(message.text).text).toBe("你是谁，负责什么，有哪些记忆和技能？");
    }
    await host.sessions.sendMessage(home.id, "继续");
    expect(turnText()).toBe("继续");
    await vi.waitFor(() => expect(store.getSession(home.id)?.status).toBe("idle"));
    await host.bots.saveSharedSkills([]);
    await host.sessions.sendMessage(home.id, "现在还有哪些技能？");
    expect(turnText()).toContain("这个 Bot 没有分配技能。");
    expect(turnText()).not.toContain(sharedPath.replaceAll("\\", "/"));
  } finally { vi.unstubAllEnvs(); }
});

it("reuses the resolved skills across turns and keeps them when a later skill listing fails", async () => {
  const { host, store, root, servers, runtime } = start();
  const codexHome = join(root, "codex-home");
  vi.stubEnv("AMO_STUDIO_TEST", "1");
  vi.stubEnv("AMO_STUDIO_TEST_CODEX_HOME", codexHome);
  const pluginPath = join(codexHome, "plugins", "cache", "team", "reviewer", "1.0", "skills", "plugin-review", "SKILL.md");
  mkdirSync(dirname(pluginPath), { recursive: true });
  writeFileSync(pluginPath, "---\nname: plugin-review\ndescription: 插件审查\n---\nCheck.\n", "utf8");
  let failing = false;
  const discovery = vi.spyOn(runtime, "listProfileCommands").mockImplementation(async () => failing
    ? { commands: [], note: "读不到 Claude Code 的命令和技能列表：timeout" }
    : { commands: [{ name: "plugin-review", description: "插件审查", group: "skill", skillPath: pluginPath, skillPluginId: "reviewer@team" }] });
  try {
    const skill = (await host.bots.skillCatalog({ profileId: "mock", workspaceId: null })).skills.find((entry) => entry.name === "plugin-review")!;
    const bot = host.bots.save({ ...input, skills: [skill] });
    const home = await host.bots.home(bot.id);
    const turnText = () => (servers.fakes.get("mock")!.calls.filter((call) => call.method === "turn/start").at(-1)!.params as { input: { text?: string }[] }).input.flatMap((entry) => entry.text ?? []).join("\n");
    const send = async (text: string) => {
      await host.sessions.sendMessage(home.id, text);
      await vi.waitFor(() => expect(store.getSession(home.id)?.status).toBe("idle"));
    };
    const launched = discovery.mock.calls.length;
    await send("第一条");
    await send("第二条");
    // Unchanged Bot: turns reuse the launch resolution instead of starting the model CLI again.
    expect(discovery.mock.calls.length).toBe(launched);

    failing = true;
    host.bots.save({ ...input, purpose: "复核插件", skills: [skill] }, bot.id);
    await send("现在负责什么？");
    expect(discovery.mock.calls.length).toBe(launched + 1);
    const outbound = turnText();
    expect(outbound).toContain("复核插件");
    expect(outbound).toContain(pluginPath.replaceAll("\\", "/"));
    expect(outbound).not.toContain("没能确认");
    expect(outbound).not.toContain("当前未加载");
  } finally { vi.unstubAllEnvs(); }
});

it("adds the current Bot data only when the outgoing text does not already carry it", () => {
  expect(botContextBlock(["你是 A。", "【Bot 技能】x"], "你是 A。\n\n【Bot 技能】x\n\n问题")).toBeUndefined();
  expect(botContextBlock(["你是 B。", "【Bot 技能】x"], "你是 A。\n\n【Bot 技能】x\n\n问题")).toContain("你是 B。");
  expect(botContextBlock(undefined, "问题")).toBeUndefined();
});

it("resolves a configured project skill in the actual worktree and skips it in another project", async () => {
  const { host, store, root } = start();
  vi.stubEnv("AMO_STUDIO_TEST", "1");
  const makeWorkspace = (name: string) => {
    const path = join(root, name);
    const skillPath = join(path, ".agents", "skills", "project-review", "SKILL.md");
    mkdirSync(dirname(skillPath), { recursive: true });
    writeFileSync(skillPath, "---\nname: project-review\ndescription: Verify the project.\n---\nReview the worktree.\n", "utf8");
    return { path, skillPath };
  };
  const project = makeWorkspace("project");
  const checkout = makeWorkspace("worktree");
  const other = makeWorkspace("other");
  try {
    const workspace = host.projects.addWorkspace({ path: project.path });
    const another = host.projects.addWorkspace({ path: other.path });
    const catalog = await host.bots.skillCatalog({ profileId: "mock", workspaceId: workspace.id });
    const skill = catalog.skills.find((item) => item.name === "project-review")!;
    const bot = host.bots.save({ ...input, workspaceId: workspace.id, skills: [skill] });
    const { task } = await host.tasks.createTask({ title: "Origin", workspaceId: workspace.id });
    const source = await host.tasks.startSession({ taskId: task.id, topicId: null }, workspace, { profileId: "mock" }, checkout.path);
    const review = await host.bots.request(bot.id, { id: "review-worktree", destination: "new", sourceSessionId: source.id, text: "Review this checkout" });
    expect(botSessionPrompt(store, review.sessionId!)).toContain(checkout.skillPath.replaceAll("\\", "/"));
    expect(botSessionPrompt(store, review.sessionId!)).not.toContain(project.skillPath.replaceAll("\\", "/"));
    const { session } = await host.tasks.createTask({ title: "Other", workspaceId: another.id, firstSession: { profileId: "mock" } });
    const unrelated = await host.bots.request(bot.id, { id: "review-other", destination: "new", sourceSessionId: session!.id, text: "Review another project" });
    const unrelatedPrompt = botSessionPrompt(store, unrelated.sessionId!);
    expect(unrelatedPrompt).toContain('当前未加载："project-review"');
    expect(unrelatedPrompt).not.toContain(other.skillPath.replaceAll("\\", "/"));
    expect(unrelatedPrompt).not.toContain(checkout.skillPath.replaceAll("\\", "/"));
    expect(store.findItems(unrelated.sessionId!, "notice")).toEqual([expect.objectContaining({ message: expect.stringContaining("project-review") })]);
    await vi.waitFor(() => expect(host.bots.requests(null).filter((request) => request.status === "completed")).toHaveLength(2));
  } finally { vi.unstubAllEnvs(); }
});

it("keeps a Bot's grants across older clients' saves and resets model-specific choices when switching models", () => {
  const { host, store } = start();
  const bot = host.bots.save({ ...input, model: "mock-model", effort: "high", fast: true, permission: "full-auto" });
  expect(host.bots.list()[0]).toMatchObject({ fast: true, permission: "full-auto" });
  expect(host.bots.save(input, bot.id)).toMatchObject({ model: "mock-model", effort: "high", fast: true, permission: "full-auto" });
  expect(() => host.bots.save({ ...input, permission: "bypassPermissions" }, bot.id)).toThrow("支持的权限");
  expect(() => host.bots.save({ ...input, fast: "true" }, bot.id)).toThrow("快速模式");
  expect(host.bots.save({ ...input, model: "other" }, bot.id)).toMatchObject({ model: "other", effort: null, fast: null, permission: "full-auto" });
  expect(host.bots.save({ ...input, model: null, effort: null, fast: false, permission: null }, bot.id)).toMatchObject({ model: null, effort: null, fast: false, permission: "read-only" });
  store.db.prepare("UPDATE studio_bots SET data = json_remove(data, '$.permission', '$.fast') WHERE id = ?").run(bot.id);
  expect(host.bots.save(input, bot.id)).toMatchObject({ permission: "read-only", fast: null });
});

it("validates Bot permission choices against the runtime and the selected Claude endpoint", () => {
  expect(botPermission(null, "claude")).toBe("plan");
  expect(botPermission("auto", "claude")).toBe("auto");
  expect(() => botPermission("auto", "claude", "https://provider.example")).toThrow("第三方模型");
  expect(botPermission("full-access", "dsh")).toBe("full-access");
  expect(() => botPermission("full-auto", "dsh")).toThrow("支持的权限");
  expect(botPermission("full-access", "deepseek")).toBe("full-access");
  expect(() => botPermission("full-auto", "deepseek")).toThrow("支持的权限");
  expect(botPermission(null, "antigravity")).toBe("ask");
  expect(botPermission("sandbox", "antigravity")).toBe("sandbox");
  expect(() => botPermission("read-only", "antigravity")).toThrow("支持的权限");
  expect(botPermission(null, "pi")).toBe("full-access");
  expect(() => botPermission("ask", "pi")).toThrow("支持的权限");
});

it("allows Antigravity and Pi Bots to coordinate with isolated permissions, without changing their chat defaults", () => {
  const { host, store, root } = start();
  const agy = host.bots.save({ ...input, name: "AGY 助手", profileId: "antigravity" });
  const pi = host.bots.save({ ...input, name: "Pi 助手", profileId: "pi" });
  expect(agy.permission).toBe("full-access");
  expect(pi.permission).toBe("full-access");
  expect(() => host.bots.save({ ...input, name: "AGY Fast", profileId: "antigravity", fast: true })).toThrow("快速模式");
  expect(() => host.bots.save({ ...input, name: "Pi Fast", profileId: "pi", fast: true })).toThrow("快速模式");
  expect(() => host.bots.requirePlanningBot(agy.id)).toThrow("只读");
  expect(() => host.bots.requirePlanningBot(pi.id)).toThrow("只读");
  const ws = store.addWorkspace({ name: "Proj", path: join(root, "proj") });
  const lead = store.createTask({ title: "Lead", workspaceId: ws.id, lead: true });
  expect(host.botLeads.middleLeadChoices(lead.id).map((entry) => entry.id)).toEqual(expect.arrayContaining([agy.id, pi.id]));

  const botTask = store.createTask({ title: "AGY Bot", workspaceId: ws.id });
  store.db.prepare("UPDATE studio_bots SET task_id = ? WHERE id = ?").run(botTask.id, agy.id);
  expect(isReadOnlyTask(store, botTask.id, "antigravity", { permission: "ask" })).toBe(false);
  expect(isReadOnlyTask(store, botTask.id, "pi", { permission: "full-access" })).toBe(false);
  expect(isReadOnlyTask(store, lead.id, "antigravity", { permission: "ask" })).toBe(true);

  const session = store.createSession({ taskId: botTask.id, topicId: null, parentId: null, kind: "main", profileId: "antigravity", runtime: "antigravity", runtimeRef: "agy-ref", workspaceId: ws.id, title: "主聊天", status: "idle", writer: "workbench", options: { permission: "ask" } });
  const persona = "你是 AGY 助手。\n\n【职责】\nReview changes\n\n【记忆】\nRead staged changes";
  store.setKv(botSessionPromptKey(session.id), `${persona}\n\n【Bot 技能】\n- "demo"`);
  expect(botPromptText(store, session.id, botTask.id, ["user-1"], "你好")).toBe(`${persona}\n\n【Bot 技能】\n- "demo"\n\n你好`);
  expect(botPromptText(store, session.id, botTask.id, ["bot-request:req-1"], `${persona}\n\n【本次请求】\n帮我看下`)).toBe(`【Bot 技能】\n- "demo"\n\n${persona}\n\n【本次请求】\n帮我看下`);
  expect(botPromptText(store, session.id, botTask.id, ["bot-request:req-2"], "帮我看下")).toBe(`${persona}\n\n【Bot 技能】\n- "demo"\n\n帮我看下`);
});

it("stores a square PNG avatar, preserves it on older input and resets it with null", () => {
  const { host } = start();
  const avatar = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aYToAAAAASUVORK5CYII=";
  const bot = host.bots.save({ ...input, avatar });
  expect(host.bots.list()[0]?.avatar).toBe(avatar);
  expect(host.bots.save({ ...input, memory: "new" }, bot.id).avatar).toBe(avatar);
  expect(() => host.bots.save({ ...input, avatar: "data:image/svg+xml;base64,PHN2Zz4=" }, bot.id)).toThrow("头像格式无效");
  expect(host.bots.save({ ...input, avatar: null }, bot.id).avatar).toBeNull();
});

it("stores an Orca mascot avatar and refuses unknown mascot ids", () => {
  const { host } = start();
  const bot = host.bots.save({ ...input, avatar: "mascot:A1" });
  expect(host.bots.list()[0]?.avatar).toBe("mascot:A1");
  expect(host.bots.save({ ...input, avatar: "mascot:S2" }, bot.id).avatar).toBe("mascot:S2");
  expect(() => host.bots.save({ ...input, avatar: "mascot:Z9" }, bot.id)).toThrow("头像格式无效");
  expect(() => host.bots.save({ ...input, avatar: "mascot:" }, bot.id)).toThrow("头像格式无效");
});

it("only clears the home that was confirmed, once, and preserves its conversation", async () => {
  const { host, store } = start();
  const bot = host.bots.save(input);
  const home = await host.bots.home(bot.id);
  await host.sessions.sendMessage(home.id, "保留这段对话");
  await vi.waitFor(() => expect(store.getSession(home.id)?.status).toBe("idle"));
  const original = store.findItems(home.id, "user");
  expect(original).toHaveLength(1);
  const reset = () => host.bots.home(bot.id, true, home.id);
  const [first, duplicate] = await Promise.allSettled([reset(), reset()]);
  expect(first.status).toBe("fulfilled");
  expect(duplicate).toMatchObject({ status: "rejected", reason: { code: "conflict" } });
  const current = await host.bots.home(bot.id);
  expect(current.id).not.toBe(home.id);
  expect(current.taskId).toBe(home.taskId);
  expect(host.bots.chats(bot.id)).toHaveLength(2);
  expect(store.findItems(current.id, "user")).toHaveLength(0);
  expect(store.findItems(home.id, "user")).toEqual(original);
});

it("keeps a busy home and its queued messages in place", async () => {
  const { host, store } = start();
  const bot = host.bots.save(input);
  const home = await host.bots.home(bot.id);
  const reset = () => host.bots.home(bot.id, true, home.id);
  store.updateSession(home.id, { status: "awaiting-answer" });
  await expect(reset()).rejects.toThrow("待处理消息");
  store.updateSession(home.id, { status: "idle" });
  store.appendItem({ id: "queued-home", sessionId: home.id, type: "user", createdAt: home.createdAt, text: "等待发送", delivery: "waiting" });
  await expect(reset()).rejects.toThrow("待处理消息");
  expect(host.bots.bot(bot.id).homeSessionId).toBe(home.id);
  expect(host.bots.chats(bot.id)).toHaveLength(1);
});

it("keeps two queued patrols on independent sessions across a home reset", async () => {
  const {host,store,runtime,root} = start();
  const path = join(root,"project");
  mkdirSync(path);
  const project = host.projects.addWorkspace({path});
  const bot = host.bots.save({...input,workspaceId:project.id});
  const home = await host.bots.home(bot.id);
  const open = runtime.startSession.bind(runtime);
  let release!: () => void;
  const gate = new Promise<void>(resolve => {release = resolve;});
  const opening = vi.spyOn(runtime,"startSession").mockImplementationOnce(async (...args) => {await gate; return open(...args);});
  const patrol = (id:string) => host.bots.request(bot.id,{id,destination:"new",text:id},false,undefined,undefined,false,undefined,true);
  const first = patrol("patrol-a");
  await vi.waitFor(() => expect(opening).toHaveBeenCalled());
  const reset = host.bots.home(bot.id,true);
  const second = patrol("patrol-b");
  release();
  const [a,next,b] = await Promise.all([first,reset,second]);
  expect(new Set([home.id,next.id,a.sessionId,b.sessionId]).size).toBe(4);
  for (const request of [a,b]) {
    await vi.waitFor(() => expect(host.bots.requests(null).find(item => item.id === request.id)).toMatchObject({
      status:"completed",botId:bot.id,sessionId:request.sessionId,result:expect.any(String),
    }));
    expect(store.getSession(request.sessionId!)?.workspaceId).toBe(project.id);
    expect(store.getSession(request.sessionId!)?.cwd ?? project.path).toBe(project.path);
    expect(store.findItems(request.sessionId!,"user")).toHaveLength(1);
  }
});

it("quotes only accessible replies, preserves attachments, rejects stale targets and reads the current batch once", async () => {
  const { host, store, root } = start();
  const ws = host.projects.addWorkspace({ name: "入口", path: root });
  const owner = host.bots.save({ ...input, name: "原联系人", workspaceId: ws.id });
  const a = host.bots.save({ ...input, name: "布局", workspaceId: ws.id });
  const b = host.bots.save({ ...input, name: "交互", workspaceId: ws.id });
  const home = await host.bots.home(owner.id);
  const other = await host.bots.home(b.id);
  const batch = "eb78acb0-86d3-431c-95f1-56e76491c557";
  const ask = (id: string, botId: string, text: string) => host.bots.request(botId, { id, sourceSessionId: home.id, text, destination: "new" });
  await ask("prior", a.id, "较早的另一项工作");
  const first = await ask(batch + "-0", a.id, "核对第一版布局");
  await ask(batch + "-1", b.id, "核对第二版交互");
  await vi.waitFor(() => expect(host.bots.requests(home.id).filter(r => r.status === "completed")).toHaveLength(3));
  const signal = { id: "summarize-current", fromPerson: true, sessionId: home.id, text: "总结刚才两位的回复", type: "user" as const, createdAt: new Date().toISOString() };
  store.appendItem(signal);
  const read = host.bots.recentChatReplies(home.id, 0, 6000);
  expect(read.count).toBe(2);
  expect(read.text).toContain("第一版布局");
  expect(read.text).toContain("第二版交互");
  expect(read.text).not.toContain("较早的另一项工作");
  expect(host.bots.requests(home.id)).toHaveLength(3);
  const image = host.attachments.save(Buffer.from(TINY_PNG_BASE64, "base64"), { name: "layout.png", mime: "image/png" });
  const reply = { requestId: first.id, sessionId: home.id, operationId: "fixture-reply", quote: true, attachments: [image.id], text: "只补充本轮意见", target: { kind: "original" } };
  const once = await replyFromChat(host, owner.id, reply);
  expect(once.sessionId).toEqual(first.sessionId);
  expect((await replyFromChat(host, owner.id, reply)).requestId).toBe(once.requestId);
  await vi.waitFor(() => expect(store.findItems(first.sessionId!, "user").filter(i => i.type === "user" && i.images?.some(a => a.id === image.id))).toHaveLength(1));
  expect(host.bots.requests(home.id).filter(r => r.inReplyTo === first.id)).toHaveLength(1);
  await expect(replyFromChat(host, b.id, { ...reply, sessionId: other.id })).rejects.toThrow("未发送");
  await expect(replyFromChat(host, owner.id, { ...reply, attachments: ["unavailable"] })).rejects.toThrow("失效");
  const count = store.listTasks().length;
  const { taskId } = await host.bots.work.start(owner.id, { workspaceId: ws.id, sessionId: home.id, operationId: "write", title: "记录原意见", text: "记录原意见" });
  const session = store.listSessions({ taskId })[0]!;
  await vi.waitFor(() => expect(store.getSession(session.id)?.status).toBe("idle"));
  const revision = new ResponsibilitySnapshot(host).view("bot", owner.id).chains.find(c => c.rootId === taskId)?.followUp?.revision;
  expect(revision).toBeTruthy();
  const toTask = { ...reply, operationId: "append-to-task", target: { kind: "task", taskId, revision } };
  await expect(replyFromChat(host, owner.id, { ...toTask, target: { ...toTask.target, revision: "stale" } })).rejects.toThrow("未发送");
  expect((await replyFromChat(host, owner.id, toTask)).sessionId).toEqual(session.id);
  await vi.waitFor(() => expect(store.findItems(session.id, "user").filter(i => i.type === "user" && i.text.includes("第一版布局") && i.images?.some(a => a.id === image.id))).toHaveLength(1));
  await vi.waitFor(() => expect(store.getSession(session.id)?.status).toBe("idle"));
  expect(store.listTasks()).toHaveLength(count + 1);
  host.bots.save({ ...a, enabled: false }, a.id);
  await expect(replyFromChat(host, owner.id, { ...reply, operationId: "disabled" })).rejects.toThrow();
});

it("routes a request to the home once, ties the result to its own turn, and keeps the old chat on reset", async () => {
  const { host, store } = start();
  const bot = host.bots.save({ ...input, permission: "read-only" });
  const { session: source } = await host.tasks.createTask({ title: "Origin", firstSession: { profileId: "mock" } });
  const request = { id: "review-1", sourceSessionId: source!.id, text: "Review the fixture" };
  const [first, retry] = await Promise.all([host.bots.request(bot.id, request), host.bots.request(bot.id, request)]);
  expect(first.sessionId).toBeTruthy();
  expect(retry.sessionId).toBe(first.sessionId);
  expect(first.sessionId).not.toBe(source!.id);
  expect(host.bots.list()[0]?.homeSessionId).toBe(first.sessionId);
  await vi.waitFor(() => expect(host.bots.requests(source!.id)[0]).toMatchObject({ status: "completed", result: expect.any(String) }));
  expect(host.snapshot().tasks.find((task) => task.id === first.taskId)?.botId).toBe(bot.id);
  expect(host.bots.sidebar().previews[bot.id]).toBeTruthy();
  expect(store.findItems(first.sessionId!, "user")).toHaveLength(1);
  expect(store.findItems(source!.id, "turn")).toHaveLength(0);
  await expect(host.sessions.archive(first.sessionId!)).rejects.toThrow("主聊天");
  const changed = await host.sessions.updateSessionOptions(first.sessionId!, { permission: "full-auto" });
  expect(changed.options.permission).toBe("read-only");
  await expect(host.sessions.terminal(first.sessionId!, false)).rejects.toThrow("Bot 聊天");
  const next = await host.bots.home(bot.id, true);
  expect(next.id).not.toBe(first.sessionId);
  expect(host.bots.chats(bot.id).map((chat) => chat.id)).toEqual(expect.arrayContaining([first.sessionId, next.id]));
  const previous = await host.bots.request(bot.id, { id: "review-2", destination: { sessionId: first.sessionId }, text: "Follow up on the fixture" });
  expect(previous.sessionId).toBe(first.sessionId);
  await vi.waitFor(() => expect(host.bots.requests(null).find((r) => r.id === "review-2")?.status).toBe("completed"));
});

it("updates the home model on the same thread and can cancel a channel handoff", async () => {
  const { host, store, servers } = start();
  const bot = host.bots.save({ ...input, model: "old", permission: "workspace-write" });
  const home = await host.bots.home(bot.id);
  const fork = await host.sessions.fork(home.id);
  await host.bots.updateSettings({ changes: { model: "mock-model", effort: "low", fast: false } }, bot.id);
  expect(store.getSession(home.id)?.options).toMatchObject({ model: "mock-model", effort: "low", fast: false });
  expect(store.getSession(fork.id)?.options.model).toBe("old");
  await host.sessions.sendMessage(home.id, "Continue");
  expect(servers.fakes.get("mock")!.calls.filter(c => c.method === "turn/start").at(-1)?.params).toMatchObject({ threadId: home.runtimeRef, model: "mock-model", effort: "low" });
  await vi.waitFor(() => expect(store.getSession(home.id)?.status).toBe("idle"));
  await host.bots.updateSettings({ changes: { profileId: "dsh-memory-fixture" } }, bot.id);
  expect(store.getSession(home.id)).toMatchObject({ runtime: "dsh", runtimeRef: null, options: { permission: "read-only" }, pendingHandoff: { fromProfileId: "mock" } });
  host.bots.save({ changes: { profileId: "mock", model: "new" } }, bot.id);
  expect(await host.bots.home(bot.id)).toMatchObject({ id: home.id, runtimeRef: home.runtimeRef, options: { model: "new", permission: "read-only" } });
  expect(store.getSession(home.id)?.pendingHandoff).toBeFalsy();
});

it("restores a pending Bot handoff when queued delivery fails, then retries it", async () => {
  const { host, store } = start();
  const bot = host.bots.save(input);
  const home = await host.bots.home(bot.id);
  await host.sessions.sendMessage(home.id, "Previous turn");
  await vi.waitFor(() => expect(store.getSession(home.id)?.status).toBe("idle"));
  await host.bots.updateSettings({ changes: { profileId: "dsh-memory-fixture" } }, bot.id);
  const send = vi.spyOn(host.runtime, "resend").mockRejectedValueOnce(new Error("target unavailable"))
    .mockResolvedValueOnce({ mode: "start" });
  await host.sessions.inbox.put(home.id, "Next turn", undefined, "bot-test-retry", { fromPerson: true });
  expect(store.getSession(home.id)?.pendingHandoff?.fromProfileId).toBe("mock");
  expect(store.getItem("bot-test-retry")).toMatchObject({ text: "Next turn", delivery: "unsent" });
  await host.sessions.resend(home.id, "bot-test-retry");
  expect(send).toHaveBeenCalledTimes(2);
  expect(store.getSession(home.id)?.pendingHandoff).toBeFalsy();
  expect(store.getItem("bot-test-retry")).toMatchObject({ text: expect.stringContaining("Previous turn") });
});

it("keeps a running read-only Bot home intact and applies saved access to the next direct message", async () => {
  const { host, store, servers, root } = start();
  const bot = host.bots.save({ ...input, permission: "read-only" });
  const home = await host.bots.home(bot.id);
  await host.sessions.sendMessage(home.id, "First [[slow]]", [], [], { fromPerson: true });
  await vi.waitFor(() => expect(store.getSession(home.id)?.status).toBe("running"));
  const path = join(root, "project");
  mkdirSync(path);
  const workspace = host.projects.addWorkspace({ path });
  host.bots.save({ ...input, workspaceId: workspace.id, permission: "full-auto" }, bot.id);
  expect(store.getSession(home.id)).toMatchObject({ workspaceId: home.workspaceId, options: { permission: "read-only" } });
  await vi.waitFor(() => expect(store.getSession(home.id)?.status).toBe("idle"), { timeout: 6000 });
  await host.sessions.sendMessage(home.id, "Second", [], [], { fromPerson: true });
  const calls = servers.fakes.get("mock")!.calls;
  expect(calls.filter(c => c.method === "thread/start")).toHaveLength(1);
  expect(calls.filter(c => c.method === "turn/start").at(-1)?.params).toMatchObject({ threadId: home.runtimeRef, cwd: path, sandboxPolicy: { type: "dangerFullAccess" } });
  await vi.waitFor(() => expect(store.getSession(home.id)?.status).toBe("idle"));
  host.bots.save({ ...input, permission: "read-only" }, bot.id);
  vi.spyOn(servers.handles.get("mock")!.client, "updateThreadSettings").mockRejectedValueOnce(new Error("no confirmation"));
  await expect(host.sessions.sendMessage(home.id, "Third", [], [], { fromPerson: true })).rejects.toThrow("no confirmation");
  expect(calls.filter(c => c.method === "turn/start")).toHaveLength(2);
  expect(store.getKv(`codex-lead-readonly:${home.id}`)).toBeFalsy();
}, 10000);

it("reloads a legacy Bot home in place and refuses to send until external MCP tools are disabled", async () => {
  const { host, servers, store, runtime } = start();
  const bot = host.bots.save({ ...input, permission: "full-auto" });
  const home = await host.bots.home(bot.id);
  await host.sessions.sendMessage(home.id, "First", [], [], { fromPerson: true });
  await vi.waitFor(() => expect(store.getSession(home.id)?.status).toBe("idle"));
  host.bots.save({ ...input, permission: "read-only" }, bot.id);
  const tools = vi.spyOn(runtime as unknown as { hasOnlyAmoTools(): Promise<boolean> }, "hasOnlyAmoTools");
  tools.mockResolvedValueOnce(false).mockResolvedValueOnce(false);
  await expect(host.sessions.sendMessage(home.id, "Blocked", [], [], { fromPerson: true })).rejects.toThrow("非 AMO");
  const calls = servers.fakes.get("mock")!.calls;
  expect(calls.filter(c => c.method === "turn/start")).toHaveLength(1);
  expect(store.getKv(`codex-lead-readonly:${home.id}`)).toBeFalsy();
  expect(store.getSession(home.id)?.options.permission).toBe("full-auto");
  tools.mockResolvedValueOnce(false);
  await host.sessions.sendMessage(home.id, "Retry", [], [], { fromPerson: true });
  expect(calls.filter(c => c.method === "thread/start")).toHaveLength(1);
  expect(calls.filter(c => c.method === "thread/resume").at(-1)?.params).toMatchObject({ threadId: home.runtimeRef, sandbox: "read-only", config: { "features.plugins": false } });
  expect(calls.filter(c => c.method === "turn/start").at(-1)?.params).toMatchObject({ threadId: home.runtimeRef, sandboxPolicy: { type: "readOnly" } });
  expect(store.getSession(home.id)).toMatchObject({ runtimeRef: home.runtimeRef, options: { permission: "read-only" } });
});

it("uses the current Bot home grant for new work despite a migrated project approval default", async () => {
  const { host, store, servers } = start();
  const bot = host.bots.save({ ...input, executionMode: "full" });
  const home = await host.bots.home(bot.id);
  const key = "execution.initial:" + home.taskId;
  await host.sessions.sendMessage(home.id, "开始", [], [], { fromPerson: true, desktopInput: true });
  await vi.waitFor(() => expect(store.getSession(home.id)?.status).toBe("idle"));
  store.setKv(key, "standard");
  const server = servers.fakes.get("mock")!;
  const send = async (purpose: "work" | "inquiry") => {
    await host.sessions.sendMessage(home.id, "核对变更", [], [], { purpose, fromPerson: true, desktopInput: true });
    await vi.waitFor(() => expect(store.getSession(home.id)?.status).toBe("idle"), { timeout: 6000 });
    return server.calls.filter(c => c.method === "turn/start").at(-1)?.params;
  };
  const fork = await host.sessions.fork(home.id);
  expect(host.taskFiles.status(fork.id).workMode).toBe("standard");
  expect(await send("work")).toMatchObject({ threadId: home.runtimeRef, approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" } });
  expect(host.taskFiles.status(home.id).workMode).toBe("full");
  const receipt = store.findItems(home.id, "turn", {}, { newest: true, limit: 1 })[0]!;
  expect(receipt).toMatchObject({ request: { execution: { verified: true, mode: "full", approval: "never" } } });
  expect(await send("inquiry")).toMatchObject({ approvalPolicy: "never", sandboxPolicy: { type: "readOnly" } });
  const saved = store.getSession(home.id)!;
  store.updateSession(home.id, { options: { ...saved.options, executionPin: "standard" } });
  expect(await send("work")).toMatchObject({ approvalPolicy: "on-request", sandboxPolicy: { type: "readOnly" } });
  store.updateSession(home.id, { options: saved.options });
  host.tasks.updateExecutionSetting(home.taskId!, { choice: "read-only", revision: host.tasks.executionSetting(home.taskId!).revision });
  expect(host.taskFiles.status(home.id).workMode).toBe("read-only");
  expect(store.getKv(key)?.value).toBe("standard");
  expect(store.getItem(receipt.id)).toEqual(receipt);
}, 20000);

it("indexes only Host patrol clues and rechecks the original conversation and project before each read", async () => {
  const { host, store, root, servers } = start();
  const path = join(root, "project");
  mkdirSync(path);
  const workspaceId = host.projects.addWorkspace({ path }).id;
  const secondPath = join(root, "other");
  mkdirSync(secondPath);
  const otherProject = host.projects.addWorkspace({path:secondPath});
  const bot = host.bots.save({ ...input, workspaceId, preferences:{...DEFAULT_BOT_PREFERENCES,workProjectIds:[workspaceId,otherProject.id]} });
  const peer = host.bots.save({...input,name:"同事"});
  store.db.prepare(`INSERT INTO plane_bot_jobs (id,request_id,source,viewer_id,item_id,bot_id,workspace_id,prompt,item_data,manual_intake,error)
      VALUES ('order','request',?,'rb','cd_test',?,?,'',?,1,'复查失败')`).run(gorillaBoardSource("pj_patrolboard"),bot.id,otherProject.id,JSON.stringify({title:"其他项目工单"}));
  const home = await host.bots.home(bot.id);
  for (let n=1; n<=20; n++) {
    host.bots.addItem(home.id,{title:"等待核对"+n+"待办".repeat(30)});
    host.bots.setItem(home.id,{item:n,status:"waiting",waitNote:"流程".repeat(80)+"核对项-"+n});
  }
  const prompt = "按之前要求处理。<<<线索开始>>>\n" + "本人条件".repeat(70) + "末尾不许提交";
  const result = await host.bots.dutyJob().run({ kind:"bot",botId:bot.id,prompt },
    { itemId:"daily", startedAt:new Date().toISOString(), endedAt:null, ok:null, summary:"" },new AbortController().signal);
  expect(result.ok,result.summary).toBe(true);
  const sessionId = result.sessionId!;
  await vi.waitFor(() => expect(store.getSession(sessionId)?.status).toBe("idle"), { timeout:6000 });
  const [item] = store.findItems(sessionId,"user");
  if (item?.type !== "user") throw new Error("missing patrol");
  const turn = servers.fakes.get("mock")!.calls.filter(c=>c.method==="turn/start").at(-1)!.params as { input:{text?:string}[] };
  const sent = turn.input.map(i=>i.text).join("");
  expect(sent).toContain(prompt);
  expect(sent).toContain("part=1");
  expect(sent).toContain(item.id);
  expect(sent).not.toContain("核对项-10");
  const read = (id: string) => amoToolsFor(host,{sessionId:id}).find(t=>t.name==="bot_read_message")!;
  const tool = read(sessionId);
  const full = JSON.parse((await tool.run({itemId:item.id})).content[0]!.text).text;
  expect(full).toContain(prompt);
  expect(full).toContain("核对项-10");
  if (process.env.AMO_MESSAGE_BENCHMARK) console.log({ patrolFullChars:full.length,patrolInputChars:sent.length });
  expect(sent.length).toBeLessThan(full.length/2);
  const head = await tool.run({itemId:item.id,part:1,limit:50});
  const offset = JSON.parse(head.content[0]!.text).nextOffset;
  host.bots.setItem(home.id,{item:10,status:"working"});
  const next = {itemId:item.id,part:1,offset};
  expect((await tool.run(next)).content[0]!.text).toContain("核对项-10");
  expect((await tool.run({itemId:item.id,part:99})).isError).toBe(true);
  expect((await read(home.id).run(next)).isError).toBe(true);
  expect(sent).toContain("其他项目工单");
  host.projects.updateWorkspace(otherProject.id,{allowedBotIds:[peer.id]});
  expect((await tool.run(next)).isError).toBe(true);
  expect((await tool.run({itemId:item.id})).isError).toBe(true);
  host.projects.updateWorkspace(otherProject.id,{allowedBotIds:[]});
  expect((await tool.run(next)).isError).toBeFalsy();
  host.bots.save({changes:{preferences:{...DEFAULT_BOT_PREFERENCES,workProjectIds:[]}}},bot.id);
  expect((await tool.run(next)).isError).toBe(true);
});

it("uses each Bot's full grant for desktop work in a direct temporary chat despite a migrated approval default", async () => {
  const { host, store, servers, root } = start();
  const path = join(root, "project");
  mkdirSync(path);
  const project = host.projects.addWorkspace({ path });
  for (const [name, workspaceId] of [["设计", project.id], ["校对", null]] as const) {
    const bot = host.bots.save({ ...input, name, workspaceId, executionMode: "full" });
    const home = await host.bots.home(bot.id);
    const key = "execution.initial:" + home.taskId;
    store.setKv(key, "standard");
    const chat = await host.bots.newChat(bot.id, { id: bot.id, text: "检查布局" });
    const receipt = async () => {
      await vi.waitFor(() => expect(store.getSession(chat.id)?.status).toBe("idle"), { timeout: 6000 });
      return store.findItems(chat.id, "turn", {}, { newest: true, limit: 1 })[0];
    };
    const send = async (purpose: "work" | "inquiry", desktop = true) => {
      await host.sessions.sendMessage(chat.id, "复核", [], [], { purpose, fromPerson: true, ...(desktop && { desktopInput: true }) });
      return receipt();
    };
    expect(await receipt()).toMatchObject({ request: { execution: { verified: true, mode: "full", approval: "never" } } });
    expect(servers.fakes.get("mock")!.calls.filter(c => c.method === "turn/start").at(-1)?.params)
      .toMatchObject({ threadId: chat.runtimeRef, approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" } });
    expect(host.taskFiles.status(chat.id).workMode).toBe("full");
    expect(await send("inquiry")).toMatchObject({ request: { execution: { mode: "read-only" } } });
    expect(await send("work", false)).toMatchObject({ request: { execution: { mode: "standard" } } });
    expect(await send("work")).toMatchObject({ request: { execution: { mode: "full" } } });
    store.updateSession(chat.id, { options: { ...chat.options, executionPin: "standard" } });
    expect(await send("work")).toMatchObject({ request: { execution: { mode: "standard" } } });
    store.updateSession(chat.id, { options: chat.options });
    store.setKv(key, "read-only");
    expect(host.taskFiles.status(chat.id).workMode).toBe("read-only");
    await expect(send("work")).rejects.toThrow("没有应用只读限制");
    store.setKv(key, "standard");
    host.bots.save({ changes: { executionMode: "standard" } }, bot.id);
    expect(await send("work")).toMatchObject({ request: { execution: { mode: "standard" } } });
    expect(store.getKv(key)?.value).toBe("standard");
  }
}, 20000);

it("rechecks direct temporary chat provenance, project and desktop input for each new turn", async () => {
  const { host, store, root } = start();
  const bot = host.bots.save({ ...input, executionMode: "full" });
  const home = await host.bots.home(bot.id);
  store.setKv("execution.initial:" + home.taskId, "standard");
  const message = { id: "paired-device", text: "复核", desktopInput: true, directOrigin: "desktop" };
  host.bots.deviceInput=(binding,_bot,session)=>session ? {account:"",device:binding.device} : undefined;
  const device = await host.bots.newChat(bot.id, message, {device:"paired",stamp:"test",create:true,organize:false});
  await vi.waitFor(() => expect(store.getSession(device.id)?.status).toBe("idle"));
  expect(store.findItems(device.id, "turn")[0]).toMatchObject({ request: { execution: { mode: "standard", approval: "on-request" } } });
  expect(host.taskFiles.status(device.id).workMode).toBe("standard");
  await expect(host.bots.newChat(bot.id, message)).rejects.toThrow("请求编号已用于另一条");
  const chat = await host.bots.newChat(bot.id, { id: "previous-chat", text: "核对" });
  await vi.waitFor(() => expect(store.getSession(chat.id)?.status).toBe("idle"));
  store.db.prepare("UPDATE studio_bot_requests SET data = json_remove(data, '$.directOrigin') WHERE session_id = ?").run(chat.id);
  await host.sessions.sendMessage(chat.id, "继续", [], [], { purpose: "work", fromPerson: true, desktopInput: true });
  await vi.waitFor(() => expect(store.getSession(chat.id)?.status).toBe("idle"));
  expect(store.findItems(chat.id, "turn", {}, { newest: true, limit: 1 })[0]).toMatchObject({ request: { execution: { mode: "full" } } });
  const fork = await host.sessions.fork(chat.id);
  expect(host.taskFiles.status(fork.id).workMode).toBe("standard");
  const path = join(root, "other-project");
  mkdirSync(path);
  host.bots.save({ changes: { workspaceId: host.projects.addWorkspace({ path }).id } }, bot.id);
  expect(host.taskFiles.status(chat.id).workMode).toBe("standard");
}, 20000);

it("uses the Bot grant only for its own scheduled patrol work despite a migrated approval default", async () => {
  const { host, store, servers, root } = start();
  const path = join(root, "project");
  mkdirSync(path);
  const workspaceId = host.projects.addWorkspace({ path }).id;
  const bot = host.bots.save({ ...input, workspaceId, executionMode: "full" });
  const home = await host.bots.home(bot.id);
  const key = "execution.initial:" + home.taskId;
  store.setKv(key, "standard");
  const lastTurn = () => servers.fakes.get("mock")!.calls.filter(c => c.method === "turn/start").at(-1)?.params;
  const patrol = async (itemId: string) => {
    const result = await host.bots.dutyJob().run({ kind: "bot", botId: bot.id, prompt: "核对发布记录" },
      { itemId, startedAt: new Date().toISOString(), endedAt: null, ok: null, summary: "" }, new AbortController().signal);
    expect(result).toMatchObject({ ok: true, sessionId: expect.any(String) });
    const id = result.sessionId!;
    expect(id).not.toBe(home.id);
    await vi.waitFor(() => expect(store.getSession(id)?.status).toBe("idle"), { timeout: 6000 });
    return id;
  };
  const id = await patrol("daily");
  expect(lastTurn()).toMatchObject({ threadId: store.getSession(id)!.runtimeRef, approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" } });
  expect(store.findItems(id, "turn")[0]).toMatchObject({ request: { execution: { verified: true, mode: "full" } } });
  expect(store.getKv(key)?.value).toBe("standard");
  await host.sessions.sendMessage(id, "后续普通消息", [], [], { fromPerson: true, desktopInput: true });
  await vi.waitFor(() => expect(store.getSession(id)?.status).toBe("idle"));
  expect(lastTurn()).toMatchObject({ threadId: store.getSession(id)!.runtimeRef, approvalPolicy: "on-request", sandboxPolicy: { type: "readOnly" } });
  const ordinary = await host.bots.request(bot.id, { id: "ordinary", destination: "new", text: "核对发布记录" });
  await vi.waitFor(() => expect(store.getSession(ordinary.sessionId!)?.status).toBe("idle"));
  expect(lastTurn()).toMatchObject({ threadId: store.getSession(ordinary.sessionId!)!.runtimeRef, approvalPolicy: "on-request" });
  store.setKv(key, "read-only");
  await patrol("restricted");
  expect(lastTurn()).toMatchObject({ approvalPolicy: "never", sandboxPolicy: { type: "readOnly" } });
  store.setKv(key, "standard");
  host.bots.save({ ...input, workspaceId, executionMode: "standard" }, bot.id);
  await patrol("approval");
  expect(lastTurn()).toMatchObject({ approvalPolicy: "on-request", sandboxPolicy: { type: "readOnly" } });
}, 20000);

it("keeps old chats, absent Bot grants and stricter migration limits out of the home exception", async () => {
  const { host, store } = start();
  const bot = host.bots.save({ ...input, executionMode: "full" });
  const old = await host.bots.home(bot.id);
  const home = await host.bots.home(bot.id, true);
  const key = "execution.initial:" + home.taskId;
  store.setKv(key, "standard");
  expect(host.taskFiles.status(old.id).workMode).toBe("standard");
  expect(host.taskFiles.status(home.id).workMode).toBe("full");
  for (const restrictive of ["limited", "read-only"]) {
    store.setKv(key, restrictive);
    expect(host.taskFiles.status(home.id).workMode).toBe(restrictive);
  }
  store.setKv(key, "standard");
  store.db.prepare("UPDATE studio_bots SET data = json_remove(data, '$.executionMode') WHERE id = ?").run(bot.id);
  expect(host.taskFiles.status(home.id).workMode).toBe("standard");
});

it("refreshes the Codex home project and permission on the same thread without migrating forks or history", async () => {
  const { host, servers, store, root } = start();
  const bot = host.bots.save({ ...input, permission: "workspace-write", fast: false });
  const home = await host.bots.home(bot.id);
  const last = (method: string) => servers.fakes.get("mock")!.calls.filter((c) => c.method === method).at(-1)?.params;
  expect(home.options).toMatchObject({ permission: "workspace-write", fast: false });
  expect(last("thread/start")).toMatchObject({ approvalPolicy: "on-request", sandbox: "read-only" });
  const fork = await host.sessions.fork(home.id);
  const path = join(root, "project");
  mkdirSync(path);
  const project = host.projects.addWorkspace({ path });
  host.bots.save({ ...input, workspaceId: project.id, permission: "full-auto" }, bot.id);
  expect((await host.sessions.updateSessionOptions(home.id, { permission: "full-auto" })).options.permission).toBe("workspace-write");
  await host.bots.request(bot.id, { id: "old-permission", text: "Review" });
  await vi.waitFor(() => expect(host.bots.requests(null)[0]?.status).toBe("completed"));
  expect(last("turn/start")).toMatchObject({ threadId: home.runtimeRef, cwd: path, approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" } });
  expect(store.getSession(home.id)).toMatchObject({ workspaceId: project.id, options: { permission: "full-auto", fast: false } });
  expect(fork.options.permission).toBe("workspace-write");
  expect(last("thread/fork")).toMatchObject({ approvalPolicy: "on-request", sandbox: "read-only" });
  await host.sessions.archive(fork.id);
  await host.sessions.unarchive(fork.id);
  expect(last("thread/resume")).toMatchObject({ approvalPolicy: "on-request", sandbox: "read-only" });
  const fresh = await host.bots.home(bot.id, true);
  expect(fresh.options.permission).toBe("full-auto");
  expect(last("thread/start")).toMatchObject({ approvalPolicy: "never", sandbox: "danger-full-access" });
  host.bots.save({ ...input, permission: null }, bot.id);
  await host.bots.request(bot.id, { id: "lower-permission", text: "Review again" });
  await vi.waitFor(() => expect(host.bots.requests(null).find(r => r.id === "lower-permission")?.status).toBe("completed"));
  expect(store.getSession(fresh.id)).toMatchObject({ runtimeRef: fresh.runtimeRef, options: { permission: "read-only" } });
  expect(last("turn/start")).toMatchObject({ threadId: fresh.runtimeRef, cwd: store.getWorkspace(home.workspaceId)!.path, sandboxPolicy: { type: "readOnly" } });
  expect(store.getSession(home.id)).toMatchObject({ workspaceId: project.id, options: { permission: "full-auto" } });
  const readOnly = await host.tasks.addSession(fresh.taskId!, { profileId: "mock", options: { permission: "full-auto" } });
  expect(readOnly.options.permission).toBe("read-only");
  expect(last("thread/start")).toMatchObject({ approvalPolicy: "never", sandbox: "read-only" });
});

it("counts a return once and attributes rework to the Bots who worked on that version", async () => {
  const { host, store } = start();
  const a = host.bots.save(input);
  const b = host.bots.save({ ...input, name: "复查" });
  const topicId = host.topics.createTopic({ title: "复查" }).id;
  const { task, session } = await host.tasks.createTask({ topicId, lead: true, leadMode: "local", capabilityBotIds: [a.id, b.id], firstSession: { profileId: "mock", text: "开始" } });
  const id = session!.id;
  const acceptanceChecks = [{ criterion: "完成", status: "verified" as const, detail: "已检查" }];
  await vi.waitFor(() => expect(store.getSession(id)?.status).toBe("idle"));
  const result = host.orchestration.submit(id, "第一版", "检查", { acceptanceChecks, lessons: { general: "不应记录" } });
  host.tasks.changeCapability(task.id, { remove: a.id });
  host.orchestration.reviewByUser(task.id, result.id, false, "复查");
  for (const bot of [a, b]) {
    expect(host.bots.stats.rows(bot.id)).toMatchObject([{ accepted: 0, returned: 1 }]);
    expect(host.bots.lessons.list(bot.id)).toEqual([]);
  }
  await vi.waitFor(() => expect(store.getSession(id)?.status).toBe("idle"));
  await host.sessions.sendMessage(id, "重新检查");
  await vi.waitFor(() => expect(store.getSession(id)?.status).toBe("idle"));
  const next = host.orchestration.submit(id, "第二版", "复查", { acceptanceChecks });
  expect(next.participatingBots).toEqual([{ id: b.id, name: b.name }]);
  host.orchestration.reviewByUser(task.id, next.id, true, "通过");
  expect(host.bots.stats.rows(a.id)).toMatchObject([{ accepted: 0, returned: 1 }]);
  expect(host.bots.stats.rows(b.id)).toMatchObject([{ accepted: 1, returned: 1 }]);
});

it("accepts the work but never shares its lessons when the person's review declines retention",async()=>{
  const {host,store}=start();
  const a=host.bots.save(input),b=host.bots.save({...input,name:"复核"});
  const topicId=host.topics.createTopic({title:"验收留存"}).id;
  const {task,session}=await host.tasks.createTask({topicId,lead:true,leadMode:"local",capabilityBotIds:[a.id,b.id],firstSession:{profileId:"mock",text:"核对数据"}});
  await vi.waitFor(()=>expect(store.getSession(session!.id)?.status).toBe("idle"));
  const delivered=host.orchestration.submit(session!.id,"预算 5000","已核对",{
    acceptanceChecks:[{criterion:"结果",status:"verified",detail:"已检查"}],
    lessons:{project:"预算 5000",general:"通用提示 5000",specialties:[{botId:b.id,text:"复核要点 5000"}]}
  });
  expect(delivered.participatingBots?.map(member=>member.id)).toEqual([a.id,b.id]);
  const accepted=host.orchestration.reviewByUser(task.id,delivered.id,true,"通过，本次经验不要保存");
  expect(accepted.state).toBe("accepted");
  expect(accepted.userReview?.review).toContain("不要保存");
  // A replay without the outer review text still carries the original human review.
  host.bots.acceptedLessons(task,{...accepted,review:"通过"});
  host.bots.acceptedLessons(task,{...accepted,review:"通过",userReview:undefined});
  for(const bot of [a,b]) {
    expect(host.bots.stats.rows(bot.id)).toMatchObject([{accepted:1}]);
    expect(()=>host.bots.projectNote(bot.id,task.workspaceId)).toThrow("不存在");
    expect(host.bots.lessons.list(bot.id)).toEqual([]);
    expect(host.bots.bot(bot.id).memory).toBe(input.memory);
  }
  expect(host.topicMemory.view(topicId).entries.find(n=>n.ref===delivered.id)?.text).toContain("未留存正文");
});

it("credits only actual work, freezes each delivery, and shares accepted lessons without sharing private memories", async () => {
  const { host, store } = start();
  const a = host.bots.save(input);
  const b = host.bots.save({ ...input, name: "架构" });
  const c = host.bots.save({ ...input, name: "旁观" });
  const topicId = host.topics.createTopic({ title: "协作" }).id;
  const { task } = await host.tasks.createTask({ title: "协作", topicId, lead: true, leadMode: "local", capabilityBotIds: [a.id, b.id] });
  host.tasks.changeCapability(task.id, { add: c.id });
  host.tasks.changeCapability(task.id, { remove: c.id });
  expect(store.getTask(task.id)?.botParticipation).toBeUndefined();
  const session = await host.tasks.addSession(task.id, { profileId: "mock", text: "start" });
  await vi.waitFor(() => expect(store.getSession(session.id)?.status).toBe("idle"));
  expect(store.getTask(task.id)?.botParticipation?.map(row => row.id)).toEqual([a.id, b.id]);
  host.tasks.changeCapability(task.id, { remove: a.id });
  host.tasks.changeCapability(task.id, { add: c.id });
  const acceptanceChecks = [{ criterion: "结果", status: "verified" as const, detail: "已核对" }];
  const lessons = { project: "共同工程约定", general: "共同心得", specialties: [{ botId: b.id, text: "分层经验" }] };
  expect(() => host.orchestration.submit(session.id, "提交", "检查", { acceptanceChecks, lessons: { specialties: [{ botId: c.id, text: "未参与" }] } })).toThrow("实际参与");
  const result = host.orchestration.submit(session.id, "提交", "检查", { acceptanceChecks, lessons });
  expect(result.participatingBots?.map(member => member.id)).toEqual([a.id, b.id]);
  host.tasks.changeCapability(task.id, { remove: b.id });
  for (let i = 0; i < 2; i++) host.orchestration.reviewByUser(task.id, result.id, true, "通过");
  for (const bot of [a, b]) {
    expect(host.bots.stats.rows(bot.id)).toMatchObject([{ accepted: 1, returned: 0 }]);
    expect(host.bots.projectNote(bot.id, task.workspaceId).text).toContain(lessons.project);
    expect(host.bots.lessons.list(bot.id)).toMatchObject([{ text: bot === b ? "共同心得\n分层经验" : "共同心得" }]);
    expect(host.bots.bot(bot.id).memory).toBe(input.memory);
  }
  expect(host.bots.stats.rows(c.id)).toEqual([]);
  expect(host.bots.lessons.list(c.id)).toEqual([]);
  expect(host.orchestration.workflow(task.id).results).toHaveLength(1);
});

it("combines task capabilities per turn without adopting an identity, private memory or runtime settings", async () => {
  const { host, store, root, servers } = start();
  const path = join(root, "project");
  const skillPath = join(path, ".agents", "skills", "capability-test", "SKILL.md");
  mkdirSync(dirname(skillPath), { recursive: true });
  writeFileSync(skillPath, "---\nname: capability-test\ndescription: Check the project.\n---\nCheck.\n", "utf8");
  const workspace = host.projects.addWorkspace({ path });
  const catalog = await host.bots.skillCatalog({ profileId: "mock", workspaceId: workspace.id });
  const skills = [catalog.skills.find(skill => skill.name === "capability-test")!];
  const first = host.bots.save({ ...input, skills, effort: "high", permission: "full-auto" });
  const second = host.bots.save({ ...input, skills: [...skills, { id: "other-channel", source: "plugin", name: "Missing plugin", label: "Claude" }], name: "架构师", purpose: "Check architecture" });
  host.bots.saveProjectNote(first.id, workspace.id, { text: "Local project knowledge", expected: null });
  const { task } = await host.tasks.createTask({ title: "组合", workspaceId: workspace.id, capabilityBotIds: [first.id, second.id, first.id], firstMessage: "检查" });
  expect(task.capabilityBots?.map(bot => bot.id)).toEqual([first.id, second.id]);
  expect(task.holderBot).toBeUndefined();
  expect(task.executorBot).toBeUndefined();
  expect(store.listTasks()).toEqual([task]);
  const session = await host.tasks.addSession(task.id, { profileId: "mock", text: "Start", options: { permission: "read-only", effort: "low" } });
  expect(session.options).toMatchObject({ permission: "read-only", effort: "low" });
  const last = () => JSON.stringify(servers.fakes.get("mock")!.calls.filter(c => c.method === "turn/start").at(-1)?.params);
  expect(last()).toContain(first.purpose);
  expect(last()).toContain(second.purpose);
  expect(last()).toContain("这是普通任务");
  expect(last()).not.toContain("task_submit_result");
  expect(() => host.orchestration.submit(session.id, "提交", "检查")).toThrow("有效管理树");
  expect(last()).toContain("与本次请求相关的职责转化为具体步骤和验收条件");
  expect(last()).toContain("交付前逐项核对验收条件");
  expect(last()).toContain("项目经验仅供参考");
  expect(last()).toContain("不扩大任务范围");
  expect(last()).toContain("Local project knowledge");
  expect(store.findItems(session.id, "notice")).toContainEqual(expect.objectContaining({ level: "warning", message: expect.stringContaining("Missing plugin") }));
  expect(last()).not.toContain(input.memory);
  expect(last()).not.toContain("你是 审核员");
  expect(last().split("capability-test/SKILL.md")).toHaveLength(2);
  expect(host.bots.bot(first.id).homeSessionId).toBeNull();
  const send = async () => {
    await vi.waitFor(() => expect(store.getSession(session.id)?.status).toBe("idle"));
    await host.sessions.sendMessage(session.id, "Next");
  };
  host.tasks.changeCapability(task.id, { remove: first.id });
  await send();
  expect(last()).not.toContain(first.purpose);
  expect(last()).not.toContain("Local project knowledge");
  expect(last()).toContain(second.purpose);
  host.bots.patch(second.id, { enabled: false });
  await send();
  expect(last()).not.toContain(second.purpose);
  expect(last()).toContain("不可用");
  host.tasks.changeCapability(task.id, { remove: second.id });
  await send();
  expect(last()).toContain("当前没有引用");
  expect(() => host.tasks.changeCapability(task.id, { add: second.id })).toThrow("已停用");
  host.tasks.changeCapability(task.id, { add: first.id });
  await send();
  expect(last()).toContain(first.purpose);
  expect(store.listSessions({ taskId: task.id })).toHaveLength(1);
  await expect(host.tasks.createTask({ executorBotId: first.id, capabilityBotIds: [second.id], firstSession: { profileId: "mock", text: "test" } })).rejects.toThrow("任务自己的新会话");
});

it("starts one board-task session with the selected Bot's project, role, skill and permission", async () => {
  const { host, store, root, servers } = start();
  const path = join(root, "project");
  const skillPath = join(path, ".agents", "skills", "project-executor", "SKILL.md");
  mkdirSync(dirname(skillPath), { recursive: true });
  writeFileSync(skillPath, "---\nname: project-executor\ndescription: Verify the project.\n---\nReview the task.\n", "utf8");
  const workspace = host.projects.addWorkspace({ path });
  const { skills } = await host.bots.skillCatalog({ profileId: "mock", workspaceId: workspace.id });
  const bot = host.bots.save({ ...input, permission: "read-only", model: "mock-model", effort: "high", skills: [skills.find((skill) => skill.name === "project-executor")!] });
  const { task, session } = await host.tasks.createTask({
    title: "Review the project", executorBotId: bot.id, workspaceId: workspace.id,
    firstSession: { profileId: "mock", text: "Review the fixture", options: { model: "other", permission: "full-auto" } },
  });
  expect(task).toMatchObject({ executorBot: { id: bot.id, name: bot.name }, workspaceId: workspace.id });
  expect(task).toMatchObject({ holderBot: task.executorBot, holderSource: "person", holderGeneration: 1 });
  expect(task.botId).toBeUndefined();
  expect(store.listTasks()).toEqual([task]);
  expect(host.bots.bot(bot.id)).toMatchObject({ taskId: null, homeSessionId: null });
  expect(store.listSessions({ taskId: task.id })).toEqual([session]);
  expect(session).toMatchObject({ taskId: task.id, profileId: "mock", options: { model: "mock-model", effort: "high", permission: "read-only" } });
  const calls = servers.fakes.get("mock")!.calls;
  const last = (method: string) => calls.filter((c) => c.method === method).at(-1)?.params;
  const prompt = botSessionPrompt(store, session!.id);
  expect(prompt).toContain(bot.purpose);
  expect(prompt).toContain(skillPath.replaceAll("\\", "/"));
  expect(last("thread/start")).toMatchObject({ cwd: path, developerInstructions: prompt, sandbox: "read-only" });
  expect(last("turn/start")).toMatchObject({ input: [{ type: "text", text: "Review the fixture" }] });

  host.bots.save({ ...input, permission: "full-auto" }, bot.id);
  expect((await host.sessions.updateSessionOptions(session!.id, { permission: "full-auto" })).options.permission).toBe("read-only");
  await vi.waitFor(() => expect(store.getSession(session!.id)?.status).toBe("idle"));
  const fork = await host.sessions.fork(session!.id);
  expect(fork.options.permission).toBe("read-only");
  expect(last("thread/fork")).toMatchObject({ developerInstructions: prompt, sandbox: "read-only" });
  host.bots.patch(bot.id, { enabled: false });
  await expect(host.sessions.sendMessage(session!.id, "Follow up")).rejects.toThrow("已停用");
});

it("keeps a held card's manual override until both model and effort have been restored", async () => {
  const { host, store } = start();
  const bot = host.bots.save({ ...input, model: "mock-model", effort: "high" });
  const { task, session } = await host.tasks.createTask({ executorBotId: bot.id, firstSession: { profileId: "mock", text: "审核" } });
  const override = () => store.getTask(task.id)?.modelOverride;
  await host.sessions.updateSessionOptions(session!.id, { effort: "low" });
  expect(override()).toMatchObject({ from: { model: "mock-model", effort: "high" }, to: { model: "mock-model", effort: "low" } });
  const next = await host.tasks.addSession(task.id, { profileId: "mock" });
  expect(next.options.effort).toBe("low");
  await host.sessions.updateSessionOptions(next.id, { model: "another" });
  await host.sessions.updateSessionOptions(next.id, { model: "mock-model" });
  expect(override()?.to.effort).toBe("low");
  await host.sessions.updateSessionOptions(next.id, { effort: "high" });
  expect(override()).toBeUndefined();
  await host.sessions.updateSessionOptions(next.id, { effort: null });
  expect(override()?.to.effort).toBeNull();
  await host.sessions.updateSessionOptions(next.id, { effort: "high" });
  expect(override()).toBeUndefined();
});

it("keeps a held card's Fast choice across sessions without pinning inherited model fields or changing its Bot", async () => {
  const { host, store } = start();
  const bot = host.bots.save({ ...input, fast: true, permission: "read-only" });
  const { task, session } = await host.tasks.createTask({ executorBotId: bot.id, firstSession: { profileId: "mock", text: "审核" } });
  store.updateSession(session!.id, { options: { ...session!.options, model: "fake-model", effort: "high" } });
  await host.sessions.updateSessionOptions(session!.id, { fast: false, permission: "full-auto" });
  expect(taskExecutor(store, task.id)!.options).toEqual({ fast: false, permission: "read-only", executionMode: "read-only" });
  expect(store.getTask(task.id)?.modelOverride).toBeUndefined();
  const next = await host.tasks.addSession(task.id, { profileId: "mock" });
  expect(next.options).toMatchObject({ fast: false, permission: "read-only" });
  await host.sessions.updateSessionOptions(next.id, { fast: true, model: "fake-model", effort: "low" });
  expect(taskExecutor(store, task.id)!.options).toMatchObject({ model: "fake-model", effort: "low", fast: true });
  const override = store.getTask(task.id)?.modelOverride;
  expect(override?.to.model).toBe("fake-model");
  await host.sessions.updateSessionOptions(next.id, { fast: null });
  expect(taskExecutor(store, task.id)!.options).not.toHaveProperty("fast");
  expect(store.getTask(task.id)?.modelOverride).toEqual(override);
  expect(host.bots.bot(bot.id).fast).toBe(true);
});

it("ignores unrelated option edits and preserves the original model on a legacy override", async () => {
  const { host, store } = start();
  const bot = host.bots.save(input);
  const { task, session } = await host.tasks.createTask({ executorBotId: bot.id, firstSession: { profileId: "mock", text: "审核" } });
  const id = session!.id;
  const defaults = { model: "mock-model", effort: "high" };
  store.updateSession(id, { options: { ...session!.options, ...defaults } });
  await host.sessions.updateSessionOptions(id, { fast: true });
  await host.sessions.updateSessionOptions(id, { ...defaults, permission: "read-only" });
  expect(store.getTask(task.id)?.modelOverride).toBeUndefined();
  await host.sessions.updateSessionOptions(id, { effort: "low" });
  expect(store.getTask(task.id)?.modelOverride?.from).toMatchObject(defaults);
  await host.sessions.updateSessionOptions(id, { effort: "high" });
  expect(store.getTask(task.id)?.modelOverride).toBeUndefined();

  const executor = taskExecutor(store, task.id)!;
  saveTaskExecutor(store, task.id, { ...executor, modelOverride: {
    from: { profileId: "mock", model: "original" }, to: { profileId: "mock", model: "mock-model" }, at: new Date().toISOString(),
  } });
  await host.sessions.updateSessionOptions(id, { effort: "medium" });
  expect(store.getTask(task.id)?.modelOverride?.from).toMatchObject({ model: "original", effort: "high" });
  await host.sessions.updateSessionOptions(id, { model: "original", effort: "high" });
  expect(store.getTask(task.id)?.modelOverride).toBeUndefined();
});

it("rejects invalid executor selections before creating any task or session", async () => {
  const { host, store } = start();
  const bot = host.bots.save(input);
  const firstSession = { profileId: "mock", text: "Review the fixture" };
  await expect(host.tasks.createTask({ executorBotId: bot.id })).rejects.toThrow("直接开始");
  await expect(host.tasks.createTask({ executorBotId: bot.id, firstSession: { ...firstSession, resumeFrom: "existing" } })).rejects.toThrow("直接开始");
  await expect(host.tasks.createTask({ executorBotId: bot.id, firstSession: { ...firstSession, profileId: "dsh-memory-fixture" } })).rejects.toThrow("模型渠道已变更");
  host.bots.patch(bot.id, { enabled: false });
  await expect(host.tasks.createTask({ executorBotId: bot.id, firstSession })).rejects.toThrow("已停用");
  expect(store.listTasks()).toEqual([]);
  expect(store.listSessions()).toEqual([]);
});

it("keeps saved chats and blocks new Bot work while Bots is disabled", async () => {
  const { host } = start();
  const bot = host.bots.save(input);
  const home = await host.bots.home(bot.id);
  expect(host.config.settings().botsEnabled).toBe(true);
  expect(host.config.settings().confirmBotHomeReset).toBe(true);
  host.config.updateSettings({ botsEnabled: false, confirmBotHomeReset: false });
  expect(host.config.settings()).toMatchObject({ botsEnabled: false, confirmBotHomeReset: false });
  await expect(host.bots.home(bot.id)).rejects.toThrow("Bots 已关闭");
  await expect(host.sessions.sendMessage(home.id, "请继续")).rejects.toThrow("Bots 已关闭");
  await expect(host.bots.request(bot.id, { id: "disabled-request", text: "请核对" })).rejects.toThrow("Bots 已关闭");
  expect(host.bots.requests(null)).toHaveLength(0);
  expect(host.bots.chats(bot.id).map((chat) => chat.id)).toEqual([home.id]);
  host.config.updateSettings({ botsEnabled: true });
  expect((await host.bots.home(bot.id)).id).toBe(home.id);
});

it("lets only the originating agent dispatch a mention and delivers one reply back to its inbox", async () => {
  const { host, store, servers } = start();
  const response = "复核通过，证据如下。" + "证据".repeat(3500) + "结束";
  servers.fakes.set("mock", await startFakeAppServer({ script: async ctx => {
    if (ctx.userText.includes("【Bot 来信】")) await ctx.agentMessage(response);
    else await defaultTurnScript(ctx);
  } }));
  const bot = host.bots.save(input);
  const { session } = await host.tasks.createTask({ title: "来源任务", firstSession: { profileId: "mock" } });
  const source = session!.id;
  const mention = { id: "picked-review", sourceSessionId: source, text: "@审核员 请看第二个方案" };
  await host.bots.mention(bot.id, mention);
  await host.bots.mention(bot.id, mention);
  expect(host.bots.requests(source)).toHaveLength(0);
  await expect(host.bots.ask("other", mention.id, "wrong")).rejects.toThrow("本会话");
  const question = "第二个方案是复用已有会话，请核对它的恢复逻辑。" + "具体问题".repeat(1600);
  const request = await host.bots.ask(source, mention.id, question);
  expect(store.getItem(`bot-request:${request.id}`)).toMatchObject({ text: expect.stringContaining("来源任务") });
  const asking = store.getItem(`bot-request:${request.id}`);
  expect(asking?.type === "user" && asking.text).not.toContain(question);
  expect(asking?.type === "user" && asking.text).toContain("bot_read_message");
  const itemId = `bot-reply:${request.id}`;
  await vi.waitFor(() => expect(store.getItem(itemId)).toMatchObject({ sessionId: source, text: expect.stringContaining(question.slice(0, 60)) }));
  // The inbox item is visible before inbox.put resolves and the sender records its delivery.
  await vi.waitFor(() => expect(host.bots.requests(source).find(r => r.id === request.id)?.reported).toBe(true));
  const letter = store.getItem(itemId);
  expect(store.getSession(request.sessionId!)?.previousAttentionAt).toBeNull();
  if (letter?.type !== "user" || !letter.botLetter) throw new Error("Missing Bot reply");
  expect(letter.text).not.toContain(question);
  expect(letter.botLetter.text.length).toBeGreaterThan(6000);
  expect(letter.botLetter.text).toBe(response);
  expect(host.bots.readMessage(request.sessionId!, `bot-request:${request.id}`, 6000).text).toBe(question.slice(6000));
  expect(host.orchestration.readReply(source, itemId, 6000).text).toBe(letter.botLetter.text.slice(6000));
  expect(() => host.orchestration.readReply(request.sessionId!, itemId)).toThrow();
  await host.bots.ask(source, mention.id, question);
  expect(store.findItems(request.sessionId!, "user")).toHaveLength(1);
  await vi.waitFor(() => expect(store.findItems(source, "turn")).toHaveLength(2));
  expect(host.bots.requests(source)).toHaveLength(1);
});

it("binds every recipient to one mention without duplicating a delivery on retry", async () => {
  const { host, store } = start();
  const a = host.bots.save(input);
  const b = host.bots.save({ ...input, name: "审核员2" });
  const { session } = await host.tasks.createTask({ title: "双人审核", firstSession: { profileId: "mock" } });
  const origin = session!.id;
  const mention = { id: "pair", sourceSessionId: origin, recipients: [{ botId: a.id, destination: "home" }, { botId: b.id, destination: "new" }], text: "@审核员 @审核员2 你们是谁？" };
  await host.bots.mentionMany(mention);
  await host.bots.mentionMany(mention);
  expect(store.findItems(origin, "user")).toHaveLength(1);
  await expect(host.bots.mentionMany({ ...mention, recipients: [...mention.recipients].reverse() })).rejects.toThrow("另一条消息");
  await expect(host.bots.ask(origin, "pair", "介绍自己")).rejects.toThrow("对应 Bot");
  await expect(host.bots.ask(origin, "pair:3", "介绍自己")).rejects.toThrow("对应 Bot");
  const first = await host.bots.ask(origin, "pair:1", "介绍自己");
  const second = await host.bots.ask(origin, "pair:2", "介绍自己");
  expect(first.botId).toBe(a.id);
  expect(second.botId).toBe(b.id);
  await host.bots.ask(origin, "pair:2", "介绍自己");
  expect(store.findItems(second.sessionId!, "user")).toHaveLength(1);
  await vi.waitFor(() => expect(host.bots.requests(origin).filter((r) => r.reported)).toHaveLength(2));
});

it("recovers a completed review if the Host stopped before the reply reached the source inbox", async () => {
  const { host, root, store } = start();
  const bot = host.bots.save(input);
  const { session } = await host.tasks.createTask({ title: "Recovery source", firstSession: { profileId: "mock" } });
  const source = session!.id;
  const put = host.sessions.inbox.put.bind(host.sessions.inbox);
  vi.spyOn(host.sessions.inbox, "put").mockImplementation((...args) => {
    if (args[3]?.startsWith("bot-reply:")) return Promise.reject(new Error("simulated offline inbox"));
    return put(...args);
  });
  await host.bots.mention(bot.id, { id: "recover-mention", sourceSessionId: source, text: "@审核员 检查重试" });
  const request = await host.bots.ask(source, "recover-mention", "检查重试");
  await vi.waitFor(() => expect(host.bots.requests(source)[0]?.status).toBe("completed"));
  expect(store.getSession(request.sessionId!)?.previousAttentionAt).toBeUndefined();
  const recoveredStore = new Store(join(root, "studio.db"));
  const servers = new FakeServers(profiles);
  const recovered = new HostService(recoveredStore, new CodexRuntime({ store: recoveredStore, servers, profiles }), profiles, { commonDir: join(root, "common") });
  cleanup.push(async () => { recovered.duty.stop(); await servers.close(); recoveredStore.close(); });
  await vi.waitFor(() => expect(recovered.bots.requests(source)[0]?.reported).toBe(true));
  expect(recoveredStore.getItem(`bot-reply:${request.id}`)).toMatchObject({ sessionId: source });
  expect(recoveredStore.getSession(request.sessionId!)?.previousAttentionAt).toBeNull();
  recoveredStore.updateSession(request.sessionId!, { status: "running" });
  expect(recoveredStore.updateSession(request.sessionId!, { status: "idle" }).previousAttentionAt).toBeUndefined();
  expect(recoveredStore.getSession(request.sessionId!)?.previousAttentionAt).toBeUndefined();
  expect(recoveredStore.findItems(source, "user")).toHaveLength(2);
});

it("starts a separate worktree-scoped chat and rejects an unrelated chat destination", async () => {
  const { host, store } = start();
  const bot = host.bots.save({ ...input, permission: "read-only" });
  const { task } = await host.tasks.createTask({ title: "Origin" });
  const worktree = join(host.commonWorkspace().path, "worktree");
  const source = await host.tasks.startSession({ taskId: task.id, topicId: null }, host.commonWorkspace(), { profileId: "mock" }, worktree);
  const separate = await host.bots.request(bot.id, { id: "review-fresh", destination: "new", sourceSessionId: source!.id, text: "Inspect this worktree" });
  expect(separate.sessionId).toBeTruthy();
  expect(store.getSession(separate.sessionId!)).toMatchObject({ cwd: worktree, options: { permission: "read-only" } });
  expect(store.getSession(separate.sessionId!)?.taskId).not.toBe(task.id);
  const refused = await host.bots.request(bot.id, { id: "review-refused", destination: { sessionId: source!.id }, text: "This must stay isolated" });
  expect(refused).toMatchObject({ status: "failed", sessionId: null });
  await vi.waitFor(() => expect(host.bots.requests(null).find((r) => r.id === "review-fresh")?.status).toBe("completed"));
});

it("uses the existing duty scheduler to run a Bot in a new chat", async () => {
  const { host } = start();
  const bot = host.bots.save(input);
  const home = await host.bots.home(bot.id);
  host.bots.save({ changes: { preferences: { ...DEFAULT_BOT_PREFERENCES, receiveMessages: false } } }, bot.id);
  await expect(host.bots.request(bot.id, { id: "blocked", destination: "home", text: "external" })).rejects.toThrow("已关闭接收消息");
  expect((await host.bots.home(bot.id)).id).toBe(home.id);
  await host.bots.newChat(bot.id, { id: "direct-allowed", text: "direct" });
  const duty = host.duty.create({ title: "Scheduled review", schedule: { daily: "08:00" }, action: { kind: "bot", botId: bot.id, prompt: "Check the daily fixture" } });
  const item = duty.items.find((i) => i.action.kind === "bot" && !i.action.job)!;
  host.duty.runNow(item.id);
  await vi.waitFor(() => { host.duty.tick(); expect(host.bots.requests(null)[0]?.status).toBe("completed"); });
  await vi.waitFor(() => { host.duty.tick(); expect(host.duty.state().runs.find((r) => r.itemId === item.id)).toMatchObject({ ok: true }); });
});

it("starts a real isolated Git worktree for an approved result once", async () => {
  const { host, store, root } = start();
  const project = join(root, "worker-project");
  mkdirSync(project);
  const git = (...args: string[]) => execFileSync("git", ["-C", project, ...args], { windowsHide: true, encoding: "utf8" });
  git("init", "--quiet", "-b", "main");
  writeFileSync(join(project, "fixture.txt"), "committed fixture");
  git("add", "fixture.txt");
  git("-c", "user.name=Test fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture");
  writeFileSync(join(project, "fixture.txt"), "uncommitted original checkout");
  const workspace = store.addWorkspace({ path: project, name: "worker-project" });
  const bot = host.bots.save({ ...input, workspaceId: workspace.id });
  const original = "Check the fixture. ".repeat(340) + "END-OF-REQUEST";
  await host.bots.request(bot.id, { id: "approve-worker", text: original });
  await vi.waitFor(() => expect(host.bots.requests(null)[0]?.status).toBe("completed"));
  const [first, second] = await Promise.all([host.bots.worker("approve-worker"), host.bots.worker("approve-worker")]);
  expect(first.task.id).toBe(second.task.id);
  expect(first.session?.cwd).toBeTruthy();
  expect(readFileSync(join(first.session!.cwd!, "fixture.txt"), "utf8")).toBe("committed fixture");
  expect(readFileSync(join(project, "fixture.txt"), "utf8")).toBe("uncommitted original checkout");
  expect(first.session?.options.permission).toBe("workspace-write");
  const kickoff = store.findItems(first.session!.id, "user")[0];
  expect(kickoff).toMatchObject({ text: expect.stringContaining('handoffId:"approve-worker"') });
  expect(kickoff?.type === "user" && kickoff.text).not.toContain("END-OF-REQUEST");
  const complete = host.bots.workerHandoff(first.task.id, "approve-worker")!;
  expect(complete.split("【Bot 结论】")[1]).toContain("END-OF-REQUEST");
  expect(host.bots.workerHandoff(first.task.id, "unrelated-request")).toBeUndefined();
});

it("delivers an allowed Bot question once, refuses a handoff, acknowledges it and sends progress to the actual source", async () => {
  const { host, store } = start();
  const preferences = { ...DEFAULT_BOT_PREFERENCES, allowPeerCollaboration: true };
  const alpha = host.bots.save({ ...input, preferences });
  const beta = host.bots.save({ ...input, preferences, name: "开发搭档" });
  const outsider = host.bots.save({ ...input, name: "私人机器人", preferences: { ...DEFAULT_BOT_PREFERENCES, allowPeerCollaboration: false } });
  const home = await host.bots.home(alpha.id);
  await host.sessions.sendMessage(home.id, "请处理协作 [[slow]]", [], [], { fromPerson: true });
  await vi.waitFor(() => expect(store.getSession(home.id)?.status).toBe("running"));
  expect(host.bots.peerCandidates(home.id).map(({ id }) => id)).toEqual([beta.id]);
  await expect(host.bots.contactPeer(home.id, { botId: outsider.id, kind: "question", text: "Private" })).rejects.toThrow("允许主动协作");
  await expect(host.bots.contactPeer(home.id, { botId: beta.id, kind: "question", text: "Private", destination: { sessionId: home.id } }))
    .rejects.toThrow("接收 Bot 的本机单聊");
  // 2026-12-11: work another Bot must deliver goes on a card; only questions travel between Bot chats.
  await expect(host.bots.contactPeer(home.id, { botId: beta.id, kind: "handoff", text: "Fix it", destination: "new" })).rejects.toThrow("由主控派卡");
  const question = { botId: beta.id, kind: "question" as const, text: "Is the issue reproducible? [[slow]]", destination: "new" as const };
  const [first, retry] = await Promise.all([host.bots.contactPeer(home.id, question), host.bots.contactPeer(home.id, question)]);
  expect(first).toMatchObject({ peer: { kind: "question", senderBotId: alpha.id }, sourceSessionId: home.id });
  expect(retry?.id).toBe(first?.id);
  expect(host.bots.requests(home.id)).toHaveLength(1);
  const target = first!.sessionId!;
  await vi.waitFor(() => expect(store.getSession(target)?.status).toBe("running"));
  expect(store.getItem(`bot-request:${first!.id}`)).toMatchObject({ botLetter: { kind: "request", heading: "审核员 · 提问", peerRequestId: first!.id } });
  await expect(host.bots.replyToPeer(home.id, first!.id, "accepted", "不属于我", "wrong")).rejects.toThrow("当前会话");
  await host.bots.replyToPeer(target, first!.id, "accepted", "已接手修复", "accept");
  await host.bots.replyToPeer(target, first!.id, "accepted", "已接手修复", "retry");
  await host.bots.replyToPeer(target, first!.id, "progress", "正在验证", "progress");
  await expect(host.bots.replyToPeer(target, first!.id, "progress", "正在验证", "progress", true)).rejects.toThrow("已送达");
  const [accepted, progress] = store.findItems(home.id, "user", { "botLetter.peerRequestId": first!.id });
  expect(accepted).toMatchObject({ botLetter: { kind: "reply", peerStage: "accepted", text: "已接手修复" } });
  expect(progress).toMatchObject({ botLetter: { kind: "reply", peerStage: "progress", text: "正在验证" } });
  expect(() => host.bots.readMessage(home.id, progress!.id)).toThrow("已送达本会话");
  expect(store.findItems(home.id, "user", { "botLetter.peerRequestId": first!.id })).toHaveLength(2);
  expect(host.sessions.inbox.held(home.id)).toHaveLength(0);
  await host.bots.replyToPeer(target, first!.id, "progress", "需要选择目标版本", "blocker", true);
  const [blocker] = host.sessions.inbox.held(home.id);
  expect(blocker).toMatchObject({ text: expect.stringContaining("需要你处理") });
  const pending = host.bots.replyToPeer(target, first!.id, "progress", "排队时撤销", "revoked");
  host.bots.save({ changes: { preferences: { ...preferences, allowPeerCollaboration: false } } }, beta.id);
  await expect(pending).rejects.toThrow("已失效");
  expect(store.findItems(home.id, "user", { "botLetter.text": "排队时撤销" })).toHaveLength(0);
  expect(() => host.sessions.inbox.checkSource(blocker!)).toThrow("已失效");
  expect(store.getItem(blocker!.id)).toMatchObject({ delivery: "expired" });
});

it("keeps accepted peer work open and reports the final result from a later turn", async () => {
  const { host, store } = start();
  const preferences = { ...DEFAULT_BOT_PREFERENCES, allowPeerCollaboration: true };
  const sender = host.bots.save({ ...input, preferences });
  const receiver = host.bots.save({ ...input, name: "执行搭档", preferences });
  const source = await host.bots.home(sender.id);
  await host.sessions.sendMessage(source.id, "安排执行 [[slow]]", [], [], { fromPerson: true });
  await vi.waitFor(() => expect(store.getSession(source.id)?.status).toBe("running"));
  const sent = (await host.bots.contactPeer(source.id, { botId: receiver.id, kind: "question", text: "分两轮处理 [[slow]]" }))!;
  await vi.waitFor(() => expect(store.getSession(sent.sessionId!)?.status).toBe("running"));
  await host.bots.replyToPeer(sent.sessionId!, sent.id, "accepted", "接单，稍后验证", "ack");
  await vi.waitFor(() => expect(host.bots.requests(source.id)[0]).toMatchObject({ status: "waiting", peerStage: "accepted" }), { timeout: 8_000 });
  await host.sessions.sendMessage(sent.sessionId!, "提交先前任务的验证 [[slow]]", [], [], { fromPerson: true });
  await vi.waitFor(() => expect(store.getSession(sent.sessionId!)?.status).toBe("running"));
  await host.bots.replyToPeer(sent.sessionId!, sent.id, "completed", "复测通过", "final");
  await host.bots.replyToPeer(sent.sessionId!, sent.id, "completed", "复测通过", "final-retry");
  await expect(host.bots.replyToPeer(sent.sessionId!, sent.id, "progress", "仍在测试", "late")).rejects.toThrow("已回报结果");
  expect(host.bots.requests(source.id)[0]).toMatchObject({ status: "completed", peerStage: "completed", result: "复测通过" });
  expect(store.findItems(source.id, "user", { "botLetter.peerStage": "completed" })).toHaveLength(1);
}, 12_000);

it("measures repeated group context and peer notifications at the model boundary", async () => {
  const { host, store, servers } = start();
  const bots = ["甲", "乙"].map(name => host.bots.save({ ...input, name, purpose: "负责复核".repeat(70), memory: "核对证据".repeat(100) }));
  const sender = await host.bots.home(bots[0]!.id);
  const targetIds = bots.map(b => b.id);
  const group = host.bots.saveGroup({ name: "对照组", memberIds: targetIds });
  const turns = () => servers.fakes.get("mock")!.calls.filter(c => c.method === "turn/start").map(call => {
    const { input } = call.params as { input: { text?: string }[] };
    return input.flatMap(entry => entry.text ?? []).join("\n");
  });
  for (let n = 1; n <= 6; n++) {
    await host.bots.post(group.id, { id: "round-" + n, text: "第" + n + "轮，复核这一项。" + "背景".repeat(100), targetIds });
    await vi.waitFor(() => expect(host.bots.posts(group.id).find(p => p.id === "round-" + n)?.replies.map(r => r.status)).toEqual(["completed", "completed"]));
  }
  const groupTurns = turns();
  expect(groupTurns).toHaveLength(12);
  await host.sessions.sendMessage(sender.id, "请协作 [[slow]]", [], [], { fromPerson: true });
  await vi.waitFor(() => expect(store.getSession(sender.id)?.status).toBe("running"));
  const request = (await host.bots.contactPeer(sender.id, { botId: bots[1]!.id, kind: "question", text: "请复核 [[slow]]" }))!;
  const receiver = request.sessionId!;
  await vi.waitFor(() => expect(store.getSession(receiver)?.status).toBe("running"));
  await host.bots.replyToPeer(receiver, request.id, "accepted", "已收到", "ack");
  await host.bots.replyToPeer(receiver, request.id, "progress", "核对中", "check");
  await host.bots.replyToPeer(receiver, request.id, "completed", "通过。" + "证据".repeat(4000), "done");
  await vi.waitFor(() => {
    expect(turns().slice(14).some(text => text.includes("通过。"))).toBe(true);
    expect(host.sessions.inbox.isDispatching(sender.id)).toBe(false);
    expect(host.sessions.inbox.held(sender.id)).toHaveLength(0);
    expect(store.getSession(sender.id)?.status).toBe("idle");
    expect(store.getSession(receiver)?.status).toBe("idle");
  }, { timeout: 10_000 });
  const reports = turns().slice(14);
  if (process.env.AMO_MESSAGE_BENCHMARK) console.log({ groupChars: groupTurns.join("").length, reportChars: reports.join("").length, reportTurns: reports.length });
  expect(reports).toHaveLength(1);
  expect(reports[0]!.length).toBeLessThan(650);
  expect(groupTurns.join("").length).toBeLessThan(15_000);
  const [final] = store.findItems(sender.id, "user", { "botLetter.peerStage": "completed" });
  expect(reports[0]).toContain(final!.id);
  expect(host.bots.readMessage(sender.id, final!.id, 8000).text).toBe("据证据");
  expect(() => host.bots.readMessage(receiver, final!.id)).toThrow("本会话");
  expect(() => host.bots.readMessage(sender.id, final!.id, 8004)).toThrow("读取位置");
  host.bots.patch(bots[1]!.id, { enabled: false });
  expect(() => host.bots.readMessage(sender.id, final!.id)).toThrow("已失效");
}, 20_000);

it("pages long peer questions and automatic replies through the addressed Bot tool, never a different chat", async () => {
  const { host, store } = start();
  const a = host.bots.save(input), b = host.bots.save({ ...input, name: "复核" });
  const source = await host.bots.home(a.id);
  await host.sessions.sendMessage(source.id, "请核对 [[slow]]", [], [], { fromPerson: true });
  await vi.waitFor(() => expect(store.getSession(source.id)?.status).toBe("running"));
  const text = "请核对。" + "原文".repeat(4000) + "末尾标记";
  const request = (await host.bots.contactPeer(source.id, { botId: b.id, kind: "question", text }))!;
  const itemId = "bot-request:" + request.id;
  const read = (sessionId: string) => amoToolsFor(host, { sessionId }).find(t => t.name === "bot_read_message")!;
  await vi.waitFor(() => expect(host.bots.requests(source.id)[0]?.reported).toBe(true));
  const item = store.getItem(itemId);
  expect(item).toMatchObject({ text: expect.stringContaining("bot_read_message"), botLetter: { text } });
  expect(item?.type === "user" && item.text).toContain("末尾标记");
  expect(item?.type === "user" && item.text).not.toContain(text);
  expect((await read(source.id).run({ itemId })).isError).toBe(true);
  const page = await read(request.sessionId!).run({ itemId, offset: text.length - 4, limit: 2 });
  expect(JSON.parse(page.content[0]!.text)).toMatchObject({ text: "末尾", nextOffset: text.length - 2 });
  const replyId = "bot-reply:" + request.id;
  await vi.waitFor(() => {
    const delivered = store.getItem(replyId);
    expect(delivered?.type === "user" && !delivered.delivery && !!delivered.raw?.itemId).toBe(true);
  }, { timeout: 8000 });
  const reply = store.getItem(replyId);
  if (reply?.type !== "user" || !reply.botLetter) throw new Error("missing reply");
  expect(reply.text).toContain("bot_read_message");
  expect(JSON.parse((await read(source.id).run({ itemId: replyId })).content[0]!.text).text).toBe(reply.botLetter.text);
  expect(() => host.orchestration.readReply(source.id, replyId)).toThrow();
  host.bots.patch(b.id, { enabled: false });
  expect((await read(source.id).run({ itemId: replyId })).isError).toBe(true);
}, 15_000);

it("tracks consumed group history by post and reply, resets on compaction and checks room membership on read", async () => {
  const { host, store } = start();
  const a = host.bots.save(input), b = host.bots.save({ ...input, name: "同伴" });
  const room = host.bots.saveGroup({ name: "群聊", memberIds: [a.id, b.id] });
  const post = (id: string, text: string, targetIds = [a.id]) => host.bots.post(room.id, { id, text, targetIds });
  const done = (id: string) => vi.waitFor(() => expect(host.bots.posts(room.id).find(p => p.id === id)?.replies[0]?.status).toBe("completed"));
  const earlier = "仅群内线索" + "证据".repeat(4000) + "线索尾部";
  await post("background", earlier, []);
  const [first] = (await post("initial", "第一次提问")).replies;
  await done("initial");
  const session = first!.sessionId!;
  const id = "bot-request:" + first!.id;
  expect(store.getItem(id)).toMatchObject({ text: expect.stringContaining("仅群内线索") });
  expect(host.bots.readMessage(session, id, earlier.length - 4, 4, 1).text).toBe("线索尾部");
  expect(() => host.bots.readMessage(session, id, 0, 50, 2)).toThrow("本会话");
  const [second] = (await post("additional", "第二次提问")).replies;
  await done("additional");
  const item = store.getItem("bot-request:" + second!.id);
  expect(item?.type === "user" && item.text).not.toContain("同群记录");
  store.appendItem({ id: "group-compaction", sessionId: session, type: "compaction", state: "completed", createdAt: new Date().toISOString() });
  const [third] = (await post("third", "压缩后提问")).replies;
  await done("third");
  expect(store.getItem("bot-request:" + third!.id)).toMatchObject({ text: expect.stringContaining("仅群内线索") });
  host.sessions.inbox.pause(session);
  const [queued] = (await post("pending", "不能当作已读")).replies;
  expect(() => host.bots.readMessage(session, "bot-request:" + queued!.id)).toThrow("本会话");
  await host.bots.stopGroupReply(room.id, "pending", a.id);
  const [later] = (await post("later", "下一条提问")).replies;
  expect(store.getItem("bot-request:" + later!.id)).toMatchObject({ text: expect.stringContaining("不能当作已读") });
  host.bots.patchGroup(room.id, { memberIds: [b.id] });
  expect(() => host.bots.readMessage(session, id, 0, 20, 1)).toThrow("失效");
  host.sessions.inbox.resume(session);
  await vi.waitFor(() => expect(store.getItem("bot-request:" + later!.id)).toMatchObject({ delivery: "expired" }));
});

it("rechecks an earlier discussion's own project for room previews, original posts and replies",async()=>{
  const {host,store,root}=start();
  const path=join(root,"discussion");
  mkdirSync(path);
  const workspaceId=host.projects.addWorkspace({path}).id;
  const a=host.bots.save(input), b=host.bots.save({...input,name:"接收人"});
  const group=host.bots.saveGroup({name:"群",memberIds:[a.id,b.id]});
  const home=await host.bots.home(a.id);
  const origin={kind:"chat" as const,workspaceId,sourceTaskId:home.taskId!,destinationId:home.taskId!,sourceRevision:"one",version:"原版",fingerprint:"case"};
  const post=async (id:string,fromProject=false)=>{
    const result=await host.bots.post(group.id,{id,text:fromProject?"资料-"+id+"检查".repeat(120):"普通消息",targetIds:[fromProject?a.id:b.id]},fromProject?()=>origin:undefined);
    await vi.waitFor(()=>expect(host.bots.posts(group.id).find(p=>p.id===id)?.replies[0]?.status).toBe("completed"));
    const reply=result.replies[0]!;
    return {session:reply.sessionId!,itemId:"bot-request:"+reply.id};
  };
  await post("original",true);
  const {session,itemId}=await post("ordinary");
  expect(host.bots.readMessage(session,itemId,0,100,1).text).toBeTruthy();
  expect(host.bots.readMessage(session,itemId,0,100,2).text).toContain("资料-original");
  await post("newer",true);
  host.projects.updateWorkspace(workspaceId,{allowedBotIds:[a.id]});
  for(const part of [1,2]) expect(()=>host.bots.readMessage(session,itemId,0,100,part)).toThrow();
  const later=store.getItem((await post("later")).itemId);
  expect(later?.type==="user" && later.text).not.toContain("资料-newer");
});

it("checks the root discussion project again when reading a forwarded group reply",async()=>{
  const {host,store,root,servers}=start();
  const originalReply = "复核依据".repeat(200)+"原文结尾";
  servers.fakes.set("mock",await startFakeAppServer({script:async ctx=>{
    if (ctx.userText.includes("【Bot 协作提问】")) await ctx.agentMessage(originalReply);
    else await defaultTurnScript(ctx);
  }}));
  const path=join(root,"project");
  mkdirSync(path);
  const workspaceId=host.projects.addWorkspace({path}).id;
  const from=host.bots.save(input), to=host.bots.save({...input,name:"接收人"});
  const group=host.bots.saveGroup({name:"同群",memberIds:[from.id,to.id]});
  const home=await host.bots.home(from.id);
  const original=await host.bots.post(group.id,{id:"share",text:"讨论资料 [[slow]]",targetIds:[from.id]},()=>({
    kind:"chat",workspaceId,sourceTaskId:home.taskId!,destinationId:home.taskId!,sourceRevision:"first",version:"第一版",fingerprint:"discussion"
  }));
  const sessionId=original.replies[0]!.sessionId!;
  await vi.waitFor(()=>expect(host.bots.posts(group.id)[0]?.replies[0]?.status).toBe("running"));
  const reply=await host.bots.contactPeer(sessionId,{botId:to.id,kind:"question",text:"核对这份资料。" + "说明".repeat(220)});
  const itemId="bot-reply:"+reply!.id;
  await vi.waitFor(()=>{
    const letter=store.getItem(itemId);
    expect(letter?.type==="user" && !letter.delivery && !!letter.raw?.itemId).toBe(true);
  },{timeout:12000});
  expect(host.bots.readMessage(sessionId,itemId).text).toBe(originalReply);
  host.projects.updateWorkspace(workspaceId,{allowedBotIds:[to.id]});
  expect(()=>host.bots.readMessage(sessionId,itemId,300)).toThrow("失效");
},18000);

it("fans out to group members, keeps separate conversations and does not repeat on retry", async () => {
  const { host, store } = start();
  const alpha = host.bots.save(input);
  const beta = host.bots.save({ ...input, name: "β reviewer" });
  // Start the shared fake profile before two calls attempt to use it concurrently.
  await host.bots.home(alpha.id);
  const group = host.bots.saveGroup({ name: "复核组", memberIds: [alpha.id, beta.id] });
  expect(host.bots.groupsWithActivity()).toEqual([group]);
  const first = await host.bots.post(group.id, { id: "post-1", text: "Inspect the same change", targetIds: [alpha.id, beta.id] });
  expect(first.replies.map((r) => r.botId).sort()).toEqual([alpha.id, beta.id].sort());
  expect(new Set(first.replies.map((r) => r.sessionId)).size).toBe(2);
  await vi.waitFor(() => expect(host.bots.posts(group.id)[0]?.replies.map(({ status, result }) => ({ status, result }))).toEqual([expect.objectContaining({ status: "completed" }), expect.objectContaining({ status: "completed" })]));
  const replies = host.bots.posts(group.id)[0]!.replies;
  expect(host.bots.groupsWithActivity()).toEqual([{ ...group, latestMessageAt: replies.map(r => r.settledAt).sort().at(-1) }]);
  for (const reply of replies) expect(store.getSession(reply.sessionId!)?.botConversation).toBe(true);
  const next = await host.bots.post(group.id, { id: "post-2", text: "Second opinion", targetIds: [alpha.id] });
  expect(next.replies[0]?.sessionId).toBe(first.replies.find((r) => r.botId === alpha.id)?.sessionId);
  await host.bots.post(group.id, { id: "post-2", text: "Second opinion", targetIds: [alpha.id] });
  expect(store.findItems(next.replies[0]!.sessionId!, "user")).toHaveLength(2);
});

it("pages a long borrowed duty only from its live task and detects tail-only changes", async () => {
  const {host,root,store,servers}=start();
  const path=join(root,"capability");
  mkdirSync(path);
  const workspaceId=host.projects.addWorkspace({path}).id;
  const purpose="审核完整条件".repeat(1100)+"尾部原文";
  const member=host.bots.save({...input,purpose});
  const {task}=await host.tasks.createTask({title:"查职责",workspaceId,capabilityBotIds:[member.id]});
  const session=await host.tasks.addSession(task.id,{profileId:"mock",text:"检查"});
  await vi.waitFor(()=>expect(store.getSession(session.id)?.status).toBe("idle"));
  const turn=servers.fakes.get("mock")!.calls.filter(c=>c.method==="turn/start").at(-1)!.params as {input:{text?:string}[]};
  const sent=turn.input.map(i=>i.text).join("");
  expect(sent).not.toContain("尾部原文");
  expect(sent).not.toContain(input.memory);
  const args=JSON.parse(/task_get\((\{"section":"capability".*?\})\)/u.exec(sent)![1]!);
  expect(args.botId).toBe(member.id);
  const get=(sessionId:string)=>amoToolsFor(host,{sessionId}).find(t=>t.name==="task_get")!;
  const tool=get(session.id);
  const head=JSON.parse((await tool.run(args)).content[0]!.text);
  expect(head.nextOffset).toBe(6000);
  const next={...args,offset:head.nextOffset};
  const tail=JSON.parse((await tool.run(next)).content[0]!.text);
  expect(head.text+tail.text).toEqual(purpose);
  expect(tail.nextOffset).toBeNull();
  expect((await tool.run({...args,botId:"someone-else"})).isError).toBe(true);
  const other=await host.tasks.createTask({title:"无引用",workspaceId,firstSession:{profileId:"mock"}});
  expect((await get(other.session!.id).run({...args,taskId:task.id})).isError).toBe(true);
  host.bots.save({changes:{purpose:purpose+"新"},expectedFiles:{purpose}},member.id);
  expect((await tool.run(next)).isError).toBe(true);
  const updated=(await host.bots.botTurnContext(session.id))!.join("\n");
  const latest=JSON.parse(/task_get\((\{"section":"capability".*?\})\)/u.exec(updated)![1]!);
  expect(latest.revision).not.toBe(args.revision);
  host.tasks.changeCapability(task.id,{remove:member.id});
  expect((await tool.run(latest)).isError).toBe(true);
});

it("shares only this group's history and routes a turn-bound peer question once", async () => {
  const { host, store } = start();
  const alpha = host.bots.save(input);
  const beta = host.bots.save({ ...input, name: "Claude" });
  const outsider = host.bots.save({ ...input, name: "外部成员" });
  const group = host.bots.saveGroup({ name: "复核组", memberIds: [alpha.id, beta.id] });
  const other = host.bots.saveGroup({ name: "另一组", memberIds: [alpha.id, outsider.id] });
  await host.bots.post(other.id, { id: "private", text: "另一组的独立消息", targetIds: [] });
  const home = await host.bots.home(alpha.id);
  const initial = await host.bots.post(group.id, { id: "seed", text: "请介绍你自己", targetIds: [beta.id] });
  await vi.waitFor(() => expect(host.bots.posts(group.id)[0]?.replies[0]?.status).toBe("completed"));
  const working = await host.bots.post(group.id, { id: "handoff", text: "请问一下 Claude [[slow]]", targetIds: [alpha.id] });
  const source = working.replies[0]!;
  const sessionId = source.sessionId!;
  await vi.waitFor(() => expect(host.bots.posts(group.id)[0]?.replies[0]?.status).toBe("running"));
  const inbox = store.getItem(`bot-request:${source.id}`);
  expect(inbox?.type).toBe("user");
  if (inbox?.type !== "user") throw new Error("missing group input");
  expect(inbox.text).toContain('"from":"Claude"');
  expect(inbox.text).toContain(JSON.stringify({ botId: beta.id, name: "Claude" }));
  const peers = amoToolsFor(host, { sessionId }).find(tool => tool.name === "bot_peers")!;
  const recipients = async () => JSON.parse((await peers.run({ requestId: source.id })).content[0]!.text);
  expect(await recipients()).toEqual([{ botId: beta.id, name: "Claude" }]);
  expect(() => host.bots.groupRecipients(home.id, source.id)).toThrow("本会话");
  expect(inbox.text).not.toContain("另一组的独立消息");
  expect(inbox.text).not.toContain(outsider.id);
  const ask = (target: string, text = "你在吗？") => host.bots.askGroupMember(sessionId, source.id, target, text);
  await expect(host.bots.askGroupMember(home.id, source.id, beta.id, "你在吗？")).rejects.toThrow("本会话");
  for (const target of [outsider.id, alpha.id]) await expect(ask(target)).rejects.toThrow("另一位已启用的成员");
  host.bots.patch(beta.id, { enabled: false });
  await expect(ask(beta.id)).rejects.toThrow("已启用");
  host.bots.patch(beta.id, { enabled: true });
  host.bots.save({ ...input, name: beta.name, preferences: { ...DEFAULT_BOT_PREFERENCES, allowGroupAsk: false } }, beta.id);
  expect(await recipients()).toEqual([]);
  await expect(ask(beta.id)).rejects.toThrow("不接收其他 Bot 的提问");
  host.bots.save({ ...input, name: beta.name, preferences: { ...DEFAULT_BOT_PREFERENCES, allowPeerCollaboration: false, allowGroupAsk: true } }, beta.id);
  expect(await recipients()).toEqual([{ botId: beta.id, name: "Claude" }]);
  const [question, retry] = await Promise.all([ask(beta.id), ask(beta.id)]);
  expect(retry.id).toBe(question.id);
  expect(question).toMatchObject({ author: { botId: alpha.id, botName: alpha.name }, targetIds: [beta.id], text: "你在吗？" });
  expect(question.replies[0]?.sessionId).toBe(initial.replies[0]?.sessionId);
  expect(host.bots.posts(group.id)).toHaveLength(3);
  await expect(ask(beta.id, "另一个问题")).rejects.toThrow("已经向该成员提过问");
  await expect(host.bots.post(group.id, { id: question.id, text: question.text, targetIds: question.targetIds })).rejects.toThrow("另一条群消息");
  const peer = question.replies[0]!;
  await vi.waitFor(() => expect(host.bots.posts(group.id)[0]?.replies[0]?.status).toBe("running"));
  await expect(host.bots.askGroupMember(peer.sessionId!, peer.id, alpha.id, "继续转发")).rejects.toThrow("请直接回复");
  expect(()=>host.bots.groupRecipients(peer.sessionId!,peer.id)).toThrow("当前用户群消息");
  await host.bots.stopGroupReply(group.id, question.id, beta.id);
  await host.bots.stopGroupReply(group.id, working.id, alpha.id);
  await vi.waitFor(() => expect(host.bots.posts(group.id).find((post) => post.id === working.id)?.replies[0]?.status).toBe("stopped"));
  await expect(ask(beta.id)).rejects.toThrow("当前团队消息");
  expect((await peers.run({requestId:source.id})).isError).toBe(true);
});

it("stops only the group reply requested, including a message held behind a different turn", async () => {
  const { host, store } = start();
  const alpha = host.bots.save(input);
  const beta = host.bots.save({ ...input, name: "回归审核员" });
  const group = host.bots.saveGroup({ name: "复核组", memberIds: [alpha.id, beta.id] });
  const post = (id: string, text: string) => host.bots.post(group.id, { id, text, targetIds: [alpha.id] });
  const status = (id: string) => host.bots.posts(group.id).find((item) => item.id === id)?.replies[0]?.status;
  const first = await post("slow", "[[slow]]");
  await vi.waitFor(() => expect(status("slow")).toBe("running"));
  const queued = await post("in-queue", "Skip this");
  const later = await post("next", "Continue with this one");
  expect(queued.replies[0]?.status).toBe("queued");
  expect(later.replies[0]?.sessionId).toBe(first.replies[0]?.sessionId);
  await expect(host.bots.removeGroup(group.id)).rejects.toThrow("运行或排队");
  await expect(host.bots.remove(alpha.id)).rejects.toThrow("运行或排队");
  await host.bots.stopGroupReply(group.id, queued.id, alpha.id);
  expect(status(queued.id)).toBe("stopped");
  expect(status(first.id)).toBe("running");
  expect(status(later.id)).toBe("queued");
  await host.bots.stopGroupReply(group.id, first.id, alpha.id);
  await vi.waitFor(() => expect(status(first.id)).toBe("stopped"));
  await host.bots.stopGroupReply(group.id, first.id, alpha.id);
  // The next reply quotes the recent group record, which still holds "[[slow]]", so the fake streams it slowly too (~3 s
  // plus startup): wait well past that instead of riding the 5 s default.
  await vi.waitFor(() => expect(status(later.id)).toBe("completed"), { timeout: 15_000 });
  const turns = store.findItems(first.replies[0]!.sessionId!, "turn");
  expect(turns).toHaveLength(2);
}, 20_000);

it("assigns a group owner by join order and keeps manual choices across old-client updates and reordering", () => {
  const { host } = start();
  const a = host.bots.save(input), b = host.bots.save({ ...input, name: "策划" });
  const group = host.bots.saveGroup({ name: "双人组", memberIds: [a.id, b.id] });
  expect(group.ownerId).toBe(a.id);
  expect(host.bots.patchGroup(group.id, { ownerId: b.id }).ownerId).toBe(b.id);
  for (const ownerId of [null, ""]) expect(host.bots.patchGroup(group.id, { ownerId }).ownerId).toBe(b.id);
  expect(host.bots.saveGroup({ name: group.name, memberIds: [b.id, a.id] }, group.id).ownerId).toBe(b.id);
  expect(host.bots.saveGroup({ name: group.name, memberIds: [a.id, b.id] }, group.id).ownerId).toBe(b.id);
  expect(() => host.bots.patchGroup(group.id, { ownerId: "outsider" })).toThrow("群主必须是团队成员");
  expect(host.bots.group(group.id).ownerId).toBe(b.id);
  expect(host.bots.patchGroup(group.id, { memberIds: [a.id] }).ownerId).toBe(a.id);
});

it("resolves absent and stale group owners on read without rewriting legacy rows, and elects replacements on deletion", async () => {
  const { host, store } = start();
  const a = host.bots.save(input), b = host.bots.save({ ...input, name: "策划" });
  const group = host.bots.saveGroup({ name: "历史团队", memberIds: [a.id, b.id] });
  for (const ownerId of [undefined, "departed"]) {
    const data = JSON.stringify({ ...group, ownerId });
    store.db.prepare("UPDATE studio_bot_groups SET data=? WHERE id=?").run(data, group.id);
    expect(host.bots.group(group.id).ownerId).toBe(a.id);
    expect(host.bots.groups()).toEqual([{ ...group, ownerId: a.id }]);
    expect(store.db.prepare("SELECT data FROM studio_bot_groups WHERE id=?").get(group.id)?.data).toBe(data);
  }
  await host.bots.remove(a.id);
  expect(host.bots.group(group.id)).toMatchObject({ memberIds: [b.id], ownerId: b.id });
  expect(store.db.prepare("SELECT json_extract(data,'$.ownerId') AS owner FROM studio_bot_groups WHERE id=?").get(group.id)?.owner).toBe(b.id);
  await host.bots.remove(b.id);
  expect(host.bots.group(group.id)).toEqual({ id: group.id, name: group.name, memberIds: [] });
  const c = host.bots.save({ ...input, name: "美术" });
  expect(host.bots.patchGroup(group.id, { memberIds: [c.id] }).ownerId).toBe(c.id);
});

it("keeps group identity and rejects member changes together with a conflicting rename", () => {
  const { host } = start();
  const alpha = host.bots.save(input);
  const beta = host.bots.save({ ...input, name: "回归审核员" });
  const gamma = host.bots.save({ ...input, name: "测试员" });
  const group = host.bots.saveGroup({ name: "界面设计", memberIds: [alpha.id, beta.id] });
  host.bots.saveGroup({ name: "验收组", memberIds: [alpha.id, gamma.id] });
  const memberIds = [beta.id, gamma.id];
  expect(() => host.bots.patchGroup(group.id, { name: "验收组", memberIds })).toThrow("已有同名团队");
  expect(host.bots.groups()).toContainEqual(group);
  expect(host.bots.patchGroup(group.id, { name: "交互设计", memberIds })).toEqual({ id: group.id, name: "交互设计", memberIds, ownerId: beta.id });
  expect(host.bots.patchGroup(group.id, { name: "体验设计" })).toEqual({ id: group.id, name: "体验设计", memberIds, ownerId: beta.id });
});

it("preserves ordinary group messages, update fields independently and retain historical replies when deleting members", async () => {
  const { host, store } = start();
  const alpha = host.bots.save({ ...input, permission: "read-only" });
  const beta = host.bots.save({ ...input, name: "回归审核员" });
  const gamma = host.bots.save({ ...input, name: "测试员" });
  const group = host.bots.saveGroup({ name: "复核组", memberIds: [alpha.id, beta.id] });
  const none = { id: "note", text: "只记录一条消息", targetIds: [] };
  expect(await host.bots.post(group.id, none)).toMatchObject({ ...none, replies: [], dispatchComplete: true });
  expect(await host.bots.post(group.id, none)).toMatchObject({ ...none, replies: [] });
  await expect(host.bots.post(group.id, { ...none, text: "另一个内容" })).rejects.toThrow("编号已用于");
  await expect(host.bots.post(group.id, { id: "non-member", text: "发给外部", targetIds: [gamma.id] })).rejects.toThrow("已启用的团队成员");
  const { replies: [reply] } = await host.bots.post(group.id, { id: "historic", text: "确认结果", targetIds: [alpha.id] });
  await vi.waitFor(() => expect(host.bots.posts(group.id)[0]?.replies[0]?.status).toBe("completed"));
  expect(host.bots.patch(alpha.id, { name: "首席审核员" })).toMatchObject({ name: "首席审核员", purpose: input.purpose, memory: input.memory });
  expect(store.getTask(reply!.taskId!)?.title).toBe("首席审核员");
  expect(host.bots.patchGroup(group.id, { name: "审核小组" })).toMatchObject({ name: "审核小组", memberIds: [alpha.id, beta.id] });
  expect(host.bots.patchGroup(group.id, { memberIds: [alpha.id, gamma.id] })).toMatchObject({ name: "审核小组", memberIds: [alpha.id, gamma.id] });
  await host.bots.remove(alpha.id);
  expect(host.bots.list().map((bot) => bot.id)).not.toContain(alpha.id);
  expect(host.bots.groups()[0]?.memberIds).toEqual([gamma.id]);
  expect(host.bots.posts(group.id)[0]?.replies[0]).toMatchObject({ status: "completed", botName: input.name });
  await expect(host.bots.home(alpha.id)).rejects.toThrow("找不到");
  expect(host.bots.save({ ...input, name: "首席审核员" }).id).not.toBe(alpha.id);
  await host.bots.removeGroup(group.id);
  expect(host.bots.groups()).toEqual([]);
  expect(() => host.bots.posts(group.id)).toThrow("找不到");
  expect(store.getSession(reply!.sessionId!)?.options.permission).toBe("read-only");
  expect(store.findItems(reply!.sessionId!, "turn")).toHaveLength(1);
});


it("pages the Bot work directory and refuses a shifted continuation without disclosing other projects in detail",async()=>{
  const {host,store,root}=start();
  const createProject=(name:string)=>{
    const path=join(root,name);
    mkdirSync(path);
    return host.projects.addWorkspace({path,name});
  };
  const project=createProject("目标项目"), other=createProject("无关目录");
  const bot=host.bots.save({...input,workspaceId:project.id});
  const chat=await host.bots.home(bot.id);
  store.appendItem({type:"user",id:"direct",sessionId:chat.id,fromPerson:true,text:"查看目标项目",createdAt:chat.createdAt});
  const cards=Array.from({length:42},(_,i)=>store.createTask({workspaceId:project.id,title:"检查-"+i,column:"doing"}));
  const tool=amoToolsFor(host,{sessionId:chat.id}).find(t=>t.name==="bot_work_find")!;
  const page=async (args:Record<string,unknown>)=>{
    const res=await tool.run(args);
    expect(res.isError,res.content[0]!.text).toBeFalsy();
    return JSON.parse(res.content[0]!.text);
  };
  for(const query of [{workspaceId:project.id},{search:"检查"}]) {
    const legacy=await page(query);
    expect(legacy.nextOffset).toBe(40);
    expect((await page({...query,offset:legacy.nextOffset})).cards).toHaveLength(2);
    const one=await page({...query,offset:0});
    expect(one.nextOffset).toBe(20);
    const two=await page({...query,offset:one.nextOffset,revision:one.revision});
    expect(two.nextOffset).toBe(40);
    const three=await page({...query,offset:two.nextOffset,revision:two.revision});
    expect(three.nextOffset).toBeUndefined();
    expect([...one.cards,...two.cards,...three.cards].map(c=>c.taskId).sort()).toEqual(cards.map(c=>c.id).sort());
  }
  const single=await page({taskId:cards[0]!.id});
  expect(single.projects).toEqual([expect.objectContaining({id:project.id})]);
  expect(JSON.stringify(single)).not.toContain(other.name);
  expect(single.cards[0]).toHaveProperty("column");
  const page1=await page({workspaceId:project.id,offset:0});
  store.createTask({workspaceId:project.id,title:"插到首页",column:"doing"});
  expect((await tool.run({workspaceId:project.id,offset:20,revision:page1.revision})).isError).toBe(true);
  host.bots.patch(bot.id,{enabled:false});
  expect((await tool.run({taskId:cards[0]!.id})).isError).toBe(true);
});

it("lists short Bot item summaries and recovers the complete selected version without another Bot's data", async () => {
  const { host } = start();
  const home = await host.bots.home(host.bots.save(input).id);
  const other = await host.bots.home(host.bots.save({ ...input, name: "旁听" }).id);
  for (let i = 1; i <= 20; i++) {
    host.bots.addItem(home.id, { title: "核对版本 " + i, description: "范围".repeat(650) + "末尾条件", doneMeans: "验收".repeat(300) });
    host.bots.setItem(home.id, { item: i, comment: "记录".repeat(500) + "完整评论" });
  }
  const list = async (sessionId: string, args = {}) => {
    const tool = amoToolsFor(host, { sessionId }).find(t => t.name === "bot_item_list")!;
    return tool.run(args);
  };
  const first = (await list(home.id)).content[0]!.text;
  if (process.env.AMO_MESSAGE_BENCHMARK) console.log({ itemListChars:first.length });
  expect(first.length).toBeLessThan(5000);
  expect(first).not.toContain("范围范围");
  expect(JSON.parse(first)).toHaveLength(20);
  expect(JSON.parse((await list(other.id)).content[0]!.text)).toEqual([]);
  expect((await list(other.id,{item:1})).isError).toBe(true);
  for (let i=1; i<=6; i++) host.bots.setItem(home.id,{item:1,comment:"更新"+i});
  const page = async (args: Record<string, unknown>) => JSON.parse((await list(home.id, args)).content[0]!.text);
  const detail = await page({item:1});
  if (process.env.AMO_MESSAGE_BENCHMARK) console.log({ itemDetailChars:JSON.stringify(detail).length });
  expect(detail.description).toContain("末尾条件");
  expect(detail.doneMeans).toBe("验收".repeat(300));
  expect(detail.nextOffset).toBe(3);
  expect((await list(home.id,{item:1,offset:3})).isError).toBe(true);
  const tail = await page({item:1,offset:6,expectedVersion:detail.version});
  expect(tail.comments[0].text).toBe("记录".repeat(500)+"完整评论");
  expect(tail.nextOffset).toBeNull();
  host.bots.addItem(home.id,{title:"第21条"});
  const head = await page({offset:0});
  expect(head).toMatchObject({total:21,nextOffset:20});
  const legacy = await page({});
  expect(legacy).toHaveLength(21);
  const last = await page({offset:20,revision:head.revision});
  expect(last.items).toHaveLength(1);
  expect([...head.items,...last.items]).toEqual(legacy);
  host.bots.setItem(home.id,{item:1,status:"waiting",waitNote:"等待验收"});
  expect((await list(home.id,{item:1,offset:3,expectedVersion:detail.version})).isError).toBe(true);
  expect((await list(home.id,{offset:20,revision:head.revision})).isError).toBe(true);
  expect(JSON.parse((await list(home.id)).content[0]!.text)).toContainEqual(expect.objectContaining({item:1,waitNote:"等待验收"}));
  const asked = host.bots.setItem(home.id,{item:2,status:"needs_you",ask:{question:"可以发版吗？"}});
  host.bots.items.note(asked.botId,asked.id,{text:"先看看"});
  expect((await page({})).find((i:{item:number})=>i.item===2)).toMatchObject({status:"needs_you",question:"可以发版吗？",lastPersonComment:"先看看"});
  expect((await page({item:2}))).not.toHaveProperty("lastAnswer");
  host.bots.patch(asked.botId,{enabled:false});
  expect((await list(home.id,{item:2})).isError).toBe(true);
});

it("keeps a Bot's items to its own chats and sends the person's answer to the item's chat before recording it", async () => {
  const { host, store } = start();
  const bot = host.bots.save(input);
  const other = host.bots.save({ ...input, name: "另一个 Bot" });
  const home = await host.bots.home(bot.id);
  const otherHome = await host.bots.home(other.id);
  const item = host.bots.addItem(home.id, { title: "选发布通道", status: "working" });
  expect(item).toMatchObject({ number: 1, sessionId: home.id });
  // Another Bot neither sees nor moves it.
  expect(host.bots.listItems(otherHome.id)).toEqual([]);
  expect(() => host.bots.setItem(otherHome.id, { item: 1, status: "done" })).toThrow("不存在");
  host.bots.setItem(home.id, { item: 1, status: "needs_you", ask: { question: "发哪个通道？", options: ["测试", "正式"] } });

  // A send that fails records nothing, so the item still waits and the same answer can be sent again.
  vi.spyOn(host.sessions.inbox, "put").mockRejectedValueOnce(new Error("fixture inbox unavailable"));
  await expect(host.bots.answerItem(bot.id, item.id, { text: "先发测试通道" })).rejects.toThrow();
  expect(host.bots.items.list(bot.id)[0]).toMatchObject({ status: "needs_you", comments: [] });
  const answered = await host.bots.answerItem(bot.id, item.id, { text: "先发测试通道" });
  expect(answered).toMatchObject({ status: "working", comments: [{ by: "person", text: "先发测试通道" }] });
  expect(answered.ask).toBeUndefined();
  // It reaches the item's chat as the person's own message, not as a request from elsewhere.
  await vi.waitFor(() => expect(store.findItems(home.id, "user").filter((entry) => entry.type === "user" && entry.fromPerson && entry.text.includes("【事项 #1 我的回答】"))).toHaveLength(1));
  expect(host.bots.requests(null)).toHaveLength(0);
  await expect(host.bots.answerItem(bot.id, item.id, { text: "先发测试通道" })).rejects.toThrow("不在等你回答");

  await vi.waitFor(() => expect(store.findItems(home.id, "turn").at(-1)).toMatchObject({ state: "completed" }));
  await host.bots.remove(bot.id);
  expect(store.getKv(`bots.items:${bot.id}`)).toBeFalsy();
});

it("includes open suggestion counts and latest titles in sidebar data", () => {
  const { host } = start();
  const bot = host.bots.save({ ...input, name: "巡检助手" });
  expect(host.bots.sidebar().suggestions?.[bot.id]).toBeUndefined();
  const first = host.bots.suggestions.add(bot.id, null, { title: "合并重复校验", reason: "三处相同逻辑", action: "抽取公共模块" }, 1_000);
  const second = host.bots.suggestions.add(bot.id, null, { title: "补齐离线单测", reason: "回归漏测", action: "增加两条断网用例" }, 2_000);
  expect(host.bots.sidebar().suggestions?.[bot.id]).toEqual({ count: 2, latestTitle: "补齐离线单测" });
  expect(host.bots.sidebar(bot.id).suggestions?.[bot.id]).toEqual({ count: 2, latestTitle: "补齐离线单测" });
  host.bots.suggestions.settle(bot.id, second.suggestion.id, "dismiss", 3_000);
  expect(host.bots.sidebar().suggestions?.[bot.id]).toEqual({ count: 1, latestTitle: "合并重复校验" });
  host.bots.suggestions.settle(bot.id, first.suggestion.id, "adopt", 4_000);
  expect(host.bots.sidebar().suggestions?.[bot.id]).toBeUndefined();
});

it("keeps appended decisions across successive saves of a stale draft and rejects overlapping edits", () => {
  const { host } = start();
  const bot = host.bots.save(input);
  const save = (base: string, text: string) => host.bots.save({ changes: { memory: text }, expectedFiles: { memory: base } }, bot.id);
  save(input.memory, input.memory + "\n新增决定");
  expect(save(input.memory, "第一次").memory).toBe("第一次\n新增决定");
  expect(save("第一次", "第二次").memory).toBe("第二次\n新增决定");
  expect(() => save("第一次", "冲突")).toThrow("已在其他地方修改");
});

it("keeps written rules around long automatic history without promoting a line because it mentions a decision", () => {
  const memory = "手工要求\n## 自动整理 · 2026-12-01\n" + "- 早期记录\n".repeat(1800) + "- 新决定\n## 人工确认\n始终保留";
  const card = cardMemory(memory);
  expect(card.length).toBeLessThan(8200);
  expect(card).toContain("手工要求");
  expect(card).not.toContain("新决定");
  expect(card).toContain("始终保留");
  expect(memory.length).toBeGreaterThan(10000);
});
