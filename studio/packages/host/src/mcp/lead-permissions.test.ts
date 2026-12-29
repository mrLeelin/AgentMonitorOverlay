import { mkdtempSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { setTaskExecutionPermission } from "../store/task-execution-permission.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ModelProfile } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { CodexRuntime } from "../host-runtimes.js";
import { FakeServers } from "../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../service.js";
import { Store } from "../store/store.js";
import { roleCard } from "../features/guide/role.js";
import { bindLeadFixture } from "../features/botleads/lead.test-support.js";
import { amoToolsFor } from "./tools.js";

const PROFILES: ModelProfile[] = [{ id: "test", label: "测试", runtime: "codex", provider: null, model: "test-model" }];
let root: string;
let store: Store;
let servers: FakeServers;
let service: HostService;
let taskId: string;
let sessionId: string;
let topicSessionId: string;
const appoint = () => {
  store.updateTask(taskId, { lead: true });
  return bindLeadFixture(service, store.getSession(sessionId)!);
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-lead-permissions-"));
  store = new Store(join(root, "studio.db"));
  servers = new FakeServers(PROFILES);
  service = new HostService(store, new CodexRuntime({ store, servers, profiles: PROFILES }), PROFILES);
  const workspace = store.addWorkspace({ name: "测试", path: root });
  const topic = service.topics.createTopic({ title: "测试专题" });
  taskId = store.createTask({ title: "分配工作", workspaceId: workspace.id, topicId: topic.id }).id;
  const base = { parentId: null, kind: "main" as const, runtime: "codex" as const, profileId: "test", workspaceId: workspace.id, title: "", status: "idle" as const, writer: "workbench" as const, runtimeRef: null };
  sessionId = store.createSession({ ...base, taskId, topicId: null }).id;
  topicSessionId = store.createSession({ ...base, taskId: null, topicId: topic.id }).id;
});

afterEach(async () => {
  await servers.close();
  store.close();
  removeTempDir(root);
});

describe("主控文件只读、分配工作与管理任务画布", () => {
  it("preserves the appointment while denying direct writes", async () => {
    appoint();
    for (const permission of ["workspace-write", "full-auto"]) {
      await expect(service.sessions.updateSessionOptions(sessionId, { permission })).rejects.toThrow(/主控/);
      expect(store.getSession(sessionId)?.options.permission).toBe("read-only");
      expect(service.botLeads.assertManagementSession(sessionId).sessionId).toBe(sessionId);
    }
    store.updateSession(sessionId, { status: "running" });
    await expect(service.sessions.updateSessionOptions(sessionId, { permission: "workspace-write" })).rejects.toThrow(/主控/);
    store.updateSession(sessionId, { status: "idle" });
    store.archiveSubtree(sessionId);
    await expect(service.sessions.updateSessionOptions(sessionId, { permission: "full-auto" })).rejects.toThrow(/现任主控/);
  });

  it("validates task_git paths, staging, partial staging, and commit for writable execution cards while blocking leads", async () => {
    const manager = store.createTask({ title: "主控", workspaceId: store.getTask(taskId)!.workspaceId, topicId: store.getTask(taskId)!.topicId, lead: true, leadMode: "local" }).id;
    store.updateTask(taskId, { managerTaskId: manager });
    setTaskExecutionPermission(store, taskId, "workspace-write");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true }).trim();
    git("init", "-q");
    git("config", "user.name", "AMO Test");
    git("config", "user.email", "test@example.invalid");
    git("config", "commit.gpgsign", "false");
    writeFileSync(join(root, ".gitignore"), "fixture.cs\n");
    writeFileSync(join(root, "fixture.cs"), "test");
    git("add", ".gitignore");
    git("commit", "-qm", "base");
    writeFileSync(join(root, "other"), "unrelated");
    git("add", "other");
    const tool = amoToolsFor(service, { sessionId }).find(t => t.name === "task_git")!;
    for (const path of ["../file", ".git/config", ".", "*", ":(top)other"]) expect((await tool.run({ action: "stage", paths: [path] })).isError).toBe(true);
    const paths = ["fixture.cs"];
    expect((await tool.run({ action: "stage", paths, force: true })).isError).toBeFalsy();
    expect(git("diff", "--cached", "--name-only")).toBe("fixture.cs\nother");
    writeFileSync(join(root, "fixture.cs"), "another change");
    expect((await tool.run({ action: "commit", paths, message: "partial" })).isError).toBe(true);
    expect(git("show", ":fixture.cs")).toBe("test");
    writeFileSync(join(root, "fixture.cs"), "test");
    expect((await tool.run({ action: "commit", paths, message: "only fixture" })).isError).toBeFalsy();
    expect(git("show", "--pretty=", "--name-only", "HEAD")).toBe("fixture.cs");
    expect(git("diff", "--cached", "--name-only")).toBe("other");
    store.archiveSubtree(sessionId);
    expect((await tool.run({ action: "stage", paths })).isError).toBe(true);
  });

  it("rechecks workspace-write for an execution card even for a cached Git tool", async () => {
    const manager = store.createTask({ title: "主控", workspaceId: store.getTask(taskId)!.workspaceId, topicId: store.getTask(taskId)!.topicId, lead: true }).id;
    store.updateTask(taskId, { managerTaskId: manager });
    setTaskExecutionPermission(store, taskId, "workspace-write");
    const tool = amoToolsFor(service, { sessionId }).find(t => t.name === "task_git")!;
    setTaskExecutionPermission(store, taskId, "read-only");
    expect((await tool.run({ action: "stage", paths: ["test"] })).isError).toBe(true);
    expect(amoToolsFor(service, { sessionId }).some(t => t.name === "task_git")).toBe(false);
  });

  it("preserves a local coordinator's identity, blocks lead task_git, and refuses an old session's settings", async () => {
    const original = store.getSession(sessionId)!;
    store.updateTask(taskId, { lead: true, leadMode: "local" });
    store.updateSession(sessionId, { runtimeRef: "local", options: { permission: "read-only" } });
    store.setKv(`codex-lead-readonly:${sessionId}`, "local");
    const old = store.createSession({ taskId, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "test", workspaceId: original.workspaceId,
      title: "历史会话", status: "idle", writer: "workbench", runtimeRef: "old" });
    await expect(service.sessions.updateSessionOptions(old.id, { permission: "full-auto" })).rejects.toThrow(/历史会话/);
    for (const permission of ["workspace-write", "full-auto"]) {
      await expect(service.sessions.updateSessionOptions(sessionId, { permission })).rejects.toThrow(/主控/);
      expect(amoToolsFor(service, { sessionId }).some(t => t.name === "task_git")).toBe(false);
    }
  });
  it("exposes management tools without approval while keeping execution and settings tools hidden", async () => {
    appoint();
    const tools = amoToolsFor(service, { sessionId });
    expect(tools.filter((t) => !t.readOnly).map((t) => t.name).sort()).toEqual([
      "bot_ask", "bot_collaborate", "bot_contact", "bot_peer_reply", "bot_work_item_reassign", "canvas_arrange", "canvas_callout", "canvas_callout_close", "canvas_color", "canvas_depend", "canvas_group_create", "canvas_item_update", "canvas_items_post", "canvas_move", "canvas_place",
      "checklist_check", "context_adopt", "context_apply", "context_publish", "context_save", "decision_request", "handoff_submit", "lead_operation", "mailbox_read", "mailbox_send", "plan_review", "task_command_recovery", "task_decision_answer", "task_describe", "task_holder_set", "task_manager_set", "task_message", "task_network_access", "task_note_add", "task_plan_propose", "task_review_result", "task_submit_result", "task_update", "task_worker_review", "topic_doc_write", "topic_memory_save",
    ]);
    expect(tools.every((t) => t.autoApprove)).toBe(true);
    expect(tools.some((t) => t.name === "topic_docs")).toBe(true);
    expect(tools.some((t) => t.name === "project_context")).toBe(true);
    expect(await tools.find((t) => t.name === "task_describe")!.run({ description: "让执行任务修复导入" })).not.toHaveProperty("isError", true);
    expect(store.getTask(taskId)?.description).toBe("让执行任务修复导入");
    expect(await tools.find((t) => t.name === "mailbox_read")!.run({})).not.toHaveProperty("isError", true);
    expect(roleCard(service, sessionId)).toContain("本地文件只读");
    expect(roleCard(service, sessionId)).toContain("task_review_result");
  });

  it("keeps archive tools out of delegated sessions and rechecks cached tools after assignment", async () => {
    const main = store.getSession(sessionId)!;
    const delegated = store.createSession({ ...main, id: undefined, startedBy: main.id });
    const pi = store.createSession({ ...main, id: undefined, runtime: "pi" });
    const names = ["task_archive", "topic_archive"];
    for (const session of [delegated, pi]) {
      expect(amoToolsFor(service, { sessionId: session.id }).filter(t => names.includes(t.name))).toEqual([]);
    }
    const cached = amoToolsFor(service, { sessionId }).filter(t => names.includes(t.name));
    expect(cached).toHaveLength(2);
    const lead = store.createTask({ title: "管理", workspaceId: main.workspaceId, topicId: store.getTask(taskId)!.topicId, lead: true });
    store.updateTask(taskId, { managerTaskId: lead.id });
    for (const tool of cached) {
      expect(tool.autoApprove).toBe(false);
      expect((await tool.run({ taskId: lead.id, topicId: lead.topicId })).content[0]?.text).toContain("独立主会话");
    }
    expect(store.getTask(lead.id)?.archivedAt).toBeNull();
  });

  it("refuses cached write tools immediately after the task becomes a lead", async () => {
    const cached = amoToolsFor(service, { sessionId });
    store.updateTask(taskId, { lead: true });
    for (const name of ["session_start", "session_send", "session_archive", "task_archive", "topic_archive", "prompt_template_save", "duty_save", "bot_create", "bot_folder_create", "bot_folder_move", "mcp_server_save"]) {
      const result = await cached.find((t) => t.name === name)!.run({});
      expect(result.isError, name).toBe(true);
      expect(result.content[0]?.text, name).toContain("待绑定机器人");
    }
    expect(service.collab.taskNotes(taskId)).toEqual([]);
  });

  it("also restricts forks and subagents in a lead task", () => {
    const main = appoint();
    for (const kind of ["fork", "sub"] as const) {
      const session = store.createSession({ ...main, id: undefined, kind, parentId: sessionId, runtimeRef: null });
      const tools = amoToolsFor(service, { sessionId: session.id });
      expect(tools.some((t) => t.name === "session_start")).toBe(false);
      expect(tools.some((t) => t.name === "canvas_move")).toBe(false);
    }
  });

  it("manages task metadata and Studio documents within its topic without changing role or permissions", async () => {
    appoint();
    const lead = store.getTask(taskId)!;
    const worker = store.createTask({ title: "实现", workspaceId: lead.workspaceId, topicId: lead.topicId, managerTaskId: lead.id });
    const otherTopic = service.topics.createTopic({ title: "其他专题" });
    const outside = store.createTask({ title: "外部", workspaceId: lead.workspaceId, topicId: otherTopic.id });
    const tools = amoToolsFor(service, { sessionId });
    const update = tools.find((t) => t.name === "task_update")!;
    expect(await update.run({ taskId: worker.id, title: "修复导入", column: "review", lead: true })).not.toHaveProperty("isError", true);
    expect(store.getTask(worker.id)).toMatchObject({ title: "修复导入", column: "review" });
    expect(store.getTask(worker.id)?.lead).not.toBe(true);
    expect(await update.run({ taskId: outside.id, column: "done" })).toHaveProperty("isError", true);
    expect(await update.run({ title: " " })).toHaveProperty("isError", true);
    expect(await update.run({})).toHaveProperty("isError", true);
    const doc = service.topicDocs.create(otherTopic.id, { title: "外部文档", body: "原文" });
    const writeDoc = tools.find((t) => t.name === "topic_doc_write")!;
    expect(await writeDoc.run({ title: "协调计划", body: "先验证再实现" })).not.toHaveProperty("isError", true);
    expect(await writeDoc.run({ docId: doc.id, body: "越界" })).toHaveProperty("isError", true);
    expect(service.topicDocs.get(doc.id).body).toBe("原文");
    expect(await update.run({ taskId: worker.id, topicId: otherTopic.id })).toHaveProperty("isError", true);
    expect(store.getTask(worker.id)?.topicId).toBe(lead.topicId);
    service.tasks.setManager(worker.id, null);
    expect(await update.run({ taskId: worker.id, column: "done" })).toHaveProperty("isError", true);
  });

  it("rejects pre-appointment handles and allows the designated session to mutate the canvas", async () => {
    const cached = amoToolsFor(service, { sessionId });
    expect(cached.find((t) => t.name === "canvas_group_create")?.autoApprove).toBe(false);
    expect(cached.find((t) => t.name === "task_update")?.autoApprove).toBe(false);
    const task = store.getTask(taskId)!;
    const sibling = store.createTask({ title: "其他任务", workspaceId: task.workspaceId, topicId: task.topicId });
    expect(await cached.find((t) => t.name === "task_update")!.run({ taskId: sibling.id, column: "done" })).toHaveProperty("isError", true);
    store.updateTask(taskId, { lead: true });
    const next = bindLeadFixture(service, store.createSession({ ...store.getSession(sessionId)!, id: undefined }));
    expect(await cached.find((t) => t.name === "canvas_group_create")!.run({ title: "旧窗口" })).toHaveProperty("isError", true);
    const current = amoToolsFor(service, { sessionId: next.id });
    expect(await current.find((t) => t.name === "canvas_group_create")!.run({ title: "本周计划" })).not.toHaveProperty("isError", true);
    expect(service.canvases.canvas(task.topicId!).groups[0]?.title).toBe("本周计划");
    expect(await current.find((t) => t.name === "canvas_place")!.run({ taskId })).not.toHaveProperty("isError", true);
    expect(await current.find((t) => t.name === "canvas_color")!.run({ target: taskId, color: "blue" })).not.toHaveProperty("isError", true);
    expect(service.canvases.canvas(task.topicId!).nodes[0]?.color).toBe("blue");
  });

  it("keeps execution and topic sessions unchanged and anonymous writes refused", async () => {
    const worker = amoToolsFor(service, { sessionId });
    expect(worker.some((t) => t.name === "session_start")).toBe(true);
    expect(await worker.find((t) => t.name === "task_note_add")!.run({ text: "执行进度" })).not.toHaveProperty("isError", true);
    const topic = amoToolsFor(service, { sessionId: topicSessionId });
    expect(await topic.find((t) => t.name === "topic_doc_write")!.run({ title: "方案", body: "内容" })).not.toHaveProperty("isError", true);
    const anonymous = amoToolsFor(service, null);
    expect(await anonymous.find((t) => t.name === "topic_doc_write")!.run({ title: "绕过", body: "内容" })).toHaveProperty("isError", true);
  });
});
