import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecutionMode, ModelProfile, Session, Task, Workspace } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { effectiveTaskExecution, previewExecutionPolicyChange, readExecutionPolicy, saveExecutionPolicy } from "../../store/execution-policy.js";
import { amoToolsFor } from "../../mcp/tools.js";
import { queueMessagePurpose } from "../../runtime/message-purpose.js";
import { bindLeadFixture } from "../botleads/lead.test-support.js";
import { tasksRoutes } from "../tasks/routes.js";
import { configRoutes } from "../config/routes.js";

let root: string, store: Store, host: HostService, servers: FakeServers, ws: Workspace, lead: Task, main: Session;
const profiles: ModelProfile[] = [{ id: "local", runtime: "codex", label: "本机", model: null, provider: null }];
const wait = (id: string) => vi.waitFor(() => expect(store.getSession(id)?.status).toBe("idle"));
const turns = () => servers.fakes.get("local")!.calls.filter(c => c.method === "turn/start");
const permission = async (mode: ExecutionMode) => {
  const route = configRoutes(host).find(r => r.path === "/api/execution-policy" && r.method === "PUT")!;
  await route.handle({
    method: "PUT", path: "/api/execution-policy", params: {}, query: new URLSearchParams(),
    body: { expected: readExecutionPolicy(store), value: { projects: [{ workspaceId: ws.id, path: ws.path, mode }] } },
  });
};
const setTaskSetting = async (taskId: string, body: Record<string, unknown>) => {
  const route = tasksRoutes(host).find(r => r.path === "/api/tasks/:id/execution-setting" && r.method === "PUT")!;
  return route.handle({
    method: "PUT", path: `/api/tasks/${taskId}/execution-setting`, params: { id: taskId }, query: new URLSearchParams(), body,
  });
};
async function dispatch(title: string, extra: Record<string, unknown> = {}) {
  const plan = await host.taskPlans.propose(main.id, { summary: title, operationKey: title, tasks: [{ title, permission: "workspace-write", firstMessage: title, ...extra }] });
  const taskId = plan.created![0]!.taskId;
  await host.taskPlans.startReady();
  const s = store.listSessions({ taskId })[0]!;
  await wait(s.id);
  return { s, taskId };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "amo-task-readonly-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true });
  git("init", "-q");
  git("config", "user.name", "AMO Test");
  git("config", "user.email", "test@example.invalid");
  git("config", "commit.gpgsign", "false");
  writeFileSync(join(root, "README.md"), "hello world\nsecond line\n");
  git("add", "README.md");
  git("commit", "-qm", "init");

  store = new Store(join(root, "test.db"));
  servers = new FakeServers(profiles);
  host = new HostService(store, new CodexRuntime({ store, servers, profiles }), profiles, { commonDir: join(root, "common") });
  ws = store.addWorkspace({ path: root, name: "Alpha" });
  const topic = host.topics.createTopic({ title: "权限" });
  lead = store.createTask({ title: "主控", workspaceId: ws.id, topicId: topic.id, lead: true });
  main = bindLeadFixture(host, store.createSession({ taskId: lead.id, topicId: null, parentId: null, kind: "main", runtime: "codex",
    profileId: "local", workspaceId: ws.id, title: "", status: "idle", writer: "workbench", runtimeRef: "lead" }));
  const now = new Date().toISOString();
  store.appendItem({ id: "first", sessionId: main.id, createdAt: now, type: "turn", turnId: "first", state: "running", startedAt: now });
});

afterEach(async () => {
  await host.stopWorkflows();
  await servers.close();
  store.close();
  await removeTempDir(root);
});

describe("task-level read-only & tightening guarantees (2026-12-28)", () => {
  it("immediately tightens an existing writable session B on its next message when project or task switches to read-only", async () => {
    await permission("full");
    const created = await host.tasks.createTask({
      title: "普通任务", workspaceId: ws.id,
      firstSession: { profileId: "local", text: "第一步", options: { permission: "full-auto" } },
    }, undefined, undefined, true);
    const sB = created.session!;
    await wait(sB.id);
    expect(turns().at(-1)?.params).toMatchObject({ threadId: sB.runtimeRef, sandboxPolicy: { type: "dangerFullAccess" } });

    // Switch project to read-only: sending directly in existing session B must run with readOnly sandbox!
    await permission("read-only");
    await host.sessions.sendMessage(sB.id, "项目只读后继续发", [], [], { fromPerson: true });
    await wait(sB.id);
    expect(turns().at(-1)?.params).toMatchObject({ threadId: sB.runtimeRef, sandboxPolicy: { type: "readOnly", networkAccess: false }, approvalPolicy: "never" });

    // Switch project back to full, then lock this task to read-only: existing session B stays readOnly.
    await permission("full");
    await setTaskSetting(created.task.id, { choice: "read-only" });
    await host.sessions.sendMessage(sB.id, "任务只读后继续发", [], [], { fromPerson: true });
    await wait(sB.id);
    expect(turns().at(-1)?.params).toMatchObject({ threadId: sB.runtimeRef, sandboxPolicy: { type: "readOnly", networkAccess: false }, approvalPolicy: "never" });
  });

  it("pauses a queued execution elevation batch when the project switches to read-only and never applies it once idle", async () => {
    await permission("standard");
    const { s, taskId } = await dispatch("busy-card");
    const setStatus = (status: "running" | "idle") => host.publish({ type: "session.upserted", session: store.updateSession(s.id, { status }) });
    setStatus("running");

    const before = host.taskPlans.execution.view(lead.id);
    const queued = host.taskPlans.execution.change(lead.id, { action: "apply", revision: before.revision, ids: [taskId], mode: "full", future: true });
    expect(queued.pending?.ids).toEqual([taskId]);

    const preview = previewExecutionPolicyChange(store, { projects: [{ workspaceId: ws.id, path: ws.path, mode: "read-only" }] });
    expect(preview.exceptions.some(e => e.kind === "pending-batch" && e.taskId === lead.id)).toBe(true);

    // Switch project to read-only while the card is still running, then let it finish.
    await permission("read-only");
    expect(host.taskPlans.execution.view(lead.id).pending?.reason).toMatch(/只读|变化/);

    setStatus("idle");
    await new Promise(r => setTimeout(r, 40));
    // Must stay paused/unapplied — neither the card nor the tree future grant may become full.
    expect(host.taskPlans.execution.view(lead.id).pending?.reason).toBeTruthy();
    expect(host.taskPlans.execution.view(lead.id).future).toBeUndefined();
    expect(store.getSession(s.id)?.options.permission).not.toBe("full-auto");
  });

  it("rejects applying an earlier pending lead document patch once the task or project switches to read-only", async () => {
    await permission("standard");
    queueMessagePurpose(store, main.id, "work", false);
    const propose = amoToolsFor(host, { sessionId: main.id }).find(t => t.name === "task_patch_propose")!;
    const proposed = await propose.run({ path: "README.md", before: "hello world", after: "hello amo", reason: "修正说明" });
    expect(proposed.isError).toBeFalsy();
    const item = store.findItems(main.id, "notice", { "leadPatch.state": "pending" }, { newest: true, limit: 1 })[0]!;
    expect(item?.type === "notice" && item.leadPatch?.state).toBe("pending");

    // Lock the task to read-only, then try clicking Apply on the stale proposal card.
    await setTaskSetting(lead.id, { choice: "read-only" });
    const patch = item.type === "notice" ? item.leadPatch! : null;
    const decided = host.taskFiles.decide(main.id, item.id, { decision: "apply", baseHash: patch!.baseHash, resultHash: patch!.resultHash });
    expect(decided.type === "notice" && decided.leadPatch?.state).toBe("expired");
    expect(readFileSync(join(root, "README.md"), "utf8")).toContain("hello world");
    expect(readFileSync(join(root, "README.md"), "utf8")).not.toContain("hello amo");

    // New proposal attempts while read-only are also denied.
    const blocked = await propose.run({ path: "README.md", before: "hello world", after: "hello amo", reason: "再次尝试" });
    expect(blocked.isError).toBe(true);
  });

  it("blocks duty_save, writable session_start, worktree creation, and stale approval buttons on read-only tasks", async () => {
    await permission("full");
    const created = await host.tasks.createTask({
      title: "只读保护测试", workspaceId: ws.id,
      executionSetting: { mode: "read-only" },
      firstSession: { profileId: "local", text: "先查一下" },
    }, undefined, undefined, true);
    const s = created.session!;
    await wait(s.id);

    // 1. Creating a new read-only task with a new worktree is refused.
    await expect(host.tasks.createTask({
      title: "只读建树", workspaceId: ws.id, executionSetting: { mode: "read-only" }, worktree: {},
      firstSession: { profileId: "local", text: "查" },
    }, undefined, undefined, true)).rejects.toThrow(/工作树|分支/);

    // 2. duty_save is refused in read-only tasks.
    const dutySave = amoToolsFor(host, { sessionId: s.id }).find(t => t.name === "duty_save")!;
    const dutyRes = await dutySave.run({ title: "值守", schedule: { every: 60 }, action: { kind: "command", command: "echo hi" } });
    expect(dutyRes.isError).toBe(true);

    // 3. session_start with write/full permission is refused in read-only tasks.
    const startPeer = amoToolsFor(host, { sessionId: s.id }).find(t => t.name === "session_start")!;
    const peerRes = await startPeer.run({ text: "改文件", permission: "write" });
    expect(peerRes.isError).toBe(true);

    // 4. Stale pending approval button cannot approve writes after tightening.
    store.updateSession(s.id, { status: "awaiting-approval" });
    const app = store.appendItem({
      id: "app-1", sessionId: s.id, createdAt: new Date().toISOString(),
      type: "approval", approvalId: "req-1", kind: "command", summary: "run rm", state: "pending",
    });
    await expect(host.sessions.respondApproval(s.id, "req-1", "accept")).rejects.toThrow(/只读/);
    await setTaskSetting(created.task.id, { choice: "read-only" });
    expect(store.getItem(app.id)).toMatchObject({ type: "approval", state: "declined" });
  });

  it("defers a read-only inquiry sent during an active writable turn and uses current effective permission afterward", async () => {
    await permission("full");
    const created = await host.tasks.createTask({
      title: "并发询问", workspaceId: ws.id,
      firstSession: { profileId: "local", text: "开始开发", options: { permission: "full-auto" } },
    }, undefined, undefined, true);
    const s = created.session!;
    await wait(s.id);

    // Simulate an active writable turn in flight.
    queueMessagePurpose(store, s.id, "work", false);
    store.updateSession(s.id, { status: "running" });

    // Send a read-only inquiry while writing: must be deferred into inbox, not steered into the writable turn.
    const inquiry = await host.sessions.sendMessage(s.id, "进展如何？", [], [], { fromPerson: true, purpose: "inquiry", now: true });
    expect(inquiry.mode).toBe("queue");
    const held = store.findItems(s.id, "user", { delivery: "held" });
    expect(held.some(i => i.type === "user" && i.messagePurpose === "inquiry")).toBe(true);

    // After the writable turn finishes and the task is tightened to read-only, the next work message must not regain write access.
    store.updateSession(s.id, { status: "idle" });
    await setTaskSetting(created.task.id, { choice: "read-only" });
    await host.sessions.sendMessage(s.id, "再发一条工作消息", [], [], { fromPerson: true, purpose: "work" });
    await wait(s.id);
    expect(turns().at(-1)?.params).toMatchObject({ sandboxPolicy: { type: "readOnly", networkAccess: false }, approvalPolicy: "never" });
  });

  it("keeps legacy limited mode restricted after model changes and never elevates to standard", async () => {
    await permission("full");
    const created = await host.tasks.createTask({
      title: "旧限目录卡", workspaceId: ws.id,
      firstSession: { profileId: "local", text: "init" },
    }, undefined, undefined, true);
    const s = created.session!;
    await wait(s.id);
    store.updateSession(s.id, { options: { ...s.options, permission: "workspace-write", executionMode: "limited" } });

    const updated = await host.sessions.updateSessionOptions(s.id, { model: "gpt-5.4-mini" });
    expect(updated.options.executionMode).toBe("limited");
    expect(updated.options.permission).toBe("workspace-write");

    await host.sessions.sendMessage(s.id, "验证限目录参数", [], [], { fromPerson: true });
    await wait(s.id);
    expect(turns().at(-1)?.params).toMatchObject({ approvalPolicy: "never", sandboxPolicy: { type: "workspaceWrite" } });
  });

  it("invalidates single-task write exceptions after archive/reopen and keeps effective read-only after reopen", async () => {
    await permission("read-only");
    const created = await host.tasks.createTask({
      title: "维修例外", workspaceId: ws.id,
      executionSetting: { mode: "standard", confirmElevation: true },
    }, undefined, undefined, true);
    expect(effectiveTaskExecution(store, created.task.id)).toMatchObject({ mode: "standard", isException: true });

    await host.tasks.archiveTask(created.task.id);
    await host.tasks.unarchiveTask(created.task.id);
    expect(effectiveTaskExecution(store, created.task.id)).toMatchObject({ mode: "read-only", source: "project", isException: false });
  });
});
