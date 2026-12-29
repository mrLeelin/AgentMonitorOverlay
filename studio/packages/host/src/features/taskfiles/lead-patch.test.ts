import { linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ModelProfile } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { amoToolsFor } from "../../mcp/tools.js";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { consumeMessagePurpose } from "../../runtime/message-purpose.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { manualLeadPermission } from "../../store/bot-leads.js";
import { readExecutionPolicy, saveExecutionPolicy } from "../../store/execution-policy.js";
import { expireLeadPatches, pendingLeadPatches } from "../../store/lead-patches.js";
import { setTaskExecutionPermission } from "../../store/task-execution-permission.js";
import { bindLeadFixture } from "../botleads/lead.test-support.js";
import { previewDocument } from "./lead-patch-file.js";
import { endLeadTurn, leadTurnBusy, startLeadTurn, reserveLeadTurn } from "../../store/lead-turn.js";
import { leadFileStatus, reserveAutomaticLeadWrite } from "./lead-patch-scope.js";
import { decideLeadPatch, leadPatchTools } from "./lead-patch.js";

const profiles: ModelProfile[] = [{ id: "p", label: "测试", runtime: "codex", provider: null, model: "test-model" }];
const edit = { path: "README.md", before: "首次启劫", after: "首次启动", reason: "更正错字" };
const original = "\uFEFF# 说明\r\n首次启劫\r\n其他段落\n最后一行";
let root: string, file: string, workspaceId: string, taskId: string, sessionId: string, topicId: string;
let store: Store, servers: FakeServers, host: HostService;
function createSession(task: string, runtime: "codex" | "claude" = "codex") {
  return store.createSession({ parentId: null, kind: "main", runtime, profileId: "p", workspaceId, title: "", status: "idle", writer: "workbench", runtimeRef: null, taskId: task, topicId: null });
}
function worker(permission: "workspace-write" | "read-only") {
  const task = store.createTask({ title: "子卡", managerTaskId: taskId, topicId, workspaceId });
  setTaskExecutionPermission(store, task.id, permission);
  return task;
}
// Exercise the historical document format directly. Live MCP and HTTP entry points are retired.
const tool = (id = sessionId) => leadPatchTools(host, { sessionId: id })[0];
async function propose() {
  expect(await tool()!.run(edit)).not.toHaveProperty("isError", true);
  const item = store.findItems(sessionId, "notice", { "leadPatch.state": "pending" })[0];
  if (item?.type !== "notice" || !item.leadPatch) throw new Error("missing proposal");
  const { baseHash, resultHash } = item.leadPatch;
  const body = { decision: "apply", baseHash, resultHash };
  return { item, body, choose: (decision = "apply") => decideLeadPatch(host, sessionId, item.id, { ...body, decision }) };
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-lead-patch-"));
  file = join(root, edit.path);
  writeFileSync(file, original);
  store = new Store(join(root, "studio.db"));
  servers = new FakeServers(profiles);
  host = new HostService(store, new CodexRuntime({ store, servers, profiles }), profiles);
  workspaceId = store.addWorkspace({ name: "项目", path: root }).id;
  topicId = host.topics.createTopic({ title: "审查" }).id;
  taskId = store.createTask({ title: "主控", topicId, workspaceId, lead: true }).id;
  sessionId = bindLeadFixture(host, createSession(taskId)).id;
});
afterEach(async () => {
  vi.restoreAllMocks();
  host.taskPlans.stop();
  await host.taskPlans.startReady();
  await servers.close();
  store.close();
  removeTempDir(root);
});

function automaticFixture() {
  const expected = host.config.settings().leadFilePolicy!;
  host.config.updateSettings({ leadFilePolicy: { expected, value: { ...expected, defaultMode: "autowrite" } } });
  store.appendItem({ id: "work", sessionId, createdAt: new Date().toISOString(), type: "user", fromPerson: true, messagePurpose: "work", text: "处理" });
  return store.getSession(sessionId)!;
}

it("holds the checkout across dispatch, a late completion and background commands", () => {
  const lead = automaticFixture();
  expect(reserveAutomaticLeadWrite(host, lead, "work")).toBe(false);
  reserveLeadTurn(store, lead, root, false);
  expect(leadFileStatus(host, lead.id).automatic).toBe(false);
  const card = worker("workspace-write");
  const start = () => host.taskPlans.assertDependencyExecution(card.id, "work");
  expect(start).toThrow(/主控写入/);
  expect(() => host.taskPlans.assertDependencyExecution(card.id, "inquiry")).not.toThrow();
  startLeadTurn(store, lead, "current");
  endLeadTurn(store, lead, "old");
  expect(start).toThrow(/主控写入/);
  const now = new Date().toISOString();
  store.appendItem({ id: "pending-job", sessionId, createdAt: now, type: "background", taskId: "job", command: "mock", state: "running", startedAt: now });
  endLeadTurn(store, lead, "current");
  expect(start).toThrow(/主控写入/);
  store.db.prepare("UPDATE items SET body=json_set(body, '$.state', 'completed') WHERE id=?").run("pending-job");
  expect(start).not.toThrow();
  expect(leadTurnBusy(store, root)).toBe(false);
});

it.each(["plane", "task-plan", "automation", "legacy-binding"])("does not promote a %s appointment on personal input", async kind => {
  const lead = automaticFixture();
  store.db.prepare("UPDATE studio_bot_lead_terms SET source=? WHERE task_id=?").run(JSON.stringify({ kind }), taskId);
  expect(reserveAutomaticLeadWrite(host, lead, "work")).toBe(false);
  await expect(host.sessions.updateSessionOptions(sessionId, { permission: "workspace-write" })).rejects.toThrow();
});

it("honors a Bot override even when equal to its old default, without overriding work scope or review", () => {
  const lead = automaticFixture();
  const botId = host.botLeads.currentTerm(taskId)!.botId;
  const expected = host.config.settings().leadFilePolicy!;
  const pinned = { ...expected, botDefault: "readonly", botOverrides: { [botId]: "readonly" } };
  host.config.updateSettings({ leadFilePolicy: { expected, value: pinned } });
  host.config.updateSettings({ leadFilePolicy: { expected: pinned, value: { ...pinned, botDefault: "autowrite" } } });
  expect(reserveAutomaticLeadWrite(host, lead, "work")).toBe(false);
  host.config.updateSettings({ leadFilePolicy: { expected: host.config.settings().leadFilePolicy, value: expected } });
  store.updateTask(taskId, { column: "review" });
  expect(reserveAutomaticLeadWrite(host, lead, "work")).toBe(false);
  store.updateTask(taskId, { column: "doing" });
  store.db.prepare("UPDATE studio_bots SET data=json_set(data,'$.preferences.workProjectIds',json('[]')) WHERE id=?").run(botId);
  expect(reserveAutomaticLeadWrite(host, lead, "work")).toBe(false);
});

it("blocks direct writes even after an execution card finishes", async () => {
  const card = worker("workspace-write");
  for (const column of ["doing", "done"] as const) {
    store.updateTask(card.id, { column });
    await expect(host.sessions.updateSessionOptions(sessionId, { permission: "workspace-write" })).rejects.toThrow(/主控/);
    expect(store.getSession(sessionId)?.options.permission).toBe("read-only");
  }
});

it("retains managed dispatch while refusing manual full access", async () => {
  await expect(host.sessions.updateSessionOptions(sessionId, { permission: "full-auto" })).rejects.toThrow(/主控/);
  await expect(host.taskPlans.propose(sessionId, { summary: "调查", tasks: [{ key: "doc", title: "调查", permission: "read-only" }] })).resolves.toBeDefined();
});

it("does not confuse a disjoint project directory with the active lead checkout", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amo-studio-test-lead-elsewhere-"));
  try {
    const other = store.addWorkspace({ path: dir, name: "另一个项目" });
    const independent = store.createTask({ title: "旁路任务", workspaceId: other.id });
    setTaskExecutionPermission(store, independent.id, "workspace-write");
    expect((await propose()).choose()).toMatchObject({ leadPatch: { state: "applied" } });
  } finally { removeTempDir(dir); }
});

it("retires the MCP entry and validates the legacy document format", async () => {
  expect(amoToolsFor(host, { sessionId }).filter(t => t.name.includes("patch")).map(t => t.name)).toEqual([]);
  expect(tool()!.autoApprove).toBe(true);
  const { item, body, choose } = await propose();
  expect(item.leadPatch).toMatchObject({ ...edit, line: 2, state: "pending" });
  expect((await propose()).item.id).toBe(item.id);
  expect(store.findItems(sessionId, "notice")).toHaveLength(1);
  expect((await tool()!.run({ ...edit, after: "另一个版本" })).isError).toBe(true);
  expect(() => decideLeadPatch(host, sessionId, item.id, { ...body, after: "篡改" })).toThrow();
  expect(() => decideLeadPatch(host, sessionId, item.id, { ...body, baseHash: "bad" })).toThrow();
  expect(() => decideLeadPatch(host, "not-the-lead", item.id, body)).toThrow();
  expect(readFileSync(file, "utf8")).toBe(original);
  expect(choose()).toMatchObject({ leadPatch: { state: "applied", decidedAt: expect.any(String) } });
  const reply = await amoToolsFor(host, { sessionId }).find(t => t.name === "task_get")!.run({});
  expect(JSON.parse(reply.content[0]!.text)).toMatchObject({ latestLeadPatch: { itemId: item.id, state: "applied", line: 2, path: edit.path, resultHash: body.resultHash } });
  expect(readFileSync(file, "utf8")).toBe(original.replace(edit.before, edit.after));
  expect(store.getSession(sessionId)?.options.permission).toBe("read-only");
  expect(store.getKv("codex-lead-grant:" + sessionId)).toBeFalsy();
  expect(readdirSync(root).filter(f => f.startsWith(".amo-patch"))).toEqual([]);
  writeFileSync(file, original);
  expect(() => choose()).toThrow(/已经处理/);
  expect(readFileSync(file, "utf8")).toBe(original);
});

it("retains a pending proposal on a paged transcript and makes rejection final", async () => {
  const { choose, item } = await propose();
  store.appendItem({ sessionId, id: "last", createdAt: new Date().toISOString(), type: "agent", markdown: "等待确认", streaming: false });
  expect(host.sessions.items(sessionId, 0, 1).map(i => i.id)).toEqual([item.id, "last"]);
  expect(choose("reject")).toMatchObject({ leadPatch: { state: "rejected" } });
  expect(host.sessions.items(sessionId, 0, 1).map(i => i.id)).toEqual(["last"]);
  expect(() => choose()).toThrow();
  expect(readFileSync(file, "utf8")).toBe(original);
});

function projectPermission(mode: "standard" | "read-only", global = false) {
  const value = { ownerBased: true, defaultMode: mode, projects: [] };
  saveExecutionPolicy(store, { expected: readExecutionPolicy(store), value });
}

function taskPermission(id: string, choice: "read-only" | "inherit") {
  host.tasks.updateExecutionSetting(id, { choice, revision: host.tasks.executionSetting(id).revision, confirmElevation: choice === "inherit" });
}

it.each(["task", "ancestor"])("does not revive an old Apply button after %s write access is restored", async origin => {
  const owner = origin === "ancestor" ? store.createTask({ title: "上级", topicId, workspaceId, lead: true, leadMode: "local" }).id : taskId;
  if (owner !== taskId) store.updateTask(taskId, { managerTaskId: owner });
  projectPermission("standard", origin === "global");
  const previous = await propose();
  const set = (readOnly: boolean) => {
    if (origin === "project" || origin === "global") projectPermission(readOnly ? "read-only" : "standard", origin === "global");
    else taskPermission(owner, readOnly ? "read-only" : "inherit");
  };
  set(true);
  expect((await tool()!.run(edit)).isError).toBe(true);
  set(false);
  // Simulate a missed invalidation for one case. All others use the actual persisted decision.
  if (origin === "ancestor") store.replaceItem(previous.item);
  expect(() => host.taskFiles.decide(sessionId, previous.item.id, previous.body)).toThrow("停用");
  expect(previous.choose()).toMatchObject({ leadPatch: { state: "expired" } });
  expect(readFileSync(file, "utf8")).toBe(original);
  const next = await propose();
  expect(next.item.id).not.toBe(previous.item.id);
  expect(next.choose()).toMatchObject({ leadPatch: { state: "applied" } });
  expect(readFileSync(file, "utf8")).toBe(original.replace(edit.before, edit.after));
});

it("counts and expires only pending document notices for the selected task, including older pages", async () => {
  const rejected = await propose();
  rejected.choose("reject");
  const current = await propose();
  const otherId = store.createTask({ title: "另一主控", topicId, workspaceId, lead: true }).id;
  const otherSession = bindLeadFixture(host, createSession(otherId)).id;
  expect((await tool(otherSession)!.run(edit)).isError).toBeFalsy();
  store.appendItem({ sessionId, id: "after", createdAt: new Date().toISOString(), type: "agent", markdown: "等待决定", streaming: false });
  expect(pendingLeadPatches(store, taskId)).toMatchObject([{ id: current.item.id, sessionId, leadPatch: { path: edit.path, line: 2 } }]);
  expect(expireLeadPatches(store, taskId)).toMatchObject([{ id: current.item.id, level: "warning", leadPatch: { state: "expired", decidedAt: expect.any(String) } }]);
  expect(expireLeadPatches(store, taskId)).toEqual([]);
  expect(store.getItem(rejected.item.id)).toMatchObject({ leadPatch: { state: "rejected" } });
  expect(pendingLeadPatches(store, otherId)).toHaveLength(1);
  expect(host.sessions.items(sessionId, 0, 1).map(i => i.id)).toEqual(["after"]);
  expect(readFileSync(file, "utf8")).toBe(original);
});

it("denies a stale confirmation while read-only, even if the notice was already withdrawn", async () => {
  projectPermission("standard");
  const previous = await propose();
  taskPermission(taskId, "read-only");
  expireLeadPatches(store, taskId);
  expect(previous.choose()).toMatchObject({ leadPatch: { state: "expired" } });
  const result = await amoToolsFor(host, { sessionId }).find(t => t.name === "task_get")!.run({});
  expect(JSON.parse(result.content[0]!.text)).toMatchObject({ latestLeadPatch: { itemId: previous.item.id, state: "expired" } });
  expect(readFileSync(file, "utf8")).toBe(original);
});

it("requires a new proposal for legacy previews and never reuses their buttons", async () => {
  const previous = await propose();
  const patch = previous.item.leadPatch!;
  store.replaceItem({ ...previous.item, leadPatch: { ...patch, scope: patch.scope.split(":").at(-1)! } });
  const fresh = await propose();
  expect(fresh.item.id).not.toBe(previous.item.id);
  expect(previous.choose()).toMatchObject({ leadPatch: { state: "expired" } });
  expect(readFileSync(file, "utf8")).toBe(original);
  expect(fresh.choose()).toMatchObject({ leadPatch: { state: "applied" } });
});

it("does not restore a manual lead thread grant when the whole task becomes writable again", async () => {
  projectPermission("standard");
  const session = store.getSession(sessionId)!;
  store.setKv("codex-lead-grant:" + sessionId, session.runtimeRef + ":workspace-write");
  store.updateSession(sessionId, { options: { ...session.options, permission: "workspace-write" } });
  expect(manualLeadPermission(store, store.getSession(sessionId)!)).toBe(true);
  taskPermission(taskId, "read-only");
  expect(store.getKv("codex-lead-grant:" + sessionId)).toBeFalsy();
  await expect(host.sessions.updateSessionOptions(sessionId, { permission: "workspace-write" })).rejects.toThrow(/只读|主控/);
  taskPermission(taskId, "inherit");
  expect(store.getSession(sessionId)?.options.permission).toBe("read-only");
  expect(manualLeadPermission(store, store.getSession(sessionId)!)).toBe(false);
});

it("rechecks the entire file even when the selected line still matches", async () => {
  const { choose } = await propose();
  writeFileSync(file, original + "并行改动");
  expect(choose()).toMatchObject({ leadPatch: { state: "expired", detail: expect.stringContaining("变化") } });
  expect(readFileSync(file, "utf8")).toBe(original + "并行改动");
  expect(() => choose()).toThrow();
});

it("consumes approval durably before writing, even if interrupted on the way to the filesystem", async () => {
  const { item, choose } = await propose();
  const persist = store.replaceItem.bind(store);
  vi.spyOn(store, "replaceItem").mockImplementationOnce(row => {
    persist(row);
    throw new Error("simulated interruption");
  });
  expect(() => choose()).toThrow("simulated interruption");
  expect(store.getItem(item.id)).toMatchObject({ leadPatch: { state: "unconfirmed" } });
  expect(() => choose()).toThrow(/已经处理/);
  expect(readFileSync(file, "utf8")).toBe(original);
});

it("rechecks running background commands even on an idle session", async () => {
  const { choose } = await propose();
  const now = new Date().toISOString();
  const other = createSession(store.createTask({ title: "后台任务", workspaceId }).id);
  store.appendItem({ id: "bg", sessionId: other.id, createdAt: now, type: "background", taskId: "job", command: "mock", state: "running", startedAt: now });
  expect(choose()).toMatchObject({ leadPatch: { state: "expired", detail: expect.stringContaining("后台命令") } });
  expect(readFileSync(file, "utf8")).toBe(original);
});

it("refuses to apply a proposal when the management root has since submitted a delivery", async () => {
  const sub = store.createTask({ title: "中控", workspaceId, topicId, managerTaskId: taskId, lead: true });
  sessionId = bindLeadFixture(host, createSession(sub.id)).id;
  const { choose } = await propose();
  store.setKv("task-results:" + taskId, JSON.stringify([{ id: "frozen", state: "submitted", taskId }]));
  expect(choose()).toMatchObject({ leadPatch: { state: "expired", detail: expect.stringContaining("交付") } });
  expect(readFileSync(file, "utf8")).toBe(original);
});

it("blocks unfinished write assignments before a session exists, but allows read-only assistance", async () => {
  const review = worker("read-only");
  expect(tool(createSession(review.id).id)).toBeUndefined();
  const { choose } = await propose();
  worker("workspace-write");
  expect(choose()).toMatchObject({ leadPatch: { state: "expired", detail: expect.stringContaining("子卡") } });
  expect((await tool()!.run(edit)).isError).toBe(true);
  expect(readFileSync(file, "utf8")).toBe(original);
});

it.each(["review", "done", "archive", "manual", "newThread", "terminal", "cwd", "notification", "inquiry"] as const)("invalidates a pending edit on %s", async change => {
  const { choose } = await propose();
  if (change === "review" || change === "done") store.updateTask(taskId, { column: change });
  if (change === "archive") store.archiveSubtree(sessionId);
  if (change === "manual") store.updateSession(sessionId, { options: { permission: "workspace-write" } });
  if (change === "newThread") store.updateSession(sessionId, { runtimeRef: "other" });
  if (change === "terminal") store.updateSession(createSession(store.createTask({ title: "其他", workspaceId }).id).id, { writer: "terminal-handoff" });
  if (change === "cwd") store.updateSession(sessionId, { cwd: tmpdir() });
  if (change === "notification" || change === "inquiry") consumeMessagePurpose(store, sessionId, change, false, false);
  expect(choose()).toMatchObject({ leadPatch: { state: "expired" } });
  expect(readFileSync(file, "utf8")).toBe(original);
});

it("is available to an active local read-only Claude lead without lifting plan mode", async () => {
  const local = store.createTask({ title: "本地主控", topicId, workspaceId, lead: true, leadMode: "local" });
  sessionId = createSession(local.id, "claude").id;
  store.updateSession(sessionId, { runtimeRef: "claude", options: { permission: "plan" } });
  expect((await propose()).choose()).toMatchObject({ leadPatch: { state: "applied" } });
  expect(store.getSession(sessionId)?.options.permission).toBe("plan");
});

it("refuses cached tools after role loss and denies inquiry and notification proposals", async () => {
  const cached = tool()!;
  for (const purpose of ["notification", "inquiry"] as const) {
    consumeMessagePurpose(store, sessionId, purpose, false, false);
    expect((await cached.run(edit)).isError).toBe(true);
  }
  consumeMessagePurpose(store, sessionId, "work", false, true);
  store.archiveSubtree(sessionId);
  expect((await cached.run(edit)).isError).toBe(true);
  expect(store.findItems(sessionId, "notice")).toHaveLength(0);
});

it("rejects traversal, protected filenames, links, devices, code and hidden paths", () => {
  mkdirSync(join(root, "docs"));
  for (const path of ["../README.md", "docs/../README.md", "docs/AGENTS.md", "docs/CLAUDE.md", "docs/SKILL.md", "docs/CMakeLists.txt", "docs/.git/config.txt", "docs/prompts/README.md", ".github/README.md", "docs/nul.txt", "README.md:extra", "docs/app.ts", "docs/token.json", "docs\\readme.md", ".env"]) {
    expect(() => previewDocument(root, { ...edit, path })).toThrow();
  }
  linkSync(file, join(root, "docs", "linked.md"));
  expect(() => previewDocument(root, { ...edit, path: "docs/linked.md" })).toThrow(/链接/);
  symlinkSync(join(root, "docs"), join(root, "junction"), "junction");
  expect(() => previewDocument(root, { ...edit, path: "junction/README.md" })).toThrow(/链接/);
});

it("rejects binary data, repeated lines, front matter, code fences, controls and Markdown link edits", () => {
  for (const content of [Buffer.from([0xff]), "x\0\n首次启劫", "首次启劫\n首次启劫", "~~~\n首次启劫\n~~~", "---\n首次启劫\n---"]) {
    writeFileSync(file, content);
    expect(() => previewDocument(root, edit)).toThrow();
  }
  writeFileSync(file, original);
  for (const after of ["", edit.before, "a\nb", "\u202Eabc", "[去这里](other)", "<script>", "    code"]) {
    expect(() => previewDocument(root, { ...edit, after })).toThrow();
  }
});
