import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import { composeRoleUpdate, composeHandoffContext, withFileRefs } from "@amo-studio/protocol";
import type { ModelProfile, Session, Task, Workspace } from "@amo-studio/protocol";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { amoToolsFor } from "../../mcp/tools.js";
import { CodexRuntime } from "../../host-runtimes.js";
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

function person(text: string) {
  store.appendItem({ id: crypto.randomUUID(), sessionId: source.id, type: "user", text, fromPerson: true, desktopInput:true, createdAt: new Date().toISOString() });
}
const upgradeTool = () => amoToolsFor(host, { sessionId: source.id }).find(candidate => candidate.name === "task_set_lead")!;
const change = () => host.botLeads.projectTask(store.getTask(task.id)!).leadChange;

it("requires exact evidence in the latest delivered human message, never a previous command or handoff", async () => {
  const tool = upgradeTool();
  person("升级主控");
  person("开 DeepSeek 子任务，你负责验收");
  for (const evidence of [undefined, "", "升级主控", summary]) expect((await tool.run({ summary, evidence })).isError).toBe(true);
  for (const flags of [{ fromPerson: false }, { fromPerson:true,desktopInput:undefined }, { fromPerson: true, delivery: "waiting" as const }, { fromPerson: true, queueCancelled: true }, { fromPerson: true, relayFromSessionId: "other" }]) {
    store.appendItem({ id: crypto.randomUUID(), sessionId: source.id, type: "user", text: "你开一个主控吧", desktopInput:true, ...flags, createdAt: new Date().toISOString() });
    expect((await tool.run({ summary, evidence: "你开一个主控吧" })).isError).toBe(true);
  }
  expect(host.tasks.leadPromotion.status(task.id)).toBeNull();
});

it("never accepts an injected role, handoff or file reference as the authorization",async()=>{
  const evidence="你来统筹吧";
  for (const body of [composeRoleUpdate("请看说明",[evidence]),composeHandoffContext("先读一下",evidence),withFileRefs("请看附件",[evidence])]) {
    person(body);
    expect((await upgradeTool().run({summary,evidence,confirm:false})).isError).toBe(true);
    expect(change()).toBeUndefined();
  }
});

it("expires a pending request when the original message changes outside the evidence",async()=>{
  const evidence="你来统筹吧";
  person(evidence);
  await upgradeTool().run({summary,evidence,confirm:true});
  const [item]=store.findItems(source.id,"user",{},{newest:true,limit:1});
  if (item?.type!=="user") throw new Error("expected message");
  store.replaceItem({...item,text:evidence+"，这句话只是举例。"});
  expect(()=>host.botLeads.changeLocalLead(task.id,{id:change()!.id,action:"confirm"})).toThrow("新消息");
  expect(store.getTask(task.id)?.lead).toBeFalsy();
});

it("requires a real decision when an older model call omits its decision, independent of wording", async () => {
  const tool = upgradeTool();
  for (const text of [
    "你来统筹吧", "不要升级主控", "为什么升级主控？", "能不能 你开一个主控吧", "你开一个主控吧，可以吗",
    "例如：你开一个主控吧", "比如我说  什么什么 你开一个主控吧    这种。 应该也算。 你看看", "原话是「这次，你开一个主控吧」",
    "请解释这句话：\n你开一个主控吧", "> 你开一个主控吧", "如果有必要，你开一个主控吧", "先别 升级主控", "你开个主控吧，算了先别开",
    "另开一个主控吧", "在别的任务里，你开个主控吧", "你开一个主控面板", "你开个主控设置页面", "让小李当主控",
    "不需要你开一个主控吧", "你开一个主控吧，先别升级", "上次让你开一个主控吧", "给他发消息：你开一个主控吧", "不要自己 升级主控",
    "我没让你开一个主控吧", "不要让你当主控", "要不要你来当主控", "文档里的例子是“前面说完，你开一个主控吧”", "代码示意\n```\n你开一个主控吧\n```",
  ]) {
    person(text);
    const evidence = text.includes("你开一个主控吧") ? "你开一个主控吧" : text;
    const result = await tool.run({ summary, evidence });
    expect(JSON.parse(result.content[0]!.text).state, text).toBe("confirming");
    await host.botLeads.flush();
    expect(change()).toMatchObject({ state: "confirming", evidence: text });
    expect(host.tasks.leadPromotion.pendingLocal(task.id)).toBeFalsy();
    expect(store.getTask(task.id)?.lead).toBeFalsy();
    host.botLeads.changeLocalLead(task.id, { id: change()!.id, action: "cancel" });
    expect(change()).toBeUndefined();
    expect((await tool.run({ summary, evidence })).isError).toBe(true);
  }
});

it("accepts model-identified requests independently of wording and allows cancellation while waiting", async () => {
  const tool = upgradeTool();
  status("running");
  for (const text of [
    "前面的建议先别套用，现在你来当主控。", "不用再展开细节了。这件事由你带队。", "你来统筹吧", "请帮我把当前任务升级为主控！", "帮我把这个任务升级成主控", "升级主控，然后派发实测任务", "直接升级主控 开搞",
    "你开一个主控吧", "这块工作比较多，你开个主控吧", "这个问题你来当主控吧", "测试不通过，\n你开一个主控吧，检查是否正常，如果失败就重试。",
    "这件事你开个主控来处理吧", "你开一个主控帮我安排一下", "你开一个主控吧，另开子任务跑测试", "这轮的主控就交给你了，接着做。",
  ]) {
    person(text);
    const result = await tool.run({ summary, confirm:false, evidence: text.includes("你开一个主控吧") ? "你开一个主控吧" : text });
    expect(result.isError, text).toBeUndefined();
    expect(JSON.parse(result.content[0]!.text), text).toMatchObject({ taskId: task.id, state: "pending" });
    host.botLeads.changeLocalLead(task.id, { action: "cancel", id: change()!.id });
  }
  status("idle");
  await host.botLeads.flush();
  expect(store.getTask(task.id)?.lead).toBeFalsy();
});

it("binds confirmation to its message and request, and ignores attempts to bypass it", async () => {
  const tool = upgradeTool();
  const evidence = "你来当主控";
  person(evidence);
  await tool.run({ summary, evidence, confirm: true });
  const first = change()!;
  expect(first.state).toBe("confirming");
  await tool.run({ summary: "替换摘要", confirm:false, evidence });
  expect(change()).toEqual(first);
  person("你来统筹整个项目");
  expect(() => host.botLeads.changeLocalLead(task.id, { id: first.id, action: "confirm" })).toThrow("新消息");
  await tool.run({ summary, evidence: "你来统筹整个项目" });
  const next = change()!;
  expect(next.state).toBe("confirming");
  expect(() => host.botLeads.changeLocalLead(task.id, { id: first.id, action: "confirm" })).toThrow("记录已变化");
  host.botLeads.changeLocalLead(task.id, { id: next.id, action: "confirm" });
  expect(() => host.botLeads.changeLocalLead(task.id, { id: next.id, action: "confirm" })).toThrow("已处理");
  await host.botLeads.flush();
  expect(change()?.state).toBe("done");
  expect(store.getTask(task.id)?.lead).toBe(true);
});

it("does not promote from an authorization superseded while waiting", async () => {
  status("running");
  person("升级主控");
  await upgradeTool().run({ summary, evidence: "升级主控", confirm:false });
  person("算了，先别开");
  status("idle");
  await host.botLeads.flush();
  expect(host.tasks.leadPromotion.status(task.id)).toMatchObject({ state: "failed" });
  expect(store.getTask(task.id)?.lead).toBeFalsy();
});

it("removes an unanswered confirmation when new input is delivered to the same session", async () => {
  person("你来统筹吧");
  await upgradeTool().run({ summary, evidence: "你来统筹吧", confirm: true });
  const id = change()!.id;
  const item = store.appendItem({ id: crypto.randomUUID(), sessionId: source.id, type: "user", text: "继续当前任务", fromPerson: true, createdAt: new Date().toISOString() });
  host.publish({ type: "item.appended", item });
  expect(change()).toBeUndefined();
  expect(() => host.botLeads.changeLocalLead(task.id, { id, action: "confirm" })).toThrow("已处理");
});

it.each(["升级主控", "这轮要跑三组 Unity 实测  你开一个主控吧，沿用原用例。"])("upgrades the original Codex conversation after its turn with Bots disabled: %s", async (text) => {
  const tool = amoToolsFor(host, { sessionId: source.id }).find((candidate) => candidate.name === "task_set_lead")!;
  const topicTitle = "投币按钮 · 交付与验证";
  store.appendItem({ id: "promotion-command", sessionId: source.id, type: "user", text, fromPerson: true, desktopInput:true, createdAt: new Date().toISOString() });
  store.setKv("bots.enabled", "0");
  status("running");
  const result = await tool.run({ summary, topicTitle, confirm:false, evidence: text, taskId: "ignored-task-id" });
  expect(result.isError).toBeUndefined();
  expect(JSON.parse(result.content[0]!.text)).toMatchObject({ taskId: task.id, state: "pending" });
  expect(await tool.run({ summary, topicTitle, confirm:false, evidence: text })).toEqual(result);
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
    expect.objectContaining({ text: "原会话中的关键决定" }), expect.objectContaining({ text }), expect.objectContaining({ text: expect.stringContaining(summary) }),
  ]);
});

it.each(["full-auto", "workspace-write", "read-only"])("undo restores %s on the original thread before its next turn", async (permission) => {
  store.updateSession(source.id, { options: { ...source.options, permission } });
  const prior = store.createSession({ taskId: task.id, topicId: null, workspaceId: workspace.id, parentId: source.id, kind: "fork",
    runtime: "codex", profileId: "test", title: "原已归档", status: "idle", writer: "workbench", runtimeRef: null });
  store.archiveSubtree(prior.id);
  const peer = store.createSession({ taskId: task.id, topicId: null, workspaceId: workspace.id, parentId: source.id, kind: "fork",
    runtime: "codex", profileId: "test", title: "旧分支", status: "idle", writer: "workbench", runtimeRef: null });
  host.botLeads.requestUpgrade(source.id, summary);
  await host.botLeads.flush();
  await vi.waitFor(() => expect(store.getSession(source.id)?.status).toBe("idle"));
  const request = { id: change()!.id, action: "undo" };
  expect(store.getSession(peer.id)?.archivedAt).toBeTruthy();
  expect(() => host.botLeads.changeLocalLead(task.id, { ...request, id: "wrong" })).toThrow("记录已变化");
  status("running");
  expect(() => host.botLeads.changeLocalLead(task.id, request)).toThrow("空闲");
  status("idle");
  const child = store.createTask({ title: "下级", managerTaskId: task.id, topicId: store.getTask(task.id)!.topicId, workspaceId: workspace.id });
  expect(() => host.botLeads.changeLocalLead(task.id, request)).toThrow("下级");
  store.updateTask(child.id, { managerTaskId: null });
  expect(host.botLeads.changeLocalLead(task.id, request)).toEqual({ sessionId: source.id });
  expect(change()).toBeUndefined();
  expect(store.getTask(task.id)?.lead).toBeFalsy();
  expect(store.getTask(task.id)?.leadMode).toBeUndefined();
  expect(store.getSession(source.id)).toMatchObject({ runtimeRef: source.runtimeRef, options: { permission } });
  expect(store.getSession(peer.id)?.archivedAt).toBeNull();
  expect(store.getSession(prior.id)?.archivedAt).toBeTruthy();
  expect(() => host.botLeads.changeLocalLead(task.id, request)).toThrow("已处理");
  const calls = servers.fakes.get(source.profileId)!.calls;
  const offset = calls.length;
  await host.sessions.sendMessage(source.id, "继续执行");
  const sent = calls.slice(offset);
  expect(sent.some(call => call.method === "thread/unsubscribe")).toBe(true);
  expect(sent.findLast(call => call.method === "thread/resume")?.params).toMatchObject({ threadId: source.runtimeRef, sandbox: permission === "full-auto" ? "danger-full-access" : "read-only" });
  expect(sent.findLast(call => call.method === "turn/start")?.params).toMatchObject({ threadId: source.runtimeRef,
    approvalPolicy: permission === "workspace-write" ? "on-request" : "never", sandboxPolicy: { type: permission === "full-auto" ? "dangerFullAccess" : "readOnly" } });
});

it("does not send on a still-shared lead thread after undo, and retries when the other client disconnects", async () => {
  host.botLeads.requestUpgrade(source.id, summary);
  await host.botLeads.flush();
  await vi.waitFor(() => expect(store.getSession(source.id)?.status).toBe("idle"));
  const handle = await servers.ensure(source.profileId);
  const peer = await CodexRpcClient.connect({ url: handle.url, token: handle.token, clientName: "undo-peer-fixture" });
  try {
    await peer.request("thread/resume", { threadId: source.runtimeRef!, excludeTurns: true });
    host.botLeads.changeLocalLead(task.id, { action: "undo", id: change()!.id });
    const calls = servers.fakes.get(source.profileId)!.calls;
    const offset = calls.length;
    await expect(host.sessions.sendMessage(source.id, "执行")).rejects.toThrow("未确认原线程已恢复执行权限");
    expect(calls.slice(offset).some(call => call.method === "turn/start")).toBe(false);
    await peer.request("thread/unsubscribe", { threadId: source.runtimeRef! });
    await host.sessions.sendMessage(source.id, "重新执行");
    expect(calls.slice(offset).findLast(call => call.method === "turn/start")?.params).toMatchObject({ threadId: source.runtimeRef, sandboxPolicy: { type: "dangerFullAccess" } });
  } finally { peer.close(); }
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

it("leaves a local upgrade recoverable when the Host closes during the thread switch", async () => {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const switching = vi.spyOn(runtime, "promoteLeadThread").mockImplementationOnce(async () => { await wait; throw new Error("shutdown"); });
  host.botLeads.requestUpgrade(source.id, summary);
  const work = host.botLeads.flush();
  try {
    await vi.waitFor(() => expect(switching).toHaveBeenCalledOnce());
    const done = host.stopWorkflows();
    release();
    await Promise.all([work, done]);
    expect(host.tasks.leadPromotion.status(task.id)).toMatchObject({ state: "switching", sourceSessionId: source.id });
    expect(store.getSession(source.id)?.archivedAt).toBeNull();
  } finally { release(); }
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

it("undo on a separate lead session archives that session and restores the original worker and manager", async () => {
  const topic = host.topics.createTopic({ title: "现有专题", workspaceIds: [workspace.id] });
  const manager = store.createTask({ title: "直属主控", workspaceId: workspace.id, topicId: topic.id, lead: true, leadMode: "local" });
  store.updateTask(task.id, { topicId: topic.id, managerTaskId: manager.id, lead: true, leadMode: "local", routingGroupId: "new-group" });
  store.archiveSubtree(source.id);
  const target = await host.tasks.addSession(task.id, { profileId: source.profileId });
  host.tasks.leadPromotion.save({ taskId: task.id, sessionId: target.id, sourceSessionId: source.id, summary, oldSessionIds: [source.id], state: "done",
    local: { workspaceId: workspace.id, topicId: topic.id, managerTaskId: manager.id, messageId: "local-handoff", routingGroupId: "new-group",
      previous: { runtimeRef: source.runtimeRef, permission: source.options.permission, routingGroupId: "original-group" } } });
  host.botLeads.changeLocalLead(task.id, { action: "undo", id: change()!.id });
  expect(store.getTask(task.id)).toMatchObject({ topicId: topic.id, managerTaskId: manager.id, routingGroupId: "original-group" });
  expect(store.getTask(task.id)?.lead).toBeFalsy();
  expect(store.getSession(target.id)?.archivedAt).toBeTruthy();
  expect(store.getSession(source.id)).toMatchObject({ archivedAt: null, writer: "workbench", runtimeRef: source.runtimeRef, options: source.options });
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
