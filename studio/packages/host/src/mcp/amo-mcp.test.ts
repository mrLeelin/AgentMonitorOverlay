import { execFileSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ModelProfile, Session, Task } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { bindLeadFixture } from "../features/botleads/lead.test-support.js";
import { startHostServer, type HostServer } from "../http/server.js";
import { CodexRuntime } from "../host-runtimes.js";
import { FakeServers } from "../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../service.js";
import { Store } from "../store/store.js";
import { McpIdentities, MCP_SESSION_HEADER } from "./identity.js";
import { requiredDeliveryTools, verifyHttpDeliveryTools } from "../runtime/delivery-tools.js";
import { CONTEXT_BINDING_PREFIX } from "../store/kv-keys.js";
import { setTaskExecutionPermission } from "../store/task-execution-permission.js";

// The AMO MCP over HTTP with the official MCP client: tools, read-only annotations, auth, and what each tool returns.

const PROFILES: ModelProfile[] = [{ id: "p-ds", label: "DS", runtime: "codex", provider: "amo-ds", model: "ds-model" },
  { id: "p-dsh", label: "DSH", runtime: "dsh", provider: null, model: "dsh-model" }];
const TOKEN = "test-host-token";
const MCP_TOKEN = "test-mcp-token";
let root: string;
let store: Store;
let servers: FakeServers;
let http: HostServer;
let service: HostService;
let importTask: Task;
let configTask: Task;
let topicId: string;
let identities: McpIdentities;
let mainSessionId: string;
let configSessionId: string;

async function connect(token = TOKEN, sessionToken?: string): Promise<Client> {
  const client = new Client({ name: "amo-test", version: "0" });
  const headers: Record<string, string> = { authorization: `Bearer ${token}`, ...(sessionToken ? { [MCP_SESSION_HEADER]: sessionToken } : {}) };
  await client.connect(new StreamableHTTPClientTransport(new URL(`${http.url}/mcp`), { requestInit: { headers } }));
  return client;
}
const call = async (client: Client, name: string, args: Record<string, unknown> = {}) => {
  const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
  return { ...r, data: r.isError ? null : JSON.parse(r.content.at(-1)!.text) };
};
/** A tool that answers in text (the role card, the guide). */
const text = async (client: Client, name: string, args: Record<string, unknown> = {}) => {
  const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
  return { text: r.content[0]!.text, isError: r.isError === true };
};

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-mcp-"));
  mkdirSync(join(root, "alpha"));
  mkdirSync(join(root, "beta"));
  store = new Store(join(root, "studio.db"));
  servers = new FakeServers(PROFILES);
  service = new HostService(store, new CodexRuntime({ store, servers, profiles: PROFILES }), PROFILES);
  identities = new McpIdentities(store);
  http = await startHostServer({ service, token: TOKEN, mcpToken: MCP_TOKEN, mcpIdentities: identities });

  const alpha = service.projects.addWorkspace({ path: join(root, "alpha") });
  const beta = service.projects.addWorkspace({ path: join(root, "beta") });
  topicId = service.topics.createTopic({ title: "导入专题" }).id;
  importTask = store.createTask({ title: "导入重试", workspaceId: alpha.id, topicId });
  configTask = store.createTask({ title: "统一配置键", workspaceId: beta.id, topicId, column: "doing" });
  const main = store.createSession({ taskId: importTask.id, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "p-ds", workspaceId: alpha.id, title: "计划", status: "awaiting-approval", writer: "workbench", runtimeRef: "t1" });
  mainSessionId = main.id;
  store.createSession({ taskId: importTask.id, topicId: null, parentId: main.id, kind: "fork", runtime: "codex", profileId: "p-ds", workspaceId: alpha.id, title: "退避方案", status: "idle", writer: "workbench", runtimeRef: "t2" });
  store.appendItem({ id: "i1", sessionId: main.id, createdAt: new Date().toISOString(), type: "agent", markdown: "x".repeat(400), streaming: false });
  configSessionId = store.createSession({ taskId: configTask.id, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "p-ds", workspaceId: beta.id, title: "", status: "idle", writer: "workbench", runtimeRef: "t3" }).id;
  const canvas = service.canvases.canvas(topicId);
  const saved = service.canvases.saveCanvas(topicId, {
    ...canvas,
    groups: [{ id: "g1", title: "导入", workspaceId: alpha.id, rect: { x: 0, y: 0, w: 400, h: 300 } }],
    nodes: [
      { id: "n1", kind: "task", taskId: importTask.id, groupId: "g1", pos: { x: 10, y: 40 } },
      { id: "n2", kind: "task", taskId: configTask.id, groupId: null, pos: { x: 600, y: 40 } },
    ],
  });
  store.putCanvas({ ...saved, edges: [{ id: "e1", kind: "depends", from: configTask.id, to: importTask.id }] });
});

afterAll(async () => {
  await http?.close();
  await servers?.close();
  store?.close();
  if (root) removeTempDir(root);
});

describe("AMO MCP", () => {
  it("describes automatic local filing, personal review and team acceptance consistently on the wire", async () => {
    const client = await connect();
    try {
      const { tools } = await client.listTools();
      const texts = [client.getInstructions(), ...["task_submit_result", "task_review_result"].map(name => tools.find(t => t.name === name)?.description)];
      for (const text of texts) {
        expect(text).toContain("automatically completes eligible local root deliveries");
        expect(text).toContain("If personal review is required");
        expect(text).toContain("Team tickets still require business acceptance");
        expect(text).not.toMatch(/root lead's final [^.]+in review until/i);
      }
    } finally { await client.close(); }
  });

  it("verifies the configured HTTP catalog and rejects an anonymous or different session's catalog", async () => {
    const session = store.getSession(mainSessionId)!;
    const endpoint = { url: `${http.url}/mcp`, token: MCP_TOKEN };
    const required = ["task_get", "task_submit_result", "context_get", "context_adopt"];
    await expect(verifyHttpDeliveryTools(required, endpoint, identities.tokenFor(session.id), session)).resolves.toBeUndefined();
    await expect(verifyHttpDeliveryTools(required, endpoint, identities.tokenFor(session.id), session, () => [...required, "missing_tool"])).rejects.toThrow(/missing_tool/);
    await expect(verifyHttpDeliveryTools(required, endpoint, identities.issue(), session)).rejects.toThrow(/会话身份未确认/);
    await expect(verifyHttpDeliveryTools(required, endpoint, identities.tokenFor(configSessionId), session)).rejects.toThrow(/会话身份未确认/);

    const isolated = new Store(":memory:");
    try {
      const ws = isolated.addWorkspace({ name: "isolated", path: root });
      const lead = isolated.createTask({ title: "主控", lead: true, workspaceId: ws.id });
      const worker = isolated.createTask({ title: "失效绑定执行", managerTaskId: lead.id, workspaceId: ws.id });
      const workerSession: Session = { ...session, id: "s-isolated", taskId: worker.id, workspaceId: ws.id };
      isolated.setKv(CONTEXT_BINDING_PREFIX + worker.id, JSON.stringify({ contextId: "ctx-1", version: 1, invalidatedAt: new Date().toISOString() }));
      expect(requiredDeliveryTools(isolated, workerSession)).toEqual(["task_get", "task_submit_result"]);
      isolated.setKv(CONTEXT_BINDING_PREFIX + worker.id, JSON.stringify({ contextId: "ctx-1", version: 1 }));
      expect(requiredDeliveryTools(isolated, workerSession)).toEqual(["task_get", "task_submit_result", "context_get", "context_adopt"]);
    } finally {
      isolated.close();
    }
  });

  it("lists read-only tools and management tools for the caller", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect((await call(client, "session_wait", { sessionIds: [mainSessionId] })).isError).toBe(true);
    expect(tools.map((t) => t.name).sort()).toEqual([
      "amo_guide", "amo_whoami", "board_list", "bot_ask", "bot_collaborate", "bot_create", "bot_folder_create", "bot_folder_list", "bot_folder_move", "bot_suggestion_status", "canvas_arrange", "canvas_callout", "canvas_callout_close", "canvas_color", "canvas_depend", "canvas_group_create", "canvas_item_update", "canvas_items_post", "canvas_move", "canvas_place", "canvas_read", "checklist_check", "context_adopt", "context_apply", "context_get", "context_publish", "context_save", "decision_request", "duty_list", "duty_save", "duty_stop", "git_history", "gorilla_dm_send", "gorilla_group_inbox", "gorilla_group_members", "gorilla_group_send", "gorilla_group_watch", "gorilla_people_find", "handoff_submit", "list_file_marks",
      "mailbox_read", "mailbox_send", "mcp_server_list", "mcp_server_save", "plan_review", "project_context", "prompt_template_delete", "prompt_template_list", "prompt_template_save", "review_open", "session_archive", "session_routes", "session_send", "session_start", "session_switch_worktree", "session_tree", "session_wait", "task_archive", "task_bots", "task_command_recovery", "task_decision_answer", "task_describe", "task_get", "task_holder_set", "task_lead_bots", "task_management", "task_manager_set", "task_message", "task_network_access", "task_note_add", "task_plan_models", "task_plan_propose", "task_read_reply", "task_read_result", "task_review_result", "task_set_lead", "task_submit_result", "task_update", "task_worker_review", "task_workflow", "topic_archive", "topic_doc_write", "topic_docs", "topic_get", "topic_list", "topic_memory_get", "topic_memory_history", "topic_memory_save", "topic_memory_search", "view_open",
    ]);
    expect(tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name).sort()).toEqual([
      "amo_guide", "amo_whoami", "board_list", "bot_folder_list", "bot_suggestion_status", "canvas_read", "context_get", "duty_list", "git_history", "gorilla_group_inbox", "gorilla_group_members", "gorilla_people_find", "list_file_marks", "mcp_server_list", "project_context", "prompt_template_list", "session_routes", "session_tree", "session_wait", "task_bots", "task_get", "task_lead_bots", "task_management", "task_plan_models", "task_read_reply", "task_read_result", "task_workflow", "topic_docs", "topic_get", "topic_list", "topic_memory_get", "topic_memory_history", "topic_memory_search",
    ]);
    await client.close();
  });

  it("creates a scoped Bot across projects and shares sidebar folders with Studio", async () => {
    const client = await connect(MCP_TOKEN, identities.tokenFor(mainSessionId));
    const reader = await connect();
    const request = { name: "专职策划", purpose: "只读核对游戏设计", project: "beta", workProjects: ["beta"], permission: "read-only" };
    const sidebar = async (body: unknown) => {
      const response = await fetch(http.url + "/api/bot-folders", { method: "POST", headers: { authorization: "Bearer " + TOKEN, "content-type": "application/json" }, body: JSON.stringify(body) });
      return response;
    };
    try {
      for (const invalid of [{ currentProject: true }, { project: "missing" }, { workProjects: [] }, { workProjects: ["missing"] }, { permission: "full-access" }]) {
        expect((await text(client, "bot_create", { ...request, ...invalid })).isError).toBe(true);
      }
      const bot = (await call(client, "bot_create", request)).data;
      expect(bot).toMatchObject({ status: "created", workspaceId: configTask.workspaceId, workProjectIds: [configTask.workspaceId], permission: "read-only" });
      expect(service.bots.bot(bot.id)).toMatchObject({ homeSessionId: null, preferences: { workProjectIds: [configTask.workspaceId] } });
      expect((await call(client, "bot_create", { ...request, project: configTask.workspaceId })).data.status).toBe("existing");
      expect((await text(client, "bot_create", { ...request, workProjects: ["alpha", "beta"] })).isError).toBe(true);
      service.projects.updateWorkspace(configTask.workspaceId, { allowedBotIds: [bot.id] });
      try {
        expect(await text(client, "bot_create", { ...request, name: "未授权成员" })).toMatchObject({ isError: true, text: expect.stringContaining("未授权") });
        expect(service.bots.folderRoster().some(item => item.name === "未授权成员")).toBe(false);
      } finally {
        service.projects.updateWorkspace(configTask.workspaceId, { allowedBotIds: [] });
      }
      for (const [name, args] of [["bot_folder_list", {}], ["bot_folder_create", { name: "开发" }], ["bot_folder_move", { bot: bot.id, folder: null }]] as const) {
        expect((await text(reader, name, args)).isError).toBe(true);
      }
      const first = (await call(client, "bot_folder_create", { name: "开发" })).data;
      expect(first.status).toBe("created");
      expect((await call(client, "bot_folder_create", { name: "开发" })).data).toEqual({ ...first, status: "existing" });
      const move = { bot: request.name, folder: "开发" };
      expect((await call(client, "bot_folder_move", move)).data).toMatchObject({ status: "moved", folderId: first.folder.id });
      expect((await call(client, "bot_folder_move", { bot: bot.id, folder: first.folder.id })).data.status).toBe("unchanged");
      expect((await text(client, "bot_folder_move", { ...move, folder: "未知" })).isError).toBe(true);
      const legacy = { action: "import", folders: [{ id: "old", name: "旧文件夹", color: "#123456", collapsed: true, botIds: [bot.id] }] };
      const rows = await (await sidebar(legacy)).json();
      expect(rows).toEqual([{ ...first.folder, botIds: [bot.id] }, { ...legacy.folders[0], botIds: [] }]);
      expect((await sidebar({ action: "update", id: first.folder.id, expected: first.folder, name: "覆盖", color: "#000000", botIds: [] })).status).toBe(409);
      expect((await sidebar({ action: "move", botId: bot.id, folderId: "old" })).ok).toBe(true);
      const saved = (await call(client, "bot_folder_list")).data;
      expect(saved.folders).toEqual([first.folder, legacy.folders[0]]);
      expect(saved.bots).toContainEqual({ id: bot.id, name: request.name });
      expect((await call(client, "bot_folder_move", { bot: bot.id, folder: null })).data.folderId).toBeNull();
      expect(await (await sidebar(legacy)).json()).toEqual([first.folder, { ...legacy.folders[0], botIds: [] }]);
      expect((await sidebar({ action: "create", name: "开发" })).ok).toBe(true);
      expect(await text(client, "bot_folder_move", move)).toMatchObject({ isError: true, text: expect.stringContaining("重名") });
      expect((await call(client, "bot_folder_move", { ...move, folder: first.folder.id })).data.folderId).toBe(first.folder.id);
      await service.bots.remove(bot.id);
      expect((await call(client, "bot_folder_list")).data.folders[0].botIds).toEqual([]);
    } finally {
      await reader.close();
      await client.close();
    }
  });

  it("creates local Bots with a bounded receipt and never overwrites a name on retry", async () => {
    const client = await connect(MCP_TOKEN, identities.tokenFor(mainSessionId));
    const reader = await connect();
    const request = { name: "校对Ａ", purpose: "核对改动说明" };
    const before = service.bots.list().length;
    try {
      expect((await reader.callTool({ name: "bot_create", arguments: request })).isError).toBe(true);
      expect((await client.listTools()).tools.find(t => t.name === "bot_create")?.annotations?.readOnlyHint).toBe(false);
      const first = await call(client, "bot_create", request);
      expect(first.data).toEqual({ status: "created", id: expect.any(String), name: request.name, profileId: "p-ds", channel: "DS",
        model: null, effort: null, fast: null, permission: "read-only", workspaceId: null, enabled: true });
      const retry = await call(client, "bot_create", { ...request, name: "校对a" });
      expect(retry.data).toEqual({ ...first.data, status: "existing" });
      const conflict = await text(client, "bot_create", { ...request, purpose: "不同职责" });
      expect(conflict).toMatchObject({ isError: true, text: expect.stringContaining("未覆盖") });
      expect(service.bots.bot(first.data.id)).toMatchObject({ ...request, memory: "", homeSessionId: null, taskId: null });
      expect((await text(client, "bot_create", { ...request, name: "错误型号", model: "p-ds/nonexistent" })).isError).toBe(true);
      const second = { name: "查验员", purpose: "检查附件", currentProject: true, model: "p-ds/ds-model" };
      const receipts = await Promise.all([call(client, "bot_create", second), call(client, "bot_create", second)]);
      expect(receipts.map(r => r.data.status).sort()).toEqual(["created", "existing"]);
      expect(receipts[0]!.data.id).toBe(receipts[1]!.data.id);
      expect(receipts[0]!.data).toMatchObject({ name: "查验员", profileId: "p-ds", model: "ds-model", workspaceId: importTask.workspaceId });
      expect(service.bots.list()).toHaveLength(before + 2);
    } finally {
      await reader.close();
      await client.close();
    }
  });

  it("exposes route discovery and launches an AMO peer through the session-bound MCP transport", async () => {
    const saved = service.config.routingConfig();
    const own = store.createTask({ title: "会话路由", workspaceId: importTask.workspaceId });
    const session = store.createSession({ ...store.getSession(mainSessionId)!, id: undefined, taskId: own.id, status: "idle", runtimeRef: null });
    const client = await connect(MCP_TOKEN, identities.tokenFor(session.id));
    try {
      service.config.updateSettings({ routingConfig: {
        behaviors: [{ id: "check", key: "review", name: "审查", description: "复核结果" }],
        groups: [{ id: "daily", name: "开发", lanes: [{ id: "plain", profileId: "p-ds", model: "ds-model", behaviorIds: ["check"] }] }],
        defaultGroupId: "daily",
      } });
      const start = (await client.listTools()).tools.find(t => t.name === "session_start")!;
      expect(start.inputSchema.properties).toHaveProperty("route");
      expect(start.inputSchema.properties).not.toHaveProperty("setup");
      const direct = await call(client, "session_start", { model: "DS", text: "独立核查", permission: "read-only", report: true });
      expect(direct.data).toMatchObject({ permission: "read-only", report: true });
      expect(direct.data).not.toHaveProperty("route");
      expect(store.getSession(direct.data.sessionId)).toMatchObject({ taskId: own.id, profileId: "p-ds", startedBy: session.id, reportTo: session.id });
      expect((await call(client, "session_routes")).data).toMatchObject({ group: { id: "daily" }, routes: [{ route: "review", model: "ds-model" }, { route: "fallback" }] });
      const peer = await call(client, "session_start", { route: "review", text: "复核结果", permission: "read-only" });
      expect(peer.data).toMatchObject({ route: "review", model: "DS/ds-model", permission: "read-only" });
      expect(store.getSession(peer.data.sessionId)).toMatchObject({ taskId: own.id, startedBy: session.id });
      const sessionIds = [direct.data.sessionId, peer.data.sessionId];
      const results = await call(client, "session_wait", { sessionIds, mode: "all", timeoutMs: 3000 });
      expect(results.data).toMatchObject({ ready: true, timedOut: false, sessions: [
        { sessionId: sessionIds[0], done: true, outcome: "completed", itemId: expect.any(String) },
        { sessionId: sessionIds[1], done: true, outcome: "completed" },
      ] });
      expect(results.data.sessions[1]).not.toHaveProperty("itemId");
      const full = await call(client, "task_read_reply", { itemId: results.data.sessions[0].itemId });
      expect(full.data.text).toContain(results.data.sessions[0].preview);
      expect((await call(client, "session_wait", { sessionIds: [mainSessionId] })).isError).toBe(true);
    } finally {
      service.config.updateSettings({ routingConfig: saved });
      await client.close();
      await service.tasks.archiveTask(own.id);
    }
  });

  it("reads committed history for a read-only session in its own checkout", async () => {
    const repo = join(root, "history-repo");
    const cwd = join(repo, "project");
    mkdirSync(cwd, { recursive: true });
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=AMO", "-c", "user.email=amo@test.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: repo, encoding: "utf8", windowsHide: true });
    git("init", "-q", "-b", "main");
    git("config", "core.autocrlf", "false");
    git("config", "diff.external", "this-diff-program-must-not-run");
    writeFileSync(join(cwd, "source.txt"), "committed source\n");
    for (const path of ["Alpha", "新版"]) {
      mkdirSync(join(cwd, path));
      writeFileSync(join(cwd, path, "Reward.cs"), "class Reward {}");
    }
    writeFileSync(join(repo, "Reward.cs"), "not in project");
    const longFile = "unrelated source line\r\n".repeat(1200) + "void Load()\r\n关闭\r\nvoid Load()";
    writeFileSync(join(cwd, "long.cs"), longFile);
    writeFileSync(join(repo, "outside.txt"), "outside project\n");
    git("add", ".");
    git("commit", "-qm", "base source");
    git("branch", "dev");
    writeFileSync(join(repo, "outside.txt"), "outside change\n");
    git("commit", "-qam", "outside only");
    writeFileSync(join(cwd, "source.txt"), "working copy only\n");
    writeFileSync(join(cwd, "long.cs"), "different working copy\n");
    unlinkSync(join(cwd, "新版", "Reward.cs"));

    const task = store.createTask({ title: "只读历史验证", workspaceId: importTask.workspaceId, managerTaskId: importTask.id });
    setTaskExecutionPermission(store, task.id, "read-only");
    const session = store.createSession({ taskId: task.id, topicId: null, parentId: null, kind: "main", runtime: "claude", profileId: "p-claude", workspaceId: task.workspaceId, cwd, title: "", status: "idle", writer: "workbench", runtimeRef: null, options: { permission: "plan" } });
    const client = await connect(MCP_TOKEN, identities.tokenFor(session.id));
    const anonymous = await connect(MCP_TOKEN);
    try {
      const ref = "dev";
      expect((await call(client, "git_history", { operation: "log", limit: 1 })).data).toMatchObject({ commits: [{ subject: "base source" }], truncated: false });
      expect((await call(client, "git_history", { path: "source.txt", limit: 1 })).data).toMatchObject({ commits: [{ subject: "base source" }] });
      const file = await call(client, "git_history", { operation: "show", ref, path: "source.txt" });
      expect(file.data).toMatchObject({ commit: git("rev-parse", ref).trim(), path: "source.txt", content: "committed source\n" });
      const find = { operation: "find", fileName: "reward.cs", ref };
      expect((await call(client, "git_history", find)).data).toEqual({ commit: file.data.commit, matches: ["Alpha/Reward.cs", "新版/Reward.cs"], truncated: false });
      expect((await call(client, "git_history", { ...find, limit: 1 })).data).toMatchObject({ matches: ["Alpha/Reward.cs"], truncated: true });
      expect((await call(client, "git_history", { ...find, path: "新版" })).data).toMatchObject({ matches: ["新版/Reward.cs"], truncated: false });
      expect((await call(client, "git_history", { ...find, fileName: "outside.txt" })).data).toMatchObject({ matches: [] });
      for (const args of [{ path: ".." }, { fileName: "../Reward.cs" }, { fileName: "*" }, { toRef: "main" }, { fileName: undefined }])
        expect((await call(client, "git_history", { ...find, ...args })).isError).toBe(true);
      const show = { operation: "show", ref, path: "long.cs" };
      const block = (await call(client, "git_history", { ...show, findText: "Load()", limit: 2 })).data;
      expect(block).toMatchObject({ commit: file.data.commit, path: "long.cs", startLine: 1201, endLine: 1202, totalLines: 1203, nextLine: 1203, content: "void Load()\r\n关闭\r\n" });
      expect((await call(client, "git_history", { ...show, startLine: block.nextLine })).data).toMatchObject({ startLine: 1203, endLine: 1203, nextLine: null, content: "void Load()" });
      expect((await call(client, "git_history", { ...show, startLine: 1202, findText: "Load()" })).data.startLine).toBe(1203);
      // Literal search has a normal negative result. Invalid file reads must still fail.
      const absent = await call(client, "git_history", { ...show, findText: "Load.*" });
      expect(absent.isError).not.toBe(true);
      expect(absent.data).toMatchObject({ commit: file.data.commit, path: show.path, matched: false, totalLines: 1203, nextLine: null, content: "" });
      expect((await call(client, "git_history", { ...show, findText: "abc", path: "absent.cs" })).isError).toBe(true);
      const scoped = (await call(client, "git_history", { operation: "grep", ref, findText: "Load()", limit: 1 })).data;
      expect(scoped).toMatchObject({ matches: [{ path: "long.cs", line: 1201 }], truncated: true });
      expect((await call(client, "git_history", { operation: "grep", ref, findText: "Load()", path: "../" })).isError).toBe(true);
      expect((await call(client, "git_history", { ...show, startLine: 1204 })).isError).toBe(true);
      expect((await call(client, "git_history", { ...show, startLine: 0 })).isError).toBe(true);
      expect((await call(client, "git_history", { operation: "log", findText: "Load" })).isError).toBe(true);
      expect((await call(client, "git_history", { operation: "show", startLine: 1 })).isError).toBe(true);
      const patch = (await call(client, "git_history", { operation: "show", ref })).data.output;
      expect(patch).toContain("+committed source");
      expect(patch).not.toContain("outside project");
      expect((await call(client, "git_history", { operation: "show", ref, path: "../outside.txt" })).isError).toBe(true);
      expect((await call(client, "git_history", { operation: "show", ref: "--output=escape" })).isError).toBe(true);
      expect((await call(anonymous, "git_history", { operation: "log" })).isError).toBe(true);
    } finally {
      await client.close();
      await anonymous.close();
      await service.tasks.archiveTask(task.id);
    }
  }, 20_000);

  it("compares one frozen file with disk or another commit through read-only git_history", async () => {
    const repo = join(root, "history-diff");
    const cwd = join(repo, "project");
    const admin = join(cwd, "private-admin");
    mkdirSync(join(cwd, "Test"), { recursive: true });
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))), GIT_CONFIG_GLOBAL: join(root, "empty-config"), GIT_CONFIG_NOSYSTEM: "1" };
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=AMO", "-c", "user.email=amo@test.invalid", ...args], { cwd: repo, encoding: "utf8", windowsHide: true, env });
    git("init", "-q", "-b", "main", "--separate-git-dir=" + admin);
    const write = (path: string, value: string | Buffer) => writeFileSync(join(cwd, path), value);
    const lines = "unrelated\n".repeat(1200);
    const windows = "stable\n".repeat(3000);
    write("Windows.cs", windows + "old\n");
    write("Only.cs", "stable\n");
    write("Mixed.cs", "a\nb\n");
    write("Last.cs", "a\nb\n");
    write("Source.cs", lines + "old\n");
    write("gone.cs", "removed\n");
    write("sparse.cs", "hidden\n");
    write("large.cs", "x".repeat(256 * 1024 + 1));
    write("binary.cs", "binary\0blob");
    write("Test/file.cs", "tracked\n");
    write("../outside.cs", "outside secret\n");
    git("add", "project/*.cs", ":!project/private-admin", "outside.cs");
    git("update-index", "--add", "--cacheinfo", "120000," + git("rev-parse", ":project/gone.cs").trim() + ",project/symlink.cs");
    git("commit", "-qm", "frozen");
    const ref = git("rev-parse", "HEAD").trim();
    write("Source.cs", lines + "next commit\n");
    write("added.cs", "new\n");
    git("add", "project/Source.cs", "project/added.cs");
    git("rm", "-q", "project/gone.cs");
    git("commit", "-qm", "next");
    const toRef = git("rev-parse", "HEAD").trim();
    git("update-index", "--skip-worktree", "project/sparse.cs");
    git("update-index", "--assume-unchanged", "project/Source.cs");
    unlinkSync(join(cwd, "sparse.cs"));
    write("Source.cs", lines + "磁盘\n");
    write("Windows.cs", windows.replaceAll("\n", "\r\n") + "new\r\n");
    write("Only.cs", "stable\r\n");
    write("Mixed.cs", "a\r\nb\n");
    write("Last.cs", "a\r\nb");
    write("paged.cs", "要核对的长文本🙂".repeat(2200) + "\n");
    write(".gitignore", "Test/ignored.cs\n");
    write("Test/ignored.cs", "ignored test\n");
    write("new.cs", "untracked\n");
    write("empty.cs", "");
    write("invalid.cs", Buffer.from([0xff]));
    write("big.cs", "界".repeat(90_000));
    write("overflow.cs", "x".repeat(256 * 1024));
    write(".gitattributes", "*.cs diff=probe filter=probe\n");
    for (const key of ["diff.external", "diff.probe.textconv", "filter.probe.clean", "filter.probe.smudge"]) git("config", key, "touch ran-external; exit 1");
    git("config", "filter.probe.required", "true");
    symlinkSync(repo, join(cwd, "escape"), "junction");
    symlinkSync(admin, join(cwd, "alias"), "junction");
    linkSync(join(repo, "outside.cs"), join(cwd, "hard.cs"));
    const index = readFileSync(join(admin, "index"));
    const task = store.createTask({ title: "只读增量复核", workspaceId: importTask.workspaceId, managerTaskId: importTask.id });
    setTaskExecutionPermission(store, task.id, "read-only");
    const session = store.createSession({ taskId: task.id, topicId: null, parentId: null, kind: "main", runtime: "claude", profileId: "p-claude", workspaceId: task.workspaceId, cwd, title: "", status: "idle", writer: "workbench", runtimeRef: null, options: { permission: "plan" } });
    const client = await connect(MCP_TOKEN, identities.tokenFor(session.id));
    const anonymous = await connect(MCP_TOKEN);
    const diff = (path: string, args = {}) => call(client, "git_history", { operation: "diff", ref, path, ...args });
    try {
      const disk = await diff("Source.cs");
      const frozen = await call(client, "git_history", { operation: "show", path: "Source.cs", commit: ref });
      expect(frozen.data).toMatchObject({ commit: ref, content: lines + "old\n" });
      expect((await call(client, "git_history", { operation: "diff", path: "Source.cs", base: ref, commit: toRef })).data).toMatchObject({ commit: ref, toCommit: toRef, status: "modified" });
      for (const invalid of [{ operation: "show", ref, commit: toRef }, { operation: "diff", ref, base: toRef }, { operation: "diff", commit: toRef }, { operation: "log", base: ref }]) {
        expect((await call(client, "git_history", { path: "Source.cs", ...invalid })).isError).toBe(true);
      }
      expect(disk.data, disk.content[0]?.text).toMatchObject({ commit: ref, toCommit: null, path: "Source.cs", status: "modified" });
      expect(disk.data.output).toContain("@@ -1198,4 +1198,4 @@");
      expect(disk.data.output).toContain("-old\n+磁盘\n");
      expect(disk.data.output.length).toBeLessThan(200);
      const converted = await diff("Windows.cs");
      expect(converted.data).toMatchObject({ status: "modified", lineEndings: { from: "LF", to: "CRLF", onlyChange: false }, output: expect.stringContaining("-old\n+new\n") });
      expect(converted.data.output.length).toBeLessThan(200);
      expect((await diff("Only.cs")).data).toMatchObject({ status: "modified", lineEndings: { from: "LF", to: "CRLF", onlyChange: true }, output: "" });
      const mixed = await diff("Mixed.cs");
      expect(mixed.data).toMatchObject({ status: "modified", output: expect.stringContaining("+a\r\n") });
      expect(mixed.data).not.toHaveProperty("lineEndings");
      expect((await diff("Last.cs")).data.output).toContain("No newline at end of file");
      const page = await diff("paged.cs");
      expect(page.data).toMatchObject({ truncated: true, offset: 0, diffId: expect.any(String) });
      expect((await diff("paged.cs", { offset: page.data.nextOffset })).isError).toBe(true);
      let part = page.data, patch = part.output;
      while (part.nextOffset !== null) {
        part = (await diff("paged.cs", { offset: part.nextOffset, diffId: part.diffId })).data;
        expect(part.output).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);
        patch += part.output;
      }
      expect(patch).toHaveLength(page.data.length);
      expect(patch).toContain("要核对的长文本🙂".repeat(2200));
      write("paged.cs", "changed\n");
      expect((await diff("paged.cs", { offset: page.data.nextOffset, diffId: page.data.diffId })).isError).toBe(true);
      expect((await diff("Source.cs", { toRef: "main" })).data).toMatchObject({ commit: ref, toCommit: toRef, status: "modified", output: expect.stringContaining("-old\n+next commit\n") });
      expect((await diff("Test/file.cs")).data).toMatchObject({ status: "unchanged", output: "" });
      expect((await diff("Test\\ignored.cs")).data).toMatchObject({ path: "Test/ignored.cs", status: "added", output: expect.stringContaining("+ignored test") });
      expect((await diff("new.cs")).data).toMatchObject({ status: "added", output: expect.stringContaining("+untracked") });
      expect((await diff("empty.cs")).data).toMatchObject({ status: "added", output: expect.stringContaining("--- /dev/null") });
      expect((await diff("added.cs", { toRef })).data).toMatchObject({ status: "added", output: expect.stringContaining("+new") });
      for (const args of [{}, { toRef }]) expect((await diff("gone.cs", args)).data).toMatchObject({ status: "deleted", output: expect.stringContaining("-removed") });
      expect((await diff("sparse.cs")).content[0]?.text).toContain("skip-worktree");
      expect((await diff("sparse.cs", { toRef })).data).toMatchObject({ status: "unchanged", output: "" });
      expect((await call(anonymous, "git_history", { operation: "diff", path: "Source.cs", ref })).isError).toBe(true);
      for (const args of [{ ref: undefined }, { path: undefined }, { limit: 1 }, { startLine: 1 }, { findText: "old" }, { operation: "show", toRef }, { toRef: "--output=escape" }, { ref: "missing" }]) {
        expect((await diff("Source.cs", args)).isError, JSON.stringify(args)).toBe(true);
      }
      for (const path of ["../outside.cs", "..\\outside.cs", "C:/outside.cs", "/outside.cs", "Source.cs:stream", "Test", "*.cs", ".", ".git/config", "Test/.GiT./config",
        "git~1/config", "private-admin/config", "escape/outside.cs", "alias/config", "hard.cs", "symlink.cs", "absent.cs", "large.cs", "binary.cs", "invalid.cs", "big.cs", "overflow.cs"]) {
        const result = await diff(path);
        expect(result.isError, path).toBe(true);
        expect(result.content[0]?.text).not.toMatch(/outside secret|amo@test|private-admin/);
      }
      expect((await diff("Test", { toRef })).isError).toBe(true);
      expect((await diff("symlink.cs", { toRef })).isError).toBe(true);
      expect(git("rev-parse", "HEAD").trim()).toBe(toRef);
      expect(readFileSync(join(admin, "index"))).toEqual(index);
      expect(readFileSync(join(cwd, "Source.cs"), "utf8")).toBe(lines + "磁盘\n");
      for (const dir of [cwd, repo]) expect(existsSync(join(dir, "ran-external"))).toBe(false);
    } finally {
      await client.close();
      await anonymous.close();
      await service.tasks.archiveTask(task.id);
    }
  }, 30_000);

  it("checks Bot home chat and the latest direct task reference before reading a local task", async () => {
    const bot = service.bots.save({ name: "任务查询机器人", purpose: "按任务编号查进度", profileId: "p-ds", memory: "", enabled: true, workspaceId: importTask.workspaceId });
    const home = await service.bots.home(bot.id);
    const other = store.createSession({ taskId: home.taskId, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "p-ds", workspaceId: home.workspaceId, title: "其他聊天", status: "idle", writer: "workbench", runtimeRef: null });
    const token = identities.issue(true);
    const client = await connect(MCP_TOKEN, token);
    const otherClient = await connect(MCP_TOKEN, identities.tokenFor(other.id, true));
    const local = store.createTask({ title: "跨项目任务", description: "第一行\n第二行", workspaceId: configTask.workspaceId, column: "review" });
    const remote = store.createTask({ title: "远程任务内容", workspaceId: configTask.workspaceId, remote: { device: "remote-device", account: "remote-account", name: "remote-owner", state: "active", profiles: [], allowed: [], grantedAt: home.createdAt } });
    const args = { taskId: local.id };
    const item = { sessionId: home.id, type: "user" as const, createdAt: new Date().toISOString(), text: `查一下 \`${local.id}\`。` };
    try {
      expect((await client.listTools()).tools).toContainEqual(expect.objectContaining({ name: "bot_task_get", annotations: expect.objectContaining({ readOnlyHint: true }) }));
      expect((await call(client, "bot_task_get", args)).isError).toBe(true);
      identities.bind(token, home.id);
      const names = (await client.listTools()).tools.map(({ name }) => name);
      expect(names).toContain("bot_task_get");
      expect(names).not.toContain("task_get");
      expect(names).not.toContain("task_update");
      expect((await otherClient.listTools()).tools.map(({ name }) => name)).not.toContain("bot_task_get");
      store.appendItem({ ...item, id: "task-read-forwarded", raw: { runtime: "codex", method: "user/inbox" } });
      expect((await call(client, "bot_task_get", args)).isError).toBe(true);
      store.appendItem({ ...item, id: "task-read-unsent", fromPerson: true, delivery: "unsent" });
      expect((await call(client, "bot_task_get", args)).isError).toBe(true);
      await service.sessions.sendMessage(home.id, `查一下 \`${local.id}\` 的进度。`, [], [], { fromPerson: true });
      expect((await call(client, "bot_task_get", args)).data).toMatchObject({ id: local.id, title: local.title, description: "第一行\n第二行", column: "review", status: null, workspace: "beta" });
      expect((await call(client, "bot_task_get", { taskId: configTask.id })).isError).toBe(true);
      expect(await text(client, "bot_task_get", { taskId: remote.id })).toEqual(await text(client, "bot_task_get", { taskId: configTask.id }));
      store.appendItem({ ...item, id: "task-read-remote", fromPerson: true, text: `查一下 ${remote.id}。` });
      expect(await text(client, "bot_task_get", { taskId: remote.id })).toEqual({ isError: true, text: "找不到可读取的本机 AMO 任务。" });
      expect((await call(client, "bot_task_get", args)).isError).toBe(true);
    } finally {
      await otherClient.close();
      await client.close();
      await service.tasks.archiveTask(home.taskId!);
      store.purge({ sessionIds: [], taskIds: [local.id, remote.id], topicIds: [], workspaceIds: [] });
    }
  });

  it("reads only specified suggestion statuses through the live project or the Bot's own chat, without adopting or dismissing", async () => {
    const bot = service.bots.save({ name: "只读状态观察员", purpose: "检查建议", profileId: "p-ds", memory: "", enabled: true, workspaceId: importTask.workspaceId });
    const home = await service.bots.home(bot.id);
    const owner = await connect(MCP_TOKEN, identities.tokenFor(home.id, true));
    const local = await connect(MCP_TOKEN, identities.tokenFor(mainSessionId));
    const foreign = await connect(MCP_TOKEN, identities.tokenFor(configSessionId));
    const anonymous = await connect(MCP_TOKEN);
    const name = "bot_suggestion_status";
    try {
      const ids = Array.from({ length: 9 }, (_, i) => service.bots.suggest(home.id, { title: "建议 " + i, reason: "不会返回的原因", action: "不要执行的动作" }).suggestion.id);
      const other = service.bots.suggest(home.id, { title: "范围外", reason: "r", action: "a" }).suggestion.id;
      const args = { bot: bot.name, ids: ids.map((id, i) => i % 2 ? id.slice(0, 8) : id) };
      const read = await call(local, name, args);
      expect(read.data).toMatchObject({ botId: bot.id, suggestions: ids.map((id, i) => ({ id, title: "建议 " + i, status: "open" })) });
      expect(JSON.stringify(read.data)).not.toMatch(/范围外|不会返回的原因|不要执行的动作|sessionId/);
      expect(service.bots.suggestions.list(bot.id)).toHaveLength(10);
      expect((await call(owner, name, { ids: [other] })).data.suggestions).toMatchObject([{ id: other, status: "open" }]);
      for (const client of [foreign, anonymous]) expect((await call(client, name, args)).isError).toBe(true);
      for (const ids of [[], ["*"], ["invalid!"], Array(21).fill(other)]) expect((await call(local, name, { bot: bot.id, ids })).isError).toBe(true);
      expect((await call(owner, name, { ...args, bot: "其他机器人" })).isError).toBe(true);
      service.bots.suggestions.settle(bot.id, ids[0]!, "dismiss");
      service.bots.suggestions.settle(bot.id, ids[1]!, "adopt");
      expect((await call(local, name, { bot: bot.id, ids: [ids[0], ids[1], "12345678-1234-1234-1234-123456789abc"] })).data.suggestions)
        .toMatchObject([{ status: "dismissed" }, { status: "adopted" }, { status: "unknown" }]);
      service.bots.save({ changes: { preferences: { ...bot.preferences, workProjectIds: [] } } }, bot.id);
      expect((await call(local, name, args)).isError).toBe(true);
    } finally {
      await Promise.all([owner.close(), local.close(), foreign.close(), anonymous.close()]);
      await service.tasks.archiveTask(home.taskId!);
    }
  });

  it("adds scheduled patrols through private chat and the normal duty catalog without giving Bots general duty access", async () => {
    const bot = service.bots.save({ name: "定时巡视", purpose: "核对日报", profileId: "p-ds", memory: "", enabled: true, workspaceId: null });
    const home = await service.bots.home(bot.id);
    const client = await connect(MCP_TOKEN, identities.tokenFor(home.id, true));
    const task = await connect(MCP_TOKEN, identities.tokenFor(mainSessionId));
    const name = "bot_duty_add";
    const daily = { title: "日报", schedule: { daily: "08:30" }, prompt: "核对日报" };
    const interval = { title: "周报巡查", schedule: { every: 1800 }, prompt: "检查周报" };
    const message = { sessionId: home.id, type: "user" as const, createdAt: new Date().toISOString(), text: "每天早上八点半核对日报，每半小时检查周报", fromPerson: true };
    const saved = () => service.duty.items().filter(i => i.action.kind === "bot" && i.action.botId === bot.id && !i.action.job);
    try {
      const catalog = (await client.listTools()).tools;
      expect(client.getInstructions()).toContain(name);
      expect(catalog.find(t => t.name === name)?.annotations?.readOnlyHint).toBe(false);
      expect(catalog.filter(t => t.name.startsWith("duty_"))).toHaveLength(0);
      expect((await call(client, name, daily)).isError).toBe(true);
      store.appendItem({ ...message, id: "duty-device" });
      expect((await call(client, name, daily)).isError).toBe(true);
      store.appendItem({ ...message, id: "duty-owner", desktopInput: true });
      for (const schedule of [{ every: 9 }, { daily: "24:00" }, { every: 60, daily: "01:00" }])
        expect((await call(client, name, { ...daily, schedule })).isError).toBe(true);
      expect(saved()).toHaveLength(0);
      for (const input of [daily, interval]) {
        const first = await call(client, name, input);
        expect(first.data, first.content[0]?.text).toMatchObject({ ...input, status: "created", enabled: true, botId: bot.id, nextRun: expect.any(String) });
        expect((await call(client, name, input)).data).toMatchObject({ status: "existing", id: first.data.id });
        expect(saved().find(i => i.id === first.data.id)).toMatchObject({ title: input.title, schedule: input.schedule, setBy: home.id, by: "agent", action: { kind: "bot", botId: bot.id, prompt: input.prompt } });
      }
      store.appendItem({ ...message, id: "duty-forward", desktopInput: true, relayFromSessionId: mainSessionId });
      expect((await call(client, name, daily)).isError).toBe(true);
      expect(saved()).toHaveLength(2);
      const regular = (await task.listTools()).tools;
      expect(regular.some(t => t.name === name)).toBe(false);
      expect(regular.find(t => t.name === "duty_save")?.description).toContain('"kind":"bot"');
      const action = { kind: "bot", botId: bot.id, prompt: "核对月报" };
      const result = await call(task, "duty_save", { title: "月报", schedule: { daily: "18:00" }, action });
      expect(result.data.item).toMatchObject({ action, setBy: mainSessionId, enabled: true });
      const chat = await service.bots.newChat(bot.id, { id: "duty-private", text: "每天十点检查排期" });
      await vi.waitFor(() => expect(store.findItems(chat.id, "turn")).toMatchObject([{ state: "completed" }]));
      const privateClient = await connect(MCP_TOKEN, identities.tokenFor(chat.id, true));
      try {
        const request = { title: "排期", schedule: { daily: "10:00" }, prompt: "检查排期" };
        const receipt = await call(privateClient, name, request);
        expect(receipt.data, receipt.content[0]?.text).toMatchObject({ ...request, status: "created", botId: bot.id });
        service.bots.save({ changes: { preferences: { ...bot.preferences, autonomousWork: false } } }, bot.id);
        expect((await call(privateClient, name, { ...request, prompt: "检查预算" })).isError).toBe(true);
        expect(saved()).toHaveLength(4);
      } finally { await privateClient.close(); }
    } finally {
      for (const item of saved()) service.duty.remove(item.id);
      await Promise.all([task.close(), client.close()]);
      await service.tasks.archiveTask(home.taskId!);
    }
  });

  it("withdraws the suggestion tool while keeping historical statuses and the Bot chat available", async () => {
    const bot = service.bots.save({ name: "巡视开关测试", purpose: "机器人自动化", profileId: "p-ds", memory: "", enabled: true, workspaceId: null });
    const chat = await service.bots.home(bot.id);
    const client = await connect(MCP_TOKEN, identities.tokenFor(chat.id, true));
    const suggestion = { title: "核对版本", reason: "版本号已更新", action: "查看版本" };
    try {
      const first = await call(client, "bot_suggest", suggestion);
      const ids = [first.data.suggestionId];
      await service.internalPlugins.change("automation", { action: "disable" });
      expect((await client.listTools()).tools.map(t => t.name)).not.toContain("bot_suggest");
      expect((await client.listTools()).tools.map(t => t.name)).not.toContain("bot_duty_add");
      expect(() => service.bots.suggest(chat.id, suggestion)).toThrow(/停用/);
      expect((await call(client, "bot_suggestion_status", { ids })).data.suggestions).toMatchObject([{ status: "open" }]);
      expect((await call(client, "bot_peers", {})).data).toEqual(expect.any(Array));
    } finally {
      await service.internalPlugins.change("automation", { action: "enable" });
      await client.close();
      await service.tasks.archiveTask(chat.taskId!);
    }
  });

  it("limits Bot identities to the chat tools before and after binding", async () => {
    const token = identities.issue(true);
    const client = await connect(MCP_TOKEN, token);
    const args = { requestId: "a".repeat(64), botId: "peer", text: "你在吗？" };
    try {
      expect((await client.listTools()).tools.map((tool) => tool.name).sort()).toEqual(["amo_whoami", "bot_chat_action", "bot_chat_context", "bot_collaborate", "bot_contact", "bot_duty_add", "bot_group_ask", "bot_item_add", "bot_item_list", "bot_item_set", "bot_peer_reply", "bot_peers", "bot_read_message", "bot_suggest", "bot_suggestion_status", "bot_task_get", "bot_topic_propose", "bot_work_find", "bot_work_follow", "bot_work_start", "memory_read", "memory_save", "memory_search", "plan_review"]);
      expect(await call(client, "bot_group_ask", args)).toMatchObject({ isError: true });
      expect(await text(client, "amo_whoami")).toMatchObject({ isError: true });
      const bot = service.bots.save({ name: "团队工具测试", purpose: "检查工具作用域\nAPI Key = private-fixture", profileId: "p-ds", memory: "私有记录", enabled: true, workspaceId: null });
      const chat = await service.bots.home(bot.id);
      try {
        identities.bind(token, chat.id);
        const identity = (await text(client, "amo_whoami")).text;
        expect(identity).toContain("团队工具测试");
        expect(identity).toContain("检查工具作用域");
        expect(identity).toContain("本人主聊天");
        expect(identity).not.toMatch(/private-fixture|私有记录|task_submit_result/);
        expect((await client.listTools()).tools.map((tool) => tool.name).sort()).toEqual(["amo_whoami", "bot_chat_action", "bot_chat_context", "bot_collaborate", "bot_contact", "bot_duty_add", "bot_group_ask", "bot_item_add", "bot_item_list", "bot_item_set", "bot_peer_reply", "bot_peers", "bot_read_message", "bot_suggest", "bot_suggestion_status", "bot_task_get", "bot_topic_propose", "bot_work_find", "bot_work_follow", "bot_work_start", "memory_read", "memory_save", "memory_search", "plan_review"]);
        expect((await call(client, "bot_peers", {})).data).toEqual(expect.any(Array));
        service.bots.save({ ...bot, preferences: { allowPeerCollaboration: false, allowGroupAsk: true, inactiveDays: 7, notifications: { approval: false, completed: false, failed: false } } }, bot.id);
        expect((await call(client, "bot_peers", {})).content[0]?.text).toContain("开启主动协作");
        expect((await call(client, "bot_group_ask", args)).content[0]?.text).toContain("找不到本会话的团队请求");
      } finally { await service.tasks.archiveTask(chat.taskId!); }
    } finally { await client.close(); }
  });

  it("searches and reads only this home bot's current hits through separate MCP requests",async()=>{
    const make = async (name:string) => {
      const bot = service.bots.save({name,purpose:"核对",profileId:"p-ds",memory:"简短回答。",enabled:true,workspaceId:null});
      const home = await service.bots.home(bot.id);
      const client = await connect(MCP_TOKEN,identities.tokenFor(home.id,true));
      const ask = (id:string,fromPerson=true)=>store.appendItem({id,sessionId:home.id,type:"user",text:"查一下初次入场的经验。",fromPerson,createdAt:new Date().toISOString()});
      return {bot,home,client,ask};
    };
    const a = await make("个人记忆甲"), b = await make("个人记忆乙");
    const text = "前情".repeat(580) + "入场使用黄铜色。" + "细节".repeat(660);
    const name = "动画.md";
    service.bots.saveNote(a.bot.id,name,{text,expected:null});
    const search = () => call(a.client,"memory_search",{query:"入场"});
    try {
      expect((await search()).isError).toBe(true);
      a.ask("direct-memory-first");
      b.ask("direct-memory-other");
      const result = await search();
      expect(result.data.hits).toHaveLength(1);
      const [hit] = result.data.hits;
      expect(hit.source).toBe(name);
      expect(hit.preview).toContain("黄铜色");
      expect(hit.preview.length).toBeLessThanOrEqual(100);
      expect((await call(b.client,"memory_search",{query:"入场"})).data.hits).toEqual([]);
      expect((await call(b.client,"memory_read",{id:hit.id})).isError).toBe(true);
      const page = await call(a.client,"memory_read",{id:hit.id});
      expect(page.data.text).toContain("黄铜色");
      expect(page.data.text.length).toBeLessThanOrEqual(600);
      const next = await call(a.client,"memory_read",{id:hit.id,offset:page.data.nextOffset});
      expect(next.data.offset).toBe(page.data.offset + page.data.text.length);
      expect(next.data.text).toBe(text.slice(next.data.offset,next.data.offset+600));
      service.bots.saveNote(a.bot.id,name,{expected:text,text:"入场改用深蓝色。"});
      expect((await call(a.client,"memory_read",{id:hit.id})).isError).toBe(true);
      const changed = (await search()).data.hits[0];
      expect(changed.preview).toContain("深蓝色");
      a.ask("direct-memory-next");
      expect((await call(a.client,"memory_read",{id:changed.id})).isError).toBe(true);
      a.ask("memory-forwarded",false);
      expect((await search()).isError).toBe(true);
    } finally {
      for (const {client,home} of [a,b]) {
        await client.close();
        await service.tasks.archiveTask(home.taskId!);
      }
    }
  });

  it("starts work in a checkout of the explicitly named authorized project without switching the home project", async () => {
    const cwd = join(root, "beta");
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=AMO", "-c", "user.email=amo@test.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, windowsHide: true });
    git("init", "-qb", "main");
    writeFileSync(join(cwd, "scope.txt"), "beta");
    git("add", "scope.txt");
    git("commit", "-qm", "base");
    const preferences = { workProjectIds: [importTask.workspaceId, configTask.workspaceId], directWork: true, allowGroupAsk: true, inactiveDays: 7, notifications: { approval: false, completed: false, failed: false } };
    const bot = service.bots.save({ name: "项目助理", purpose: "整理发布说明", profileId: "p-ds", workspaceId: importTask.workspaceId, memory: "", enabled: true, preferences });
    const chat = await service.bots.home(bot.id);
    const client = await connect(MCP_TOKEN, identities.tokenFor(chat.id, true));
    const start = (request: string, workspaceId = configTask.workspaceId) => call(client, "bot_work_start", { workspaceId, title: "制作发布说明", request, readOnly:false });
    const assign = (id: string, text: string) => store.appendItem({ sessionId: chat.id, type: "user", createdAt: chat.createdAt, id, text, fromPerson: true });
    try {
      // Selecting a project is a model operation. A tool may only use a visible id and the exact latest message.
      for (const [index,text] of ["请制作发布说明","请在 betamax 项目制作发布说明","请为 alpha 和 beta 制作发布说明","请在 beta 先讨论发布说明","不要在 beta 制作发布说明"].entries()) {
        assign("scene-"+index,text);
        expect((await call(client,"bot_work_find")).data.projects.map((p:{id:string})=>p.id)).toEqual(expect.arrayContaining([importTask.workspaceId,configTask.workspaceId]));
        expect((await start(text,"not-visible")).isError).toBe(true);
        expect((await start("其他人的要求")).isError).toBe(true);
      }
      const request = "请在 beta 项目独立制作一份发布说明";
      assign("assign-beta", request);
      expect((await call(client, "bot_work_find", { search: "beta" })).data).toMatchObject({ defaultProject: importTask.workspaceId, startProjectId: importTask.workspaceId, canStartIndependently: true });
      expect((await call(client,"bot_work_start",{workspaceId:configTask.workspaceId,title:"制作发布说明",request})).isError).toBe(true);
      expect((await start("请在 beta 项目制作其他内容")).isError).toBe(true);
      service.bots.save({ changes: { preferences: { ...preferences, workProjectIds: [importTask.workspaceId] } } }, bot.id);
      expect((await call(client, "bot_work_find")).data.projects.map((p:{id:string})=>p.id)).toEqual([importTask.workspaceId]);
      expect((await start(request)).isError).toBe(true);
      service.bots.save({ changes: { preferences } }, bot.id);
      expect(store.listTasks().some(t => t.holderBot?.id === bot.id)).toBe(false);
      const created = await start(request);
      expect(created.isError, created.content[0]!.text).not.toBe(true);
      expect(created.data).toMatchObject({ repeated: false });
      expect(store.getTask(created.data.taskId)).toMatchObject({ workspaceId: configTask.workspaceId, holderBot: { id: bot.id }, description: request });
      expect(store.listSessions({ taskId: created.data.taskId })).toMatchObject([{ workspaceId: configTask.workspaceId, profileId: bot.profileId, options: { permission: bot.permission } }]);
      const checkout = store.listSessions({ taskId: created.data.taskId })[0]!.cwd!;
      expect(checkout).not.toBe(cwd);
      expect(readFileSync(join(checkout, "scope.txt"), "utf8")).toBe("beta");
      expect(servers.fakes.get(bot.profileId)!.calls.filter(c => c.method === "thread/start").at(-1)?.params).toMatchObject({ cwd: checkout });
      expect((await start(request)).data).toEqual({ taskId: created.data.taskId, repeated: true });
      expect(service.bots.bot(bot.id).workspaceId).toBe(importTask.workspaceId);
      expect(store.getSession(chat.id)?.workspaceId).toBe(importTask.workspaceId);
    } finally {
      await client.close();
      for (const task of store.listTasks().filter(task => task.holderBot?.id === bot.id || task.id === chat.taskId)) await service.tasks.archiveTask(task.id);
    }
  });

  it("finds an eligible local project and follows a milestone from the current person's home chat only", async () => {
    const preferences = { workProjectIds: [importTask.workspaceId], allowGroupAsk: true, inactiveDays: 7, notifications: { approval: false, completed: false, failed: false } };
    const bot = service.bots.save({ name: "跟进助理", purpose: "关注交付", profileId: "p-ds", workspaceId: importTask.workspaceId, memory: "", enabled: true, preferences });
    const chat = await service.bots.home(bot.id);
    const client = await connect(MCP_TOKEN, identities.tokenFor(chat.id, true));
    const home = { sessionId: chat.id, type: "user" as const, createdAt: chat.createdAt, text: "请帮我跟进导入任务" };
    const follow = { taskId: importTask.id, when: "change" };
    const change = { workspaceId: importTask.workspaceId, title: "独立跟进", request: home.text };
    try {
      expect((await call(client, "bot_work_find")).isError).toBe(true);
      store.appendItem({ ...home, id: "remote-work", fromPerson: true, queuedFromDevice: { account: "someone", device: "other" } });
      expect((await call(client, "bot_work_find")).isError).toBe(true);
      store.appendItem({ ...home, id: "forward-work", fromPerson: true, botLetter: { kind: "request", heading: "询问", text: "查任务" } });
      expect((await call(client, "bot_work_follow", follow)).isError).toBe(true);
      store.appendItem({ ...home, id: "local-work", fromPerson: true });
      const lookup = (await call(client, "bot_work_find", { search: "导入" })).data;
      expect(lookup.cards).toContainEqual(expect.objectContaining({ taskId: importTask.id }));
      expect((await call(client, "bot_work_find")).data.projects.map((p: { id: string }) => p.id)).toEqual([importTask.workspaceId]);
      expect((await call(client, "bot_work_find", { taskId: configTask.id })).data.cards).toEqual([]);
      expect((await call(client, "bot_work_follow", { ...follow, taskId: configTask.id })).isError).toBe(true);
      expect((await call(client, "bot_work_follow", follow)).isError).toBe(true);
      const tracked = service.bots.work.follow(bot.id, follow);
      expect(tracked).toMatchObject({ when: "change", state: "watching" });
      expect((await call(client, "bot_work_follow", { stopFollowId: tracked.id })).data).toMatchObject({ id: tracked.id, state: "stopped" });
      expect((await call(client, "bot_work_start", change)).isError).toBe(true);
      service.bots.save({ ...bot, preferences: { ...preferences, directWork: true } }, bot.id);
      expect((await call(client, "bot_work_start", change)).isError).toBe(true);
      change.request = "导入任务进度怎么样了？";
      store.appendItem({ ...home, id: "ask-work", text: change.request, fromPerson: true });
      expect((await call(client, "bot_work_start", change)).isError).toBe(true);
      change.request = "请独立制作一份导入说明，仅读取文件";
      change.title = "制作导入说明";
      store.appendItem({ ...home, id: "assign-work", text: change.request, fromPerson: true });
      expect((await call(client, "bot_work_start", { ...change, request: "另一条要求" })).isError).toBe(true);
      const created = await call(client, "bot_work_start", {...change,readOnly:true});
      expect(created.data).toMatchObject({ repeated: false });
      expect((await call(client, "bot_work_start", {...change,readOnly:true})).data).toEqual({ taskId: created.data.taskId, repeated: true });
      const detailed = await call(client,"bot_work_start",{...change,readOnly:true,detailedReceipt:true});
      expect(detailed.data).toEqual({ taskId:created.data.taskId, repeated:true, state:"delivered", operationId:expect.stringMatching(/^message-/),
        lookup:{tool:"bot_work_find",taskId:created.data.taskId} });
      expect(store.getTask(created.data.taskId)?.holderBot?.id).toBe(bot.id);
      store.appendItem({ ...home, id: "later-request" });
      expect((await call(client, "bot_work_find")).isError).toBe(true);
      expect((await call(client, "bot_work_start", change)).isError).toBe(true);
    } finally {
      await client.close();
      for (const task of store.listTasks().filter(task => task.holderBot?.id === bot.id || task.id === chat.taskId)) await service.tasks.archiveTask(task.id);
    }
  });

  it("routes the person's exact Plane feedback only from the owner Bot's home chat", async () => {
    const enabled = service.teamTasksEnabled();
    service.config.updateSettings({ teamTasksEnabled: true });
    const bot = service.bots.save({ name: "工单机器人", purpose: "工单验收", profileId: "p-ds", memory: "", enabled: true, workspaceId: null });
    const chat = await service.bots.home(bot.id);
    const client = await connect(MCP_TOKEN, identities.tokenFor(chat.id, true));
    const submit = vi.spyOn(service.teamTasks.planeFeedback, "submit").mockResolvedValue("root");
    const args = { jobId: "job", resultId: "result", request: "再看王工的反馈" };
    try {
      expect((await client.listTools()).tools.map((tool) => tool.name).sort()).toEqual(["amo_whoami", "bot_chat_action", "bot_chat_context", "bot_collaborate", "bot_contact", "bot_duty_add", "bot_group_ask", "bot_item_add", "bot_item_list", "bot_item_set", "bot_peer_reply", "bot_peers", "bot_read_message", "bot_suggest", "bot_suggestion_status", "bot_task_get", "bot_topic_propose", "bot_work_find", "bot_work_follow", "bot_work_start", "memory_read", "memory_save", "memory_search", "plan_review", "team_bot_feedback", "team_bot_orders"]);
      expect((await call(client, "team_bot_orders")).data).toEqual([]);
      const item = { sessionId: chat.id, type: "user" as const, createdAt: new Date().toISOString(), text: args.request };
      store.appendItem({ ...item, id: "relay-feedback", raw: { runtime: "codex", method: "user/inbox" } });
      expect((await call(client, "team_bot_feedback", args)).isError).toBe(true);
      store.appendItem({ ...item, id: "direct-feedback" });
      expect((await call(client, "team_bot_feedback", { ...args, request: "王工的反馈" })).isError).toBe(true);
      expect(submit).not.toHaveBeenCalled();
      expect((await call(client, "team_bot_feedback", args)).data.jobId).toBe("job");
      expect(submit).toHaveBeenCalledWith(bot.id, args.jobId, args.resultId, args.request);
    } finally {
      submit.mockRestore();
      await client.close();
      await service.tasks.archiveTask(chat.taskId!);
      service.config.updateSettings({ teamTasksEnabled: enabled });
    }
  });

  it("lists queued Plane orders in the Bot's home chat and reads comments for the selected order before its lead starts", async () => {
    const enabled = service.teamTasksEnabled();
    service.config.updateSettings({ teamTasksEnabled: true });
    const bot = service.bots.save({ name: "队列测试", purpose: "查看接单", profileId: "p-ds", memory: "", enabled: true, workspaceId: null });
    const chat = await service.bots.home(bot.id);
    const client = await connect(MCP_TOKEN, identities.tokenFor(chat.id, true));
    const jobs = vi.spyOn(service.teamTasks.planeBots, "forBot").mockResolvedValue(["DEMO-1", "DEMO-2"].map((number) => ({
      jobId: number, botId: bot.id, workspaceId: importTask.workspaceId!, itemId: number, botTaskId: chat.taskId, botSessionId: chat.id,
      manualIntake: true, item: { number, title: number }, taskId: null, state: "queued",
    })));
    const comments = vi.spyOn(service.teamTasks.board, "pendingBotContext").mockResolvedValue({
      item: { id: "DEMO-2", url: "", number: "DEMO-2", title: "工单二", state: null, assignees: [] }, readAt: 0, comments: { items: [], nextOffset: null },
    });
    try {
      expect((await call(client, "team_bot_orders")).data.map((job: { jobId: string }) => job.jobId)).toEqual(["DEMO-1", "DEMO-2"]);
      expect((await call(client, "team_bot_orders", { jobId: "DEMO-2", offset: 5 })).data).toMatchObject({ jobId: "DEMO-2", comments: { items: [] } });
      expect(comments).toHaveBeenCalledWith(bot.id, "DEMO-2", { section: "comments", offset: 5, commentId: undefined });
      expect((await call(client, "team_bot_orders", { jobId: "unassigned" })).isError).toBe(true);
      expect(comments).toHaveBeenCalledTimes(1);
    } finally {
      comments.mockRestore();
      jobs.mockRestore();
      await client.close();
      await service.tasks.archiveTask(chat.taskId!);
      service.config.updateSettings({ teamTasksEnabled: enabled });
    }
  });

  it("turns off only features that exist; 扩展包 (removed 2026-10-31) left in the settings is ignored", async () => {
    expect(() => service.config.updateSettings({ disabledFeatures: ["nope"] })).toThrow(/disabledFeatures/);
    expect(() => service.config.updateSettings({ disabledFeatures: ["packs"] })).toThrow(/disabledFeatures/);
    store.setKv("settings:disabled-features", JSON.stringify(["packs", "planning"]));
    expect(service.config.disabledFeatures()).toEqual(["planning"]);
    const client = await connect();
    expect((await client.listTools()).tools.map((t) => t.name)).toContain("board_list");
    await client.close();
    expect(service.config.updateSettings({ disabledFeatures: [] }).disabledFeatures).toEqual([]);
  });

  it("测试功能 are off until turned on, and only ones that exist", () => {
    expect(service.config.settings().experimentalFeatures).toEqual([]);
    expect(() => service.config.updateSettings({ experimentalFeatures: ["nope"] })).toThrow(/experimentalFeatures/);
    expect(() => service.config.updateSettings({ experimentalFeatures: "panorama" })).toThrow(/experimentalFeatures/);
    expect(service.config.updateSettings({ experimentalFeatures: ["panorama", "panorama"] }).experimentalFeatures).toEqual(["panorama"]);
    // One that was taken out again is ignored when read back.
    store.setKv("settings:experimental-features", JSON.stringify(["gone", "panorama"]));
    expect(service.config.experimentalFeatures()).toEqual(["panorama"]);
    expect(service.config.updateSettings({ experimentalFeatures: [] }).experimentalFeatures).toEqual([]);
  });

  it("opens a file for the identified caller's project and directs comments back to that caller", async () => {
    service.liveWindows = 1;
    const file = "review me.ts";
    writeFileSync(join(root, "alpha", file), "first\nsecond\n");
    const client = await connect(MCP_TOKEN, identities.tokenFor(mainSessionId));
    const anonymous = await connect(MCP_TOKEN);
    try {
      expect((await call(anonymous, "review_open", { mode: "file", file })).isError).toBe(true);
      const r = await call(client, "review_open", { mode: "file", file, line: 2 });
      expect(r.isError).not.toBe(true);
      // One file to look at becomes a 查看包 (2026-10-23): the line is its first mark.
      expect(service.viewPacks.get(r.data.packId)).toMatchObject({ workspaceId: importTask.workspaceId, sessionId: mainSessionId, items: [{ kind: "file", path: file, highlights: [{ line: 2, note: "" }] }] });
      writeFileSync(join(root, "beta", file), "other project\n");
      const other = await call(client, "review_open", { workspaceId: configTask.workspaceId, mode: "file", file });
      expect(service.viewPacks.get(other.data.packId)).toMatchObject({ workspaceId: configTask.workspaceId, sessionId: mainSessionId });
      const missing = await call(client, "review_open", { mode: "file", file: "missing.txt" });
      expect(missing.isError).toBe(true);
      expect(missing.content[0]!.text).toContain("not found");
      service.liveWindows = 0;
      expect((await call(client, "review_open", { mode: "file", file })).content[0]!.text).toContain("窗口没有打开");
    } finally {
      service.liveWindows = 0;
      await client.close();
      await anonymous.close();
    }
  });

  it("writes only for an identified caller, and only to the caller's own task", async () => {
    const anonymous = await connect(MCP_TOKEN);
    const refused = await call(anonymous, "task_note_add", { text: "x" });
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toMatch(/没有 AMO 会话身份/);
    await anonymous.close();
    expect((await call(await connect(MCP_TOKEN, "not-a-session-token"), "task_note_add", { text: "x" })).isError).toBe(true);

    const token = identities.tokenFor(mainSessionId);
    expect(identities.tokenFor(mainSessionId)).toBe(token);
    expect(identities.sessionFor(token)).toBe(mainSessionId);
    const client = await connect(MCP_TOKEN, token);
    const note = (await call(client, "task_note_add", { text: "重试已加上，还差测试" })).data;
    expect(note).toMatchObject({ taskId: importTask.id, sessionId: mainSessionId, kind: "progress" });
    const handoff = (await call(client, "handoff_submit", { summary: "交接：importer.ts 已改，测试在 tests/import" })).data;
    expect(handoff).toMatchObject({ taskId: importTask.id, kind: "handoff" });
    expect((await call(client, "task_note_add", { text: " " })).isError).toBe(true);
    expect(service.collab.taskNotes(importTask.id).map((n) => n.kind)).toEqual(["progress", "handoff"]);
    expect(service.collab.taskNotes(configTask.id)).toEqual([]);
    await client.close();
  });

  it("leaves mail for another session or task, and the recipient reads it once", async () => {
    const sender = await connect(MCP_TOKEN, identities.tokenFor(mainSessionId));
    expect((await call(sender, "mailbox_send", { toSessionId: configSessionId, text: "导入接口改好了" })).data).toMatchObject({ to: { kind: "session", sessionId: configSessionId }, state: "unread" });
    expect((await call(sender, "mailbox_send", { toTaskId: configTask.id, text: "记得同步配置键" })).data).toMatchObject({ to: { kind: "task" } });
    expect((await call(sender, "mailbox_send", { text: "nobody" })).isError).toBe(true);
    expect((await call(sender, "mailbox_send", { toSessionId: mainSessionId, text: "me" })).isError).toBe(true);
    await sender.close();

    const reader = await connect(MCP_TOKEN, identities.tokenFor(configSessionId));
    const read = (await call(reader, "mailbox_read")).data as { messages: Array<{ from: { sessionId: string } | string; text: string }> };
    expect(read.messages.map((m) => m.text)).toEqual(["导入接口改好了", "记得同步配置键"]);
    expect(read.messages[0]!.from).toMatchObject({ sessionId: mainSessionId, title: "计划" });
    expect(((await call(reader, "mailbox_read")).data as { messages: unknown[] }).messages).toEqual([]);
    expect(service.collab.mail({ forTaskId: configTask.id }).map((m) => m.state)).toEqual(["read", "read"]);
    await reader.close();
  });

  it("opens /mcp, and only /mcp, with the MCP token", async () => {
    const client = await connect(MCP_TOKEN);
    expect((await client.listTools()).tools.map((tool) => tool.name)).toContain("task_plan_models");
    await client.close();
    const res = await fetch(`${http.url}/api/state`, { headers: { authorization: `Bearer ${MCP_TOKEN}`, connection: "close" } });
    expect(res.status).toBe(401);
  });

  it("explains how to read a pinned sibling delivery while preserving every explicit task scope", async () => {
    const manager = store.createTask({ title: "原主管", workspaceId: importTask.workspaceId!, topicId, lead: true });
    const create = (title: string) => store.createTask({ title, workspaceId: importTask.workspaceId!, topicId, managerTaskId: manager.id });
    const impl = create("实现"), check = create("复核"), another = create("其他");
    const main = (task: Task) => store.createSession({ ...store.getSession(mainSessionId)!, id: undefined, taskId: task.id, status: "idle", runtimeRef: null });
    const result = service.orchestration.submit(main(impl).id, "完成验证", "实际证据", { acceptanceChecks: [{ criterion: "验证", status: "verified", detail: "实际证据" }] });
    const client = await connect(MCP_TOKEN, identities.tokenFor(main(check).id));
    const read = (taskId?: string) => call(client, "task_read_result", { taskId, resultId: result.id, section: "evidence" });
    try {
      expect((await read(check.id)).isError).toBe(true);
      service.sharedContext.setPrerequisites(check.id, [result.id]);
      service.sharedContext.setPrerequisites(another.id, [result.id]);
      const mismatch = await read(check.id);
      expect(mismatch.isError).toBe(true);
      expect(mismatch.content[0]?.text).toContain("省略 taskId");
      for (const id of [undefined, impl.id]) expect((await read(id)).data.result).toMatchObject({ taskId: impl.id, id: result.id });
      expect((await read(another.id)).isError).toBe(true);
      service.sharedContext.setPrerequisites(check.id, []);
      expect((await read()).isError).toBe(true);
    } finally {
      await client.close();
      for (const task of [check, another, impl, manager]) await service.tasks.archiveTask(task.id);
    }
  });

  it("exposes compact tree checks and complete result pages through the read-only MCP credential", async () => {
    const manager = store.createTask({ title: "分页验证主控", workspaceId: importTask.workspaceId!, topicId, lead: true });
    const child = store.createTask({ title: "分页验证执行", workspaceId: importTask.workspaceId!, topicId, managerTaskId: manager.id });
    const worker = store.createSession({ ...store.getSession(mainSessionId)!, id: undefined, taskId: child.id, status: "idle", runtimeRef: null });
    const result = service.orchestration.submit(worker.id, "完整交付".repeat(1800), "完整证据尾部", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "完整证据尾部" }] });
    const client = await connect(MCP_TOKEN);
    try {
      const summary = await call(client, "task_workflow", { taskId: manager.id, view: "summary" });
      expect(summary.data.tasks.find((t: { taskId: string }) => t.taskId === child.id)).toMatchObject({ latestResult: { id: result.id }, acceptedCurrent: false });
      expect(JSON.stringify(summary.data)).not.toContain(result.summary);
      const first = await call(client, "task_read_result", { taskId: manager.id, resultId: result.id });
      expect((await call(client, "task_read_result", { taskId: manager.id, resultId: result.id, section: "all" })).data).toEqual(first.data);
      expect(first.data.nextOffset).toBe(6000);
      const last = await call(client, "task_read_result", { taskId: manager.id, resultId: result.id, offset: first.data.nextOffset });
      expect(last.data.nextOffset).toBeNull();
      expect(JSON.parse(first.data.text + last.data.text)).toEqual(result);
      // The transport strips unknown fields. The id returned in a receipt must never become
      // an implicit request for whichever delivery happens to be latest on the next page.
      const alias = await call(client, "task_read_result", { taskId: manager.id, id: result.id, offset: first.data.nextOffset });
      expect(alias.data).toEqual(last.data);
      expect((await call(client, "task_read_result", { taskId: child.id, id: "result-missing" })).isError).toBe(true);
      expect((await call(client, "task_read_result", { taskId: child.id, id: "result-other", resultId: result.id })).isError).toBe(true);
      expect((await call(client, "task_read_result", { taskId: child.id, offset: first.data.nextOffset })).isError).toBe(true);
      expect((await call(client, "task_read_result", { taskId: child.id, resultId: "latest", offset: first.data.nextOffset })).isError).toBe(true);
      expect((await call(client, "task_read_result", { taskId: child.id, offset: 0 })).data.result.id).toBe(result.id);
      expect((await call(client, "task_read_result", { taskId: manager.id, resultId: result.id, offset: -1 })).isError).toBe(true);
    } finally {
      await client.close();
      await service.tasks.archiveTask(child.id);
      await service.tasks.archiveTask(manager.id);
    }
  });

  it("needs the Host token", async () => {
    await expect(connect("wrong")).rejects.toThrow();
    const res = await fetch(`${http.url}/mcp`, { method: "POST", headers: { "content-type": "application/json", connection: "close" }, body: "{}" });
    expect(res.status).toBe(401);
  });

  it("removes the collaboration MCP capability and HTTP endpoint", async () => {
    const client = await connect();
    expect((await client.listTools()).tools.some((tool) => tool.name === "canvas_collaborate")).toBe(false);
    const removed = await client.callTool({ name: "canvas_collaborate", arguments: { fromTaskId: importTask.id, toTaskId: configTask.id } });
    expect(removed.isError).toBe(true);
    await client.close();
    const response = await fetch(`${http.url}/api/topics/${topicId}/canvas/collaboration`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", connection: "close" }, body: JSON.stringify({ fromTaskId: importTask.id, toTaskId: configTask.id }) });
    expect(response.status).toBe(404);
  });

  it("reads the board, a task, its session tree, the workspaces and the canvas", async () => {
    const client = await connect();
    const board = await call(client, "board_list");
    expect(board.data.tasks.map((t: { title: string; status: string | null; workspace: string }) => [t.title, t.status, t.workspace]).sort()).toEqual([
      ["导入重试", "awaiting-approval", "alpha"],
      ["统一配置键", "idle", "beta"],
    ]);
    expect((await call(client, "board_list", { workspace: "beta" })).data.tasks.map((t: { title: string }) => t.title)).toEqual(["统一配置键"]);
    expect((await call(client, "board_list", { column: "doing" })).data.tasks.map((t: { title: string }) => t.title)).toEqual(["统一配置键"]);

    const task = (await call(client, "task_get", { taskId: importTask.id })).data;
    expect(task).toMatchObject({ title: "导入重试", canvasGroup: "导入", dependsOn: [{ id: configTask.id, title: "统一配置键" }], dependents: [] });
    expect(task.sessions).toHaveLength(2);

    const tree = (await call(client, "session_tree", { taskId: importTask.id })).data;
    expect(tree.sessions).toHaveLength(1);
    expect(tree.sessions[0]).toMatchObject({ kind: "main", title: "计划", model: "Codex · DS", workspace: "alpha" });
    expect(tree.sessions[0].lastReply).toHaveLength(301); // 300 characters and an ellipsis, never the full transcript
    expect(tree.sessions[0].children[0]).toMatchObject({ kind: "fork", title: "退避方案" });

    const ctx = (await call(client, "project_context")).data;
    expect(ctx.workspaces.map((w: { name: string; openTasks: number }) => [w.name, w.openTasks])).toEqual([
      ["alpha", 1],
      ["beta", 1],
    ]);
    expect((await call(client, "project_context", { workspace: "alpha" })).data.openTasks.map((t: { title: string }) => t.title)).toEqual(["导入重试"]);

    // Without a caller there is no "own topic": the topic is named.
    expect((await call(client, "canvas_read")).isError).toBe(true);
    const topics = (await call(client, "topic_list")).data;
    expect(topics.topics).toEqual([expect.objectContaining({ title: "导入专题", openTasks: 2, sessions: 0 })]);
    expect([...topics.topics[0].projects].sort()).toEqual(["alpha", "beta"]);
    const topic = (await call(client, "topic_get", { topic: "导入专题" })).data;
    expect(topic.tasks.map((t: { title: string }) => t.title).sort()).toEqual(["导入重试", "统一配置键"]);
    expect(topic.canvas).toContain("分组「导入」");
    const canvas = (await client.callTool({ name: "canvas_read", arguments: { topic: "导入专题" } })) as { content: Array<{ text: string }> };
    expect(canvas.content[0]!.text).toContain("分组「导入」（工作区 alpha）");
    expect(JSON.parse(canvas.content[1]!.text).dependencies).toEqual([{ from: configTask.id, to: importTask.id }]);
    expect(canvas.content[1]!.text).not.toMatch(/"pos"|"rect"/);
    await client.close();
  });

  it("keeps the person's prompt templates when asked, and ticks the caller's own checklist", async () => {
    const alpha = store.listWorkspaces().find((w) => w.name === "alpha")!;
    const client = await connect(MCP_TOKEN, identities.tokenFor(mainSessionId));
    const saved = (await call(client, "prompt_template_save", { title: "每日巡检", body: "看一遍昨天的提交\n列出风险", workspace: "alpha" })).data as { id: string };
    expect(saved).toMatchObject({ title: "每日巡检", body: "看一遍昨天的提交\n列出风险", project: "alpha", by: "AI" });
    expect(service.promptTemplates.list()[0]).toMatchObject({ id: saved.id, workspaceId: alpha.id, by: "agent" });
    service.promptTemplates.create({ title: "全局的", body: "x" });
    expect(((await call(client, "prompt_template_list", { workspace: "alpha" })).data as Array<{ title: string; by: string }>).map((t) => [t.title, t.by])).toEqual([["全局的", "人"], ["每日巡检", "AI"]]);
    expect((await call(client, "prompt_template_save", { id: saved.id, workspace: "all" })).data).toMatchObject({ project: "全局" });
    const unknown = await call(client, "prompt_template_save", { title: "x", body: "y", workspace: "nope" });
    expect(unknown.isError).toBe(true);
    expect(unknown.content[0]!.text).toBe("没有叫 nope 的项目");
    expect((await call(client, "prompt_template_delete", { id: saved.id })).data).toMatchObject({ removed: { title: "每日巡检" } });
    expect(service.promptTemplates.list().map((t) => t.title)).toEqual(["全局的"]);

    // A checklist on the caller's task (older tasks have them from 扩展包 templates): task_get shows it, checklist_check ticks it.
    for (const [position, text] of ["读规范", "实现"].entries()) {
      store.putChecklistItem({ id: `chk-${position}`, taskId: importTask.id, position, text, done: false, doneBySessionId: null, doneAt: null, source: "demo/t" });
    }
    store.putChecklistItem({ id: "chk-other", taskId: configTask.id, position: 0, text: "别人的", done: false, doneBySessionId: null, doneAt: null, source: "demo/t" });
    expect((await call(client, "checklist_check", { itemId: "chk-0" })).data).toEqual({ id: "chk-0", text: "读规范", done: true });
    const task = (await call(client, "task_get", { taskId: importTask.id })).data as { checklist: unknown };
    expect(task.checklist).toEqual([{ id: "chk-0", text: "读规范", done: true, by: "计划" }, { id: "chk-1", text: "实现", done: false }]);
    expect((await call(client, "checklist_check", { itemId: "chk-0", done: false })).data).toMatchObject({ done: false });
    const refused = await call(client, "checklist_check", { itemId: "chk-other" });
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toBe("a session can only tick its own task's checklist");
    await client.close();
  });

  it("offers schedule_propose only to the scheduler's sessions", async () => {
    const alpha = store.listWorkspaces().find((w) => w.name === "alpha")!;
    const scheduler = service.planning.schedulerTask();
    const round = store.createSession({ taskId: scheduler.id, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "p-ds", workspaceId: alpha.id, title: "调度", status: "idle", writer: "workbench", runtimeRef: "t-sched" });
    const todo = service.planning.addTodo({ text: "统一掉落表格式", workspaceId: alpha.id });

    const normal = await connect(MCP_TOKEN, identities.tokenFor(mainSessionId));
    expect((await normal.listTools()).tools.map((t) => t.name)).not.toContain("schedule_propose");
    await normal.close();

    const client = await connect(MCP_TOKEN, identities.tokenFor(round.id));
    expect((await client.listTools()).tools.map((t) => t.name)).toContain("schedule_propose");
    const made = (await call(client, "schedule_propose", { todoId: todo.id, profileId: "p-ds", prompt: "统一 drops.json", reason: "alpha 空闲" })).data;
    expect(made).toMatchObject({ state: "pending" });
    expect(service.planning.proposals({ state: "pending" })).toMatchObject([{ todoId: todo.id, sessionId: round.id, workspaceId: alpha.id, reason: "alpha 空闲" }]);
    const again = await call(client, "schedule_propose", { todoId: todo.id, profileId: "p-ds", prompt: "再来" });
    expect(again.isError).toBe(true);
    expect(again.content[0]!.text).toBe("this todo already has a pending proposal");
    await client.close();
  });

  it("asks the person for a decision; the answer comes back as mail", async () => {
    const client = await connect(MCP_TOKEN, identities.tokenFor(mainSessionId));
    const asked = (await call(client, "decision_request", { question: "重试几次？", options: ["3 次", "5 次"] })).data;
    expect(asked).toMatchObject({ state: "open" });
    expect(service.collab.decisions({ state: "open" })).toMatchObject([{ id: asked.id, sessionId: mainSessionId, taskId: importTask.id, options: ["3 次", "5 次"] }]);
    expect((await call(client, "decision_request", { question: " " })).isError).toBe(true);
    // Evidence goes in detail (2026-11-17); a blank one is left out.
    const withDetail = (await call(client, "decision_request", { question: "按哪张表改？", detail: "- `Data!C1` 是 Type\n- HEAD 二进制相同" })).data;
    const blank = (await call(client, "decision_request", { question: "要备份吗？", detail: "  " })).data;
    expect(service.collab.decisions({ state: "open" }).find((d) => d.id === withDetail.id)?.detail).toBe("- `Data!C1` 是 Type\n- HEAD 二进制相同");
    expect(service.collab.decisions({ state: "open" }).find((d) => d.id === blank.id)).not.toHaveProperty("detail");
    service.collab.answerDecision(withDetail.id, "C 列");
    service.collab.answerDecision(blank.id, "要");
    await call(client, "mailbox_read");
    service.collab.answerDecision(asked.id, "3 次");
    const read = (await call(client, "mailbox_read")).data as { messages: Array<{ text: string; from: unknown }> };
    expect(read.messages).toMatchObject([{ text: "针对你的问题「重试几次？」，我的决定：3 次", from: "person" }]);
    const address={kind:"session",sessionId:mainSessionId};
    const same="传话已送达";
    for (const origin of ["person","relay","dispatch","manager","plane-requester"] as const)
      service.collab.sendMail(null,address,same,undefined,origin);
    const legacy=service.collab.sendMail(null,address,same);
    store.putMail({...legacy,origin:undefined});
    const delivered=(await call(client,"mailbox_read")).data as {messages:Array<{from:string;text:string}>};
    expect(delivered.messages.map(m=>m.from).sort()).toEqual(["dispatch","manager","person","plane-requester","relay","unknown"]);
    expect(delivered.messages.every(m=>m.text===same)).toBe(true);
    await client.close();
  });

  // 2026-11-17: a 2220-character question was refused by the Host; the limits are in the tool schemas so the model sees them first.
  it("shows the Host's text limits in the tool schemas", async () => {
    const client = await connect(MCP_TOKEN, identities.tokenFor(mainSessionId));
    const props = async (name: string) => ((await client.listTools()).tools.find((t) => t.name === name)!.inputSchema.properties ?? {}) as Record<string, { maxLength?: number; maxItems?: number; items?: { maxLength?: number } }>;
    const decision = await props("decision_request");
    expect(decision.question!.maxLength).toBe(2000);
    expect(decision.options).toMatchObject({ maxItems: 6, items: { maxLength: 200 } });
    expect(decision.detail!.maxLength).toBe(8000);
    expect((await props("task_note_add")).text!.maxLength).toBe(8000);
    expect((await props("mailbox_send")).text!.maxLength).toBe(8000);
    expect((await props("canvas_callout")).text!.maxLength).toBe(2000);
    const tooLong = await call(client, "decision_request", { question: "问".repeat(2001) });
    expect(tooLong.isError).toBe(true);
    expect(service.collab.decisions({ state: "open" })).toHaveLength(0);
    await client.close();
  });

  it("arranges the canvas for an identified caller: groups, dependencies, placement", async () => {
    const client = await connect(MCP_TOKEN, identities.tokenFor(mainSessionId));
    const made = (await call(client, "canvas_group_create", { title: "配置", workspace: "beta" })).data as { groupId: string };
    expect((await call(client, "canvas_group_create", { title: "x", workspace: "nope" })).isError).toBe(true);
    // Reversing the historical prerequisite by adding the opposite edge would create a cycle.
    const previous = service.canvases.canvas(topicId);
    const cycle = await call(client, "canvas_depend", { fromTaskId: importTask.id, toTaskId: configTask.id });
    expect(cycle.isError).toBe(true);
    expect(cycle.content[0]!.text).toContain("依赖会形成循环");
    expect(service.canvases.canvas(topicId)).toEqual(previous);
    expect((await call(client, "canvas_place", { taskId: configTask.id, groupId: made.groupId })).data).toMatchObject({ groupId: made.groupId });
    const canvas = service.canvases.canvas(topicId);
    expect(canvas.edges).toEqual(previous.edges);
    expect(canvas.groups.find((g) => g.id === made.groupId)).toMatchObject({ title: "配置", workspaceId: expect.any(String) });
    expect(canvas.nodes.find((n) => n.kind === "task" && n.taskId === configTask.id)).toMatchObject({ groupId: made.groupId });
    await client.close();
    const anonymous = await connect(MCP_TOKEN);
    expect((await call(anonymous, "canvas_group_create", { title: "y" })).isError).toBe(true);
    await anonymous.close();
  });

  it("describes tasks and marks the canvas with colours, within the caller's topic (2026-10-17)", async () => {
    const client = await connect(MCP_TOKEN, identities.tokenFor(mainSessionId));
    // Its own task by default, another task of its topic by id.
    expect((await call(client, "task_describe", { description: "  导入失败时重试三次  " })).data).toMatchObject({ taskId: importTask.id, description: "导入失败时重试三次" });
    expect((await call(client, "task_describe", { taskId: configTask.id, description: "对齐配置键" })).data).toMatchObject({ taskId: configTask.id });
    expect(service.store.getTask(configTask.id)?.description).toBe("对齐配置键");
    expect((await call(client, "task_describe", { taskId: "nope", description: "x" })).isError).toBe(true);
    // Colours: a task card, then off again; an unknown target is refused.
    service.canvases.canvasPlaceTask(importTask.id, null);
    expect((await call(client, "canvas_color", { target: importTask.id, color: "red" })).data).toMatchObject({ color: "red" });
    expect(service.canvases.canvas(topicId).nodes.find((n) => n.kind === "task" && n.taskId === importTask.id)).toMatchObject({ color: "red" });
    const outline = (await call(client, "canvas_read")).content[0]!.text;
    expect(outline).toContain("【红】");
    expect(outline).toContain("说明：导入失败时重试三次");
    await call(client, "canvas_color", { target: importTask.id, color: "none" });
    expect(service.canvases.canvas(topicId).nodes.find((n) => n.kind === "task" && n.taskId === importTask.id)).not.toHaveProperty("color");
    expect((await call(client, "canvas_color", { target: "nope", color: "blue" })).isError).toBe(true);
    // Both run without asking (their changes are marks and text on the caller's own topic).
    const tools = (await client.listTools()).tools;
    expect(tools.find((t) => t.name === "task_describe")?.annotations?.readOnlyHint).toBe(false);
    await client.close();
  });

  it("reads only the requested order guide through the MCP schema", async () => {
    const client = await connect(MCP_TOKEN, identities.tokenFor(mainSessionId));
    try {
      const read = async (section?: string) => (await text(client, "amo_guide", section ? { section } : {})).text;
      const overview = await read();
      expect(overview).toContain("unity-submit");
      expect(overview).not.toMatch(/fixturePaths|playModeCheckCount|repairPaths/);
      expect(await read("order")).toContain("plane-requester");
      expect(await read("order-delivery")).toContain("outputIncludes");
      expect(await read("unity-plan")).toContain("fixturePaths");
      expect(await read("unity-test")).toContain("AMO_UNITY_RUN_READY");
      expect(await read("unity-visual")).toContain("screenshots.json");
      expect(await read("unity-submit")).toContain("playModeCheckCount");
      expect(await read("unity-rework")).toContain("repairPaths");
    } finally {
      await client.close();
    }
  });

  it("tells a session its role; a 主控 reads documents written by the topic session", async () => {
    const client = await connect(MCP_TOKEN, identities.tokenFor(mainSessionId));
    const card = (await text(client, "amo_whoami")).text;
    expect(card).toContain("你在 AMO Studio 里的角色：执行");
    expect(card).toContain("导入重试");
    expect(card).toContain("专题：导入专题");
    expect(card).toContain("专题的主控：还没有");
    expect((await text(client, "amo_guide", { section: "lead" })).text).toContain("# 主控");
    expect((await text(client, "amo_guide")).text).toContain("可选的 section");
    // Execution tasks leave document writing to the topic session or its lead.
    const refused = await call(client, "topic_doc_write", { title: "迁移计划", body: "先导入" });
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toContain("只有主控或专题会话");
    await client.close();
    const owner = store.createTask({ title: "导入主控", workspaceId: importTask.workspaceId, topicId, lead: true });
    const session = bindLeadFixture(service, store.createSession({ ...store.getSession(mainSessionId)!, id: undefined, taskId: owner.id, status: "idle", runtimeRef: null }));
    const leadClient = await connect(MCP_TOKEN, identities.tokenFor(session.id));
    expect((await text(leadClient, "amo_whoami")).text).toContain("角色：主控");
    expect((await leadClient.listTools()).tools.some((t) => t.name === "topic_doc_write")).toBe(true);
    const topicSession = store.createSession({ taskId: null, topicId, parentId: null, kind: "main", runtime: "codex", profileId: "p-ds", workspaceId: importTask.workspaceId, title: "专题", status: "idle", writer: "workbench", runtimeRef: null });
    const topicClient = await connect(MCP_TOKEN, identities.tokenFor(topicSession.id));
    const doc = (await call(topicClient, "topic_doc_write", { title: "迁移计划", body: "1. 先导入\n2. 再统一配置键" })).data as { id: string };
    await call(topicClient, "topic_doc_write", { docId: doc.id, body: "1. 先导入（已完成）" });
    await topicClient.close();
    const listed = (await call(leadClient, "topic_docs")).data as { docs: Array<{ id: string; title: string }> };
    expect(listed.docs).toMatchObject([{ id: doc.id, title: "迁移计划" }]);
    expect((await call(leadClient, "topic_docs", { docId: doc.id })).data).toMatchObject({ title: "迁移计划", body: "1. 先导入（已完成）" });
    expect((await call(leadClient, "topic_doc_write", { docId: doc.id, body: "主控已调整分工" })).isError).not.toBe(true);
    const leadCard = (await text(leadClient, "amo_whoami")).text;
    expect(leadCard).toContain("专题文档：1 篇（topic_docs");
    expect(leadCard).not.toContain("「迁移计划」");
    await leadClient.close();
    // Without an identity: no role card.
    const anonymous = await connect(MCP_TOKEN);
    expect((await text(anonymous, "amo_whoami")).isError).toBe(true);
    await anonymous.close();
  });

  it("reports only the current server's tool metadata, keeping the default identity response", async () => {
    const client = await connect(MCP_TOKEN, identities.tokenFor(mainSessionId));
    try {
      const names = (await client.listTools()).tools.map(t => t.name);
      const view = (await call(client,"amo_whoami",{view:"tools"})).data;
      expect(view.tools.map((t:{name:string})=>t.name)).toEqual(names);
      expect(view.tools.find((t:{name:string})=>t.name==="amo_whoami")).toEqual({name:"amo_whoami",title:"我的角色",readOnly:true,autoApprove:true});
      expect((await text(client,"amo_whoami")).text).toContain("角色");
    } finally { await client.close(); }
  });

  it("lets a DSH lead assign managed tasks automatically", async () => {
    const lead = store.createTask({ title: "DSH 主控", workspaceId: importTask.workspaceId, topicId, lead: true });
    const session = bindLeadFixture(service, store.createSession({ taskId: lead.id, topicId: null, parentId: null, kind: "main", runtime: "dsh", profileId: "p-dsh", workspaceId: lead.workspaceId, title: "分配", status: "idle", writer: "workbench", runtimeRef: null }));
    const client = await connect(MCP_TOKEN, identities.tokenFor(session.id));
    try {
      const names = (await client.listTools()).tools.map((t) => t.name);
      expect((await call(client,"amo_whoami",{view:"tools"})).data.tools.map((t:{name:string})=>t.name)).toEqual(names);
      expect(names).toContain("task_plan_propose");
      expect(names).toContain("task_describe");
      expect(names).toContain("task_message");
      expect(names).toContain("mailbox_read");
      expect(names).toContain("canvas_group_create");
      expect(names).toContain("canvas_move");
      expect(names).toContain("canvas_arrange");
      expect(names).toContain("topic_doc_write");
      expect(names).toContain("task_update");
      expect(names).not.toContain("task_archive");
      expect(names).not.toContain("topic_archive");
      expect(names).not.toContain("session_start");
      expect(names).not.toContain("session_switch_worktree");
      expect((await call(client, "canvas_group_create", { title: "主控直接建组" })).isError).not.toBe(true);
      const before = store.listTasks().length;
      const proposal = await call(client, "task_plan_propose", { summary: "把实现交给执行任务", tasks: [{ title: "执行导入修复", description: "修复导入重试", firstMessage: "检查失败原因并修复", model: "p-ds" }] });
      expect(proposal.isError).not.toBe(true);
      expect(service.taskPlans.list().find((p) => p.id === proposal.data.proposalId)).toMatchObject({ state: "accepted", fromSessionId: session.id, tasks: [{ title: "执行导入修复" }] });
      expect(store.listTasks()).toHaveLength(before + 1);
      expect(store.getTask(proposal.data.created[0].taskId)?.managerTaskId).toBe(lead.id);
    } finally {
      await client.close();
    }
  });

  it.each(["pi", "antigravity"] as const)("scopes %s fallback plans to the caller's running turn over HTTP", async (runtime) => {
    const name = "session_update_plan";
    const token = identities.issue(false, runtime === "antigravity" ? "plan" : undefined);
    const s = store.createSession({ taskId: configTask.id, topicId: null, parentId: null, kind: "main", runtime, profileId: runtime, workspaceId: configTask.workspaceId, title: "", status: "running", writer: "workbench", runtimeRef: runtime });
    if (runtime === "pi") identities.bind(token, s.id);
    const client = await connect(MCP_TOKEN, token);
    const plan = [{ step: "检查", status: "in_progress" }];
    try {
      expect((await client.listTools()).tools.map(t => t.name)).toContain(name);
      if (runtime === "antigravity") {
        expect((await call(client, name, { plan })).isError).toBe(true);
        identities.bind(token, s.id);
      }
      expect((await call(client, name, { plan })).isError).toBe(true);
      const createdAt = new Date().toISOString();
      const turn = store.appendItem({ id: `turn-${runtime}`, sessionId: s.id, type: "turn", turnId: runtime, startedAt: createdAt, createdAt, state: "running" });
      expect((await call(client, name, { plan })).data.progress).toBe("0/1 已完成");
      expect((await call(client, name, { plan: [{ step: "检查", status: "completed" }] })).data.progress).toBe("1/1 已完成");
      expect((await call(client, name, { plan: [{ step: " ", status: "completed" }] })).isError).toBe(true);
      const plans = () => store.findItems(s.id, "tool", { name: "update_plan" });
      expect(plans()).toMatchObject([{ input: "✓ 检查", raw: { turnId: runtime } }]);
      expect(store.findItems(mainSessionId, "tool", { name: "update_plan" })).toEqual([]);
      await call(client, name, { plan: [] });
      expect(plans()).toMatchObject([{ input: "", summary: "0/0 已完成" }]);
      await call(client, name, { plan });
      if (turn.type === "turn") store.replaceItem({ ...turn, state: "completed" });
      expect((await call(client, name, { plan })).isError).toBe(true);
      store.appendItem({ id: `next-${runtime}`, sessionId: s.id, type: "turn", turnId: "next", startedAt: createdAt, createdAt, state: "running" });
      await call(client, name, { plan: [] });
      expect(plans()).toMatchObject([{ input: "→ 检查" }, { input: "", summary: "0/0 已完成", raw: { turnId: "next" } }]);
    } finally { await client.close(); }
  });

  it("archives only the exact topic or task tree requested and refuses a busy cascade before changing anything", async () => {
    const workspaceId = importTask.workspaceId;
    const topic = service.topics.createTopic({ title: "同名协作" });
    const other = service.topics.createTopic({ title: topic.title });
    const lead = store.createTask({ workspaceId, topicId: topic.id, title: "等待验收", lead: true, column: "review" });
    const child = store.createTask({ workspaceId, topicId: topic.id, title: "下辖", managerTaskId: lead.id, column: "done" });
    const sibling = store.createTask({ workspaceId, topicId: topic.id, title: "独立任务" });
    const untouched = store.createTask({ workspaceId, topicId: other.id, title: lead.title });
    const session = (taskId: string | null) => store.createSession({ taskId, topicId: taskId ? null : topic.id, parentId: null, kind: "main", runtime: "codex", profileId: "p-ds", workspaceId, title: "", status: "idle", writer: "workbench", runtimeRef: null });
    const requester = session(untouched.id), worker = session(child.id), coordinator = session(null), independent = session(sibling.id);
    const client = await connect(MCP_TOKEN, identities.tokenFor(requester.id));
    const anonymous = await connect(MCP_TOKEN);
    const managed = await connect(MCP_TOKEN, identities.tokenFor(worker.id));
    try {
      const catalog = (await client.listTools()).tools;
      const restricted = (await managed.listTools()).tools;
      const input = { sessionId: requester.id, type: "user" as const, createdAt: new Date().toISOString(), text: "先归档主控，再归档这个专题", fromPerson: true, desktopInput:true as const };
      store.appendItem({ ...input, id: "archive-relay", relayFromSessionId: worker.id });
      expect((await text(client, "task_archive", { taskId: lead.id })).text).toContain("本人最新");
      store.appendItem({ ...input, id: "archive-person" });
      for (const name of ["task_archive", "topic_archive"]) {
        expect(catalog.find(t => t.name === name)?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
        expect(restricted.some(t => t.name === name)).toBe(false);
        expect((await call(client, name)).isError).toBe(true);
        expect((await call(anonymous, name, name === "task_archive" ? { taskId: lead.id } : { topicId: topic.id })).isError).toBe(true);
      }
      expect((await text(client, "topic_archive", { topicId: topic.title })).isError).toBe(true);
      expect((await text(client, "task_archive", { taskId: lead.title })).isError).toBe(true);
      expect((await text(client, "topic_archive", { topicId: other.id })).text).toContain("当前会话");
      expect((await text(client, "task_archive", { taskId: untouched.id })).text).toContain("当前会话");
      store.updateSession(worker.id, { status: "awaiting-answer" });
      expect((await text(client, "task_archive", { taskId: lead.id })).text).toContain(worker.id);
      expect((await text(client, "topic_archive", { topicId: topic.id })).text).toContain(worker.id);
      expect(store.getTopic(topic.id)?.archivedAt).toBeNull();
      for (const t of [lead, child, sibling]) expect(store.getTask(t.id)?.archivedAt).toBeNull();
      expect(store.getSession(coordinator.id)?.archivedAt).toBeNull();
      store.updateSession(worker.id, { status: "idle" });
      const first = (await call(client, "task_archive", { taskId: lead.id })).data;
      expect(first).toMatchObject({ taskId: lead.id, archived: true, alreadyArchived: false, taskIds: [lead.id, child.id], sessionIds: [worker.id] });
      expect(store.getTask(lead.id)).toMatchObject({ archivedAt: first.archivedAt, column: "review" });
      expect(store.getTask(child.id)?.archivedAt).toBeTruthy();
      expect(store.getSession(worker.id)?.archivedAt).toBeTruthy();
      expect(store.getTask(sibling.id)?.archivedAt).toBeNull();
      expect((await call(client, "task_archive", { taskId: lead.id })).data).toMatchObject({ alreadyArchived: true, archivedAt: first.archivedAt, taskIds: [] });
      store.updateSession(coordinator.id, { writer: "terminal-handoff" });
      expect((await text(client, "topic_archive", { topicId: topic.id })).text).toContain(coordinator.id);
      store.updateSession(coordinator.id, { writer: "workbench" });
      const next = store.createTask({ workspaceId, topicId: topic.id, title: "另一个主控", lead: true, column: "review" });
      const middle = store.createTask({ workspaceId, topicId: topic.id, title: "下级主控", lead: true, managerTaskId: next.id });
      const leaf = store.createTask({ workspaceId, topicId: topic.id, title: "下级执行", managerTaskId: middle.id });
      const leafSession = session(leaf.id);
      store.updateSession(leafSession.id, { status: "running" });
      expect((await text(client, "topic_archive", { topicId: topic.id })).text).toContain(leafSession.id);
      expect(store.getTask(sibling.id)?.archivedAt).toBeNull();
      store.updateSession(leafSession.id, { status: "idle" });
      const second = (await call(client, "topic_archive", { topicId: topic.id })).data;
      expect(second).toMatchObject({ topicId: topic.id, archived: true, alreadyArchived: false });
      expect(second.taskIds.sort()).toEqual([sibling.id, next.id, middle.id, leaf.id].sort());
      expect(second.sessionIds.sort()).toEqual([coordinator.id, independent.id, leafSession.id].sort());
      expect(store.getTopic(topic.id)?.archivedAt).toBeTruthy();
      for (const t of [sibling, next, middle, leaf]) expect(store.getTask(t.id)?.archivedAt).toBeTruthy();
      for (const s of [coordinator, independent, leafSession]) expect(store.getSession(s.id)?.archivedAt).toBeTruthy();
      expect((await call(client, "topic_archive", { topicId: topic.id })).data).toMatchObject({ alreadyArchived: true, archivedAt: second.archivedAt, sessionIds: [] });
      expect(store.getTopic(other.id)?.archivedAt).toBeNull();
      expect(store.getTask(untouched.id)?.archivedAt).toBeNull();
      expect(store.getSession(requester.id)?.archivedAt).toBeNull();
    } finally {
      await Promise.all([client.close(), anonymous.close(), managed.close()]);
    }
  });

  it("answers an unknown id with a readable tool error", async () => {
    const client = await connect();
    const r = await call(client, "task_get", { taskId: "nope" });
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toBe("task nope not found");
    await client.close();
  });
});
