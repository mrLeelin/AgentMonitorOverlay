import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { removeTempDir, TINY_PNG_BASE64 } from "@amo-studio/testkit";
import { DEFAULT_BOT_PREFERENCES, type HostEvent, type ModelProfile } from "@amo-studio/protocol";
import { saveAccount, type Protector } from "@amo-studio/account";
import { RelayStore, startRelayServer } from "@amo-studio/relay";
import { afterEach, expect, it, vi } from "vitest";
import { CodexRuntime } from "../../runtime/codex/codex-runtime.js";
import { botContextBlock } from "../../runtime/runtime.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { botPermission, botPromptText, botSessionPrompt, botSessionPromptKey, isReadOnlyTask } from "./data.js";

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
  cleanup.push(async () => { host.duty.stop(); host.bots.webhooks.stop(); host.teamLink.stop(); await servers.close(); store.close(); await removeTempDir(root); });
  return { host, store, root, servers, runtime };
}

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
  expect(store.findItems(home.id, "agent")[0]).toMatchObject({ markdown: "FAKE: look at the image [images: 1]" });
  expect(store.findItems(home.id, "user", { text })).toMatchObject([{ text, images: pictures }]);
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
    return JSON.stringify([{ source: candidate.source, evidence, text: fact }]);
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
  expect(readFileSync(file, "utf8")).toMatch(/^Read staged changes\n\n## 自动整理 · \d{4}-\d{2}-\d{2}\n\n- 审查结论优先使用中文。\n$/u);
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
    const bot = host.bots.save({ ...input, skills: [privateSkill, shared] });
    expect(host.bots.save(input, bot.id).skills).toHaveLength(2);
    const second = host.bots.save({ ...input, name: "助手" });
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
      expect(store.findItems(session.id, "user")[0]).toMatchObject({ text: "你是谁，负责什么，有哪些记忆和技能？" });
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
  expect(agy.permission).toBe("ask");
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

it("routes a request to the home once, ties the result to its own turn, and keeps the old chat on reset", async () => {
  const { host, store } = start();
  const bot = host.bots.save(input);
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

it("pins the Bot's chosen permission at chat creation and preserves it on turns, forks and restore", async () => {
  const { host, servers } = start();
  const bot = host.bots.save({ ...input, permission: "workspace-write", fast: false });
  const home = await host.bots.home(bot.id);
  const last = (method: string) => servers.fakes.get("mock")!.calls.filter((c) => c.method === method).at(-1)?.params;
  expect(home.options).toMatchObject({ permission: "workspace-write", fast: false });
  expect(last("thread/start")).toMatchObject({ approvalPolicy: "on-request", sandbox: "workspace-write" });
  host.bots.save({ ...input, permission: "full-auto" }, bot.id);
  expect((await host.sessions.updateSessionOptions(home.id, { permission: "full-auto" })).options.permission).toBe("workspace-write");
  await host.bots.request(bot.id, { id: "old-permission", text: "Review" });
  await vi.waitFor(() => expect(host.bots.requests(null)[0]?.status).toBe("completed"));
  expect(last("turn/start")).toMatchObject({ approvalPolicy: "on-request", sandboxPolicy: { type: "workspaceWrite" } });
  const fork = await host.sessions.fork(home.id);
  expect(fork.options.permission).toBe("workspace-write");
  expect(last("thread/fork")).toMatchObject({ approvalPolicy: "on-request", sandbox: "workspace-write" });
  await host.sessions.archive(fork.id);
  await host.sessions.unarchive(fork.id);
  expect(last("thread/resume")).toMatchObject({ approvalPolicy: "on-request", sandbox: "workspace-write" });
  const fresh = await host.bots.home(bot.id, true);
  expect(fresh.options.permission).toBe("full-auto");
  expect(last("thread/start")).toMatchObject({ approvalPolicy: "never", sandbox: "danger-full-access" });
  host.bots.save({ ...input, permission: null }, bot.id);
  const readOnly = await host.tasks.addSession(fresh.taskId!, { profileId: "mock", options: { permission: "full-auto" } });
  expect(readOnly.options.permission).toBe("read-only");
  expect(last("thread/start")).toMatchObject({ approvalPolicy: "never", sandbox: "read-only" });
});

it("starts one board-task session with the selected Bot's project, role, skill and permission", async () => {
  const { host, store, root, servers } = start();
  const path = join(root, "project");
  const skillPath = join(path, ".agents", "skills", "project-executor", "SKILL.md");
  mkdirSync(dirname(skillPath), { recursive: true });
  writeFileSync(skillPath, "---\nname: project-executor\ndescription: Verify the project.\n---\nReview the task.\n", "utf8");
  const workspace = host.projects.addWorkspace({ path });
  const { skills } = await host.bots.skillCatalog({ profileId: "mock", workspaceId: workspace.id });
  const bot = host.bots.save({ ...input, model: "mock-model", effort: "high", skills: [skills.find((skill) => skill.name === "project-executor")!] });
  const { task, session } = await host.tasks.createTask({
    title: "Review the project", executorBotId: bot.id, workspaceId: workspace.id,
    firstSession: { profileId: "mock", text: "Review the fixture", options: { model: "other", permission: "full-auto" } },
  });
  expect(task).toMatchObject({ executorBot: { id: bot.id, name: bot.name }, workspaceId: workspace.id });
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
  const { host, store } = start();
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
  const itemId = `bot-reply:${request.id}`;
  await vi.waitFor(() => expect(store.getItem(itemId)).toMatchObject({ sessionId: source, text: expect.stringContaining(question.slice(0, 60)) }));
  const letter = store.getItem(itemId);
  if (letter?.type !== "user" || !letter.botLetter) throw new Error("Missing Bot reply");
  expect(letter.text).not.toContain(question);
  expect(letter.botLetter.text.length).toBeGreaterThan(6000);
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
  const { host, root } = start();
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
  const recoveredStore = new Store(join(root, "studio.db"));
  const servers = new FakeServers(profiles);
  const recovered = new HostService(recoveredStore, new CodexRuntime({ store: recoveredStore, servers, profiles }), profiles, { commonDir: join(root, "common") });
  cleanup.push(async () => { recovered.duty.stop(); recovered.bots.webhooks.stop(); recovered.teamLink.stop(); await servers.close(); recoveredStore.close(); });
  await vi.waitFor(() => expect(recovered.bots.requests(source)[0]?.reported).toBe(true));
  expect(recoveredStore.getItem(`bot-reply:${request.id}`)).toMatchObject({ sessionId: source });
  expect(recoveredStore.findItems(source, "user")).toHaveLength(2);
});

it("starts a separate worktree-scoped chat and rejects an unrelated chat destination", async () => {
  const { host, store } = start();
  const bot = host.bots.save(input);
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

it("delivers an opted-in Bot handoff once, acknowledges it and sends progress to the actual source", async () => {
  const { host, store } = start();
  const preferences = { ...DEFAULT_BOT_PREFERENCES, allowPeerCollaboration: true };
  const alpha = host.bots.save({ ...input, preferences });
  const beta = host.bots.save({ ...input, preferences, name: "开发搭档" });
  const outsider = host.bots.save({ ...input, name: "私人机器人" });
  const home = await host.bots.home(alpha.id);
  await host.sessions.sendMessage(home.id, "请处理协作 [[slow]]", [], [], { fromPerson: true });
  await vi.waitFor(() => expect(store.getSession(home.id)?.status).toBe("running"));
  expect(host.bots.peerCandidates(home.id).map(({ id }) => id)).toEqual([beta.id]);
  await expect(host.bots.contactPeer(home.id, { botId: outsider.id, kind: "question", text: "Private" })).rejects.toThrow("允许主动协作");
  await expect(host.bots.contactPeer(home.id, { botId: beta.id, kind: "question", text: "Private", destination: { sessionId: home.id } }))
    .rejects.toThrow("接收 Bot 的本机单聊");
  const handoff = { botId: beta.id, kind: "handoff" as const, text: "Fix the reproducible issue [[slow]]", destination: "new" as const };
  const [first, retry] = await Promise.all([host.bots.contactPeer(home.id, handoff), host.bots.contactPeer(home.id, handoff)]);
  expect(first).toMatchObject({ peer: { kind: "handoff", senderBotId: alpha.id }, sourceSessionId: home.id });
  expect(retry?.id).toBe(first?.id);
  expect(host.bots.requests(home.id)).toHaveLength(1);
  const target = first!.sessionId!;
  await vi.waitFor(() => expect(store.getSession(target)?.status).toBe("running"));
  expect(store.getItem(`bot-request:${first!.id}`)).toMatchObject({ botLetter: { kind: "request", heading: "审核员 · 交接", peerRequestId: first!.id } });
  await expect(host.bots.replyToPeer(home.id, first!.id, "accepted", "不属于我", "wrong")).rejects.toThrow("当前会话");
  await host.bots.replyToPeer(target, first!.id, "accepted", "已接手修复", "accept");
  await host.bots.replyToPeer(target, first!.id, "accepted", "已接手修复", "retry");
  await host.bots.replyToPeer(target, first!.id, "progress", "正在验证", "progress");
  const [accepted, progress] = store.findItems(home.id, "user", { "botLetter.peerRequestId": first!.id });
  expect(accepted).toMatchObject({ botLetter: { kind: "reply", peerStage: "accepted", text: "已接手修复" } });
  expect(progress).toMatchObject({ botLetter: { kind: "reply", peerStage: "progress", text: "正在验证" } });
  expect(store.findItems(home.id, "user", { "botLetter.peerRequestId": first!.id })).toHaveLength(2);
  host.bots.save({ changes: { preferences: { ...preferences, allowPeerCollaboration: false } } }, beta.id);
  expect(() => host.sessions.inbox.checkSource(progress!)).toThrow("已失效");
  expect(store.getItem(progress!.id)).toMatchObject({ delivery: "expired" });
});

it("keeps accepted peer work open and reports the final result from a later turn", async () => {
  const { host, store } = start();
  const preferences = { ...DEFAULT_BOT_PREFERENCES, allowPeerCollaboration: true };
  const sender = host.bots.save({ ...input, preferences });
  const receiver = host.bots.save({ ...input, name: "执行搭档", preferences });
  const source = await host.bots.home(sender.id);
  await host.sessions.sendMessage(source.id, "安排执行 [[slow]]", [], [], { fromPerson: true });
  await vi.waitFor(() => expect(store.getSession(source.id)?.status).toBe("running"));
  const sent = (await host.bots.contactPeer(source.id, { botId: receiver.id, kind: "handoff", text: "分两轮处理 [[slow]]" }))!;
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

it("fans out to group members, keeps separate conversations and does not repeat on retry", async () => {
  const { host, store } = start();
  const alpha = host.bots.save(input);
  const beta = host.bots.save({ ...input, name: "β reviewer" });
  // Start the shared fake profile before two calls attempt to use it concurrently.
  await host.bots.home(alpha.id);
  const group = host.bots.saveGroup({ name: "复核组", memberIds: [alpha.id, beta.id] });
  const first = await host.bots.post(group.id, { id: "post-1", text: "Inspect the same change", targetIds: [alpha.id, beta.id] });
  expect(first.replies.map((r) => r.botId).sort()).toEqual([alpha.id, beta.id].sort());
  expect(new Set(first.replies.map((r) => r.sessionId)).size).toBe(2);
  await vi.waitFor(() => expect(host.bots.posts(group.id)[0]?.replies.map(({ status, result }) => ({ status, result }))).toEqual([expect.objectContaining({ status: "completed" }), expect.objectContaining({ status: "completed" })]));
  const next = await host.bots.post(group.id, { id: "post-2", text: "Second opinion", targetIds: [alpha.id] });
  expect(next.replies[0]?.sessionId).toBe(first.replies.find((r) => r.botId === alpha.id)?.sessionId);
  await host.bots.post(group.id, { id: "post-2", text: "Second opinion", targetIds: [alpha.id] });
  expect(store.findItems(next.replies[0]!.sessionId!, "user")).toHaveLength(2);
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
  expect(inbox.text).not.toContain("另一组的独立消息");
  expect(inbox.text).not.toContain(outsider.id);
  const ask = (target: string, text = "你在吗？") => host.bots.askGroupMember(sessionId, source.id, target, text);
  await expect(host.bots.askGroupMember(home.id, source.id, beta.id, "你在吗？")).rejects.toThrow("本会话");
  for (const target of [outsider.id, alpha.id]) await expect(ask(target)).rejects.toThrow("另一位已启用的成员");
  host.bots.patch(beta.id, { enabled: false });
  await expect(ask(beta.id)).rejects.toThrow("已启用");
  host.bots.patch(beta.id, { enabled: true });
  host.bots.save({ ...input, name: beta.name, preferences: { ...DEFAULT_BOT_PREFERENCES, allowGroupAsk: false } }, beta.id);
  await expect(ask(beta.id)).rejects.toThrow("不接收其他 Bot 的提问");
  host.bots.save({ ...input, name: beta.name, preferences: DEFAULT_BOT_PREFERENCES }, beta.id);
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
  await host.bots.stopGroupReply(group.id, question.id, beta.id);
  await host.bots.stopGroupReply(group.id, working.id, alpha.id);
  await vi.waitFor(() => expect(host.bots.posts(group.id).find((post) => post.id === working.id)?.replies[0]?.status).toBe("stopped"));
  await expect(ask(beta.id)).rejects.toThrow("当前群组消息");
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

it("preserves ordinary group messages, update fields independently and retain historical replies when deleting members", async () => {
  const { host, store } = start();
  const alpha = host.bots.save(input);
  const beta = host.bots.save({ ...input, name: "回归审核员" });
  const gamma = host.bots.save({ ...input, name: "测试员" });
  const group = host.bots.saveGroup({ name: "复核组", memberIds: [alpha.id, beta.id] });
  const none = { id: "note", text: "只记录一条消息", targetIds: [] };
  expect(await host.bots.post(group.id, none)).toMatchObject({ ...none, replies: [], dispatchComplete: true });
  expect(await host.bots.post(group.id, none)).toMatchObject({ ...none, replies: [] });
  await expect(host.bots.post(group.id, { ...none, text: "另一个内容" })).rejects.toThrow("编号已用于");
  await expect(host.bots.post(group.id, { id: "non-member", text: "发给外部", targetIds: [gamma.id] })).rejects.toThrow("已启用的群组成员");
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

it("accepts a scoped webhook event over Relay, deduplicates delivery, and keeps results private by default", async () => {
  const { host, root, store } = start();
  const relayStore = new RelayStore(":memory:");
  const relay = await startRelayServer({ store: relayStore, host: "127.0.0.1", port: 0 });
  cleanup.push(async () => { await relay.close(); relayStore.close(); });
  const account = relayStore.register("bot-user", "mock-password");
  const other = relayStore.register("another-user", "mock-password");
  const env = { AMO_HOME: join(root, "platform"), COMPUTERNAME: "DEV-PC" };
  const protector: Protector = { protect: async (value) => Buffer.from(value).toString("base64"), unprotect: async (value) => Buffer.from(value, "base64").toString() };
  await saveAccount({ server: relay.url, name: account.name, key: account.key }, { env, protector });
  host.teamLink.start({ env, protector });
  await vi.waitFor(() => expect(host.teamLink.login()?.account.name).toBe(account.name));
  const bot = host.bots.save(input);
  const hook = await host.bots.addWebhook(bot.id, false);
  expect(await host.bots.listWebhooks(bot.id)).toEqual([{ id: hook.id, botId: bot.id, url: hook.url, allowResult: false }]);
  const post = (token: string, text: string) => fetch(hook.url, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ eventId: "push-123", text }) });
  expect((await post("wrong", "check release notes")).status).toBe(401);
  expect((await post(hook.token, "check release notes")).status).toBe(202);
  expect((await post(hook.token, "check release notes")).status).toBe(202);
  expect((await post(hook.token, "replace previous content")).status).toBe(409);
  const device = host.teamLink.login()!.deviceId;
  const limited = await fetch(`${relay.url}/api/bot-hook-inbox?device=${encodeURIComponent(device)}`, { headers: { Authorization: `Bearer ${other.key}` } });
  expect(await limited.json()).toEqual([]);
  await vi.waitFor(async () => {
    await host.bots.webhooks.sync();
    const response = await fetch(`${hook.url}/events/push-123`, { headers: { Authorization: `Bearer ${hook.token}` } });
    expect(await response.json()).toEqual({ eventId: "push-123", status: "completed" });
  });
  const [request] = host.bots.requests(null);
  expect(request).toMatchObject({ status: "completed", result: expect.any(String) });
  expect(store.findItems(request!.sessionId!, "user")).toHaveLength(1);
  await host.bots.removeWebhook(bot.id, hook.id);
  expect((await post(hook.token, "reset")).status).toBe(401);
});

it("validates collaboration flow stages and keeps a run's stages when the flow changes", async () => {
  const { host } = start();
  const dev = host.bots.save({ ...input, name: "开发搭档" });
  const tester = host.bots.save({ ...input, name: "测试搭档" });
  expect(() => host.bots.flows.save({ name: "单阶段", workspaceId: null, stages: [{ name: "开发", botId: dev.id }] })).toThrow("2 到 8 个阶段");
  expect(() => host.bots.flows.save({ name: "向后退回", workspaceId: null, stages: [{ id: "a", name: "开发", botId: dev.id, onFail: "b" }, { id: "b", name: "测试", botId: tester.id }] }))
    .toThrow("前面的阶段");
  expect(() => host.bots.flows.save({ name: "次数", workspaceId: null, maxRetries: 0, stages: [{ name: "开发", botId: dev.id }, { name: "测试", botId: tester.id }] })).toThrow("退回次数");
  const flow = host.bots.flows.save({ name: "修缺陷", workspaceId: null, stages: [{ name: "开发", botId: dev.id, instructions: "修复并自测" }, { name: "测试", botId: tester.id, instructions: "按复现步骤回归" }] });
  expect(flow).toMatchObject({ maxRetries: 3, stages: [{ id: "stage-1", name: "开发" }, { id: "stage-2", name: "测试" }] });
  expect(() => host.bots.flows.save({ name: "修缺陷", workspaceId: null, stages: flow.stages })).toThrow("同名");
  const run = await host.bots.flows.start(flow.id, { id: "run-1", text: "登录后白屏 [[slow]]" });
  expect(await host.bots.flows.start(flow.id, { id: "run-1", text: "登录后白屏 [[slow]]" })).toMatchObject({ id: run.id });
  await expect(host.bots.flows.start(flow.id, { id: "run-1", text: "另一件事" })).rejects.toThrow("另一次流程");
  host.bots.flows.save({ ...flow, stages: [...flow.stages, { name: "验收", botId: dev.id }] }, flow.id);
  expect(host.bots.flows.run(run.id).stages).toHaveLength(2);
  host.bots.flows.remove(flow.id);
  expect(host.bots.flows.runs(tester.id).map(({ id }) => id)).toEqual([run.id]);
});

/** Reports the run's current step from its chat and waits until the Host has followed it up. */
async function settleStep(host: HostService, runId: string, outcome: "passed" | "failed", report: string) {
  const current = host.bots.flows.run(runId);
  const step = current.steps.length - 1;
  await host.bots.flows.report(current.steps[step]!.sessionId!, { runId, step, outcome, report });
  return host.bots.flows.idle(runId);
}

it("routes a flow to the next stage, back for rework and to a recheck, then waits after too many returns", async () => {
  const { host, store } = start();
  const lead = host.bots.save({ ...input, name: "协调员" });
  const dev = host.bots.save({ ...input, name: "开发搭档" });
  const tester = host.bots.save({ ...input, name: "测试搭档" });
  const source = await host.bots.home(lead.id);
  const flow = host.bots.flows.save({ name: "修缺陷", workspaceId: null, maxRetries: 1, stages: [{ name: "开发", botId: dev.id }, { name: "测试", botId: tester.id }] });
  let run = await host.bots.flows.start(flow.id, { id: "run-loop", text: "登录后白屏 [[slow]]" }, source.id);
  const devChat = run.steps[0]!.sessionId!;
  expect(store.getSession(devChat)?.taskId).toBe(host.bots.bot(dev.id).taskId);
  expect(store.getItem(`bot-request:${run.steps[0]!.requestId}`)).toMatchObject({ botLetter: { kind: "request", heading: "协作流程「修缺陷」· 开发", text: expect.stringContaining("step 为 0") } });
  await expect(host.bots.flows.report(source.id, { runId: run.id, step: 0, outcome: "passed", report: "冒充" })).rejects.toThrow("这个流程阶段的聊天");
  await expect(host.bots.flows.start(flow.id, { id: "nested", text: "在阶段里再开" }, devChat)).rejects.toThrow("不能再启动流程");
  await host.bots.flows.report(devChat, { runId: run.id, step: 0, outcome: "passed", report: "改了空指针，单测通过" });
  // A retried call for a step that is already followed up returns quietly instead of looking like a failure.
  await host.bots.flows.report(devChat, { runId: run.id, step: 0, outcome: "passed", report: "改了空指针，单测通过" });
  run = await host.bots.flows.idle(run.id);
  expect(run).toMatchObject({ status: "running", stageIndex: 1 });
  const testChat = run.steps[1]!.sessionId!;
  expect(testChat).not.toBe(devChat);
  expect(store.getItem(`bot-request:${run.steps[1]!.requestId}`)).toMatchObject({ botLetter: { text: expect.stringContaining("改了空指针，单测通过") } });
  run = await settleStep(host, run.id, "failed", "退出登录再进入仍白屏");
  expect(run).toMatchObject({ status: "running", stageIndex: 0, returns: { "stage-1": 1 } });
  expect(run.steps[2]).toMatchObject({ reason: "rework", sessionId: devChat });
  expect(store.getItem(`bot-request:${run.steps[2]!.requestId}`)).toMatchObject({ botLetter: { text: expect.stringContaining("退出登录再进入仍白屏") } });
  run = await settleStep(host, run.id, "passed", "补了登出时的状态清理");
  expect(run.steps[3]).toMatchObject({ reason: "recheck", sessionId: testChat });
  run = await settleStep(host, run.id, "failed", "仍白屏");
  expect(run).toMatchObject({ status: "waiting", waitingReason: expect.stringContaining("连续 1 次") });
  expect(store.findItems(source.id, "user").some((item) => item.type === "user" && item.botLetter?.kind === "reply" && item.botLetter.heading.includes("等你决定"))).toBe(true);
  await expect(host.bots.flows.report(testChat, { runId: run.id, step: 3, outcome: "passed", report: "再看一下" })).rejects.toThrow("已经回报");
  run = await host.bots.flows.resolve(run.id, { action: "retry", note: "先查缓存" });
  expect(run).toMatchObject({ status: "running", stageIndex: 0, returns: { "stage-1": 2 } });
  expect(run.steps.at(-1)!.context).toContain("先查缓存");
  run = await settleStep(host, run.id, "passed", "清了缓存");
  run = await settleStep(host, run.id, "failed", "偶现");
  expect(run).toMatchObject({ status: "waiting" });
  run = await host.bots.flows.resolve(run.id, { action: "pass", note: "偶现问题另开单" });
  expect(run).toMatchObject({ status: "completed", steps: expect.arrayContaining([expect.objectContaining({ resolvedBy: "person", report: "偶现问题另开单" })]) });
  await vi.waitFor(() => expect(store.findItems(source.id, "user").some((item) => item.type === "user" && item.botLetter?.kind === "reply" && item.botLetter.heading.includes("已完成"))).toBe(true));
}, 15_000);

it("counts returns per failing check, rechecks only a failed check and keeps the rework reason across a retry", async () => {
  const { host } = start();
  const dev = host.bots.save({ ...input, name: "开发搭档" });
  const tester = host.bots.save({ ...input, name: "测试搭档" });
  const reviewer = host.bots.save({ ...input, name: "评审搭档" });
  const flow = host.bots.flows.save({ name: "三段", workspaceId: null, maxRetries: 1, stages: [
    { id: "dev", name: "开发", botId: dev.id }, { id: "test", name: "测试", botId: tester.id }, { id: "review", name: "评审", botId: reviewer.id, onFail: "dev" }] });
  let run = await host.bots.flows.start(flow.id, { id: "run-three", text: "加导出按钮 [[slow]]" });
  run = await settleStep(host, run.id, "passed", "做好了");
  run = await settleStep(host, run.id, "failed", "导出为空");
  run = await settleStep(host, run.id, "passed", "补了数据");
  expect(run.steps.at(-1)).toMatchObject({ stageId: "test", reason: "recheck" });
  run = await settleStep(host, run.id, "passed", "导出正常");
  // The review's own first failure goes back to 开发 even though 测试 already used its one return.
  run = await settleStep(host, run.id, "failed", "命名不规范");
  expect(run).toMatchObject({ status: "running", stageIndex: 0, attempts: { "review>dev": 1 } });
  run = await settleStep(host, run.id, "passed", "改了命名");
  // 测试 passed last time, so this is a plain handover rather than a recheck of an old problem.
  expect(run.steps.at(-1)).toMatchObject({ stageId: "test", reason: "next" });
  run = await settleStep(host, run.id, "passed", "导出正常");
  host.bots.patch(dev.id, { enabled: false });
  run = await settleStep(host, run.id, "failed", "还有一处命名");
  expect(run).toMatchObject({ status: "waiting", waitingReason: expect.stringContaining("连续 1 次") });
  host.bots.patch(dev.id, { enabled: true });
  run = await host.bots.flows.resolve(run.id, { action: "retry" });
  expect(run.steps.at(-1)).toMatchObject({ stageId: "dev", reason: "rework", context: expect.stringContaining("还有一处命名") });
  // A rework that cannot start is sent again with its reason when the person retries.
  host.bots.patch(dev.id, { enabled: false });
  run = await settleStep(host, run.id, "passed", "改完了");
  run = await settleStep(host, run.id, "passed", "导出正常");
  run = await settleStep(host, run.id, "failed", "又一处");
  expect(run).toMatchObject({ status: "waiting" });
  run = await host.bots.flows.resolve(run.id, { action: "retry" });
  expect(run).toMatchObject({ status: "waiting", waitingReason: expect.stringContaining("未能开始") });
  host.bots.patch(dev.id, { enabled: true });
  run = await host.bots.flows.resolve(run.id, { action: "retry" });
  expect(run).toMatchObject({ status: "running", stageIndex: 0 });
  expect(run.steps.at(-1)).toMatchObject({ reason: "rework", context: expect.stringContaining("又一处") });
}, 20_000);

it("recovers a stage chat that was opened but not recorded before a restart", async () => {
  const { host, store } = start();
  const dev = host.bots.save({ ...input, name: "开发搭档" });
  const tester = host.bots.save({ ...input, name: "测试搭档" });
  const flow = host.bots.flows.save({ name: "修缺陷", workspaceId: null, stages: [{ name: "开发", botId: dev.id }, { name: "测试", botId: tester.id }] });
  const run = await host.bots.flows.start(flow.id, { id: "run-restart", text: "修复 [[slow]]" });
  const chat = run.steps[0]!.sessionId!;
  const forget = () => store.db.prepare("UPDATE studio_bot_flow_runs SET data = json_set(data, '$.steps[0].sessionId', NULL) WHERE id = ?").run(run.id);
  forget();
  host.bots.flows.recover();
  expect(host.bots.flows.run(run.id).steps[0]!.sessionId).toBe(chat);
  // Without recovery the report still finds the chat through the stage request.
  forget();
  await host.bots.flows.report(chat, { runId: run.id, step: 0, outcome: "passed", report: "修好了" });
  expect(await host.bots.flows.idle(run.id)).toMatchObject({ stageIndex: 1, steps: [{ sessionId: chat, outcome: "passed" }, { stageName: "测试" }] });
}, 15_000);

it("asks a stage Bot once more when its turn ends without a report, then waits for the person", async () => {
  const { host } = start();
  const dev = host.bots.save({ ...input, name: "开发搭档" });
  const tester = host.bots.save({ ...input, name: "测试搭档" });
  const flow = host.bots.flows.save({ name: "修缺陷", workspaceId: null, stages: [{ name: "开发", botId: dev.id }, { name: "测试", botId: tester.id }] });
  const run = await host.bots.flows.start(flow.id, { id: "run-quiet", text: "整理日志" });
  await vi.waitFor(() => expect(host.bots.flows.run(run.id)).toMatchObject({ status: "waiting", waitingReason: expect.stringContaining("没有回报结论") }), { timeout: 10_000 });
  const settled = host.bots.flows.run(run.id);
  expect(settled.steps.map(({ reason }) => reason)).toEqual(["start", "nudge"]);
  expect(settled.steps[1]!.sessionId).toBe(settled.steps[0]!.sessionId);
  await host.bots.flows.stop(run.id);
  expect(host.bots.flows.run(run.id)).toMatchObject({ status: "stopped" });
}, 15_000);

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
