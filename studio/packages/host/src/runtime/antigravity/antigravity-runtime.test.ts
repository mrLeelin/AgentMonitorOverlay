import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelProfile, SessionItem } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { startHostServer } from "../../http/server.js";
import { McpIdentities } from "../../mcp/identity.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { peerPermission } from "../../features/sessions/service.js";
import { RuntimeRouter } from "../runtime.js";
import { AntigravityRuntime, parseAntigravityModels } from "./antigravity-runtime.js";
import { agyUnavailable, resolveAgyCommand } from "./launch.js";
import { describeAgyTool } from "./transcript.js";

const MOCK_AGENT = fileURLToPath(new URL("../../../../testkit/scripts/mock-agy-acp.mjs", import.meta.url));
const PROFILE: ModelProfile = { id: "antigravity", label: "Antigravity", runtime: "antigravity", provider: null, model: null };

async function waitFor<T>(fn: () => T | null | undefined, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error("timed out waiting for condition");
}

describe("Antigravity CLI locator and parsers", () => {
  const temps: string[] = [];
  afterEach(() => {
    for (const d of temps.splice(0)) removeTempDir(d);
  });

  it("locates agy.exe from PATH or default Windows LOCALAPPDATA path", () => {
    const root = mkdtempSync(join(tmpdir(), "amo-studio-test-agy-loc-"));
    temps.push(root);
    const localAppData = join(root, "local");
    const binDir = join(localAppData, "agy", "bin");
    mkdirSync(binDir, { recursive: true });
    const exe = join(binDir, "agy.exe");
    writeFileSync(exe, "");

    expect(resolveAgyCommand({ PATH: "", LOCALAPPDATA: localAppData }, "win32")).toEqual({ command: exe, args: [] });
    expect(agyUnavailable({ PATH: "", LOCALAPPDATA: join(root, "empty") }, "win32")).toContain("没有找到 Antigravity CLI");
  });

  it("maps per-model effort levels accurately from ACP configOptions + availableModels", () => {
    const models = parseAntigravityModels(
      [
        {
          id: "model",
          category: "model",
          currentValue: "gemini-4-neon",
          options: [
            { value: "gemini-4-neon", name: "Gemini 4 Neon" },
            { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
            { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
          ],
        },
        {
          id: "thought_level",
          category: "thought_level",
          currentValue: "high",
          options: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
            { value: "xhigh", name: "Extra" },
          ],
        },
      ],
      {
        currentModelId: "gemini-4-neon-high",
        availableModels: [
          { modelId: "gemini-4-neon-low" },
          { modelId: "gemini-4-neon-medium" },
          { modelId: "gemini-4-neon-high" },
          { modelId: "gemini-4-neon-xhigh" },
          { modelId: "gemini-4-carbon-low" },
          { modelId: "gemini-4-carbon-medium" },
          { modelId: "gemini-4-carbon-high" },
          { modelId: "gemini-pro-orchestrator-neon" },
        ],
      },
    );
    expect(models).toEqual([
      { id: "gemini-4-neon", label: "Gemini 4 Neon", efforts: ["low", "medium", "high", "xhigh"], isDefault: true, defaultEffort: "high" },
      { id: "gemini-4-carbon", label: "Gemini 4 Carbon", efforts: ["low", "medium", "high"] },
      { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)", efforts: [] },
    ]);
  });

  it("classifies ACP tool calls and diff content blocks", () => {
    const edit = describeAgyTool("edit_file", "edit", { path: "src/a.ts" }, [{ type: "diff", path: "src/a.ts", oldText: "old\n", newText: "new\n" }], undefined);
    expect(edit.kind).toBe("edit");
    expect(edit.files?.[0]?.path).toBe("src/a.ts");
    const cmd = describeAgyTool("run_command", "execute", { command: "git status" }, undefined, undefined);
    expect(cmd.kind).toBe("command");
    expect(cmd.input).toBe("git status");
  });

  it("blocks read-only peer delegation for Antigravity", () => {
    expect(() => peerPermission(null, "antigravity", "read-only", null)).toThrow(/暂不支持只读/);
    expect(() => peerPermission({ runtime: "codex", permission: "read-only" }, "antigravity", null, null)).toThrow(/暂不支持只读/);
    expect(peerPermission({ runtime: "codex", permission: "workspace-write" }, "antigravity", "write", null)).toBe("ask");
  });
});

describe("AntigravityRuntime lifecycle (mock ACP)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  function setup(extraEnv: Record<string, string> = {}) {
    const root = mkdtempSync(join(tmpdir(), "amo-studio-test-agy-rt-"));
    const wsDir = join(root, "ws");
    mkdirSync(wsDir, { recursive: true });
    const store = new Store(join(root, "studio.db"));
    const ws = store.addWorkspace({ name: "proj", path: wsDir });
    const task = store.createTask({ title: "Antigravity 任务", workspaceId: ws.id });
    const runtime = new AntigravityRuntime({
      store,
      profiles: [PROFILE],
      dir: join(root, "antigravity"),
      agent: { command: process.execPath, args: [MOCK_AGENT] },
      env: { ...process.env, ...extraEnv },
      cwd: wsDir,
    });
    cleanups.push(async () => {
      await runtime.closeAll();
      store.close();
      removeTempDir(root);
    });
    return { root, wsDir, store, ws, task, runtime };
  }

  it("discovers models, runs turns with thought/tools/usage, and resumes after idle close", async () => {
    const { store, ws, task, runtime } = setup();
    const choices = await runtime.choices("antigravity");
    expect(choices.defaultPermission).toBe("ask");
    expect(choices.models.map((m) => m.id)).toEqual(["gemini-4-neon", "gemini-4-carbon", "gemini-pro-orchestrator-neon"]);
    expect(choices.models[0]).toMatchObject({ isDefault: true, defaultEffort: "high", efforts: ["low", "medium", "high", "xhigh"] });

    // Cached reads return immediately without spawning agy again; refresh=true forces a fresh probe.
    const t0 = Date.now();
    const cached = await runtime.choices("antigravity");
    expect(Date.now() - t0).toBeLessThan(100);
    expect(cached.models.map((m) => m.id)).toEqual(choices.models.map((m) => m.id));
    const refreshed = await runtime.choices("antigravity", true);
    expect(refreshed.models.map((m) => m.id)).toEqual(choices.models.map((m) => m.id));

    const session = await runtime.startSession({
      taskId: task.id,
      topicId: null,
      profileId: "antigravity",
      workspace: ws,
      text: "你好 [[tool]]",
      options: { model: "gemini-4-carbon", effort: "medium" },
    });
    await waitFor(() => store.getSession(session.id)?.status === "idle");

    const items = store.listItems(session.id);
    const agent = items.find((i): i is Extract<SessionItem, { type: "agent" }> => i.type === "agent");
    expect(agent?.markdown).toContain("MOCK-AGY 1 [gemini-4-carbon/medium/ask]: 你好 [[tool]]");
    expect(items.some((i) => i.type === "reasoning" && i.text.includes("分析需求"))).toBe(true);
    expect(items.some((i) => i.type === "tool" && i.status === "completed")).toBe(true);
    expect(items.some((i) => i.type === "turn" && i.usage?.context === 1200)).toBe(true);

    // Close and cold-resume on the next message.
    await runtime.closeAll();
    (runtime as unknown as { closing: boolean }).closing = false;
    await runtime.sendMessage(session.id, "第二轮");
    await waitFor(() => store.listItems(session.id).filter((i) => i.type === "agent").length >= 2);
    const agents = store.listItems(session.id).filter((i): i is Extract<SessionItem, { type: "agent" }> => i.type === "agent");
    expect(agents[1]?.markdown).toContain("第二轮");
  });

  it("shows approval card in default ask mode and auto-approves in full-access", async () => {
    const { store, ws, task, runtime } = setup();
    const session = await runtime.startSession({ taskId: task.id, topicId: null, profileId: "antigravity", workspace: ws, text: "执行 [[ask: npm test]]" });

    const approval = await waitFor(() => store.listItems(session.id).find((i): i is Extract<SessionItem, { type: "approval" }> => i.type === "approval" && i.state === "pending"));
    expect(store.getSession(session.id)?.status).toBe("awaiting-approval");
    expect(approval.summary).toContain("npm test");

    await runtime.respondApproval(session.id, approval.approvalId, "accept");
    await waitFor(() => store.getSession(session.id)?.status === "idle");
    const reply = store.listItems(session.id).find((i): i is Extract<SessionItem, { type: "agent" }> => i.type === "agent");
    expect(reply?.markdown).toContain("MOCK-AGY APPROVED: npm test");

    // Switching to full-access bypasses future approval prompts.
    await runtime.setOptions(session.id, { permission: "full-access" });
    await runtime.sendMessage(session.id, "再来 [[ask: echo hi]]");
    await waitFor(() => store.listItems(session.id).filter((i) => i.type === "agent").length >= 2);
    const second = store.listItems(session.id).filter((i): i is Extract<SessionItem, { type: "agent" }> => i.type === "agent")[1];
    expect(second?.markdown).toContain("MOCK-AGY APPROVED: echo hi");
  });

  it("queues messages while running, supports sendNow, and cancels on interrupt", async () => {
    const { store, ws, task, runtime } = setup();
    const session = await runtime.startSession({ taskId: task.id, topicId: null, profileId: "antigravity", workspace: ws, text: "先等待 [[hold]]" });
    await waitFor(() => store.listItems(session.id).some((i) => i.type === "tool" && i.status === "running"));

    const queued = await runtime.sendMessage(session.id, "立刻切过去");
    expect(queued.mode).toBe("queue");
    const waitingRow = store.listItems(session.id).find((i): i is Extract<SessionItem, { type: "user" }> => i.type === "user" && i.delivery === "waiting");
    expect(waitingRow).toBeTruthy();

    await runtime.sendNow(session.id, waitingRow!.id);
    await waitFor(() => store.listItems(session.id).some((i) => i.type === "agent" && i.markdown.includes("立刻切过去")));
    expect(store.getSession(session.id)?.status).toBe("idle");
  });

  it("connects to AMO HTTP MCP with per-session identity header", async () => {
    const root = mkdtempSync(join(tmpdir(), "amo-studio-test-agy-mcp-"));
    const wsDir = join(root, "ws");
    mkdirSync(wsDir, { recursive: true });
    const store = new Store(join(root, "studio.db"));
    const ws = store.addWorkspace({ name: "mcp-proj", path: wsDir });
    const identities = new McpIdentities(store);
    let mcp: { url: string; token: string } | null = null;
    const runtime = new AntigravityRuntime({
      store,
      profiles: [PROFILE],
      dir: join(root, "antigravity"),
      agent: { command: process.execPath, args: [MOCK_AGENT] },
      mcp: () => mcp,
      identities,
    });
    const router = new RuntimeRouter(store, [PROFILE], { antigravity: runtime });
    const service = new HostService(store, router, [PROFILE]);
    const http = await startHostServer({ service, token: "api-token", mcpToken: "mcp-secret", mcpIdentities: identities });
    mcp = { url: `${http.url}/mcp`, token: "mcp-secret" };
    cleanups.push(async () => {
      await http.close();
      await runtime.closeAll();
      store.close();
      removeTempDir(root);
    });

    const task = store.createTask({ title: "Antigravity MCP 验证", workspaceId: ws.id });
    const session = await runtime.startSession({ taskId: task.id, topicId: null, profileId: "antigravity", workspace: ws, text: "查自己 [[mcp: amo_whoami]]" });
    await waitFor(() => store.getSession(session.id)?.status === "idle");
    const reply = store.listItems(session.id).find((i): i is Extract<SessionItem, { type: "agent" }> => i.type === "agent");
    expect(reply?.markdown).toContain("MCP_OK:");
    expect(reply?.markdown).toContain("Antigravity MCP 验证");
  });

  it("explains authentication errors cleanly and rejects read-only lead tasks", async () => {
    const { store, ws, runtime } = setup({ MOCK_AGY_AUTH_FAIL: "1" });
    await expect(runtime.choices("antigravity")).rejects.toThrow(/Antigravity 尚未登录/);

    const lead = store.createTask({ title: "主控", workspaceId: ws.id, lead: true });
    await expect(runtime.startSession({ taskId: lead.id, topicId: null, profileId: "antigravity", workspace: ws, text: "hi" })).rejects.toThrow(/暂不支持只读模式或只读主控/);
  });

  it("offline probe against local agy.exe returns real models without spending turns", async () => {
    const localBin = resolveAgyCommand();
    if (!localBin) return;
    const root = mkdtempSync(join(tmpdir(), "amo-studio-test-agy-real-probe-"));
    const wsDir = join(root, "ws");
    mkdirSync(wsDir, { recursive: true });
    const store = new Store(join(root, "studio.db"));
    const runtime = new AntigravityRuntime({ store, profiles: [PROFILE], dir: join(root, "antigravity"), cwd: wsDir });
    cleanups.push(async () => {
      await runtime.closeAll();
      store.close();
      removeTempDir(root);
    });
    const choices = await runtime.choices("antigravity");
    expect(choices.source).toBe("cli");
    expect(choices.models.length).toBeGreaterThan(0);
    expect(choices.models.some((m) => m.id.includes("gemini"))).toBe(true);
  }, 30_000);
});
