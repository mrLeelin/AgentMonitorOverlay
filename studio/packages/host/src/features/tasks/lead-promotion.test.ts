import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import type { ModelProfile, Session, Task, Workspace } from "@amo-studio/protocol";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { amoToolsFor } from "../../mcp/tools.js";
import { CodexRuntime } from "../../runtime/codex/codex-runtime.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { CodexRpcClient } from "../../runtime/codex/rpc-client.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";

const profiles: ModelProfile[] = [{ id: "test", label: "测试", runtime: "codex", provider: null, model: "test-model" }];
let dir: string, store: Store, servers: FakeServers, runtime: CodexRuntime, host: HostService, task: Task, workspace: Workspace, source: Session, botId: string;
const summary = "保留原任务目标、结果和待分工记录";
const key = "tasks.lead-promotions";

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "amo-lead-promotion-"));
  store = new Store(join(dir, "studio.db"));
  servers = new FakeServers(profiles);
  runtime = new CodexRuntime({ store, servers, profiles });
  host = new HostService(store, runtime, profiles, { commonDir: join(dir, "common") });
  workspace = store.addWorkspace({ name: "试验项目", path: dir });
  task = store.createTask({ title: "投币按钮", workspaceId: workspace.id });
  source = await host.tasks.addSession(task.id, { profileId: "test", text: "原会话中的关键决定", options: { permission: "full-auto" } });
  await vi.waitFor(() => expect(store.findItems(source.id, "turn").at(-1)).toMatchObject({ state: "completed" }));
  botId = host.bots.save({ name: "验收机器人", purpose: "带队", memory: "", workspaceId: workspace.id, profileId: "test", enabled: true }).id;
});

afterEach(async () => {
  host.removeAllListeners("event");
  await host.botLeads.flush();
  vi.spyOn(host.botLeads, "flush").mockResolvedValue();
  await servers.close();
  store.close();
  removeTempDir(dir);
  vi.restoreAllMocks();
});

const appoint = (operationId: string, topicTitle = "投币按钮 · 交付与验证") => host.botLeads.appoint({
  operationId, botId, taskId: task.id, expectedTerm: null, summary, topicTitle, intent: "upgrade", source: { kind: "manual" },
});
const status = (status: Session["status"]) => host.publish({ type: "session.upserted", session: store.updateSession(source.id, { status }) });

it("upgrades the MCP caller's original Codex conversation after its turn, even with Bots disabled", async () => {
  const tool = amoToolsFor(host, { sessionId: source.id }).find((candidate) => candidate.name === "task_set_lead")!;
  const topicTitle = "投币按钮 · 交付与验证";
  store.setKv("bots.enabled", "0");
  status("running");
  const result = await tool.run({ summary, topicTitle, taskId: "ignored-task-id" });
  expect(result.isError).toBeUndefined();
  expect(JSON.parse(result.content[0]!.text)).toMatchObject({ taskId: task.id, state: "pending" });
  expect(await tool.run({ summary, topicTitle })).toEqual(result);
  await host.botLeads.flush();
  expect(host.botLeads.taskView(task.id).state).toBeNull();
  expect(host.tasks.leadPromotion.status(task.id)).toMatchObject({ sourceSessionId: source.id, state: "pending", topicTitle, summary });
  expect(store.getTask(task.id)?.lead).toBeFalsy();
  expect(store.getSession(source.id)?.archivedAt).toBeNull();
  expect(() => appoint("parallel-appointment", topicTitle)).toThrow(/已有带队交接/);
  status("idle");
  await host.botLeads.flush();
  const upgraded = host.tasks.leadPromotion.status(task.id)!;
  expect(upgraded).toMatchObject({ state: "done", oldSessionIds: [], sessionId: source.id });
  expect(host.botLeads.currentTerm(task.id)).toBeNull();
  expect(store.getTask(task.id)).toMatchObject({ id: task.id, lead: true, leadMode: "local" });
  expect(store.getTopic(store.getTask(task.id)!.topicId!)?.title).toBe(topicTitle);
  expect(store.getSession(source.id)).toMatchObject({ taskId: task.id, profileId: source.profileId, archivedAt: null, runtimeRef: source.runtimeRef, options: { permission: "read-only" } });
  await host.botLeads.flush();
  expect(store.listSessions({ taskId: task.id })).toHaveLength(1);
  expect(store.findItems(source.id, "user")).toEqual([
    expect.objectContaining({ text: "原会话中的关键决定" }), expect.objectContaining({ text: expect.stringContaining(summary) }),
  ]);
});

it("keeps the original execution conversation when a second Codex client still owns the thread", async () => {
  const handle = await servers.ensure(source.profileId);
  const peer = await CodexRpcClient.connect({ url: handle.url, token: handle.token, clientName: "second-promotion-fixture" });
  try {
    await peer.request("thread/resume", { threadId: source.runtimeRef!, excludeTurns: true });
    host.botLeads.requestUpgrade(source.id, summary);
    await host.botLeads.flush();
    expect(host.tasks.leadPromotion.status(task.id)).toMatchObject({ state: "failed", error: expect.stringContaining("未确认原线程") });
    expect(store.getTask(task.id)?.lead).toBeFalsy();
    expect(store.getSession(source.id)).toMatchObject({ runtimeRef: source.runtimeRef, archivedAt: null, options: { permission: "full-auto" } });
    expect(store.listSessions({ taskId: task.id })).toHaveLength(1);
    await peer.request("thread/unsubscribe", { threadId: source.runtimeRef! });
    host.botLeads.requestUpgrade(source.id, summary);
    await host.botLeads.flush();
    expect(host.tasks.leadPromotion.status(task.id)).toMatchObject({ state: "done", sessionId: source.id });
  } finally { peer.close(); }
});

it("does not treat a hot rejoin of an already-read-only thread as proof of reloading its tools", async () => {
  const handle = await servers.ensure(source.profileId);
  const threadId = source.runtimeRef!;
  await handle.client.request("thread/unsubscribe", { threadId });
  await handle.client.request("thread/resume", { threadId, sandbox: "read-only", approvalPolicy: "never", approvalsReviewer: "user", excludeTurns: true });
  const peer = await CodexRpcClient.connect({ url: handle.url, token: handle.token, clientName: "readonly-peer-fixture" });
  try {
    await peer.request("thread/resume", { threadId, excludeTurns: true });
    host.botLeads.requestUpgrade(source.id, summary);
    await host.botLeads.flush();
    expect(host.tasks.leadPromotion.status(task.id)).toMatchObject({ state: "failed", error: expect.stringContaining("未确认原线程") });
    expect(store.getTask(task.id)?.lead).toBeFalsy();
    await peer.request("thread/unsubscribe", { threadId });
    host.botLeads.requestUpgrade(source.id, summary);
    await host.botLeads.flush();
    expect(host.tasks.leadPromotion.status(task.id)).toMatchObject({ state: "done", sessionId: source.id });
  } finally { peer.close(); }
});

it("revalidates the same native session on reconnect before sending another lead message", async () => {
  host.botLeads.requestUpgrade(source.id, summary);
  await host.botLeads.flush();
  expect(host.tasks.leadPromotion.status(task.id)?.state).toBe("done");
  await vi.waitFor(() => expect(store.getSession(source.id)?.status).toBe("idle"));
  const before = await servers.ensure(source.profileId);
  const log = servers.fakes.get(source.profileId)!.calls;
  const offset = log.length;
  before.client.close();
  await host.sessions.sendMessage(source.id, "重连后继续主控工作");
  expect(log.slice(offset).find((call) => call.method === "mcpServerStatus/list")?.params).toMatchObject({ threadId: source.runtimeRef });
  expect(log.slice(offset).findLast((call) => call.method === "turn/start")?.params).toMatchObject({
    threadId: source.runtimeRef, approvalPolicy: "never", sandboxPolicy: { type: "readOnly", networkAccess: false },
  });
  expect(store.listSessions({ taskId: task.id })).toHaveLength(1);
});

it("keeps the execution session when the automatic upgrade is stopped or the canvas fails", async () => {
  status("running");
  host.botLeads.requestUpgrade(source.id, summary);
  status("interrupted");
  await host.botLeads.flush();
  expect(host.tasks.leadPromotion.status(task.id)).toMatchObject({ state: "failed", error: expect.stringContaining("原会话已停止") });
  expect(store.getSession(source.id)?.archivedAt).toBeNull();
  expect(store.getTask(task.id)?.topicId).toBeNull();

  status("idle");
  vi.spyOn(host.canvases, "ensureManagementCards").mockImplementationOnce(() => { throw new Error("mock local card failed"); });
  host.botLeads.requestUpgrade(source.id, summary);
  await host.botLeads.flush();
  expect(host.tasks.leadPromotion.status(task.id)).toMatchObject({ state: "failed", error: "mock local card failed" });
  expect(store.getSession(source.id)?.archivedAt).toBeNull();
  expect(store.getTask(task.id)?.topicId).toBeNull();
  expect(store.getTask(task.id)?.lead).toBeFalsy();
  host.botLeads.requestUpgrade(source.id, summary);
  await host.botLeads.flush();
  expect(host.tasks.leadPromotion.status(task.id)).toMatchObject({ state: "done" });
});

it("resumes a persisted handoff on the already-created read-only session and keeps the original manager", async () => {
  const topic = host.topics.createTopic({ title: "既有专题", workspaceIds: [workspace.id] });
  const manager = store.createTask({ title: "直属主控", workspaceId: workspace.id, topicId: topic.id, lead: true, leadMode: "local" });
  store.updateTask(task.id, { topicId: topic.id, managerTaskId: manager.id, lead: true, leadMode: "local" });
  store.archiveSubtree(source.id);
  const target = await host.tasks.addSession(task.id, { profileId: source.profileId });
  const messageId = "known-local-handoff";
  host.tasks.leadPromotion.save({ taskId: task.id, sourceSessionId: source.id, summary, oldSessionIds: [source.id], state: "starting",
    local: { workspaceId: workspace.id, topicId: topic.id, managerTaskId: manager.id, messageId } });
  await host.botLeads.flush();
  await host.botLeads.flush();
  expect(host.tasks.leadPromotion.status(task.id)).toMatchObject({ state: "done", sessionId: target.id });
  expect(store.getTask(task.id)).toMatchObject({ topicId: topic.id, managerTaskId: manager.id, leadMode: "local" });
  expect(store.listSessions({ taskId: task.id })).toHaveLength(2);
  expect(store.findItems(target.id, "user")).toEqual([expect.objectContaining({ id: messageId, text: expect.stringContaining(summary) })]);
});

it("rejects branches, archived sessions and completed tasks before storing an upgrade request", () => {
  const branch = store.createSession({ taskId: task.id, topicId: null, workspaceId: workspace.id, parentId: source.id, kind: "main",
    runtime: "codex", profileId: "test", title: "分支", status: "idle", writer: "workbench", runtimeRef: null });
  expect(() => host.botLeads.requestUpgrade(branch.id, summary)).toThrow(/工作台主会话/);
  store.updateTask(task.id, { column: "done" });
  expect(() => host.botLeads.requestUpgrade(source.id, summary)).toThrow(/尚未完成/);
  store.updateTask(task.id, { column: "doing" });
  store.archiveSubtree(source.id);
  expect(() => host.botLeads.requestUpgrade(source.id, summary)).toThrow(/工作台主会话/);
  expect(store.getKv(key)).toBeUndefined();
});

it("retains an old queued request, waits for its original turn, and assigns the same task explicitly", async () => {
  const legacy = { taskId: task.id, sourceSessionId: source.id, summary: "旧的冻结原文", topicTitle: "旧的专题目标", oldSessionIds: [source.id], state: "switching" };
  store.setKv(key, JSON.stringify({ [task.id]: legacy }));
  status("running");
  await host.botLeads.flush();
  expect(host.botLeads.taskView(task.id).state).toMatchObject({ kind: "legacy", summary: legacy.summary, topicTitle: legacy.topicTitle });
  expect(JSON.parse(store.getKv(key)!.value)[task.id]).toEqual(legacy);
  expect(store.getTask(task.id)?.lead).toBeFalsy();
  const receipt = appoint("take-pending", legacy.topicTitle);
  expect(receipt).toMatchObject({ action: "upgrade", state: { kind: "pending-upgrade", blockers: [{ sessionId: source.id, kind: "turn" }] } });
  status("idle");
  await host.botLeads.flush();
  const term = host.botLeads.currentTerm(task.id)!;
  expect(term.handoff).toContain(legacy.summary);
  expect(store.getTopic(store.getTask(task.id)!.topicId!)?.title).toBe(legacy.topicTitle);
  expect(host.tasks.leadPromotion.status(task.id)).toMatchObject({ ...legacy, state: "done" });
  expect(store.getSession(source.id)?.writer).toBe("archived");
  expect(store.getSession(term.sessionId!)?.options.permission).toBe("read-only");
});

it("rolls back topic, task, session archive and term when the formal card cannot be saved", async () => {
  const before = store.listTopics();
  const place = vi.spyOn(host.canvases, "ensureManagementCards").mockImplementationOnce(() => { throw new Error("mock card failed"); });
  appoint("bad-card");
  await host.botLeads.flush();
  expect(store.listTopics()).toEqual(before);
  expect(store.getTask(task.id)?.topicId).toBeNull();
  expect(store.getSession(source.id)?.writer).toBe("workbench");
  expect(host.botLeads.currentTerm(task.id)).toBeNull();
  expect(host.botLeads.taskView(task.id).state).toMatchObject({ kind: "pending-upgrade", reason: "mock card failed" });
  place.mockRestore();
  host.botLeads.control(task.id, { action: "cancel-handoff", operationId: "cancel-fault", expectedTerm: null, handoffOperationId: "bad-card" });
  appoint("retry-card");
  await host.botLeads.flush();
  expect(host.botLeads.currentTerm(task.id)?.generation).toBe(1);
  expect(store.listTopics()).toHaveLength(before.length + 1);
});

it("leaves the plan to bind in place when a pending promotion is interrupted and reopened", async () => {
  const legacy = { taskId: task.id, sourceSessionId: source.id, summary, oldSessionIds: [source.id], state: "pending" };
  store.setKv(key, JSON.stringify({ [task.id]: legacy }));
  status("running");
  appoint("cancel-before-commit");
  host.botLeads.control(task.id, { action: "cancel-handoff", operationId: "cancel", expectedTerm: null, handoffOperationId: "cancel-before-commit" });
  status("idle");
  await host.botLeads.flush();
  expect(host.botLeads.taskView(task.id).state).toMatchObject({ kind: "legacy", state: "needs-bot", summary });
  expect(store.getTask(task.id)?.lead).toBeFalsy();
  expect(store.getSession(source.id)?.archivedAt).toBeNull();
});
