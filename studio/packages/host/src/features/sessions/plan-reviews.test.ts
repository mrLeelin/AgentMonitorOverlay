import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ModelProfile, Session } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { amoToolsFor } from "../../mcp/tools.js";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { ClaudeAsks } from "../../runtime/claude/asks.js";
import type { ClaudeCore } from "../../runtime/claude/core.js";
import type { Live } from "../../runtime/claude/live.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { registerIsolatedOrderTask } from "../../store/work-order-identity.js";
import { startLeadFixture } from "../botleads/lead.test-support.js";

const profiles: ModelProfile[] = [{ id: "test", label: "测试", runtime: "codex", provider: null, model: "test-model" }];
let folder: string, store: Store, servers: FakeServers, service: HostService, parent: Session, child: Session;
beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), "amo-test-plan-review-"));
  store = new Store(join(folder, "studio.db"));
  servers = new FakeServers(profiles);
  service = new HostService(store, new CodexRuntime({ store, servers, profiles }), profiles, { commonDir: join(folder, "common") });
  const workspace = store.addWorkspace({ name: "项目", path: folder });
  const task = store.createTask({ title: "普通任务", workspaceId: workspace.id });
  parent = await service.tasks.addSession(task.id, { profileId: "test" });
  child = await service.tasks.addSession(task.id, { profileId: "test" });
  store.setSessionStartedBy(child.id, parent.id);
});
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); await servers.close(); store.close(); removeTempDir(folder); });

const tool = (s: Session) => amoToolsFor(service, { sessionId: s.id }).find(t => t.name === "plan_review")!;
const messages = (s: Session) => store.listItems(s.id).filter(i => i.type === "user" && i.id.startsWith("plan-review:"));
async function delivered(s: Session, count = 1) {
  await vi.waitFor(() => {
    expect(messages(s)).toHaveLength(count);
    expect(messages(s).at(-1)).not.toHaveProperty("delivery", "held");
    expect(store.getSession(s.id)?.status).toBe("idle");
  }, { timeout: 5000 });
  return messages(s).at(-1)!.id.split(":")[1]!;
}

it.each([["检查缓存", "revise", "先覆盖空缓存"], ["补充超时测试", "approve", "保留重试"]])("routes %s only to its parent and returns its verdict once", async (plan, action, feedback) => {
  expect(service.planReviews.reviewer(parent.id)).toBeUndefined();
  expect((await tool(child).run({ action: "request", plan })).isError).not.toBe(true);
  const reviewId = await delivered(parent);
  expect(messages(parent)[0]).toMatchObject({ text: expect.stringContaining(JSON.stringify({ reviewId, sessionId: child.id, plan })) });
  const reply = { action, reviewId, feedback };
  expect((await tool(child).run(reply)).isError).toBe(true);
  expect((await tool(parent).run(reply)).isError).not.toBe(true);
  expect((await tool(parent).run(reply)).isError).toBe(true);
  await delivered(child);
  expect(messages(child)[0]).toMatchObject({ text: expect.stringContaining(JSON.stringify({ reviewId, action, feedback })) });
  expect(store.listKv("plan-review:")).toHaveLength(0);
});

it("does not infer delegation from a user fork or session_start forPerson", async () => {
  const fork = await service.sessions.fork(parent.id);
  expect(fork).toMatchObject({ parentId: parent.id, kind: "fork" });
  const personal = await service.sessions.startPeer(parent.id, { text: "留给本人", forPerson: true });
  for (const s of [parent, fork, personal]) {
    expect(service.planReviews.native(s.id, "由用户确认", new AbortController().signal)).toBeUndefined();
    expect((await tool(s).run({ action: "request", plan: "个人计划" })).isError).toBe(true);
  }
  expect(messages(parent)).toEqual([]);
  await vi.waitFor(() => expect(store.getSession(personal.id)?.status).toBe("idle"));
});

it("binds a read-only cross-project peer before its first dispatch and delivers a held review in both directions", async () => {
  mkdirSync(join(folder, "beta"));
  const workspace = store.addWorkspace({ name: "beta", path: join(folder, "beta") });
  const send = service.sessions.sendMessage.bind(service.sessions);
  let first: string | undefined;
  vi.spyOn(service.sessions, "sendMessage").mockImplementationOnce(async (id, ...args) => {
    first = service.planReviews.reviewer(id);
    return send(id, ...args);
  });
  const peer = await service.sessions.startPeer(parent.id, { text: "只读检查", workspace: "beta", permission: "read-only" });
  expect(first).toBe(parent.id);
  expect(peer).toMatchObject({ workspaceId: workspace.id, taskId: parent.taskId, startedBy: parent.id, options: { permission: "read-only" } });
  await vi.waitFor(() => expect(store.getSession(peer.id)?.status).toBe("idle"));
  const inbox = service.sessions.inbox;
  inbox.pause(parent.id);
  const receipt = await tool(peer).run({ action: "request", plan: "检查乙项目" });
  expect(receipt.isError, receipt.content[0]!.text).not.toBe(true);
  const { reviewId, state } = JSON.parse(receipt.content[0]!.text);
  expect(state).toBe("queued");
  expect(messages(parent)[0]).toMatchObject({ delivery: "held", text: expect.stringContaining("检查乙项目") });
  const answer = { action: "revise", reviewId, feedback: "增加检查范围" };
  expect((await tool(parent).run(answer)).isError).toBe(true);
  inbox.resume(parent.id);
  await delivered(parent);
  inbox.pause(peer.id);
  expect((await tool(parent).run(answer)).isError).not.toBe(true);
  expect(messages(peer)[0]).toMatchObject({ delivery: "held", text: expect.stringContaining("增加检查范围") });
  service.planReviews.recover();
  expect(store.getKv("plan-review:" + reviewId)).toBeDefined();
  inbox.resume(peer.id);
  await delivered(peer);
  expect(store.getKv("plan-review:" + reviewId)).toBeUndefined();
  expect(store.getSession(peer.id)?.options.permission).toBe("read-only");
}, 15000);

it("rejects cached tools and native routing inside isolated self-test tasks", async () => {
  const cached = tool(child);
  registerIsolatedOrderTask(store, child.taskId!, "isolated-root", folder);
  expect(amoToolsFor(service, { sessionId: child.id })).toHaveLength(0);
  expect((await cached.run({ action: "request", plan: "不可发出" })).isError).toBe(true);
  expect(() => service.planReviews.native(child.id, "不可发出", new AbortController().signal)).toThrow();
  expect(messages(parent)).toEqual([]);
});

it.each(["cancel", "timeout"])("expires an occupied review on %s and refuses late answers", async mode => {
  service.sessions.inbox.pause(parent.id);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const abort = new AbortController();
  const verdict = service.planReviews.native(child.id, "暂停期间", abort.signal)!;
  const check = expect(verdict).rejects.toThrow(/取消或超时/);
  await Promise.resolve();
  const row = messages(parent)[0]!;
  expect(row).toMatchObject({ delivery: "held" });
  if (mode === "cancel") abort.abort();
  else await vi.advanceTimersByTimeAsync(30 * 60_000);
  await check;
  vi.useRealTimers();
  expect(store.listKv("plan-review:")).toHaveLength(0);
  expect(store.getItem(row.id)).toMatchObject({ delivery: "expired" });
  service.sessions.inbox.resume(parent.id);
  expect((await tool(parent).run({ action: "approve", reviewId: row.id.split(":")[1] })).isError).toBe(true);
});

it("routes to the current lead and only the commissioning Bot home above it", async () => {
  const top = store.createTask({ title: "主控", workspaceId: parent.workspaceId, lead: true });
  const manager = await startLeadFixture(service, top, "test");
  const task = store.createTask({ title: "执行", workspaceId: top.workspaceId, topicId: store.getTask(top.id)!.topicId, managerTaskId: top.id });
  const worker = await service.tasks.addSession(task.id, { profileId: "test" });
  const peer = await service.tasks.addSession(task.id, { profileId: "test" });
  store.setSessionStartedBy(peer.id, worker.id);
  store.setSessionReportTo(peer.id, worker.id);
  expect(service.planReviews.reviewer(peer.id)).toBe(worker.id);
  expect(amoToolsFor(service, { sessionId: peer.id }).some(t => !t.readOnly)).toBe(false);
  expect(() => service.planReviews.reviewer(manager.id)).toThrow(/主聊天/);
  expect(() => service.planReviews.native(manager.id, "计划", new AbortController().signal)).toThrow(/主聊天/);
  expect(service.planReviews.reviewer(worker.id)).toBe(manager.id);
  expect((await tool(worker).run({ action: "request", plan: "执行计划" })).isError).not.toBe(true);
  const workId = await delivered(manager);
  expect((await tool(manager).run({ action: "approve", reviewId: workId })).isError).not.toBe(true);
  await delivered(worker);
  expect(messages(worker)[0]).toMatchObject({ text: expect.stringContaining(workId) });
  const botId = manager.botLeadTerm!.botId;
  const home = await service.bots.home(botId);
  store.setKv("bots.work:" + botId, JSON.stringify({ starts: [], follows: [], homeReceipts: [{ kind: "lead", sessionId: home.id, taskId: top.id }] }));
  expect(service.planReviews.reviewer(manager.id)).toBe(home.id);
  expect(service.planReviews.reviewer(worker.id)).toBe(manager.id);
  expect((await tool(manager).run({ action: "request", plan: "按模块分工" })).isError).not.toBe(true);
  const reviewId = await delivered(home);
  expect((await tool(parent).run({ action: "approve", reviewId })).isError).toBe(true);
  expect((await tool(home).run({ action: "revise", reviewId, feedback: "按目录分工" })).isError).not.toBe(true);
  await delivered(manager, 2);
  expect(messages(manager)[1]).toMatchObject({ text: expect.stringContaining("按目录分工") });
}, 15000);

it("keeps ExitPlanMode off the human queue, passes revisions, protects plan-only mode and cancels stale calls", async () => {
  const live = { approvals: new Map(), questions: new Map() } as Live;
  const core = { store, live: new Map([[child.id, live]]), requireSession: (id: string) => store.getSession(id) } as ClaudeCore;
  const asks = new ClaudeAsks(core, service.planReviews.native);
  const ask = () => asks.askPerson(child.id, live, "ExitPlanMode", { plan: "审阅范围", allowedPrompts: ["Bash"] }, { signal: new AbortController().signal });
  const first = ask();
  const reviewId = await delivered(parent);
  expect(store.listItems(child.id).some(i => i.type === "question")).toBe(false);
  expect((await tool(parent).run({ action: "revise", reviewId })).isError).toBe(true);
  await tool(parent).run({ action: "revise", reviewId, feedback: "补充范围" });
  await expect(first).resolves.toMatchObject({ behavior: "deny", message: expect.stringContaining("补充范围") });
  store.updateSession(child.id, { options: { permission: "plan" } });
  const second = ask();
  await tool(parent).run({ action: "approve", reviewId: await delivered(parent, 2) });
  await expect(second).resolves.toMatchObject({ behavior: "deny", message: expect.stringContaining("已通过") });
  expect(store.getSession(child.id)?.options.permission).toBe("plan");
  store.updateSession(child.id, { options: { permission: "default" } });
  const third = ask();
  await tool(parent).run({ action: "approve", reviewId: await delivered(parent, 3) });
  await expect(third).resolves.toEqual({ behavior: "allow", updatedInput: { plan: "审阅范围" } });
  const last = ask();
  const stale = await delivered(parent, 4);
  asks.declineAll(live);
  await expect(last).resolves.toMatchObject({ behavior: "deny" });
  expect((await tool(parent).run({ action: "approve", reviewId: stale })).isError).toBe(true);
  service.sessions.inbox.pause(parent.id);
  const hook = asks.delegatePlan(child.id, live, "只读审查", new AbortController().signal)!;
  await vi.waitFor(() => expect(messages(parent).at(-1)).toMatchObject({ delivery: "held" }));
  asks.dropAll(live);
  await expect(hook).rejects.toThrow(/取消/);
  expect(messages(parent).at(-1)).toMatchObject({ delivery: "expired" });
  expect(store.listKv("plan-review:")).toHaveLength(0);
}, 15000);

it("rejects a stale queued request after reparenting", async () => {
  service.sessions.inbox.canAutoDispatch = () => false;
  const receipt = await service.planReviews.run(child.id, { action: "request", plan: "排队" });
  expect(receipt).toMatchObject({ state: "queued" });
  const row = messages(parent)[0]!;
  expect(row).toMatchObject({ delivery: "held" });
  expect((await tool(parent).run({ action: "approve", reviewId: receipt.reviewId })).isError).toBe(true);
  store.setSessionStartedBy(child.id, child.id);
  expect(() => service.sessions.inbox.checkSource(row)).toThrow();
  expect(store.getItem(row.id)).toMatchObject({ delivery: "expired" });
  expect(store.getKv("plan-review:" + receipt.reviewId)).toBeUndefined();
  expect(() => service.planReviews.reviewer(child.id)).toThrow();
});

it.each(["{", "null", "{}"])("expires a held request with malformed routing state %s", async value => {
  service.sessions.inbox.pause(parent.id);
  const { reviewId } = await service.planReviews.run(child.id, { action: "request", plan: "排队" });
  const row = messages(parent)[0]!;
  store.setKv("plan-review:" + reviewId, value);
  expect(() => service.sessions.inbox.checkSource(row)).toThrow(/损坏/);
  expect(store.getItem(row.id)).toMatchObject({ delivery: "expired" });
  expect(store.getKv("plan-review:" + reviewId)).toBeUndefined();
});

it("leaves an answer retryable if dispatch failed before insertion", async () => {
  const { reviewId } = await service.planReviews.run(child.id, { action: "request", plan: "重试验证" });
  await delivered(parent);
  const args = { action: "approve", reviewId };
  vi.spyOn(service.sessions.inbox, "put").mockRejectedValueOnce(new Error("insertion failed"));
  await expect(service.planReviews.run(parent.id, args)).rejects.toThrow("insertion failed");
  expect(messages(child)).toHaveLength(0);
  await service.planReviews.run(parent.id, args);
  await delivered(child);
  expect(messages(child)[0]).toMatchObject({ text: expect.stringContaining(reviewId) });
});
