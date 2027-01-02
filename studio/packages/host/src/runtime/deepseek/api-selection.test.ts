import { existsSync, mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { fakeAcpAgent, removeTempDir, startMockAnthropic } from "@amo-studio/testkit";
import type { DshStatus, ModelProfile, Session, SessionItem, StateSnapshot, Task, Workspace } from "@amo-studio/protocol";
import { startHost, type RunningHost } from "../../host-process.js";
import { FakeServers } from "../codex/fake-servers.test-support.js";
import { StaticCredentialReader } from "../credentials.js";
import { checkDeepSeekKey, deepSeekClient } from "./api.js";

let host: RunningHost | undefined, root: string | undefined;
afterEach(async () => { vi.unstubAllGlobals(); await host?.shutdown(); host = undefined; if (root) removeTempDir(root); root = undefined; });

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${host!.info.url}${path}`, { method, headers: { authorization: `Bearer ${host!.token}`, "content-type": "application/json", connection: "close" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const data = await res.json(); if (!res.ok) throw new Error(JSON.stringify(data)); return data as T;
}

it("saves the API direct 「单次回复上限」 and refuses values it cannot send", async () => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-direct-max-output-"));
  host = await startHost({ dataDir: join(root, "data"), port: 0, profiles: [{ id: "dsh-deepseek", label: "DeepSeek", runtime: "dsh", provider: "deepseek-official", model: null, credentialId: "deepseek-v4" }], servers: new FakeServers([]), credentials: new StaticCredentialReader({ "deepseek-v4": "test-key" }) });
  expect(await call<DshStatus>("PUT", "/api/dsh", { source: "api" })).toMatchObject({ source: "api", maxOutputTokens: 16384 });
  expect(await call<DshStatus>("PUT", "/api/dsh", { maxOutputTokens: 32768 })).toMatchObject({ source: "api", maxOutputTokens: 32768 });
  expect(await call<DshStatus>("GET", "/api/dsh")).toMatchObject({ maxOutputTokens: 32768 });
  await expect(call("PUT", "/api/dsh", { maxOutputTokens: 200_000 })).rejects.toThrow(/单次回复上限/);
  await expect(call("PUT", "/api/dsh", { maxOutputTokens: "big" })).rejects.toThrow(/单次回复上限/);
  expect(await call<DshStatus>("PUT", "/api/dsh", { maxOutputTokens: null })).toMatchObject({ maxOutputTokens: 16384 });
});

it("adds API direct without DSH and persists the selection across Host restarts", async () => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-direct-selection-"));
  const profiles: ModelProfile[] = [{ id: "dsh-deepseek", label: "DeepSeek", runtime: "dsh", provider: "deepseek-official", model: null, credentialId: "deepseek-v4" }];
  const options = { dataDir: join(root, "data"), port: 0, profiles, servers: new FakeServers([]), credentials: new StaticCredentialReader({ "deepseek-v4": "test-key" }) };
  host = await startHost(options);
  expect(await call<DshStatus>("PUT", "/api/dsh", { source: "api" })).toMatchObject({ source: "api", active: { kind: "api" }, unavailable: null, auth: "key" });
  expect((await call<StateSnapshot>("GET", "/api/state")).profiles[0]).toMatchObject({ runtime: "deepseek", model: "deepseek-flash" });
  expect(await call("GET", "/api/profiles/dsh-deepseek/choices")).toMatchObject({ defaultPermission: "read-only", source: "builtin" });
  mkdirSync(join(root, "ws"));
  const ws = await call<Workspace>("POST", "/api/workspaces", { path: join(root, "ws") });
  const { task } = await call<{ task: Task }>("POST", "/api/tasks", { title: "direct", workspaceId: ws.id });
  const session = await call<Session>("POST", `/api/tasks/${task.id}/sessions`, { profileId: "dsh-deepseek" });
  expect(session.runtime).toBe("deepseek");
  await host.shutdown(); host = await startHost(options);
  expect((await call<DshStatus>("GET", "/api/dsh")).source).toBe("api");
  await call("PUT", "/api/dsh", { source: "auto" });
  expect(await call("GET", `/api/sessions/${session.id}/choices`)).toMatchObject({ models: expect.arrayContaining([expect.objectContaining({ id: "deepseek-flash" })]) });
  expect((await call<StateSnapshot>("GET", "/api/state")).sessions.find((s) => s.id === session.id)?.runtime).toBe("deepseek");
  expect((await call<StateSnapshot>("GET", "/api/state")).profiles[0]?.runtime).toBe("dsh");
});

it("keeps an existing DSH session on ACP when the next session selects API", async () => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-dsh-direct-switch-"));
  mkdirSync(join(root, "ws"));
  host = await startHost({ dataDir: join(root, "data"), port: 0, profiles: [{ id: "dsh-deepseek", label: "DeepSeek", runtime: "dsh", provider: "deepseek-official", model: null, credentialId: "deepseek-v4" }], servers: new FakeServers([]), credentials: new StaticCredentialReader({ "deepseek-v4": "test-key" }), dshAgent: fakeAcpAgent() });
  const ws = await call<Workspace>("POST", "/api/workspaces", { path: join(root, "ws") });
  const { task } = await call<{ task: Task }>("POST", "/api/tasks", { title: "old", workspaceId: ws.id });
  const s = await call<Session>("POST", `/api/tasks/${task.id}/sessions`, { profileId: "dsh-deepseek" });
  await call("PUT", "/api/dsh", { source: "api" });
  expect(await call("GET", `/api/sessions/${s.id}/choices`)).toMatchObject({ models: expect.arrayContaining([expect.objectContaining({ id: "deepseek-official/deepseek-v4-flash" })]) });
  expect(await call("POST", `/api/sessions/${s.id}/messages`, { text: "still ACP" })).toMatchObject({ mode: "start" });
  const end = Date.now() + 5000;
  while ((await call<StateSnapshot>("GET", "/api/state")).sessions.find((x) => x.id === s.id)?.status !== "idle") { if (Date.now() > end) throw new Error("ACP did not settle"); await new Promise((r) => setTimeout(r, 20)); }
  // DSH has no system prompt: the launch note (shared worktree, 237e47b) leads the prompt and the fake agent echoes it.
  const replies = (await call<SessionItem[]>("GET", `/api/sessions/${s.id}/items`)).flatMap((item) => item.type === "agent" ? [item.markdown] : []);
  expect(replies).toEqual([expect.stringMatching(/^MOCK-DSH: [\s\S]*\n\nstill ACP$/)]);
});

it("routes isolated replies only while the shared DeepSeek profile is using the API transport", async () => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-direct-reply-"));
  const mock = await startMockAnthropic({ script: () => ({ kind: "text", text: '{"action":"chat"}' }) });
  try {
    const profileId = "dsh-deepseek";
    host = await startHost({ dataDir: join(root, "data"), port: 0, profiles: [{ id: profileId, label: "DeepSeek", runtime: "dsh",
      provider: "deepseek-official", model: null, credentialId: "deepseek-v4" }], servers: new FakeServers([]),
      credentials: new StaticCredentialReader({ "deepseek-v4": "test-key" }), dshAgent: fakeAcpAgent(), deepseekClient: key => deepSeekClient(key, mock.baseUrl) });
    const input = { profileId, options: {}, cwd: root, instructions: "只返回本轮结果", text: "虚构讨论", signal: new AbortController().signal };
    const reply = () => host!.service.runtime.replyOnly!(input);
    await expect(reply()).rejects.toThrow(/独立文本/);
    await call("PUT", "/api/dsh", { source: "api" });
    await expect(reply()).resolves.toBe('{"action":"chat"}');
    await call("PUT", "/api/dsh", { source: "auto" });
    await expect(reply()).rejects.toThrow(/独立文本/);
    expect(mock.requests).toHaveLength(1);
    expect(mock.requests[0]).toMatchObject({ tools: [], lastUserText: input.text });
    expect(host.service.store.listSessions()).toEqual([]);
  } finally { await mock.close(); }
});

it("checks the key using only the unbilled model-list endpoint", async () => {
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ data: [{ id: "deepseek-flash" }] })));
  vi.stubGlobal("fetch", fetchMock);
  await checkDeepSeekKey("test-key");
  expect(fetchMock.mock.calls[0]?.[0]).toBe("https://api.deepseek.com/models");
});

it("runs the actual Host's AMO tools with the direct session's identity over HTTP", async () => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-direct-amo-")); mkdirSync(join(root, "ws"));
  const mock = await startMockAnthropic({ script: (req) => req.afterToolOutput ? { kind: "text", text: req.lastTool!.result } : { kind: "tool_use", name: "mcp__amo__amo_whoami", input: {} } });
  try {
    host = await startHost({ dataDir: join(root, "data"), port: 0, profiles: [{ id: "dsh-deepseek", label: "DeepSeek", runtime: "dsh", provider: "deepseek-official", model: null, credentialId: "deepseek-v4" }], servers: new FakeServers([]), credentials: new StaticCredentialReader({ "deepseek-v4": "test-key" }), deepseekClient: (key) => deepSeekClient(key, mock.baseUrl) });
    await call("PUT", "/api/dsh", { source: "api" });
    const ws = await call<Workspace>("POST", "/api/workspaces", { path: join(root, "ws") });
    const { task, session } = await call<{ task: Task; session: Session }>("POST", "/api/tasks", { title: "direct AMO identity", workspaceId: ws.id, firstSession: { profileId: "dsh-deepseek", text: "who am I" } });
    const end = Date.now() + 6000;
    for (;;) {
      const status = (await call<StateSnapshot>("GET", "/api/state")).sessions.find((s) => s.id === session.id)?.status;
      if (status === "error") throw new Error(JSON.stringify(await call("GET", `/api/sessions/${session.id}/items`)));
      if (status === "completed") break;
      if (Date.now() > end) throw new Error("Direct Host did not settle"); await new Promise((r) => setTimeout(r, 20));
    }
    const items = JSON.stringify(await call("GET", `/api/sessions/${session.id}/items`));
    expect(items).toContain(task.id); expect(items).toContain("mcp__amo__amo_whoami");
  } finally { await host?.shutdown(); host = undefined; await mock.close(); }
});

// Four sequential turns plus Host startup and shutdown. Keep each turn bounded independently.
const turnTimeout = 5_000;
it("lets read-only managed DeepSeek workers submit their own delivery without other write tools", { timeout: 4 * turnTimeout + 5_000 }, async () => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-direct-delivery-"));
  const workspacePath = join(root, "ws");
  mkdirSync(workspacePath);
  const args = { summary: "已核对本卡", verification: "核对了批准的工作目录" };
  // task_submit_result needs at least one acceptance check (0a55923d); the delivery itself is compared on the fields above.
  const acceptanceChecks = [{ criterion: "只读执行卡能提交自己的交付", status: "verified", detail: "task_submit_result 在只读会话中返回成功" }];
  const submit = "mcp__amo__task_submit_result";
  const exposed = new Map<string, string[]>();
  const mock = await startMockAnthropic({ script: (req) => {
    if (req.afterToolOutput) return { kind: "text", text: "已收到工具回执" };
    const mode = ["写文件探针", "提交本卡", "询问探针", "独立任务探针"].find((label) => req.lastUserText.includes(label))!;
    exposed.set(mode, req.tools);
    return mode === "写文件探针"
      ? { kind: "tool_use", name: "write", input: { path: "forbidden.txt", content: "不应写入" } }
      : { kind: "tool_use", name: submit, input: { ...args, acceptanceChecks } };
  } });
  try {
    host = await startHost({ dataDir: join(root, "data"), port: 0,
      profiles: [{ id: "dsh-deepseek", label: "DeepSeek", runtime: "deepseek", provider: "deepseek-official", model: "deepseek-flash", credentialId: "deepseek-v4" }],
      servers: new FakeServers([]), credentials: new StaticCredentialReader({ "deepseek-v4": "test-key" }), deepseekClient: (key) => deepSeekClient(key, mock.baseUrl) });
    const { service } = host, { store } = service;
    const ws = store.addWorkspace({ path: workspacePath, name: "交付夹具" });
    const topic = service.topics.createTopic({ title: "交付验证", workspaceIds: [ws.id] });
    const manager = store.createTask({ title: "直属主控", workspaceId: ws.id, topicId: topic.id, lead: true });
    const task = store.createTask({ title: "受管执行卡", workspaceId: ws.id, topicId: topic.id, managerTaskId: manager.id });
    const worker = await service.tasks.addSession(task.id, { profileId: "dsh-deepseek" });
    expect(worker.options.permission).toBe("read-only");
    const settled = (sessionId: string, turns: number) => vi.waitFor(() => {
      expect(store.findItems(sessionId, "turn").filter((item) => item.type === "turn").map((item) => item.state)).toEqual(Array(turns).fill("completed"));
    }, { timeout: turnTimeout });

    await service.sessions.sendMessage(worker.id, "写文件探针");
    await settled(worker.id, 1);
    expect(store.findItems(worker.id, "tool")).toMatchObject([{ name: "write", status: "failed" }]);
    expect(existsSync(join(workspacePath, "forbidden.txt"))).toBe(false);

    await service.sessions.sendMessage(worker.id, "提交本卡");
    await settled(worker.id, 2);
    expect(exposed.get("提交本卡")).toContain(submit);
    for (const name of ["write", "edit", "shell", "mcp__amo__task_update", "mcp__amo__task_review_result"]) {
      expect(exposed.get("提交本卡")).not.toContain(name);
    }
    const [delivery] = service.orchestration.results(task.id);
    expect(delivery).toMatchObject({ taskId: task.id, sessionId: worker.id, managerTaskId: manager.id, state: "submitted", ...args });
    expect(store.getTask(task.id)?.column).toBe("review");
    expect(service.orchestration.workflow(manager.id).deliveryNotices).toContainEqual(expect.objectContaining({
      id: `i-${delivery!.id}-submit`, taskId: manager.id,
    }));

    await service.sessions.sendMessage(worker.id, "询问探针", [], [], { purpose: "inquiry" });
    await settled(worker.id, 3);
    expect(exposed.get("询问探针")).not.toContain(submit);
    expect(service.orchestration.results(task.id)).toEqual([delivery]);

    const standalone = store.createTask({ title: "独立任务", workspaceId: ws.id });
    const ordinary = await service.tasks.addSession(standalone.id, { profileId: "dsh-deepseek", text: "独立任务探针" });
    await settled(ordinary.id, 1);
    expect(exposed.get("独立任务探针")).not.toContain(submit);
    expect(service.orchestration.results(standalone.id)).toEqual([]);
  } finally { await host?.shutdown(); host = undefined; await mock.close(); }
});
