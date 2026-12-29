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
import { codexTaskWorkPermission, effectiveTaskExecution, previewExecutionPolicyChange, readExecutionPolicy, saveExecutionPolicy } from "../../store/execution-policy.js";
import { amoToolsFor } from "../../mcp/tools.js";
import { queueMessagePurpose } from "../../runtime/message-purpose.js";
import { reserveLeadTurn, startLeadTurn } from "../../store/lead-turn.js";
import { bindLeadFixture } from "../botleads/lead.test-support.js";
import { tasksRoutes } from "../tasks/routes.js";
import { configRoutes } from "../config/routes.js";

let root: string, store: Store, host: HostService, servers: FakeServers, ws: Workspace, lead: Task, main: Session;
const profiles: ModelProfile[] = ["local", "backup"].map(id => ({ id, runtime: "codex", label: id, model: null, provider: null }));
const wait = (id: string) => vi.waitFor(() => expect(store.getSession(id)?.status).toBe("idle"));
const turns = () => servers.fakes.get("local")!.calls.filter(c => c.method === "turn/start");
const permission = async (mode: ExecutionMode) => {
  const route = configRoutes(host).find(r => r.path === "/api/execution-policy" && r.method === "PUT")!;
  const value = { ownerBased: true, defaultMode: mode, projects: [] };
  await route.handle({
    method: "PUT", path: "/api/execution-policy", params: {}, query: new URLSearchParams(),
    body: { expected: readExecutionPolicy(store), value, revision: previewExecutionPolicyChange(store, value).revision },
  });
};
const setTaskSetting = async (taskId: string, body: Record<string, unknown>) => {
  const route = tasksRoutes(host).find(r => r.path === "/api/tasks/:id/execution-setting" && r.method === "PUT")!;
  return route.handle({
    method: "PUT", path: `/api/tasks/${taskId}/execution-setting`, params: { id: taskId }, query: new URLSearchParams(), body: { revision: host.tasks.executionSetting(taskId).revision, ...body },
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
  it("invalidates an unsubmitted card's confirmation after switching the project away and back", async () => {
    await permission("standard");
    const draft = { title: "待创建的卡", workspaceId: ws.id, executionSetting: { mode: "full" as const, projectMode: "standard" as const,
      workspaceId: ws.id, confirmElevation: true, revision: host.config.settings().executionPolicyRevision } };
    await permission("read-only");
    await permission("standard");
    await expect(host.tasks.createTask(draft, undefined, undefined, true)).rejects.toThrow(/重新核对/);
    expect(store.listTasks().some(t => t.title === draft.title)).toBe(false);
    draft.executionSetting.revision = host.config.settings().executionPolicyRevision;
    const { task } = await host.tasks.createTask(draft, undefined, undefined, true);
    expect(host.tasks.executionSetting(task.id)).toMatchObject({ effectiveMode: "full", isException: true });
  });

  it("rejects stale project-wide grants including automatic lead writes", () => {
    const value = { projects: [{ workspaceId: ws.id, path: ws.path, mode: "full" as const, leadFollows: true }] };
    expect(() => saveExecutionPolicy(store, { expected: readExecutionPolicy(store), value })).toThrow("更新客户端");
    expect(host.taskFiles.status(main.id).automatic).toBe(false);
  });

  it("retains an older per-command approval preference across model and profile changes", async () => {
    await permission("full");
    const { session } = await host.tasks.createTask({ title: "保留旧审批", workspaceId: ws.id,
      firstSession: { profileId: "local", text: "开始", options: { permission: "ask" } } }, undefined, undefined, true);
    const id = session!.id;
    await wait(id);
    await permission("standard");
    expect((await host.sessions.updateSessionOptions(id, { model: "fake-slow" })).options).toMatchObject({ permission: "ask" });
    expect((await host.sessions.switchProfile(id, { profileId: "backup" })).options).toMatchObject({ permission: "ask" });
    expect((await host.sessions.switchProfile(id, { profileId: "local" })).options).toMatchObject({ permission: "ask" });
    await host.sessions.sendMessage(id, "检查", [], [], { fromPerson: true, desktopInput: true });
    await wait(id);
    expect(turns().at(-1)?.params).toMatchObject({ approvalPolicy: "untrusted", approvalsReviewer: "user", sandboxPolicy: { type: "dangerFullAccess" } });
  });

  it("preserves a standard pin on legacy sessions without executionMode and explains an unsupported restriction", async () => {
    await permission("full");
    const task = store.createTask({ title: "旧会话", workspaceId: ws.id });
    const s = store.createSession({ taskId: task.id, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "local",
      workspaceId: ws.id, title: "", status: "idle", writer: "workbench", runtimeRef: "old", options: { permission: "full-auto", standardPermissionPinned: true } });
    expect(store.getSession(s.id)?.options.standardPermissionPinned).toBe(true);
    expect(host.taskFiles.status(s.id).workMode).toBe("standard");
    await setTaskSetting(task.id, { choice: "standard", confirmElevation: true });
    for (const runtime of ["pi", "antigravity"] as const) {
      const old = store.createSession({ ...s, id: undefined, runtime, runtimeRef: runtime, options: { permission: "full-access" } });
      expect(host.taskFiles.status(old.id).unavailable).toContain("换用兼容渠道");
      expect(host.taskFiles.status(old.id).workMode).toBeUndefined();
    }
  });

  it("rejects stale project and task confirmations even after the original value is restored", async () => {
    await permission("standard");
    const task = store.createTask({ title: "双窗口", workspaceId: ws.id });
    await setTaskSetting(task.id, { choice: "read-only" });
    const stale = host.tasks.executionSetting(task.id).revision;
    await expect(setTaskSetting(task.id, { choice: "standard" })).rejects.toThrow(/本人明确确认/);
    await expect(setTaskSetting(task.id, { choice: "inherit", confirmElevation: true, revision: undefined })).rejects.toThrow(/重新确认/);
    await setTaskSetting(task.id, { choice: "inherit", confirmElevation: true });
    await setTaskSetting(task.id, { choice: "read-only" });
    await expect(setTaskSetting(task.id, { choice: "inherit", revision: stale, confirmElevation: true })).rejects.toThrow(/重新确认/);
    expect(host.tasks.executionSetting(task.id).effectiveMode).toBe("read-only");
    const value = { projects: [{ workspaceId: ws.id, path: ws.path, mode: "read-only" as const }] };
    const revision = previewExecutionPolicyChange(store, value).revision;
    await setTaskSetting(task.id, { choice: "full", confirmElevation: true });
    const put = configRoutes(host).find(r => r.path === "/api/execution-policy" && r.method === "PUT")!;
    await expect(put.handle({ method: "PUT", path: put.path, params: {}, query: new URLSearchParams(), body: { expected: readExecutionPolicy(store), value, revision } })).rejects.toThrow(/更新客户端/);
    expect(host.tasks.executionSetting(task.id).effectiveMode).toBe("full");
    await permission("read-only");
    await permission("standard");
    expect(host.tasks.executionSetting(task.id)).toMatchObject({ effectiveMode: "full", needsReconfirm: false });
    await setTaskSetting(task.id, { choice: "inherit", confirmElevation: true });
    expect(host.tasks.executionSetting(task.id)).toMatchObject({ effectiveMode: undefined, needsReconfirm: false });
  });

  it("does not offer project document edits through a lead", async () => {
    await permission("standard");
    expect(amoToolsFor(host, { sessionId: main.id }).some(t => t.name === "task_patch_propose")).toBe(false);
  });

  it("honours a confirmed task exception on the next desktop work turn and rechecks it on the same thread", async () => {
    await permission("standard");
    const { task, session } = await host.tasks.createTask({
      title: "模型检查", workspaceId: ws.id, firstSession: { profileId: "local", text: "开始" },
    }, undefined, undefined, true);
    const s = session!;
    await wait(s.id);
    const standard = { threadId: s.runtimeRef, sandboxPolicy: { type: "readOnly" }, approvalPolicy: "on-request" };
    const full = { threadId: s.runtimeRef, sandboxPolicy: { type: "dangerFullAccess" }, approvalPolicy: "never" };
    const read = { threadId: s.runtimeRef, sandboxPolicy: { type: "readOnly", networkAccess: false }, approvalPolicy: "never" };
    const send = async (expected: object, overrides = {}) => {
      const count = turns().length;
      await host.sessions.sendMessage(s.id, "继续", [], [], { fromPerson: true, desktopInput: true, ...overrides });
      await wait(s.id);
      expect(turns()).toHaveLength(count + 1);
      expect(turns().at(-1)?.params).toMatchObject(expected);
    };
    expect(turns().at(-1)?.params).toMatchObject(standard);
    await expect(setTaskSetting(task.id, { choice: "full" })).rejects.toThrow(/确认/);
    await setTaskSetting(task.id, { choice: "full", confirmElevation: true });
    expect(codexTaskWorkPermission(store, s, "2000-01-01T00:00:00.000Z")).toBeUndefined();
    expect(codexTaskWorkPermission(store, { ...s, kind: "fork" })).toBeUndefined();
    expect(codexTaskWorkPermission(store, { ...s, startedBy: main.id })).toBeUndefined();
    expect(codexTaskWorkPermission(store, { ...s, options: { permission: "workspace-write", executionMode: "limited" } })).toBeUndefined();
    await send(full);
    await send(read, { purpose: "inquiry" });
    await send(standard, { desktopInput: false });
    await send(full);
    await setTaskSetting(task.id, { choice: "inherit", confirmElevation: true });
    await send(standard);
    await setTaskSetting(task.id, { choice: "full", confirmElevation: true });
    await send(full);
    await host.sessions.updateSessionOptions(s.id, { permission: "workspace-write" });
    expect(store.getSession(s.id)?.options.standardPermissionPinned).toBe(true);
    await send(standard);
    await host.sessions.updateSessionOptions(s.id, { permission: "read-only" });
    await send(read);
  });

  it("immediately tightens an existing writable session B on its next message only when the task itself switches to read-only", async () => {
    await permission("full");
    const created = await host.tasks.createTask({
      title: "普通任务", workspaceId: ws.id,
      firstSession: { profileId: "local", text: "第一步", options: { permission: "full-auto" } },
    }, undefined, undefined, true);
    const sB = created.session!;
    await wait(sB.id);
    expect(turns().at(-1)?.params).toMatchObject({ threadId: sB.runtimeRef, sandboxPolicy: { type: "dangerFullAccess" } });

    await permission("read-only");
    await host.sessions.sendMessage(sB.id, "已有会话保持原档位", [], [], { fromPerson: true });
    await wait(sB.id);
    expect(turns().at(-1)?.params).toMatchObject({ threadId: sB.runtimeRef, sandboxPolicy: { type: "dangerFullAccess" } });
    await setTaskSetting(created.task.id, { choice: "read-only" });
    await host.sessions.sendMessage(sB.id, "任务只读后继续发", [], [], { fromPerson: true });
    await wait(sB.id);
    expect(turns().at(-1)?.params).toMatchObject({ threadId: sB.runtimeRef, sandboxPolicy: { type: "readOnly", networkAccess: false }, approvalPolicy: "never" });
  });

  it("pauses a queued execution elevation batch when the parent switches to read-only and never applies it once idle", async () => {
    await permission("standard");
    const { s, taskId } = await dispatch("busy-card");
    const setStatus = (status: "running" | "idle") => host.publish({ type: "session.upserted", session: store.updateSession(s.id, { status }) });
    setStatus("running");

    const before = host.taskPlans.execution.view(lead.id);
    const queued = host.taskPlans.execution.change(lead.id, { action: "apply", revision: before.revision, ids: [taskId], mode: "full", future: true });
    expect(queued.pending?.ids).toEqual([taskId]);

    await setTaskSetting(lead.id, { choice: "read-only" });
    expect(host.taskPlans.execution.view(lead.id).pending?.reason).toMatch(/只读|变化/);

    setStatus("idle");
    await new Promise(r => setTimeout(r, 40));
    // Must stay paused/unapplied — neither the card nor the tree future grant may become full.
    expect(host.taskPlans.execution.view(lead.id).pending?.reason).toBeTruthy();
    expect(host.taskPlans.execution.view(lead.id).future).toBeUndefined();
    expect(store.getSession(s.id)?.options.permission).not.toBe("full-auto");
  });

  it("refuses old direct document approvals after the role change", async () => {
    await setTaskSetting(lead.id, { choice: "read-only" });
    expect(() => host.taskFiles.decide(main.id, "old", { decision: "apply" })).toThrow("停用");
    expect(readFileSync(join(root, "README.md"), "utf8")).toContain("hello world");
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
      executionSetting: { mode: "standard", confirmElevation: true, workspaceId: ws.id, revision: host.config.settings().executionPolicyRevision },
    }, undefined, undefined, true);
    expect(effectiveTaskExecution(store, created.task.id)).toMatchObject({ mode: "standard", isException: true });

    await host.tasks.archiveTask(created.task.id);
    await host.tasks.unarchiveTask(created.task.id);
    expect(effectiveTaskExecution(store, created.task.id)).toMatchObject({ mode: undefined, source: undefined, isException: false });
  });
});
