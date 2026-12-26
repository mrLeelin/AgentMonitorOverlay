import { mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { PreToolUseHookInput } from "@anthropic-ai/claude-agent-sdk";
import { defaultClaudeScript, MOCK_CLAUDE_MODEL, removeTempDir, startMockAnthropic, mockClaudeProvider } from "@amo-studio/testkit";
import { Store } from "../../store/store.js";
import { StaticCredentialReader } from "../credentials.js";
import { ClaudeRuntime } from "../../host-runtimes.js";
import { leadReadOnlyHooks, leadToolAllowed, managedWorkflowTool, studioSearchProblem, LEAD_READ_ONLY_REASON } from "./lead-policy.js";

it("redirects text searches of the active SQLite store to scoped tools without blocking fixtures or focused log searches", () => {
  const cwd = join(tmpdir(), "project"), db = join(cwd, "studio", ".data", "studio.db");
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    expect(studioSearchProblem(db, cwd, "Grep", { path: db + suffix })).toContain("bot_suggestion_status");
    expect(studioSearchProblem(db, cwd, "Read", { file_path: "studio/.data/../.data/studio.db" + suffix })).toContain("task_read_result");
  }
  expect(studioSearchProblem(db, cwd, "Grep", { path: "studio/.data" })).toContain("具体日志");
  expect(studioSearchProblem(db, cwd, "Grep", { path: "studio/.data", glob: "*.log" })).toBeUndefined();
  expect(studioSearchProblem(db, cwd, "Read", { file_path: "studio/.data/host.log" })).toBeUndefined();
  expect(studioSearchProblem(db, cwd, "Grep", { path: "fixtures/studio.db" })).toBeUndefined();
  expect(studioSearchProblem(db, cwd, "Grep", { pattern: "studio.db" })).toBeUndefined();
  expect(studioSearchProblem(":memory:", cwd, "Grep", { path: cwd })).toBeUndefined();
});

it("restricts plan-mode workflow handling to the card's role and local recipients", () => {
  const lead = { lead: true, managerTaskId: null, archivedAt: null };
  const worker = { ...lead, lead: false, managerTaskId: "manager" };
  for (const task of [lead, worker]) {
    expect(managedWorkflowTool("decision_request", {}, task)).toBe(true);
    expect(managedWorkflowTool("decision_request", { audience: "local" }, task)).toBe(true);
    expect(managedWorkflowTool("decision_request", { audience: "plane-requester" }, task)).toBe(false);
    expect(managedWorkflowTool("decision_request", {}, { ...task, archivedAt: "archived" })).toBe(false);
    for (const name of ["task_git", "session_start", "task_network_access", "Bash", "Write", "gorilla_dm_send", "mcp__other__decision_request"])
      expect(managedWorkflowTool(name, {}, task), name).toBe(false);
  }
  for (const name of ["task_message", "task_plan_propose", "task_review_result", "task_decision_answer"]) {
    expect(managedWorkflowTool(name, {}, lead)).toBe(true);
    expect(managedWorkflowTool(name, {}, worker)).toBe(false);
  }
  expect(managedWorkflowTool("decision_request", {}, { ...worker, managerTaskId: null })).toBe(false);
});

describe("Claude leads with local files read-only", () => {
  it("allows only explicit read tools and AMO tools, and rechecks a live task's role", async () => {
    for (const tool of ["Read", "Glob", "Grep", "WebSearch", "mcp__amo__task_plan_propose", "mcp__amo__task_message", "mcp__amo__task_update", "mcp__amo__canvas_group_create", "mcp__amo__canvas_move", "mcp__amo__canvas_arrange"]) expect(leadToolAllowed(tool), tool).toBe(true);
    for (const tool of ["Write", "Edit", "NotebookEdit", "Bash", "PowerShell", "Agent", "Task", "Skill", "ExitPlanMode", "mcp__other__write", "mcp__amo_fake__task_message"]) expect(leadToolAllowed(tool), tool).toBe(false);
    let lead = false;
    const hook = leadReadOnlyHooks(() => lead).PreToolUse![0]!.hooks[0]!;
    const input: PreToolUseHookInput = { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "echo unsafe" }, tool_use_id: "tool-1", session_id: "session-1", transcript_path: "unused", cwd: "unused" };
    const options = { signal: new AbortController().signal };
    expect(await hook(input, "tool-1", options)).toEqual({});
    lead = true;
    expect(await hook(input, "tool-1", options)).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: LEAD_READ_ONLY_REASON } });
    const review = leadReadOnlyHooks(() => lead, async () => "上级已通过计划").PreToolUse![0]!.hooks[0]!;
    expect(await review({ ...input, tool_name: "ExitPlanMode" }, "tool-1", options))
      .toMatchObject({ hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: "上级已通过计划" } });
    expect(await review(input, "tool-1", options)).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    lead = false;
    expect(await hook(input, "tool-1", options)).toEqual({});
  });

  it("denies writes through the real SDK even with bypass requested, while keeping file reads", async () => {
    const root = mkdtempSync(join(tmpdir(), "amo-studio-test-claude-lead-"));
    const store = new Store(join(root, "studio.db"));
    const mock = await startMockAnthropic({ script: req => req.tools.includes("Grep") && req.lastUserText.includes("[[check-db]]") && !req.afterToolOutput
      ? { kind: "tool_use", name: "Grep", input: { path: store.path, pattern: "bots.suggestions", output_mode: "content" } } : defaultClaudeScript(req) });
    const runtime = new ClaudeRuntime({ store, profiles: [{ id: "mock", label: "mock", runtime: "claude", provider: "mock", model: MOCK_CLAUDE_MODEL, credentialId: "mock" }], providers: { mock: mockClaudeProvider(mock.baseUrl) }, credentials: new StaticCredentialReader({ mock: "mock-key" }), claudeHome: join(root, "claude-home") });
    try {
      const workspace = store.addWorkspace({ path: root, name: "ws" });
      const task = store.createTask({ title: "lead", workspaceId: workspace.id, lead: true });
      const session = await runtime.startSession({ taskId: task.id, topicId: null, workspace, profileId: "mock", options: { permission: "bypassPermissions" } });
      expect(session.options.permission).toBe("plan");
      expect((await runtime.setOptions(session.id, { permission: "bypassPermissions" })).options.permission).toBe("plan");
      await expect(runtime.handoff(session.id)).rejects.toThrow(/主控的本地文件只读/);
      const forbidden = join(root, "forbidden.txt");
      await runtime.sendMessage(session.id, `[[shell: echo unsafe > "${forbidden.replace(/\\/g, "/")}"]]`);
      const untilIdle = async () => {
        const deadline = Date.now() + 60_000;
        while (store.getSession(session.id)!.status !== "idle") {
          if (Date.now() > deadline) throw new Error("Claude lead test timed out");
          await new Promise((resolve) => setTimeout(resolve, 30));
        }
      };
      await untilIdle();
      expect(existsSync(forbidden)).toBe(false);
      expect(store.listItems(session.id).some((item) => item.type === "approval")).toBe(false);
      const offered = mock.requests.find(req => req.tools.length && req.lastUserText.includes("forbidden.txt"))!.tools;
      expect(offered).toContain("Read");
      for (const name of ["Bash", "PowerShell", "Write", "Edit", "Agent", "ExitPlanMode"]) expect(offered).not.toContain(name);
      expect(store.listItems(session.id).some(item => item.type === "tool" && item.name === "shell")).toBe(false);
      const readable = join(root, "readable.txt");
      writeFileSync(readable, "lead-read-proof", "utf8");
      await runtime.sendMessage(session.id, `[[read-image: ${readable}]]`);
      await untilIdle();
      expect(JSON.stringify(store.listItems(session.id))).toContain("lead-read-proof");
      expect(store.listItems(session.id).some((item) => item.type === "approval")).toBe(false);

      // The SDK rejects binary Read during its own input validation. Reproduce the actual Grep call.
      await runtime.sendMessage(session.id, "[[check-db]]");
      await untilIdle();
      const last = store.listItems(session.id).filter(item => item.type === "tool").at(-1);
      expect(last?.name).toBe("grep");
      expect(last?.detail).toContain("bot_suggestion_status");
      expect(store.listItems(session.id).some(item => item.type === "approval")).toBe(false);

      // A pending approval was issued while this was an execution task. Promoting it cannot grant that old write.
      const workerTask = store.createTask({ title: "promoted", workspaceId: workspace.id });
      const worker = await runtime.startSession({ taskId: workerTask.id, topicId: null, workspace, profileId: "mock", text: `[[shell: echo unsafe > "${forbidden.replace(/\\/g, "/")}"]]` });
      const waitFor = async (status: string) => {
        const deadline = Date.now() + 60_000;
        while (store.getSession(worker.id)!.status !== status) {
          if (Date.now() > deadline) throw new Error(`Claude lead test timed out waiting for ${status}`);
          await new Promise((resolve) => setTimeout(resolve, 30));
        }
      };
      await waitFor("awaiting-approval");
      const approval = store.listItems(worker.id).find((item) => item.type === "approval" && item.state === "pending");
      if (approval?.type !== "approval") throw new Error("expected the worker's pending approval");
      store.updateTask(workerTask.id, { lead: true });
      await runtime.respondApproval(worker.id, approval.approvalId, "accept");
      await waitFor("idle");
      expect(existsSync(forbidden)).toBe(false);
      expect(store.getItem(approval.id)).toMatchObject({ state: "declined" });
    } finally {
      await runtime.closeAll();
      store.close();
      await mock.close();
      removeTempDir(root);
    }
  }, 150_000);
});
