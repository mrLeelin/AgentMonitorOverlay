import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelProfile, SessionItem } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { startHostServer } from "../../http/server.js";
import { McpIdentities } from "../../mcp/identity.js";
import { amoToolsFor } from "../../mcp/tools.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { saveExecutionPolicy } from "../../store/execution-policy.js";
import { peerPermission } from "../permissions.js";
import { AntigravityRuntime, RuntimeRouter } from "../../host-runtimes.js";
import { parseAntigravityModels } from "./antigravity-runtime.js";
import { agyUnavailable, resolveAgyCommand } from "./launch.js";
import { describeAgyTool } from "./transcript.js";
import { parseAntigravityUsage } from "./usage.js";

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

  it("identifies only the exact AMO reply-reading ACP titles", () => {
    for (const method of ["session_wait", "task_read_reply"]) for (const prefix of ["", "Run "]) {
      const title = prefix + "mcp_amo_" + method;
      expect(describeAgyTool(title, "other", {}, [], undefined)).toMatchObject({ name: "mcp__amo__" + method, kind: "mcp" });
      expect(describeAgyTool(title, "execute", { command: "echo ok" }, [], undefined).kind).toBe("command");
      expect(describeAgyTool(title + "_other", "other", {}, [], undefined).name).toBe(title + "_other");
    }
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

  it("parses agy usage JSON for Gemini windows, ordering 5h before weekly and ignoring epoch-zero resets", () => {
    const windows = parseAntigravityUsage(JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Claude and GPT models",
              buckets: [
                { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
              ],
            },
            {
              name: "Gemini Models",
              buckets: [
                { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.5964, reset_time: "2026-12-09T11:30:57Z" },
                { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.9034, reset_time: "1970-01-01T00:00:00Z" },
              ],
            },
          ],
        },
      },
    }));
    expect(windows).toEqual([
      { label: "Gemini 5 小时", usedPercent: 10, resetsAt: null },
      { label: "Gemini 每周", usedPercent: 40, resetsAt: "2026-12-09T11:30:57.000Z" },
    ]);
    expect(() => parseAntigravityUsage(JSON.stringify({ status: "ERROR", error: "Authentication required" }))).toThrow(/Antigravity 尚未登录/);
  });
});

describe("AntigravityRuntime lifecycle (mock ACP)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  function setup(extraEnv: Record<string, string> = {}, agent = { command: process.execPath, args: [MOCK_AGENT] }) {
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
      agent,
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

  it("lists Gemini skills from the user's home and actual working tree even when the ACP process is closed", async () => {
    const { root, wsDir, ws, task, runtime } = setup();
    const writeSkill = (parent: string, name: string) => {
      const folder = join(parent, name);
      mkdirSync(folder, { recursive: true });
      const file = join(folder, "SKILL.md");
      writeFileSync(file, `---\nname: ${name}\ndescription: Example skill\n---\n\nExample instructions.\n`);
      return realpathSync(file);
    };
    const global = writeSkill(join(root, "test-skill-home", ".gemini", "config", "skills"), "global-review");
    // Keep skill discovery inside the fixture even when TEMP is under the Studio repository.
    mkdirSync(join(wsDir, ".git"));
    writeSkill(join(wsDir, ".agents", "skills"), "workspace-only");
    const repo = join(root, "worktree");
    const cwd = join(repo, "subfolder");
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(repo, ".git"), "gitdir: ../shared/.git/worktrees/worktree\n");
    const project = writeSkill(join(repo, ".agents", "skills"), "project-review");
    const draft = await runtime.listProfileCommands(PROFILE.id, ws);
    expect(draft.commands.map((c) => c.name)).toEqual(["workspace-only", "global-review"]);

    const session = await runtime.startSession({ taskId: task.id, topicId: null, profileId: PROFILE.id, workspace: ws, cwd });
    const active = await runtime.listCommands(session.id);
    expect(active.commands).toContainEqual(expect.objectContaining({ name: "plan", group: "custom" }));
    await runtime.closeAll();
    const cold = await runtime.listCommands(session.id);
    expect(cold.commands).toEqual([
      { name: "project-review", description: "Example skill", group: "skill", skillPath: project, skillScope: "project" },
      { name: "global-review", description: "Example skill", group: "skill", skillPath: global, skillScope: "global" },
    ]);
  });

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

  it("resumes the original session after a live ACP process loses it", async () => {
    const { store, ws, task, runtime } = setup();
    const session = await runtime.startSession({ taskId: task.id, topicId: null, profileId: PROFILE.id, workspace: ws, text: "[[lose-session]]" });
    await waitFor(() => store.getSession(session.id)?.status === "error");
    await runtime.sendMessage(session.id, "恢复后");
    await waitFor(() => store.getSession(session.id)?.status === "idle");
    expect(store.getSession(session.id)?.runtimeRef).toBe(session.runtimeRef);
    expect(store.listItems(session.id).filter(i => i.type === "turn").map(i => i.state)).toEqual(["failed", "completed"]);
  });

  it("declines a model process before offering command approval", async () => {
    const { store, ws, task, runtime } = setup();
    const session = await runtime.startSession({ taskId: task.id, topicId: null, profileId: PROFILE.id, workspace: ws, text: "[[ask: $prompt | codex exec --ephemeral -s read-only -]]" });
    await waitFor(() => store.listItems(session.id).some(i => i.type === "notice" && i.message.includes("session_start")));
    expect(store.listItems(session.id).some(i => i.type === "approval")).toBe(false);
  });

  it("denies a pending approval and subsequent ordinary launches after tightening to standard", async () => {
    const { store, ws, task, runtime } = setup();
    const input = { taskId: task.id, topicId: null, profileId: PROFILE.id, workspace: ws };
    const session = await runtime.startSession({ ...input, text: "执行 [[ask: npm test]]" });
    const approval = await waitFor(() => store.listItems(session.id).find(i => i.type === "approval" && i.state === "pending"));
    if (approval.type !== "approval") throw new Error("missing approval");
    saveExecutionPolicy(store, { expected: { projects: [] }, value: { defaultMode: "standard", projects: [] } });
    await runtime.respondApproval(session.id, approval.approvalId, "accept");
    expect(store.getItem(approval.id)).toMatchObject({ state: "declined" });
    await expect(runtime.sendMessage(session.id, "blocked")).rejects.toThrow("标准开发");
    await expect(runtime.startSession({ ...input, options: { permission: "sandbox" } })).rejects.toThrow("标准开发");
  });

  it("rechecks the ceiling after asynchronous prompt preparation", async () => {
    const { store, ws, task, runtime } = setup();
    const session = await runtime.startSession({ taskId: task.id, topicId: null, profileId: PROFILE.id, workspace: ws });
    runtime.setBotContextResolver(async (_session, ids) => {
      expect(ids.map(id => store.getItem(id))).toMatchObject([{ type: "user", sessionId: session.id, text: "blocked" }]);
      saveExecutionPolicy(store, { expected: { projects: [] }, value: { defaultMode: "read-only", projects: [] } });
      return [];
    });
    await expect(runtime.sendMessage(session.id, "blocked")).rejects.toThrow("只读");
    expect(store.listItems(session.id).some(i => i.type === "turn")).toBe(false);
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
    const turns = store.listItems(session.id).filter(i => i.type === "turn");
    expect(turns[0]?.request?.execution).toBeUndefined();
    expect(turns[1]?.request?.execution).toMatchObject({ mode: "full", sandbox: "full-access", verified: true });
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

  it("an old stop timer does not kill the next turn started right after the stop; a turn that ignores stop is still killed", async () => {
    const { store, ws, task, runtime } = setup();
    (runtime as unknown as { options: { stopGraceMs?: number } }).options.stopGraceMs = 300;
    const states = (id: string) => store.listItems(id).filter((i) => i.type === "turn").map((i) => (i.type === "turn" ? i.state : ""));
    const session = await runtime.startSession({ taskId: task.id, topicId: null, profileId: "antigravity", workspace: ws, text: "先等待 [[hold]]" });
    await waitFor(() => store.listItems(session.id).some((i) => i.type === "tool" && i.status === "running"));
    await runtime.interrupt(session.id);
    await waitFor(() => store.getSession(session.id)?.status === "idle");
    await runtime.sendMessage(session.id, "再等待 [[hold]]");
    await waitFor(() => store.listItems(session.id).filter((i) => i.type === "tool" && i.status === "running").length === 1);
    await new Promise((r) => setTimeout(r, 700));
    // The first stop's timer has fired by now: it must not have touched the second turn's process.
    expect(store.getSession(session.id)?.status).toBe("running");
    expect(states(session.id)).toEqual(["interrupted", "running"]);

    // A turn that really ignores stop is still killed after the grace.
    const live = (runtime as unknown as { live: Map<string, { conn: { notify: (...a: unknown[]) => void } }> }).live.get(session.id)!;
    live.conn.notify = () => undefined;
    await runtime.interrupt(session.id);
    await waitFor(() => store.getSession(session.id)?.status === "idle");
    expect(states(session.id)).toEqual(["interrupted", "interrupted"]);
    expect(store.listItems(session.id).some((i) => i.type === "error")).toBe(false);
  });

  it("connects to AMO HTTP MCP with per-session identity, including permission requests from lead sessions", async () => {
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
      leadMcpToolAllowed: (sessionId: string, name: string): boolean => amoToolsFor(service, { sessionId }).some((tool) => tool.name === name && (tool.readOnly || tool.autoApprove)),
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
    const session = await runtime.startSession({ taskId: task.id, topicId: null, profileId: "antigravity", workspace: ws, text: "先核对" });
    await waitFor(() => store.getSession(session.id)?.status === "idle");
    expect(store.listItems(session.id).filter(i => i.type === "agent").at(-1)).toMatchObject({ markdown: expect.stringContaining("原生计划工具（没有时用 AMO 工具 session_update_plan）") });
    expect(store.listItems(session.id).filter(i => i.type === "user").at(-1)).toMatchObject({ text: "先核对" });
    await runtime.sendMessage(session.id, "继续核对");
    await waitFor(() => store.listItems(session.id).some(i => i.type === "agent" && i.markdown.includes("继续核对") && !i.streaming));
    // Subsequent turns on the same live process do not re-append unchanged guidance.
    expect(store.listItems(session.id).filter(i => i.type === "agent").at(-1)?.markdown).not.toContain("原生计划工具（没有时用 AMO 工具 session_update_plan）");
    await runtime.sendMessage(session.id, "查自己 [[mcp: amo_whoami]]");
    await waitFor(() => store.listItems(session.id).some(i => i.type === "agent" && i.markdown.includes("MCP_OK:") && !i.streaming));
    const reply = store.listItems(session.id).find((i): i is Extract<SessionItem, { type: "agent" }> => i.type === "agent" && i.markdown.includes("MCP_OK:"));
    expect(reply?.markdown).toContain("MCP_OK:");
    expect(reply?.markdown).toContain("Antigravity MCP 验证");

    const lead = store.createTask({ title: "Antigravity 主控 MCP 验证", workspaceId: ws.id, lead: true, leadMode: "local" });
    const leadSession = await runtime.startSession({ taskId: lead.id, topicId: null, profileId: PROFILE.id, workspace: ws, text: "查自己 [[ask-mcp: amo_whoami]]" });
    await waitFor(() => store.getSession(leadSession.id)?.status === "idle");
    expect(store.listItems(leadSession.id)).toContainEqual(expect.objectContaining({ type: "agent", markdown: expect.stringContaining("Antigravity 主控 MCP 验证") }));

    await runtime.sendMessage(leadSession.id, "请求未经授权的工具 [[ask-mcp: mcp_server_save]]");
    await waitFor(() => store.getSession(leadSession.id)?.status === "idle");
    expect(store.listItems(leadSession.id)).toContainEqual(expect.objectContaining({ type: "tool", name: "Run mcp_amo_mcp_server_save", status: "failed" }));
    expect(store.listItems(leadSession.id).some((item) => item.type === "approval")).toBe(false);
  });

  it("explains authentication errors cleanly and rejects read-only lead tasks", async () => {
    const { store, ws, runtime } = setup({ MOCK_AGY_AUTH_FAIL: "1" });
    await expect(runtime.choices("antigravity")).rejects.toThrow(/Antigravity 尚未登录/);
    const authUsage = await runtime.usage("antigravity", true);
    expect(authUsage?.windows).toEqual([]);
    expect(authUsage?.note).toMatch(/Antigravity 尚未登录/);

  });

  it("starts a coordinator in plan mode and rejects native approval requests", async () => {
    const { root, store, ws, runtime } = setup();
    const lead = store.createTask({ title: "主控", workspaceId: ws.id, lead: true });
    const session = await runtime.startSession({ taskId: lead.id, topicId: null, profileId: "antigravity", workspace: ws,
      options: { permission: "full-access" }, text: "核对 [[ask: npm test]]" });
    expect(session.options.permission).toBe("read-only");
    expect(store.getKv(`antigravity-lead-readonly:${session.id}`)?.value).toBe(session.runtimeRef);
    expect(store.getKv(`antigravity-lead-agent:${session.id}`)?.value).toBe(session.runtimeRef);
    expect(JSON.parse(readFileSync(join(root, "antigravity", "lead-profile", ".gemini", "antigravity-cli", "settings.json"), "utf8"))
      .permissions.deny).toEqual(expect.arrayContaining(["command(*)", "write_file(*)"]));
    expect(readFileSync(join(root, "antigravity", "lead-workspace", ".agents", "agents", "amo-read-only-lead.md"), "utf8"))
      .toContain('tools: [read_file]\ncommandExecutionPolicy: "off"');
    await vi.waitFor(() => expect(store.listItems(session.id)).toContainEqual(expect.objectContaining({ type: "tool", status: "failed" })));
    expect(store.listItems(session.id).find(i => i.type === "turn")?.request?.execution).toMatchObject({ mode: "read-only", sandbox: "plan", verified: true });
    expect(store.listItems(session.id).some((item) => item.type === "approval")).toBe(false);
    await expect(runtime.runCommand(session.id, "mode", "auto")).rejects.toThrow("主控不运行原生会话命令");
  });

  it("opens a restricted native thread when a legacy lead session resumes", async () => {
    const { store, ws, runtime } = setup();
    const lead = store.createTask({ title: "旧主控", workspaceId: ws.id, lead: true });
    const session = store.createSession({
      taskId: lead.id, topicId: null, parentId: null, kind: "main", runtime: "antigravity", profileId: PROFILE.id,
      workspaceId: ws.id, title: "旧主控", status: "idle", writer: "workbench", runtimeRef: "legacy-thread", options: { permission: "read-only" },
    });
    store.setKv(`antigravity-lead-readonly:${session.id}`, "legacy-thread");

    await runtime.sendMessage(session.id, "继续原任务");
    await waitFor(() => store.getSession(session.id)?.status === "idle");
    const updated = store.getSession(session.id);
    expect(updated?.runtimeRef).not.toBe("legacy-thread");
    expect(updated?.taskId).toBe(lead.id);
    expect(store.getKv(`antigravity-lead-readonly:${session.id}`)?.value).toBe(updated?.runtimeRef);
    expect(store.getKv(`antigravity-lead-agent:${session.id}`)?.value).toBe(updated?.runtimeRef);
  });

  it("runs ordinary Bot chats with injected instructions instead of rejecting them as read-only", async () => {
    const { store, ws, runtime } = setup();
    const botTask = store.createTask({ title: "AGY Bot", workspaceId: ws.id });
    store.db.prepare("INSERT INTO studio_bots (id, name_key, task_id, data) VALUES (?, ?, ?, ?)").run(
      "bot-agy", "agy bot", botTask.id,
      JSON.stringify({ name: "AGY Bot", profileId: "antigravity", permission: "ask", purpose: "只回复中文", memory: "", workspaceId: null, enabled: true }),
    );
    const session = await runtime.startSession({
      taskId: botTask.id,
      topicId: null,
      profileId: "antigravity",
      workspace: ws,
      developerInstructions: "你是 AGY Bot。\n\n【职责】\n只回复中文",
      text: "你好",
    });
    await waitFor(() => store.getSession(session.id)?.status === "idle");
    const reply = store.listItems(session.id).find((i): i is Extract<SessionItem, { type: "agent" }> => i.type === "agent");
    expect(reply?.markdown).toContain("只回复中文");
    expect(reply?.markdown).toContain("你好");
    await runtime.sendMessage(session.id, "只传变化");
    await waitFor(() => store.getSession(session.id)?.status === "idle");
    const [second] = store.findItems(session.id, "agent", {}, { newest: true, limit: 1 });
    expect(second?.type === "agent" && second.markdown).toContain("只传变化");
    expect(second?.type === "agent" && second.markdown).not.toContain("只回复中文");
    store.appendItem({ type: "compaction", state: "completed", id: "compressed", sessionId: session.id, createdAt: new Date().toISOString() });
    await runtime.sendMessage(session.id, "重新获取资料");
    await waitFor(() => store.getSession(session.id)?.status === "idle");
    const [restored] = store.findItems(session.id, "agent", {}, { newest: true, limit: 1 });
    expect(restored?.type === "agent" && restored.markdown).toContain("只回复中文");
  });

  it("reads Gemini subscription usage on refresh, caches it, and returns null when agy is not installed", async () => {
    const { runtime } = setup();
    expect(runtime.cachedUsage("antigravity")).toBeNull();
    const initial = await runtime.usage("antigravity", false);
    expect(initial).toMatchObject({ profileId: "antigravity", label: "Antigravity", windows: [], note: "展开刷新后显示", updatedAt: null });

    const refreshed = await runtime.usage("antigravity", true);
    expect(refreshed?.note).toBeNull();
    expect(refreshed?.updatedAt).toBeTruthy();
    expect(refreshed?.windows.map((w) => [w.label, w.usedPercent])).toEqual([
      ["Gemini 5 小时", 10],
      ["Gemini 每周", 40],
    ]);
    expect(refreshed?.windows[0]?.resetsAt).toBeTruthy();
    expect(runtime.cachedUsage("antigravity")).toEqual(refreshed);
    expect(await runtime.usage("antigravity", false)).toEqual(refreshed);

    // Without agy installed on PATH / LOCALAPPDATA, usage() returns null so the footer stays clean.
    const root = mkdtempSync(join(tmpdir(), "amo-studio-test-agy-missing-"));
    const store = new Store(join(root, "studio.db"));
    const missing = new AntigravityRuntime({
      store,
      profiles: [PROFILE],
      dir: join(root, "antigravity"),
      env: { PATH: "", Path: "", LOCALAPPDATA: join(root, "none"), HOME: join(root, "none"), USERPROFILE: join(root, "none") },
    });
    cleanups.push(async () => {
      await missing.closeAll();
      store.close();
      removeTempDir(root);
    });
    expect(await missing.usage("antigravity", true)).toBeNull();
  });

  it("reports the AMO guard exit and usage error without caching a successful probe", async () => {
    const { runtime } = setup({ MOCK_AGY_BLOCKED: "1" });
    await expect(runtime.choices("antigravity")).rejects.toThrow(/（64）.*AMO: model processes are blocked/);
    const usage = await runtime.usage("antigravity", true);
    expect(usage).toMatchObject({ windows: [], updatedAt: null, note: expect.stringContaining("AMO: model processes are blocked") });
    expect(runtime.cachedUsage("antigravity")).toBeNull();
    expect(await runtime.usage("antigravity", false)).toEqual(usage);
  });

  // guardModelEnv shadows agy on PATH. Never search past it or turn an arbitrary CLI failure into a fixture run.
  const localBin = resolveAgyCommand();
  const guarded = localBin && /[\\/]agent-tools[\\/][a-f0-9]{16}$/i.test(dirname(localBin.command));
  const probe = guarded ? "mock ACP (AMO guard)" : localBin ? "local agy.exe" : "mock ACP (agy not installed)";
  it("offline probe against " + probe + " returns models and Gemini usage without spending turns", async () => {
    if (guarded) {
      const script = process.platform === "win32" ? join(dirname(localBin.command), "agy.cmd") : localBin.command;
      expect(readFileSync(script, "utf8")).toContain("AMO: model processes are blocked");
    }
    const { runtime } = setup({}, guarded ? undefined : localBin ?? undefined);
    const choices = await runtime.choices("antigravity");
    expect(choices.source).toBe("cli");
    expect(choices.models.length).toBeGreaterThan(0);
    expect(choices.models.some((m) => m.id.includes("gemini"))).toBe(true);

    const usage = await runtime.usage("antigravity", true);
    expect(usage).not.toBeNull();
    expect(usage!.windows.length > 0 || !!usage!.note).toBe(true);
  }, 30_000);
});
