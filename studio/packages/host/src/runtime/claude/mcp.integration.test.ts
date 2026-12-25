import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import type { ModelProfile, SessionItem, Task, Workspace } from "@amo-studio/protocol";
import { MOCK_CLAUDE_MODEL, removeTempDir, startMockAnthropic, type ClaudeMockServer, mockClaudeProvider } from "@amo-studio/testkit";
import { Store } from "../../store/store.js";
import { StaticCredentialReader } from "../credentials.js";
import type { McpLaunch } from "../mcp-launch.js";
import { ClaudeRuntime } from "../../host-runtimes.js";
import { CONTEXT_BINDING_PREFIX } from "../../store/kv-keys.js";
import { HostService } from "../../service.js";
import { amoToolsFor } from "../../mcp/tools.js";
import { setTaskExecutionPermission } from "../../store/task-execution-permission.js";

// MCP 设置 (2026-11-04) against the real Claude Agent SDK and CLI (mock Anthropic API): Studio's servers reach the
// process at start and while it runs (setMcpServers, amo kept), names denied through managedSettings stay out without
// a file written, and a change of the person's own servers waits for a new process.

const PROFILES: ModelProfile[] = [{ id: "claude-mock", label: "Mock Claude", runtime: "claude", provider: "mock", model: MOCK_CLAUDE_MODEL, credentialId: "mock" }];

let root: string;
let claudeHome: string;
let mock: ClaudeMockServer;
let store: Store;
let runtime: ClaudeRuntime;
let service: HostService;
let workspace: Workspace;
let task: Task;
let plan: McpLaunch;
let serverScript: string;
let deliveryToolNames: string[] = [];
let actualDeliveryTask: string | undefined;

const until = async (pred: () => boolean | Promise<boolean>, label: string, timeoutMs = 60_000) => {
  const start = Date.now();
  while (!(await pred())) {
    if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 100));
  }
};
const agentTexts = (sessionId: string) => store.listItems(sessionId).filter((i): i is Extract<SessionItem, { type: "agent" }> => i.type === "agent" && !i.streaming).map((i) => i.markdown);
const status = (sessionId: string) => store.getSession(sessionId)!.status;
const stdio = (tag: string) => ({ type: "stdio" as const, command: process.execPath, args: [serverScript, tag] });

// A minimal MCP server over stdio (newline-delimited JSON-RPC): one tool, `ping`.
const SERVER = `
const tag = process.argv[2] || "x";
let buf = "";
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.id === undefined) continue;
    let result;
    if (m.method === "initialize") result = { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: tag, version: "1" } };
    else if (m.method === "tools/list") result = { tools: [{ name: "ping", description: "ping", inputSchema: { type: "object", properties: {} } }] };
    else if (m.method === "tools/call") result = { content: [{ type: "text", text: "pong-" + tag }] };
    else { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "no" } }) + "\\n"); continue; }
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n");
  }
});
`;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-claude-mcp-"));
  claudeHome = join(root, "claude-home");
  mkdirSync(claudeHome, { recursive: true });
  serverScript = join(root, "mcp-server.cjs");
  writeFileSync(serverScript, SERVER);
  // The config dir's own user-level servers, as a person's ~/.claude.json would have them.
  writeFileSync(join(claudeHome, ".claude.json"), JSON.stringify({ mcpServers: { "own-a": stdio("own-a"), "own-b": stdio("own-b") } }));
  const wsDir = join(root, "workspace");
  mkdirSync(wsDir, { recursive: true });
  mock = await startMockAnthropic();
  store = new Store(join(root, "studio.db"));
  plan = { explicit: { studio1: stdio("studio1") }, deny: [], enableJson: [], strict: true };
  runtime = new ClaudeRuntime({
    store,
    profiles: PROFILES,
    providers: { mock: mockClaudeProvider(mock.baseUrl) },
    credentials: new StaticCredentialReader({ mock: "mock-key" }),
    claudeHome,
    mcp: { launch: () => plan },
    mcpTools: (sessionId) => actualDeliveryTask && store.getSession(sessionId)?.taskId === actualDeliveryTask ? amoToolsFor(service, { sessionId }) : [
      { name: "hello", title: "hello", description: "says hello", inputSchema: { who: z.string().optional() }, readOnly: true, autoApprove: true, run: () => ({ content: [{ type: "text", text: "amo-still-here" }] }) },
      ...deliveryToolNames.map((name) => ({ name, title: name, description: name, inputSchema: {}, readOnly: true, autoApprove: true,
        run: () => ({ content: [{ type: "text" as const, text: name }] }) })),
    ],
  });
  workspace = store.addWorkspace({ path: wsDir, name: "ws" });
  task = store.createTask({ title: "mcp", workspaceId: workspace.id });
});

afterAll(async () => {
  await service?.stopWorkflows();
  await runtime?.closeAll();
  store?.close();
  await mock?.close();
  if (root) removeTempDir(root);
});

const names = async (sessionId: string) => Object.fromEntries(((await runtime.mcpStatus(sessionId)) ?? []).map((x) => [x.name, x.status]));

describe("Claude sessions and MCP 设置", () => {
  it("gives Studio's servers at start and while running, keeping amo", async () => {
    const s = await runtime.startSession({ taskId: task.id, topicId: null, profileId: "claude-mock", workspace, text: "one" });
    await until(() => agentTexts(s.id).includes("MOCK: one") && status(s.id) === "idle", "first reply");
    await until(async () => (await names(s.id)).studio1 === "connected", "studio1 connected");
    // strict: the config dir's own servers are not loaded.
    expect(await names(s.id)).not.toHaveProperty("own-a");

    // Added while it runs: there at once; one added that way can go again at once.
    plan = { ...plan, explicit: { studio1: stdio("studio1"), studio2: stdio("studio2"), studio3: stdio("studio3") } };
    expect(await runtime.refreshMcp(s.id)).toBe("now");
    await until(async () => (await names(s.id)).studio3 === "connected", "studio3 connected");
    plan = { ...plan, explicit: { studio1: stdio("studio1"), studio2: stdio("studio2") } };
    expect(await runtime.refreshMcp(s.id)).toBe("now");
    await until(async () => !("studio3" in (await names(s.id))), "studio3 gone");
    expect(await names(s.id)).toMatchObject({ studio1: "connected", studio2: "connected" });
    // The AMO server is still there and answers.
    await runtime.sendMessage(s.id, "[[mcp: hello]]");
    await until(() => agentTexts(s.id).some((t) => t.includes("MOCK-MCP: amo-still-here")) && status(s.id) === "idle", "amo tool");
    // One given at the start cannot be taken from a running process: a new one, on the next message.
    plan = { ...plan, explicit: { studio2: stdio("studio2") } };
    expect(await runtime.refreshMcp(s.id)).toBe("next-message");
    await runtime.sendMessage(s.id, "four");
    await until(() => agentTexts(s.id).includes("MOCK: four") && status(s.id) === "idle", "after restart");
    await until(async () => (await names(s.id)).studio2 === "connected", "studio2 after restart");
    expect(await names(s.id)).not.toHaveProperty("studio1");
    await runtime.closeAll();
  }, 180_000);

  it("loads the config dir's own servers when not strict, minus the denied ones; a change of those waits for a new process", async () => {
    plan = { explicit: {}, deny: ["own-b"], enableJson: [], strict: false };
    const s = await runtime.startSession({ taskId: task.id, topicId: null, profileId: "claude-mock", workspace, text: "two" });
    await until(() => agentTexts(s.id).includes("MOCK: two") && status(s.id) === "idle", "reply");
    await until(async () => (await names(s.id))["own-a"] === "connected", "own-a connected");
    const now = await names(s.id);
    expect(now["own-b"] === undefined || now["own-b"] === "disabled" || now["own-b"] === "failed").toBe(true);
    expect(now["own-b"]).not.toBe("connected");

    // Denying another of the person's needs a new process: closed now (idle), resumed on the next message.
    plan = { ...plan, deny: ["own-a", "own-b"] };
    expect(await runtime.refreshMcp(s.id)).toBe("next-message");
    expect(await runtime.mcpStatus(s.id)).toBeNull();
    await runtime.sendMessage(s.id, "three");
    await until(() => agentTexts(s.id).includes("MOCK: three") && status(s.id) === "idle", "after restart");
    await new Promise((r) => setTimeout(r, 1500));
    expect((await names(s.id))["own-a"]).not.toBe("connected");
    // The same conversation went on.
    expect(JSON.stringify(mock.requests.at(-1)!.body.messages)).toContain("MOCK: two");
  }, 180_000);

  it("checks the live SDK catalog before a managed turn and resumes the original session once tools return", async () => {
    plan = { explicit: {}, deny: [], enableJson: [], strict: true };
    const manager = store.createTask({ title: "主控", lead: true, workspaceId: workspace.id });
    const worker = store.createTask({ title: "执行", managerTaskId: manager.id, workspaceId: workspace.id });
    store.setKv(CONTEXT_BINDING_PREFIX + worker.id, JSON.stringify({ version: 1 }));
    const s = await runtime.startSession({ taskId: worker.id, topicId: null, profileId: "claude-mock", workspace });
    const before = mock.requests.length;
    try {
      deliveryToolNames = ["task_get", "task_submit_result", "context_adopt"];
      await expect(runtime.sendMessage(s.id, "缺少共同需求工具")).rejects.toThrow(/缺少必需工具：context_get/);
      expect(mock.requests).toHaveLength(before);

      deliveryToolNames.push("context_get");
      await runtime.sendMessage(s.id, "[[mcp: context_get]]");
      await until(() => agentTexts(s.id).some((reply) => reply.includes("MOCK-MCP: context_get")) && status(s.id) === "idle", "recovered tool call");
      expect(store.listSessions({ taskId: worker.id }).map((entry) => entry.id)).toEqual([s.id]);
    } finally {
      deliveryToolNames = [];
      store.deleteKv(CONTEXT_BINDING_PREFIX + worker.id);
    }
  }, 60_000);

  it("delivers a system-created local lead's first instruction once after Claude becomes ready", async () => {
    service ??= new HostService(store, runtime, PROFILES);
    plan = { explicit: { unrelated: stdio("unrelated") }, deny: [], enableJson: [], strict: false };
    const topic = service.topics.createTopic({ title: "机器人接力协作" });
    const text = "系统按要求建卡，等待下级交付，不重复派工。";
    const lead = await service.tasks.createTask({ title: "只读协作主控", lead: true, leadMode: "local", leadWorktree: false,
      topicId: topic.id, workspaceId: workspace.id, firstSession: { profileId: "claude-mock", text } });
    const id = lead.session!.id;
    await until(() => status(id) === "idle", "cold lead first reply", 20_000);
    const items = store.listItems(id);
    expect(items.filter(i => i.type === "user" && i.delivery === "unsent")).toEqual([]);
    const messages = items.filter(i => i.type === "user");
    expect(messages).toMatchObject([{ text: expect.stringContaining(text) }]);
    expect(messages[0]).not.toMatchObject({ fromPerson: true });
    expect(items.filter(i => i.type === "turn")).toMatchObject([{ state: "completed" }]);
    expect(agentTexts(id)).toHaveLength(1);
    expect(store.getSession(id)?.options.permission).toBe("plan");
    expect(await names(id)).toEqual({ amo: "connected" });
    expect(await service.mcp.session(id)).toMatchObject({ amoOnly: true, amoStatus: { status: "connected" }, entries: [] });
    const request = mock.requests.find(r => r.tools.length && r.lastUserText.includes(text));
    expect(request?.tools).toContain("Read");
    for (const name of ["Write", "Edit", "Bash", "PowerShell", "Agent", "EnterPlanMode", "ExitPlanMode"]) expect(request!.tools).not.toContain(name);
    expect(store.listSessions({ taskId: lead.task.id })).toHaveLength(1);
  }, 45_000);

  it("lets a local Claude lead review an actual managed delivery without a duplicate SDK approval", async () => {
    service ??= new HostService(store, runtime, PROFILES);
    plan = { explicit: {}, deny: [], enableJson: [], strict: true };
    const topic = service.topics.createTopic({ title: "只读主控验收" });
    const lead = store.createTask({ title: "主控", lead: true, leadMode: "local", topicId: topic.id, workspaceId: workspace.id });
    const worker = store.createTask({ title: "执行", managerTaskId: lead.id, topicId: topic.id, workspaceId: workspace.id });
    const owner = store.createSession({ taskId: worker.id, topicId: null, kind: "main", parentId: null, workspaceId: workspace.id, title: "执行",
      runtime: "claude", profileId: "claude-mock", status: "idle", runtimeRef: null, writer: "workbench" });
    actualDeliveryTask = lead.id;
    try {
      const session = await runtime.startSession({ taskId: lead.id, topicId: null, profileId: "claude-mock", workspace, options: { permission: "plan" } });
      const submitted = service.orchestration.submit(owner.id, "已核对", "验证通过", { acceptanceChecks: [{ criterion: "核对入口", status: "verified", detail: "入口可用" }] });
      await until(() => agentTexts(session.id).length > 0 && status(session.id) === "idle", "initial submission notification", 16_000);
      await runtime.sendMessage(session.id, `[[mcp: task_review_result {"resultId":"${submitted.id}","accept":true,"review":"逐项核对通过"}]]`);
      await until(() => ["idle", "awaiting-approval"].includes(status(session.id)), "review turn or permission card");
      expect(store.listItems(session.id).filter(item => item.type === "approval")).toEqual([]);
      expect(service.orchestration.results(worker.id), agentTexts(session.id).at(-1)).toMatchObject([{ id: submitted.id, reviewedBy: "manager", state: "accepted" }]);
      expect(store.getSession(session.id)?.options.permission).toBe("plan");
      expect(service.orchestration.results(lead.id)).toHaveLength(0);
    } finally { actualDeliveryTask = undefined; }
  }, 60_000);

  it("routes a plan-mode worker's local question to its lead once, without an extra permission card", async () => {
    service ??= new HostService(store, runtime, PROFILES);
    plan = { explicit: {}, deny: [], enableJson: [], strict: true };
    const lead = store.createTask({ title: "问题主控", lead: true, workspaceId: workspace.id });
    const worker = store.createTask({ title: "复核", managerTaskId: lead.id, workspaceId: workspace.id });
    setTaskExecutionPermission(store, worker.id, "read-only");
    actualDeliveryTask = worker.id;
    try {
      const session = await runtime.startSession({ taskId: worker.id, topicId: null, profileId: "claude-mock", workspace, options: { permission: "plan" } });
      await runtime.sendMessage(session.id, '[[mcp: decision_request {"question":"请确定复测范围","options":["模块","全量"]}]]');
      await until(() => ["idle", "awaiting-approval"].includes(status(session.id)), "question turn or permission card");
      expect(store.listItems(session.id).filter(item => item.type === "approval")).toEqual([]);
      expect(store.listDecisions({ state: "open" }).filter(row => row.sessionId === session.id)).toMatchObject([
        { question: "请确定复测范围", audience: "local", routedToTaskId: lead.id, state: "open", answer: null },
      ]);
      expect(store.getSession(session.id)?.options.permission).toBe("plan");
    } finally { actualDeliveryTask = undefined; }
  }, 60_000);

  it("submits a read-only managed review to its lead through the Claude SDK without an approval prompt", async () => {
    service ??= new HostService(store, runtime, PROFILES);
    const lead = store.createTask({ title: "只读评审主控", lead: true, workspaceId: workspace.id });
    const worker = store.createTask({ title: "只读评审", managerTaskId: lead.id, workspaceId: workspace.id });
    setTaskExecutionPermission(store, worker.id, "read-only");
    actualDeliveryTask = worker.id;
    try {
      const session = await runtime.startSession({ taskId: worker.id, topicId: null, profileId: "claude-mock", workspace, options: { permission: "plan" } });
      await runtime.sendMessage(session.id, '[[mcp: task_submit_result {"summary":"完成源码评审","verification":"核对源码入口","acceptanceChecks":[{"criterion":"评审入口","status":"verified","detail":"已核对源码"}]}]]');
      await until(() => ["idle", "awaiting-approval"].includes(status(session.id)), "submission turn or approval");
      expect(store.listItems(session.id).filter((item) => item.type === "approval")).toEqual([]);
      expect(service.orchestration.results(worker.id)).toMatchObject([{ sessionId: session.id, managerTaskId: lead.id, state: "submitted" }]);
      expect(store.getSession(session.id)?.options.permission).toBe("plan");
    } finally {
      actualDeliveryTask = undefined;
    }
  }, 60_000);
});
