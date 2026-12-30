import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ModelProfile, Session, Task, Workspace } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { rememberContact } from "../../store/responsibility.js";
import { startLeadFixture } from "../botleads/lead.test-support.js";
import { followUp } from "./follow-up.js";
import { ResponsibilitySnapshot } from "./service.js";

const profiles: ModelProfile[] = [{ id: "local", label: "模拟", runtime: "codex", provider: null, model: "mock" }];
const text = "追加核对窄屏入口";
let folder: string, store: Store, host: HostService, servers: FakeServers, runtime: CodexRuntime;
let project: Workspace, task: Task, session: Session, groupId: string;

function boot() {
  store = new Store(join(folder, "studio.db"));
  servers = new FakeServers(profiles);
  runtime = new CodexRuntime({ store, servers, profiles });
  host = new HostService(store, runtime, profiles, { commonDir: join(folder, "common") });
}

async function stop() {
  await host.stopWorkflows();
  await servers.close();
  store.close();
}

beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), "amo-studio-test-follow-up-"));
  boot();
  project = host.projects.addWorkspace({ name: "原项目", path: folder });
  task = store.createTask({ title: "入口", column: "doing", workspaceId: project.id });
  session = await host.tasks.addSession(task.id, { profileId: "local" });
  const members = ["美术", "制作"].map(name => host.bots.save({ name, profileId: "local", workspaceId: project.id, purpose: "制作", enabled: true, memory: "" }).id);
  groupId = host.bots.saveGroup({ name: "原群", memberIds: members }).id;
  rememberContact(store, task.id, { kind: "group", id: groupId });
});

afterEach(async () => { vi.restoreAllMocks(); await stop(); await removeTempDir(folder); });

function request(kind = "group", id = groupId) {
  const route = new ResponsibilitySnapshot(host).view(kind, id).chains[0]!.followUp!;
  const input = { rootId: task.id, revision: route.revision, reopen: route.reopen, operationId: "append", text };
  return () => followUp(host, kind, id, input);
}

const calls = () => servers.fakes.get("local")!.calls.filter(c => (c.method === "turn/start" || c.method === "turn/steer") && JSON.stringify(c.params).includes(text));
const rows = () => store.findItems(session.id, "user", { "responsibilityFollowUp.operationId": "append" });
const idle = () => vi.waitFor(() => expect(store.getSession(session.id)?.status).toBe("idle"), { timeout: 4000 });

async function queue(kind = "group", id = groupId) {
  // A real purpose boundary, then an explicit stop, leaves the row durable without racing a timer.
  await host.sessions.sendMessage(session.id, "[[busy:4000]] 等待", [], [], { purpose: "notification" });
  await vi.waitFor(() => expect(store.getSession(session.id)?.status).toBe("running"));
  const send = request(kind, id);
  expect(await send()).toEqual({ queued: true });
  await host.sessions.interrupt(session.id);
  await idle();
  expect(host.sessions.inbox.isPaused(session.id)).toBe(true);
  expect(calls()).toHaveLength(0);
  expect(rows()).toMatchObject([{ delivery: "held", responsibilityFollowUp: { rootId: task.id, kind, id } }]);
  return { send, itemId: rows()[0]!.id };
}

async function resume() {
  host.sessions.inbox.resume(session.id);
  await host.sessions.inbox.flush(session.id);
  await idle();
}

function restrictGroup() {
  const original = host.bots.group(groupId);
  host.bots.saveGroup({ name: original.name, memberIds: original.memberIds, policy: { mode: "review", workspaceId: project.id } }, groupId);
}

it.each(["done", "manager", "project", "review-only", "thread"])("expires a queued request after a change of %s and never replays it", async change => {
  const { send, itemId } = await queue();
  if (change === "done") await host.tasks.patchTask(task.id, { column: "done" });
  if (change === "manager") host.tasks.setManager(task.id, store.createTask({ title: "接手主控", workspaceId: project.id, lead: true }).id);
  if (change === "project") await host.tasks.patchTask(task.id, { workspaceId: host.projects.addWorkspace({ name: "新项目", path: mkdtempSync(join(folder, "other-")) }).id });
  if (change === "review-only") restrictGroup();
  if (change === "thread") store.updateSession(session.id, { runtimeRef: "other-thread" });
  await resume();
  expect(store.getItem(itemId)).toMatchObject({ delivery: "expired", deliveryReason: expect.stringContaining("追加要求未发送") });
  await expect(send()).rejects.toThrow("追加要求未发送");
  await expect(host.sessions.resend(session.id, itemId)).rejects.toThrow("追加要求未发送");
  expect(calls()).toHaveLength(0);
  if (change === "done") expect(store.getTask(task.id)?.column).toBe("done");
});

it.each([false, true])("preserves an explicit reopen through a paused restart, transfer before resume = %s", async transfer => {
  await host.tasks.patchTask(task.id, { column: "done" });
  const { send, itemId } = await queue();
  expect(store.getItem(itemId)).toMatchObject({ messagePurpose: "reopen", responsibilityFollowUp: { reopen: true } });
  // Native thread history survives a Studio restart. The fake server normally discards it on close.
  const threads = new Map(servers.fakes.get("local")!.threads);
  await stop();
  boot();
  await servers.ensure("local");
  for (const [key, thread] of threads) servers.fakes.get("local")!.threads.set(key, thread);
  expect(await send()).toEqual({ queued: true });
  expect(host.sessions.inbox.held(session.id).map(row => row.id)).toEqual([itemId]);
  if (transfer) {
    const snapshot = new ResponsibilitySnapshot(host);
    const target = snapshot.view("task", task.id).chains[0]!.transfer!;
    snapshot.transfer(task.id, target.revision, { kind: "task", id: task.id }, "改在原卡核对");
    await expect(host.sessions.sendNow(session.id, itemId)).rejects.toThrow("追加要求未发送");
  }
  await resume();
  if (transfer) {
    expect(store.getItem(itemId)).toMatchObject({ delivery: "expired" });
    expect(calls()).toHaveLength(0);
    return;
  }
  expect(await send()).toEqual({ queued: true });
  expect(rows()).toHaveLength(1);
  expect(calls()).toHaveLength(1);
  expect(store.latestWorkTurn(session.id)).toMatchObject({ messagePurpose: "reopen", state: "completed" });
});

it("checks the native dispatch after the inbox has already selected the row", async () => {
  const { itemId } = await queue();
  const native = runtime.resend.bind(runtime);
  const dispatch = vi.spyOn(runtime, "resend").mockImplementationOnce(async (...args) => {
    restrictGroup();
    return native(...args);
  });
  await resume();
  expect(dispatch).toHaveBeenCalledOnce();
  expect(store.getItem(itemId)).toMatchObject({ delivery: "expired" });
  expect(calls()).toHaveLength(0);
});

it("does not discard a paused lead's work if send-now is tried before its explicit resume", async () => {
  task = store.createTask({ title: "负责人", workspaceId: project.id, column: "doing", lead: true });
  session = await startLeadFixture(host, task, "local");
  const { itemId } = await queue("task", task.id);
  await host.botLeads.flush();
  await expect(host.sessions.sendNow(session.id, itemId)).rejects.toThrow("主控已暂停");
  expect(store.getItem(itemId)).toMatchObject({ delivery: "held" });
  const expectedTerm = host.botLeads.currentTerm(task.id)!;
  host.botLeads.control(task.id, { action: "resume", expectedTerm, operationId: "resume-unchanged-lead" });
  await host.botLeads.flush();
  await host.sessions.inbox.flush(session.id);
  await idle();
  expect(calls()).toHaveLength(1);
  expect(rows()).toHaveLength(1);
});

it.each([false, true])("retries the original unsent row, scope changed = %s", async changed => {
  const { itemId, send } = await queue();
  vi.spyOn(runtime, "resend").mockRejectedValueOnce(new Error("模拟未发送"));
  await resume();
  expect(store.getItem(itemId)).toMatchObject({ delivery: "unsent" });
  await expect(send()).rejects.toThrow("模拟未发送");
  if (!changed) {
    await host.sessions.resend(session.id, itemId);
    await idle();
    expect(await send()).toEqual({ queued: true });
    expect(rows().map(row => row.id)).toEqual([itemId]);
    expect(calls()).toHaveLength(1);
    return;
  }
  restrictGroup();
  await expect(host.sessions.resend(session.id, itemId)).rejects.toThrow("追加要求未发送");
  expect(store.getItem(itemId)).toMatchObject({ delivery: "expired" });
  expect(calls()).toHaveLength(0);
});

it("also binds direct input to its native user row without forcing it into the queue", async () => {
  const send = request();
  expect(await send()).toEqual({ queued: false });
  await idle();
  expect(await send()).toEqual({ queued: false });
  expect(rows()).toMatchObject([{ messagePurpose: "work", responsibilityFollowUp: { rootId: task.id, reopen: false } }]);
  expect(calls()).toHaveLength(1);
});

it("steers same-purpose follow-ups into the active turn with the original binding", async () => {
  await host.sessions.sendMessage(session.id, "[[busy:500]] 正在处理");
  await vi.waitFor(() => expect(store.getSession(session.id)?.status).toBe("running"));
  const send = request();
  expect(await send()).toEqual({ queued: false });
  await idle();
  expect(await send()).toEqual({ queued: false });
  expect(rows()).toMatchObject([{ messagePurpose: "work", responsibilityFollowUp: { rootId: task.id, reopen: false } }]);
  expect(calls().map(call => call.method)).toEqual(["turn/steer"]);
});
