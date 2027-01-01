import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelProfile, Task } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { bindLeadFixture } from "../botleads/lead.test-support.js";

const profiles: ModelProfile[] = [{ id: "test", label: "测试", runtime: "codex", provider: null, model: "test" }];
const hosts: HostService[] = [];
let folder: string, store: Store, servers: FakeServers, service: HostService, workspaceId: string, topicId: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "amo-studio-test-notifications-"));
  store = new Store(join(folder, "studio.db"));
  servers = new FakeServers(profiles);
  service = host();
  workspaceId = store.addWorkspace({ name: "隔离验证", path: folder }).id;
  topicId = service.topics.createTopic({ title: "隔离通知", workspaceIds: [workspaceId] }).id;
});
afterEach(async () => {
  await Promise.all(hosts.splice(0).map(instance => instance.stopWorkflows()));
  vi.restoreAllMocks();
  await servers.close();
  store.close();
  removeTempDir(folder);
});

it("keeps retired notifications off the write path, with stable order, replay protection and atomic recovery", async () => {
  const root = task("主控", true), child = task("执行", false, root.id);
  const owner = session(root), worker = session(child);
  const key = "orchestration.outbox", at = new Date().toISOString();
  const history = Array.from({ length: 160 }, (_, i) => ({
    id: "old-" + i, sourceTaskId: child.id, targetTaskId: root.id, rootTaskId: root.id, targetSessionId: i === 7 ? undefined : owner.id,
    text: "旧原文" + i, direction: "up", ...(i === 7 ? { error: "未送达" } : i % 2 ? { retiredAt: at, sent: true } : { expiredAt: at, expiredReason: "已失效" }),
  }));
  const original = JSON.stringify(history);
  store.setKv(key, original);
  const submit = () => service.orchestration.submit(worker.id, "实现", "检查", { acceptanceChecks: [{ criterion: "有效", status: "verified", detail: "实测通过" }] });
  expect(() => store.transaction(() => {
    submit();
    expect(store.getKv(key)?.value).not.toContain("旧原文159");
    throw new Error("rollback");
  })).toThrow("rollback");
  expect(store.getKv(key)?.value).toBe(original);
  const result = submit();
  const rebuilt = host().orchestration;
  const rows = rebuilt.workflow(root.id).deliveryNotices!;
  expect(rows.map(r => r.id)).toEqual([...history.map(row => row.id), "i-" + result.id + "-submit"]);
  expect(rows[0]).toMatchObject({ state: "expired", detail: "已失效" });
  expect(rows[1]?.state).toBe("delivered");
  expect(store.getKv(key)?.value).not.toContain("旧原文159");
  expect(rebuilt.pendingForAgent(root.id).deliveryIssues).toEqual([{ id: "old-7", taskId: root.id, detail: "未送达" }]);
  expect(() => rebuilt.validateMessage({ id: "old-1", sessionId: owner.id })).toThrow(/管理通知/);
  await expect(rebuilt.retry(root.id, "old-1")).rejects.toThrow(/已过期/);
  const saves = vi.spyOn(store, "setKv");
  const other = task("复核", false, root.id);
  service.orchestration.submit(session(other).id, "复核", "核对", { acceptanceChecks: [{ criterion: "有效", status: "verified", detail: "确认" }] });
  expect(saves.mock.calls.some(([, value]) => value.includes("旧原文159"))).toBe(false);
  expect(rebuilt.workflow(root.id).deliveryNotices).toHaveLength(history.length + 2);
});

it("reuses unchanged outbox history and observes replacements and rollbacks", () => {
  const key = "orchestration.outbox", row = { id: "expired", targetSessionId: "s", expiredAt: "past" };
  store.setKv(key, JSON.stringify([row]));
  const reads = vi.spyOn(store, "getKv");
  const validate = () => service.orchestration.validateMessage({ id: row.id, sessionId: "s" });
  for (let i = 0; i < 5; i++) expect(validate).toThrow(/管理通知/);
  expect(reads.mock.calls.filter(([k]) => k === key)).toHaveLength(1);
  expect(() => store.transaction(() => {
    store.setKv(key, "[]");
    validate();
    throw new Error("rollback");
  })).toThrow("rollback");
  expect(validate).toThrow(/管理通知/);
  store.deleteKv(key);
  validate();
});
function host() {
  const instance = new HostService(store, new CodexRuntime({ store, servers, profiles }), profiles, { commonDir: join(folder, "common") });
  hosts.push(instance);
  return instance;
}
const task = (title: string, lead = false, managerTaskId: string | null = null) => store.createTask({ title, lead, managerTaskId, workspaceId, topicId });
const session = (owner: Task) => bindLeadFixture(service, store.createSession({ taskId: owner.id, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "test", workspaceId, title: owner.title, status: "running", writer: "workbench", runtimeRef: null }));
function publish(lead: string, root: string) {
  const input = { rootTaskId: root, title: "共同需求", body: "v1正文", changeNote: "初版", sources: [{ kind: "user_requirement" as const, source: "隔离测试" }] };
  const draft = service.sharedContext.save(lead, { ...input, baseRevision: 0 });
  const first = service.sharedContext.publishVersion(lead, draft.id, draft.revision);
  const next = service.sharedContext.save(lead, { ...input, body: "v2正文", baseRevision: first.revision });
  service.sharedContext.publishVersion(lead, next.id, next.revision);
  return first.id;
}

describe("durable management notification lifecycle", () => {
  it("exposes the real review blocker for local test evidence and keeps the original result pending", () => {
    const root = task("总主控", true), child = task("试玩版", false, root.id), manager = session(root), worker = session(child);
    store.updateSession(worker.id, { status: "idle" });
    const result = service.orchestration.submit(worker.id, "已生成试玩版", "待实测", { acceptanceChecks: [
      { criterion: "浏览器实测", status: "unverified", detail: "环境受限", testEvidence: { isolation: "独立缓存", diffReview: "无临时改动" } },
    ] });
    const issue = service.orchestration.workflow(root.id, "current").checkBlockers?.[result.id];
    expect(issue).toMatch(/浏览器实测.*没有共享验收/);
    expect(() => service.orchestration.review(manager.id, result.id, true, "先通过")).toThrow(issue!);
    expect(service.orchestration.results(child.id).at(-1)?.state).toBe("submitted");
    expect(store.findItems(manager.id, "notice", { key: "managed-review" })).toHaveLength(0);
  });

  it("keeps a review visible to the person even when the busy lead handles a submission before inbox dispatch", async () => {
    const root = task("总主控", true), child = task("画面滤镜", false, root.id), manager = session(root), worker = session(child);
    store.updateSession(worker.id, { status: "idle" });
    const result = service.orchestration.submit(worker.id, "已提供预览", "离线验证", { acceptanceChecks: [{ criterion: "实机", status: "unverified", detail: "待复测" }] });
    const id = `i-${result.id}-submit`;
    await vi.waitFor(() => expect(store.getItem(id)).toMatchObject({ delivery: "held" }));
    const review = () => service.orchestration.review(manager.id, result.id, false, "保留精模，补测浏览器");
    review();
    await vi.waitFor(() => expect(store.getItem(id)).toMatchObject({ delivery: "expired" }));
    expect(store.getItem(id)).toMatchObject({ deliveryReason: expect.stringContaining("主控已退回") });
    review();
    const receipts = store.findItems(manager.id, "notice", { key: "managed-review" });
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({ message: expect.stringMatching(/已退回.*画面滤镜.*保留精模，补测浏览器/) });
    expect(store.getSession(manager.id)?.collaborationNoticeAt).toBe(receipts[0]!.createdAt);
    expect(store.findItems(manager.id, "turn")).toHaveLength(0);
    expect(service.orchestration.workflow(root.id, "pending").deliveryIssues).toEqual([]);
  });

  it("shows the current worker's published progress before a turn ends without treating it as delivery or waking the lead", () => {
    const root = task("总主控", true), child = task("试玩版", false, root.id), manager = session(root), worker = session(child);
    store.updateTask(child.id, { column: "doing" });
    const progress = () => service.orchestration.workflow(root.id, "current").runningProgress?.[child.id];
    const at = new Date(Date.now() + 1).toISOString();
    const base = { sessionId: worker.id, createdAt: at };
    store.appendItem({ ...base, id: "last-round", type: "agent", markdown: "旧版", streaming: false });
    store.appendItem({ ...base, id: "work", type: "turn", state: "running", startedAt: at, turnId: "active" });
    expect(progress()).toBeUndefined();
    store.appendItem({ ...base, id: "ready", type: "agent", markdown: "index.html 已生成，正在复测", streaming: false });
    store.appendItem({ ...base, id: "draft", type: "agent", markdown: "未写完", streaming: true });
    expect(progress()).toEqual({ sessionId: worker.id, itemId: "ready", at, text: "index.html 已生成，正在复测" });
    const summary = (caller: string) => service.orchestration.workflowSummary(root.id, {}, caller).tasks.find(row => row.taskId === child.id);
    expect(summary(manager.id)?.runningProgress).toEqual(progress());
    expect(summary(session(root).id)?.runningProgress).toBeUndefined();
    expect(summary(worker.id)?.runningProgress).toBeUndefined();
    expect(service.orchestration.readReply(manager.id, "ready").text).toBe("index.html 已生成，正在复测");
    expect(service.orchestration.workflow(root.id, "pending").runningProgress).toBeUndefined();
    expect(service.orchestration.results(child.id)).toEqual([]);
    expect(store.listItems(manager.id)).toEqual([]);
    store.updateTask(child.id, { managerTaskId: null });
    expect(progress()).toBeUndefined();
    expect(() => service.orchestration.readReply(manager.id, "ready")).toThrow(/直属任务/);
    const next = task("接任主控", true), successor = session(next);
    store.updateTask(child.id, { managerTaskId: next.id });
    const old = store.getItem("ready")!;
    store.replaceItem({ ...old, createdAt: store.getTask(child.id)!.updatedAt });
    expect(service.orchestration.workflowSummary(next.id, {}, successor.id).tasks.find(t => t.taskId === child.id)?.runningProgress).toBeUndefined();
  });

  it("keeps finished progress on the worker, shows the latest once on contact and still wakes for delivery", async () => {
    const root = task("主控", true), child = task("实现", false, root.id), manager = session(root), worker = session(child);
    store.updateTask(child.id, { column: "doing" });
    const summary = () => service.orchestration.workflowSummary(root.id, {}, manager.id).tasks.find(t => t.taskId === child.id);
    for (const i of [1, 2]) {
      const createdAt = new Date(Date.now() + i).toISOString(), turnId = "quiet-" + i;
      const raw = { runtime: "codex" as const, method: "item/completed", turnId };
      store.appendItem({ sessionId: worker.id, id: turnId, createdAt, type: "turn", turnId, state: "completed", messagePurpose: "work", startedAt: createdAt, endedAt: createdAt });
      store.appendItem({ sessionId: worker.id, id: "reply-" + i, raw, createdAt, type: "agent", streaming: false, markdown: "已完成步骤" + i });
      const idle = store.updateSession(worker.id, { status: "idle" });
      for (let n = 0; n < 2; n++) service.publish({ type: "session.upserted", session: idle });
      await Promise.resolve();
      expect(summary()?.runningProgress).toMatchObject({ itemId: "reply-" + i, text: "已完成步骤" + i });
      const digest = service.orchestration.leadDigest(manager);
      expect(digest?.lines.join("")).toContain("已完成步骤" + i);
      digest!.told();
      expect(service.orchestration.leadDigest(manager)).toBeUndefined();
      expect(service.orchestration.workflow(root.id, "pending").deliveryNotices).toEqual([]);
      expect(store.listItems(manager.id)).toEqual([]);
    }
    const result = service.orchestration.submit(worker.id, "完成", "已验证", { acceptanceChecks: [{ criterion: "要求", status: "verified", detail: "通过" }] });
    await vi.waitFor(() => expect(service.sessions.inbox.held(manager.id)).toMatchObject([{ id: "i-" + result.id + "-submit" }]));
    expect(summary()?.runningProgress).toBeUndefined();
    service.orchestration.review(manager.id, result.id, false, "补充验证");
    expect(summary()?.runningProgress).toBeUndefined();
  });

  it("routes a blocker to the appointed lead even after another main session was opened on the same task", async () => {
    const root = task("主控", true), child = task("预览", false, root.id), manager = session(root), worker = session(child);
    const other = session(root);
    expect(other.id).not.toBe(manager.id);
    store.db.prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run("2099-01-01", other.id);
    const mail = service.collab.sendMail(worker.id, { kind: "task", taskId: root.id }, "需要协调", "blocker");
    await vi.waitFor(() => expect(store.getMail(mail.id)?.state).toBe("forwarded"));
    expect(store.getMail(mail.id)?.receivedBy).toBe(manager.id);
    const addressed = service.collab.sendMail(worker.id, { kind: "session", sessionId: other.id }, "指定旧会话的留言", "blocker");
    expect(service.collab.managerSessionFor(addressed)).toBeUndefined();
    expect(store.getMail(addressed.id)?.state).toBe("unread");
    expect(store.findItems(other.id, "user")).toEqual([]);
  });

  it("limits the lead's live progress to direct execution and keeps drafts, inquiries and stale replies out", () => {
    const root = task("主控", true), middle = task("分组主控", true, root.id), child = task("执行", false, middle.id);
    const manager = session(root), direct = session(middle), worker = session(child);
    store.updateTask(child.id, { column: "doing" });
    const at = new Date(Date.now() + 1).toISOString(), base = { sessionId: worker.id, createdAt: at };
    const view = () => service.orchestration.workflowSummary(middle.id, {}, direct.id).tasks.find(row => row.taskId === child.id)?.runningProgress;
    for (const purpose of ["inquiry", "notification", "work"] as const) {
      store.appendItem({ ...base, type: "turn", id: "t-" + purpose, turnId: purpose, startedAt: at, state: "running", messagePurpose: purpose });
      store.appendItem({ ...base, type: "agent", id: "a-" + purpose, streaming: false, markdown: "内部核对", raw: { runtime: "codex", method: "agent", turnId: "old" } });
      expect(view()).toBeUndefined();
      store.appendItem({ ...base, type: "agent", id: "reply-" + purpose, streaming: false, markdown: "进度".repeat(400) });
      if (purpose !== "work") expect(view()).toBeUndefined();
    }
    expect(view()?.text.length).toBeLessThanOrEqual(240);
    expect(service.orchestration.workflowSummary(root.id, {}, manager.id).tasks.find(row => row.taskId === child.id)?.runningProgress).toBeUndefined();
    expect(service.orchestration.workflowSummary(middle.id, {}, manager.id).tasks.find(row => row.taskId === child.id)?.runningProgress).toBeUndefined();
  });

  it("terminates a frozen v1 notice at explicit upgrade and reissues valid business with v2", async () => {
    const root = task("主控", true), child = task("执行", false, root.id), manager = session(root), worker = session(child);
    const contextId = publish(manager.id, root.id);
    service.sharedContext.apply(manager.id, { contextId, version: 1, taskIds: [root.id] });
    store.updateSession(worker.id, { status: "idle" });
    const result = service.orchestration.submit(worker.id, "提交业务", "隔离证据", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    const id = `i-${result.id}-submit`;
    await vi.waitFor(() => expect(store.getItem(id)).toHaveProperty("delivery", "held"));
    const frozen = store.getItem(id);
    service.sharedContext.apply(manager.id, { contextId, version: 2, taskIds: [root.id] });
    await vi.waitFor(() => expect(store.getItem(id)).toHaveProperty("delivery", "expired"));
    expect(store.getItem(id)).toHaveProperty("text", frozen?.type === "user" ? frozen.text : "");
    expect(store.getItem(id)).toHaveProperty("deliveryReason", expect.any(String));
    const replacement = store.listItems(manager.id).find((i) => i.type === "user" && "replacesItemId" in i && i.replacesItemId === id);
    expect(replacement).toMatchObject({ type: "user", delivery: "held", text: expect.stringContaining("任务要求 v2") });
    expect(service.orchestration.workflow(root.id).deliveryIssues).toEqual([]);
  });

  it("never resurrects a superseded turn report when accepted work returns or Host reconstructs", async () => {
    const root = task("主控", true), child = task("执行", false, root.id), manager = session(root), worker = session(child);
    const turn = store.appendItem({ id: "i-finished-turn", sessionId: worker.id, createdAt: "2020-01-01T00:00:00Z", type: "turn", turnId: "turn", state: "completed", startedAt: "2020-01-01T00:00:00Z", endedAt: "2020-01-01T00:00:01Z" });
    service.publish({ type: "session.upserted", session: store.updateSession(worker.id, { status: "idle" })! });
    const id = `i-${turn.id}-manager`;
    await vi.waitFor(() => expect(store.getItem(id)).toHaveProperty("delivery", "held"));
    const result = service.orchestration.submit(worker.id, "业务完成", "实际证据", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    await vi.waitFor(() => expect(store.getItem(id)).toHaveProperty("delivery", "expired"));
    service.orchestration.review(manager.id, result.id, true, "通过");
    service.tasks.updateTask(child.id, { column: "doing" });
    expect(store.getItem(id)).toHaveProperty("delivery", "expired");
    expect(service.orchestration.workflow(root.id).deliveryIssues).toEqual([]);
    const rebuilt = host();
    await Promise.resolve();
    expect(store.getItem(id)).toHaveProperty("delivery", "expired");
    expect(rebuilt.orchestration.workflow(root.id).deliveryIssues).toEqual([]);
  });

  it("keeps an actual transport error and retry after a context upgrade while the inbox is held", async () => {
    const root = task("主控", true), child = task("执行", false, root.id), manager = session(root), worker = session(child);
    const contextId = publish(manager.id, root.id);
    service.sharedContext.apply(manager.id, { contextId, version: 1, taskIds: [root.id] });
    const gate = vi.spyOn(service.sessions.inbox, "canAutoDispatch").mockReturnValue(false);
    store.updateSession(worker.id, { status: "idle" });
    const result = service.orchestration.submit(worker.id, "业务完成", "实际证据", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    await vi.waitFor(() => expect(store.getItem(`i-${result.id}-submit`)).toHaveProperty("delivery", "held"));
    const send = vi.spyOn(service.runtime, "resend").mockRejectedValue(new Error("isolated runtime offline"));
    service.sharedContext.apply(manager.id, { contextId, version: 2, taskIds: [root.id] });
    await Promise.resolve();
    expect(send).not.toHaveBeenCalled();
    store.updateSession(manager.id, { status: "idle" });
    gate.mockRestore();
    await service.sessions.inbox.flush(manager.id);
    await vi.waitFor(() => expect(service.orchestration.workflow(root.id).deliveryIssues).toEqual([expect.objectContaining({ detail: expect.stringContaining("isolated runtime offline") })]));
    const failed = service.orchestration.workflow(root.id).deliveryIssues[0]!;
    send.mockImplementation(async (_sessionId, itemId) => {
      const item = store.getItem(itemId)!;
      if (item.type === "user") service.publish({ type: "item.updated", item: store.replaceItem({ ...item, delivery: undefined, deliveryReason: undefined }) });
      return { mode: "start" };
    });
    await service.orchestration.retry(root.id, failed.id);
    expect(service.orchestration.workflow(root.id).deliveryIssues).toEqual([]);
  });

  it.each(["relay", "notification"] as const)("reissues same-tree %s once, preserves frozen text and rejects terminal manual resend", async (kind) => {
    const root = task("主控", true), child = task("执行", false, root.id), manager = session(root), worker = session(child);
    const contextId = publish(manager.id, root.id);
    service.sharedContext.apply(manager.id, { contextId, version: 1, taskIds: [child.id] });
    await service.sessions.inbox.put(worker.id, "仍有效的管理业务", kind === "relay" ? manager.id : undefined, "i-relay-upgrade", kind === "relay" ? { purpose: "work" } : { purpose: "notification", rebaseOnContextUpgrade: true });
    const original = store.getItem("i-relay-upgrade");
    service.sharedContext.apply(manager.id, { contextId, version: 2, taskIds: [child.id] });
    expect(store.getItem("i-relay-upgrade")).toMatchObject({ delivery: "expired", text: original?.type === "user" ? original.text : "" });
    const replacements = () => store.listItems(worker.id).filter((i) => i.type === "user" && i.replacesItemId === "i-relay-upgrade");
    expect(replacements()).toHaveLength(1);
    expect(replacements()[0]).toMatchObject({ delivery: "held", text: expect.stringContaining("任务要求 v2") });
    const native = vi.spyOn(service.runtime, "resend");
    await expect(service.sessions.resend(worker.id, "i-relay-upgrade")).rejects.toThrow(/升级|失效|过期/);
    expect(native).not.toHaveBeenCalled();
    const rebuilt = host();
    await Promise.resolve();
    expect(replacements()).toHaveLength(1);
    expect(rebuilt.sharedContext.get(child.id).binding?.version).toBe(2);
  });

  it("cannot replay a cross-tree relay after transfer back and an explicit new binding", async () => {
    const root = task("原主控", true), other = task("另一棵树", true), child = task("执行", false, root.id), manager = session(root), worker = session(child);
    const contextId = publish(manager.id, root.id);
    service.sharedContext.apply(manager.id, { contextId, version: 1, taskIds: [child.id] });
    await service.sessions.inbox.put(worker.id, "不能跨树重放", manager.id, "i-relay-cross-tree");
    service.tasks.updateTask(child.id, { managerTaskId: other.id });
    expect(store.getItem("i-relay-cross-tree")).toHaveProperty("delivery", "expired");
    service.tasks.updateTask(child.id, { managerTaskId: root.id });
    service.sharedContext.apply(manager.id, { contextId, version: 2, taskIds: [child.id] });
    host();
    await Promise.resolve();
    expect(store.listItems(worker.id).filter((i) => i.type === "user" && i.replacesItemId === "i-relay-cross-tree")).toHaveLength(0);
    await expect(service.sessions.resend(worker.id, "i-relay-cross-tree")).rejects.toThrow(/永久撤回|管理范围/);
  });

  it("migrates the old invalidated-unsent representation through the service without deleting history", async () => {
    const root = task("主控", true), child = task("执行", false, root.id), manager = session(root), worker = session(child);
    store.updateSession(worker.id, { status: "idle" });
    const result = service.orchestration.submit(worker.id, "历史业务", "历史证据", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] }), id = `i-${result.id}-submit`;
    await vi.waitFor(() => expect(store.getItem(id)).toHaveProperty("delivery", "held"));
    // Fixture representing the previous Host's persisted invalidation format, in an isolated database only.
    const row = store.getItem(id)!;
    if (row.type === "user") store.replaceItem({ ...row, delivery: "unsent", text: "【管理通知已失效】任务归属或问题状态已变化，请以 task_workflow 最新内容为准。" });
    const rebuilt = host();
    expect(store.getItem(id)).toMatchObject({ delivery: "expired", deliveryReason: expect.stringContaining("旧管理通知") });
    expect(rebuilt.orchestration.workflow(root.id).deliveryIssues).toEqual([]);
    expect(rebuilt.orchestration.workflow(root.id).deliveryNotices).toContainEqual(expect.objectContaining({ id, state: "expired" }));
    expect(store.getItem(id)).toBeTruthy();
    expect(store.getSession(manager.id)).toBeTruthy();
  });

  it("keeps an archived-session replacement live and retryable after a real dispatch failure", async () => {
    const root = task("主控", true), child = task("执行", false, root.id), manager = session(root), worker = session(child);
    store.updateSession(worker.id, { status: "idle" });
    const result = service.orchestration.submit(worker.id, "交付", "验证", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    const oldId = `i-${result.id}-submit`;
    await vi.waitFor(() => expect(store.getItem(oldId)).toHaveProperty("delivery", "held"));
    store.updateSession(manager.id, { writer: "archived" });
    const current = session(root);
    service.publish({ type: "session.upserted", session: current });
    const newId = `${oldId}-${current.id}`;
    await vi.waitFor(() => expect(store.getItem(newId)).toHaveProperty("delivery", "held"));
    expect(service.orchestration.workflow(root.id).deliveryNotices).toContainEqual(expect.objectContaining({ id: newId, state: "waiting" }));
    vi.spyOn(service.runtime, "resend").mockRejectedValue(new Error("replacement runtime offline"));
    store.updateSession(current.id, { status: "idle" });
    await service.sessions.inbox.flush(current.id);
    expect(service.orchestration.workflow(root.id).deliveryIssues).toEqual([expect.objectContaining({ id: newId, detail: "replacement runtime offline" })]);
  });

  it("migrates orphaned legacy transfer rows even after the producer moved its active pointer", async () => {
    const root = task("主控", true), manager = session(root);
    const orphan = store.appendItem({ id: "i-orphaned-transfer", type: "user", text: "【管理通知已转交新会话】旧会话已归档，以任务当前主会话中的通知为准。", delivery: "unsent", sessionId: manager.id, createdAt: new Date().toISOString(), raw: { runtime: "codex", method: "user/inbox" } });
    const rebuilt = host();
    expect(store.getItem(orphan.id)).toMatchObject({ delivery: "expired", deliveryReason: expect.stringContaining("转交") });
    await expect(rebuilt.sessions.resend(manager.id, orphan.id)).rejects.toThrow(/禁止重新发送/);
  });

  it("reconciles an upgrade that arrives while the producer is awaiting inbox dispatch", async () => {
    const root = task("主控", true), child = task("执行", false, root.id), manager = session(root), worker = session(child);
    const contextId = publish(manager.id, root.id);
    service.sharedContext.apply(manager.id, { contextId, version: 1, taskIds: [root.id] });
    service.sharedContext.getForSession(manager.id);
    for (const row of service.sessions.inbox.held(manager.id)) service.sessions.inbox.expire(row.id, "完整正文已通过正式读取提供，本回归只保留业务队列。");
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>((r) => { enter = r; }), barrier = new Promise<void>((r) => { release = r; });
    vi.spyOn(service.runtime, "resend").mockImplementation(async () => { enter(); await barrier; throw new Error("old dispatch cancelled"); });
    store.updateSession(manager.id, { status: "idle" }); store.updateSession(worker.id, { status: "idle" });
    const result = service.orchestration.submit(worker.id, "等待恢复的有效业务", "隔离证据", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] }), oldId = `i-${result.id}-submit`;
    await entered;
    vi.spyOn(service.sessions.inbox, "canAutoDispatch").mockReturnValue(false);
    service.sharedContext.apply(manager.id, { contextId, version: 2, taskIds: [root.id] });
    release();
    await vi.waitFor(() => expect(store.listItems(manager.id).some((row) => row.type === "user" && row.replacesItemId === oldId && row.delivery === "held")).toBe(true));
    expect(store.getItem(oldId)).toHaveProperty("delivery", "expired");
    expect(service.orchestration.workflow(root.id).deliveryIssues).toEqual([]);
  });

  it.each([false, true])("terminates unverifiable legacy root text and regenerates current business only once (transferred=%s)", async (transferred) => {
    const root = task("主控", true), other = task("新管理根", true), child = task("执行", false, root.id), manager = session(root), worker = session(child);
    store.updateSession(worker.id, { status: "idle" });
    const result = service.orchestration.submit(worker.id, "当前有效交付", "当前验证证据", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] }), id = `i-${result.id}-submit`;
    await vi.waitFor(() => expect(store.getItem(id)).toHaveProperty("delivery", "held"));
    // An old Host had neither a root snapshot nor a shared-context token. Never invent its historical root.
    const notices = JSON.parse(store.getKv("orchestration.outbox")!.value) as Array<Record<string, unknown>>;
    store.setKv("orchestration.outbox", JSON.stringify(notices.map(({ rootTaskId: _oldRoot, ...notice }) => notice)));
    const row = store.getItem(id)!;
    if (row.type === "user") store.replaceItem({ ...row, text: "OLD_RAW_TEXT_MUST_NOT_REPLAY", messagePurpose: undefined });
    if (transferred) service.tasks.updateTask(root.id, { managerTaskId: other.id });
    const rebuilt = host(), newId = `${id}-reconciled-${transferred ? other.id : root.id}`;
    await vi.waitFor(() => expect(store.getItem(newId)).toMatchObject({ delivery: "held", messagePurpose: "notification", text: expect.stringContaining("当前有效交付") }));
    expect(store.getItem(id)).toMatchObject({ delivery: "expired", text: "OLD_RAW_TEXT_MUST_NOT_REPLAY", deliveryReason: expect.stringContaining("缺少可核验依据") });
    expect(store.getItem(newId)).not.toMatchObject({ text: expect.stringContaining("OLD_RAW_TEXT_MUST_NOT_REPLAY") });
    host();
    await Promise.resolve();
    expect(store.listItems(manager.id).filter((item) => item.id === newId)).toHaveLength(1);
    expect(rebuilt.orchestration.workflow(root.id).deliveryIssues).toEqual([]);
  });

  it("preserves consumed delivery history when the business is accepted, reopened and recovered", async () => {
    const root = task("主控", true), child = task("执行", false, root.id), manager = session(root), worker = session(child);
    store.updateSession(worker.id, { status: "idle" });
    const result = service.orchestration.submit(worker.id, "已送入的交付", "已送入的证据", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] }), id = `i-${result.id}-submit`;
    await vi.waitFor(() => expect(store.getItem(id)).toHaveProperty("delivery", "held"));
    vi.spyOn(service.runtime, "resend").mockImplementation(async (_sessionId, itemId) => {
      const row = store.getItem(itemId)!;
      if (row.type === "user") service.publish({ type: "item.updated", item: store.replaceItem({ ...row, delivery: undefined }) });
      return { mode: "start" };
    });
    store.updateSession(manager.id, { status: "idle" });
    await service.sessions.inbox.flush(manager.id);
    const transported = store.getItem(id);
    expect(transported?.type === "user" && transported.delivery === undefined).toBe(true);
    service.orchestration.review(manager.id, result.id, true, "通过");
    service.tasks.updateTask(child.id, { column: "doing" });
    const rebuilt = host();
    expect(store.getItem(id)).toEqual(transported);
    expect(rebuilt.orchestration.workflow(root.id).deliveryNotices).toContainEqual(expect.objectContaining({ id, state: "delivered" }));
  });

  it("does not regenerate a permanently revoked legacy return when the same result is returned again without a root snapshot", async () => {
    const root = task("主控", true), child = task("执行", false, root.id), manager = session(root), worker = session(child);
    store.updateSession(worker.id, { status: "idle" });
    const result = service.orchestration.submit(worker.id, "历史交付", "历史证据", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    store.updateSession(worker.id, { status: "running" });
    service.orchestration.review(manager.id, result.id, false, "当前是同一结果的退回状态");
    const id = `i-${result.id}-return`;
    await vi.waitFor(() => expect(store.getItem(id)).toHaveProperty("delivery", "held"));
    // Combined old-Host fixture: no root/terminal metadata, an already revoked row, and returned business again.
    const notices = JSON.parse(store.getKv("orchestration.outbox")!.value) as Array<Record<string, unknown>>;
    store.setKv("orchestration.outbox", JSON.stringify(notices.map(({ rootTaskId: _root, expiredAt: _expired, expiredReason: _reason, retiredAt: _retired, ...notice }) => notice)));
    const row = store.getItem(id)!;
    if (row.type === "user") store.replaceItem({ ...row, delivery: "unsent", text: "【管理通知已失效】任务归属或问题状态已变化，请以 task_workflow 最新内容为准。" });
    host();
    await Promise.resolve();
    expect(store.getItem(id)).toHaveProperty("delivery", "expired");
    expect(store.listItems(worker.id).filter((item) => item.type === "user" && item.replacesItemId === id)).toHaveLength(0);
  });
});
