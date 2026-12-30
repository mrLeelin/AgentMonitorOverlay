import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { mkdtempSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ExecutionMode, ModelProfile, Session, Task, Workspace } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { bindRelayExecution, effectiveTaskExecution, initializeOwnerPolicy, readExecutionPolicy, relayExecutionLimit, saveExecutionPolicy } from "../../store/execution-policy.js";
import { amoToolsFor } from "../../mcp/tools.js";
import { queueMessagePurpose } from "../../runtime/message-purpose.js";
import { bindLeadFixture } from "../botleads/lead.test-support.js";
import { tasksRoutes } from "../tasks/routes.js";

let root: string, store: Store, host: HostService, servers: FakeServers, ws: Workspace, lead: Task, main: Session;
const profiles: ModelProfile[] = ["local", "backup"].map(id => ({ id, runtime: "codex", label: id, model: null, provider: null }));
const wait = (id: string) => vi.waitFor(() => expect(store.getSession(id)?.status).toBe("idle"));
const turns = () => servers.fakes.get("local")!.calls.filter(c => c.method === "turn/start");
const defaults = (defaultMode: ExecutionMode) => saveExecutionPolicy(store, {
  expected: readExecutionPolicy(store), value: { ownerBased: true, defaultMode, projects: [] },
});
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

it.runIf(process.env.AMO_TEST_CHROME === "1" && existsSync("C:/Program Files/Google/Chrome/Application/chrome.exe"))("inspects a local page in a fresh Chrome and captures evidence", async () => {
  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end('<button onclick="this.textContent=1234">Start</button>');
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw Error("no port");
    const browser = await propose({ action: "browser", url: "http://127.0.0.1:" + address.port, clicks: ["Start"] });
    expect(await browser()).toMatchObject({ leadOperation: { state: "completed", result: expect.stringContaining("1234"), screenshot: expect.stringMatching(/^\/9j/) } });
  } finally { server.close(); }
}, 45000);

afterEach(async () => {
  await host.stopWorkflows();
  await servers.close();
  store.close();
  await removeTempDir(root);
});

it("initializes the actor once, independent of project and subsequent default changes", async () => {
  expect(readExecutionPolicy(store)).toEqual({ ownerBased: true, defaultMode: "full", projects: [] });
  const create = async () => {
    const { session } = await host.tasks.createTask({ title: "会话", workspaceId: ws.id, firstSession: { profileId: "local", text: "工作" } }, undefined, undefined, true);
    await wait(session!.id);
    return session!;
  };
  const first = await create();
  expect(first.options.permission).toBe("full-auto");
  const bot = host.bots.save({ profileId: "local", name: "工程师", enabled: true, purpose: "开发", memory: "", workspaceId: null });
  expect(bot.executionMode).toBe("full");
  defaults("standard");
  const second = await create();
  expect(second.options.executionMode).toBe("standard");
  expect(turns().at(-1)?.params).toMatchObject({ sandboxPolicy: { type: "readOnly" }, approvalPolicy: "on-request", approvalsReviewer: "user" });
  defaults("read-only");
  expect((await create()).options.permission).toBe("read-only");
  const another = await host.tasks.addSession(first.taskId!, { profileId: "local", text: "再开一条会话" }, undefined, undefined, true);
  await wait(another.id);
  expect(another.options.permission).toBe("read-only");
  const revision = host.tasks.executionSetting(first.taskId!).revision;
  const chosen = await host.tasks.addSession(first.taskId!, { profileId: "local", text: "单独开发", options: { permission: "full-auto" }, executionRevision: revision }, undefined, undefined, true);
  await wait(chosen.id);
  expect(chosen.options.permission).toBe("full-auto");
  await expect(host.tasks.addSession(first.taskId!, { profileId: "local", options: { permission: "full-auto" }, executionRevision: revision }, undefined, undefined, true)).rejects.toThrow("工作限制已变化");
  await host.sessions.updateSessionOptions(first.id, { permission: "workspace-write", executionRevision: host.tasks.executionSetting(first.taskId!).revision });
  expect(store.getSession(another.id)?.options.permission).toBe("read-only");
  expect(store.getSession(first.id)?.options.permission).toBe("workspace-write");
  expect(store.getSession(second.id)?.options.executionMode).toBe("standard");
  const relay = store.createTask({ title: "派工", workspaceId: ws.id, lead: true });
  bindRelayExecution(store, first.taskId!, relay.id, undefined, another.id);
  expect(effectiveTaskExecution(store, relay.id).mode).toBe("read-only");
  expect(host.bots.bot(bot.id)?.executionMode).toBe("full");
  expect(() => saveExecutionPolicy(store, { expected: readExecutionPolicy(store), value: { projects: [{ workspaceId: ws.id, path: ws.path, mode: "full" }] } })).toThrow();
});

it("uses the named holder's ceiling independently of the global default", async () => {
  const bot = host.bots.save({ profileId: "local", name: "程序", enabled: true, purpose: "开发", memory: "", workspaceId: ws.id, executionMode: "standard" });
  defaults("read-only");
  const { s } = await dispatch("交给程序", { holderBotId: bot.id, holderReason: "交给程序开发" });
  expect(s.options.executionMode).toBe("standard");
  expect(s.options.permission).toBe("workspace-write");
  await setTaskSetting(lead.id, { choice: "read-only" });
  expect(effectiveTaskExecution(store, s.taskId).mode).toBe("read-only");
});

it("applies an optional single-card choice to real turn parameters without changing sibling or future dispatch", async () => {
  defaults("full");
  const { s, taskId } = await dispatch("开发");
  const sibling = await dispatch("并行开发");
  const review = await dispatch("只读审查", { permission: "read-only" });
  const access = host.taskPlans.execution;
  const control = () => host.taskFiles.status(s.id).cardControl!;
  const adjust = (mode: ExecutionMode, revision = control().revision) => access.setCardMode(s, { mode, revision });
  const send = async (sandbox: string, approval: string) => {
    await host.sessions.sendMessage(s.id, "继续", [], [], { fromPerson: true, desktopInput: true });
    await wait(s.id);
    expect(turns().at(-1)?.params).toMatchObject({ threadId: s.runtimeRef, sandboxPolicy: { type: sandbox }, approvalPolicy: approval });
  };
  expect(host.taskFiles.status(main.id).cardControl).toBeUndefined();
  expect(host.taskFiles.status(review.s.id).cardControl).toBeUndefined();
  expect(() => access.setCardMode(review.s, { mode: "full", revision: control().revision })).toThrow();
  expect(control().modes).toEqual(["read-only", "standard", "full"]);
  const stale = control().revision;
  adjust("read-only");
  expect(() => adjust("full", stale)).toThrow();
  expect(effectiveTaskExecution(store, taskId).mode).toBe("read-only");
  expect(host.tasks.networkAccess(taskId)).toEqual({ enabled: false, eligible: false });
  await send("readOnly", "never");
  adjust("standard");
  await send("readOnly", "on-request");
  expect(store.getSession(sibling.s.id)?.options.permission).toBe("full-auto");
  expect((await dispatch("后续开发")).s.options.permission).toBe("full-auto");
  adjust("full");
  await send("dangerFullAccess", "never");
  expect(store.getSession(review.s.id)?.options.permission).toBe("read-only");
  expect(access.view(lead.id).future).toBeUndefined();
});

it("lets the person override the Bot approval default on one card but keeps upstream restrictions", async () => {
  const bot = host.bots.save({ profileId: "local", name: "程序员", enabled: true, purpose: "开发", memory: "", workspaceId: ws.id, executionMode: "standard" });
  const { s } = await dispatch("按机器人派工", { holderBotId: bot.id, holderReason: "开发" });
  const control = () => host.taskFiles.status(s.id).cardControl!;
  expect(control().modes).toEqual(["read-only", "standard", "full"]);
  const access = host.taskPlans.execution;
  access.setCardMode(s, { mode: "full", revision: control().revision });
  await host.sessions.sendMessage(s.id, "单卡工作", [], [], { fromPerson: true, desktopInput: true });
  await wait(s.id);
  expect(turns().at(-1)?.params).toMatchObject({ sandboxPolicy: { type: "dangerFullAccess" }, approvalPolicy: "never" });
  expect(host.bots.bot(bot.id).executionMode).toBe("standard");
  expect(relayExecutionLimit(store, s.taskId!)).toBe("standard");
  access.setCardMode(s, { mode: "read-only", revision: control().revision });
  await host.sessions.sendMessage(s.id, "核对改动", [], [], { fromPerson: true, desktopInput: true });
  await wait(s.id);
  expect(turns().at(-1)?.params).toMatchObject({ threadId: s.runtimeRef, sandboxPolicy: { type: "readOnly" }, approvalPolicy: "never" });
  access.setCardMode(s, { mode: "standard", revision: control().revision });
  expect(host.taskFiles.status(s.id).workMode).toBe("standard");
  await host.sessions.sendMessage(s.id, "继续开发", [], [], { fromPerson: true, desktopInput: true });
  await wait(s.id);
  expect(turns().at(-1)?.params).toMatchObject({ threadId: s.runtimeRef, sandboxPolicy: { type: "readOnly" }, approvalPolicy: "on-request" });
  const before = control().revision;
  await setTaskSetting(lead.id, { choice: "read-only" });
  expect(control()).toBeUndefined();
  expect(() => access.setCardMode(s, { mode: "standard", revision: before })).toThrow();
});

it("defers a personal Bot card override through approval without deciding the command or changing its receipt", async () => {
  const bot = host.bots.save({ profileId: "local", name: "开发员", enabled: true, purpose: "开发", memory: "", workspaceId: ws.id, executionMode: "standard" });
  const { s } = await dispatch("开发界面", { holderBotId: bot.id, holderReason: "开发" });
  const status = () => host.taskFiles.status(s.id);
  const change = (mode: ExecutionMode, revision = status().cardControl!.revision) => host.taskPlans.execution.setCardMode(s, { mode, revision });
  await host.sessions.sendMessage(s.id, "[[shell: echo reviewed]]", [], [], { fromPerson: true });
  await vi.waitFor(() => expect(store.getSession(s.id)?.status).toBe("awaiting-approval"));
  const item = store.listItems(s.id).find(i => i.type === "approval")!;
  const stale = status().cardControl!.revision;
  change("read-only");
  expect(() => change("full", stale)).toThrow();
  change("standard");
  expect(status().cardControl?.pending).toBeUndefined();
  change("full");
  expect(status()).toMatchObject({ currentMode: "standard", workMode: "standard", cardControl: { deferred: true, pending: "full" } });
  expect(store.getSession(s.id)?.options.permission).toBe("workspace-write");
  expect(store.getItem(item.id)).toMatchObject({ state: "pending" });
  await host.sessions.respondApproval(s.id, item.approvalId, "accept");
  await wait(s.id);
  await vi.waitFor(() => expect(status().workMode).toBe("full"));
  expect(status().cardControl?.pending).toBeUndefined();
  expect(store.findItems(s.id, "turn", {}, { newest: true, limit: 1 })[0]).toMatchObject({ request: { execution: { mode: "standard" } } });
  await host.sessions.sendMessage(s.id, "继续", [], [], { fromPerson: true, desktopInput: true });
  await wait(s.id);
  expect(turns().at(-1)?.params).toMatchObject({ approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" } });
});

it("queues read-only during a running card and drops a pending increase if the parent withdraws write access", async () => {
  const { s, taskId } = await dispatch("运行中调整");
  const status = () => host.taskFiles.status(s.id);
  const change = (mode: ExecutionMode) => host.taskPlans.execution.setCardMode(s, { mode, revision: status().cardControl!.revision });
  await host.sessions.sendMessage(s.id, "[[slow]]", [], [], { fromPerson: true });
  await vi.waitFor(() => expect(store.getSession(s.id)?.status).toBe("running"));
  change("read-only");
  expect(status().cardControl?.pending).toBe("read-only");
  expect(store.getSession(s.id)?.status).toBe("running");
  await vi.waitFor(() => expect(status().workMode).toBe("read-only"), { timeout: 6000 });
  await host.sessions.sendMessage(s.id, "[[slow]]", [], [], { fromPerson: true });
  await vi.waitFor(() => expect(store.getSession(s.id)?.status).toBe("running"));
  expect(turns().at(-1)?.params).toMatchObject({ sandboxPolicy: { type: "readOnly" }, approvalPolicy: "never" });
  change("full");
  await setTaskSetting(lead.id, { choice: "read-only" });
  await vi.waitFor(() => expect(store.getKv("execution.next-card:" + taskId)).toBeFalsy());
  expect(status().workMode).toBe("read-only");
}, 15000);

async function propose(input: Record<string, unknown>) {
  queueMessagePurpose(store, main.id, "work", false);
  const tools = amoToolsFor(host, { sessionId: main.id });
  expect(tools.some(t => t.name === "task_patch_propose" || t.name === "task_git")).toBe(false);
  const result = await tools.find(t => t.name === "lead_operation")!.run(input);
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  const item = store.findItems(main.id, "notice", { "leadOperation.state": "pending" }, { newest: true, limit: 1 })[0];
  if (item?.type !== "notice" || !item.leadOperation) throw Error("missing proposal");
  const version = item.leadOperation.version;
  return (decision = "approve") => host.taskFiles.operation(main.id, item.id, { decision, version });
}
it("requires separate single-use desktop approvals for staging and committing", async () => {
  store.updateTask(lead.id, { column: "doing" });
  vi.spyOn(host.sessions.inbox, "canAutoDispatch").mockReturnValue(false);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, windowsHide: true, encoding: "utf8" }).trim();
  const paths = ["README.md"];
  writeFileSync(join(root, paths[0]!), "new content");
  const stage = await propose({ action: "stage", paths });
  const repeated = await propose({ action: "stage", paths });
  expect(store.findItems(main.id, "notice", { "leadOperation.state": "pending" })).toHaveLength(1);
  expect(git("diff", "--cached", "--name-only")).toBe("");
  expect(await stage()).toMatchObject({ leadOperation: { state: "completed" } });
  await expect(repeated()).rejects.toThrow();
  const receipts = () => host.sessions.inbox.held(main.id).filter(i => i.id.startsWith("i-lead-operation-receipt-"));
  expect(receipts()).toHaveLength(1);
  expect(receipts()[0]).toMatchObject({ messagePurpose: "notification", text: expect.stringContaining("操作已完成") });
  expect(git("diff", "--cached", "--name-only")).toBe("README.md");
  await expect(stage()).rejects.toThrow();
  const commit = await propose({ action: "commit", paths, message: "test delivery" });
  expect(git("log", "-1", "--format=%s")).toBe("init");
  expect(await commit()).toMatchObject({ leadOperation: { state: "completed" } });
  expect(git("log", "-1", "--format=%s")).toBe("test delivery");
  git("remote", "add", "origin", "https://example.invalid/team/repo.git");
  const push = await propose({ action: "push" });
  expect(await push("reject")).toMatchObject({ leadOperation: { state: "rejected", action: "push", target: "https://example.invalid/team/repo.git" } });
  await expect(push()).rejects.toThrow();
  expect(receipts()).toHaveLength(3);
});
it("lets the original coordinator withdraw a pending request and never resurrects a consumed approval", async () => {
  const decide = await propose({ action: "browser", url: "https://example.invalid/" });
  const item = store.findItems(main.id, "notice", { "leadOperation.state": "pending" })[0]!;
  const withdraw = (itemId: string) => amoToolsFor(host, { sessionId: main.id }).find(t => t.name === "lead_operation")!.run({ action: "withdraw", itemId });
  expect((await withdraw("unknown")).isError).toBe(true);
  expect((await withdraw(item.id)).isError).toBeFalsy();
  expect(store.getItem(item.id)).toMatchObject({ leadOperation: { state: "withdrawn" } });
  await expect(decide()).rejects.toThrow("申请已处理");
  const reject = await propose({ action: "browser", url: "https://example.invalid/" });
  const next = store.findItems(main.id, "notice", { "leadOperation.state": "pending" })[0]!;
  await reject("reject");
  expect((await withdraw(next.id)).isError).toBe(true);
});

it("invalidates changed files and rejects approval after withdrawal", async () => {
  const paths = ["README.md"];
  const stale = await propose({ action: "stage", paths });
  writeFileSync(join(root, paths[0]!), "edited after review");
  expect(await stale()).toMatchObject({ leadOperation: { state: "failed" } });
  const revoke = await propose({ action: "stage", paths });
  await setTaskSetting(lead.id, { choice: "read-only" });
  expect(await revoke()).toMatchObject({ leadOperation: { state: "failed" } });
});
it("keeps earlier ceilings during migration and ignores workspace overrides afterward", () => {
  const older = new Store(":memory:");
  try {
    const ws = older.addWorkspace({ path: root, name: "已有工作" });
    const task = older.createTask({ title: "历史卡", workspaceId: ws.id });
    older.setKv("execution.policy", JSON.stringify({ projects: [{ workspaceId: ws.id, path: root, mode: "read-only" }] }));
    initializeOwnerPolicy(older);
    expect(effectiveTaskExecution(older, task.id).mode).toBe("read-only");
    expect(readExecutionPolicy(older)).toEqual({ ownerBased: true, defaultMode: "full", projects: [] });
    initializeOwnerPolicy(older);
    expect(effectiveTaskExecution(older, task.id).mode).toBe("read-only");
  } finally { older.close(); }
});

it("fast-forwards a clean checkout only after approval", async () => {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, windowsHide: true, encoding: "utf8" }).trim();
  writeFileSync(join(root, ".git/info/exclude"), "*\n");
  const branch = git("branch", "--show-current");
  const original = git("rev-parse", "HEAD");
  git("checkout", "-qb", "delivery");
  writeFileSync(join(root, "README.md"), "verified");
  git("commit", "-qam", "candidate");
  const target = git("rev-parse", "HEAD");
  git("checkout", "-q", branch);
  const merge = await propose({ action: "merge", target });
  expect(git("rev-parse", "HEAD")).toBe(original);
  expect(await merge()).toMatchObject({ leadOperation: { state: "completed", target } });
  expect(git("rev-parse", "HEAD")).toBe(target);
});
it("never opens a URL before explicit approval", async () => {
  const browser = await propose({ action: "browser", url: "https://example.com/" });
  expect(await browser("reject")).toMatchObject({ leadOperation: { state: "rejected" } });
  await expect(browser()).rejects.toThrow();
});
