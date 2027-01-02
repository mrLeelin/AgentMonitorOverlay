import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir, startFakeAppServer } from "@amo-studio/testkit";
import type { GroupWorkDraft, ModelProfile, StudioBot, Workspace } from "@amo-studio/protocol";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { writeModelPrefs } from "../../core/model-prefs.js";
import { setWorkspaceAllowedBots } from "../../store/workspace-bots.js";
import { discussion, returnDiscussion, sendDiscussion } from "../bots/discussion.js";
import { GroupWork } from "./group-work.js";

const profiles: ModelProfile[] = [{ id: "local", label: "模拟渠道", runtime: "codex", provider: null, model: "mock" }];
let root: string, store: Store, servers: FakeServers, host: HostService, project: Workspace;
let author: StudioBot, member: StudioBot, groupId: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-discussion-"));
  store = new Store(join(root, "studio.db"));
  servers = new FakeServers(profiles);
  host = new HostService(store, new CodexRuntime({ store, servers, profiles }), profiles, { commonDir: join(root, "common") });
  project = host.projects.addWorkspace({ name: "项目甲", path: root });
  const bot = { purpose: "评议", profileId: "local", workspaceId: project.id, enabled: true, memory: "" };
  author = host.bots.save({ ...bot, name: "作者" });
  member = host.bots.save({ ...bot, name: "成员" });
  groupId = host.bots.saveGroup({ name: "讨论", memberIds: [author.id, member.id] }).id;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await host.stopWorkflows();
  await servers.close();
  store.close();
  await removeTempDir(root);
});

const group = () => new GroupWork(host, groupId);
const lookup = (raw: Record<string, unknown>) => host.outcomeLibrary.preview(raw);
async function newWork(action: "local" | "execute") {
  await host.bots.post(groupId, { id: "plan", targetIds: [], text: "讨论后开工" });
  const target: GroupWorkDraft["target"] = action === "execute" ? { action, title: "独立任务", botId: member.id } :
    { action, title: "本地主控", profileId: "local", useWorktree: false };
  const draft = { operationId: "start", workspaceId: project.id, sources: [{ postId: "plan" }], text: action === "execute" ? "只读复核方案一" : "采用方案一", readOnly:action==="execute", target };
  return { ...draft, revision: group().preview(draft).revision };
}

async function fromChat() {
  const session = await host.bots.home(author.id);
  store.appendItem({ id: "private", sessionId: session.id, createdAt: new Date().toISOString(), type: "agent", markdown: "仅供本人参考", streaming: false });
  const input = { groupId, postId: "share", targetIds: [member.id], source: { kind: "chat", sessionId: session.id, itemId: "private" }, text: "可见摘录" };
  const { result } = discussion(host, input, lookup);
  await sendDiscussion(host, { ...input, revision: result.revision }, lookup);
  await vi.waitFor(() => expect(host.bots.posts(groupId)[0]?.replies[0]?.status).toBe("completed"), { timeout: 5000 });
  const reply = host.bots.posts(groupId)[0]!.replies[0]!;
  return { session, reply, back: { groupId, postId: input.postId, replyId: reply.id } };
}

it("keeps an independent group commission out of the recipient's private home conversation", async () => {
  const home = await host.bots.home(member.id);
  const receipt = await group().submit(await newWork("execute"));
  await vi.waitFor(() => expect(group().board(false).cards[0]?.receipt.state).toBe("delivered"));
  const card = host.bots.work.board(member.id).cards.find(c => c.taskId === receipt.taskId)!;
  const worker = store.listSessions({ taskId: receipt.taskId })[0]!;
  await host.planReviews.run(worker.id, { action: "request", plan: "群内独立任务的计划" }).catch(() => undefined);
  const privateReviews = store.findItems(home.id, "user").filter(i => i.id.startsWith("plan-review:"));
  expect.soft(privateReviews).toHaveLength(0);
  expect.soft(card.sourceSessionId).not.toBe(home.id);
  expect.soft(card.follow?.sessionId).not.toBe(home.id);
});

it("preserves a failed local start when reopening the group or retrying the same operation", async () => {
  const draft = await newWork("local");
  vi.spyOn(host.runtime, "startSession").mockRejectedValueOnce(new Error("模拟启动时渠道离线"));
  const receipt = await group().submit(draft);
  expect(receipt.state).toBe("failed");
  const again = await group().submit(draft);
  expect(store.listTasks().filter(t => t.lead)).toHaveLength(1);
  expect([group().board(false).cards[0]?.receipt.state, again.state]).toEqual(["failed", "failed"]);
});

it("does not treat an unrelated inquiry as delivery of a failed group launch", async () => {
  const draft = await newWork("local");
  vi.spyOn(host.runtime, "startSession").mockRejectedValueOnce(new Error("模拟启动时渠道离线"));
  const receipt = await group().submit(draft);
  expect(receipt.state).toBe("failed");
  const session = await host.tasks.addSession(receipt.taskId, { profileId: "local", text: "只聊一下近况", purpose: "inquiry" }, undefined, undefined, true);
  await vi.waitFor(() => expect(store.getSession(session.id)?.status).toBe("idle"));
  expect(store.findItems(session.id, "user").some(i => i.type === "user" && !i.delivery && i.text.includes(draft.text))).toBe(false);
  expect(group().board(false).cards[0]?.receipt.state).not.toBe("delivered");
});

it("revalidates the original recipient when the author loses access during discussion", async () => {
  const { session, reply, back } = await fromChat();
  expect(returnDiscussion(host, back, lookup)).toMatchObject({ sessionId: session.id, botId: author.id });
  expect(store.findItems(reply.sessionId!, "user").some(i => i.type === "user" && i.text.includes("仅供本人参考"))).toBe(false);
  setWorkspaceAllowedBots(store, project.id, [member.id]);
  expect(() => host.bots.work.assertProject(author.id, project.id)).toThrow();
  expect(() => returnDiscussion(host, back, lookup)).toThrow();
});

it("returns the complete selected advice, including a qualification beyond the list excerpt", async () => {
  const response = "方案一可以用。" + "细节".repeat(2100) + "仅限编辑器验证，不能用于上线。";
  servers.fakes.set("local", await startFakeAppServer({ script: async ctx => { await ctx.agentMessage(response); } }));
  const { reply, back } = await fromChat();
  expect(host.bots.appointmentRequest(reply.id).result).toBe(response);
  const draft = returnDiscussion(host, back, lookup);
  expect(draft.text.endsWith("仅限编辑器验证，不能用于上线。")).toBe(true);
});

it("returns a single receipt for concurrent independent launches from two windows", async () => {
  const first = await newWork("execute");
  const second = { ...first, operationId: "second" };
  second.revision = group().preview(second).revision;
  const results = await Promise.allSettled([group().submit(first), group().submit(second)]);
  expect(group().board(false).cards).toHaveLength(1);
  if (results[1]?.status === "rejected") throw results[1].reason;
  expect(results.map(r => r.status)).toEqual(["fulfilled", "fulfilled"]);
  expect(new Set(results.map(r => r.status === "fulfilled" && r.value.taskId)).size).toBe(1);
});

it("keeps a private return bound to the original session when the author opens a new home", async () => {
  const { session, back } = await fromChat();
  const fresh = await host.bots.home(author.id, true);
  expect(fresh.id).not.toBe(session.id);
  expect(returnDiscussion(host, back, lookup)).toMatchObject({ taskId: session.taskId, sessionId: session.id, botId: author.id });
  expect(store.findItems(fresh.id, "user")).toHaveLength(0);
});

it("does not change the effective launch model after a second window edits channel defaults", async () => {
  writeModelPrefs(store, profiles, { local: { model: "fake-model", effort: "low" } });
  const draft = await newWork("local");
  writeModelPrefs(store, profiles, { local: { model: "fake-slow", effort: "high" } });
  const receipt = await group().submit(draft).catch(() => undefined);
  if (!receipt) {
    expect(store.listTasks().filter(t => t.lead)).toHaveLength(0);
    return;
  }
  expect(store.listSessions({ taskId: receipt.taskId })[0]?.options.model).toBe("fake-model");
});

it("does not turn a group conversation into a private share source when its room is deleted", async () => {
  const { reply } = await fromChat();
  const itemId = store.findItems(reply.sessionId!, "agent")[0]!.id;
  const next = host.bots.saveGroup({ name: "另一个群", memberIds: [member.id] });
  const input = { groupId: next.id, postId: "new-post", targetIds: [member.id], source: { kind: "chat", sessionId: reply.sessionId, itemId }, text: "继续讨论" };
  expect(() => discussion(host, input, lookup)).toThrow("私聊");
  await host.bots.removeGroup(groupId);
  expect(() => discussion(host, input, lookup)).toThrow();
});

it("rechecks the independent recipient's project after the card is saved and before the first model turn", async () => {
  const draft = await newWork("execute");
  const original = host.tasks.withDefaults.bind(host.tasks);
  let cardExisted = false;
  vi.spyOn(host.tasks, "withDefaults").mockImplementationOnce(async (...args) => {
    const options = await original(...args);
    cardExisted = group().board(false).cards.length === 1;
    setWorkspaceAllowedBots(store, project.id, [author.id]);
    return options;
  });
  const receipt = await group().submit(draft);
  expect(cardExisted).toBe(true);
  expect(() => host.bots.work.assertProject(member.id, project.id)).toThrow();
  expect(group().board(false).cards).toHaveLength(0);
  const sessions = store.listSessions({ taskId: receipt.taskId });
  const sent = sessions.flatMap(s => store.findItems(s.id, "user")).filter(i => i.type === "user" && !i.delivery && i.text.includes(draft.text));
  expect.soft(sent).toHaveLength(0);
  expect(servers.fakes.get("local")?.calls.filter(c => c.method === "turn/start") ?? []).toHaveLength(0);
});

it("returns a child conclusion to the replacement root session and keeps the original child number", async () => {
  const launch = await newWork("local");
  const draft = { ...launch, target: { action: "lead", botId: author.id, title: "初始负责人", useWorktree: false } };
  const receipt = await group().submit({ ...draft, revision: group().preview(draft).revision });
  await vi.waitFor(() => expect(group().board(false).cards[0]?.blocked).toBeUndefined(), { timeout: 5000 });
  const rootTask = store.getTask(receipt.taskId)!;
  const child = store.createTask({ title: "调整后坐力", workspaceId: project.id, topicId: rootTask.topicId, managerTaskId: receipt.taskId });
  const entry = host.outcomeLibrary.saveConclusion({ workspaceId: project.id, taskId: child.id, title: "结论", text: "保持散布" });
  const selection = { workspaceId: project.id, taskId: child.id, entryId: entry.id };
  const input = { groupId, postId: "child-post", targetIds: [member.id], source: { ...selection, kind: "outcome", revision: lookup(selection).revision }, text: "调整散布吗" };
  await sendDiscussion(host, { ...input, revision: discussion(host, input, lookup).result.revision }, lookup);
  await vi.waitFor(() => expect(host.bots.posts(groupId)[0]?.replies[0]?.status).toBe("completed"), { timeout: 5000 });
  const reply = host.bots.posts(groupId)[0]!.replies[0]!;
  const old = host.botLeads.currentTerm(receipt.taskId)!;
  host.botLeads.control(receipt.taskId, { action: "replace", expectedTerm: old, botId: member.id, operationId: "replace-lead" });
  await vi.waitFor(() => {
    const card = group().board(false).cards[0]!;
    expect(card.ownerId).toBe(member.id);
    expect(card.blocked).toBeUndefined();
  }, { timeout: 5000 });
  const current = host.botLeads.currentTerm(receipt.taskId)!;
  expect(current.sessionId).not.toBe(old.sessionId);
  const back = returnDiscussion(host, { groupId, postId: input.postId, replyId: reply.id }, lookup);
  expect(back).toMatchObject({ taskId: receipt.taskId, sessionId: current.sessionId, text: expect.stringContaining(child.id) });
  expect(store.listTasks().filter(t => t.lead)).toHaveLength(1);
}, 15000);
