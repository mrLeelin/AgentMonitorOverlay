import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ModelProfile, Session } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { CodexRuntime } from "../../runtime/codex/codex-runtime.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store, newId } from "../../store/store.js";

const profiles: ModelProfile[] = [{ id: "test", label: "测试", runtime: "codex", provider: null, model: "test-model" }];
let folder: string, store: Store, servers: FakeServers, service: HostService, workspaceId: string;
const center = () => service.orchestration.recovery;
const host = () => new HostService(store, new CodexRuntime({ store, servers, profiles }), profiles, { commonDir: join(folder, "common") });
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "amo-recovery-test-"));
  store = new Store(join(folder, "studio.db"));
  servers = new FakeServers(profiles);
  service = host();
  workspaceId = store.addWorkspace({ name: "测试项目", path: folder }).id;
});
afterEach(async () => { vi.restoreAllMocks(); await servers.close(); store.close(); removeTempDir(folder); });
function execution() {
  const task = store.createTask({ workspaceId, title: "继续工作", column: "doing" });
  const session = store.createSession({ taskId: task.id, workspaceId, topicId: null, kind: "main", parentId: null, profileId: "test", runtime: "codex",
    title: "执行", writer: "workbench", status: "running", runtimeRef: task.id });
  store.appendItem({ type: "user", text: "继续", fromPerson: true, id: newId("i"), sessionId: session.id, createdAt: new Date().toISOString() });
  return session;
}
function fail(session: Session, error = "ECONNRESET", restart = false) {
  const now = new Date().toISOString();
  store.updateSession(session.id, { status: "running" });
  store.appendItem({ id: newId("i"), type: "turn", turnId: newId("t"), sessionId: session.id, createdAt: now,
    startedAt: now, endedAt: now, state: restart ? "interrupted" : "failed", interruptedByRestart: restart || undefined, error });
  store.updateSession(session.id, { status: restart ? "interrupted" : "error" });
}
function fakeDelivery() {
  return vi.spyOn(service.sessions.inbox, "put").mockImplementation(async (sessionId, text, _, id) => {
    store.appendItem({ type: "user", text, sessionId, id: id!, createdAt: new Date().toISOString() });
    return { delivered: true, waiting: 0 };
  });
}
it("does not replay old failures on opt-in, and manual recovery claims the original turn once", async () => {
  const s = execution();
  fail(s);
  const put = fakeDelivery();
  const issue = center().snapshot().issues[0]!;
  expect(issue.kind).toBe("network");
  await center().act({ action: "configure", enabled: true });
  expect(center().snapshot().issues[0]?.automaticAt).toBeUndefined();
  const request = { action: "recover", issueId: issue.id };
  const first = center().act(request);
  await expect(center().act(request)).rejects.toThrow();
  expect((await first).history[0]).toMatchObject({ sessionId: s.id, outcome: "sent", automatic: false });
  expect(put).toHaveBeenCalledTimes(1);
  expect(put.mock.calls[0]?.[1]).toContain("不要重复");
});

it.each([true, false])("drains recovery deliveries on shutdown (automatic=%s)", async automatic => {
  await center().act({ action: "configure", enabled: true });
  await new Promise(resolve => setTimeout(resolve, 10));
  fail(execution());
  const request = { action: "recover", issueId: center().snapshot().issues[0]!.id };
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const put = vi.spyOn(service.sessions.inbox, "put").mockImplementationOnce(async () => {
    await pending;
    return { delivered: true, waiting: 0 };
  });
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 120_000);
  const work = automatic ? center().tick() : center().act(request);
  try {
    expect(put).toHaveBeenCalledOnce();
    const closed = vi.fn();
    const done = center().stop().then(closed);
    await expect(center().act(request)).rejects.toThrow(/正在关闭/);
    await center().tick();
    expect(put).toHaveBeenCalledOnce();
    expect(closed).not.toHaveBeenCalled();
    release();
    await Promise.all([work, done]);
    expect(closed).toHaveBeenCalledOnce();
  } finally { release(); }
});

it("backs off, caps consecutive failures, and survives rebuilding the Host", async () => {
  await center().act({ action: "configure", enabled: true });
  await new Promise(resolve => setTimeout(resolve, 10));
  const s = execution();
  fail(s);
  const put = fakeDelivery();
  await center().tick();
  expect(put).not.toHaveBeenCalled();
  const time = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 120_000);
  await Promise.all([center().tick(), center().tick()]);
  expect(put).toHaveBeenCalledTimes(1);
  fail(s);
  await center().tick();
  expect(put).toHaveBeenCalledTimes(1);
  time.mockReturnValue(Date.now() + 300_000);
  await center().tick();
  expect(put).toHaveBeenCalledTimes(2);
  fail(s);
  store.close();
  store = new Store(join(folder, "studio.db"));
  service = host();
  const next = fakeDelivery();
  await center().tick();
  expect(next).not.toHaveBeenCalled();
  expect(center().snapshot().issues[0]?.manualReason).toContain("两次");
  expect(center().snapshot().history).toHaveLength(2);
});

it("distinguishes restart from a manual stop, rejects stale clicks and keeps ignored incidents quiet", async () => {
  const s = execution();
  fail(s, "", true);
  const put = fakeDelivery();
  const issue = center().snapshot().issues[0]!;
  expect(issue.kind).toBe("restart");
  service.sessions.inbox.pause(s.id);
  expect(center().snapshot().issues[0]?.kind).toBe("stopped");
  await expect(center().act({ action: "recover", issueId: issue.id })).rejects.toThrow();
  service.sessions.inbox.resume(s.id);
  await center().act({ action: "ignore", issueId: issue.id });
  expect(center().snapshot().issues[0]?.ignored).toBe(true);
  await expect(center().act({ action: "recover", issueId: issue.id })).rejects.toThrow();
  expect(put).not.toHaveBeenCalled();
  store.updateTask(s.taskId!, { column: "done" });
  expect(center().snapshot().issues).toHaveLength(0);
});

it("does not treat authentication failures as retryable, records failed sends", async () => {
  const s = execution();
  fail(s, "401 authentication failed: connection closed");
  const issue = center().snapshot().issues[0]!;
  expect(issue.kind).toBe("error");
  vi.spyOn(service.sessions.inbox, "put").mockRejectedValue(new Error("运行时未连接"));
  const result = await center().act({ action: "recover", issueId: issue.id });
  expect(result.history[0]).toMatchObject({ outcome: "failed", detail: "运行时未连接" });
  expect(result.issues[0]?.blocked).toBeTruthy();
});

it("groups old review cards under their current local lead, never accepts a status report", async () => {
  const topicId = service.topics.createTopic({ title: "主控测试", workspaceIds: [workspaceId] }).id;
  const top = store.createTask({ title: "主控", workspaceId, topicId, lead: true, leadMode: "local", column: "doing" });
  const manager = await service.tasks.addSession(top.id, { profileId: "test" });
  const children = ["01", "02"].map(title => store.createTask({ title, workspaceId, topicId, column: "review", managerTaskId: top.id }));
  store.appendItem({ id: newId("i"), sessionId: manager.id, type: "user", text: "过期交付", delivery: "expired", createdAt: new Date().toISOString() });
  const put = fakeDelivery();
  const issue = center().snapshot().issues[0]!;
  expect(issue).toMatchObject({ kind: "review", sessionId: manager.id });
  expect(issue.relatedTaskIds?.sort()).toEqual(children.map(t => t.id).sort());
  expect(issue.manualReason).toContain("交付");
  await center().act({ action: "recover", issueId: issue.id });
  expect(put.mock.calls[0]?.[4]?.purpose).toBe("notification");
  for (const child of children) expect(store.getTask(child.id)?.column).toBe("review");
});

it("reminds a free lead once after five minutes and never replays a submitted delivery", async () => {
  const topicId = service.topics.createTopic({ title: "复验", workspaceIds: [workspaceId] }).id;
  const top = store.createTask({ title: "主控", workspaceId, topicId, lead: true, leadMode: "local", column: "doing" });
  const manager = await service.tasks.addSession(top.id, { profileId: "test" });
  const child = store.createTask({ title: "验证", workspaceId, topicId, managerTaskId: top.id, column: "doing" });
  const worker = await service.tasks.addSession(child.id, { profileId: "test" });
  const put = fakeDelivery();
  await center().act({ action: "configure", enabled: true });
  await new Promise(resolve => setTimeout(resolve, 10));
  const result = service.orchestration.submit(worker.id, "已验证", "通过", { acceptanceChecks: [{ criterion: "检查", status: "verified", detail: "通过" }] });
  await vi.waitFor(() => expect(put).toHaveBeenCalled());
  put.mockClear();
  const row = center().snapshot().issues.find(i => i.kind === "review")!;
  expect(row.automaticAt).toBeTruthy();
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse(row.automaticAt!) - 1);
  await center().tick();
  expect(put).not.toHaveBeenCalled();
  now.mockReturnValue(Date.parse(row.automaticAt!) + 1);
  await center().tick();
  await center().tick();
  expect(put).toHaveBeenCalledTimes(1);
  expect(put.mock.calls[0]?.[0]).toBe(manager.id);
  expect(put.mock.calls[0]?.[4]?.purpose).toBe("notification");
  expect(service.orchestration.results(child.id).at(-1)).toMatchObject({ id: result.id, state: "submitted" });
});

it("restores a known restart on the original session and stops immediately when disabled", async () => {
  await center().act({ action: "configure", enabled: true });
  await new Promise(resolve => setTimeout(resolve, 10));
  const session = execution();
  fail(session, "", true);
  const put = fakeDelivery();
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 90_000);
  await center().tick();
  expect(put.mock.calls[0]?.[0]).toBe(session.id);
  expect(put.mock.calls[0]?.[4]?.purpose).toBe("work");
  await center().act({ action: "configure", enabled: false });
  fail(execution());
  await center().tick();
  expect(put).toHaveBeenCalledTimes(1);
});
