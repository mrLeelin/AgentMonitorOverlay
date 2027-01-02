import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ModelProfile, SessionItem, Workspace } from "@amo-studio/protocol";
import { DEMO_FILE, DEMO_FILE_TEXT, TINY_PNG_BASE64, defaultScript, mockCodexProvider, removeTempDir, startMockModel, type MockModelServer } from "@amo-studio/testkit";
import { readExecutionPlan } from "@amo-studio/protocol";
import { relayExecutionStamp } from "../../store/execution-policy.js";
import { Store } from "../../store/store.js";
import { writeAutoCompactProfiles } from "../compact.js";
import { StaticCredentialReader } from "../credentials.js";
import { CodexRuntime } from "../../host-runtimes.js";
import { CodexServerManager } from "./server-manager.js";

// Integration: Store + CodexServerManager + CodexRuntime against the real `codex app-server` (npm CLI) and the mock
// model. Covers start, approval, fork, archive, server crash and a Host restart. No model budget.

const PROFILES: ModelProfile[] = [
  { id: "codex-mock", label: "Mock", runtime: "codex", provider: "amo-mock", model: "mock-model", credentialId: "mock" },
];
const root = mkdtempSync(join(tmpdir(), "amo-studio-test-runtime-"));
const dataDir = join(root, "data");
const dbPath = join(dataDir, "studio.db");
const wsDir = join(root, "workspace");
const standard = { permission: "workspace-write", executionMode: "standard" } as const;
const readOnly = { permission: "read-only", executionMode: "read-only" } as const;
const commandCheck = "cmd /c echo studio-approval";
const envCheck = "cmd /c echo K=%AMO_MOCK_API_KEY% M=%AMO_STUDIO_MCP_TOKEN% E=%PATHEXT%";
mkdirSync(join(root, "codex-home"), { recursive: true });
mkdirSync(wsDir, { recursive: true });

let mock: MockModelServer;

interface Host {
  store: Store;
  manager: CodexServerManager;
  runtime: CodexRuntime;
}
const hosts: Host[] = [];

function startHost(): Host {
  const store = new Store(dbPath);
  const provider = mockCodexProvider(mock.baseUrl);
  const catalog = JSON.parse(readFileSync(provider.catalog, "utf8"));
  Object.assign(catalog.models[0], { context_window: 272_000, max_context_window: 872_000 });
  provider.catalog = join(root, "compact.models.json");
  writeFileSync(provider.catalog, JSON.stringify(catalog));
  const manager = new CodexServerManager({
    dataDir,
    profiles: PROFILES,
    credentials: new StaticCredentialReader({ mock: "mock-key" }),
    cwd: root,
    env: { CODEX_HOME: join(root, "codex-home"), AMO_STUDIO_MCP_TOKEN: "mcp-token-in-server-env" },
    providers: { "amo-mock": provider },
    portRange: [47930, 47939],
    backoffMs: { first: 200, max: 1000 },
  });
  const runtime = new CodexRuntime({ store, servers: manager, profiles: PROFILES });
  const host = { store, manager, runtime };
  hosts.push(host);
  return host;
}

const until = async (pred: () => boolean, label: string, timeoutMs = 30_000) => {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 25));
  }
};

beforeAll(async () => {
  vi.stubEnv("CODEX_HOME", join(root, "codex-home"));
  mock = await startMockModel({ script(req) {
    // Standard mode asks only on an explicit request. Keep the lead's write inside its read-only sandbox.
    if (req.lastUserText === `[[shell: ${commandCheck}]]` || req.lastUserText === `[[shell: ${envCheck}]]`) {
      const reply = defaultScript(req);
      if (reply.kind !== "function_call") return reply;
      return { ...reply, arguments: { ...reply.arguments, sandbox_permissions: "require_escalated", justification: "Run this isolated approval test command" } };
    }
    if (req.lastUserText !== "native checklist") return defaultScript(req);
    const updates = req.toolOutputsSinceUser;
    if (!req.tools.includes("update_plan") || updates >= 2) return { kind: "text", text: "checklist reply" };
    return { kind: "function_call", name: "update_plan", arguments: { plan: [
      { step: "Inspect", status: "completed" }, { step: "Verify", status: updates ? "completed" : "in_progress" },
    ] } };
  } });
});

afterAll(async () => {
  vi.unstubAllEnvs();
  for (const h of hosts) {
    await h.manager.stopAll();
    h.store.close();
  }
  await mock.close();
  removeTempDir(root);
});

describe("Codex runtime against the real app-server", () => {
  let host: Host;
  let workspace: Workspace;
  let taskId: string;
  let mainId: string;

  const items = (id: string) => host.store.listItems(id);
  const lastAgent = (id: string) => items(id).filter((i): i is Extract<SessionItem, { type: "agent" }> => i.type === "agent").at(-1);
  const status = (id: string) => host.store.getSession(id)!.status;
  const settled = (id: string) => () => status(id) === "idle" && !items(id).some((i) => i.type === "agent" && i.streaming);
  const standardReceipt = () => ({ mode: "standard", sandbox: "readOnly", approval: "on-request", reviewer: "user", purpose: "work", revision: relayExecutionStamp(host.store, taskId), verified: true });

  it("runs a lead in the real read-only sandbox and denies a project write without asking", async () => {
    const own = startHost();
    try {
      const leadDir = join(root, "lead-workspace");
      mkdirSync(leadDir, { recursive: true });
      const ws = own.store.addWorkspace({ path: leadDir, name: "lead" });
      const task = own.store.createTask({ title: "lead", workspaceId: ws.id, lead: true });
      const s = await own.runtime.startSession({ taskId: task.id, topicId: null, profileId: "codex-mock", workspace: ws, options: { permission: "full-auto" }, text: "[[shell: cmd /c echo forbidden > lead-write.txt]]" });
      await until(() => own.store.listItems(s.id).some((i) => i.type === "agent" && !i.streaming) && own.store.getSession(s.id)?.status === "idle", "lead sandbox reply");
      expect(own.store.listItems(s.id).find(i => i.type === "tool")).toMatchObject({ name: "shell", input: expect.stringContaining("lead-write.txt"), status: "failed" });
      expect(existsSync(join(leadDir, "lead-write.txt"))).toBe(false);
      expect(own.store.listItems(s.id).some((i) => i.type === "approval")).toBe(false);
      expect(own.store.getSession(s.id)?.options.permission).toBe("read-only");
      expect(own.store.listItems(s.id).find(i => i.type === "turn")?.request?.execution).toEqual({
        mode: "read-only", sandbox: "readOnly", approval: "never", reviewer: "user", purpose: "work", revision: relayExecutionStamp(own.store, task.id), verified: true,
      });
    } finally {
      // The following crash test needs a manager that owns its child, rather than adopting this test's server.
      await own.manager.stopAll();
      own.store.close();
      hosts.splice(hosts.indexOf(own), 1);
    }
  }, 60_000);

  it("starts a session and gets the streamed reply", async () => {
    host = startHost();
    workspace = host.store.addWorkspace({ path: wsDir, name: "workspace" });
    taskId = host.store.createTask({ title: "integration", workspaceId: workspace.id }).id;
    writeAutoCompactProfiles(host.store, ["codex-mock"], { "codex-mock": 450_000 });
    const s = await host.runtime.startSession({ taskId, topicId: null, profileId: "codex-mock", workspace, options: standard, text: "hello" });
    mainId = s.id;
    // A new session is idle before its first turn starts, so wait for the reply itself.
    await until(() => lastAgent(mainId)?.markdown === "MOCK: hello" && settled(mainId)(), "first reply");
    expect(items(mainId).map((i) => i.type)).toEqual(["turn", "user", "agent"]);
    // The turn item ties the items together and records how the turn went and what it used.
    const turn = items(mainId)[0] as Extract<SessionItem, { type: "turn" }>;
    expect(turn).toMatchObject({ state: "completed", usage: { input: expect.any(Number), output: expect.any(Number) } });
    expect(turn.usage?.contextWindow).toBe(475_000);
    expect(turn.endedAt).toBeTruthy();
    expect(turn.request?.execution).toEqual(standardReceipt());
    expect(items(mainId).every((i) => i.raw?.turnId === turn.turnId)).toBe(true);
  }, 60_000);

  it("offers update_plan and delivers two native updates as one checklist", async () => {
    const task = host.store.createTask({ title: "plan", workspaceId: workspace.id });
    const s = await host.runtime.startSession({ taskId: task.id, topicId: null, profileId: "codex-mock", workspace, options: readOnly, text: "native checklist" });
    await until(() => lastAgent(s.id)?.markdown === "checklist reply" && settled(s.id)(), "checklist reply");
    const plans = items(s.id).map(readExecutionPlan).filter(Boolean);
    expect(plans).toMatchObject([{ completed: 2, steps: [{ title: "Inspect" }, { title: "Verify" }] }]);
  }, 60_000);

  it("sends a pasted image to the model and shows it on the person's message", async () => {
    const id = "att-00000000-0000-4000-8000-000000000001";
    const path = join(dataDir, "attachments", `${id}.png`);
    mkdirSync(join(dataDir, "attachments"), { recursive: true });
    writeFileSync(path, Buffer.from(TINY_PNG_BASE64, "base64"));
    await host.runtime.sendMessage(mainId, "what is this", [{ id, name: "dot.png", mime: "image/png", size: 68, path, createdAt: "" }]);
    await until(() => lastAgent(mainId)?.markdown === "MOCK: what is this [images: 1]" && settled(mainId)(), "reply about the image");
    expect(items(mainId).filter((i) => i.type === "user").at(-1)).toMatchObject({ text: "what is this", images: [{ id, path }] });
    // Codex read the file itself and sent it to the model inline.
    expect(JSON.stringify(mock.requests.at(-1)!.body)).toContain("data:image/png;base64,");
  }, 60_000);

  async function approveCommand(command: string) {
    const before = items(mainId).length;
    await host.runtime.sendMessage(mainId, `[[shell: ${command}]]`);
    await until(() => status(mainId) === "awaiting-approval", "approval");
    const added = items(mainId).slice(before);
    const turn = added.find(i => i.type === "turn")!;
    expect(turn.request?.execution).toEqual(standardReceipt());
    const approval = added.find(i => i.type === "approval")!;
    expect(approval).toMatchObject({ kind: "command", state: "pending", summary: expect.stringContaining(command), raw: { turnId: turn.turnId, itemId: expect.any(String) } });
    await host.runtime.respondApproval(mainId, approval.approvalId, "accept");
    await until(settled(mainId), "after approval");
    expect(host.store.getItem(approval.id)).toMatchObject({ state: "accepted", approvalId: approval.approvalId });
    const tool = items(mainId).slice(before).find(i => i.type === "tool")!;
    expect(tool).toMatchObject({ name: "shell", status: "completed", exitCode: 0, raw: { turnId: turn.turnId, itemId: approval.raw!.itemId } });
    return tool;
  }

  it("routes a command approval and records the tool result", async () => {
    const tool = await approveCommand(commandCheck);
    expect(tool.detail).toContain("studio-approval");
    expect(lastAgent(mainId)!.markdown).toBe("MOCK-DONE");
  }, 60_000);

  it("keeps the provider key and the MCP token out of the agent's commands", async () => {
    // Only the variables in question: a full listing would be cut to its last 4000 characters.
    const tool = await approveCommand(envCheck);
    expect(tool.detail).toMatch(/E=\.COM/i); // the command really ran and expanded variables
    expect(tool.detail).not.toContain("mock-key");
    expect(tool.detail).not.toContain("mcp-token-in-server-env");
  }, 60_000);

  it("shows a working turn: thinking, reading, editing, running a check, answering", async () => {
    // Standard approves single commands only. The native apply_patch demo needs its own writable sandbox.
    const dir = join(root, "demo-workspace");
    mkdirSync(dir);
    writeFileSync(join(dir, DEMO_FILE), DEMO_FILE_TEXT);
    const demo = host.store.addWorkspace({ path: dir, name: "demo" });
    const task = host.store.createTask({ title: "demo", workspaceId: demo.id });
    const s = await host.runtime.startSession({ taskId: task.id, topicId: null, profileId: "codex-mock", workspace: demo,
      options: { permission: "workspace-write", executionMode: "limited" }, text: "[[demo]] 给导入器加上重试" });
    await until(() => items(s.id).some(i => i.type === "turn" && i.state === "completed") && settled(s.id)(), "demo turn", 60_000);
    const added = items(s.id);
    expect(added.find(i => i.type === "turn")?.request?.execution).toEqual({
      mode: "limited", sandbox: "workspaceWrite", approval: "never", reviewer: "user", purpose: "work", revision: relayExecutionStamp(host.store, task.id), verified: true,
    });
    expect(added.some(i => i.type === "approval")).toBe(false);
    const thinking = added.filter((i): i is Extract<SessionItem, { type: "reasoning" }> => i.type === "reasoning");
    expect(thinking.length).toBeGreaterThan(0);
    expect(thinking[0]!.text).toContain("importer.py");
    expect(thinking.every((t) => !t.streaming && typeof t.durationMs === "number")).toBe(true);
    const tools = added.filter((i): i is Extract<SessionItem, { type: "tool" }> => i.type === "tool");
    expect(tools.find((t) => t.kind === "read")).toMatchObject({ summary: DEMO_FILE, status: "completed" });
    const edit = tools.find((t) => t.kind === "edit")!;
    expect(edit.status).toBe("completed");
    expect(edit.files?.[0]).toMatchObject({ path: DEMO_FILE, change: "update" });
    expect(edit.files![0]!.added).toBeGreaterThan(5);
    expect(readFileSync(join(dir, DEMO_FILE), "utf8")).toContain("def fetch(url, retries=3, backoff=0.5):");
    expect(tools.find((t) => t.kind === "command")).toMatchObject({ exitCode: 0, status: "completed" });
    expect(lastAgent(s.id)!.markdown).toContain("| `retries` | 3 |");
  }, 90_000);

  it("lists the profile's models with their efforts, and switches effort and permissions per session", async () => {
    const choices = await host.runtime.choices("codex-mock");
    const mockModel = choices.models.find((m) => m.id === "mock-model")!;
    expect(mockModel.efforts).toEqual(expect.arrayContaining(["low", "high", "max"]));
    expect(choices.permissions.map((p) => p.id)).toEqual(["ask", "auto-review", "on-request", "full-auto", "workspace-write", "read-only"]);

    await host.runtime.setOptions(mainId, { ...readOnly, model: "mock-model", effort: "max" });
    expect(host.store.getSession(mainId)!.options).toEqual({ ...readOnly, model: "mock-model", effort: "max" });
    const before = mock.requests.length;
    await host.runtime.sendMessage(mainId, "effort check");
    await until(() => lastAgent(mainId)?.markdown === "MOCK: effort check" && settled(mainId)(), "reply");
    const body = mock.requests[before]!.body as { model?: string; reasoning?: { effort?: string } };
    expect(body.model).toBe("mock-model");
    expect(body.reasoning?.effort).toBe("max");
    expect(items(mainId).filter(i => i.type === "turn").at(-1)?.request?.execution).toEqual({ ...standardReceipt(), mode: "read-only", approval: "never" });

    await host.runtime.setOptions(mainId, { ...standard, effort: "low" });
    const next = mock.requests.length;
    await host.runtime.sendMessage(mainId, "effort low");
    await until(() => lastAgent(mainId)?.markdown === "MOCK: effort low" && settled(mainId)(), "reply");
    expect((mock.requests[next]!.body as { reasoning?: { effort?: string } }).reasoning?.effort).toBe("low");
    expect(items(mainId).filter(i => i.type === "turn").at(-1)?.request?.execution).toEqual(standardReceipt());
  }, 60_000);

  it("forks on the same provider and keeps context", async () => {
    const fork = await host.runtime.fork(mainId);
    expect(fork).toMatchObject({ kind: "fork", parentId: mainId });
    expect(host.store.listSessions({ taskId }).filter((s) => s.kind === "fork")).toHaveLength(1);
    await host.runtime.sendMessage(fork.id, "in the fork");
    await until(() => lastAgent(fork.id)?.markdown === "MOCK: in the fork" && settled(fork.id)(), "fork reply");
    expect(items(fork.id).filter(i => i.type === "turn").at(-1)?.usage?.contextWindow).toBe(475_000);
    expect(items(fork.id).some((i) => i.type === "notice")).toBe(false);
  }, 60_000);

  it("forks through a historical reply and persists the new working directory", async () => {
    const task = host.store.createTask({ title: "historical fork", workspaceId: workspace.id });
    const source = await host.runtime.startSession({ taskId: task.id, topicId: null, profileId: "codex-mock", workspace, options: readOnly, text: "before fork" });
    await until(() => lastAgent(source.id)?.markdown === "MOCK: before fork" && settled(source.id)(), "first reply");
    const turn = items(source.id).find((i) => i.type === "turn");
    if (!turn) throw new Error("missing source turn");
    await host.runtime.sendMessage(source.id, "after fork point");
    await until(() => lastAgent(source.id)?.markdown === "MOCK: after fork point" && settled(source.id)(), "second reply");
    const physical = join(root, "physical checkout");
    const cwd = join(root, "isolated checkout");
    mkdirSync(physical);
    symlinkSync(physical, cwd, "junction");
    const fork = await host.runtime.fork(source.id, undefined, { lastTurnId: turn.turnId, cwd });
    expect(host.store.getSession(fork.id)).toMatchObject({ parentId: source.id, cwd, workspaceId: workspace.id });
    const { client } = await host.manager.ensure(source.profileId);
    const history = await client.request("thread/turns/list", { threadId: fork.runtimeRef!, sortDirection: "desc", limit: 10 });
    expect(history.data.map((t) => t.id)).toEqual([turn.turnId]);
    await host.runtime.sendMessage(fork.id, "continue in the checkout");
    await until(() => lastAgent(fork.id)?.markdown === "MOCK: continue in the checkout" && settled(fork.id)(), "fork reply");
    expect(lastAgent(source.id)?.markdown).toBe("MOCK: after fork point");
  }, 60_000);

  it("recovers after the app-server crashes", async () => {
    const ready = new Promise((r) => host.manager.once("ready", r));
    host.manager.killForTest("codex-mock");
    await ready;
    // The runtime resubscribes on "ready"; the next turn must work without any manual step.
    await until(() => host.manager.handle("codex-mock") !== null, "handle");
    await new Promise((r) => setTimeout(r, 300));
    await host.runtime.sendMessage(mainId, "after crash");
    await until(() => lastAgent(mainId)?.markdown === "MOCK: after crash" && settled(mainId)(), "reply after crash");
    expect(items(mainId).filter(i => i.type === "turn").at(-1)?.usage?.contextWindow).toBe(475_000);
  }, 90_000);

  it("survives a Host restart: data reloads and the adopted server keeps the thread", async () => {
    host.manager.detachAll();
    host.store.close();
    hosts.splice(hosts.indexOf(host), 1);

    host = startHost();
    expect(host.store.listSessions({ taskId }).map((s) => s.id)).toContain(mainId);
    expect(lastAgent(mainId)!.markdown).toBe("MOCK: after crash");
    await host.manager.ensure("codex-mock");
    await new Promise((r) => setTimeout(r, 300));
    await host.runtime.sendMessage(mainId, "after host restart");
    // item/completed can precede turn/completed. Archiving before the turn is
    // settled races the next test's unarchive and can steer a thread already gone.
    await until(() => lastAgent(mainId)?.markdown === "MOCK: after host restart" && settled(mainId)(), "reply after host restart");
    expect(items(mainId).filter(i => i.type === "turn").at(-1)?.request?.execution).toEqual(standardReceipt());
  }, 90_000);

  it("archives the session with its fork and blocks further writes", async () => {
    const archived = await host.runtime.archive(mainId);
    expect(archived.map((s) => s.kind).sort()).toEqual(["fork", "main"]);
    await expect(host.runtime.sendMessage(mainId, "nope")).rejects.toThrow(/已归档/);
    const restored = await host.runtime.unarchive(mainId);
    expect(restored).toHaveLength(2);
    await host.runtime.sendMessage(mainId, "after unarchive");
    await until(() => lastAgent(mainId)?.markdown === "MOCK: after unarchive", "reply after unarchive");
  }, 90_000);
});
