import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ModelProfile, Session, Task, TaskResult } from "@amo-studio/protocol";
import { removeTempDir, TINY_PNG_BASE64 } from "@amo-studio/testkit";
import { amoToolsFor } from "../../mcp/tools.js";
import { startHostServer, type HostServer } from "../../http/server.js";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { startLeadFixture } from "../botleads/lead.test-support.js";

const profiles: ModelProfile[] = [{ id: "test", label: "测试", runtime: "codex", provider: null, model: "test" }];
let folder: string, store: Store, servers: FakeServers, service: HostService, root: Task, session: Session, http: HostServer | undefined;
beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), "amo-studio-test-user-review-"));
  store = new Store(join(folder, "studio.db")); servers = new FakeServers(profiles);
  service = new HostService(store, new CodexRuntime({ store, servers, profiles }), profiles, { commonDir: join(folder, "common") });
  const ws = store.addWorkspace({ name: "最终验收隔离测试", path: folder });
  root = store.createTask({ title: "总主控", workspaceId: ws.id, lead: true });
  session = await startLeadFixture(service, root, "test");
  root = store.getTask(root.id)!;
  vi.spyOn(service.sessions.inbox, "canAutoDispatch").mockReturnValue(false);
});
afterEach(async () => { await http?.close(); http = undefined; vi.restoreAllMocks(); await servers.close(); store.close(); removeTempDir(folder); });
const submit = () => service.orchestration.submit(session.id, "最终交付", "实际验证记录", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
const tool = (name: string) => amoToolsFor(service, { sessionId: session.id }).find((t) => t.name === name)!;
const resumeLead = async () => {
  await service.botLeads.flush();
  service.botLeads.control(root.id, { action: "resume", operationId: "resume-test-lead", expectedTerm: service.botLeads.currentTerm(root.id) });
  await service.botLeads.flush();
};

it("keeps root submission pending, deduplicates retries and rejects changed pending submissions", () => {
  const result = submit();
  expect(result).toMatchObject({ state: "submitted", managerTaskId: null });
  expect(store.getTask(root.id)?.column).toBe("review");
  expect(submit().id).toBe(result.id);
  expect(service.orchestration.results(root.id)).toHaveLength(1);
  expect(() => service.orchestration.submit(session.id, "改摘要", "改证据", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] })).toThrow(/等待用户/);
});

it("lets the person accept a delivery the lead Bot submitted (Bot 持卡, 2026-12-11)", () => {
  const result = submit();
  const botId = service.botLeads.currentTerm(root.id)!.botId;
  expect(result).toMatchObject({ submittedByBotId: botId, submittedByLead: { botId }, profileId: "test", model: "test" });
  expect(service.orchestration.reviewByUser(root.id, result.id, true, "用户验收通过")).toMatchObject({ state: "accepted", reviewedBy: "user", submittedByBotId: botId });
});

it.each([true, false])("rejects root MCP self review (accept=%s) and ordinary AI completion", async (accept) => {
  const result = submit();
  expect((await tool("task_review_result").run({ resultId: result.id, accept, review: "AI 自评", contextExplanation: "不影响" })).isError).toBe(true);
  expect((await tool("task_update").run({ column: "done" })).isError).toBe(true);
  expect(service.orchestration.results(root.id).at(-1)?.state).toBe("submitted");
  expect(store.getTask(root.id)?.column).toBe("review");
});

it("records user return, delivers real correction work once, then accepts only the new result", async () => {
  const first = submit();
  expect(() => service.orchestration.reviewByUser(root.id, first.id, false, " ")).toThrow(/不能为空/);
  const returned = service.orchestration.reviewByUser(root.id, first.id, false, "补充截图");
  expect(returned).toMatchObject({ state: "returned", reviewedBy: "user", review: "补充截图" });
  expect(store.getTask(root.id)?.column).toBe("doing");
  await vi.waitFor(() => expect(service.sessions.inbox.held(session.id)).toHaveLength(1));
  expect(store.getItem(`i-${first.id}-return`)).toMatchObject({ messagePurpose: "work", delivery: "held", text: expect.stringContaining("补充截图") });
  expect(service.orchestration.reviewByUser(root.id, first.id, false, "补充截图")).toEqual(returned);
  expect(service.sessions.inbox.held(session.id)).toHaveLength(1);
  const next = service.orchestration.submit(session.id, "最终交付已修改", "附实际截图", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
  expect(next.id).not.toBe(first.id);
  expect(() => service.orchestration.reviewByUser(root.id, first.id, true, "旧交付")).toThrow(/最新/);
  const accepted = service.orchestration.reviewByUser(root.id, next.id, true, "用户验收通过");
  expect(accepted).toMatchObject({ state: "accepted", reviewedBy: "user" });
  expect(store.getTask(root.id)?.column).toBe("done");
  expect(service.orchestration.reviewByUser(root.id, next.id, true, "用户验收通过")).toEqual(accepted);
  expect(service.orchestration.submit(session.id, "最终交付已修改", "附实际截图", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] }).id).toBe(next.id);
  expect(store.getTask(root.id)?.column).toBe("done");
});

it("previews the independent submitter, rejects a stale recipient and keeps images on just the returned version", async () => {
  const { task, session: owner } = await service.tasks.createTask({ workspaceId: root.workspaceId, title: "检查两个入口",
    requireUserReview: true, firstSession: { profileId: "test" } }, undefined, undefined, true);
  const api = service.orchestration;
  const checks = [{ criterion: "入口可用", status: "verified" as const, detail: "逐项核对" }];
  const first = api.submit(owner!.id, "第一版", "按钮可用", { acceptanceChecks: checks });
  const other = await service.tasks.addSession(task.id, { profileId: "test" });
  store.updateSession(other.id, { title: "刚更新的无关会话", cwd: join(folder, "other") });
  http = await startHostServer({ service, token: "test-person-token", mcpToken: "test-ai-token", port: 0 });
  const base = http.url + "/api/tasks/" + task.id + "/workflow";
  const headers = { authorization: "Bearer test-person-token", "content-type": "application/json" };
  const target = async () => await (await fetch(base + "/return-target/" + first.id, { headers })).json() as { revision: string };
  const initial = await target();
  expect(initial).toMatchObject({ team: false, title: task.title, lead: false, sessionTitle: owner!.title, cwd: folder, model: { profileId: "test", runtime: "codex", options: { model: "test" } } });
  const image = service.attachments.save(Buffer.from(TINY_PNG_BASE64, "base64"), { name: "修订.png", mime: "image/png" });
  const post = (revision: string, ids = [image.id]) => fetch(base + "/user-review", { method: "POST", headers,
    body: JSON.stringify({ resultId: first.id, accept: false, review: "核对新入口", returnRevision: revision, attachments: ids }) });
  store.updateSession(owner!.id, { title: "原执行会话", options: { effort: "high" } });
  expect((await post(initial.revision)).status).toBe(409);
  const latest = await target();
  expect(latest).toMatchObject({ sessionTitle: "原执行会话", model: { options: { effort: "high" } } });
  expect((await post(latest.revision, [image.id, image.id])).status).toBe(400);
  expect((await post(latest.revision, ["att-gone"])).status).toBe(400);
  expect(api.results(task.id).at(-1)?.state).toBe("submitted");
  expect((await post(latest.revision)).status).toBe(200);
  expect((await post(latest.revision)).status).toBe(409);
  await vi.waitFor(() => expect(service.sessions.inbox.held(owner!.id)).toHaveLength(1));
  expect(service.sessions.inbox.held(other.id)).toHaveLength(0);
  expect(store.getItem("i-" + first.id + "-return")).toMatchObject({ sessionId: owner!.id, images: [{ id: image.id }], text: expect.stringContaining("核对新入口"),
    communication: { kind: "revision", deliveryReturn: { by: "user", version: 1, review: "核对新入口" } } });
  const second = api.submit(owner!.id, "第二版", "已核对新入口", { acceptanceChecks: checks });
  expect(api.results(task.id)).toMatchObject([{ id: first.id, state: "returned", reviewImages: { ids: [image.id] } }, { id: second.id, state: "submitted" }]);
  expect(second.reviewImages).toBeUndefined();
  expect(() => api.returnTarget(task.id, first.id)).toThrow("交付版本已变化");
  store.updateSession(owner!.id, { writer: "archived" });
  expect(() => api.returnTarget(task.id, second.id)).toThrow("原执行会话或负责人已变更");
});

it("previews the active lead and invalidates confirmation if that lead is paused", async () => {
  const first = submit();
  const term = service.botLeads.currentTerm(root.id)!;
  const before = service.orchestration.returnTarget(root.id, first.id);
  expect(before).toMatchObject({ team: false, lead: true, bot: { id: term.botId }, sessionTitle: session.title, model: { profileId: "test" } });
  await service.botLeads.flush();
  service.botLeads.control(root.id, { action: "pause", operationId: "pause-for-preview", expectedTerm: service.botLeads.currentTerm(root.id) });
  await service.botLeads.flush();
  const after = service.orchestration.returnTarget(root.id, first.id);
  expect(after).toMatchObject({ team: false, lead: true, paused: true });
  expect(after).not.toEqual(before);
});

it("recovers a paused user-return notice without duplicate delivery or rewriting its work purpose", async () => {
  const result = submit();
  service.orchestration.reviewByUser(root.id, result.id, false, "补充真实验证");
  await vi.waitFor(() => expect(service.sessions.inbox.held(session.id)).toHaveLength(1));
  const rebuilt = new HostService(store, new CodexRuntime({ store, servers, profiles }), profiles, { commonDir: join(folder, "common") });
  expect(rebuilt.sessions.inbox.held(session.id)).toHaveLength(1);
  expect(store.getItem(`i-${result.id}-return`)).toMatchObject({ delivery: "held", messagePurpose: "work" });
  const next = rebuilt.orchestration.submit(session.id, "补充后交付", "真实验证证据", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
  expect(store.getItem(`i-${result.id}-return`)).toMatchObject({ delivery: "expired" });
  expect(rebuilt.orchestration.results(root.id).at(-1)).toMatchObject({ id: next.id, state: "submitted" });
});

it("rejects stale manual-completion clients and preserves stored manual history without granting acceptance", async () => {
  const api = service.orchestration, result = submit();
  const policy = service.tasks.deliveryMode(root)!;
  store.setKv(policy.key, policy.kind + ":delivery");
  expect(service.botLeads.projectTask(store.getTask(root.id)!).finalDelivery).toEqual({ mode: "strict", pendingId: result.id });
  expect(() => api.setDeliveryMode(root.id, "delivery")).toThrow(/正式验收/);
  expect(() => api.completeManually(root.id, result.id)).toThrow(/正式验收/);
  expect((await tool("task_update").run({ column: "done" })).isError).toBe(true);
  expect(() => service.tasks.patchTask(root.id, { column: "done" })).toThrow(/交付与验收/);
  store.setKv("task-results:" + root.id, JSON.stringify([{ ...result, state: "manual", manuallyCompletedAt: result.createdAt }]));
  store.updateTask(root.id, { column: "done" });
  expect(service.botLeads.projectTask(store.getTask(root.id)!).finalDelivery?.manual).toBe(true);
  expect(api.readResult(root.id, result.id).acceptedCurrent).toBe(false);
  expect(() => api.reviewByUser(root.id, result.id, true, "旧窗口")).toThrow();
  const child = await service.tasks.createTask({ title: "继续修正", workspaceId: root.workspaceId, topicId: root.topicId, managerTaskId: root.id });
  expect(store.getTask(root.id)?.column).toBe("doing");
  expect(api.results(root.id).at(-1)).toMatchObject({ state: "returned", manuallyCompletedAt: expect.any(String) });
  expect(() => service.tasks.patchTask(child.task.id, { column: "done" })).toThrow(/直属主控/);
});

it("cannot complete or accept a reopened version, including old data without a reopened flag", () => {
  const api = service.orchestration, result = submit();
  const accepted = api.reviewByUser(root.id, result.id, true, "上次通过");
  service.tasks.patchTask(root.id, { column: "doing" });
  const reopened = api.results(root.id).at(-1)!;
  expect(reopened).toMatchObject({ state: "returned", reopened: true });
  store.setKv("task-results:" + root.id, JSON.stringify([{ ...reopened, reopened: undefined }]));
  service.tasks.patchTask(root.id, { column: "review" });
  expect(service.botLeads.projectTask(store.getTask(root.id)!).finalDelivery).toEqual({ mode: "strict", reopenedId: result.id });
  expect(() => api.completeManually(root.id, result.id)).toThrow(/正式验收/);
  expect(() => api.reviewByUser(root.id, result.id, true, "再确认")).toThrow();
  expect(api.results(root.id).at(-1)).toMatchObject({ state: "returned", userReview: accepted.userReview, verification: result.verification });
  expect(api.readResult(root.id, result.id).acceptedCurrent).toBe(false);
});

it("rejects a stale parent even if its child was replaced with another accepted version", async () => {
  const api = service.orchestration;
  const { task: child } = await service.tasks.createTask({ title: "执行任务", workspaceId: root.workspaceId, topicId: root.topicId, managerTaskId: root.id });
  const worker = await service.tasks.addSession(child.id, { profileId: "test" });
  service.sessions.inbox.pause(worker.id);
  const input = api.submit(worker.id, "实现完成", "通过", { acceptanceChecks: [{ criterion: "功能", status: "verified", detail: "测试通过" }] });
  expect(() => submit()).toThrow(/先验收/);
  expect(() => service.tasks.updateTask(child.id, { column: "done" })).toThrow(/直属主控/);
  const accepted = api.review(session.id, input.id, true, "已核对");
  expect(accepted.reviewedByBot?.id).toBe(service.botLeads.currentTerm(root.id)!.botId);
  const final = submit();
  expect(final.includedResultIds).toEqual([input.id]);
  expect(api.rootReviewGate(root.id)?.blockers).toEqual([]);
  store.setKv("task-results:" + child.id, JSON.stringify([accepted, { ...accepted, id: "replacement" }]));
  expect(api.rootReviewGate(root.id)?.blockers.join("")).toContain("版本");
  expect(() => api.reviewByUser(root.id, final.id, true, "通过")).toThrow(/版本/);
  expect(api.reviewByUser(root.id, final.id, false, "重新核对").state).toBe("returned");
});

it("blocks failed local root checks even for stale clients", () => {
  const api = service.orchestration;
  const failed = [{ criterion: "购买", status: "failed" as const, detail: "重复发货" }];
  expect(() => api.submit(session.id, "完成", "未通过", { acceptanceChecks: failed })).toThrow(/未通过/);
  expect(() => api.submit(session.id, "完成", "未通过", { acceptanceChecks: failed, unityPlayModeTest: "Client.Tests.Verify" })).toThrow(/未通过/);
  const result = submit();
  store.setKv("task-results:" + root.id, JSON.stringify([{ ...result, acceptanceChecks: failed }]));
  expect(() => api.reviewByUser(root.id, result.id, true, "通过")).toThrow("未通过");
  expect(api.reviewByUser(root.id, result.id, false, "补实测").state).toBe("returned");
  service.tasks.patchTask(root.id, { column: "review" });
  expect(service.botLeads.projectTask(store.getTask(root.id)!).finalDelivery).toEqual({ mode: "strict" });
});

it("keeps delivery mode and manual completion on the human API only", async () => {
  const result = submit();
  http = await startHostServer({ service, token: "test-person-token", mcpToken: "test-ai-token", port: 0 });
  for (const [method, path] of [["PATCH", "delivery-mode"], ["POST", "manual-complete"]] as const) {
    const response = await fetch(`${http.url}/api/tasks/${root.id}/workflow/${path}`, {
      method, headers: { authorization: "Bearer test-ai-token", "content-type": "application/json" },
      body: JSON.stringify({ mode: "delivery", resultId: result.id }),
    });
    expect(response.status).toBe(401);
  }
  expect(service.tasks.deliveryMode(root)?.mode).toBe("strict");
  expect(service.orchestration.results(root.id).at(-1)?.state).toBe("submitted");
});

it("blocks dragging pending/returned final delivery to done while preserving human management and reopen", () => {
  const result = submit();
  expect(() => service.tasks.patchTask(root.id, { column: "done" })).toThrow(/交付与验收/);
  service.tasks.patchTask(root.id, { title: "重命名总主控" });
  expect(service.orchestration.results(root.id).at(-1)?.state).toBe("submitted");
  service.tasks.patchTask(root.id, { column: "doing" });
  expect(service.orchestration.results(root.id).at(-1)).toMatchObject({ id: result.id, state: "returned" });
  expect(() => service.tasks.patchTask(root.id, { column: "done" })).toThrow(/交付与验收/);
  expect(submit().id).not.toBe(result.id);
});

it("keeps the recorded human acceptance when the person files the root in review and drags it back to done", async () => {
  const result = submit();
  const accepted = service.orchestration.reviewByUser(root.id, result.id, true, "人工验收通过");
  service.tasks.patchTask(root.id, { column: "review" });
  expect(service.orchestration.results(root.id).at(-1)).toEqual(accepted);
  expect(service.orchestration.workflowSummary(root.id, {}).tasks[0]?.acceptedCurrent).toBe(true);
  expect(service.orchestration.readResult(root.id, result.id).acceptedCurrent).toBe(true);
  expect(submit()).toEqual(accepted);
  expect(service.orchestration.results(root.id)).toHaveLength(1);
  expect((await service.tasks.patchTask(root.id, { column: "done" })).column).toBe("done");
  expect(service.orchestration.results(root.id).at(-1)).toEqual(accepted);
});

it.each(["submitted", "accepted"])("preserves %s root delivery through ordinary HTTP follow-up and turn settlement", async (state) => {
  service.tasks.reviewSettleMs = 40;
  const result = submit();
  if (state === "accepted") service.orchestration.reviewByUser(root.id, result.id, true, "人工验收通过");
  const before = service.orchestration.results(root.id).at(-1);
  const column = state === "accepted" ? "done" : "review";
  http = await startHostServer({ service, token: "test-person-token", port: 0 });
  const response = await fetch(`${http.url}/api/sessions/${session.id}/messages`, { method: "POST", headers: { authorization: "Bearer test-person-token", "content-type": "application/json" }, body: JSON.stringify({ text: "[[slow]] 那这个任务状态应该是啥？" }) });
  expect(response.status).toBe(200);
  await vi.waitFor(() => expect(store.getSession(session.id)?.status).toBe("running"));
  expect(store.getTask(root.id)?.column).toBe(column);
  expect(service.orchestration.results(root.id).at(-1)).toEqual(before);
  await service.sessions.interrupt(session.id);
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(store.getTask(root.id)?.column).toBe(column);
  expect(service.orchestration.results(root.id).at(-1)).toEqual(before);
});

it("invalidates human acceptance for explicit reopen and newly assigned unfinished work", async () => {
  const first = submit();
  service.orchestration.reviewByUser(root.id, first.id, true, "人工验收通过");
  await service.sessions.sendMessage(session.id, "[[slow]] 重新工作", [], [], { purpose: "reopen", now: true });
  await vi.waitFor(() => expect(store.getSession(session.id)?.status).toBe("running"));
  expect(store.getTask(root.id)?.column).toBe("doing");
  expect(service.orchestration.results(root.id).at(-1)?.state).toBe("returned");
  await service.sessions.interrupt(session.id);
  await vi.waitFor(() => expect(store.getSession(session.id)?.status).toMatch(/idle|interrupted|completed/));
  await resumeLead();
  const second = service.orchestration.submit(session.id, "重新交付", "补充证据", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
  service.orchestration.reviewByUser(root.id, second.id, true, "再次人工验收");
  await service.tasks.createTask({ title: "新增待办", workspaceId: root.workspaceId, topicId: root.topicId, managerTaskId: root.id });
  expect(store.getTask(root.id)?.column).toBe("doing");
  expect(service.orchestration.results(root.id).at(-1)?.state).toBe("returned");
  expect(service.orchestration.results(root.id).at(-1)?.userReview).toMatchObject({ state: "accepted", review: "再次人工验收", reviewedAt: expect.any(String) });
  expect(() => service.tasks.patchTask(root.id, { column: "done" })).toThrow(/交付与验收/);
  expect((await tool("task_update").run({ column: "done" })).isError).toBe(true);
  expect((await tool("task_review_result").run({ resultId: second.id, accept: true, review: "自行通过" })).isError).toBe(true);
});

it.each(["submitted", "accepted"])("invalidates %s review when explicit reopen joins a running ordinary conversation", async (state) => {
  const result = submit();
  if (state === "accepted") {
    service.orchestration.reviewByUser(root.id, result.id, true, "人工验收通过");
    service.tasks.patchTask(root.id, { column: "review" });
  }
  await service.sessions.sendMessage(session.id, "[[slow]] 状态追问", [], [], { now: true });
  await vi.waitFor(() => expect(store.getSession(session.id)?.status).toBe("running"));
  expect(store.getTask(root.id)?.column).toBe("review");
  await service.sessions.sendMessage(session.id, "[[slow]] 明确重开", [], [], { now: true, purpose: "reopen" });
  await vi.waitFor(() => expect(store.getTask(root.id)?.column).toBe("doing"));
  expect(service.orchestration.results(root.id).at(-1)?.state).toBe("returned");
  await service.sessions.interrupt(session.id);
});

it("still invalidates an accepted root when its accepted worker actually starts more work", async () => {
  const { task: child } = await service.tasks.createTask({ title: "已验收执行任务", workspaceId: root.workspaceId, topicId: root.topicId, managerTaskId: root.id });
  const worker = await service.tasks.addSession(child.id, { profileId: "test" });
  service.sessions.inbox.pause(worker.id);
  const input = service.orchestration.submit(worker.id, "实现完成", "验证通过", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
  service.orchestration.review(session.id, input.id, true, "直属主控通过");
  const final = submit();
  service.orchestration.reviewByUser(root.id, final.id, true, "人工验收通过");
  await service.sessions.sendMessage(worker.id, "[[slow]] 继续实现", [], [], { now: true });
  await vi.waitFor(() => expect(store.getSession(worker.id)?.status).toBe("running"));
  expect(store.getTask(child.id)?.column).toBe("doing");
  expect(store.getTask(root.id)?.column).toBe("doing");
  expect(service.orchestration.results(child.id).at(-1)?.state).toBe("returned");
  expect(service.orchestration.results(root.id).at(-1)).toMatchObject({ id: final.id, state: "returned", userReview: { state: "accepted", review: "人工验收通过" } });
  await service.sessions.interrupt(worker.id);
});

it("does not treat an old accepted result without a human source as permission to drag done", () => {
  const result = submit();
  // Pre-human-review legacy record: never backfill reviewedBy=user or infer acceptance from the column.
  store.setKv(`task-results:${root.id}`, JSON.stringify([{ ...result, state: "accepted" }]));
  expect(() => service.tasks.patchTask(root.id, { column: "done" })).toThrow(/交付与验收/);
  expect(service.orchestration.results(root.id).at(-1)?.reviewedBy).toBeUndefined();
});

it("invalidates pending final delivery on transfer and keeps a managed lead under direct-manager review", async () => {
  const previous = submit();
  const parent = store.createTask({ title: "新总主控", workspaceId: root.workspaceId, topicId: root.topicId, lead: true });
  const manager = await startLeadFixture(service, parent, "test");
  service.tasks.setManager(root.id, parent.id);
  expect(service.orchestration.results(root.id).at(-1)).toMatchObject({ id: previous.id, state: "returned" });
  const next = submit();
  expect(next.managerTaskId).toBe(parent.id);
  expect(() => service.orchestration.reviewByUser(root.id, next.id, true, "人工不能替代直属验收")).toThrow(/直属主控/);
  expect(service.orchestration.review(manager.id, next.id, true, "直属主控通过")).toMatchObject({ state: "accepted", reviewedBy: "manager" });
  const final = service.orchestration.submit(manager.id, "新根汇总", "下辖已验收", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
  expect(final.state).toBe("submitted");
  expect(store.getTask(parent.id)?.column).toBe("review");
});

it.each(["submitted", "accepted"])("preserves %s final delivery through a real notification turn, then invalidates for work", async (state) => {
  const result = submit();
  if (state === "accepted") service.orchestration.reviewByUser(root.id, result.id, true, "用户通过");
  const column = state === "accepted" ? "done" : "review";
  await service.sessions.inbox.put(session.id, "[[slow]] 普通通知回复", undefined, "i-root-notification", { purpose: "notification" });
  await service.sessions.inbox.sendNow(session.id, "i-root-notification");
  await vi.waitFor(() => expect(store.getSession(session.id)?.status).toBe("running"));
  expect(store.getTask(root.id)?.column).toBe(column);
  expect(service.orchestration.results(root.id).at(-1)).toMatchObject({ id: result.id, state });
  await service.sessions.interrupt(session.id);
  expect(service.orchestration.results(root.id).at(-1)?.state).toBe(state);
  await resumeLead();
  await service.sessions.sendMessage(session.id, "[[slow]] 明确继续工作", [], [], { now: true, purpose: "reopen" });
  await vi.waitFor(() => expect(store.getSession(session.id)?.status).toBe("running"));
  expect(store.getTask(root.id)?.column).toBe("doing");
  expect(service.orchestration.results(root.id).at(-1)?.state).toBe("returned");
  await service.sessions.interrupt(session.id);
});

it("guards the real human API with the REST credential and validates requests without changing pending state", async () => {
  const result = submit();
  http = await startHostServer({ service, token: "test-person-token", mcpToken: "test-ai-token", port: 0 });
  const url = `${http.url}/api/tasks/${root.id}/workflow/user-review`;
  const request = (token: string, body: unknown) => fetch(url, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  const body = { resultId: result.id, accept: true, review: "用户通过" };
  expect((await request("test-ai-token", body)).status).toBe(401);
  expect((await request("test-person-token", { ...body, accept: "true" })).status).toBe(400);
  const oldSelfReview = await fetch(`${http.url}/api/tasks/${root.id}/workflow/review`, { method: "POST", headers: { authorization: "Bearer test-person-token", "content-type": "application/json" }, body: JSON.stringify({ ...body, sessionId: session.id }) });
  expect(oldSelfReview.status).toBe(400);
  expect(service.orchestration.results(root.id).at(-1)?.state).toBe("submitted");
  const response = await request("test-person-token", body);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ state: "accepted", reviewedBy: "user" });
  expect(store.getTask(root.id)?.column).toBe("done");
});

it("ties approval to the displayed set of authorized continuations across REST and device actions", async () => {
  const report = submit();
  let next = [{ id: "rule-a", title: "同步资源" }];
  service.orchestration.continuations = () => next;
  http = await startHostServer({ service, token: "test-person-token", port: 0 });
  const endpoint = `${http.url}/api/tasks/${root.id}/workflow`;
  const headers = { authorization: "Bearer test-person-token", "content-type": "application/json" };
  const view = await (await fetch(endpoint, { headers })).json();
  expect(view.rootReviewGate).toMatchObject({ resultId: report.id, nextTasks: [{ taskId: root.id, title: "同步资源" }], continuationIds: ["rule-a"] });
  const accept = (ids: string[]) => fetch(endpoint + "/user-review", { method: "POST", headers,
    body: JSON.stringify({ resultId: report.id, accept: true, review: "用户通过", continuationIds: ids }) });
  next = [{ id: "rule-b", title: "重新生成" }];
  expect(() => service.orchestration.reviewByUser(root.id, report.id, true, "用户通过")).toThrow(/核对最新列表/);
  expect((await accept(view.rootReviewGate.continuationIds)).status).toBe(409);
  expect(store.getTask(root.id)?.column).toBe("review");
  expect((await accept(["rule-b"])).status).toBe(200);
  expect((await accept(["rule-b"])).status).toBe(200);
  expect(store.getTask(root.id)?.column).toBe("done");
});

it("serves only current deliveries for a live badge without losing history, version or stale evidence", async () => {
  const first = submit();
  service.orchestration.reviewByUser(root.id, first.id, false, "重新核对");
  const revised = service.orchestration.submit(session.id, "修订版", "已复查", { acceptanceChecks: [{ criterion: "重查", status: "verified", detail: "入口已验证" }] });
  http = await startHostServer({ service, token: "test-person-token", port: 0 });
  const endpoint = `${http.url}/api/tasks/${root.id}/workflow`;
  const headers = { authorization: "Bearer test-person-token" };
  const current = await (await fetch(endpoint + "?view=current", { headers })).json();
  expect(current).toMatchObject({ rootResultCount: 2, results: [{ id: revised.id }], rootReviewGate: { resultId: revised.id } });
  expect(current).not.toHaveProperty("dispatchHistory");
  expect(current).not.toHaveProperty("assignments");
  const all = await (await fetch(endpoint, { headers })).json();
  expect(all.results.map((r: TaskResult) => r.id)).toEqual([first.id, revised.id]);
  expect(current.staleResultIds).toEqual(all.staleResultIds);
  expect(current.results[0]).toEqual(all.results[1]);
});

it("serves a root page and chunked result through REST, and serializes two review clicks for that result", async () => {
  const first = service.orchestration.submit(session.id, "最终摘要".repeat(2400), "最终验证".repeat(2400), { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
  http = await startHostServer({ service, token: "test-person-token", port: 0 });
  const endpoint = `${http.url}/api/tasks/${root.id}/workflow`;
  const headers = { authorization: "Bearer test-person-token", "content-type": "application/json" };
  const summary = await fetch(`${endpoint}/summary?limit=1`, { headers });
  expect(summary.status).toBe(200);
  const page = await summary.json();
  expect(page).toMatchObject({ rootTaskId: root.id, pendingUserReviewResultId: first.id, nextCursor: null, tasks: [{ taskId: root.id, latestResult: { id: first.id } }] });
  expect(page.tasks[0].latestResult).not.toHaveProperty("verification");
  expect((await fetch(`${endpoint}/summary?limit=bad`, { headers })).status).toBe(400);
  const evidence = await fetch(`${endpoint}/results/${first.id}?offset=0`, { headers });
  expect(evidence.status).toBe(200);
  expect(await evidence.json()).toMatchObject({ latest: true, acceptedCurrent: false, nextOffset: 6000, result: { id: first.id } });
  expect((await fetch(`${endpoint}/results/${first.id}?offset=-1`, { headers })).status).toBe(400);
  const sendReview = (accept: boolean) => fetch(`${endpoint}/user-review`, { method: "POST", headers, body: JSON.stringify({ resultId: first.id, accept, review: accept ? "人验收" : "人退回" }) });
  const responses = await Promise.all([sendReview(true), sendReview(false)]);
  expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
  const result = service.orchestration.results(root.id).at(-1);
  expect(result?.userReview).toMatchObject({ state: result?.state, review: result?.state === "accepted" ? "人验收" : "人退回" });
  const current = await fetch(`${endpoint}/summary`, { headers });
  expect(await current.json()).toMatchObject({ pendingUserReviewResultId: null });
});

it("adds bounded progress changes only to the person's current lead session and checkpoints successful sends", async () => {
  const { task: child } = await service.tasks.createTask({ title: "检查界面", workspaceId: root.workspaceId, topicId: root.topicId, managerTaskId: root.id });
  await service.tasks.createTask({ title: "同专题无关任务", workspaceId: root.workspaceId, topicId: root.topicId });
  const send = vi.spyOn(service.sessions.runtime, "sendMessage").mockRejectedValueOnce(new Error("模拟失败")).mockResolvedValue({ mode: "start" });
  const ask = () => service.sessions.sendMessage(session.id, "现在怎么样？", [], [], { fromPerson: true });
  await expect(ask()).rejects.toThrow("模拟失败");
  await ask();
  expect(send.mock.calls[1]![1]).toContain("检查界面");
  expect(send.mock.calls[1]![1]).not.toContain("同专题无关任务");
  await ask();
  expect(send.mock.calls[2]![1]).not.toContain("下辖进度");
  const worker = await service.tasks.addSession(child.id, { profileId: "test" });
  expect(service.orchestration.leadDigest(worker)).toBeUndefined();
  service.collab.requestDecisionFromSession(worker.id, "由谁处理？", []);
  await service.sessions.sendMessage(session.id, "后台消息");
  expect(send.mock.calls.at(-1)![1]).not.toContain("下辖进度");
  await ask();
  expect(send.mock.calls.at(-1)![1]).toContain("待决策");
});

it("routes the same business decision to its live owner and rejects a stale human click", async () => {
  const { task: child } = await service.tasks.createTask({ title: "下辖执行", workspaceId: root.workspaceId, topicId: root.topicId, managerTaskId: root.id });
  const worker = await service.tasks.addSession(child.id, { profileId: "test" });
  service.sessions.inbox.pause(worker.id);
  const childQuestion = service.collab.requestDecisionFromSession(worker.id, "由谁处理技术问题？", []);
  const mainQuestion = service.collab.requestDecisionFromSession(session.id, "最终目标怎么改？", []);
  http = await startHostServer({ service, token: "test-person-token", port: 0 });
  const headers = { authorization: "Bearer test-person-token", "content-type": "application/json" };
  const answer = (id: string, text: string) => fetch(`${http!.url}/api/decisions/${id}/answer`, { method: "POST", headers, body: JSON.stringify({ answer: text }) });
  expect((await answer(childQuestion.id, "用户抢答")).status).toBe(409);
  expect(service.orchestration.answerDecision(session.id, childQuestion.id, "直属主控回答")).toMatchObject({ state: "answered" });
  expect((await answer(childQuestion.id, "重复回答")).status).toBe(409);
  expect((await answer(mainQuestion.id, "最终目标由用户确认")).status).toBe(200);
  expect((await answer(mainQuestion.id, "旧卡第二次确认")).status).toBe(409);
  expect(store.getDecision(mainQuestion.id)).toMatchObject({ state: "answered", answer: "最终目标由用户确认" });
});
