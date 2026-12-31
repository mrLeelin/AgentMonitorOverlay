import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelProfile, StudioBot, Workspace } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { CONTACT_KEY, contacts, rememberContact } from "../../store/responsibility.js";
import { Store } from "../../store/store.js";
import { GroupWork } from "../botleads/group-work.js";
import { ResponsibilitySnapshot, respondAtEntry } from "./service.js";

const profiles: ModelProfile[] = [{ id: "local", runtime: "codex", provider: null, label: "模拟", model: "mock" }];
let path: string, store: Store, host: HostService, servers: FakeServers, project: Workspace, other: Workspace, bot: StudioBot, peer: StudioBot, group: string;
function boot() {
  store = new Store(join(path, "studio.db"));
  servers = new FakeServers(profiles);
  host = new HostService(store, new CodexRuntime({ store, servers, profiles }), profiles, { commonDir: join(path, "common") });
}
async function stop() { await host.stopWorkflows(); await servers.close(); store.close(); }
beforeEach(() => {
  path = mkdtempSync(join(tmpdir(), "amo-studio-test-origins-"));
  boot();
  const workspace = (name: string) => {
    mkdirSync(join(path, name));
    return host.projects.addWorkspace({ name, path: join(path, name) });
  };
  project = workspace("One");
  other = workspace("Two");
  const input = { profileId: "local", enabled: true, purpose: "整理资料", memory: "", workspaceId: project.id };
  bot = host.bots.save({ ...input, name: "小青" });
  peer = host.bots.save({ ...input, name: "小红" });
  group = host.bots.saveGroup({ name: "资料组", memberIds: [bot.id, peer.id] }).id;
});
afterEach(async () => { vi.restoreAllMocks(); await stop(); await removeTempDir(path); });

const view = (kind: string, id: string, badge = false) => new ResponsibilitySnapshot(host).view(kind, id, badge).chains;
const ticket = (sessionId: string | null) => ({
  intent: "create", title: "新工单", topic: { topicTitle: "试用" }, workspaceId: project.id, operationId: randomUUID(),
  botId: bot.id, originChat: { botId: bot.id, sessionId }, source: { kind: "manual" }, sourceUse: "new-goal", useWorktree: false, start: false,
});

it("keeps empty, main and temporary chat tickets on their bot without turning board appointments into chat commissions", async () => {
  const blank = await host.botLeads.appointFromUi(ticket(null));
  expect(host.bots.chats(bot.id)).toEqual([]);
  expect(contacts(store).get(blank.taskId)?.origin).toEqual({ kind: "bot", id: bot.id });
  const main = await host.bots.home(bot.id);
  const fromMenu = { ...ticket(main.id), title: "主聊天交办" };
  const menu = await host.botLeads.appointFromUi(fromMenu);
  expect(await host.botLeads.appointFromUi(fromMenu)).toEqual(menu);
  const temporary = await host.bots.newChat(bot.id, { id: "temporary", text: "整理本次讨论" });
  await vi.waitFor(() => expect(store.getSession(temporary.id)?.status).toBe("idle"));
  const excerpt = await host.botLeads.appointFromUi({ ...ticket(temporary.id), title: "临时聊天交办", firstMessage: "只引用这一段" });
  expect(host.botLeads.currentTerm(excerpt.taskId)?.handoff).not.toContain("整理本次讨论");
  const board = await host.botLeads.appointFromUi({ ...ticket(null), title: "看板任命", originChat: undefined });
  expect(view("task", board.taskId)[0]?.origin).toMatchObject({ kind: "task", id: board.taskId });
  await stop(); boot();
  const jobs = view("bot", bot.id);
  expect(jobs.map(c => c.rootId).sort()).toEqual([blank.taskId, menu.taskId, excerpt.taskId].sort());
  expect(jobs.find(c => c.rootId === menu.taskId)?.origin).toMatchObject({ sessionId: main.id });
  expect(jobs.find(c => c.rootId === excerpt.taskId)?.origin).toMatchObject({ sessionId: temporary.id });
});

it("checks the selected message, chat owner and still-live conversation at the end of planning", async () => {
  const main = await host.bots.home(bot.id);
  const foreign = await host.bots.home(peer.id);
  await host.sessions.sendMessage(main.id, "这段原话用作工单材料", [], [], { fromPerson: true });
  await vi.waitFor(() => expect(store.getSession(main.id)?.status).toBe("idle"));
  const message = store.findItems(main.id, "user", { fromPerson: true })[0]!;
  const source = { kind: "user-message", sessionId: main.id, messageId: message.id };
  const cited = await host.botLeads.appointFromUi({ ...ticket(main.id), source });
  expect(host.botLeads.currentTerm(cited.taskId)?.handoff).toContain("这段原话");
  expect(view("task", cited.taskId)[0]?.origin).toMatchObject({ kind: "bot", id: bot.id, sessionId: main.id });
  await expect(host.botLeads.appointFromUi({ ...ticket(foreign.id), source })).rejects.toThrow("不一致");
  await expect(host.botLeads.appointFromUi({ ...ticket(main.id), botId: peer.id })).rejects.toThrow("不一致");
  await expect(host.botLeads.appointFromUi(ticket(foreign.id))).rejects.toThrow("来源聊天");
  const original = host.taskPlans.worktrees.planLocalLead.bind(host.taskPlans.worktrees);
  vi.spyOn(host.taskPlans.worktrees, "planLocalLead").mockImplementationOnce(async (...args) => {
    const plan = await original(...args);
    await host.bots.home(bot.id, true);
    await host.sessions.archive(main.id);
    return plan;
  });
  await expect(host.botLeads.appointFromUi(ticket(main.id))).rejects.toThrow("来源聊天");
  expect(store.listTasks().filter(t => t.lead).map(t => t.id)).toEqual([cited.taskId]);
});

it("resolves only an actual local task message in the same project as the origin of a new goal", async () => {
  const { task, session } = await host.tasks.createTask({ title: "原需求", workspaceId: project.id, firstSession: { profileId: "local" } });
  await host.sessions.sendMessage(session!.id, "请拆出一个新目标", [], [], { fromPerson: true });
  await vi.waitFor(() => expect(store.getSession(session!.id)?.status).toBe("idle"));
  const source = { kind: "user-message", sessionId: session!.id, messageId: store.findItems(session!.id, "user", { fromPerson: true })[0]!.id };
  const create = (workspaceId: string) => host.botLeads.appointFromUi({ ...ticket(null), originChat: undefined, source, workspaceId });
  const here = await create(project.id);
  const elsewhere = await create(other.id);
  expect(view("task", here.taskId)[0]?.origin).toMatchObject({ kind: "task", id: task.id, sessionId: session!.id });
  expect(view("task", elsewhere.taskId)[0]?.origin).toMatchObject({ kind: "task", id: elsewhere.taskId });
  expect(view("bot", bot.id)).toEqual([]);
  expect(view("task", task.id).map(c => c.rootId).sort()).toEqual([task.id, here.taskId].sort());
});

it.each(["bot", "group"])("a moved card cannot bring a previous project's pending question back to the %s", async kind => {
  const task = store.createTask({ title: "切换项目", workspaceId: project.id, column: "doing" });
  const id = kind === "bot" ? bot.id : group;
  rememberContact(store, task.id, { kind: kind === "bot" ? "bot" : "group", id });
  const session = await host.tasks.addSession(task.id, { profileId: "local", text: "[[ask-async]]" });
  await vi.waitFor(() => expect(store.getSession(session.id)?.status).toBe("awaiting-answer"));
  const question = view(kind, id)[0]!.actions[0]!;
  const dismiss = { kind: "question", reply: { action: "dismiss" } };
  await host.tasks.patchTask(task.id, { workspaceId: other.id });
  expect(view(kind, id)[0]?.actions).toEqual([]);
  expect(view(kind, id, true)[0]?.nodes[0]?.pending).toBe(0);
  await expect(respondAtEntry(host, kind, id, task.id, question.revision, dismiss)).rejects.toThrow("变化");
  const current = await host.tasks.addSession(task.id, { profileId: "local", text: "[[ask-async]]" });
  await vi.waitFor(() => expect(store.getSession(current.id)?.status).toBe("awaiting-answer"));
  const mixed = view(kind, id)[0]!;
  expect(mixed.actions).toMatchObject([{ request: { kind: "question", item: { sessionId: current.id } } }]);
  expect(mixed.nodes[0]).toMatchObject({ pending: 1, sessionId: session.id });
  await respondAtEntry(host, kind, id, task.id, mixed.actions[0]!.revision, dismiss);
  expect(store.findItems(current.id, "question")[0]).toMatchObject({ state: "dismissed" });
  host.projects.updateWorkspace(project.id, { allowedBotIds: [host.bots.save({ ...peer, name: "新成员" }).id] });
  expect(view(kind, id)).toEqual([]);
  const local = view("task", task.id)[0]!;
  expect(local.contact).toMatchObject({ kind: "task", id: task.id });
  expect(local.nodes[0]).toMatchObject({ sessionId: session.id, issue: expect.stringContaining("原会话核对") });
  const item = store.findItems(session.id, "question")[0]!;
  expect(item).toMatchObject({ state: "pending" });
  await host.sessions.answerQuestion(session.id, item.id, dismiss.reply);
  expect(store.getItem(item.id)).toMatchObject({ state: "dismissed" });
  expect(view(kind, id)[0]?.nodes[0]?.issue).toBeUndefined();
});

it("recovers an original personal assignment before a first chat but not a deleted group's single assignment or an incomplete receipt", async () => {
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: project.path, windowsHide: true });
  git("init", "-qb", "main");
  git("commit", "--allow-empty", "-qm", "Fixture");
  const work = host.bots.work;
  const assign = async (title: string) => {
    const data = { operationId: randomUUID(), title, text: "整理资料", attachments: [], workspaceId: project.id };
    return (await work.dispatch(bot.id, { ...data, revision: work.preview(bot.id, data).revision })).taskId;
  };
  const one = await assign("个人委托");
  const incomplete = await assign("缺少来源");
  await host.bots.post(group, { id: "post", text: "核对", targetIds: [] });
  const draft = { operationId: randomUUID(), sources: [{ postId: "post" }], text: "只读核对", workspaceId: project.id,
    target: { action: "execute", title: "团队委托", botId: bot.id } };
  const team = new GroupWork(host, group);
  const { taskId: fromGroup } = await team.submit({ ...draft, revision: team.preview(draft).revision });
  await vi.waitFor(() => expect(store.listSessions().filter(s => s.status !== "idle")).toEqual([]));
  await host.bots.removeGroup(group);
  for (const id of [one, incomplete, fromGroup]) store.deleteKv(CONTACT_KEY + id);
  const key = "bots.work:" + bot.id;
  const receipts = JSON.parse(store.getKv(key)!.value);
  delete receipts.starts.find((s: { taskId: string }) => s.taskId === incomplete).operationId;
  store.setKv(key, JSON.stringify(receipts));
  await stop(); boot();
  expect(view("bot", bot.id).map(c => c.rootId)).toEqual([one]);
  for (const id of [incomplete, fromGroup]) expect(view("task", id)[0]?.origin).toMatchObject({ kind: "task", id });
});
