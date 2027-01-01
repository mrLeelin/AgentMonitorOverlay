import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Attachment, HostEvent, ModelProfile, Session, SessionItem, Workspace } from "@amo-studio/protocol";
import { startFakeAppServer } from "@amo-studio/testkit";
import { Store } from "../../store/store.js";
import { readExecutionPolicy, relayExecutionStamp, saveExecutionPolicy, saveTaskExecutionSetting } from "../../store/execution-policy.js";
import { setTaskExecutionNetworkAccess, setTaskExecutionPermission } from "../../store/task-execution-permission.js";
import { registerIsolatedOrderTask } from "../../store/work-order-identity.js";
import { CodexRuntime } from "../../host-runtimes.js";
import { describeReview } from "./codex-runtime.js";
import { FakeServers } from "./fake-servers.test-support.js";
import { writeModelPrefs } from "../../core/model-prefs.js";
import { prepareCommunication } from "../../core/communication.js";
import { EXECUTION_PLAN_MODE_KEY } from "../../core/plan-guidance.js";
import { fallbackQueue, modelFailure } from "./failover.js";
import { CodexRpcClient, RpcError, type ParamsOf } from "./rpc-client.js";
import { LEAD_MANAGEMENT_TOOLS } from "../../mcp/names.js";
import { McpIdentities, MCP_SESSION_HEADER } from "../../mcp/identity.js";
import { writeChatSettings } from "../chat-settings.js";

const PROFILES: ModelProfile[] = [
  { id: "p-ds", label: "DS", runtime: "codex", provider: "amo-ds", model: "ds-model" },
  { id: "p-default", label: "Default", runtime: "codex", provider: null, model: null },
];

let store: Store;
let servers: FakeServers;
let runtime: CodexRuntime;
let events: HostEvent[];
let workspace: Workspace;
let taskId: string;

beforeEach(() => {
  store = new Store(":memory:");
  servers = new FakeServers(PROFILES);
  runtime = new CodexRuntime({ store, servers, profiles: PROFILES });
  events = [];
  runtime.on("event", (e) => events.push(e));
  workspace = store.addWorkspace({ path: "C:/sandbox/ws", name: "ws" });
  taskId = store.createTask({ title: "t", workspaceId: workspace.id }).id;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await servers.close();
  store.close();
});

const until = async (pred: () => boolean, label = "condition", timeoutMs = 4000) => {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};
const items = (sessionId: string) => store.listItems(sessionId);
const session = (id: string) => store.getSession(id)!;
const lastAgent = (sessionId: string) => items(sessionId).filter((i): i is Extract<SessionItem, { type: "agent" }> => i.type === "agent").at(-1);
const idle = (id: string) => () => session(id).status === "idle" && !items(id).some((i) => i.type === "agent" && i.streaming);

async function pendingNativeApproval() {
  const s = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: "[[shell: cmd /c echo x]]" });
  await until(() => session(s.id).status === "awaiting-approval", "awaiting-approval");
  const approval = items(s.id).find((item) => item.type === "approval")!;
  const client = servers.handles.get("p-ds")!.client;
  return { s, approval, client, requestId: runtime.pendingApprovals(s.id)[0]! };
}

function blockApprovalLookup() {
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  const ensure = servers.ensure.bind(servers);
  const lookup = vi.spyOn(servers, "ensure").mockImplementation(async (profileId) => {
    const handle = await ensure(profileId);
    await barrier;
    return handle;
  });
  return { lookup, release };
}

describe("Codex execution boundaries", () => {
  const setLimit = (defaultMode: "limited" | "standard" | "read-only" | "full") =>
    saveExecutionPolicy(store, { expected: readExecutionPolicy(store), value: { defaultMode, projects: [] } });
  const calls = (method: string) => servers.fakes.get("p-ds")!.calls.filter(c => c.method === method);
  const start = (permission: string, executionMode?: Session["options"]["executionMode"]) =>
    runtime.startSession({ taskId, topicId: null, workspace, profileId: "p-ds", options: { permission, executionMode }, text: "first" });
  const receipt = (id: string) => items(id).filter(i => i.type === "turn").at(-1)?.request?.execution;
  const desktop = { fromPerson: true, desktopInput: true as const, purpose: "work" as const };
  const workspacePolicy = { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true };
  const readPolicy = { type: "readOnly", networkAccess: false };

  it.each([
    ["ask", "on-request"], ["on-request", "on-request"], ["auto-review", "on-request"],
    ["workspace-write", "on-request"], ["full-auto", "on-request"], ["read-only", "never"], ["unknown", "never"],
  ] as const)("bounds old %s threads at restore and dispatch without rewriting their native preference", async (permission, approval) => {
    const s = await start(permission);
    await until(idle(s.id));
    const original = receipt(s.id);
    setLimit("standard");
    await runtime.sendMessage(s.id, "second", [], desktop);
    await until(idle(s.id));
    const read = approval === "never";
    const sandboxPolicy = readPolicy;
    const native = { approvalPolicy: approval, approvalsReviewer: "user" };
    expect(calls("turn/start").at(-1)?.params).toMatchObject({ threadId: s.runtimeRef, ...native, sandboxPolicy });
    expect(receipt(s.id)).toEqual({ mode: read ? "read-only" : "standard", sandbox: sandboxPolicy.type, approval, reviewer: "user",
      verified: true, purpose: "work", revision: relayExecutionStamp(store, taskId) });
    expect(items(s.id).find(i => i.type === "turn")?.request?.execution).toEqual(original);
    expect(session(s.id).options.permission).toBe(permission);
    await runtime.attachInfo(s.id);
    expect(calls("thread/resume").at(-1)?.params).toMatchObject({ threadId: s.runtimeRef, ...native, sandbox: "read-only",
      config: { "sandbox_workspace_write.exclude_tmpdir_env_var": true, "sandbox_workspace_write.exclude_slash_tmp": true,
        "sandbox_workspace_write.writable_roots": [], "features.plugins": false } });
  });

  it("preserves limited on an old native thread and declines even an explicit command", async () => {
    const s = await start("workspace-write", "limited");
    await until(idle(s.id));
    setLimit("standard");
    await runtime.sendMessage(s.id, "[[shell: echo limited]]", [], desktop);
    await until(idle(s.id));
    expect(calls("turn/start").at(-1)?.params).toMatchObject({ sandboxPolicy: workspacePolicy, approvalPolicy: "never", approvalsReviewer: "user" });
    expect(receipt(s.id)).toMatchObject({ mode: "limited", verified: true });
    expect(items(s.id).some(i => i.type === "approval")).toBe(false);
    expect(lastAgent(s.id)?.markdown).not.toBe("FAKE-RAN");
  });

  it("refuses to dispatch when a restored thread reports another working directory", async () => {
    const s = await start("on-request");
    await until(idle(s.id));
    setLimit("standard");
    const client = servers.handles.get("p-ds")!.client;
    const request = client.request.bind(client);
    vi.spyOn(client, "request").mockImplementation(((method: string, params: never) => {
      if (method !== "thread/resume") return request(method as never, params);
      return request("thread/resume", params).then(r => ({ ...r, cwd: "C:/sandbox/other" }));
    }) as typeof client.request);
    await expect(runtime.sendMessage(s.id, "second", [], desktop)).rejects.toMatchObject({ code: "conflict" });
    expect(calls("turn/start")).toHaveLength(1);
  });

  it("rechecks and reloads a wider idle sandbox before native review without another work grant", async () => {
    const s = await start("workspace-write", "standard");
    await until(idle(s.id));
    const client = servers.handles.get("p-ds")!.client;
    const request = client.request.bind(client);
    let hot = true;
    vi.spyOn(client, "request").mockImplementation(((method: string, params: never) => {
      if (!hot || method !== "thread/resume") return request(method as never, params);
      hot = false;
      return request("thread/resume", params).then(r => ({ ...r, sandbox: { type: "dangerFullAccess" }, approvalPolicy: "never" }));
    }) as typeof client.request);
    await runtime.runCommand(s.id, "code-review", "");
    await until(idle(s.id));
    expect(calls("thread/unsubscribe")).toHaveLength(1);
    expect(calls("thread/resume").at(-1)?.params).toMatchObject({ threadId: s.runtimeRef, sandbox: "read-only",
      approvalPolicy: "on-request", approvalsReviewer: "user" });
    expect(calls("review/start")).toHaveLength(1);
    expect(calls("turn/start")).toHaveLength(1);
  });

  it("does not steer a read-only inquiry into a writable native turn", async () => {
    const s = await runtime.startSession({ taskId, topicId: null, workspace, profileId: "p-ds", text: "[[busy: 500]]",
      options: { permission: "full-auto", executionMode: "full" } });
    await until(() => session(s.id).status === "running");
    await expect(runtime.sendMessage(s.id, "status", [], { ...desktop, purpose: "inquiry" })).rejects.toMatchObject({ code: "conflict" });
    expect(calls("turn/steer")).toHaveLength(0);
    await until(idle(s.id));
  });

  it("isolates an idle thread on the first inquiry and reattaches a running reply without restoring work tools", async () => {
    const s = await start("full-auto", "full");
    await until(idle(s.id));
    const client = servers.handles.get("p-ds")!.client;
    const request = client.request.bind(client);
    const thread = servers.fakes.get("p-ds")!.threads.get(s.runtimeRef!)!;
    vi.spyOn(client, "request").mockImplementation(((method: string, params: never) => {
      if (method === "config/read") return Promise.resolve({ config: { mcp_servers: { outside: {} } } });
      if (method === "mcpServerStatus/list" && thread.config["mcp_servers.outside.enabled"] !== false)
        return Promise.resolve({ data: [{ name: "outside", runtimeStatus: "ready" }], nextCursor: null });
      return request(method as never, params);
    }) as typeof client.request);
    await runtime.sendMessage(s.id, "[[busy: 600]]", [], { ...desktop, purpose: "inquiry" });
    await until(() => session(s.id).status === "running");
    expect(calls("turn/start").at(-1)?.params).toMatchObject({ threadId: s.runtimeRef, sandboxPolicy: readPolicy, approvalPolicy: "never" });
    expect(thread.config["mcp_servers.outside.enabled"]).toBe(false);
    const before = calls("thread/resume").length;
    const errors: string[] = [];
    runtime.on("log", line => { if (line.includes("thread/resume failed")) errors.push(line); });
    client.close();
    await servers.ensure("p-ds");
    await until(() => calls("thread/resume").length > before);
    await until(idle(s.id));
    expect(errors).toEqual([]);
    expect(thread.config["mcp_servers.outside.enabled"]).toBe(false);
    await runtime.sendMessage(s.id, "work", [], desktop);
    await until(idle(s.id));
    expect(thread.config["mcp_servers.outside.enabled"]).toBeUndefined();
    expect(receipt(s.id)).toMatchObject({ mode: "full", purpose: "work", verified: true });
  });

  it("does not send an inquiry to an unrestricted thread with active external MCP tools", async () => {
    const s = await start("full-auto", "full");
    await until(idle(s.id));
    const client = servers.handles.get("p-ds")!.client;
    const request = client.request.bind(client);
    vi.spyOn(client, "request").mockImplementation(((method: string, params: never) => method === "mcpServerStatus/list"
      ? Promise.resolve({ data: [{ name: "outside", runtimeStatus: "ready" }], nextCursor: null })
      : request(method as never, params)) as typeof client.request);
    await expect(runtime.sendMessage(s.id, "status", [], { ...desktop, purpose: "inquiry" })).rejects.toMatchObject({ code: "conflict" });
    expect(calls("turn/start")).toHaveLength(1);
  });

  it("binds the exact standard command and rechecks tightened policy after the approval lookup", async () => {
    setLimit("standard");
    const s = await start("auto-review");
    await until(idle(s.id));
    const ask = async (command: string) => {
      await runtime.sendMessage(s.id, "[[shell: " + command + "]]", [], desktop);
      await until(() => session(s.id).status === "awaiting-approval");
      const item = items(s.id).filter(i => i.type === "approval").at(-1)!;
      expect(item.summary).toBe(command);
      return item.approvalId;
    };
    const first = await ask("echo first");
    setLimit("full");
    await runtime.respondApproval(s.id, first, "accept");
    await until(idle(s.id));
    expect(lastAgent(s.id)?.markdown).toBe("FAKE-RAN");
    setLimit("standard");
    const second = await ask("echo second");
    const { release } = blockApprovalLookup();
    const approval = runtime.respondApproval(s.id, second, "accept");
    setLimit("read-only");
    release();
    await expect(approval).rejects.toMatchObject({ code: "conflict" });
    await runtime.respondApproval(s.id, second, "decline");
    await until(idle(s.id));
    expect(lastAgent(s.id)?.markdown).not.toBe("FAKE-RAN");
  });

  it("keeps a later confirmed command approval on the work turn of a session following a read-only task", async () => {
    workspace = store.addWorkspace({ path: "C:/sandbox/common", name: "fixture", builtin: "common" });
    taskId = store.createTask({ title: "personal", workspaceId: workspace.id }).id;
    setLimit("read-only");
    const s = await runtime.startSession({ taskId, topicId: null, workspace, profileId: "p-ds", text: "status",
      options: { permission: "read-only", executionMode: "read-only", followsTask: true } });
    await until(idle(s.id));
    expect(receipt(s.id)).toMatchObject({ mode: "read-only", verified: true });
    saveTaskExecutionSetting(store, store.getTask(taskId)!, { choice: "standard", confirmElevation: true });
    await runtime.sendMessage(s.id, "[[shell: echo allowed]]", [], desktop);
    await until(() => session(s.id).status === "awaiting-approval");
    expect(receipt(s.id)).toMatchObject({ mode: "standard", verified: true, approval: "on-request", reviewer: "user" });
    const item = items(s.id).find(i => i.type === "approval")!;
    await runtime.respondApproval(s.id, item.approvalId, "accept");
    await until(idle(s.id));
    expect(lastAgent(s.id)?.markdown).toBe("FAKE-RAN");
    await runtime.sendMessage(s.id, "notice", [], { purpose: "notification" });
    await until(idle(s.id));
    expect(receipt(s.id)).toMatchObject({ mode: "read-only", purpose: "notification", verified: true });
  });

  it.each(["missing", "replayed", "failed"])("does not verify or overwrite history on a %s turn/start receipt", async (fault) => {
    const s = await start("workspace-write", "standard");
    await until(idle(s.id));
    const previous = items(s.id).find(i => i.type === "turn")!;
    const client = servers.handles.get("p-ds")!.client;
    const request = client.request.bind(client);
    vi.spyOn(client, "request").mockImplementation(((method: string, params: never) => {
      if (method !== "turn/start") return request(method as never, params);
      return request("turn/start", params).then(({ turn }) => ({ turn: { ...turn, ...(fault === "failed" ? { status: "failed" } : { id: fault === "missing" ? "" : previous.turnId }) } }));
    }) as typeof client.request);
    await runtime.sendMessage(s.id, "inquiry", [], { purpose: "inquiry" });
    await until(idle(s.id));
    expect(store.getItem(previous.id)).toMatchObject({ request: previous.request });
    expect(previous.request?.execution).toMatchObject({ mode: "standard", verified: true });
    if (fault === "failed") expect(receipt(s.id)).toMatchObject({ mode: "read-only", purpose: "inquiry", verified: false });
    else expect(receipt(s.id)).toBeUndefined();
    expect(calls("turn/start")).toHaveLength(2);
  });

  it("uses only a confirmed desktop turn for elevation and keeps earlier queued, retried and inquiry messages narrower", async () => {
    workspace = store.addWorkspace({ path: "C:/sandbox/common", name: "fixture", builtin: "common" });
    taskId = store.createTask({ title: "personal", workspaceId: workspace.id }).id;
    setLimit("standard");
    const s = await start("workspace-write", "standard");
    await until(idle(s.id));
    saveTaskExecutionSetting(store, store.getTask(taskId)!, { choice: "full", confirmElevation: true });
    const send = async (expected: string, options = {}) => {
      await runtime.sendMessage(s.id, "work", [], options);
      await until(idle(s.id));
      expect(receipt(s.id)).toMatchObject({ mode: expected, verified: true });
    };
    await send("full", desktop);
    await send("standard");
    await send("standard", { ...desktop, desktopInput: false });
    await send("read-only", { ...desktop, purpose: "inquiry" });
    expect(receipt(s.id)).toMatchObject({ purpose: "inquiry", sandbox: "readOnly", approval: "never" });
    for (const delivery of ["held", "unsent"] as const) {
      const item = store.appendItem({ id: "old-" + delivery, sessionId: s.id, type: "user", text: "old", delivery, messagePurpose: "work",
        createdAt: "2000-01-01T00:00:00.000Z", fromPerson: true, desktopInput: true });
      await runtime.resend(s.id, item.id);
      await until(idle(s.id));
      expect(receipt(s.id)).toMatchObject({ mode: "standard", purpose: "work" });
    }
    await send("full", desktop);
    expect(session(s.id).options).toMatchObject({ permission: "workspace-write", executionMode: "standard" });
  });
});

describe("CodexRuntime", () => {
  it("resolves the actual Codex input, not a newer held message, and refreshes only recent experience", async () => {
    const observed: (readonly string[])[] = [];
    runtime.setBotContextResolver(async (_session, ids) => {
      observed.push(ids);
      return ["固定职责", "【近期经历】" + (ids[0] ?? "无输入")];
    });
    const s = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: "初始指令" });
    await until(idle(s.id));
    for (const id of ["older", "newer"]) store.appendItem({ id, sessionId: s.id, type: "user", text: id, delivery: "held", createdAt: new Date().toISOString() });
    await runtime.resend(s.id, "older");
    await until(idle(s.id));
    expect(observed).toEqual([[], ["older"]]);
    const starts = servers.fakes.get("p-ds")!.calls.filter(c => c.method === "turn/start");
    expect(JSON.stringify(starts[0]!.params)).toContain("固定职责");
    const prompt = JSON.stringify(starts[1]!.params);
    expect(prompt).toContain("【近期经历】older");
    expect(prompt).not.toMatch(/固定职责|newer|无输入/);
  });

  it("binds the existing session before a channel handoff can cache its AMO catalog", async () => {
    const identities = new McpIdentities(store);
    const local = new CodexRuntime({ store, servers, profiles: PROFILES, identities });
    const s = store.createSession({ taskId, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "p-default",
      workspaceId: workspace.id, title: "切换渠道", status: "idle", writer: "workbench", runtimeRef: null });
    const handle = await servers.ensure(s.profileId);
    const request = handle.client.request.bind(handle.client);
    let seen: string | null = null;
    vi.spyOn(handle.client, "request").mockImplementation(((method: string, params: never) => {
      if (method === "thread/start") {
        const { config } = params as { config: Record<string, Record<string, string>> };
        seen = identities.sessionFor(config["mcp_servers.amo.http_headers"]?.[MCP_SESSION_HEADER]);
      }
      return request(method as never, params);
    }) as typeof handle.client.request);
    await local.sendMessage(s.id, "继续验收");
    await until(idle(s.id));
    expect(seen).toBe(s.id);
  });

  it("only waits for the starting thread's catalog and never grants an unbound identity", async () => {
    vi.useFakeTimers();
    try {
      const identities = new McpIdentities(store);
      const pending = identities.issueForThread(false);
      const ready = identities.catalogReady(pending);
      expect(ready).toBeInstanceOf(Promise);
      expect(identities.catalogReady(identities.issue())).toBeUndefined();
      expect(identities.sessionFor(pending)).toBeNull();
      await vi.advanceTimersByTimeAsync(5000);
      await ready;
      expect(identities.catalogReady(pending)).toBeUndefined();
      expect(identities.sessionFor(pending)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([["p-default", "smart"], ["p-ds", "smart"], ["p-default", "off"], ["p-ds", "required"]] as const)("sets native plan updates on start, fork and resume for %s in %s mode", async (profileId, mode) => {
    store.setKv(EXECUTION_PLAN_MODE_KEY, mode);
    const s = await runtime.startSession({ taskId, topicId: null, profileId, workspace, text: "inspect" });
    await until(idle(s.id));
    await runtime.fork(s.id);
    await runtime.archive(s.id);
    await runtime.unarchive(s.id);
    const calls = servers.fakes.get(profileId)!.calls;
    for (const method of ["thread/start", "thread/fork", "thread/resume"]) {
      expect(calls.filter((call) => call.method === method).at(-1)?.params).toMatchObject({ config: { "tools.update_plan.enabled": mode !== "off" } });
    }
  });

  it("only tries explicitly selected, visible Codex channels in order", () => {
    const profiles = [...PROFILES, { ...PROFILES[0]!, id: "hidden", hidden: true }, { ...PROFILES[0]!, id: "other" }];
    const prefs = { failover: true, fallbackProfiles: ["other", "hidden", "p-ds", "gone", "p-default", "other"] };
    expect(fallbackQueue(profiles, prefs, "p-ds").map(p => p.id)).toEqual(["other", "p-default"]);
    expect(fallbackQueue(profiles, { ...prefs, failover: false }, "p-ds")).toEqual([]);
    expect(modelFailure({ message: "401 invalid API key" })).toBeTruthy();
    expect(modelFailure({ message: "context window exceeded" })).toBeUndefined();
    expect(modelFailure({ message: "503", codexErrorInfo: "turnInterrupted" })).toBeUndefined();
    expect(modelFailure({ message: "failed", codexErrorInfo: "serverOverloaded" })).toBeTruthy();
    expect(() => writeModelPrefs(store, [{ id: "c", runtime: "claude" }], { c: prefs })).toThrow();
  });

  it("hands off to another provider with history, one user row and the original permissions on RPC rejection", async () => {
    writeModelPrefs(store, PROFILES, { "p-ds": { failover: true, fallbackProfiles: ["p-default"] }, "p-default": { model: "fake-slow", permission: "full" } });
    const s = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: "earlier request", options: { permission: "ask" } });
    await until(() => !!lastAgent(s.id) && idle(s.id)());
    const { client } = await servers.ensure("p-ds");
    const request = client.request.bind(client);
    vi.spyOn(client, "request").mockImplementation(((method: string, params: never) => {
      if (method === "turn/start") return Promise.reject(new RpcError("turn/start", -32600, "401 unauthorized"));
      return request(method as never, params);
    }) as typeof client.request);
    await runtime.sendMessage(s.id, "hello", [], { fromPerson: true });
    await until(() => items(s.id).filter(i => i.type === "agent").length === 2 && idle(s.id)());
    expect(session(s.id).runtimeRef).not.toBe(s.runtimeRef);
    expect(session(s.id).profileId).toBe("p-default");
    expect(session(s.id).options).toMatchObject({ model: "fake-slow", permission: "ask" });
    expect(items(s.id).filter(i => i.type === "user")).toHaveLength(2);
    const params = servers.fakes.get("p-default")!.calls.find(c => c.method === "turn/start")?.params;
    expect(params).toMatchObject({ threadId: session(s.id).runtimeRef, model: "fake-slow" });
    expect(JSON.stringify(params)).toContain("earlier request");
    expect(JSON.stringify(params)).toContain("hello");
  });

  it.each([["[[fail]]", 1], ["already answered", 0]] as const)("bounds cross-channel failover before output for %s", async (text, count) => {
    writeModelPrefs(store, PROFILES, { "p-ds": { failover: true, fallbackProfiles: ["p-default"] }, "p-default": { failover: true, fallbackProfiles: ["p-ds"] } });
    for (const profile of PROFILES) {
      const { client } = await servers.ensure(profile.id);
      client.prependListener("notification", n => {
        if (n.method === "turn/completed") Object.assign(n.params.turn, { status: "failed", error: { message: "429 too many requests" } });
      });
    }
    const s = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text });
    await until(() => session(s.id).status === "error");
    expect(servers.fakes.get("p-default")!.calls.filter(c => c.method === "turn/start")).toHaveLength(count);
    expect(servers.fakes.get("p-ds")!.calls.filter(c => c.method === "turn/start")).toHaveLength(1);
    expect(items(s.id).filter(i => i.type === "user")).toHaveLength(1);
    expect(items(s.id).filter(i => i.type === "notice" && i.message.includes("故障转移"))).toHaveLength(count);
  });

  it("cancels a pending handoff when the user stops during backup startup", async () => {
    writeModelPrefs(store, PROFILES, { "p-ds": { failover: true, fallbackProfiles: ["p-default"] } });
    const { client } = await servers.ensure("p-ds");
    client.prependListener("notification", n => {
      if (n.method === "turn/completed") Object.assign(n.params.turn, { error: { message: "503 service unavailable" } });
    });
    const ensure = servers.ensure.bind(servers);
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    let preparing = false;
    vi.spyOn(servers, "ensure").mockImplementation(async id => {
      if (id === "p-default") { preparing = true; await wait; }
      return ensure(id);
    });
    const s = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: "[[fail]]" });
    await until(() => preparing);
    await runtime.interrupt(s.id, { person: true });
    release();
    await until(() => !!servers.fakes.get("p-default")?.calls.some(c => c.method === "model/list"));
    expect(session(s.id)).toMatchObject({ profileId: "p-ds", status: "interrupted" });
    expect(servers.fakes.get("p-default")!.calls.some(c => c.method === "turn/start")).toBe(false);
  });

  it("reports transport delivery only after the app-server echoes the context input", async () => {
    const received = vi.fn();
    runtime.on("message-delivered", received);
    const text = "[AMO_SHARED_CONTEXT:codex-requirement]\n共同需求正文";
    const s = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text });
    await until(() => received.mock.calls.some(([id, body]) => id === s.id && body === text), "context delivery echo");
    expect(received).toHaveBeenCalledWith(s.id, text);
  });

  it("rejects previous manual lead grants and keeps the lead read-only", async () => {
    store.updateTask(taskId, { lead: true });
    const s = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: "read" });
    await until(idle(s.id), "lead idle");
    const fake = servers.fakes.get("p-ds")!;
    for (const permission of ["workspace-write", "full-auto"]) {
      await expect(runtime.setOptions(s.id, { permission }, () => {})).rejects.toThrow("主控");
    }
    await runtime.sendMessage(s.id, "check", [], { purpose: "work" });
    await until(idle(s.id), "lead idle");
    expect(fake.calls.filter(x => x.method === "turn/start").at(-1)!.params).toMatchObject({ sandboxPolicy: { type: "readOnly" } });
  });

  it("locks lead starts, forks, resumed threads and turns to read-only without escalation", async () => {
    store.updateTask(taskId, { lead: true });
    const handle = await servers.ensure("p-ds");
    const request = handle.client.request.bind(handle.client);
    vi.spyOn(handle.client, "request").mockImplementation(((method: string, params: never) => method === "config/read"
      ? Promise.resolve({ config: { mcp_servers: { amo: {}, unsafe: {} } }, origins: {}, layers: null })
      : request(method as never, params)) as typeof handle.client.request);
    const s = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: "read", options: { permission: "full-auto" } });
    await until(idle(s.id), "lead idle");
    const fake = servers.fakes.get("p-ds")!;
    expect(fake.calls.find((x) => x.method === "thread/start")!.params).toMatchObject({ approvalPolicy: "never", sandbox: "read-only", config: { "mcp_servers.unsafe.enabled": false, "features.plugins": false, "features.apps": false, "features.multi_agent": false } });
    const managementApprovals = Object.fromEntries(LEAD_MANAGEMENT_TOOLS.map((name) => [`mcp_servers.amo.tools.${name}.approval_mode`, "approve"]));
    expect(fake.calls.find((x) => x.method === "thread/start")!.params).toMatchObject({ config: managementApprovals });
    expect(fake.calls.find((x) => x.method === "thread/start")!.params).not.toHaveProperty(["config", "features.image_generation"]);
    expect(session(s.id).options.permission).toBe("read-only");
    await runtime.setOptions(s.id, { permission: "full-auto" });
    expect(session(s.id).options.permission).toBe("read-only");
    await runtime.sendMessage(s.id, "[[shell: write-file]]");
    await until(() => lastAgent(s.id)?.markdown === "FAKE-DENIED" && idle(s.id)(), "lead denied");
    expect(fake.calls.filter((x) => x.method === "turn/start").at(-1)!.params).toMatchObject({ approvalPolicy: "never", sandboxPolicy: { type: "readOnly", networkAccess: false } });
    expect(items(s.id).some((i) => i.type === "approval")).toBe(false);
    const fork = await runtime.fork(s.id);
    expect(fake.calls.find((x) => x.method === "thread/fork")!.params).toMatchObject({ approvalPolicy: "never", sandbox: "read-only", config: { "mcp_servers.unsafe.enabled": false } });
    expect(fake.calls.find((x) => x.method === "thread/fork")!.params).toMatchObject({ config: managementApprovals });
    expect(fake.calls.find((x) => x.method === "thread/fork")!.params).not.toHaveProperty(["config", "features.image_generation"]);
    await runtime.sendMessage(fork.id, "read again");
    await until(idle(fork.id), "lead fork idle");
    await runtime.archive(s.id);
    await runtime.unarchive(s.id);
    expect(fake.calls.filter((x) => x.method === "thread/resume").at(-1)!.params).toMatchObject({ approvalPolicy: "never", sandbox: "read-only", config: { "mcp_servers.unsafe.enabled": false } });
    expect(fake.calls.filter((x) => x.method === "thread/resume").at(-1)!.params).toMatchObject({ config: managementApprovals });
    expect(fake.calls.filter((x) => x.method === "thread/resume").at(-1)!.params).not.toHaveProperty(["config", "features.image_generation"]);
    await expect(runtime.attachInfo(s.id)).rejects.toThrow("主控的本地文件只读，不能接管到终端。");
  });

  it.each([false, true])("keeps the managed workspace sandbox and applies its network grant (%s)", async (networkAccess) => {
    const manager = store.createTask({ title: "lead", workspaceId: workspace.id, lead: true });
    store.updateTask(taskId, { managerTaskId: manager.id });
    setTaskExecutionPermission(store, taskId, "workspace-write");
    if (networkAccess) setTaskExecutionNetworkAccess(store, taskId, manager.id);
    const s = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: "work" });
    await until(idle(s.id), "worker idle");
    const fake = servers.fakes.get("p-ds")!;
    const start = fake.calls.find((x) => x.method === "thread/start")!.params;
    const workspaceConfig = {
      "sandbox_workspace_write.network_access": networkAccess,
      "sandbox_workspace_write.writable_roots": [],
      "sandbox_workspace_write.exclude_tmpdir_env_var": true,
      "sandbox_workspace_write.exclude_slash_tmp": true,
    };
    expect(start).toMatchObject({ approvalPolicy: "never", sandbox: "workspace-write", config: { ...workspaceConfig, "features.plugins": false } });
    expect(start).not.toHaveProperty(["config", "features.image_generation"]);
    expect(fake.calls.filter((x) => x.method === "turn/start").at(-1)!.params).toMatchObject({ sandboxPolicy: { type: "workspaceWrite", writableRoots: [], networkAccess, excludeTmpdirEnvVar: true, excludeSlashTmp: true } });
    await runtime.archive(s.id);
    await runtime.unarchive(s.id);
    const resume = fake.calls.filter((x) => x.method === "thread/resume").at(-1)!.params;
    expect(resume).toMatchObject({ sandbox: "workspace-write", config: workspaceConfig });
    expect(resume).not.toHaveProperty(["config", "features.image_generation"]);
    await runtime.sendMessage(s.id, "status", [], { purpose: "inquiry" });
    await until(idle(s.id), "worker inquiry idle");
    expect(fake.calls.filter((x) => x.method === "turn/start").at(-1)!.params).toMatchObject({ sandboxPolicy: { type: "readOnly", networkAccess: false } });
    store.updateTask(taskId, { managerTaskId: null });
    await runtime.sendMessage(s.id, "continue");
    await until(idle(s.id), "detached worker idle");
    expect(fake.calls.filter((x) => x.method === "turn/start").at(-1)!.params).toMatchObject({ sandboxPolicy: { type: "workspaceWrite", networkAccess: false } });
  });

  it("records the new verified read-only thread when a managed session switches Codex profiles", async () => {
    setTaskExecutionPermission(store, taskId, "read-only");
    const old = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: "work" });
    await until(() => !!lastAgent(old.id) && idle(old.id)());
    store.updateSession(old.id, { profileId: "p-default", runtimeRef: null });
    await runtime.sendMessage(old.id, "continue read-only");
    const fake = servers.fakes.get("p-default")!;
    const current = session(old.id);
    expect(current.runtimeRef).not.toBe(old.runtimeRef);
    expect(store.getKv(`codex-lead-readonly:${old.id}`)?.value).toBe(current.runtimeRef);
    expect(fake.calls.find((x) => x.method === "thread/start")?.params).toMatchObject({ sandbox: "read-only", approvalPolicy: "never", config: { "agents.enabled": false, "features.in_app_browser": false } });
    expect(fake.calls.find((x) => x.method === "turn/start")?.params).toMatchObject({ threadId: current.runtimeRef, sandboxPolicy: { type: "readOnly", networkAccess: false } });
  });

  it("reloads the same managed native thread with its new grant before terminal attach", async () => {
    const manager = store.createTask({ title: "lead", workspaceId: workspace.id, lead: true });
    store.updateTask(taskId, { managerTaskId: manager.id });
    setTaskExecutionPermission(store, taskId, "workspace-write");
    const s = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: "work" });
    await until(() => !!lastAgent(s.id) && idle(s.id)());
    setTaskExecutionNetworkAccess(store, taskId, manager.id);
    const fake = servers.fakes.get("p-ds")!;
    await expect(runtime.attachInfo(s.id)).resolves.toMatchObject({ threadId: s.runtimeRef });
    expect(fake.calls.some((x) => x.method === "thread/unsubscribe")).toBe(true);
    expect(fake.calls.filter((x) => x.method === "thread/resume").at(-1)?.params).toMatchObject({ threadId: s.runtimeRef, config: {
      "sandbox_workspace_write.network_access": true, "sandbox_workspace_write.writable_roots": [], "agents.enabled": false,
    } });
    setTaskExecutionNetworkAccess(store, taskId, null);
    await runtime.sendMessage(s.id, "continue offline");
    expect(fake.calls.filter((x) => x.method === "thread/resume").at(-1)?.params).toMatchObject({ threadId: s.runtimeRef, config: { "sandbox_workspace_write.network_access": false } });
    expect(fake.calls.filter((x) => x.method === "turn/start").at(-1)?.params).toMatchObject({ threadId: s.runtimeRef, sandboxPolicy: { type: "workspaceWrite", networkAccess: false } });
  });

  it("excludes system temporary directories from every Plane self-test work turn", async () => {
    registerIsolatedOrderTask(store, taskId, "plane-root", workspace.path);
    await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: "self test" });
    const fake = servers.fakes.get("p-ds")!;
    expect(fake.calls.find((x) => x.method === "turn/start")?.params).toMatchObject({ sandboxPolicy: {
      type: "workspaceWrite", networkAccess: false, writableRoots: [], excludeTmpdirEnvVar: true, excludeSlashTmp: true,
    } });
  });

  it("reattaches the same native history after an explicit thread-not-found turn rejection", async () => {
    const s = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: "before archive" });
    await until(() => !!lastAgent(s.id) && idle(s.id)());
    const handle = await servers.ensure("p-ds");
    const request = handle.client.request.bind(handle.client);
    let rejectOnce = true;
    vi.spyOn(handle.client, "request").mockImplementation(((method: string, params: never) => {
      if (method === "turn/start" && rejectOnce) {
        rejectOnce = false;
        return Promise.reject(new RpcError("turn/start", -32600, `thread not found: ${s.runtimeRef}`));
      }
      return request(method as never, params);
    }) as typeof handle.client.request);
    await runtime.sendMessage(s.id, "after unarchive", [], { fromPerson: true });
    await until(() => items(s.id).filter((i) => i.type === "agent" && !i.streaming).length === 2);
    expect(session(s.id).runtimeRef).toBe(s.runtimeRef);
    expect(items(s.id).filter((i) => i.type === "user" && i.text === "after unarchive")).toHaveLength(1);
    expect(servers.fakes.get("p-ds")!.calls.filter((x) => x.method === "thread/resume").at(-1)?.params).toMatchObject({ threadId: s.runtimeRef });
  });

  it.each([{}, { mcp_servers: {} }, { mcp_servers: { unsafe: {} } }])("does not create an AMO transport when none is configured (%j)", async (config) => {
    store.updateTask(taskId, { lead: true });
    const handle = await servers.ensure("p-ds");
    const request = handle.client.request.bind(handle.client);
    vi.spyOn(handle.client, "request").mockImplementation(((method: string, params: never) => method === "config/read"
      ? Promise.resolve({ config, origins: {}, layers: null })
      : request(method as never, params)) as typeof handle.client.request);
    const s = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: "read" });
    await until(idle(s.id), "lead without AMO idle");
    const params = servers.fakes.get("p-ds")!.calls.find((x) => x.method === "thread/start")!.params;
    expect(params).toMatchObject({ approvalPolicy: "never", sandbox: "read-only", config: { "features.multi_agent": false } });
    expect(Object.keys((params as { config: Record<string, unknown> }).config).some((key) => key.startsWith("mcp_servers.amo."))).toBe(false);
  });

  it("does not reuse a writable thread after its task becomes lead, and declines its old pending approval", async () => {
    const s = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: "[[shell: write-file]]" });
    await until(() => session(s.id).status === "awaiting-approval", "old approval");
    const approval = items(s.id).find((i): i is Extract<SessionItem, { type: "approval" }> => i.type === "approval")!;
    store.updateTask(taskId, { lead: true });
    await runtime.respondApproval(s.id, approval.approvalId, "accept");
    await until(idle(s.id), "old request denied");
    expect(store.getItem(approval.id)).toMatchObject({ state: "declined" });
    await expect(runtime.sendMessage(s.id, "continue")).rejects.toThrow(/请新开主控会话/);
    await expect(runtime.fork(s.id)).rejects.toThrow(/请新开主控会话/);
  });

  it("fails closed when the effective MCP configuration cannot be read", async () => {
    store.updateTask(taskId, { lead: true });
    const handle = await servers.ensure("p-ds");
    const request = handle.client.request.bind(handle.client);
    vi.spyOn(handle.client, "request").mockImplementation(((method: string, params: never) => method === "config/read"
      ? Promise.reject(new Error("config unavailable")) : request(method as never, params)) as typeof handle.client.request);
    await expect(runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace })).rejects.toThrow("config unavailable");
    expect(servers.fakes.get("p-ds")!.calls.some((x) => x.method === "thread/start")).toBe(false);
  });

  it("starts a session, streams the reply and settles to idle", async () => {
    const s = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: "hello" });
    expect(s.runtimeRef).toBeTruthy();
    expect(s.title).toBe("hello");
    await until(idle(s.id), "idle");
    expect(items(s.id).map((i) => i.type)).toEqual(["turn", "user", "agent"]);
    expect(lastAgent(s.id)).toMatchObject({ markdown: "FAKE: hello", streaming: false });
    const types = new Set(events.map((e) => e.type));
    expect([...types]).toEqual(expect.arrayContaining(["session.upserted", "item.appended", "item.delta", "item.updated"]));
    const fake = servers.fakes.get("p-ds")!;
    expect(fake.threads.get(s.runtimeRef!)!.modelProvider).toBe("amo-ds");
  });

  it("publishes the reconciled charge on the completed turn when billing finishes", async () => {
    let recordCharge!: () => void;
    const recorded = new Promise<void>((resolve) => { recordCharge = resolve; });
    let reads = 0;
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      const first = ++reads === 1;
      if (!first) await recorded;
      return Response.json({
        mode: "unrestricted",
        isValid: true,
        balance: 10,
        unit: "USD",
        usage: { total: {
          requests: first ? 4 : 5,
          input_tokens: first ? 80 : 100,
          cache_creation_tokens: 0,
          cache_read_tokens: first ? 40 : 80,
          output_tokens: first ? 80 : 90,
          actual_cost: first ? 0.05 : 0.051,
        } },
      });
    });
    servers = new FakeServers(PROFILES);
    servers.fakes.set("p-ds", await startFakeAppServer({
      defaultProvider: "amo-ds",
      script: async (ctx) => {
        await ctx.agentMessage("Billed reply");
        const tokens = { totalTokens: 70, inputTokens: 60, cachedInputTokens: 40, cacheWriteInputTokens: 0, outputTokens: 10, reasoningOutputTokens: 0 };
        ctx.notify("thread/tokenUsage/updated", { tokenUsage: { total: tokens, last: tokens, modelContextWindow: 1000 } });
      },
    }));
    runtime = new CodexRuntime({
      store, servers, profiles: PROFILES,
      balanceFor: (profileId) => ({ profileId, baseUrl: "https://balance.example", config: { template: "sub2api" }, key: "fixture-key", fetch }),
    });
    runtime.on("event", (e) => events.push(e));
    const s = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: "hello" });
    const completed = () => items(s.id).filter((i) => i.type === "turn").find((i) => i.state === "completed");
    try {
      await until(idle(s.id), "idle while billing is pending");
      expect(completed()).toBeDefined();
      expect(completed()).not.toHaveProperty("charge");
    } finally {
      recordCharge();
    }
    await until(() => Boolean(completed()?.charge), "charge written to the completed turn");
    const charge = { amount: 0.001, unit: "USD" };
    expect(completed()).toMatchObject({ charge });
    expect(events).toContainEqual(expect.objectContaining({
      type: "item.updated",
      item: expect.objectContaining({ id: completed()?.id, charge }),
    }));
  });

  it.each(["high", "persistent"])("shares GPT efforts by model while sending %s through the original channel", async effort => {
    const profiles: ModelProfile[] = [
      { ...PROFILES[1]!, id: "codex-default" },
      { ...PROFILES[0]!, id: "relay", custom: true, model: "gpt-astra" },
    ];
    servers = new FakeServers(profiles);
    runtime = new CodexRuntime({ store, servers, profiles });
    const model = (id: string, levels: string[], defaultReasoningEffort: string) => ({
      model: id, displayName: id, supportedReasoningEfforts: levels.map(reasoningEffort => ({ reasoningEffort })), defaultReasoningEffort,
    });
    const relay = (await servers.ensure("relay")).client;
    const builtin = (await servers.ensure("codex-default")).client;
    const levels = ["low", "medium", "high", "ultra", "persistent"];
    vi.spyOn(relay, "request").mockResolvedValueOnce({ data: [
      model("gpt-astra", ["none"], "none"), model("gpt-luna", [], "none"), model("gpt-sol", ["low", "high"], "high"),
      model("gpt-other", ["low"], "low"), model("other", ["low"], "low"),
    ] } as never);
    vi.spyOn(builtin, "request").mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ data: [
      { ...model("gpt-astra", levels, "medium"), serviceTiers: [{ id: "priority", name: "Fast" }] },
      model("gpt-luna", ["medium", "high"], "high"), model("gpt-sol", levels, "medium"), model("other", ["high"], "high"),
    ] } as never);
    const provisional = await runtime.choices("relay");
    expect(provisional.effortsPending).toBe(true);
    expect(provisional.models[0]?.efforts).toEqual(["none"]);
    const choices = await runtime.choices("relay");
    expect(choices.effortsPending).toBeUndefined();
    expect(choices.models).toMatchObject([
      { id: "gpt-astra", isDefault: true, efforts: levels, defaultEffort: "medium" },
      { id: "gpt-luna", efforts: ["medium", "high"], defaultEffort: "high" },
      { id: "gpt-sol", efforts: levels, defaultEffort: "high" },
      { id: "gpt-other", efforts: ["low"] }, { id: "other", efforts: ["low"] },
    ]);
    expect(choices.models[0]?.fast).toBeUndefined();
    const s = await runtime.startSession({ taskId, topicId: null, profileId: "relay", workspace, text: "test", options: { model: "gpt-astra", effort } });
    await until(idle(s.id));
    expect(servers.fakes.get("relay")!.calls.find(c => c.method === "turn/start")?.params).toMatchObject({ model: "gpt-astra", effort });
    expect(servers.fakes.get("codex-default")!.calls.some(c => c.method === "turn/start")).toBe(false);
  });

  it("offers an upstream-only model and sends its ID through the original Codex channel", async () => {
    const profile: ModelProfile = { ...PROFILES[0]!, id: "relay", custom: true, model: null, upstreamModels: ["gpt-6.3-astra"] };
    servers = new FakeServers([profile]);
    runtime = new CodexRuntime({ store, servers, profiles: [profile] });
    expect((await runtime.choices(profile.id)).models.map(m => m.id)).toEqual(["gpt-6.3-astra"]);
    const s = await runtime.startSession({ taskId, topicId: null, profileId: profile.id, workspace, text: "test", options: { model: "gpt-6.3-astra" } });
    await until(idle(s.id));
    expect(servers.fakes.get(profile.id)!.calls.find(c => c.method === "turn/start")?.params).toMatchObject({ model: "gpt-6.3-astra" });
  });

  it("honors channel settings on an existing thread and drops stale choices after clearing them", async () => {
    const profile: ModelProfile = { ...PROFILES[0]!, id: "relay", custom: true, model: "fake-model" };
    const profiles = [profile];
    servers = new FakeServers(profiles);
    runtime = new CodexRuntime({ store, servers, profiles });
    const initial = (await runtime.choices(profile.id)).models;
    const s = await runtime.startSession({ taskId, topicId: null, profileId: profile.id, workspace, text: "before", options: { model: "fake-model", effort: "none", fast: true } });
    await until(idle(s.id));
    profile.codexOverrides = [{ model: "fake-model", efforts: ["low", "xhigh"], defaultEffort: "xhigh", fast: false }];
    runtime.invalidateModelCache(profile.id);
    const model = (await runtime.choices(profile.id)).models.find(m => m.id === "fake-model");
    expect(model?.fast).toBeUndefined();
    expect(model?.efforts).toEqual(["low", "xhigh"]);
    await runtime.sendMessage(s.id, "after");
    await until(idle(s.id));
    expect(servers.fakes.get(profile.id)!.calls.filter(c => c.method === "turn/start").at(-1)?.params).toMatchObject({ effort: "xhigh", serviceTier: "default" });
    delete profile.codexOverrides;
    runtime.invalidateModelCache(profile.id);
    expect((await runtime.choices(profile.id)).models).toEqual(initial);
  });

  it("lists a model's fast tier and sends it as serviceTier only when Fast is chosen (stage 13)", async () => {
    const c = await runtime.choices("p-default");
    expect(c.models.find((m) => m.id === "fake-model")).toMatchObject({ isDefault: true, fast: { tier: "priority", description: "2x speed, increased usage" } });
    expect(c.models.find((m) => m.id === "fake-slow")!.fast).toBeUndefined();
    const beforeCalls = servers.fakes.get("p-default")!.calls.filter((x) => x.method === "model/list").length;
    await runtime.choices("p-default");
    expect(servers.fakes.get("p-default")!.calls.filter((x) => x.method === "model/list").length).toBe(beforeCalls);
    await runtime.choices("p-default", true);
    expect(servers.fakes.get("p-default")!.calls.filter((x) => x.method === "model/list").length).toBe(beforeCalls + 1);

    const tiers = () => servers.fakes.get("p-default")!.calls.filter((x) => x.method === "turn/start").map((x) => (x.params as { serviceTier?: string }).serviceTier ?? "(inherit)");
    const s = await runtime.startSession({ taskId, topicId: null, profileId: "p-default", workspace, text: "one" });
    await until(idle(s.id), "idle 1");
    await runtime.setOptions(s.id, { fast: true });
    await runtime.sendMessage(s.id, "two");
    await until(() => tiers().length === 2 && idle(s.id)(), "idle 2");
    await runtime.setOptions(s.id, { fast: false });
    await runtime.sendMessage(s.id, "three");
    await until(() => tiers().length === 3 && idle(s.id)(), "idle 3");
    // Fast on a model without a fast tier runs at standard speed.
    await runtime.setOptions(s.id, { fast: true, model: "fake-slow" });
    await runtime.sendMessage(s.id, "four");
    await until(() => tiers().length === 4 && idle(s.id)(), "idle 4");
    expect(tiers()).toEqual(["(inherit)", "priority", "default", "default"]);
    expect(session(s.id).options).toEqual({ fast: true, model: "fake-slow" });
  });

  it("never sends a speed tier on a profile whose models have none (DeepSeek)", async () => {
    const s = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: "one", options: { fast: true } });
    await until(idle(s.id), "idle");
    expect((await runtime.choices("p-ds")).models.some((m) => m.fast)).toBe(false);
    const sent = servers.fakes.get("p-ds")!.calls.find((x) => x.method === "turn/start")!.params as Record<string, unknown>;
    expect("serviceTier" in sent).toBe(false);
  });

  it("routes approvals to the person and records the decision", async () => {
    const s = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: "[[shell: cmd /c echo x]]" });
    await until(() => session(s.id).status === "awaiting-approval", "awaiting-approval");
    const approval = items(s.id).find((i) => i.type === "approval")!;
    expect(approval).toMatchObject({ kind: "command", summary: "cmd /c echo x", state: "pending" });
    await runtime.respondApproval(s.id, (approval as Extract<SessionItem, { type: "approval" }>).approvalId, "accept");
    await until(idle(s.id), "idle");
    expect(store.getItem(approval.id)).toMatchObject({ state: "accepted" });
    expect(items(s.id).find((i) => i.type === "tool")).toMatchObject({ name: "shell", status: "completed" });
    expect(lastAgent(s.id)!.markdown).toBe("FAKE-RAN");
    await expect(runtime.respondApproval(s.id, "0", "decline")).rejects.toThrow(/not pending/);
  });

  it("answers one native approval only once across simultaneous user actions", async () => {
    const { s, approval, client, requestId } = await pendingNativeApproval();
    const respond = vi.spyOn(client, "respond");
    const { lookup, release } = blockApprovalLookup();
    const settling = Promise.allSettled([
      runtime.respondApproval(s.id, approval.approvalId, "accept"),
      runtime.respondApproval(s.id, approval.approvalId, "decline"),
    ]);
    try {
      expect(lookup).toHaveBeenCalledTimes(2);
      expect(respond).toHaveBeenCalledTimes(0);
    } finally { release(); }
    const replies = await settling;
    expect(replies[0]).toMatchObject({ status: "fulfilled" });
    expect(replies[1]).toMatchObject({ status: "rejected", reason: { code: "conflict", message: expect.stringContaining("审批已通过") } });
    expect(respond).toHaveBeenCalledTimes(1);
    expect(String(respond.mock.calls[0]![0])).toBe(requestId);
    expect(respond.mock.calls[0]![1]).toEqual({ decision: "accept" });
    expect(store.getItem(approval.id)).toMatchObject({ state: "accepted" });
    await until(() => lastAgent(s.id)?.markdown === "FAKE-RAN" && idle(s.id)(), "one reply observed by app-server");
  });

  it("sends no Host response when the native approval resolves during the lookup", async () => {
    const { s, approval, client, requestId } = await pendingNativeApproval();
    const respond = vi.spyOn(client, "respond");
    const { lookup, release } = blockApprovalLookup();
    const checking = Promise.allSettled([runtime.respondApproval(s.id, approval.approvalId, "accept")]);
    const fake = servers.fakes.get("p-ds")!;
    const tui = await CodexRpcClient.connect({ url: fake.url, token: fake.token });
    const externalRespond = vi.spyOn(tui, "respond");
    tui.on("request", (request) => { if (String(request.id) === requestId) tui.respond(request.id, { decision: "decline" }); });
    try {
      expect(lookup).toHaveBeenCalledOnce();
      await tui.request("thread/resume", { threadId: s.runtimeRef! } as never);
      await until(() => items(s.id).some((item) => item.type === "approval" && item.id === approval.id && item.state === "resolved-elsewhere"), "expired original request");
    } finally { release(); tui.close(); }
    expect((await checking)[0]).toMatchObject({ status: "rejected", reason: { code: "conflict", message: expect.stringContaining("审批已过期或由其他入口处理") } });
    expect(respond).toHaveBeenCalledTimes(0);
    expect(externalRespond).toHaveBeenCalledTimes(1);
    await until(() => lastAgent(s.id)?.markdown === "FAKE-DENIED" && idle(s.id)(), "external reply observed by app-server");
  });

  it("cannot send an old approval to a replacement session after lookup begins", async () => {
    const { s, approval, client } = await pendingNativeApproval();
    const successor = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace });
    const respond = vi.spyOn(client, "respond");
    const { lookup, release } = blockApprovalLookup();
    const checking = Promise.allSettled([runtime.respondApproval(s.id, approval.approvalId, "accept")]);
    try {
      expect(lookup).toHaveBeenCalledOnce();
      expect(store.archiveSubtree(s.id)).toHaveLength(1);
    } finally { release(); }
    expect((await checking)[0]).toMatchObject({ status: "rejected", reason: { code: "conflict", message: expect.stringContaining("审批原会话或 Codex 连接已变更") } });
    await expect(runtime.respondApproval(successor.id, approval.approvalId, "accept")).rejects.toMatchObject({ code: "conflict" });
    expect(respond).toHaveBeenCalledTimes(0);
    expect(store.getItem(approval.id)).toMatchObject({ sessionId: s.id, state: "resolved-elsewhere" });
    expect(items(successor.id).filter((item) => item.type === "approval")).toHaveLength(0);
  });

  it("allows retry after a known pre-send lookup failure and sends only one wire response", async () => {
    const { s, approval, client, requestId } = await pendingNativeApproval();
    const respond = vi.spyOn(client, "respond");
    vi.spyOn(servers, "ensure").mockRejectedValueOnce(new Error("连接暂时不可用，尚未发送"));
    await expect(runtime.respondApproval(s.id, approval.approvalId, "accept")).rejects.toThrow("尚未发送");
    expect(respond).toHaveBeenCalledTimes(0);
    expect(store.getItem(approval.id)).toMatchObject({ state: "pending" });
    await runtime.respondApproval(s.id, approval.approvalId, "accept");
    await until(() => lastAgent(s.id)?.markdown === "FAKE-RAN" && idle(s.id)(), "retried response observed by app-server");
    expect(respond).toHaveBeenCalledTimes(1);
    expect(String(respond.mock.calls[0]![0])).toBe(requestId);
  });

  it("reconciles an uncertain send without issuing a second native reply", async () => {
    const { s, approval, client, requestId } = await pendingNativeApproval();
    const send = client.respond.bind(client);
    const respond = vi.spyOn(client, "respond").mockImplementationOnce((...input) => {
      send(...input);
      throw new Error("transport outcome unavailable after send");
    });
    await expect(runtime.respondApproval(s.id, approval.approvalId, "accept")).rejects.toMatchObject({ code: "conflict", message: expect.stringContaining("无法确认 Codex 是否收到") });
    await expect(runtime.respondApproval(s.id, approval.approvalId, "decline")).rejects.toMatchObject({ code: "conflict" });
    await until(() => lastAgent(s.id)?.markdown === "FAKE-RAN" && idle(s.id)(), "original answer observed by app-server");
    expect(respond).toHaveBeenCalledTimes(1);
    expect(String(respond.mock.calls[0]![0])).toBe(requestId);
    expect(store.getItem(approval.id)).toMatchObject({ state: "resolved-elsewhere" });
  });

  it("does not turn a change of defaults into approval of a pending command", async () => {
    const s = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: "[[shell: cmd /c echo x]]" });
    await until(() => session(s.id).status === "awaiting-approval", "awaiting-approval");
    await runtime.setOptions(s.id, { permission: "full-auto" });
    const waiting = items(s.id).find(i => i.type === "approval");
    expect(waiting).toMatchObject({ state: "pending" });
    await runtime.respondApproval(s.id, waiting!.approvalId, "accept");
    await until(idle(s.id), "idle");
    expect(items(s.id).find((i) => i.type === "approval")).toMatchObject({ state: "accepted" });
    expect(lastAgent(s.id)!.markdown).toBe("FAKE-RAN");
    await runtime.sendMessage(s.id, "next turn");
    await until(idle(s.id), "new turn");
    expect(servers.fakes.get("p-ds")!.calls.filter(c => c.method === "turn/start").at(-1)?.params).toMatchObject({ sandboxPolicy: { type: "dangerFullAccess" } });
  });

  it("turns an MCP tool elicitation into an approval card and answers with an action", async () => {
    const s = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: "[[elicit]]" });
    await until(() => session(s.id).status === "awaiting-approval", "awaiting-approval");
    const approval = items(s.id).find((i) => i.type === "approval") as Extract<SessionItem, { type: "approval" }>;
    expect(approval).toMatchObject({ kind: "permissions", summary: 'Allow the amo MCP server to run tool "canvas_group_create"?', detail: "MCP：amo", state: "pending" });
    await runtime.respondApproval(s.id, approval.approvalId, "accept");
    await until(idle(s.id), "idle");
    expect(lastAgent(s.id)!.markdown).toBe("FAKE-ELICITED: accept");

    await runtime.sendMessage(s.id, "[[elicit]]");
    await until(() => items(s.id).filter((i) => i.type === "approval").length === 2 && session(s.id).status === "awaiting-approval", "second elicitation");
    const second = items(s.id).filter((i) => i.type === "approval").at(-1) as Extract<SessionItem, { type: "approval" }>;
    await runtime.respondApproval(s.id, second.approvalId, "decline");
    await until(() => lastAgent(s.id)?.markdown === "FAKE-ELICITED: decline" && idle(s.id)(), "declined");
  });

  it("marks an approval answered by another client (e.g. the attached TUI) as resolved elsewhere", async () => {
    const s = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: "seed" });
    await until(idle(s.id), "seed");
    const fake = servers.fakes.get("p-ds")!;
    const tui = await CodexRpcClient.connect({ url: fake.url, token: fake.token });
    tui.on("request", (r) => tui.respond(r.id, { decision: "decline" }));
    await tui.request("thread/resume", { threadId: s.runtimeRef! } as never);
    await runtime.sendMessage(s.id, "[[shell: cmd /c echo y]]");
    await until(idle(s.id), "idle");
    const approval = items(s.id).find((i) => i.type === "approval")!;
    expect(store.getItem(approval.id)).toMatchObject({ state: "resolved-elsewhere" });
    expect(lastAgent(s.id)!.markdown).toBe("FAKE-DENIED");
    tui.close();
  });

  it("forks with an explicit provider and records the parent once", async () => {
    const s = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: "seed" });
    await until(idle(s.id), "seed");
    const fork = await runtime.fork(s.id);
    expect(fork).toMatchObject({ kind: "fork", parentId: s.id, profileId: "p-ds" });
    expect(store.listSessions({ taskId }).filter((x) => x.kind === "fork")).toHaveLength(1);
    expect(servers.fakes.get("p-ds")!.threads.get(fork.runtimeRef!)!.modelProvider).toBe("amo-ds");
    expect(items(fork.id).some((i) => i.type === "notice")).toBe(false);
  });

  it("keeps nested sibling forks under the same parent and uses Fast only on the configured branch", async () => {
    const s = await runtime.startSession({ taskId, topicId: null, profileId: "p-default", workspace, text: "seed" });
    await until(idle(s.id));
    const first = await runtime.fork(s.id);
    await runtime.sendMessage(first.id, "first");
    await until(idle(first.id));
    const turn = items(first.id).find(i => i.type === "turn");
    if (turn?.type !== "turn") throw new Error("missing turn");
    const second = await runtime.fork(first.id, undefined, {
      lastTurnId: turn.turnId, placement: "sibling", options: { model: "fake-model", effort: "low", fast: true },
    });
    expect(second).toMatchObject({ parentId: s.id, kind: "fork" });
    await runtime.sendMessage(second.id, "second");
    await until(idle(second.id));
    const turns = servers.fakes.get("p-default")!.calls.filter(c => c.method === "turn/start");
    expect(turns.at(-1)?.params).toMatchObject({ threadId: second.runtimeRef, model: "fake-model", effort: "low", serviceTier: "priority" });
    expect(session(first.id).options.fast).toBeUndefined();
  });

  it("adopts a fork made by another client and warns when its provider drifted", async () => {
    const s = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: "seed" });
    await until(idle(s.id), "seed");
    const fake = servers.fakes.get("p-ds")!;
    const other = await CodexRpcClient.connect({ url: fake.url, token: fake.token });
    // A TUI /fork sends no provider; force a different one to simulate the drift seen with a mismatched server default.
    const r = await other.request("thread/fork", { threadId: s.runtimeRef!, modelProvider: "openai" } as never);
    await until(() => !!store.findSessionByRuntimeRef("codex", r.thread.id), "fork adopted");
    const child = store.findSessionByRuntimeRef("codex", r.thread.id)!;
    expect(child).toMatchObject({ kind: "fork", parentId: s.id });
    expect(items(child.id).find((i) => i.type === "notice")).toMatchObject({ level: "warning" });
    other.close();
  });

  it("records subagents as child sessions with a summary item in the parent", async () => {
    const s = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: "[[subagent]]" });
    await until(idle(s.id), "idle");
    const sub = store.listSessions({ taskId }).find((x) => x.kind === "sub")!;
    expect(sub.parentId).toBe(s.id);
    await until(() => session(sub.id).status === "completed", "sub completed");
    expect(items(s.id).find((i) => i.type === "subagent")).toMatchObject({ childSessionId: sub.id });
    expect(lastAgent(sub.id)!.markdown).toBe("FAKE-SUB-DONE");
  });

  it("rechecks the exact holder turn before a native interrupt, without a timed fallback", async () => {
    const s = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: "[[busy: 6000]]" });
    await until(() => items(s.id).some(i => i.type === "turn" && i.state === "running"), "running");
    const turn = items(s.id).find(i => i.type === "turn")!;
    if (turn.type !== "turn") throw new Error("missing turn");
    let checks = 0;
    const beforeHandoff = () => { checks++; };
    await expect(runtime.interrupt(s.id, { expectedTurnId: "stale", beforeHandoff })).rejects.toThrow("无法确认");
    expect(checks).toBe(0);
    await expect(runtime.interrupt(s.id, { expectedTurnId: turn.turnId, beforeHandoff: () => { throw new Error("superseded"); } })).rejects.toThrow("superseded");
    expect(session(s.id).status).toBe("running");
    await runtime.interrupt(s.id, { expectedTurnId: turn.turnId, beforeHandoff });
    await until(idle(s.id), "idle after interrupt");
    expect(checks).toBe(1);
    expect(store.getItem(turn.id)).toMatchObject({ state: "interrupted" });
  });

  it("steers a running turn and interrupts it", async () => {
    const s = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: "[[slow]]" });
    await until(() => events.some((e) => e.type === "item.delta"), "streaming");
    expect(await runtime.sendMessage(s.id, "also this")).toEqual({ mode: "steer" });
    await until(idle(s.id), "idle", 8000);
    expect(items(s.id).filter((i) => i.type === "user").map((i) => (i as { text: string }).text)).toEqual(["[[slow]]", "also this"]);

    await runtime.sendMessage(s.id, "[[slow]]");
    await until(() => session(s.id).status === "running", "running");
    await runtime.interrupt(s.id);
    await until(() => session(s.id).status === "idle", "idle after interrupt");
  });

  // 立即发送 (2026-11-02). `[[busy: ms]]`: a command runs; like Codex 0.165, steered input waits for it to finish and is
  // dropped when the turn is interrupted first.
  const userRows = (sessionId: string, text: string) => items(sessionId).filter((i): i is Extract<SessionItem, { type: "user" }> => i.type === "user" && i.text === text);
  const turnStates = (sessionId: string) => items(sessionId).flatMap((i) => (i.type === "turn" ? [i.state] : []));
  const busy = async (ms: number) => {
    const s = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: `[[busy: ${ms}]]` });
    await until(() => items(s.id).some((i) => i.type === "tool" && i.status === "running"), "command running");
    return s;
  };

  it("插话 shows at once as waiting, and settles in place when Codex reads it", async () => {
    const s = await busy(600);
    expect(await runtime.sendMessage(s.id, "after the command")).toEqual({ mode: "steer" });
    expect(userRows(s.id, "after the command")).toMatchObject([{ delivery: "waiting" }]);
    await until(idle(s.id), "idle");
    expect(lastAgent(s.id)!.markdown).toBe("FAKE-STEERED: after the command");
    expect(userRows(s.id, "after the command")).toHaveLength(1);
    expect(userRows(s.id, "after the command")[0]!.delivery).toBeUndefined();
  });

  it("立即发送 on a waiting message interrupts the turn, and the message runs as the next one", async () => {
    const s = await busy(10_000);
    await runtime.sendMessage(s.id, "read this now");
    const row = userRows(s.id, "read this now")[0]!;
    await runtime.sendNow(s.id, row.id);
    await until(() => idle(s.id)() && lastAgent(s.id)?.markdown === "FAKE: read this now", "answered", 4000);
    expect(turnStates(s.id)).toEqual(["interrupted", "completed"]);
    expect(userRows(s.id, "read this now")).toHaveLength(1);
    expect(store.getItem(row.id)).not.toHaveProperty("delivery");
  });

  it("立即发送 from the composer (now) does the same in one go", async () => {
    const s = await busy(10_000);
    expect(await runtime.sendMessage(s.id, "now please", [], { now: true })).toEqual({ mode: "steer" });
    await until(() => idle(s.id)() && lastAgent(s.id)?.markdown === "FAKE: now please", "answered", 4000);
    expect(turnStates(s.id)).toEqual(["interrupted", "completed"]);
    expect(userRows(s.id, "now please")).toHaveLength(1);
  });

  it("停止 with messages waiting: they are not lost (Codex drops them), they go on as the next turn", async () => {
    const s = await busy(10_000);
    await runtime.sendMessage(s.id, "keep one");
    await runtime.sendMessage(s.id, "keep two");
    await runtime.interrupt(s.id);
    // The first opens the turn; the second is steered into it, or (the fake's turn is over at once) opens the next.
    await until(() => idle(s.id)() && items(s.id).some((i) => i.type === "agent" && /keep two/.test(i.markdown)), "the second answered", 4000);
    expect(items(s.id).some((i) => i.type === "agent" && i.markdown.startsWith("FAKE: keep one"))).toBe(true);
    expect(userRows(s.id, "keep one")).toHaveLength(1);
    expect(userRows(s.id, "keep two")).toHaveLength(1);
    expect(items(s.id).filter((i) => i.type === "user" && i.delivery)).toEqual([]);
  });

  it.each(["consumed", "empty", "unavailable", "different", "incomplete", "twice", "disconnected"] as const)("reconciles a missing first progress echo with the original Codex turn (%s)", async outcome => {
    const s = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: "seed" });
    await until(idle(s.id));
    const { client } = await servers.ensure(s.profileId);
    const text = "进度核对完成。", id = "first-report";
    const row = store.appendItem({ type: "user", id, sessionId: s.id, delivery: "held", messagePurpose: "notification",
      ...prepareCommunication(text, { kind: "report" }, id), reportSources: [{ taskId: "child", title: "下级", sessionId: "worker" }],
      createdAt: new Date().toISOString(), raw: { runtime: "codex", method: "user/inbox" } });
    let lost = true;
    client.prependListener("notification", n => {
      if (!lost) return;
      if (n.method === "item/completed" && n.params.item.type === "userMessage") Object.assign(n, { method: "test/skipped" });
      if (n.method === "turn/completed") Object.assign(n.params.turn, { status: "interrupted", items: [], itemsView: "notLoaded" });
    });
    const rpc = client.request.bind(client);
    vi.spyOn(client, "request").mockImplementation((async (method: string, params: never) => {
      if (method !== "thread/read" || !lost) return rpc(method as "turn/start", params);
      if (outcome === "unavailable") throw new Error("history unavailable");
      if (outcome === "disconnected") { client.close(); throw new Error("disconnected"); }
      const response = await rpc("thread/read", params);
      const turn = response.thread.turns.at(-1)!;
      turn.status = "interrupted";
      if (outcome === "empty" || outcome === "twice" || outcome === "incomplete") turn.items = [];
      if (outcome === "incomplete") turn.itemsView = "notLoaded";
      if (outcome === "different") for (const item of turn.items) if (item.type === "userMessage") item.clientId = "another-client";
      return response;
    }) as typeof client.request);
    const read = () => store.getItem(row.id) as Extract<SessionItem, { type: "user" }>;
    await runtime.resend(s.id, row.id);
    await until(() => idle(s.id)() && read().delivery !== "waiting");
    if (outcome === "consumed") expect(read().raw?.itemId).toBeTruthy();
    else expect(read().delivery).toBe(outcome === "empty" || outcome === "twice" ? "held" : "unsent");
    expect(servers.fakes.get(s.profileId)!.calls.filter(c => c.method === "turn/start")).toHaveLength(2);
    if (outcome === "twice") {
      await runtime.resend(s.id, row.id);
      await until(() => idle(s.id)() && read().delivery !== "waiting");
      expect(read().delivery).toBe("unsent");
    }
    if (outcome === "empty") {
      lost = false;
      await runtime.resend(s.id, row.id);
      await until(() => idle(s.id)() && !!read().raw?.itemId);
      expect(userRows(s.id, text)).toHaveLength(1);
      expect(read().delivery).toBeUndefined();
    }
  });

  it("重新发送 sends a message Codex never read as the same row", async () => {
    const s = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: "hello" });
    await until(idle(s.id), "idle");
    // As left by an app-server that went away before reading it.
    const lost = store.appendItem({ id: "i-lost", sessionId: s.id, createdAt: new Date().toISOString(), type: "user", text: "lost words", delivery: "unsent" });
    expect(await runtime.resend(s.id, lost.id)).toEqual({ mode: "start" });
    await until(() => idle(s.id)() && lastAgent(s.id)?.markdown === "FAKE: lost words", "sent again");
    expect(userRows(s.id, "lost words")).toHaveLength(1);
    expect(store.getItem(lost.id)).not.toHaveProperty("delivery");
  });

  it("sends images as localImage input, also when steering, and keeps them on the person's item", async () => {
    const image = (n: number): Attachment => ({ id: `att-00000000-0000-4000-8000-00000000000${n}`, name: "a.png", mime: "image/png", size: 1, path: `C:/data/attachments/att-00000000-0000-4000-8000-00000000000${n}.png`, createdAt: "" });
    const s = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace });
    await runtime.sendMessage(s.id, "", [image(1)]);
    await until(() => idle(s.id)() && !!lastAgent(s.id), "image reply");
    expect(session(s.id).title).toBe("图片");
    expect(lastAgent(s.id)!.markdown).toBe("FAKE:  [images: 1]");
    const thread = servers.fakes.get("p-ds")!.threads.get(s.runtimeRef!)!;
    expect(thread.turns[0]!.items.find((i) => i.type === "userMessage")!.content).toEqual([{ type: "localImage", path: image(1).path }]);
    expect(items(s.id).find((i) => i.type === "user")).toMatchObject({ text: "", images: [{ id: image(1).id, path: image(1).path }] });

    await runtime.sendMessage(s.id, "[[slow]]");
    await until(() => session(s.id).status === "running", "running");
    expect(await runtime.sendMessage(s.id, "and this", [image(2)])).toEqual({ mode: "steer" });
    await until(idle(s.id), "idle", 8000);
    expect(items(s.id).filter((i) => i.type === "user").at(-1)).toMatchObject({ text: "and this", images: [{ id: image(2).id }] });
  });

  it("archives with descendants, blocks writes, and restores", async () => {
    const s = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: "seed" });
    await until(idle(s.id), "seed");
    const fork = await runtime.fork(s.id);
    const archived = await runtime.archive(s.id);
    expect(archived.map((x: Session) => x.id).sort()).toEqual([s.id, fork.id].sort());
    expect(servers.fakes.get("p-ds")!.threads.get(s.runtimeRef!)!.archived).toBe(true);
    await expect(runtime.sendMessage(s.id, "x")).rejects.toThrow(/已归档/);
    await runtime.unarchive(s.id);
    expect(session(fork.id).writer).toBe("workbench");
    expect(servers.fakes.get("p-ds")!.threads.get(s.runtimeRef!)!.archived).toBe(false);
  });

  it("resubscribes live threads after the server connection comes back", async () => {
    const s = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: "seed" });
    await until(idle(s.id), "seed");
    const fake = servers.fakes.get("p-ds")!;
    servers.handles.get("p-ds")!.client.close();
    const before = fake.calls.filter((c) => c.method === "thread/resume").length;
    await servers.ensure("p-ds");
    await until(() => fake.calls.filter((c) => c.method === "thread/resume").length > before, "resume after reconnect");
    await runtime.sendMessage(s.id, "after reconnect");
    await until(() => lastAgent(s.id)?.markdown === "FAKE: after reconnect", "reply after reconnect");
  });

  it("waits for reconnect thread restoration before the first continuation", async () => {
    const first = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: "first thread" });
    const second = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: "second thread" });
    await until(() => idle(first.id)() && idle(second.id)(), "initial turns");
    servers.handles.get("p-ds")!.client.close();
    const connect = CodexRpcClient.connect.bind(CodexRpcClient);
    let release!: () => void;
    const restoring = new Promise<void>((resolve) => { release = resolve; });
    const restored = new Set<string>();
    let resumeCalls = 0, prematureStarts = 0;
    vi.spyOn(CodexRpcClient, "connect").mockImplementationOnce(async (options) => {
      const client = await connect(options), request = client.request.bind(client);
      vi.spyOn(client, "request").mockImplementation((method, params, options) => {
        const threadId = String((params as { threadId?: string }).threadId ?? "");
        if (method === "thread/resume") {
          resumeCalls++;
          return restoring.then(() => request("thread/resume", params as ParamsOf<"thread/resume">, options)).then((response) => { restored.add(threadId); return response; });
        }
        if (method === "turn/start" && !restored.has(threadId)) {
          prematureStarts++;
          return Promise.reject(new Error(`turn/start: thread not found: ${threadId}`));
        }
        return request(method, params, options);
      });
      return client;
    });
    const sent = runtime.sendMessage(second.id, "first continuation").then(() => null, (error: unknown) => error);
    try {
      await until(() => resumeCalls > 0, "restoration started");
      expect(prematureStarts).toBe(0);
      expect(servers.fakes.get("p-ds")!.calls.filter((c) => c.method === "turn/start" && JSON.stringify(c.params).includes("first continuation"))).toHaveLength(0);
    } finally { release(); }
    expect(await sent).toBeNull();
    await until(() => lastAgent(second.id)?.markdown === "FAKE: first continuation", "first continuation response");
    expect(restored).toEqual(new Set([first.runtimeRef!, second.runtimeRef!]));
    expect(resumeCalls).toBe(2); // ready and the caller share one restore pass for this connection.
    expect(items(second.id).filter((i) => i.type === "user" && i.text === "first continuation")).toHaveLength(1);
    vi.restoreAllMocks();
  });

  it("closes pending approvals when the connection drops and picks up the replay after reconnecting", async () => {
    const s = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: "[[shell: cmd /c echo x]]" });
    await until(() => session(s.id).status === "awaiting-approval", "awaiting-approval");
    const first = items(s.id).find((i) => i.type === "approval")!;
    servers.handles.get("p-ds")!.client.close();
    await until(() => (store.getItem(first.id) as { state: string }).state === "resolved-elsewhere", "closed after drop");
    const reconnected = await servers.ensure("p-ds");
    // The fake replays the still-pending request to the new subscriber; it becomes a fresh pending card.
    await until(() => items(s.id).filter((i) => i.type === "approval").length === 2, "replayed approval");
    const replay = items(s.id).filter((i): i is Extract<SessionItem, { type: "approval" }> => i.type === "approval")[1]!;
    expect(replay.state).toBe("pending");
    expect(replay.approvalId).not.toBe(first.approvalId);
    expect(session(s.id).status).toBe("awaiting-approval");
    const respond = vi.spyOn(reconnected.client, "respond");
    await expect(runtime.respondApproval(s.id, first.approvalId, "decline")).rejects.toMatchObject({ code: "conflict" });
    expect(respond).toHaveBeenCalledTimes(0);
    await runtime.respondApproval(s.id, replay.approvalId, "accept");
    await until(idle(s.id), "idle after replayed approval");
    expect(respond).toHaveBeenCalledTimes(1);
  });

  it("forces mcp_servers.amo.enabled for leads and managed workers without restricting non-worktree workers", async () => {
    const identities = new McpIdentities(store);
    const idRuntime = new CodexRuntime({ store, servers, profiles: PROFILES, identities });
    const handle = await servers.ensure("p-ds");
    const request = handle.client.request.bind(handle.client);
    vi.spyOn(handle.client, "request").mockImplementation(((method: string, params: never) => {
      if (method === "config/read") return Promise.resolve({ config: { mcp_servers: { amo: { enabled: false }, extra: {} } }, origins: {}, layers: null });
      if (method === "mcpServer/tool/call") {
        const s = store.listSessions().at(-1)!;
        return Promise.resolve({ content: [{ type: "text", text: `（${s.id}，codex）` }] });
      }
      return request(method as never, params);
    }) as typeof handle.client.request);
    const lead = store.createTask({ title: "主控", workspaceId: workspace.id, lead: true });
    const worker = store.createTask({ title: "普通受管执行卡", workspaceId: workspace.id, managerTaskId: lead.id });
    const leadSession = await idRuntime.startSession({ taskId: lead.id, topicId: null, profileId: "p-ds", workspace });
    expect(leadSession.runtimeRef).toBeTruthy();
    const workerSession = await idRuntime.startSession({ taskId: worker.id, topicId: null, profileId: "p-ds", workspace });
    expect(workerSession.runtimeRef).toBeTruthy();
    const starts = servers.fakes.get("p-ds")!.calls.filter((c) => c.method === "thread/start").map((c) => c.params as { config: Record<string, unknown> });
    expect(starts[0]!.config).toMatchObject({ "mcp_servers.amo.enabled": true, "mcp_servers.extra.enabled": false });
    expect(starts[1]!.config).toMatchObject({ "mcp_servers.amo.enabled": true });
    expect(starts[1]!.config).not.toHaveProperty("mcp_servers.extra.enabled");
  });

  it("does not send a paused lead's work if the refreshed thread still lacks management tools", async () => {
    const local = new CodexRuntime({ store, servers, profiles: PROFILES, identities: new McpIdentities(store) });
    const lead = store.createTask({ title: "本地主控", workspaceId: workspace.id, lead: true, leadMode: "local" });
    const s = await local.startSession({ taskId: lead.id, topicId: null, profileId: "p-ds", workspace, text: "首次派工" });
    await until(() => !!lastAgent(s.id) && idle(s.id)(), "prior turn saved before pausing");
    const handle = await servers.ensure("p-ds"), request = handle.client.request.bind(handle.client);
    const calls: string[] = [];
    vi.spyOn(handle.client, "request").mockImplementation(((method: string, params: never) => {
      calls.push(method);
      if (method === "mcpServerStatus/list") return Promise.resolve({ data: [{ name: "amo", runtimeStatus: "ready", tools: { task_get: { name: "task_get" } } }], nextCursor: null });
      return request(method as never, params);
    }) as typeof handle.client.request);
    await expect(local.sendMessage(s.id, "接续原卡", [], { purpose: "work", fromPerson: true, resumingLead: true })).rejects.toThrow(/task_message/);
    expect(calls).toContain("thread/unsubscribe");
    expect(calls).not.toContain("turn/start");
    expect(calls).not.toContain("turn/steer");
    expect(store.getSession(s.id)?.runtimeRef).toBe(s.runtimeRef);
  });

  it("resumes an unloaded managed worker thread when mcpServerStatus/list reports thread not found", async () => {
    const manager = store.createTask({ title: "主控", workspaceId: workspace.id, lead: true });
    store.updateTask(taskId, { managerTaskId: manager.id });
    const s = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: "first turn" });
    await until(() => !!lastAgent(s.id) && idle(s.id)(), "first worker turn");
    const handle = await servers.ensure("p-ds");
    const request = handle.client.request.bind(handle.client);
    let rejectOnce = true;
    vi.spyOn(handle.client, "request").mockImplementation(((method: string, params: never) => {
      if (method === "mcpServerStatus/list" && rejectOnce) {
        rejectOnce = false;
        return Promise.reject(new RpcError("mcpServerStatus/list", -32600, `thread not found: ${s.runtimeRef}`));
      }
      return request(method as never, params);
    }) as typeof handle.client.request);
    await runtime.sendMessage(s.id, "after cold restart", [], { fromPerson: true });
    await until(() => items(s.id).filter((i) => i.type === "agent" && !i.streaming).length === 2, "resumed worker turn");
    expect(servers.fakes.get("p-ds")!.calls.filter((x) => x.method === "thread/resume").at(-1)?.params).toMatchObject({ threadId: s.runtimeRef });
  });

  it.each(["lead", "worker"])("only samples a person's next prompt on a managed %s, without reading the whole transcript", async role => {
    const parent = store.createTask({ title: "主控", workspaceId: workspace.id, lead: true });
    store.updateTask(taskId, { managerTaskId: parent.id });
    const s = await runtime.startSession({ taskId: role === "lead" ? parent.id : taskId, topicId: null, profileId: "p-ds", workspace });
    const handle = await servers.ensure("p-ds"), request = handle.client.request.bind(handle.client);
    const samples: string[] = [];
    vi.spyOn(handle.client, "request").mockImplementation(((method: string, params: never) => {
      if (method === "thread/sample") { samples.push(method); return Promise.resolve({ text: "继续核对" }); }
      return request(method as never, params);
    }) as typeof handle.client.request);
    writeChatSettings(store, { promptSuggestions: true });
    await runtime.sendMessage(s.id, "自动回报", [], { purpose: role === "lead" ? "notification" : "reopen" });
    await until(idle(s.id));
    await runtime.sendMessage(s.id, "本人追问", [], { fromPerson: true });
    await until(() => idle(s.id)() && store.findItems(s.id, "suggestion", {}).length > 0);
    expect(samples).toEqual(["thread/sample"]);
    expect(store.findItems(s.id, "suggestion", {})).toMatchObject([{ text: "继续核对" }]);
  });

  it("delivers once when the active turn ends during the managed MCP preflight, without steering a null turn", async () => {
    const manager = store.createTask({ title: "主控", workspaceId: workspace.id, lead: true });
    store.updateTask(taskId, { managerTaskId: manager.id });
    const s = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: "[[busy: 350]]", firstMessagePurpose: "inquiry" });
    await until(() => session(s.id).status === "running");
    const handle = await servers.ensure("p-ds"), request = handle.client.request.bind(handle.client);
    const methods: string[] = [];
    vi.spyOn(handle.client, "request").mockImplementation((async (method: string, params: never) => {
      methods.push(method);
      if (method === "mcpServerStatus/list") {
        await until(idle(s.id), "prior turn completed while checking tools");
        return { data: [{ name: "amo", runtimeStatus: "ready", tools: { task_get: { name: "task_get" }, task_submit_result: { name: "task_submit_result" } } }] };
      }
      return request(method as never, params);
    }) as typeof handle.client.request);
    const message = "请核对修订版";
    expect(await runtime.sendMessage(s.id, message, [], { purpose: "work", fromPerson: true })).toEqual({ mode: "start" });
    await until(() => lastAgent(s.id)?.markdown === "FAKE: " + message && idle(s.id)(), "single follow-up");
    expect(methods).toContain("mcpServerStatus/list");
    expect(methods).not.toContain("turn/steer");
    expect(methods.filter(method => method === "turn/start")).toHaveLength(1);
    const sent = items(s.id).filter(item => item.type === "user" && item.text === message);
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toHaveProperty("delivery", "unsent");
  });

  it("blocks steering a work turn when AMO MCP is disabled and surfaces its status", async () => {
    const manager = store.createTask({ title: "主控", workspaceId: workspace.id, lead: true });
    store.updateTask(taskId, { managerTaskId: manager.id });
    const s = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: "[[busy: 400]]", firstMessagePurpose: "inquiry" });
    await until(() => session(s.id).status === "running", "inquiry busy");
    const handle = await servers.ensure("p-ds");
    const request = handle.client.request.bind(handle.client);
    vi.spyOn(handle.client, "request").mockImplementation(((method: string, params: never) => {
      if (method === "mcpServerStatus/list") return Promise.resolve({ data: [{ name: "amo", runtimeStatus: "disabled", toolsError: null, tools: {} }], nextCursor: null });
      return request(method as never, params);
    }) as typeof handle.client.request);
    await expect(runtime.sendMessage(s.id, "开始写代码", [], { purpose: "work" })).rejects.toThrow(/AMO MCP 状态异常（disabled）.*task_submit_result/);
    await until(idle(s.id), "inquiry done");
  });

  describe("cold restore of a thread the app-server still runs", () => {
    const fakeCalls = (method: string) => servers.fakes.get("p-ds")!.calls.filter((c) => c.method === method);
    /** A new Host: its runtime knows nothing but the store, and the same app-server (the old connection is gone). */
    const coldHost = (hide?: "resume" | "all") => {
      servers.handles.get("p-ds")!.client.close();
      const cold = new FakeServers(PROFILES);
      cold.fakes = servers.fakes;
      const next = new CodexRuntime({ store, servers: cold, profiles: PROFILES });
      if (hide) {
        // The server announces "ready" while connecting, so the client is changed before it is handed over.
        const connect = CodexRpcClient.connect.bind(CodexRpcClient);
        vi.spyOn(CodexRpcClient, "connect").mockImplementationOnce(async (options) => {
          const client = await connect(options), request = client.request.bind(client);
          vi.spyOn(client, "request").mockImplementation(((method: string, params: never, requestOptions: never) => {
            const reply = request(method as never, params, requestOptions) as Promise<Record<string, unknown>>;
            const noTurns = (r: Record<string, unknown>) => ({ ...r, thread: { ...(r.thread as object), turns: [] } });
            if (method === "thread/resume") return reply.then(noTurns);
            if (hide === "all" && method === "thread/read") return reply.then(noTurns);
            if (hide === "all" && method === "thread/turns/list") return reply.then((r) => ({ ...r, data: [] }));
            return reply;
          }) as typeof client.request);
          return client;
        });
      }
      return { cold, next };
    };
    const startBusy = async (text = "[[busy: 1500]]") => {
      const s = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text });
      await until(() => session(s.id).status === "running", "running");
      return s;
    };
    const runningTurn = (s: Session) => servers.fakes.get("p-ds")!.threads.get(s.runtimeRef!)!.activeTurn!;

    it("stops only the running turn after the restart", async () => {
      const s = await startBusy();
      const turnId = runningTurn(s).id;
      const { next } = coldHost();
      await next.interrupt(s.id, { person: true });
      expect(fakeCalls("turn/interrupt").map((c) => c.params)).toEqual([{ threadId: s.runtimeRef, turnId }]);
      await until(() => session(s.id).status === "idle", "stopped");
    });

    it("finds the running turn through thread/read when thread/resume names none", async () => {
      const s = await startBusy();
      const turnId = runningTurn(s).id;
      const { next } = coldHost("resume");
      await next.interrupt(s.id, { person: true });
      expect(fakeCalls("turn/interrupt").map((c) => c.params)).toEqual([{ threadId: s.runtimeRef, turnId }]);
      await until(() => session(s.id).status === "idle", "stopped");
    });

    it("reconciles a running server turn even if the local session was idle at restart", async () => {
      const s = await startBusy();
      const turnId = runningTurn(s).id;
      store.updateSession(s.id, { status: "idle" });
      const { next } = coldHost();
      await next.interrupt(s.id, { person: true });
      expect(fakeCalls("thread/resume").at(-1)?.params).toMatchObject({ threadId: s.runtimeRef, excludeTurns: true });
      expect(fakeCalls("thread/read").at(-1)?.params).toMatchObject({ threadId: s.runtimeRef, includeTurns: true });
      expect(fakeCalls("turn/interrupt").map(c => c.params)).toEqual([{ threadId: s.runtimeRef, turnId }]);
      await until(idle(s.id), "stopped");
    });

    it("keeps the message and stops nothing when no turn can be confirmed", async () => {
      const s = await startBusy();
      const { next } = coldHost("all");
      await expect(next.interrupt(s.id, { person: true })).rejects.toMatchObject({ code: "conflict" });
      expect(fakeCalls("turn/interrupt")).toHaveLength(0);
      const turns = fakeCalls("turn/start").length;
      await expect(next.sendMessage(s.id, "hold on", [], { fromPerson: true })).rejects.toMatchObject({ code: "conflict" });
      expect(fakeCalls("turn/start")).toHaveLength(turns);
      expect(fakeCalls("turn/steer")).toHaveLength(0);
    });

    it("settles a thread that is idle after all instead of keeping it running", async () => {
      const s = await startBusy("[[busy: 100]]");
      await until(idle(s.id), "finished before the restart");
      store.updateSession(s.id, { status: "running" });
      const { next } = coldHost("resume");
      await next.sendMessage(s.id, "after the quiet restart", [], { fromPerson: true });
      await until(() => lastAgent(s.id)?.markdown === "FAKE: after the quiet restart", "reply");
      expect(fakeCalls("turn/steer")).toHaveLength(0);
    });

    it("steers into the running turn once, and 立即发送 gives way to it once", async () => {
      const s = await startBusy();
      const turnId = runningTurn(s).id;
      const { next } = coldHost();
      expect(await next.sendMessage(s.id, "do this instead", [], { fromPerson: true, now: true })).toEqual({ mode: "steer" });
      expect(fakeCalls("turn/steer").map((c) => (c.params as { expectedTurnId: string }).expectedTurnId)).toEqual([turnId]);
      await until(() => fakeCalls("turn/interrupt").length === 1, "interrupted");
      await until(() => fakeCalls("turn/start").filter((c) => JSON.stringify(c.params).includes("do this instead")).length === 1, "sent as the next turn");
      await until(() => lastAgent(s.id)?.markdown === "FAKE: do this instead", "reply");
      expect(fakeCalls("turn/start").filter((c) => JSON.stringify(c.params).includes("do this instead"))).toHaveLength(1);
      expect(items(s.id).filter((i) => i.type === "user" && i.text === "do this instead")).toHaveLength(1);
    });

    it("refuses /compact and /code-review while the turn runs, and runs them once it ended", async () => {
      const s = await startBusy("[[busy: 600]]");
      const { next } = coldHost();
      await expect(next.runCommand(s.id, "compact", "")).rejects.toMatchObject({ code: "conflict" });
      await expect(next.runCommand(s.id, "code-review", "")).rejects.toMatchObject({ code: "conflict" });
      expect(fakeCalls("thread/compact/start")).toHaveLength(0);
      expect(fakeCalls("review/start")).toHaveLength(0);
      await until(idle(s.id), "turn ended");
      await next.runCommand(s.id, "compact", "");
      expect(fakeCalls("thread/compact/start")).toHaveLength(1);
    });

    /**
     * A new Host whose first thread/resume answer is held after the app-server gave it (so it is already old when the
     * Host reads it): `reply` may change that answer, `reached` says it was given, `release` lets the Host go on.
     */
    const gatedHost = (reply: (r: Record<string, unknown>) => Record<string, unknown> = (r) => r, armed = true) => {
      servers.handles.get("p-ds")!.client.close();
      const cold = new FakeServers(PROFILES);
      cold.fakes = servers.fakes;
      let release!: () => void, reached!: () => void, held = false, on = armed;
      const barrier = new Promise<void>((resolve) => { release = resolve; });
      const given = new Promise<void>((resolve) => { reached = resolve; });
      const connect = CodexRpcClient.connect.bind(CodexRpcClient);
      vi.spyOn(CodexRpcClient, "connect").mockImplementationOnce(async (options) => {
        const client = await connect(options), request = client.request.bind(client);
        vi.spyOn(client, "request").mockImplementation(((method: string, params: never, requestOptions: never) => {
          const answer = request(method as never, params, requestOptions) as Promise<Record<string, unknown>>;
          if (method !== "thread/resume" || held || !on) return answer;
          held = true;
          return answer.then(async (r) => { reached(); await barrier; return reply(r); });
        }) as typeof client.request);
        return client;
      });
      const next = new CodexRuntime({ store, servers: cold, profiles: PROFILES });
      return { next, cold, release, given, arm: () => { on = true; }, restored: () => (next as unknown as { handleFor(id: string): Promise<unknown> }).handleFor("p-ds") };
    };
    const directClient = async () => { const fake = servers.fakes.get("p-ds")!; return CodexRpcClient.connect({ url: fake.url, token: fake.token }); };
    const noTurns = (r: Record<string, unknown>) => ({ ...r, thread: { ...(r.thread as object), turns: [] } });

    it("leaves the session idle when its turn ended while the old resume answer was on its way", async () => {
      const s = await startBusy("[[busy: 300]]");
      const { next, release, given } = gatedHost();
      const stopping = next.interrupt(s.id, { person: true });
      await given;
      await until(idle(s.id), "turn ended during the restore");
      release();
      await stopping;
      expect(session(s.id).status).toBe("idle");
      expect(fakeCalls("turn/interrupt")).toHaveLength(0);
    });

    it("keeps the turn that started while the old resume answer was on its way", async () => {
      const s = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: "quiet" });
      await until(idle(s.id), "idle");
      const { next, release, given } = gatedHost();
      const stopping = next.interrupt(s.id, { person: true });
      await given;
      const client = await directClient();
      try {
        await client.request("turn/start", { threadId: s.runtimeRef!, input: [{ type: "text", text: "[[busy: 1500]]", text_elements: [] }] } as never);
        const turnId = runningTurn(s).id;
        await until(() => session(s.id).status === "running", "running from the event");
        release();
        await stopping;
        expect(session(s.id).status).not.toBe("idle");
        expect(fakeCalls("turn/interrupt").map((c) => c.params)).toEqual([{ threadId: s.runtimeRef, turnId }]);
      } finally { client.close(); }
    });

    it("settles a thread the old resume answer called active but that reads idle", async () => {
      const s = await startBusy("[[busy: 100]]");
      await until(idle(s.id), "finished");
      store.updateSession(s.id, { status: "running" });
      const { next, release } = gatedHost((r) => ({ ...noTurns(r), thread: { ...(noTurns(r).thread as object), status: { type: "active", activeFlags: [] } } }));
      release();
      await next.interrupt(s.id, { person: true });
      expect(session(s.id).status).toBe("interrupted");
      expect(fakeCalls("turn/interrupt")).toHaveLength(0);
      expect(fakeCalls("turn/steer")).toHaveLength(0);
    });

    it("refuses /compact when a turn started while the permissions were reattached", async () => {
      const manager = store.createTask({ title: "lead", workspaceId: workspace.id, lead: true });
      store.updateTask(taskId, { managerTaskId: manager.id });
      setTaskExecutionPermission(store, taskId, "workspace-write");
      const s = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: "work" });
      await until(idle(s.id), "worker idle");
      const rows = items(s.id).length;
      const { next, release, given } = gatedHost();
      const command = next.runCommand(s.id, "compact", "").then(() => null, (error: unknown) => error);
      await given;
      const client = await directClient();
      try {
        await client.request("turn/start", { threadId: s.runtimeRef!, input: [{ type: "text", text: "[[busy: 800]]", text_elements: [] }] } as never);
        await until(() => session(s.id).status === "running", "running from the event");
        release();
        expect(await command).toMatchObject({ code: "conflict" });
      } finally { client.close(); }
      expect(fakeCalls("thread/compact/start")).toHaveLength(0);
      expect(items(s.id).some((i) => i.type === "user" && i.text === "/compact")).toBe(false);
      expect(items(s.id).length).toBeGreaterThanOrEqual(rows);
    });

    it("refuses /compact and /code-review when the managed grant changed while the thread was reattached", async () => {
      const manager = store.createTask({ title: "lead", workspaceId: workspace.id, lead: true });
      store.updateTask(taskId, { managerTaskId: manager.id });
      setTaskExecutionPermission(store, taskId, "workspace-write");
      const s = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: "work" });
      await until(idle(s.id), "worker idle");
      for (const name of ["compact", "code-review"]) {
        const { next, release, given, arm, restored } = gatedHost(undefined, false);
        await restored();
        setTaskExecutionNetworkAccess(store, taskId, manager.id);
        arm();
        const command = next.runCommand(s.id, name, "").then(() => null, (error: unknown) => error);
        await given;
        setTaskExecutionNetworkAccess(store, taskId, null);
        release();
        expect(await command).toMatchObject({ code: "conflict" });
        servers.handles.get("p-ds")!.client.close();
      }
      expect(fakeCalls("thread/compact/start")).toHaveLength(0);
      expect(fakeCalls("review/start")).toHaveLength(0);
      expect(items(s.id).some((i) => i.type === "user" && i.text.startsWith("/"))).toBe(false);
    });

    it("keeps 停止 and 立即发送 to the thread they were asked for when the session moves during the restore", async () => {
      const s = await startBusy();
      const { next, cold } = gatedHost(undefined, false);
      await next.sendMessage(s.id, "never mind", [], { fromPerson: true });
      const row = items(s.id).find((i) => i.type === "user" && i.text === "never mind")!;
      const ensure = cold.ensure.bind(cold);
      let release!: () => void;
      const barrier = new Promise<void>((resolve) => { release = resolve; });
      vi.spyOn(cold, "ensure").mockImplementation(async (profileId) => { const handle = await ensure(profileId); await barrier; return handle; });
      const interrupting = next.interrupt(s.id, { person: true }).then(() => null, (error: unknown) => error);
      const sending = next.sendNow(s.id, row.id).then(() => null, (error: unknown) => error);
      store.updateSession(s.id, { runtimeRef: "another-thread" });
      release();
      expect(await interrupting).toMatchObject({ code: "conflict" });
      expect(await sending).toMatchObject({ code: "conflict" });
      expect(fakeCalls("turn/interrupt")).toHaveLength(0);
    });

    /** A new Host whose answer to `method` (the first one) is held; `resume` may change thread/resume's answer. */
    const holdingHost = (method: string, resume?: (r: Record<string, unknown>) => Record<string, unknown>) => {
      servers.handles.get("p-ds")!.client.close();
      const cold = new FakeServers(PROFILES);
      cold.fakes = servers.fakes;
      let release!: () => void, reached!: () => void, held = false;
      const barrier = new Promise<void>((resolve) => { release = resolve; });
      const given = new Promise<void>((resolve) => { reached = resolve; });
      const connect = CodexRpcClient.connect.bind(CodexRpcClient);
      vi.spyOn(CodexRpcClient, "connect").mockImplementationOnce(async (options) => {
        const client = await connect(options), request = client.request.bind(client);
        vi.spyOn(client, "request").mockImplementation(((m: string, params: never, requestOptions: never) => {
          const answer = request(m as never, params, requestOptions) as Promise<Record<string, unknown>>;
          if (m === "thread/resume" && resume) return answer.then(resume);
          if (m !== method || held) return answer;
          held = true;
          return answer.then(async (r) => { reached(); await barrier; return r; });
        }) as typeof client.request);
        return client;
      });
      const next = new CodexRuntime({ store, servers: cold, profiles: PROFILES });
      return { next, cold, release, given, restored: () => (next as unknown as { handleFor(id: string): Promise<unknown> }).handleFor("p-ds") };
    };

    it("dispatches a new worker and a restored sibling without waiting for an unrelated cold thread", async () => {
      const start = (text: string) => runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text });
      const first = await start("older");
      await until(idle(first.id));
      const sibling = await start("other");
      await until(idle(sibling.id));
      const lead = store.createTask({ title: "主控", workspaceId: workspace.id, lead: true });
      const worker = store.createTask({ title: "执行", workspaceId: workspace.id, managerTaskId: lead.id });
      const { next, cold, release, given, restored } = holdingHost("thread/resume");
      const all = restored();
      await given;
      const waiting = next.sendMessage(first.id, "after restore");
      const independent = Promise.all([
        next.choices("p-ds"),
        next.startSession({ taskId: worker.id, topicId: null, profileId: "p-ds", workspace, text: "new dispatch" }),
        next.sendMessage(sibling.id, "sibling dispatch"),
      ]);
      try {
        await until(() => !!store.listSessions({ taskId: worker.id })[0] && lastAgent(sibling.id)?.markdown === "FAKE: sibling dispatch", "independent dispatch", 2000);
        const [choices, fresh] = await independent;
        expect(choices.models.length).toBeGreaterThan(0);
        await until(idle(fresh.id));
        expect(lastAgent(fresh.id)?.markdown).toContain("new dispatch");
        expect(lastAgent(first.id)?.markdown).toBe("FAKE: older");
        expect(next.checkpoint(cold.handles)).toBeUndefined();
        expect(fakeCalls("thread/resume").map(c => c.params)).toEqual([
          expect.objectContaining({ threadId: first.runtimeRef, excludeTurns: true }),
          expect.objectContaining({ threadId: sibling.runtimeRef, excludeTurns: true }),
        ]);
      } finally {
        release();
        await Promise.all([all, waiting, independent]);
      }
      await until(idle(first.id));
      expect(next.checkpoint(cold.handles)).toBeDefined();
      expect(lastAgent(first.id)?.markdown).toBe("FAKE: after restore");
      expect(fakeCalls("turn/start")).toHaveLength(5);
    });

    it("keeps unloaded idle histories cold during channel startup, coalesces access and still reconnects live threads", async () => {
      const rows = await Promise.all(Array.from({ length: 8 }, (_, i) =>
        runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: "history-" + i })));
      await until(() => rows.every(row => idle(row.id)()));
      const loaded = rows[0]!, active = rows[1]!, demand = rows[2]!, other = rows[3]!;
      store.updateSession(active.id, { status: "running" });
      const { next, cold } = coldHost();
      const connect = CodexRpcClient.connect.bind(CodexRpcClient);
      const cursors: unknown[] = [];
      vi.spyOn(CodexRpcClient, "connect").mockImplementationOnce(async options => {
        const client = await connect(options), request = client.request.bind(client);
        vi.spyOn(client, "request").mockImplementation(((method: string, params: never, options: never) => {
          if (method === "thread/loaded/list") {
            const page = (params as { cursor?: string }).cursor;
            cursors.push(page);
            return Promise.resolve(page ? { data: [loaded.runtimeRef], nextCursor: null } : { data: ["outside"], nextCursor: "more" });
          }
          return request(method as never, params, options);
        }) as typeof client.request);
        return client;
      });
      const resumed = () => fakeCalls("thread/resume").map(c => (c.params as { threadId: string }).threadId);
      await (next as unknown as { handleFor(id: string): Promise<unknown> }).handleFor("p-ds");
      expect(resumed().sort()).toEqual([loaded.runtimeRef, active.runtimeRef].sort());
      expect(cursors).toHaveLength(2);
      expect(next.checkpoint(cold.handles)).toBeDefined();
      await Promise.all([next.getGoal(demand.id), next.getGoal(demand.id)]);
      expect(resumed().filter(id => id === demand.runtimeRef)).toHaveLength(1);
      await next.sendMessage(other.id, "resume the selected thread");
      await until(() => lastAgent(other.id)?.markdown === "FAKE: resume the selected thread" && idle(other.id)());
      expect(resumed().filter(id => id === other.runtimeRef)).toHaveLength(1);
      expect(resumed()).toHaveLength(4);
      await until(() => !!next.checkpoint(cold.handles), "the final turn and goal update settled before handover");
      const snapshot = next.checkpoint(cold.handles)!;
      expect(snapshot).toBeDefined();
      await next.detachObservers();
      const kept = new CodexRuntime({ store, servers: cold, profiles: PROFILES, kept: { snapshot, handles: cold.handles } });
      try {
        expect(resumed()).toHaveLength(4);
        await kept.getGoal(loaded.id);
        expect(resumed()).toHaveLength(4);
        const afterHandover = rows[4]!;
        await kept.sendMessage(afterHandover.id, "after handover");
        await until(() => lastAgent(afterHandover.id)?.markdown === "FAKE: after handover" && idle(afterHandover.id)());
        expect(resumed().slice(4)).toEqual([afterHandover.runtimeRef]);
      } finally { await kept.detachObservers(); }
    });

    it.each(["unavailable", "repeated cursor", "missing data"])("falls back to reattachment when thread inventory is %s", async failure => {
      const row = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: "before restart" });
      await until(idle(row.id));
      const { next } = coldHost();
      const connect = CodexRpcClient.connect.bind(CodexRpcClient);
      let pages = 0;
      vi.spyOn(CodexRpcClient, "connect").mockImplementationOnce(async options => {
        const client = await connect(options), request = client.request.bind(client);
        vi.spyOn(client, "request").mockImplementation(((method: string, params: never, opts: never) => {
          if (method !== "thread/loaded/list") return request(method as never, params, opts);
          pages++;
          if (failure === "unavailable") return Promise.reject(new Error("unknown method"));
          return Promise.resolve(failure === "missing data" ? {} : { data: [], nextCursor: "same" });
        }) as typeof client.request);
        return client;
      });
      await (next as unknown as { handleFor(id: string): Promise<unknown> }).handleFor("p-ds");
      expect(pages).toBe(failure === "repeated cursor" ? 2 : 1);
      expect(fakeCalls("thread/resume").at(-1)?.params).toMatchObject({ threadId: row.runtimeRef });
      await next.detachObservers();
    });

    it("restores an explicitly opened session in the next free slot ahead of idle history", async () => {
      const rows = await Promise.all(Array.from({ length: 12 }, (_, i) =>
        runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: "stored-" + i })));
      await until(() => rows.every(row => idle(row.id)()));
      const selected = store.listSessions({ taskId }).at(-1)!;
      const { next, release, given, restored } = holdingHost("thread/resume");
      const goal = next.getGoal(selected.id), duplicate = next.getGoal(selected.id), all = restored();
      try { await given; } finally { release(); }
      await Promise.all([goal, duplicate, all]);
      const calls = fakeCalls("thread/resume");
      expect(calls).toHaveLength(rows.length);
      expect(calls[4]?.params).toMatchObject({ threadId: selected.runtimeRef, excludeTurns: true });
      expect(new Set(calls.map(c => (c.params as { threadId: string }).threadId)).size).toBe(rows.length);
    });

    it("gives the Host an event loop turn between cold checkout validations", async () => {
      const rows = await Promise.all(Array.from({ length: 6 }, (_, i) =>
        runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: "saved-" + i })));
      await until(() => rows.every(row => idle(row.id)()));
      const { next, cold } = coldHost();
      const checked: string[] = [];
      let outstanding = 0, peak = 0;
      next.setExecutionValidation(id => {
        checked.push(id);
        peak = Math.max(peak, ++outstanding);
        setImmediate(() => { outstanding--; });
      });
      await cold.ensure("p-ds");
      await until(() => checked.length === rows.length);
      await next.detachObservers();
      expect(checked.sort()).toEqual(rows.map(row => row.id).sort());
      expect(peak).toBe(1);
    });

    it("writes nothing to a session switched to another channel while its goal was read after the resume", async () => {
      const s = await startBusy();
      store.updateSession(s.id, { status: "idle" });
      const { next, release, given, restored } = holdingHost("thread/goal/get");
      const restoring = restored();
      await given;
      store.updateSession(s.id, { profileId: "p-default", runtimeRef: null });
      release();
      await restoring;
      expect(session(s.id).status).toBe("idle");
      expect(next.steerable(s.id)).toBe(false);
      expect(items(s.id).some((i) => i.type === "notice")).toBe(false);
    });

    it.each([
      ["a goal-less reply", (r: Record<string, unknown>) => ({ ...r, goal: null }), undefined],
      ["an old CLI without goals (-32601)", undefined, new RpcError("thread/goal/get", -32601, "method not found")],
    ])("keeps the goal of the session switched to another thread when %s arrives late", async (_name, reply, failure) => {
      const s = await startBusy();
      store.updateSession(s.id, { status: "idle" });
      const goal = { threadId: "another-thread", objective: "keep going", status: "paused" as const, tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1 };
      servers.handles.get("p-ds")!.client.close();
      const cold = new FakeServers(PROFILES);
      cold.fakes = servers.fakes;
      let release!: () => void, reached!: () => void;
      const barrier = new Promise<void>((resolve) => { release = resolve; });
      const given = new Promise<void>((resolve) => { reached = resolve; });
      const connect = CodexRpcClient.connect.bind(CodexRpcClient);
      vi.spyOn(CodexRpcClient, "connect").mockImplementationOnce(async (options) => {
        const client = await connect(options), request = client.request.bind(client);
        vi.spyOn(client, "request").mockImplementation(((m: string, params: never, requestOptions: never) => {
          if (m !== "thread/goal/get") return request(m as never, params, requestOptions);
          reached();
          return barrier.then(() => { if (failure) throw failure; return reply!({}); });
        }) as typeof client.request);
        return client;
      });
      const next = new CodexRuntime({ store, servers: cold, profiles: PROFILES });
      const published: unknown[] = [];
      next.on("event", (e) => { if (e.type === "session.goal") published.push(e); });
      const restoring = (next as unknown as { handleFor(id: string): Promise<unknown> }).handleFor("p-ds");
      await given;
      store.updateSession(s.id, { runtimeRef: "another-thread", goal });
      release();
      await restoring;
      expect(session(s.id).goal).toEqual(goal);
      expect(published).toEqual([]);
    });

    it("writes nothing to a session archived while the running turn was confirmed again", async () => {
      const s = await startBusy();
      store.updateSession(s.id, { status: "idle" });
      const { next, release, given, restored } = holdingHost("thread/read", noTurns);
      const restoring = restored();
      await given;
      store.archiveSubtree(s.id);
      release();
      await restoring;
      expect(session(s.id).status).toBe("idle");
      expect(next.steerable(s.id)).toBe(false);
      expect(fakeCalls("turn/interrupt")).toHaveLength(0);
    });

    it("writes nothing to a session whose thread was replaced while the running turn was confirmed again", async () => {
      const s = await startBusy();
      store.updateSession(s.id, { status: "idle" });
      const { next, release, given, restored } = holdingHost("thread/read", noTurns);
      const restoring = restored();
      await given;
      store.updateSession(s.id, { runtimeRef: "another-thread" });
      release();
      await restoring;
      expect(session(s.id).status).toBe("idle");
      expect(next.steerable(s.id)).toBe(false);
    });

    it("restores each thread on its own: the idle one starts a turn, the running one is stopped", async () => {
      const busy = await startBusy();
      const quiet = await runtime.startSession({ taskId, topicId: null, profileId: "p-ds", workspace, text: "quiet" });
      await until(idle(quiet.id), "quiet idle");
      const turnId = runningTurn(busy).id;
      const { next } = coldHost();
      await Promise.all([next.interrupt(busy.id, { person: true }), next.sendMessage(quiet.id, "still here", [], { fromPerson: true })]);
      await until(() => lastAgent(quiet.id)?.markdown === "FAKE: still here", "quiet reply");
      expect(fakeCalls("turn/interrupt").map((c) => c.params)).toEqual([{ threadId: busy.runtimeRef, turnId }]);
      expect(fakeCalls("turn/steer")).toHaveLength(0);
    });
  });
});

describe("describeReview", () => {
  it("shows the verdict, risk and target of an automatic review, and its reasons when opened", () => {
    expect(
      describeReview(
        { startedAtMs: 1000, completedAtMs: 3500, review: { status: "approved", riskLevel: "low", rationale: "只读命令" }, action: { type: "command", command: "npm test" } },
        "C:/w",
      ),
    ).toEqual({ name: "auto_review", kind: "review", summary: "已批准 · 低风险 · npm test", input: "npm test", detail: "只读命令", durationMs: 2500, status: "completed" });
    expect(describeReview({ startedAtMs: 0, review: { status: "inProgress", riskLevel: null, rationale: null }, action: { type: "applyPatch", files: ["C:/w/src/a.ts"] } }, "C:/w")).toMatchObject({
      summary: "审查中 · src/a.ts",
      status: "running",
    });
    expect(describeReview({ startedAtMs: 0, completedAtMs: 1, review: { status: "denied", riskLevel: "high", rationale: "会删文件" }, action: { type: "command", command: "rm -rf x" } })).toMatchObject({
      summary: "已拒绝 · 高风险 · rm -rf x",
      status: "declined",
    });
  });
});
