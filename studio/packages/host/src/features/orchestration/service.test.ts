import { mkdirSync, mkdtempSync, unlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BotLeadTerm, ModelProfile, Task } from "@amo-studio/protocol";
import { managementRoot } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { amoToolsFor } from "../../mcp/tools.js";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { bindLeadFixture } from "../botleads/lead.test-support.js";
import { roleCard } from "../guide/role.js";
import { guideText, WORKFLOW_READING_GUIDE } from "../guide/guide.js";
import { queueMessagePurpose } from "../../runtime/message-purpose.js";
import { saveAssignment } from "../../store/task-dispatch-route.js";
import { saveTaskExecutor } from "../botdata/data.js";
import { setTaskExecutionPermission } from "../../store/task-execution-permission.js";
import { setTaskOwnership } from "../../store/task-ownership.js";
import { DELIVERY_MODE_PREFIX, GROUP_COLLABORATION_PREFIX } from "../../store/kv-keys.js";
import { requiredDeliveryTools } from "../../runtime/delivery-tools.js";
import { originalDeliveryReply } from "./delivery-body.js";
import { resultHeader } from "./service.js";

const profiles: ModelProfile[] = [{ id: "test", label: "测试", runtime: "codex", provider: null, model: "test-model" }];
let folder: string, store: Store, servers: FakeServers, service: HostService, workspaceId: string, topicId: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "amo-studio-test-workflow-"));
  store = new Store(join(folder, "studio.db"));
  servers = new FakeServers(profiles);
  service = new HostService(store, new CodexRuntime({ store, servers, profiles }), profiles, { commonDir: join(folder, "common") });
  workspaceId = store.addWorkspace({ name: "游戏", path: folder }).id;
  topicId = service.topics.createTopic({ title: "一天做游戏" }).id;
});
afterEach(async () => { vi.restoreAllMocks(); await servers.close(); store.close(); removeTempDir(folder); });
const task = (title: string, lead = false, managerTaskId: string | null = null) => store.createTask({ title, lead, managerTaskId, workspaceId, topicId });
const session = (owner: Task) => bindLeadFixture(service, store.createSession({ taskId: owner.id, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "test", workspaceId, title: owner.title, status: "idle", writer: "workbench", runtimeRef: null }));
const delivery = () => vi.spyOn(service.sessions.inbox, "put").mockResolvedValue({ delivered: true, waiting: 0 });

const termFor = (owner: Task, sessionId: string, botId: string, generation = 1, runState: BotLeadTerm["runState"] = "idle"): BotLeadTerm => ({
  termId: `test-term-${owner.id}-${generation}`, taskId: owner.id, botId, name: botId, sessionId, generation, state: "active", runState, source: { kind: "manual" }, handoff: "", startedAt: new Date().toISOString(), endedAt: null,
  snapshot: { name: botId, avatar: null, purpose: "管理交付", profileId: "test", skills: [], runtime: "codex", options: { permission: "read-only" } },
});

function setTerms(terms: Map<string, BotLeadTerm>): void {
  service.orchestration.currentTerm = (id) => terms.get(id) ?? null;
  service.orchestration.assertManagementSession = (sessionId, expected) => {
    const owner = store.getSession(sessionId)?.taskId;
    const term = owner ? terms.get(owner) : undefined;
    if (!term || term.sessionId !== sessionId || expected?.termId !== term.termId || expected.generation !== term.generation || term.runState === "paused") throw new Error("任期已经变更");
    return term;
  };
}

const summaryInputs = { waitingFor: () => [], waitingForWorktree: () => [] };

describe("lead workflow hot path", () => {
  it("recovers only the visible answer before the matching submission in its original turn", () => {
    const root = task("目录说明", true), owner = session(root), at = new Date().toISOString();
    const base = { sessionId: owner.id, createdAt: at };
    const report = (n: number) => ({ ...base, id: "r" + n, updatedAt: at, taskId: root.id, managerTaskId: null,
      state: "delivered" as const, summary: "说明", verification: "已核对", submissionBasis: { source: "agent" as const, workspaceId,
        topicId, turnItemId: "t" + n, scope: "fixture" } });
    for (const n of [1, 2]) {
      store.appendItem({ ...base, id: "t" + n, type: "turn", state: "completed", startedAt: at, endedAt: at, turnId: "turn" + n });
      store.appendItem({ ...base, id: "progress" + n, type: "agent", streaming: false, markdown: "正在核对" });
      store.appendItem({ ...base, id: "text" + n, type: "agent", streaming: false, markdown: "## 目录说明 第 " + n + " 版" });
      store.appendItem({ ...base, id: "submit" + n, type: "tool", name: "amo.task_submit_result", summary: "交付", status: "completed", detail: JSON.stringify(report(n)) });
      store.appendItem({ ...base, id: "receipt" + n, type: "agent", streaming: false, markdown: "提交成功" });
    }
    expect(originalDeliveryReply(store, report(1))).toBe("## 目录说明 第 1 版");
    expect(originalDeliveryReply(store, report(2))).toBe("## 目录说明 第 2 版");
    expect(originalDeliveryReply(store, { ...report(1), id: "r2" })).toBeUndefined();
    expect(originalDeliveryReply(store, { ...report(1), taskId: "other" })).toBeUndefined();
    expect(originalDeliveryReply(store, { ...report(1), deliveryBody: "明确正文" })).toBeUndefined();
    expect(originalDeliveryReply(store, { ...report(1), submissionBasis: undefined })).toBeUndefined();
  });

  it("keeps a written delivery in its version and excludes the full body from list headers", () => {
    delivery();
    const root = task("审查", true), child = task("说明", false, root.id), worker = session(child);
    session(root);
    const api = service.orchestration;
    const deliver = (deliveryBody: string) => api.submit(worker.id, "简述", "已核对", { deliveryBody,
      acceptanceChecks: [{ criterion: "目录", status: "verified", detail: "已逐一核对" }] });
    expect(() => deliver("   ")).toThrow("交付正文");
    const markdown = "## 目录\n\n" + "实际内容".repeat(6000);
    const result = deliver(markdown);
    expect(api.workflow(root.id).results.find(row => row.id === result.id)?.deliveryBody).toBe(markdown);
    expect(resultHeader(result)).not.toHaveProperty("deliveryBody");
    expect(deliver(markdown).id).toBe(result.id);
    expect(() => deliver("另一版正文")).toThrow("已提交");
  });
  it("reads a new delivery by check, requires continuous pages and does not accept a preview", async () => {
    delivery();
    const root = task("总主控", true), manager = session(root), child = task("执行", false, root.id), worker = session(child);
    const api = service.orchestration;
    const checks = [
      { criterion: "保留配置", status: "verified" as const, detail: "短证据" },
      { criterion: "打开首页", status: "verified" as const, detail: "实测".repeat(1800) + "末项" },
    ];
    const result = api.submit(worker.id, "完成", "演示".repeat(200), { acceptanceChecks: checks });
    const tools = amoToolsFor(service, { sessionId: manager.id });
    const read = tools.find(t => t.name === "task_read_result")!;
    const accept = () => tools.find(t => t.name === "task_review_result")!.run({ resultId: result.id, accept: true, review: "已核实" });
    const page = async (args: object) => {
      const reply = await read.run({ resultId: result.id, ...args });
      expect(reply.isError, reply.content[0]!.text).not.toBe(true);
      return JSON.parse(reply.content[0]!.text);
    };
    const first = await page({});
    expect(first).toMatchObject({ latest: true, section: "brief", missing: ["verification", "check:2"] });
    expect(first.text).not.toContain("末项");
    expect(JSON.parse(first.text).acceptanceChecks).toMatchObject([{ checkIndex: 1, detail: "短证据" }, { checkIndex: 2, status: "verified" }]);
    expect((await accept()).isError).toBe(true);
    expect((await page({})).reused).toBe(true);
    expect((await page({ refresh: true })).text).toBe(first.text);
    const one = { section: "check", checkIndex: 2 };
    for (const args of [{ ...one, checkIndex: 0 }, { ...one, checkIndex: 3 }, { ...one, checkIndex: 1.5 },
      { taskId: child.id, section: "check", checkIndex: 2, resultId: "latest" }, { section: "full", checkIndex: 1 }]) {
      expect((await read.run({ resultId: result.id, ...args })).isError).toBe(true);
    }
    await page({ section: "verification" });
    expect((await page({ section: "verification" })).reused).toBe(true);
    const head = await page({ ...one, limit: 100 });
    expect((await page({ ...one, offset: 3000 })).missing).toEqual(["check:2"]);
    const refusal = await accept();
    expect(refusal.isError).toBe(true);
    expect(refusal.content[0]!.text).toContain(`task_read_result(${JSON.stringify({ resultId: result.id, ...one, offset: head.nextOffset })})`);
    const rest = await page({ ...one, offset: head.nextOffset, limit: 10000 });
    expect(rest.missing).toEqual([]);
    expect(JSON.parse(head.text + rest.text)).toEqual(checks[1]);
    expect((await page(one)).reused).toBe(true);
    expect((await page({ ...one, limit: 30000 })).reused).toBe(true);
    expect(JSON.parse((await page({ ...one, limit: 30000, refresh: true })).text)).toEqual(checks[1]);
    expect((await accept()).isError).not.toBe(true);
    expect((await accept()).isError).not.toBe(true);
    const accepted = await page({ section: "evidence" });
    expect(accepted).toMatchObject({ section: "brief", acceptedCurrent: true });
    expect(JSON.parse(accepted.text)).toMatchObject({ state: "accepted", review: "已核实", counts: { verified: 2 } });
    expect(accepted.text).not.toContain("短证据");
    expect(JSON.parse((await page({ section: "evidence", refresh: true })).text).acceptanceChecks).toEqual(checks);
  });

  it("keeps the rejection prominent even when individual checks passed, and leaves failures and missing proof visible", async () => {
    delivery();
    const manager = session(task("主控", true)), child = task("检查", false, manager.taskId), worker = session(child);
    const report = service.orchestration.submit(worker.id, "已检查", "复核记录".repeat(600), {
      acceptanceChecks: [{ criterion: "条件一", status: "verified", detail: "冗长材料".repeat(900) }],
    });
    const tools = amoToolsFor(service, { sessionId: manager.id });
    const read = tools.find(t => t.name === "task_read_result")!;
    const review = tools.find(t => t.name === "task_review_result")!;
    expect((await review.run({ resultId: report.id, accept: false, review: "缺少第二种输入，请复验。" })).isError).not.toBe(true);
    const first = JSON.parse((await read.run({ resultId: report.id, section: "evidence", limit: 30000 })).content[0]!.text);
    expect(JSON.parse(first.text)).toMatchObject({ state: "returned", review: "缺少第二种输入，请复验。", counts: { verified: 1 } });
    expect(first.text).not.toContain("冗长材料");
    expect(JSON.parse((await read.run({ resultId: report.id, section: "evidence", limit: 30000 })).content[0]!.text)).toMatchObject({ reused: true, section: "brief" });
    const next = service.orchestration.submit(worker.id, "待核对", "真实设备没有运行", { acceptanceChecks: [
      { criterion: "启动", status: "failed", detail: "启动失败" }, { criterion: "显示", status: "unverified", detail: "待实机验证" },
      { criterion: "手动", status: "needs-human", detail: "打开设置核对账号" },
    ] });
    const second = JSON.parse((await read.run({ resultId: next.id })).content[0]!.text);
    expect(JSON.parse(second.text)).toMatchObject({ state: "submitted", counts: { failed: 1, unverified: 1, "needs-human": 1 } });
    expect((await review.run({ resultId: next.id, accept: true, review: "错误放行" })).isError).toBe(true);
    expect(service.orchestration.results(child.id).at(-1)?.state).toBe("submitted");
  });

  it("pins evidence to the actual reader and version and invalidates it across model, context and evidence changes", async () => {
    delivery();
    const root = task("主控", true), manager = session(root), child = task("执行", false, root.id), worker = session(child);
    const report = service.orchestration.submit(worker.id, "核对", "验证".repeat(3500), {
      acceptanceChecks: [{ criterion: "核对", status: "verified", detail: "实际结果".repeat(140) }],
    });
    const read = (sessionId: string) => service.orchestration.readForModel(child.id, report.id, { sessionId, section: "evidence" });
    const review = amoToolsFor(service, { sessionId: manager.id }).find(t => t.name === "task_review_result")!;
    const accept = () => review.run({ resultId: report.id, accept: true, review: "已核实" });
    read(worker.id);
    expect((await accept()).isError).toBe(true);
    const partial = service.orchestration.readForModel(child.id, report.id, { sessionId: manager.id, section: "evidence", limit: 2000 });
    expect(partial.nextOffset).toBe(2000);
    expect((await accept()).content[0]?.text).toContain('"section":"evidence","offset":2000');
    expect(service.orchestration.readForModel(child.id, report.id, { sessionId: manager.id, section: "evidence", offset: partial.nextOffset! }).missing).toEqual([]);
    expect(read(manager.id).reused).toBe(true);
    store.setKv("orchestration.evidenceReads:" + manager.id, "invalid");
    expect((await accept()).isError).toBe(true);
    expect(read(manager.id).reused).toBeUndefined();
    store.appendItem({ id: "compact-receipts", type: "compaction", sessionId: manager.id, state: "completed", createdAt: new Date().toISOString() });
    expect((await accept()).isError).toBe(true);
    expect(read(manager.id).reused).toBeUndefined();
    store.updateSession(manager.id, { options: { ...manager.options, model: "another" } });
    expect((await accept()).isError).toBe(true);
    expect(read(manager.id).missing).toEqual([]);
    const updated = { ...report, verification: "同一编号下证据发生变化" };
    store.setKv("task-results:" + child.id, JSON.stringify([updated]));
    expect((await accept()).isError).toBe(true);
    expect(read(manager.id).text).toContain(updated.verification);
    expect((await accept()).isError).not.toBe(true);
  });

  it("rechecks the receiving context inside the acceptance transaction after asynchronous preparation", async () => {
    delivery();
    const manager = session(task("主控", true)), child = task("执行", false, manager.taskId), worker = session(child);
    const api = service.orchestration;
    const result = api.submit(worker.id, "完成", "核对通过", { acceptanceChecks: [{ criterion: "入口", status: "verified", detail: "实测通过" }] });
    const read = () => api.readForModel(child.id, result.id, { sessionId: manager.id });
    const review = amoToolsFor(service, { sessionId: manager.id }).find(t => t.name === "task_review_result")!;
    const accept = () => review.run({ resultId: result.id, accept: true, review: "验收通过" });
    expect(read().missing).toEqual([]);
    const prepare = api.prepareAcceptance;
    api.prepareAcceptance = async () => {
      store.appendItem({ id: "compact-during-review", type: "compaction", sessionId: manager.id, state: "completed", createdAt: new Date().toISOString() });
      return new Map();
    };
    expect((await accept()).content[0]?.text).toContain("尚未读齐");
    expect(api.results(child.id).at(-1)?.state).toBe("submitted");
    api.prepareAcceptance = prepare;
    expect(read().reused).toBeUndefined();
    expect((await accept()).isError).not.toBe(true);
  });

  it("keeps result edits and nested evidence isolated from the next read", () => {
    const child = task("检查", false, task("主控", true).id);
    const record = { id: "proof", taskId: child.id, state: "submitted", acceptanceChecks: [{ criterion: "检查入口", status: "failed", detail: "未通过" }] };
    store.setKv("task-results:" + child.id, JSON.stringify([record]));
    const first = service.orchestration.results(child.id);
    first[0]!.state = "accepted";
    first[0]!.acceptanceChecks![0]!.status = "verified";
    first.pop();
    expect(service.orchestration.results(child.id)).toEqual([record]);
  });

  it("validates a live notice through its parent chain without scanning unrelated tasks and detects a transfer", () => {
    const top = task("总主控", true), lead = task("中控", true, top.id), child = task("执行", false, lead.id);
    const manager = store.createSession({ taskId: lead.id, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "test",
      workspaceId, title: "中控", status: "idle", writer: "workbench", runtimeRef: null });
    const notice = { id: "notice", sourceTaskId: child.id, targetTaskId: lead.id, rootTaskId: top.id,
      targetSessionId: manager.id, direction: "up", text: "复核" };
    store.setKv("orchestration.outbox", JSON.stringify([notice]));
    const all = vi.spyOn(store, "listTasks");
    const validate = () => service.orchestration.validateMessage({ id: notice.id, sessionId: notice.targetSessionId });
    expect(validate).not.toThrow();
    expect(all).not.toHaveBeenCalled();
    store.updateTask(lead.id, { managerTaskId: null });
    expect(validate).toThrow(/归属/);
    store.updateTask(lead.id, { managerTaskId: top.id });
    store.updateTask(top.id, { managerTaskId: lead.id });
    expect(validate).toThrow(/归属/);
  });

  it("resolves a result-only MCP read for a pinned prerequisite, without broadening an explicit task", async () => {
    delivery();
    const root = task("主控", true), first = task("前置", false, root.id), second = task("检查", false, root.id);
    const worker = session(first), checker = session(second);
    const result = service.orchestration.submit(worker.id, "完成", "证据", { acceptanceChecks: [{ criterion: "完成", status: "verified", detail: "实测" }] });
    const read = amoToolsFor(service, { sessionId: checker.id }).find(t => t.name === "task_read_result")!;
    expect((await read.run({ resultId: result.id })).isError).toBe(true);
    service.orchestration.review(session(root).id, result.id, true, "通过");
    service.sharedContext.setPrerequisites(second.id, [result.id]);
    expect(JSON.parse((await read.run({ resultId: result.id })).content[0]!.text).result.taskId).toBe(first.id);
    expect(JSON.parse((await read.run({ taskId: first.id })).content[0]!.text).result.id).toBe(result.id);
    expect((await read.run({ taskId: second.id, resultId: result.id })).isError).toBe(true);
    expect((await read.run({ resultId: "latest" })).isError).toBe(true);
    expect((await read.run({})).isError).toBe(true);
    store.updateTask(second.id, { managerTaskId: null, topicId: null });
    expect((await read.run({ resultId: result.id })).isError).toBe(true);
  });

  it("reads the full evidence without paging through path lists and leaves the original accessible", async () => {
    const send = delivery();
    const root = task("主控", true), manager = session(root), child = task("执行", false, root.id), worker = session(child);
    const changedPaths = Array.from({ length: 700 }, (_, i) => `Assets/Folder/VeryLongFileName${i}.cs`);
    const verification = "逐项核对".repeat(2300) + "验证结尾";
    const checks = Array.from({ length: 10 }, (_, i) => ({ criterion: "条件" + i, status: "verified" as const, detail: "实测".repeat(410) + i }));
    service.orchestration.verifyWorktrees = () => [{ taskId: child.id, sessionId: worker.id, cwd: folder, baseCommit: "base", headCommit: "head", changeDigest: "v1", changedPaths }];
    const result = service.orchestration.submit(worker.id, "已完成", verification, { acceptanceChecks: checks });
    const read = amoToolsFor(service, { sessionId: manager.id }).find(t => t.name === "task_read_result")!;
    const args = { taskId: child.id, resultId: result.id };
    const evidence = JSON.parse((await read.run({ ...args, section: "evidence" })).content[0]!.text);
    expect(evidence).toMatchObject({ latest: true, acceptedCurrent: false, nextOffset: null });
    expect(JSON.parse(evidence.text)).toMatchObject({ summary: result.summary, verification, acceptanceChecks: checks,
      worktrees: [{ changeDigest: "v1", changedCount: 700, baseCommit: "base", headCommit: "head" }] });
    expect(evidence.text).not.toContain("VeryLongFileName");
    const trees = JSON.parse((await read.run({ ...args, section: "worktrees", limit: 30000 })).content[0]!.text);
    expect(JSON.parse(trees.text)[0].changedPaths).toEqual(changedPaths);
    const page = JSON.parse((await read.run({ ...args, section: "evidence", limit: 260 })).content[0]!.text);
    expect(page.nextOffset).toBe(260);
    expect(send.mock.calls[0]?.[1]).toContain('section:"brief"');
  });

  it("returns live outstanding work with a review receipt and only invites a summary after the last acceptance", async () => {
    delivery();
    const root = task("主控", true), manager = session(root);
    const a = task("执行一", false, root.id), b = task("执行二", false, root.id);
    const submit = (owner: Task) => service.orchestration.submit(session(owner).id, "完成", "证据", {
      acceptanceChecks: [{ criterion: "完成", status: "verified", detail: "已验证" }],
    });
    const r1 = submit(a), r2 = submit(b);
    const review = amoToolsFor(service, { sessionId: manager.id }).find(t => t.name === "task_review_result")!;
    const read = amoToolsFor(service, { sessionId: manager.id }).find(t => t.name === "task_read_result")!;
    await Promise.all([r1, r2].map(r => read.run({ resultId: r.id })));
    const accept = async (resultId: string) => JSON.parse((await review.run({ resultId, accept: true, review: "核对通过" })).content[0]!.text);
    expect(await accept(r1.id)).toMatchObject({ id: r1.id, state: "accepted", followUp: { readyForSummary: false,
      pending: [{ taskId: b.id, resultId: r2.id, state: "submitted" }] } });
    expect(await accept(r2.id)).toMatchObject({ id: r2.id, followUp: { readyForSummary: true, pending: [] } });
    expect(service.orchestration.results(root.id)).toHaveLength(0);
    const filed = service.orchestration.submit(manager.id, "总交付", "通过", { acceptanceChecks: [{ criterion: "全部完成", status: "verified", detail: "复核完成" }] });
    expect(await accept(r2.id)).toMatchObject({ followUp: { readyForSummary: false, submittedResultId: filed.id } });
    service.tasks.updateTask(a.id, { column: "doing" });
    expect(await accept(r2.id)).toMatchObject({ followUp: { readyForSummary: false, pending: [{ taskId: a.id }] } });
  });

  it("skips terminal transport rows in pending and summary, and reloads deliveries only after a real change", () => {
    const api = service.orchestration;
    const root = task("主控", true), child = task("执行", false, root.id);
    const key = "task-results:" + child.id, at = new Date().toISOString();
    const result = { taskId: child.id, id: "result-1", state: "submitted", summary: "初版", verification: "核对", createdAt: at, updatedAt: at, managerTaskId: root.id };
    store.setKv(key, JSON.stringify([result]));
    store.setKv("orchestration.outbox", JSON.stringify(Array.from({ length: 60 }, (_, i) => ({
      id: "archived-" + i, sourceTaskId: child.id, targetTaskId: root.id, direction: "up", text: "历史",
      ...(i % 2 ? { retiredAt: at, sent: true } : { expiredAt: at }),
    }))));
    const reads = vi.spyOn(store, "getKv"), messages = vi.spyOn(store, "getItem");
    expect(api.pendingForAgent(root.id).results[0]?.preview).toBe("初版");
    expect(api.workflowSummary(root.id, {}).deliveryNotices).toEqual([]);
    expect(api.readResult(child.id, result.id).latest).toBe(true);
    expect(messages.mock.calls.filter(([id]) => id.startsWith("archived-"))).toHaveLength(0);
    expect(reads.mock.calls.filter(([name]) => name === key)).toHaveLength(1);
    expect(api.workflow(root.id).deliveryNotices).toHaveLength(60);
    expect(() => store.transaction(() => {
      store.setKv(key, JSON.stringify([{ ...result, summary: "撤回" }]));
      expect(api.results(child.id)[0]?.summary).toBe("撤回");
      throw new Error("rollback");
    })).toThrow("rollback");
    expect(api.results(child.id)[0]?.summary).toBe("初版");
    store.setKv(key, JSON.stringify([{ ...result, summary: "重交", id: "result-2" }]));
    expect(api.pendingForAgent(root.id).results[0]?.preview).toBe("重交");
    store.deleteKv(key);
    expect(api.results(child.id)).toEqual([]);
  });
});

describe("test fixture evidence", () => {
  const check = { criterion: "奖励跟随输入变化", status: "verified" as const, detail: "复用同一个格子" };
  const evidence = { isolation: "只向测试实例注入内存数据", diffReview: "核对新增夹具和正式展示差异，无临时覆盖" };
  const first = { input: "金币 10", expected: "金币图标 ×10", display: "金币图标 ×10" };
  const second = { input: "体力 2", expected: "体力图标 ×2", display: "体力图标 ×2" };
  const binding = (samples: typeof first[]) => ({ ...evidence, binding: { entry: "PassView.ShowRewards", samples } });

  it("retains the original scoped delivery when an upgrade adds diagnostic file hashes on retry", () => {
    delivery();
    const lead = task("主控", true), child = task("复核", false, lead.id), worker = session(child);
    const api = service.orchestration;
    const pinned = { version: "head/verified", changedPaths: ["scope.ts"] };
    api.currentTestSnapshot = () => pinned;
    const send = () => api.submit(worker.id, "完成", "已查", { testScope: "isolated", acceptanceChecks: [{ ...check, testEvidence: evidence }] });
    const receipt = send();
    api.currentTestSnapshot = () => ({ ...pinned, fileDigests: ["diagnostic"] });
    expect(send().id).toBe(receipt.id);
    expect(api.results(child.id)).toHaveLength(1);
  });

  it("compares a returned delivery against the assigned checkout, even when the same filenames change again", async () => {
    delivery();
    const git = (...args: string[]) => execFileSync("git", args, { cwd: folder, windowsHide: true, encoding: "utf8" }).trim();
    git("init", "-q");
    writeFileSync(join(folder, ".gitignore"), "*\n!panel.txt\n!other.txt\n!standby.txt\n!.gitignore\n");
    writeFileSync(join(folder, "panel.txt"), "original\n");
    writeFileSync(join(folder, "standby.txt"), "stable\n");
    git("add", ".gitignore", "panel.txt", "standby.txt");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture");
    const lead = task("主控", true), manager = session(lead), child = task("复核", false, lead.id), worker = session(child);
    const other = task("旁支", false, lead.id);
    const tool = (sessionId: string) => amoToolsFor(service, { sessionId }).find(t => t.name === "git_history")!;
    const read = tool(worker.id), managerRead = tool(manager.id);
    const status = async () => {
      const reply = await read.run({ operation: "status" });
      expect(reply.isError, reply.content[0]?.text).not.toBe(true);
      return JSON.parse(reply.content[0]!.text);
    };
    writeFileSync(join(folder, "panel.txt"), "first\n");
    writeFileSync(join(folder, "standby.txt"), "temporary\n");
    const initial = await status();
    expect(initial).toMatchObject({ commit: git("rev-parse", "HEAD"), changedCount: 2 });
    expect((await read.run({ operation: "status", path: ".." })).isError).toBe(true);
    expect((await read.run({ operation: "status", compareTaskId: other.id })).isError).toBe(true);
    const api = service.orchestration;
    const submit = (testVersion: string) => api.submit(worker.id, "核对", "实测", { testScope: "dynamic-ui", testVersion,
      acceptanceChecks: [{ ...check, testEvidence: binding([first, second]) }] });
    const prior = submit(initial.version);
    expect(prior.acceptanceChecks?.[0]?.testEvidence?.source?.fileDigests).toHaveLength(2);
    expect(api.readResult(child.id, prior.id, 0, "evidence").text).not.toContain("fileDigests");
    expect(api.readResult(child.id, prior.id, 0, "full").text).toContain("fileDigests");
    expect(await status()).toMatchObject({ resultId: prior.id, sameVersion: true, changes: [] });
    writeFileSync(join(folder, "panel.txt"), "continued\n");
    writeFileSync(join(folder, "standby.txt"), "stable\n");
    writeFileSync(join(folder, "other.txt"), "untracked\n");
    const updated = await status();
    expect(updated).toMatchObject({ resultId: prior.id, sameVersion: false, sameCommit: true, changedCount: 2 });
    expect(updated.changes).toEqual(expect.arrayContaining([{ path: "panel.txt", change: "content-changed" },
      { path: "standby.txt", change: "left-diff" }, { path: "other.txt", change: "entered-diff" }]));
    const compared = await managerRead.run({ operation: "status", compareTaskId: child.id });
    expect(compared.isError, compared.content[0]?.text).not.toBe(true);
    expect(JSON.parse(compared.content[0]!.text)).toEqual(updated);
    expect(() => api.review(manager.id, prior.id, true, "审核")).toThrow(/git_history/);
    api.review(manager.id, prior.id, false, "补验");
    expect(() => submit(initial.version)).toThrow(/未生成新交付/);
    expect(api.results(child.id)).toHaveLength(1);
    const next = submit(updated.version);
    expect(api.review(manager.id, next.id, true, "增量核对")).toMatchObject({ state: "accepted" });
  }, 30_000);

  it.each([true, false])("compares only the same task inputs in a checkout before final review (same=%s)", same => {
    delivery();
    const lead = task("主控", true), manager = session(lead), a = task("实现", false, lead.id), b = task("复核", false, lead.id);
    const api = service.orchestration;
    let version = "head/one";
    const git = (...args: string[]) => execFileSync("git", args, { cwd: folder, windowsHide: true });
    git("init", "-q");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "fixture");
    setTaskOwnership(store, a.id, { ownedPaths: ["Panel.cs"] });
    setTaskOwnership(store, b.id, { ownedPaths: [same ? "Panel.cs" : "Sound.cs"] });
    const accept = (owner: Task) => {
      writeFileSync(join(folder, owner === a || same ? "Panel.cs" : "Sound.cs"), version);
      const r = api.submit(session(owner).id, "核对", "复核", { testScope: "isolated", acceptanceChecks: [{ ...check, testEvidence: evidence }] });
      return api.review(manager.id, r.id, true, "已查");
    };
    const firstResult = accept(a);
    version = "head/two";
    const secondResult = accept(b);
    const scan = vi.fn();
    api.currentTestVersion = scan;
    api.currentTestSnapshot = scan;
    const receipt = api.reviewReceipt(secondResult);
    expect(receipt).toMatchObject({ followUp: { readyForSummary: !same } });
    if (same) {
      expect(receipt).toMatchObject({ followUp: { blocker: expect.stringContaining("实测版本不一致") } });
      expect(JSON.stringify(receipt)).toContain(firstResult.id);
      expect(() => api.submit(manager.id, "汇总", "核对", { acceptanceChecks: [check] })).toThrow(/Panel.cs.*实测版本/);
      expect(api.results(lead.id)).toHaveLength(0);
      for (const child of [a, b]) expect(api.results(child.id).at(-1)?.state).toBe("accepted");
    } else expect(api.submit(manager.id, "汇总", "核对", { acceptanceChecks: [check] }).includedResultIds).toEqual([firstResult.id, secondResult.id].sort());
    expect(scan).not.toHaveBeenCalled();
  }, 30_000);

  it.each([false, true])("lets the person accept a local summary despite older whole-checkout evidence (managed=%s)", async managed => {
    delivery();
    const lead = task("主控", true), manager = session(lead), child = task("显示", false, lead.id), worker = session(child);
    const api = service.orchestration;
    let version = "head/first";
    const cwd = managed ? join(folder, "assigned") : folder;
    if (managed) api.verifyWorktrees = current => current.id === child.id ? [{ taskId: current.id, sessionId: worker.id, cwd, baseCommit: "head" }] : undefined;
    api.currentTestSnapshot = path => { expect(path).toBe(cwd); return { version, changedPaths: ["Panel.cs"] }; };
    api.currentTestVersion = path => { expect(path).toBe(cwd); return version; };
    const result = api.submit(worker.id, "已实测", "检查", { testScope: "dynamic-ui", acceptanceChecks: [{ ...check, testEvidence: binding([first, second]) }] });
    expect(result.acceptanceChecks?.[0]?.testEvidence?.source).toEqual({ version, changedCount: 1, changedPaths: ["Panel.cs"] });
    expect(api.readResult(child.id, result.id, 0, "summary").result.testSource).toEqual({ version, changedCount: 1 });
    expect(api.review(manager.id, result.id, true, "通过").state).toBe("accepted");
    const root = api.submit(manager.id, "汇总", "逐项核对", { acceptanceChecks: [check] });
    version = "head/sibling-edit";
    api.prepareTestSnapshot = vi.fn(async () => { throw new Error("no workspace scan for a user review"); });
    await expect(api.reviewByUserAsync(lead.id, root.id, true, "通过")).resolves.toMatchObject({ id: root.id, state: "accepted", reviewedBy: "user" });
    expect(api.prepareTestSnapshot).not.toHaveBeenCalled();
  });

  it("accepts the exact personal delivery despite workspace drift while refusing a superseded result and a changed run receipt", async () => {
    delivery();
    const api = service.orchestration, card = task("离线计算器"), worker = session(card);
    store.setKv(DELIVERY_MODE_PREFIX + card.id, "personal:strict");
    api.currentTestSnapshot = () => ({ version: "head/first", changedPaths: ["calculator.html", "other.ts"] });
    const submit = () => api.submit(worker.id, "计算器", "自测", { testScope: "isolated", acceptanceChecks: [{ ...check, testEvidence: evidence }] });
    const first = submit();
    api.reviewByUser(card.id, first.id, false, "增加平方根");
    const second = submit();
    api.currentTestVersion = vi.fn(() => "head/other");
    api.prepareTestSnapshot = vi.fn(async () => { throw new Error("unrelated scan"); });
    await expect(api.reviewByUserAsync(card.id, first.id, true, "同意")).rejects.toThrow(/最新/);
    await expect(api.reviewByUserAsync(card.id, second.id, true, "同意")).resolves.toMatchObject({ state: "accepted", reviewedBy: "user", id: second.id });
    expect(store.getTask(card.id)?.column).toBe("done");
    expect(api.prepareTestSnapshot).not.toHaveBeenCalled();
    expect(api.currentTestVersion).not.toHaveBeenCalled();
    const build = task("构建"), builder = session(build);
    store.setKv(DELIVERY_MODE_PREFIX + build.id, "personal:strict");
    api.checkResourceRun = () => ({ project: folder, version: "build/1", method: "build", entry: "ui", sampleVersion: "1", environment: "test" });
    const receipt = api.submit(builder.id, "构建", "核对", { acceptanceChecks: [{ ...check, testEvidence: {
      ...evidence, receipt: { provider: "build", runId: "91661e14-ca55-469d-bc20-1ca6a4396a3d" },
    } }] });
    expect(() => api.reviewByUser(build.id, receipt.id, true, "通过")).toThrow(/夹具已变化/);
  });

  it("rechecks only assigned, edited, linked and explicitly tested files during background AI review", async () => {
    delivery();
    const api = service.orchestration, lead = task("主控", true), manager = session(lead), child = task("交付", false, lead.id), worker = session(child);
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], { cwd: folder, windowsHide: true });
    const write = (file: string, text: string) => writeFileSync(join(folder, file), text);
    git("init", "-q");
    write(".gitignore", "studio.db*\ncommon/\nfixture.dat\n");
    mkdirSync(join(folder, "ui"));
    write("ui/view.ts", "initial");
    write("other.ts", "initial");
    git("add", ".gitignore", "ui/view.ts", "other.ts");
    git("commit", "-qm", "fixture");
    write("other.ts", "already dirty");
    write("fixture.dat", "test");
    write("ui/view.ts", "mine");
    write("index.html", "page");
    write("script.ts", "used");
    store.appendItem({ id: "edit-file", sessionId: worker.id, createdAt: new Date().toISOString(), type: "tool", name: "edit", kind: "edit", status: "completed", summary: "修改脚本",
      files: [{ path: join(folder, "script.ts"), change: "add", added: 1, removed: 0 }] });
    setTaskOwnership(store, child.id, { ownedPaths: ["ui"] });
    const result = await api.submitAsync(worker.id, "[入口](index.html)", "实测", { testScope: "isolated",
      acceptanceChecks: [{ ...check, testEvidence: { ...evidence, paths: ["fixture.dat"] } }] }, async () => undefined);
    expect(result.acceptanceChecks?.[0]?.testEvidence?.source?.scope?.map(file => file.path)).toEqual(["fixture.dat", "index.html", "script.ts", "ui"]);
    const accept = () => api.reviewAsync(manager.id, result.id, true, "通过");
    write("other.ts", "sibling commit");
    git("add", "other.ts");
    git("commit", "-qm", "other change");
    write("ui-sibling.txt", "unrelated");
    write("ui/extra.ts", "new");
    await expect(accept()).rejects.toThrow(/复测.*ui/);
    unlinkSync(join(folder, "ui/extra.ts"));
    write("fixture.dat", "new fixture");
    await expect(accept()).rejects.toThrow(/复测.*fixture.dat/);
    write("fixture.dat", "test");
    unlinkSync(join(folder, "index.html"));
    await expect(accept()).rejects.toThrow(/复测.*index.html/);
    write("index.html", "page");
    write("script.ts", "new");
    await expect(accept()).rejects.toThrow(/复测.*script.ts/);
    write("script.ts", "used");
    git("add", "ui/view.ts");
    await expect(accept()).rejects.toThrow(/复测.*ui/);
    git("restore", "--staged", "--", "ui/view.ts");
    await expect(accept()).resolves.toMatchObject({ state: "accepted", reviewedBy: "manager" });
  }, 30_000);

  it("pins the same checkout's accepted implementation for a read-only verifier", async () => {
    delivery();
    const api = service.orchestration, lead = task("主控", true), manager = session(lead);
    const build = task("实现", false, lead.id), verify = task("复核", false, lead.id);
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], { cwd: folder, windowsHide: true });
    git("init", "-q");
    git("commit", "--allow-empty", "-qm", "fixture");
    setTaskOwnership(store, build.id, { ownedPaths: ["panel.cs"] });
    writeFileSync(join(folder, "panel.cs"), "v1");
    const result = api.submit(session(build).id, "实现", "检查", { acceptanceChecks: [check] });
    api.review(manager.id, result.id, true, "通过");
    service.sharedContext.setPrerequisites(verify.id, [result.id]);
    const review = api.submit(session(verify).id, "复核", "检查", { testScope: "isolated", acceptanceChecks: [{ ...check, testEvidence: evidence }] });
    expect(review.acceptanceChecks?.[0]?.testEvidence?.source?.scope?.map(pin => pin.path)).toEqual(["panel.cs"]);
    writeFileSync(join(folder, "panel.cs"), "v2");
    expect(() => api.review(manager.id, review.id, true, "通过")).toThrow(/复测.*panel.cs/);
    writeFileSync(join(folder, "panel.cs"), "v1");
    writeFileSync(join(folder, "other.cs"), "unrelated");
    expect(api.review(manager.id, review.id, true, "核对通过").state).toBe("accepted");
  }, 30_000);

  it("blocks missing evidence, repeated inputs and a forced display, then delivers the two observations in place", async () => {
    delivery();
    const lead = task("主控", true), manager = session(lead);
    const child = task("奖励", false, lead.id), worker = session(child);
    setTaskOwnership(store, child.id, { testScope: "dynamic-ui" });
    const api = service.orchestration;
    const submit = (testEvidence?: typeof evidence | ReturnType<typeof binding>) => api.submit(worker.id, "已检查", "测试结果", { acceptanceChecks: [{ ...check, testEvidence }] });
    expect(() => submit()).toThrow(/testEvidence/);
    expect(() => submit(evidence)).toThrow(/binding/);
    expect(() => submit(binding([first]))).toThrow(/两组/);
    expect(() => submit(binding([first, { ...second, input: " 金币 10 " }]))).toThrow(/两组/);
    expect(() => submit(binding([first, { ...second, display: first.display }]))).toThrow(/显示未变化/);
    expect(() => submit(binding([first, { ...second, display: "金币图标 ×2" }]))).toThrow(/预期/);
    expect(() => api.submit(worker.id, "检查", "证据", { acceptanceChecks: [
      check, { ...check, criterion: "其他入口", status: "unverified", testEvidence: binding([]) },
    ] })).toThrow(/单独提供/);
    expect(() => api.submit(worker.id, "检查", "证据", { acceptanceChecks: [
      { ...check, detail: "样".repeat(4000), testEvidence: binding([first, second]) },
    ] })).toThrow(/4000/);
    expect(api.results(child.id)).toEqual([]);
    const entry = binding([first, second]);
    const tool = amoToolsFor(service, { sessionId: worker.id }).find(item => item.name === "task_submit_result")!;
    const response = await tool.run({ summary: "已检查", verification: "测试结果", acceptanceChecks: [{ ...check, testEvidence: entry }] });
    expect(response.isError, JSON.stringify(response.content)).toBeFalsy();
    const result = submit(entry);
    expect(JSON.parse(response.content[0]!.text).id).toBe(result.id);
    expect(submit(entry).id).toBe(result.id);
    expect(result.acceptanceChecks).toHaveLength(1);
    expect(result.acceptanceChecks![0]).toMatchObject({ criterion: check.criterion, status: "verified" });
    const text = api.readResult(child.id, result.id, 0, "acceptanceChecks").text;
    const saved = JSON.parse(text);
    expect(saved[0].testEvidence).toEqual(entry);
    for (const word of [evidence.isolation, evidence.diffReview, entry.binding.entry, first.input, first.display, second.input, second.display]) expect(saved[0].detail).toContain(word);
    expect(api.submit(worker.id, "已检查", "测试结果", { acceptanceChecks: saved }).id).toBe(result.id);
    expect(api.review(manager.id, result.id, true, "确认入口和两组结果").state).toBe("accepted");
  });

  it("keeps deferred shared acceptance unverified and allows reporting a real failure", () => {
    delivery();
    const lead = task("主控", true), manager = session(lead);
    const child = task("验证", false, lead.id), worker = session(child);
    setTaskOwnership(store, child.id, { testScope: "dynamic-ui" });
    const api = service.orchestration;
    const failed = api.submit(worker.id, "发现覆盖", "显示仍是金币", { acceptanceChecks: [
      { ...check, status: "failed", testEvidence: binding([first, { ...second, display: first.display }]) },
    ] });
    expect(() => api.review(manager.id, failed.id, true, "通过")).toThrow(/failed/);
    api.review(manager.id, failed.id, false, "修复覆盖");
    const waiting = api.submit(worker.id, "用例就绪", "等待正式验收", { acceptanceChecks: [
      { ...check, status: "unverified", detail: "等待候选实测", testEvidence: binding([]) },
    ] });
    expect(waiting.acceptanceChecks).toMatchObject([{ status: "unverified", detail: expect.stringContaining("等待候选实测") }]);
    expect(() => api.review(manager.id, waiting.id, true, "先通过")).toThrow(/尚未通过/);
  });

  it("requires isolation and diff review without imposing dynamic samples on static tests", () => {
    delivery();
    const lead = task("主控", true), child = task("固定图标", false, lead.id);
    session(lead);
    const worker = session(child);
    setTaskOwnership(store, child.id, { testScope: "isolated" });
    const submit = (testEvidence?: typeof evidence) => service.orchestration.submit(worker.id, "检查固定资源", "通过", {
      acceptanceChecks: [{ ...check, criterion: "固定图标", testEvidence }],
    });
    expect(() => submit()).toThrow(/diffReview/);
    expect(() => submit({ ...evidence, isolation: " " })).toThrow(/isolation/);
    expect(() => submit({ ...evidence, diffReview: " " })).toThrow(/diffReview/);
    expect(submit(evidence).acceptanceChecks![0]!.detail).toContain(evidence.diffReview);
  });
});

describe("managed execution with read-only assistants", () => {
  function setup() {
    const send = delivery();
    const lead = task("主控", true), card = task("制作", false, lead.id);
    const manager = session(lead), owner = session(card), other = session(card);
    setTaskExecutionPermission(store, card.id, "workspace-write");
    const old = amoToolsFor(service, { sessionId: other.id });
    store.setSessionStartedBy(other.id, owner.id);
    const peer = store.setSessionReportTo(other.id, owner.id);
    const submit = (id = owner.id) => service.orchestration.submit(id, "交付", "已核对", { acceptanceChecks: [{ criterion: "检查", status: "verified", detail: "通过" }] });
    function finish(turnId: string, held = false, at = new Date().toISOString()) {
      store.appendItem({ id: "turn-" + turnId, type: "turn", turnId, sessionId: peer.id, state: "completed", createdAt: at, startedAt: at, endedAt: at });
      store.setKv("report-turn:" + peer.id, "turn-" + turnId);
      const report = store.appendItem({ id: "i-delegation-report-" + peer.id + "-" + turnId, sessionId: owner.id,
        type: "user", text: "已核对", createdAt: at, ...(held ? { delivery: "held" as const } : {}),
        delegationReport: { childSessionId: peer.id, turnId, outcome: "completed" } });
      if (report.type !== "user") throw new Error("missing report");
      return report;
    }
    return { send, card, manager, owner, old, peer, submit, finish };
  }

  it("blocks direct, stale and freshly listed write tools, keeping the original executor as the relay target", async () => {
    const { card, owner, peer, old, submit } = setup();
    const tools = amoToolsFor(service, { sessionId: peer.id });
    expect(tools.some(t => t.name === "task_get")).toBe(true);
    expect(tools.filter(t => !t.readOnly)).toHaveLength(0);
    expect(requiredDeliveryTools(store, peer)).toEqual(["task_get"]);
    expect(old.some(t => t.name === "task_message")).toBe(false);
    for (const name of ["task_git", "task_submit_result", "decision_request"]) {
      const response = await old.find(t => t.name === name)!.run({});
      expect(response.isError).toBe(true);
      expect(JSON.stringify(response.content)).toContain("只读核查");
    }
    expect(() => submit(peer.id)).toThrow(/协作会话/);
    expect(() => service.collab.requestDecisionFromSession(peer.id, "需要确认", [])).toThrow(/统一提问/);
    expect(service.orchestration.teamSession(card.id)).toBe(owner.id);
    expect((await service.tasks.ensureMainSession(card.id, "test")).id).toBe(owner.id);
    expect(service.orchestration.results(card.id)).toHaveLength(0);
  });

  it("does not let the first reply reserve a submission or notify a second manager", () => {
    const { owner, peer, manager, send, finish, submit } = setup();
    store.updateSession(peer.id, { status: "running" });
    expect(() => submit()).toThrow(/仍有工作/);
    const report = finish("t1", true);
    service.publish({ type: "session.upserted", session: store.updateSession(peer.id, { status: "idle" }) });
    expect(send.mock.calls.some(([id]) => id === manager.id)).toBe(false);
    expect(() => submit()).toThrow(/回报尚未送达/);
    const { delivery: _, ...delivered } = report;
    store.replaceItem(delivered);
    const result = submit();
    expect(result.sessionId).toBe(owner.id);
    expect(result.assistantReportIds).toEqual([report.id]);
    expect(() => service.orchestration.review(manager.id, result.id, true, "通过")).not.toThrow();
  });

  it("distinguishes an empty submission snapshot from legacy evidence when a helper returns from archive", () => {
    const { manager, peer, finish, submit } = setup();
    const report = finish("before-archive", false, "2025-01-01T00:00:00.000Z");
    store.archiveSubtree(peer.id);
    const previous = submit();
    store.unarchiveSubtree(peer.id);
    expect(() => submit()).toThrow(/有新回报/);
    expect(() => service.orchestration.review(manager.id, previous.id, true, "核对")).toThrow(/有新回报/);
    expect(previous.assistantReportIds).toEqual([]);
    service.orchestration.review(manager.id, previous.id, false, "补验助手回报");
    const revised = submit();
    expect(revised.assistantReportIds).toEqual([report.id]);
    expect(submit().id).toBe(revised.id);
    expect(() => service.orchestration.review(manager.id, revised.id, true, "已补验")).not.toThrow();
  });

  it("rejects changed evidence at acceptance, then allows return and resubmission", () => {
    const { manager, finish, submit } = setup();
    finish("t1");
    const result = submit();
    finish("t2", false, result.createdAt); // Same-millisecond replies cannot pass on the timestamp alone.
    expect(() => service.orchestration.review(manager.id, result.id, true, "通过")).toThrow(/有新回报/);
    service.orchestration.review(manager.id, result.id, false, "重新核对");
    expect(submit().id).not.toBe(result.id);
  });
});

it("ties each local dispatch to its delivery and submitting turn without exposing the prompt through agent views", () => {
  delivery();
  const api = service.orchestration, lead = task("主控", true), manager = session(lead);
  const child = task("执行", false, lead.id), worker = session(child);
  const submit = (summary: string) => api.submit(worker.id, summary, "证据", { acceptanceChecks: [{ criterion: "检查", status: "verified", detail: "通过" }] });
  const holder = (name: string) => {
    const bot = service.bots.save({ name, purpose: name, profileId: "test", enabled: true, workspaceId, memory: "" });
    saveTaskExecutor(store, child.id, service.tasks.botExecutor(bot.id, "lead"));
  };
  saveAssignment(store, child.id, "派工原文");
  holder("首轮");
  const first = submit("初稿");
  expect(submit("初稿").id).toBe(first.id);
  api.review(manager.id, first.id, false, "补充验证");
  holder("复查");
  const at = new Date().toISOString();
  store.putRelay({ id: "additional", fromSessionId: manager.id, fromTaskId: lead.id, toTaskId: child.id, text: "仅检查布局", purpose: "work", state: "delivered", createdAt: at, decidedAt: at });
  const item = store.appendItem({ type: "user", sessionId: worker.id, id: "i-relay-additional", text: "注入上下文", relayFromSessionId: manager.id, messagePurpose: "work", createdAt: at });
  service.publish({ type: "item.updated", item });
  const turn = store.appendItem({ type: "turn", id: "turn-2", sessionId: worker.id, turnId: "second", state: "running", createdAt: at, startedAt: at, retry: { attempt: 2, reason: "临时失败" }, request: { channel: "测试", profileId: "test", model: "actual", effort: "high" } });
  service.publish({ type: "item.updated", item: turn });
  expect(api.workflow(lead.id, "local").dispatchHistory?.[child.id]?.pending).toHaveLength(2);
  const second = submit("复核");
  expect(api.workflow(lead.id)).not.toHaveProperty("dispatchHistory");
  const local = api.workflow(lead.id, "local");
  expect(local.assignments?.[child.id]).toBe("派工原文");
  expect(local.results).toMatchObject([{ id: first.id, review: "补充验证", model: "test-model", effort: null }, { id: second.id, model: "actual", effort: "high" }]);
  expect(local.dispatchHistory?.[child.id]).toMatchObject({ pending: [], rounds: {
    [first.id]: { bot: { name: "首轮" }, events: [] },
    [second.id]: { bot: { name: "复查" }, events: [{ kind: "work", text: "仅检查布局" }, { kind: "retry", attempt: 2 }] },
  } });
  expect(JSON.stringify(local)).not.toContain("注入上下文");
});

function recheckFixture() {
  const put = delivery(), api = service.orchestration;
  const lead = task("小组", true), manager = session(lead);
  function held(name: string, check: boolean) {
    const owner = task(name, false, lead.id);
    const bot = service.bots.save({name, purpose:name, profileId:"test", enabled:true, workspaceId, memory:""});
    saveTaskExecutor(store, owner.id, service.tasks.botExecutor(bot.id, "lead"));
    setTaskExecutionPermission(store, owner.id, check ? "read-only" : "workspace-write");
    const s = store.updateSession(session(owner).id, {options:{permission:check ? "read-only" : "workspace-write"}});
    return {owner,bot,s};
  }
  const build = held("制作",false), check = held("核验",true);
  const at = new Date().toISOString();
  store.putCanvas({id:topicId, version:1, groups:[],nodes:[],updatedAt:at,edges:[{id:"e",kind:"depends",from:build.owner.id,to:check.owner.id}]});
  store.putTaskPlan({id:"plan",topicId,fromSessionId:manager.id,fromTaskId:lead.id,summary:"分工",state:"accepted",tasks:[],createdAt:at,decidedAt:at,
    created:[{key:"r0",taskId:build.owner.id},{key:"r1",taskId:check.owner.id}],team:{name:"分工",signature:"frozen",roles:[
      {key:"r0",kind:"build",needs:[],returnTo:"r0",input:"需求",output:"实现",candidates:[build.bot.id]},
      {key:"r1",kind:"check",needs:["r0"],returnTo:"r0",input:"实现",output:"验证",candidates:[check.bot.id]},
    ]}});
  const checks = {acceptanceChecks:[{criterion:"底部",status:"verified" as const,detail:"通过"}]};
  const first = api.submit(build.s.id,"实现","初版",checks);
  api.review(manager.id,first.id,true,"初审");
  service.sharedContext.setPrerequisites(check.owner.id,[first.id]);
  const report = api.submit(check.s.id,"失败","72",{acceptanceChecks:[{criterion:"底部",status:"failed",detail:"应为64"}]});
  const authorize = () => api.returnTeamBasis(lead.id,first.id,report.id,"plan");
  const repair = () => api.submit(build.s.id,"修复","64",checks);
  const latest = () => api.results(check.owner.id).at(-1)!;
  const sent = () => put.mock.calls.filter(call=>call[0]===check.s.id && call[1].includes("原卡只读复验"));
  return {api, check, build, lead, manager, report, authorize, repair, latest, sent, checks, first};
}

function groupRecheckFixture(mode?: "collaborate" | "relay") {
  const fixture = recheckFixture();
  const { lead, build, check } = fixture;
  if (mode) store.setKv(GROUP_COLLABORATION_PREFIX + lead.id, JSON.stringify({ mode, groupId: "group", postId: "post" }));
  const ownedPaths = ["Layout.cs"];
  setTaskOwnership(store, build.owner.id, { phase: "impl", ownedPaths });
  setTaskOwnership(store, check.owner.id, { phase: "review" });
  store.putTaskPlan({ ...store.getTaskPlan("plan")!, team: undefined, tasks: [
    { key:"r0", title:"实现", workspaceId, phase:"impl", executionPermission:"workspace-write", ownedPaths, holderBotId:build.bot.id, dependsOn:[] },
    { key:"r1", title:"检查", workspaceId, phase:"review", executionPermission:"read-only", holderBotId:check.bot.id, dependsOn:["r0"] },
  ] });
  return fixture;
}

describe("group collaboration recheck", () => {
  it.each(["collaborate","relay"] as const)("returns once on %s, waits for manager approval and escalates a repeated failure", async mode => {
    const { api, lead, manager, check, build, first, report, latest, repair, sent } = groupRecheckFixture(mode);
    await vi.waitFor(() => expect(latest().recheck?.sourceResultId).toBe(first.id));
    expect(vi.mocked(service.sessions.inbox.put).mock.calls.filter(c => c[0] === build.s.id && c[1].includes("群聊协作自动退回一次"))).toHaveLength(1);
    expect(api.results(build.owner.id).at(-1)).toMatchObject({state:"returned",correction:{checkId:report.id}});
    expect(() => api.review(manager.id,report.id,false,"重复退回")).toThrow(/已自动退回/);
    const fix = repair();
    expect(sent()).toHaveLength(0);
    api.review(manager.id,fix.id,true,"接受修复");
    await vi.waitFor(() => expect(sent()).toHaveLength(1));
    const failure = api.submit(check.s.id,"复验仍失败","72",{acceptanceChecks:[{criterion:"底部",status:"failed",detail:"仍为72"}]});
    const retry = api.submit(check.s.id,"复验仍失败","72",{acceptanceChecks:[{criterion:"底部",status:"failed",detail:"仍为72"}]});
    expect(retry.id).toBe(failure.id);
    const decisions = store.listDecisions({state:"open"});
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({taskId:lead.id,sessionId:manager.id,audience:"local",detail:expect.stringContaining("仍为72")});
    expect(() => api.review(manager.id,failure.id,false,"再试")).toThrow(/等待本人决定/);
    expect(api.results(build.owner.id).at(-1)?.state).toBe("accepted");
    expect(api.results(lead.id)).toHaveLength(0);
  });

  it.each(["ordinary","permission","dependency","revoked"] as const)("does not automatically return when %s", async reason => {
    const { api, build, check, latest, manager } = groupRecheckFixture(reason === "ordinary" ? undefined : "relay");
    if (reason === "permission") setTaskExecutionPermission(store, check.owner.id, "workspace-write");
    if (reason === "dependency") store.putCanvas({...store.getCanvas(topicId)!, edges:[]});
    if (reason === "revoked") service.bots.save({changes:{enabled:false}},build.bot.id);
    await vi.waitFor(() => expect(vi.mocked(service.sessions.inbox.put).mock.calls.some(c => c[0] === manager.id)).toBe(true));
    expect(api.results(build.owner.id).at(-1)?.state).toBe("accepted");
    expect(latest().recheck).toBeUndefined();
  });
});

describe("fixed-team recheck", () => {
  it("waits for acceptance, ignores duplicates and blocks missing conditions and stale results", async () => {
    const {api,check,manager,authorize,repair,latest,sent,checks,first,report} = recheckFixture();
    authorize(); authorize();
    const fix = repair();
    expect(latest().recheck?.targetResultId).toBeUndefined();
    expect(api.hasTeamRecheck(fix.taskId,check.bot.id)).toBe(true);
    expect(api.hasTeamRecheck(fix.taskId,"someone-else")).toBe(false);
    api.review(manager.id,fix.id,true,"通过");
    api.review(manager.id,fix.id,true,"通过");
    await vi.waitFor(()=>expect(sent()).toHaveLength(1));
    expect(service.bots.stats.rows(check.bot.id)).toHaveLength(0);
    expect(()=>api.submit(check.s.id,"复验","旧版",{...checks,prerequisiteResultIds:[first.id]})).toThrow(/复验依据/);
    expect(()=>api.submit(check.s.id,"复验","漏项",{acceptanceChecks:[{criterion:"标题",detail:"通过",status:"verified"}]})).toThrow(/原失败条件/);
    expect(api.submit(check.s.id,"复验","通过",checks).recheckOf).toEqual({checkId:report.id,targetResultId:fix.id});
    expect(api.hasTeamRecheck(fix.taskId,check.bot.id)).toBe(false);
    expect(sent()).toHaveLength(1);
  });

  it("does not certify changed shared files as verified against the accepted repair", () => {
    const {api,build,check,manager,authorize,repair,checks} = recheckFixture();
    authorize();
    const row = {taskId:build.owner.id, sessionId:build.s.id, cwd:"tree", baseCommit:"base", changeDigest:"original"};
    api.verifyWorktrees = task => task.id === build.owner.id ? [{...row}] : undefined;
    const fix = repair();
    api.review(manager.id,fix.id,true,"接受");
    row.changeDigest = "changed";
    expect(()=>api.submit(check.s.id,"复验","通过",checks)).toThrow(/修复工作树/);
    expect(api.submit(check.s.id,"复验","版本变化",{acceptanceChecks:[{criterion:"底部",detail:"版本变化",status:"unverified"}]}).recheckOf?.targetResultId).toBe(fix.id);
  });

  it("rejects a changed repair checkout between recheck and acceptance", () => {
    const {api,build,check,manager,authorize,repair,checks} = recheckFixture();
    authorize();
    const row = {taskId:build.owner.id, sessionId:build.s.id, cwd:"tree", baseCommit:"base", changeDigest:"original"};
    api.verifyWorktrees = task => task.id === build.owner.id ? [{...row}] : undefined;
    const fix = repair();
    api.review(manager.id,fix.id,true,"接受");
    const result = api.submit(check.s.id,"复验","通过",checks);
    row.changeDigest = "changed";
    expect(() => api.review(manager.id,result.id,true,"接受")).toThrow(/修复工作树.*已失效/);
  });

  it("checks scoped files both on recheck and acceptance, ignoring unrelated changes", () => {
    const {api,build,check,manager,authorize,repair,checks} = recheckFixture();
    authorize();
    setTaskOwnership(store, build.owner.id, { ownedPaths: ["Layout.cs"] });
    const file = join(folder, "Layout.cs");
    writeFileSync(file, "64");
    const fix = repair();
    api.review(manager.id,fix.id,true,"接受");
    const verify = () => api.submit(check.s.id,"复验","通过",checks);
    writeFileSync(file, "72");
    expect(verify).toThrow(/已失效.*Layout.cs/);
    writeFileSync(file, "64");
    writeFileSync(join(folder, "Other.cs"), "72");
    const result = verify();
    writeFileSync(file, "80");
    expect(() => api.review(manager.id,result.id,true,"接受")).toThrow(/已失效.*Layout.cs/);
  });

  it.each(["stop", "stale", "revoked"] as const)("holds during a read-only inquiry and permanently expires a queued recheck on %s", async reason => {
    const {api,lead,check,build,manager,report,authorize,repair} = recheckFixture();
    authorize();
    const fix = repair();
    await Promise.resolve();
    vi.mocked(service.sessions.inbox.put).mockRestore();
    store.updateSession(check.s.id, {status:"running"});
    queueMessagePurpose(store,check.s.id,"inquiry",false);
    api.review(manager.id,fix.id,true,"接受");
    const id = "i-"+report.id+"-recheck-"+fix.id;
    await vi.waitFor(()=>expect(store.getItem(id)).toMatchObject({delivery:"held"}));
    if (reason === "stop") api.stopTeamRecheck(lead.id,check.owner.id,report.id);
    if (reason === "stale") service.tasks.updateTask(build.owner.id,{column:"doing"});
    if (reason === "revoked") service.bots.save({changes:{enabled:false}},check.bot.id);
    await vi.waitFor(()=>expect(store.getItem(id)).toMatchObject({delivery:"expired"}));
    if (reason === "revoked") service.bots.save({changes:{enabled:true}},check.bot.id);
    expect(()=>api.validateMessage({id, sessionId:check.s.id})).toThrow(/管理通知/);
    expect(service.sessions.inbox.held(check.s.id)).toHaveLength(0);
  });

  it("waits through a rejected repair and uses only the accepted replacement", async () => {
    const {api,build,manager,authorize,repair,latest,sent,checks} = recheckFixture();
    authorize();
    const rejected = repair();
    api.review(manager.id,rejected.id,false,"还需补测");
    await Promise.resolve();
    expect(sent()).toHaveLength(0);
    const replacement = api.submit(build.s.id,"补测","补测通过",checks);
    api.review(manager.id,replacement.id,true,"确认");
    await vi.waitFor(()=>expect(sent()).toHaveLength(1));
    expect(latest().recheck?.targetResultId).toBe(replacement.id);
  });

  it("recovers a pending grant without replaying a sent notice when its receipt is missing", async () => {
    const {authorize,repair,manager,check} = recheckFixture();
    authorize();
    const restore = () => new HostService(store, new CodexRuntime({store,servers,profiles}), profiles, {commonDir:join(folder,"common")});
    const recovered = restore();
    const sent = vi.spyOn(recovered.sessions.inbox,"put").mockResolvedValue({delivered:true,waiting:0});
    const fix = repair();
    recovered.orchestration.review(manager.id,fix.id,true,"接受修复");
    await vi.waitFor(()=>expect(sent.mock.calls.filter(([id])=>id===check.s.id)).toHaveLength(1));
    const restarted = restore();
    const resent = vi.spyOn(restarted.sessions.inbox,"put").mockResolvedValue({delivered:true,waiting:0});
    await Promise.resolve();
    expect(resent.mock.calls.filter(([id])=>id===check.s.id)).toHaveLength(0);
    expect(restarted.orchestration.workflow(check.owner.id).deliveryIssues.some(i=>i.detail.includes("缺少回执"))).toBe(true);
  });

  it.each(["cancel","permission","manual","revoked","restore"] as const)("never starts a second check after %s", async reason => {
    const {api,lead,check,manager,report,authorize,repair,latest,sent} = recheckFixture();
    authorize();
    if (reason==="cancel") api.stopTeamRecheck(lead.id,check.owner.id,report.id);
    if (reason==="permission") setTaskExecutionPermission(store,check.owner.id,"workspace-write");
    if (reason==="manual") api.review(manager.id,report.id,false,"手动继续");
    if (reason==="revoked" || reason==="restore") service.bots.save({changes:{enabled:false}},check.bot.id);
    if (reason==="restore") service.bots.save({changes:{enabled:true}},check.bot.id);
    const fix = repair();
    api.review(manager.id,fix.id,true,"通过");
    await Promise.resolve();
    expect(latest().recheck?.stopped).toBeTruthy();
    expect(sent()).toHaveLength(0);
  });
});

function requireNextRootVersion(sessionId: string, taskId: string): void {
  const draft = service.sharedContext.save(sessionId, { rootTaskId: taskId, title: "共同需求", baseRevision: 0, body: "三枚投币", changeNote: "初版", sources: [{ kind: "user_requirement", source: "用户目标" }] });
  const first = service.sharedContext.publishVersion(sessionId, draft.id, draft.revision);
  service.sharedContext.apply(sessionId, { contextId: first.id, version: 1, taskIds: [taskId] });
  service.sharedContext.getForSession(sessionId);
  service.sharedContext.adopt(sessionId, { contextId: first.id, version: 1 });
  const changed = service.sharedContext.save(sessionId, { rootTaskId: taskId, title: "共同需求", baseRevision: first.revision, body: "五枚投币", changeNote: "调整数量", sources: [{ kind: "user_requirement", source: "用户调整" }] });
  service.sharedContext.publishVersion(sessionId, changed.id, changed.revision);
  service.sharedContext.apply(sessionId, { contextId: first.id, version: 2, taskIds: [taskId] });
}

describe("managed delivery workflow", () => {
  it("counts current blocked submissions across collapsed branches without sending evidence or accepting them", () => {
    delivery();
    const top = task("总主控", true), branch = task("中控", true, top.id), child = task("浏览器复验", false, branch.id);
    session(top);
    const manager = session(branch), worker = session(child);
    const result = service.orchestration.submit(worker.id, "离线检查结束", "未启动浏览器", {
      acceptanceChecks: ["实机画面", "音效"].map(criterion => ({ criterion, status: "unverified" as const, detail: "只能离线验证", testEvidence: { isolation: "隔离副本", diffReview: "无变更" } })),
    });
    const issue = service.orchestration.workflow(top.id, "current").checkBlockers?.[result.id];
    expect(issue).toContain("实机画面");
    const home = () => service.orchestration.workflowSummaryPage(top.id, { limit: 1 }, summaryInputs);
    const page = home();
    const blocker = { criterion: "实机画面", message: issue };
    expect(page.tasks[0]?.branchProgress).toEqual({ total: 2, accepted: 0, blocked: 1, unverified: 2, firstBlocker: blocker });
    expect(page.tasks[1]?.branchProgress).toMatchObject({ total: 1, blocked: 1, firstBlocker: blocker });
    expect(page.pendingUserReviewResultId).toBeNull();
    const row = () => service.orchestration.workflowSummaryPage(top.id, { parentTaskId: branch.id }, summaryInputs).tasks[0];
    expect(row()?.checkBlocker).toEqual(blocker);
    expect(row()?.latestResult).not.toHaveProperty("acceptanceChecks");
    expect(() => service.orchestration.review(manager.id, result.id, true, "尝试验收")).toThrow(/没有共享验收/);
    service.orchestration.review(manager.id, result.id, false, "请补验");
    expect(row()?.checkBlocker).toBeUndefined();
    expect(home().tasks[0]?.branchProgress).toEqual({ total: 2, accepted: 0, blocked: 0, unverified: 0 });
  });

  it("binds cursors to one root, branch and revision; pages evidence without sending the whole tree", () => {
    delivery();
    const top = task("总主控", true), manager = session(top), branch = task("中控", true, top.id);
    const worker = task("执行", false, top.id), nested = task("下辖执行", false, branch.id), other = task("同专题另一棵树", true);
    store.db.prepare("UPDATE tasks SET created_at = ? WHERE id = ?").run("2026-01-01T00:00:00.000Z", branch.id);
    const workSession = session(worker), evidence = { taskId: worker.id, sessionId: workSession.id, cwd: folder, baseCommit: "mock-base" };
    service.orchestration.verifyWorktrees = (_task, _session, input) => input ? [evidence] : undefined;
    const result = service.orchestration.submit(workSession.id, "摘要正文", "有完整记录", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }], worktrees: [evidence] });
    service.orchestration.review(manager.id, result.id, true, "已核对");
    const page = service.orchestration.workflowSummaryPage(top.id, { limit: 1 }, summaryInputs);
    expect(page).toMatchObject({ rootTaskId: top.id, parentTaskId: null, counts: { directTasks: 2, executionTasks: 2, acceptedExecutionTasks: 1 }, pendingUserReviewResultId: null });
    expect(page.tasks.map((row) => row.taskId)).toEqual([top.id, branch.id]);
    expect(page.tasks[1]?.directTaskCount).toBe(1);
    const last = service.orchestration.workflowSummaryPage(top.id, { limit: 1, cursor: page.nextCursor! }, summaryInputs);
    expect(last.tasks).toEqual([expect.objectContaining({ taskId: worker.id, acceptedCurrent: true, latestResult: expect.objectContaining({ id: result.id }) })]);
    expect(last.tasks[0]!.latestResult).not.toHaveProperty("worktrees");
    expect(last.tasks[0]!.latestResult).not.toHaveProperty("summary");
    expect(JSON.parse(service.orchestration.readResult(top.id, result.id).text)).toHaveProperty("worktrees", [evidence]);
    expect(service.orchestration.workflowSummaryPage(top.id, { parentTaskId: branch.id }, summaryInputs).tasks.map((row) => row.taskId)).toEqual([nested.id]);
    expect(() => service.orchestration.workflowSummaryPage(top.id, { parentTaskId: branch.id, cursor: page.nextCursor! }, summaryInputs)).toThrow(/分页已过期/);
    expect(() => service.orchestration.workflowSummaryPage(other.id, { cursor: page.nextCursor! }, summaryInputs)).toThrow(/分页已过期/);
    expect(() => service.orchestration.workflowSummaryPage(top.id, { parentTaskId: other.id }, summaryInputs)).toThrow(/移出/);
    store.updateTask(other.id, { title: "旁支改名" });
    service.publish({ type: "session.upserted", session: session(other) });
    expect(service.orchestration.workflowSummaryPage(top.id, { cursor: page.nextCursor! }, summaryInputs).tasks[0]?.taskId).toBe(worker.id);
    service.publish({ type: "session.upserted", session: store.updateSession(workSession.id, { status: "completed" }) });
    expect(() => service.orchestration.workflowSummaryPage(top.id, { cursor: page.nextCursor! }, summaryInputs)).toThrow(/分页已过期/);
    const nextPage = service.orchestration.workflowSummaryPage(top.id, { limit: 1 }, summaryInputs);
    store.updateTask(worker.id, { title: "树内改名" });
    expect(() => service.orchestration.workflowSummaryPage(top.id, { cursor: nextPage.nextCursor! }, summaryInputs)).toThrow(/分页已过期/);
  });

  it("rejects stale appointed sessions and a successor that authored the same result under another term", () => {
    delivery();
    const top = task("总主控", true), branch = task("中控", true, top.id);
    const oldManager = session(top), currentManager = session(top), worker = session(branch);
    const terms = new Map([[top.id, termFor(top, currentManager.id, "接任的机器人", 2)], [branch.id, termFor(branch, worker.id, "提交的机器人")]]);
    setTerms(terms);
    const result = service.orchestration.submit(worker.id, "中控汇总", "隔离验证", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    expect(result.submittedByLead).toEqual({ termId: terms.get(branch.id)!.termId, generation: 1, botId: "提交的机器人", name: "提交的机器人" });
    expect(result.submittedByBotId).toBe("提交的机器人");
    expect(() => service.orchestration.review(oldManager.id, result.id, true, "旧会话")).toThrow(/任期/);
    terms.set(branch.id, termFor(branch, session(branch).id, "另一位机器人", 2));
    terms.set(top.id, termFor(top, currentManager.id, "提交的机器人", 3));
    expect(() => service.orchestration.review(currentManager.id, result.id, true, "同一机器人")).toThrow(/需要另一位主控验收/);
    expect(() => service.orchestration.submit(worker.id, "中控汇总", "隔离验证", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] })).toThrow(/任期/);
    terms.set(top.id, termFor(top, currentManager.id, "接任的机器人", 4));
    const accepted = service.orchestration.review(currentManager.id, result.id, true, "现任通过");
    expect(accepted).toMatchObject({ id: result.id, state: "accepted", submittedByLead: result.submittedByLead });
    const final = service.orchestration.submit(currentManager.id, "根交付", "全部下辖已核对", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    expect(service.orchestration.workflowSummaryPage(top.id, {}, summaryInputs).pendingUserReviewResultId).toBe(final.id);
  });

  it("rolls back result and outbox when transactional task-state update fails", () => {
    delivery();
    const top = task("总主控", true), worker = task("执行", false, top.id), executing = session(worker);
    const fault = vi.spyOn(service.tasks, "updateTask").mockImplementationOnce(() => { throw new Error("模拟状态写入失败"); });
    expect(() => service.orchestration.submit(executing.id, "摘要", "证据", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] })).toThrow(/状态写入失败/);
    expect(service.orchestration.results(worker.id)).toEqual([]);
    expect(service.orchestration.workflow(top.id).deliveryNotices).toEqual([]);
    fault.mockRestore();
    const result = service.orchestration.submit(executing.id, "摘要", "证据", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    expect(service.orchestration.results(worker.id)).toEqual([result]);
  });

  it("takes lessons only from a Bot-held card and hands them on once, after the manager accepts (Bot 持卡 5b, 2026-12-11)", () => {
    delivery();
    const checks = { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified" as const, detail: "测试验证通过" }] };
    const top = task("总主控", true), manager = session(top);
    const plain = task("人的卡", false, top.id), plainSession = session(plain);
    expect(() => service.orchestration.submit(plainSession.id, "摘要", "证据", { ...checks, lessons: { general: "经验" } })).toThrow(/只有 Bot 持有的卡/);
    const held = task("Bot 的卡", false, top.id), heldSession = session(held);
    store.setKv(`bots.taskExecutor:${held.id}`, JSON.stringify({ bot: { id: "bot-holder", name: "持卡员", profileId: "test", avatar: null } }));
    expect(() => service.orchestration.submit(heldSession.id, "摘要", "证据", { ...checks, lessons: { project: "x".repeat(2001) } })).toThrow(/不超过 2000/);
    const accepted = vi.fn();
    service.orchestration.lessonsAccepted = accepted;
    const result = service.orchestration.submit(heldSession.id, "摘要", "证据", { ...checks, lessons: { project: "  资源在 Assets/UI 下  ", general: "   " } });
    expect(result).toMatchObject({ submittedByBotId: "bot-holder", lessons: { project: "资源在 Assets/UI 下" } });
    expect(result.lessons).not.toHaveProperty("general");
    // Changed lessons are a changed submission, not a retry.
    expect(() => service.orchestration.submit(heldSession.id, "摘要", "证据", { ...checks, lessons: { project: "别的" } })).toThrow(/等待直属主控验收/);
    expect(accepted).not.toHaveBeenCalled();
    service.orchestration.review(manager.id, result.id, true, "通过");
    expect(accepted).toHaveBeenCalledOnce();
    expect(accepted.mock.calls[0]![0]).toMatchObject({ id: held.id });
    expect(accepted.mock.calls[0]![1]).toMatchObject({ id: result.id, lessons: { project: "资源在 Assets/UI 下" } });
    // A failing note write leaves the acceptance standing.
    const other = task("另一张 Bot 卡", false, top.id), otherSession = session(other);
    store.setKv(`bots.taskExecutor:${other.id}`, JSON.stringify({ bot: { id: "bot-holder", name: "持卡员", profileId: "test", avatar: null } }));
    service.orchestration.lessonsAccepted = () => { throw new Error("写笔记失败"); };
    const second = service.orchestration.submit(otherSession.id, "摘要", "证据", { ...checks, lessons: { general: "通用" } });
    expect(service.orchestration.review(manager.id, second.id, true, "通过")).toMatchObject({ state: "accepted" });
    expect(store.getTask(other.id)?.column).toBe("done");
  });

  it("counts each review of a Bot's delivery once, by the delivery's own project and model (Bot 持卡 6, 2026-12-11)", () => {
    delivery();
    const checks = { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified" as const, detail: "测试验证通过" }] };
    const top = task("总主控", true), manager = session(top);
    const held = task("Bot 的卡", false, top.id), heldSession = session(held);
    store.setKv(`bots.taskExecutor:${held.id}`, JSON.stringify({ bot: { id: "bot-holder", name: "持卡员", profileId: "test", avatar: null } }));
    const first = service.orchestration.submit(heldSession.id, "摘要", "证据", checks);
    service.orchestration.review(manager.id, first.id, false, "要改");
    // Repeating the same review is not a second return.
    service.orchestration.review(manager.id, first.id, false, "要改");
    const second = service.orchestration.submit(heldSession.id, "改好了", "证据", checks);
    service.orchestration.review(manager.id, second.id, true, "通过");
    const rows = service.bots.stats.rows("bot-holder");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ workspaceId: held.workspaceId, profileId: first.profileId, accepted: 1, returned: 1 });
    expect(rows[0]).not.toHaveProperty("lead");
    // task_bots shows it per project; another project has no record yet.
    expect(service.bots.deliveryRecord("bot-holder", held.workspaceId)).toMatchObject({ accepted: 1, returned: 1, byModel: [{ accepted: 1, returned: 1 }] });
    expect(service.bots.deliveryRecord("bot-holder", "ws-other")).toBeUndefined();
    // A delivery nobody's Bot submitted is not counted anywhere.
    const plain = task("人的卡", false, top.id), plainSession = session(plain);
    const third = service.orchestration.submit(plainSession.id, "摘要", "证据", checks);
    service.orchestration.review(manager.id, third.id, true, "通过");
    expect(service.bots.stats.rows("bot-holder")).toEqual(rows);
  });

  it("does not project a root pending review when a nested accepted prerequisite is now stale", () => {
    delivery();
    const top = task("总主控", true), branch = task("中控", true, top.id), child = task("下辖执行", false, branch.id);
    const manager = session(top), coordinator = session(branch), worker = session(child);
    const result = service.orchestration.submit(worker.id, "执行交付", "证据", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    service.orchestration.review(coordinator.id, result.id, true, "逐层通过");
    const middle = service.orchestration.submit(coordinator.id, "中控汇总", "证据", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    service.orchestration.review(manager.id, middle.id, true, "直属通过");
    const final = service.orchestration.submit(manager.id, "最终交付", "证据", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    expect(service.orchestration.workflowSummaryPage(top.id, {}, summaryInputs).pendingUserReviewResultId).toBe(final.id);
    service.sharedContext.setPrerequisites(child.id, ["新的前置交付"]);
    const stale = service.orchestration.workflowSummaryPage(top.id, {}, summaryInputs);
    expect(stale.pendingUserReviewResultId).toBeNull();
    expect(stale.tasks.find((row) => row.taskId === branch.id)?.acceptedCurrent).toBe(false);
    expect(() => service.orchestration.reviewByUser(top.id, final.id, true, "忽略失效的下辖")).toThrow(/下辖未就绪/);
  });

  it("reopens both final deliveries when a previously accepted child transfers between roots", () => {
    delivery();
    const top = task("总主控", true), other = task("另一棵树", true), child = task("下辖执行", false, top.id);
    const manager = session(top), receiving = session(other), worker = session(child);
    const deliveryResult = service.orchestration.submit(worker.id, "执行交付", "隔离证据", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    service.orchestration.review(manager.id, deliveryResult.id, true, "直属通过");
    const first = service.orchestration.submit(manager.id, "原根汇总", "包含执行证据", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    const second = service.orchestration.submit(receiving.id, "接收根汇总", "原有目标完成", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    for (const rootResult of [first, second]) service.orchestration.reviewByUser(rootResult.taskId, rootResult.id, true, "人工通过");
    service.tasks.setManager(child.id, other.id);
    for (const rootResult of [first, second]) {
      expect(service.orchestration.results(rootResult.taskId).at(-1)).toMatchObject({ id: rootResult.id, state: "returned", userReview: { state: "accepted", review: "人工通过" } });
      expect(store.getTask(rootResult.taskId)?.column).toBe("doing");
    }
  });

  it("rechecks appointed notice target when a held result batch survives a term change", async () => {
    const top = task("总主控", true), original = session(top), replacement = session(top);
    const other = session(top);
    service.sessions.inbox.pause(original.id);
    service.sessions.inbox.pause(replacement.id);
    const terms = new Map([[top.id, termFor(top, original.id, "第一位机器人")]]);
    setTerms(terms);
    const results = [task("任务一", false, top.id), task("任务二", false, top.id)].map((child) => service.orchestration.submit(session(child).id, "摘要", "证据", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] }));
    await vi.waitFor(() => expect(service.sessions.inbox.held(original.id)).toHaveLength(1));
    const old = service.sessions.inbox.held(original.id)[0]!;
    expect(old).toMatchObject({ text: expect.stringContaining("2 个任务") });
    expect(service.sessions.inbox.held(other.id)).toEqual([]);
    terms.set(top.id, termFor(top, replacement.id, "第二位机器人", 2, "paused"));
    service.publish({ type: "bot-lead.changed", taskId: top.id, topicId, state: null });
    expect(store.getItem(old.id)).toMatchObject({ delivery: "expired" });
    expect(service.sessions.inbox.held(replacement.id)).toEqual([]);
    expect(() => service.orchestration.validateMessage({ id: old.id, sessionId: original.id })).toThrow(/任期/);
    terms.set(top.id, termFor(top, replacement.id, "第二位机器人", 2));
    service.publish({ type: "bot-lead.changed", taskId: top.id, topicId, state: null });
    await vi.waitFor(() => expect(service.sessions.inbox.held(replacement.id)).toHaveLength(1));
    const next = service.sessions.inbox.held(replacement.id)[0]!;
    for (const result of results) expect(next).toMatchObject({ text: expect.stringContaining(result.id) });
    expect(next).toMatchObject({ replacesItemId: old.id });
    expect(service.sessions.inbox.held(original.id)).toEqual([]);
    expect(service.sessions.inbox.held(other.id)).toEqual([]);
  });

  it("reroutes an open decision on initial assignment and transfer back without reusing a revoked receipt", async () => {
    const first = task("第一位主控", true), second = task("第二位主控", true), child = task("独立任务");
    const initial = session(first), moved = session(second), worker = session(child);
    vi.spyOn(service.sessions.inbox, "canAutoDispatch").mockReturnValue(false);
    const decision = service.collab.requestDecisionFromSession(worker.id, "当前交付方式？", []);
    service.tasks.setManager(child.id, first.id);
    expect(store.getDecision(decision.id)?.routedToTaskId).toBe(first.id);
    await vi.waitFor(() => expect(service.sessions.inbox.held(initial.id)).toHaveLength(1));
    const initialRow = service.sessions.inbox.held(initial.id)[0]!;
    service.tasks.setManager(child.id, second.id);
    expect(store.getItem(initialRow.id)).toMatchObject({ delivery: "expired" });
    await vi.waitFor(() => expect(service.sessions.inbox.held(moved.id)).toHaveLength(1));
    service.tasks.setManager(child.id, first.id);
    await vi.waitFor(() => expect(service.sessions.inbox.held(initial.id)).toHaveLength(1));
    const newRow = service.sessions.inbox.held(initial.id)[0]!;
    expect(newRow).toMatchObject({ replacesItemId: initialRow.id, text: expect.stringContaining(decision.id) });
    expect(newRow.id).not.toBe(initialRow.id);
    expect(service.sessions.inbox.held(moved.id)).toEqual([]);
    expect(service.orchestration.answerDecision(initial.id, decision.id, "首次有效回答")).toMatchObject({ state: "answered", answer: "首次有效回答" });
    expect(store.getItem(newRow.id)).toMatchObject({ delivery: "expired" });
  });
  it.each([false, true])("does not duplicate a same-turn routed decision with a completed status report (answered=%s)", async (answered) => {
    const send = delivery(), top = task("主控", true), child = task("规则确认", false, top.id);
    const manager = session(top), worker = session(child), at = new Date(Date.now() - 1000).toISOString();
    store.appendItem({ id: "question-turn", sessionId: worker.id, type: "turn", turnId: "rt", state: "completed", startedAt: at, endedAt: new Date().toISOString(), createdAt: at });
    const question = service.collab.requestDecisionFromSession(worker.id, "按折后金额判断？", ["是", "否"]);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    if (answered) service.orchestration.answerDecision(manager.id, question.id, "是");
    send.mockClear();
    service.publish({ type: "session.upserted", session: store.getSession(worker.id)! });
    await Promise.resolve();
    expect(send.mock.calls.filter((c) => c[0] === manager.id)).toHaveLength(0);
    const notices = JSON.parse(store.getKv("orchestration.outbox")!.value);
    store.setKv("orchestration.outbox", JSON.stringify([...notices, { id: "old-question-status", sourceTaskId: child.id, targetTaskId: top.id, targetSessionId: manager.id, direction: "up", turnId: "question-turn", text: "旧版普通状态" }]));
    expect(() => service.orchestration.validateMessage({ id: "old-question-status", sessionId: manager.id })).toThrow(/管理通知/);
  });

  it.each(["failed", "interrupted"] as const)("still reports a %s worker turn after its business question", async (state) => {
    const send = delivery(), top = task("主控", true), child = task("执行", false, top.id);
    const manager = session(top), worker = session(child), at = new Date(Date.now() - 1000).toISOString();
    store.appendItem({ id: "failed-question-turn", sessionId: worker.id, type: "turn", turnId: "rt", state, startedAt: at, endedAt: new Date().toISOString(), createdAt: at });
    service.collab.requestDecisionFromSession(worker.id, "当前问题", []);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    send.mockClear();
    service.publish({ type: "session.upserted", session: store.updateSession(worker.id, { status: state === "failed" ? "error" : "interrupted" }) });
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(manager.id, expect.stringContaining(state), undefined, "i-failed-question-turn-manager", expect.objectContaining({ purpose: "notification" })));
  });

  it("still reports a later ordinary worker turn after an older business question", async () => {
    const send = delivery(), top = task("主控", true), child = task("执行", false, top.id);
    const manager = session(top), worker = session(child);
    const question = service.collab.requestDecisionFromSession(worker.id, "旧问题", []);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    service.orchestration.answerDecision(manager.id, question.id, "已决定");
    send.mockClear();
    const at = new Date(Date.now() + 1000).toISOString();
    store.appendItem({ id: "later-turn", sessionId: worker.id, type: "turn", turnId: "rt-later", state: "completed", startedAt: at, endedAt: at, createdAt: at });
    service.publish({ type: "session.upserted", session: store.getSession(worker.id)! });
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(manager.id, expect.stringContaining("本轮状态"), undefined, "i-later-turn-manager", expect.objectContaining({ purpose: "notification" })));
  });

  it("does not wake an upstream lead for ordinary coordinator progress across multiple turns", async () => {
    const send = delivery(), top = task("总主控", true), middle = task("开发主控", true, top.id);
    session(top); const coordinator = session(middle);
    for (let index = 0; index < 3; index++) {
      const at = new Date(Date.now() + index * 1000).toISOString();
      store.appendItem({ id: `progress-turn-${index}`, sessionId: coordinator.id, type: "turn", turnId: `rt-${index}`, state: "completed", startedAt: at, endedAt: at, createdAt: at });
      store.appendItem({ id: `progress-reply-${index}`, sessionId: coordinator.id, type: "agent", streaming: false, markdown: "已派工，等待下级正式交付。", createdAt: at });
      service.publish({ type: "session.upserted", session: store.getSession(coordinator.id)! });
      await Promise.resolve();
    }
    expect(send).not.toHaveBeenCalled();
    expect(store.findItems(coordinator.id, "agent", {})).toHaveLength(3);
    const result = service.orchestration.submit(coordinator.id, "开发汇总", "验证通过", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send).toHaveBeenCalledWith(expect.any(String), expect.stringContaining(result.id), undefined, expect.any(String), expect.objectContaining({ purpose: "notification" }));
  });

  it.each(["failed", "interrupted", "completed"] as const)("still reports %s worker turns and coordinator failures", async (state) => {
    const send = delivery(), top = task("总主控", true), child = task("下级", state !== "completed", top.id);
    const manager = session(top), worker = session(child), at = new Date().toISOString();
    store.appendItem({ id: "report-turn", sessionId: worker.id, type: "turn", turnId: "rt", state, startedAt: at, endedAt: at, createdAt: at, ...(state === "failed" ? { error: "执行失败" } : {}) });
    service.publish({ type: "session.upserted", session: store.updateSession(worker.id, { status: state === "failed" ? "error" : state === "interrupted" ? "interrupted" : "idle" }) });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send).toHaveBeenCalledWith(manager.id, expect.stringContaining(state), undefined, "i-report-turn-manager", expect.objectContaining({ purpose: "notification" }));
  });

  it("revokes old held coordinator progress on Host reconstruction without discarding deliveries", async () => {
    const top = task("总主控", true), middle = task("开发主控", true, top.id);
    const manager = session(top), coordinator = session(middle), at = new Date().toISOString();
    store.updateSession(manager.id, { status: "running" });
    const turn = store.appendItem({ id: "old-progress", sessionId: coordinator.id, type: "turn", turnId: "rt", state: "completed", startedAt: at, endedAt: at, createdAt: at });
    store.setKv("orchestration.outbox", JSON.stringify([{ id: "old-notice", sourceTaskId: middle.id, targetTaskId: top.id, direction: "up", turnId: turn.id, text: "等待下级", sent: true, targetSessionId: manager.id }]));
    await service.sessions.inbox.put(manager.id, "等待下级", undefined, "old-notice");
    const restarted = new HostService(store, new CodexRuntime({ store, servers, profiles }), profiles, { commonDir: join(folder, "common") });
    await Promise.resolve();
    expect(restarted.sessions.inbox.held(manager.id)).toHaveLength(0);
    expect(() => restarted.sessions.inbox.checkSource(store.getItem("old-notice")!)).toThrow(/管理通知/);
    const result = restarted.orchestration.submit(coordinator.id, "汇总", "验证通过", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    await vi.waitFor(() => expect(restarted.sessions.inbox.held(manager.id)).toHaveLength(1));
    expect(restarted.sessions.inbox.held(manager.id)[0]).toMatchObject({ text: expect.stringContaining(result.id) });
  });

  it("reads only the latest pending deliveries while preserving full history and stale accepted evidence", () => {
    delivery();
    const top = task("总主控", true), manager = session(top), child = task("执行", false, top.id), worker = session(child);
    const first = service.orchestration.submit(worker.id, "初稿", "待修订", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    service.orchestration.review(manager.id, first.id, false, "补充验证");
    expect(service.orchestration.workflow(top.id, "pending").results.map((r) => r.id)).toEqual([first.id]);
    const second = service.orchestration.submit(worker.id, "修订", "验证通过", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    expect(service.orchestration.workflow(top.id, "pending").results.map((r) => r.id)).toEqual([second.id]);
    service.orchestration.review(manager.id, second.id, true, "通过");
    expect(service.orchestration.workflow(top.id, "pending").results).toEqual([]);
    expect(service.orchestration.workflow(top.id).results.map((r) => r.id)).toEqual([first.id, second.id]);
    service.sharedContext.setPrerequisites(child.id, ["changed-prerequisite"]);
    expect(service.orchestration.workflow(top.id, "pending").results.map((r) => r.id)).toEqual([second.id]);
    store.updateTask(child.id, { archivedAt: new Date().toISOString() });
    expect(service.orchestration.workflow(top.id, "pending").results).toEqual([]);
  });

  it("checks the whole tree without delivery prose, including unfinished tasks, stale inputs and exact session creation", async () => {
    delivery();
    const top = task("总主控", true), manager = session(top), child = task("执行", false, top.id), worker = session(child);
    const waiting = task("下游未开工", false, top.id), unrelated = task("同专题非下辖");
    service.canvases.canvasAddDependency(child.id, waiting.id);
    const first = service.orchestration.submit(worker.id, "初稿", "补测", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    service.orchestration.review(manager.id, first.id, false, "退回");
    const submitted = service.orchestration.submit(worker.id, "摘要正文".repeat(2000), "验证正文".repeat(2000), { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    const accepted = service.orchestration.review(manager.id, submitted.id, true, "通过");
    const tools = amoToolsFor(service, { sessionId: manager.id });
    const workflow = tools.find((t) => t.name === "task_workflow")!;
    const compact = JSON.parse((await workflow.run({ view: "summary" })).content[0]!.text);
    expect(compact.tasks.map((t: { taskId: string }) => t.taskId)).toEqual([top.id, child.id, waiting.id]);
    expect(compact.tasks.find((t: { taskId: string }) => t.taskId === child.id)).toMatchObject({ acceptedCurrent: true, latestResult: { id: accepted.id, state: "accepted" }, sessions: [{ id: worker.id, createdAt: worker.createdAt }] });
    expect(compact.tasks.find((t: { taskId: string }) => t.taskId === waiting.id)).toMatchObject({ acceptedCurrent: false, latestResult: null, sessions: [] });
    expect(JSON.stringify(compact)).not.toContain("摘要正文");
    expect(JSON.stringify(compact)).not.toContain("验证正文");
    expect(JSON.stringify(compact)).not.toContain(unrelated.id);
    expect(JSON.stringify(compact).length).toBeLessThan(JSON.stringify(service.orchestration.workflow(top.id)).length / 4);
    const pending = JSON.parse((await workflow.run({})).content[0]!.text);
    expect(pending.results).toEqual([]);
    const full = JSON.parse((await workflow.run({ view: "full" })).content[0]!.text);
    expect(full.results).toEqual([service.orchestration.results(child.id)[0], accepted]);
    service.sharedContext.setPrerequisites(child.id, ["new-input"]);
    const stale = service.orchestration.workflowSummary(top.id, service.taskPlans.waitingMap());
    expect(stale.tasks.find((t) => t.taskId === child.id)).toMatchObject({ acceptedCurrent: false, prerequisiteResultIds: ["new-input"] });
    expect(stale.tasks.find((t) => t.taskId === waiting.id)?.waitingForTaskIds).toEqual([child.id]);
    expect(roleCard(service, manager.id)).toContain(WORKFLOW_READING_GUIDE);
    expect(guideText("lead")).toContain(WORKFLOW_READING_GUIDE);
  });

  it("pages complete result JSON, preserves tails and history, and follows the current readable subtree", async () => {
    delivery();
    const top = task("总主控", true), manager = session(top), child = task("执行", false, top.id), worker = session(child);
    const first = service.orchestration.submit(worker.id, "摘要😀".repeat(1800) + "摘要尾部", "验证".repeat(4500) + "证据尾部", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    const returned = service.orchestration.review(manager.id, first.id, false, "退回尾部");
    const latest = service.orchestration.submit(worker.id, "新版", "新版证据", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    const read = amoToolsFor(service, { sessionId: manager.id }).find((t) => t.name === "task_read_result")!;
    let offset: number | null = 0, text = "";
    while (offset !== null) {
      const page = JSON.parse((await read.run({ resultId: first.id, offset, section: "full" })).content[0]!.text);
      expect(page.text.length).toBeLessThanOrEqual(6000);
      expect(page).toMatchObject({ latest: false, acceptedCurrent: false, result: { id: first.id } });
      text += page.text; offset = page.nextOffset;
    }
    expect(JSON.parse(text)).toEqual(returned);
    expect(service.orchestration.readResult(top.id, first.id, text.length)).toMatchObject({ text: "", nextOffset: null });
    for (const invalid of [-1, 1.5, NaN, text.length + 1]) expect(() => service.orchestration.readResult(top.id, first.id, invalid)).toThrow(/位置无效/);
    expect(service.orchestration.readResult(top.id, latest.id)).toMatchObject({ latest: true });
    const other = task("另一个主控", true), stranger = session(other);
    expect(() => service.orchestration.readResult(other.id, first.id)).toThrow(/可读交付/);
    expect(() => service.orchestration.review(stranger.id, latest.id, true, "不可越权")).toThrow(/直属任务/);
    service.tasks.setManager(child.id, other.id);
    expect((await read.run({ resultId: first.id })).isError).toBe(true);
    // Explicit taskId has the same read access as the existing workflow tool; it never grants review rights.
    expect((await read.run({ taskId: child.id, resultId: first.id })).isError).not.toBe(true);
    store.updateTask(child.id, { archivedAt: new Date().toISOString() });
    expect(() => service.orchestration.readResult(other.id, first.id)).toThrow(/可读交付/);
  });

  it("adds later deliveries to a held batch and retains it across a Host reconstruction", async () => {
    const top = task("总主控", true), manager = session(top);
    store.updateSession(manager.id, { status: "running" });
    const first = service.orchestration.submit(session(task("第一项", false, top.id)).id, "完成一", "证据一", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    await vi.waitFor(() => expect(service.sessions.inbox.held(manager.id)).toHaveLength(1));
    const original = service.sessions.inbox.held(manager.id)[0]!;
    const second = service.orchestration.submit(session(task("第二项", false, top.id)).id, "完成二", "证据二", { acceptanceChecks: [
      { criterion: "功能", status: "failed", detail: "检查失败" }, { criterion: "界面", status: "unverified", detail: "缺少环境" },
      { criterion: "手动验证", status: "needs-human", detail: "请核对第二项并确认结果" },
    ] });
    await vi.waitFor(() => expect(service.sessions.inbox.held(manager.id)[0]).toMatchObject({ text: expect.stringContaining(second.id) }));
    expect(service.sessions.inbox.held(manager.id)).toHaveLength(1);
    expect(service.sessions.inbox.held(manager.id)[0]).toMatchObject({ text: expect.stringContaining(first.id) });
    expect(service.sessions.inbox.held(manager.id)[0]).toMatchObject({ text: expect.stringContaining("有失败、有未验证项、需人工验证") });
    expect(service.sessions.inbox.held(manager.id)[0]).toMatchObject({ replacesItemId: original.id });
    expect(store.getItem(original.id)).toMatchObject({ delivery: "expired", text: original.type === "user" ? original.text : "" });
    const restored = new HostService(store, new CodexRuntime({ store, servers, profiles }), profiles, { commonDir: join(folder, "common") });
    await Promise.resolve();
    expect(restored.sessions.inbox.held(manager.id)).toHaveLength(1);
  });

  it("coalesces simultaneous deliveries and rejects the notification once every result is handled", async () => {
    const top = task("总主控", true), manager = session(top);
    store.updateSession(manager.id, { status: "running" });
    const workers = Array.from({ length: 10 }, (_, index) => session(task(`执行${index}`, false, top.id)));
    const results = workers.map((worker) => service.orchestration.submit(worker.id, "完成", "验证通过", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] }));
    await vi.waitFor(() => expect(service.sessions.inbox.held(manager.id)).toHaveLength(1));
    const [message] = service.sessions.inbox.held(manager.id);
    expect(message).toMatchObject({ text: expect.stringContaining("10 个任务") });
    for (const result of results.slice(0, 9)) service.orchestration.review(manager.id, result.id, true, "通过");
    const current = service.orchestration.results(workers[8]!.taskId!).at(-1)!;
    const penultimate = service.orchestration.reviewReceipt(current);
    expect(penultimate).toMatchObject({ followUp: { readyForSummary: false, acceptedCount: 9, pending: [{ resultId: results[9]!.id }] } });
    expect(JSON.stringify(penultimate)).not.toContain(results[0]!.id);
    expect(() => service.sessions.inbox.checkSource(store.getItem(message!.id)!)).not.toThrow();
    const final = service.orchestration.review(manager.id, results[9]!.id, true, "通过");
    expect(service.orchestration.reviewReceipt(final)).toMatchObject({ followUp: { readyForSummary: true, acceptedCount: 10, pending: [] } });
    expect(() => service.sessions.inbox.checkSource(store.getItem(message!.id)!)).toThrow(/管理通知/);
    service.orchestration.submit(manager.id, "最终汇总", "全部检查通过", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    service.publish({ type: "session.upserted", session: store.updateSession(manager.id, { status: "idle" }) });
    await service.sessions.inbox.flush(manager.id);
    expect(service.orchestration.results(top.id).at(-1)?.state).toBe("submitted");
    expect(store.getTask(top.id)?.column).toBe("review");
  });

  it("pages a long reply for its current direct manager only", () => {
    const top = task("总主控", true), other = task("其他主控", true), child = task("执行", false, top.id);
    const manager = session(top), stranger = session(other), worker = session(child);
    store.appendItem({ id: "long-reply", sessionId: worker.id, type: "agent", streaming: false, markdown: "甲".repeat(6000) + "重要尾部", createdAt: new Date().toISOString() });
    const first = service.orchestration.readReply(manager.id, "long-reply");
    expect(first.text).toHaveLength(6000);
    expect(first.nextOffset).toBe(6000);
    expect(service.orchestration.readReply(manager.id, "long-reply", first.nextOffset!).text).toBe("重要尾部");
    expect(() => service.orchestration.readReply(stranger.id, "long-reply")).toThrow(/直属任务/);
    service.tasks.updateTask(child.id, { managerTaskId: other.id });
    expect(() => service.orchestration.readReply(manager.id, "long-reply")).toThrow(/直属任务/);
  });

  it("keeps long submissions, pending lists and returns short and retrieves each requested field through MCP", async () => {
    const send = delivery(), top = task("主控", true), manager = session(top), child = task("执行", false, top.id), worker = session(child);
    const tools = amoToolsFor(service, { sessionId: manager.id });
    const markdown = "验证过程".repeat(2000) + "验证尾部";
    const result = service.orchestration.submit(worker.id, "摘要".repeat(4200), markdown, { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0]![1].length).toBeLessThan(650);
    const pending = tools.find((t) => t.name === "task_workflow")!;
    const list = (await pending.run({})).content[0]!.text;
    expect(list.length).toBeLessThan(1400);
    expect(JSON.parse(list).results[0]).toMatchObject({ id: result.id, state: "submitted" });
    expect(list).not.toContain("验证过程");
    const review = "返工要求".repeat(490) + "最后一项";
    service.orchestration.review(manager.id, result.id, false, review);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(send.mock.calls[1]![1]).toContain('section:"review"');
    expect(send.mock.calls[1]![1]).not.toContain("最后一项");
    const read = tools.find((t) => t.name === "task_read_result")!;
    const args = { taskId: child.id, resultId: result.id };
    expect(JSON.parse((await read.run({ ...args, section: "review" })).content[0]!.text).text).toBe(review);
    expect(JSON.parse((await read.run({ ...args, section: "verification", offset: 6000 })).content[0]!.text).text).toBe(markdown.slice(6000));
    service.collab.requestDecisionFromSession(worker.id, "选哪种方案？", ["方案 A", "方案 B"]);
    expect(JSON.parse((await pending.run({})).content[0]!.text).decisions[0]).toMatchObject({ question: "选哪种方案？", options: ["方案 A", "方案 B"], hasDetail: false });
    const get = tools.find((t) => t.name === "task_get")!;
    const missingHandoff = await get.run({ taskId: top.id, section: "handoff" });
    expect(missingHandoff.isError).toBe(true);
    expect(missingHandoff.content[0]!.text).toContain("handoffId");
  });

  it("bounds a many-dependency launch and resolves the remaining frozen references by task", async () => {
    delivery();
    const top = task("主控", true), manager = session(top), merge = task("接入", false, top.id);
    const results = Array.from({ length: 10 }, (_, index) => {
      const source = task(`前置 ${index}`, false, top.id);
      const submitted = service.orchestration.submit(session(source).id, "结论".repeat(450), "详细验证", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
      service.orchestration.review(manager.id, submitted.id, true, "验收通过");
      service.canvases.canvasAddDependency(source.id, merge.id);
      return submitted;
    });
    const launch = service.taskPlans.leadStartText(merge.id, "接入模块");
    expect(launch).toContain('section:"prerequisites",offset:8');
    expect(launch).not.toContain(results[8]!.id);
    const get = amoToolsFor(service, { sessionId: manager.id }).find((t) => t.name === "task_get")!;
    const { references, nextOffset } = JSON.parse((await get.run({ taskId: merge.id, section: "prerequisites", offset: 8 })).content[0]!.text);
    expect(nextOffset).toBeNull();
    expect(references.map((r: { resultId: string }) => r.resultId)).toEqual(results.slice(8).map((r) => r.id));
  });

  it("pages replies and failures to the exact reporting session's starter", () => {
    const owner = task("普通任务"), parent = session(owner), source = session(owner), sibling = session(owner);
    store.setSessionStartedBy(source.id, parent.id);
    store.setSessionReportTo(source.id, parent.id);
    const text = "报".repeat(6000) + "尾部";
    const item = store.appendItem({ id: "peer-result", sessionId: source.id, createdAt: new Date().toISOString(), type: "agent", markdown: text, streaming: false });
    expect(service.orchestration.readReply(parent.id, item.id, 6000).text).toBe("尾部");
    const failed = store.appendItem({ id: "peer-error", sessionId: source.id, createdAt: item.createdAt, type: "turn", state: "failed", turnId: "failed", startedAt: item.createdAt, error: text });
    expect(service.orchestration.readReply(parent.id, failed.id, 6000).text).toBe("尾部");
    expect(() => service.orchestration.readReply(sibling.id, item.id)).toThrow();
  });

  it("refuses a lead Bot accepting what it submitted as the card's holder, and lets another Bot accept (Bot 持卡, 2026-12-11)", () => {
    delivery();
    const top = task("总主控", true), manager = session(top), child = task("界面", false, top.id);
    const holder = { id: "UI 助手", name: "UI 助手", profileId: "test", avatar: null };
    store.setKv(`bots.taskExecutor:${child.id}`, JSON.stringify({ bot: holder, profileId: "test", options: {}, prompt: "", skills: [] }));
    const worker = session(child);
    const result = service.orchestration.submit(worker.id, "界面完成", "截图核对", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    expect(result).toMatchObject({ submittedByBotId: "UI 助手" });
    expect(result.submittedByLead).toBeUndefined();
    const terms = new Map([[top.id, termFor(top, manager.id, "UI 助手", 2)]]);
    setTerms(terms);
    let refused: unknown;
    try { service.orchestration.review(manager.id, result.id, true, "自己验收"); } catch (err) { refused = err; }
    expect(refused).toMatchObject({ code: "conflict", message: expect.stringMatching(/同一个 Bot 提交/), details: { reason: "reviewer-is-submitter", taskId: child.id, resultId: result.id } });
    expect(service.orchestration.workflow(child.id).results.at(-1)?.state).toBe("submitted");
    terms.set(top.id, termFor(top, manager.id, "验收员", 3));
    expect(service.orchestration.review(manager.id, result.id, true, "另一位 Bot 通过")).toMatchObject({ state: "accepted", submittedByBotId: "UI 助手" });
  });

  it("records the submitting session's channel, model and dispatch route on the delivery (Bot 持卡, 2026-12-11)", () => {
    delivery();
    const top = task("总主控", true), manager = session(top), plain = task("默认型号", false, top.id), routed = task("指定型号", false, top.id);
    const first = service.orchestration.submit(session(plain).id, "完成", "验证通过", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    // No model picked by the session: the channel's default is what ran.
    expect(first).toMatchObject({ profileId: "test", model: "test-model" });
    expect(first).not.toHaveProperty("routeKey");
    expect(first).not.toHaveProperty("modelOverridden");
    expect(first).not.toHaveProperty("submittedByBotId");
    store.setKv(`task.dispatch-route:${routed.id}`, "behavior-ui");
    const picked = store.updateSession(session(routed).id, { options: { model: "picked-model" } });
    const second = service.orchestration.submit(picked.id, "完成", "验证通过", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    expect(second).toMatchObject({ profileId: "test", model: "picked-model", routeKey: "behavior-ui" });
    expect(second).not.toHaveProperty("modelOverridden");
    // A repeated identical submission still returns the recorded delivery.
    expect(service.orchestration.submit(picked.id, "完成", "验证通过", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] }).id).toBe(second.id);
    expect(service.orchestration.review(manager.id, second.id, true, "通过")).toMatchObject({ routeKey: "behavior-ui", model: "picked-model" });
  });

  it("returns work for correction, accepts it at each level and only then completes the root", async () => {
    const send = delivery();
    const top = task("游戏总主控", true), audio = task("音效负责人", true, top.id), coin = task("投币音效", false, audio.id);
    const topSession = session(top), audioSession = session(audio), coinSession = session(coin);
    expect(() => service.orchestration.submit(topSession.id, "全部完成", "检查过", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] })).toThrow(/先验收/);
    const first = service.orchestration.submit(coinSession.id, "生成投币音效", "试听：爆音", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    expect(store.getTask(coin.id)?.column).toBe("review");
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(audioSession.id, expect.stringContaining(first.id), undefined, `i-${first.id}-submit`, {
      purpose: "notification", communication: { kind: "report" }, reportSources: [{ taskId: coin.id, sessionId: coinSession.id, title: coin.title }],
    }));
    const returned = service.orchestration.review(audioSession.id, first.id, false, "去掉爆音");
    expect(returned.state).toBe("returned");
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(coinSession.id, expect.stringContaining("去掉爆音"), undefined, `i-${first.id}-return`, {
      purpose: "work", communication: { kind: "revision", deliveryReturn: { by: "manager", version: 1, review: "去掉爆音" } },
    }));
    const second = service.orchestration.submit(coinSession.id, "修复投币音效", "试听无爆音，时长0.3秒", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    expect(() => service.orchestration.review(audioSession.id, first.id, true, "通过")).toThrow(/最新/);
    service.orchestration.review(audioSession.id, second.id, true, "试听通过");
    const audioResult = service.orchestration.submit(audioSession.id, "音效工作完成", "资源存在并试听通过", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    service.orchestration.review(topSession.id, audioResult.id, true, "集成后试听通过");
    const final = service.orchestration.submit(topSession.id, "游戏交付完成", "运行验证通过，附截图", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    expect(final.state).toBe("submitted");
    expect(store.getTask(top.id)?.column).toBe("review");
    expect(service.orchestration.reviewByUser(top.id, final.id, true, "用户集成验收通过").state).toBe("accepted");
    expect(store.getTask(top.id)?.column).toBe("done");
    expect(service.orchestration.workflow(top.id).results).toHaveLength(4);
  });

  it("deduplicates submissions and notifications and prevents bypassing acceptance with task_update", async () => {
    const send = delivery(), top = task("总主控", true), child = task("逻辑", false, top.id);
    session(top); const worker = session(child);
    const first = service.orchestration.submit(worker.id, "完成", "验证通过", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    expect(service.orchestration.submit(worker.id, "完成", "验证通过", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] }).id).toBe(first.id);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    const update = amoToolsFor(service, { sessionId: worker.id }).find((t) => t.name === "task_update")!;
    expect(await update.run({ column: "done" })).toHaveProperty("isError", true);
    expect(store.getTask(child.id)?.column).toBe("review");
  });

  it("keeps criterion evidence with the submitted version and its retry, outside compact workflow headers", async () => {
    const send = delivery(), top = task("总主控", true), child = task("倍率", false, top.id);
    const manager = session(top), worker = session(child);
    const submit = amoToolsFor(service, { sessionId: worker.id }).find((tool) => tool.name === "task_submit_result")!;
    const input = { summary: "倍率切换已调整", verification: "编辑器验证记录" };
    const checks = [
      { criterion: "Combo 期间保持倍率", status: "verified" as const, detail: "用例 ComboLock 通过" },
      { criterion: "结算后恢复切换", status: "unverified" as const, detail: "待补结算用例" },
      { criterion: "真机操作可切换", status: "needs-human" as const, detail: "在真机结算后点倍率，确认切到下一档" },
      { criterion: "提示随倍率更新", status: "failed" as const, detail: "界面仍显示上一档" },
    ];
    for (const invalid of [null, {}, [null], [{ ...checks[0], detail: " " }], [{ ...checks[0], status: "passed" }], Array(101).fill(checks[0])]) {
      expect(await submit.run({ ...input, acceptanceChecks: invalid })).toHaveProperty("isError", true);
    }
    expect(service.orchestration.results(child.id)).toEqual([]);
    const response = await submit.run({ ...input, acceptanceChecks: checks });
    expect(response.isError).not.toBe(true);
    const result = service.orchestration.results(child.id)[0]!;
    expect(JSON.parse(response.content[0]!.text)).toMatchObject({ id: result.id, next: expect.stringContaining("本轮结束后自动通知直属主控") });
    expect(result).not.toHaveProperty("next");
    expect(result.acceptanceChecks).toEqual(checks);
    const full = service.orchestration.readResult(top.id, result.id);
    expect(JSON.parse(full.text).acceptanceChecks).toEqual(checks);
    expect(full.result).not.toHaveProperty("acceptanceChecks");
    expect(service.orchestration.workflowSummaryPage(top.id, {}, summaryInputs).tasks[1]?.latestResult).not.toHaveProperty("acceptanceChecks");
    expect(service.orchestration.submit(worker.id, input.summary, input.verification, { acceptanceChecks: checks }).id).toBe(result.id);
    await vi.waitFor(() => expect(send.mock.calls[0]?.[1]).toContain('"checks":4'));
    expect(send.mock.calls[0]?.[1]).not.toContain(input.verification);
    expect(response.content[0]!.text).not.toContain(input.verification);
    expect(service.orchestration.readResult(child.id, result.id, 0, "acceptanceChecks").text).toBe(JSON.stringify(checks));
    const revised = checks.map((check) => check.status === "unverified" ? { ...check, status: "verified" as const, detail: "用例 EndCombo 通过" } : check);
    expect(() => service.orchestration.submit(worker.id, input.summary, input.verification, { acceptanceChecks: revised })).toThrow(/已提交/);
    service.orchestration.review(manager.id, result.id, false, "请补结算用例");
    const next = service.orchestration.submit(worker.id, input.summary, input.verification, { acceptanceChecks: revised });
    expect(next.id).not.toBe(result.id);
    expect(service.orchestration.results(child.id).map((version) => version.acceptanceChecks)).toEqual([checks, revised]);
  });

  it.each(["completed", "interrupted", "transferred", "busy"])("handles a review arriving during the submitting turn (%s)", async outcome => {
    delivery();
    const top = task("总主控", true), manager = session(top), child = task("执行", false, top.id), worker = session(child);
    const at = new Date().toISOString();
    store.updateSession(worker.id, { status: "running" });
    const turn = store.appendItem({ id: "finishing", turnId: "turn", type: "turn", state: "running", sessionId: worker.id, startedAt: at, createdAt: at });
    const result = service.orchestration.submit(worker.id, "完成", "检查通过", { acceptanceChecks: [{ criterion: "完成", status: "verified", detail: "实测" }] });
    const before = service.listenerCount("event");
    const review = service.orchestration.reviewAsync(manager.id, result.id, true, "验收通过");
    const observed = review.then(value => value.state, error => String(error));
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(service.orchestration.results(child.id).at(-1)?.state).toBe("submitted");
    if (outcome !== "busy") {
      if (outcome === "transferred") store.updateTask(child.id, { managerTaskId: task("新主控", true).id });
      if (turn.type !== "turn") throw new Error("missing turn");
      const interrupted = outcome === "interrupted";
      store.replaceItem({ ...turn, state: interrupted ? "interrupted" : "completed", endedAt: new Date().toISOString() });
      service.publish({ type: "session.upserted", session: store.updateSession(worker.id, { status: interrupted ? "interrupted" : "idle" }) });
    }
    if (outcome === "completed") expect(await observed).toBe("accepted");
    else {
      expect(await observed).toMatch(/仍在工作|归属|直属|中断|变化/);
      expect(service.orchestration.results(child.id).at(-1)?.state).not.toBe("accepted");
    }
    expect(service.listenerCount("event")).toBe(before);
  });

  it("waits for the worker turn before notifying or accepting, and invalidates ancestors when accepted work restarts", async () => {
    const send = delivery(), top = task("总主控", true), child = task("逻辑", false, top.id);
    const manager = session(top), worker = session(child);
    store.updateSession(worker.id, { status: "running" });
    const result = service.orchestration.submit(worker.id, "完成", "验证通过", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    expect(() => service.orchestration.review(manager.id, result.id, true, "通过")).toThrow(/仍在工作/);
    await Promise.resolve();
    expect(send).not.toHaveBeenCalled();
    store.updateSession(worker.id, { status: "idle" });
    service.publish({ type: "session.upserted", session: store.getSession(worker.id)! });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    service.orchestration.review(manager.id, result.id, true, "通过");
    service.orchestration.submit(manager.id, "总交付", "集成通过", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    service.tasks.updateTask(child.id, { column: "doing" });
    expect(store.getTask(top.id)?.column).toBe("doing");
    expect(service.orchestration.results(top.id).at(-1)?.state).toBe("returned");
    expect(() => service.orchestration.submit(manager.id, "总交付", "集成通过", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] })).toThrow(/先验收/);
  });

  it("rejects sibling and stale managers, requiring a fresh submission after a transfer", () => {
    delivery();
    const top = task("总主控", true), a = task("资源", true, top.id), b = task("音效", true, top.id), child = task("执行", false, a.id);
    const sa = session(a), sb = session(b), sc = session(child); session(top);
    const result = service.orchestration.submit(sc.id, "完成", "验证通过", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    expect(() => service.orchestration.review(sb.id, result.id, true, "通过")).toThrow(/不属于/);
    service.tasks.updateTask(child.id, { managerTaskId: b.id });
    expect(() => service.orchestration.review(sa.id, result.id, true, "通过")).toThrow(/不属于/);
    const resubmitted = service.orchestration.submit(sc.id, "完成", "验证通过", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    expect(resubmitted.managerTaskId).toBe(b.id);
    expect(resubmitted.id).not.toBe(result.id);
    expect(service.orchestration.review(sb.id, resubmitted.id, true, "确认通过").state).toBe("accepted");
  });

  it("routes business questions to the direct manager, then allows upward escalation and a returned answer", async () => {
    const send = delivery(), top = task("总主控", true), middle = task("音效负责人", true, top.id), child = task("投币音效", false, middle.id);
    const st = session(top), sm = session(middle), sc = session(child);
    const question = service.collab.requestDecisionFromSession(sc.id, "需要什么音色？", ["卡通", "写实"], "参考：Audio/coin_old.wav");
    expect(question.routedToTaskId).toBe(middle.id);
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(sm.id, expect.stringContaining(question.id), undefined, expect.any(String), {
      purpose: "notification", communication: { kind: "inquiry" }, reportSources: [{ taskId: child.id, sessionId: sc.id, title: child.title }],
    }));
    expect(send.mock.calls[0]?.[1]).not.toContain("Audio/coin_old.wav");
    const workflow = amoToolsFor(service, { sessionId: sm.id }).find((t) => t.name === "task_workflow")!;
    expect((await workflow.run({})).content[0]!.text).not.toContain("Audio/coin_old.wav");
    expect(JSON.parse((await workflow.run({ decisionId: question.id })).content[0]!.text)).toMatchObject({ detail: "参考：Audio/coin_old.wav" });
    expect(service.orchestration.workflow(middle.id).decisions).toHaveLength(1);
    const escalate = service.collab.requestDecisionFromSession(sm.id, "投币音色需要总主控决定", ["卡通", "写实"]);
    expect(escalate.routedToTaskId).toBe(top.id);
    const humanQuestion = service.collab.requestDecisionFromSession(st.id, "游戏美术风格", ["卡通", "写实"]);
    expect(humanQuestion.routedToTaskId).toBeUndefined();
    expect(() => service.orchestration.submit(sc.id, "完成", "验证通过", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] })).toThrow(/业务问题/);
    service.collab.answerDecision(humanQuestion.id, "卡通");
    service.orchestration.answerDecision(st.id, escalate.id, "卡通");
    expect(service.orchestration.answerDecision(sm.id, question.id, "卡通").answer).toBe("卡通");
    expect(service.orchestration.workflow(middle.id).decisions).toHaveLength(0);
  });

  it("keeps a durable inbox notification across Host reconstruction without sending twice", async () => {
    const top = task("总主控", true), child = task("执行", false, top.id);
    const manager = session(top), worker = session(child);
    store.updateSession(manager.id, { status: "running" });
    const result = service.orchestration.submit(worker.id, "完成", "验证通过", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    await vi.waitFor(() => expect(service.sessions.inbox.held(manager.id)).toHaveLength(1));
    const runtime = new CodexRuntime({ store, servers, profiles });
    const restarted = new HostService(store, runtime, profiles, { commonDir: join(folder, "common") });
    await Promise.resolve();
    expect(restarted.sessions.inbox.held(manager.id)).toHaveLength(1);
    expect(store.getItem(`i-${result.id}-submit`)).toHaveProperty("delivery", "held");
  });

  it("revokes queued result notices on transfer and exposes questions when no valid manager remains", async () => {
    const top = task("总主控", true), other = task("另一个主控", true), child = task("执行", false, top.id);
    const manager = session(top), worker = session(child);
    store.updateSession(manager.id, { status: "running" });
    const result = service.orchestration.submit(worker.id, "完成", "验证通过", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    await vi.waitFor(() => expect(service.sessions.inbox.held(manager.id)).toHaveLength(1));
    service.tasks.updateTask(child.id, { managerTaskId: other.id });
    expect(store.getItem(`i-${result.id}-submit`)).toHaveProperty("delivery", "expired");
    const q = service.collab.requestDecisionFromSession(worker.id, "哪里保存？", []);
    expect(q.routedToTaskId).toBe(other.id);
    service.tasks.updateTask(child.id, { managerTaskId: null });
    expect(store.getDecision(q.id)?.routedToTaskId).toBeNull();
    expect(managementRoot(store.listTasks(), child.id)).toBeNull();
  });

  it("moves a held notification from an archived conversation to its replacement without replaying consumed work", async () => {
    const top = task("总主控", true), child = task("执行", false, top.id);
    const old = session(top), worker = session(child);
    store.updateSession(old.id, { status: "running" });
    const result = service.orchestration.submit(worker.id, "完成", "验证通过", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    await vi.waitFor(() => expect(service.sessions.inbox.held(old.id)).toHaveLength(1));
    store.updateSession(old.id, { writer: "archived" });
    const next = session(top);
    store.updateSession(next.id, { status: "running" });
    service.publish({ type: "session.upserted", session: store.getSession(next.id)! });
    await vi.waitFor(() => expect(service.sessions.inbox.held(next.id)).toHaveLength(1));
    expect(store.getItem(`i-${result.id}-submit`)).toHaveProperty("delivery", "expired");
    expect(store.getItem(`i-${result.id}-submit-${next.id}`)).toHaveProperty("delivery", "held");
  });

  it("surfaces failed notifications without endlessly resending them", async () => {
    const top = task("总主控", true), child = task("执行", false, top.id);
    session(top); const worker = session(child);
    const put = vi.spyOn(service.sessions.inbox, "put").mockRejectedValue(new Error("runtime unavailable"));
    service.orchestration.submit(worker.id, "完成", "验证通过", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    await vi.waitFor(() => expect(service.orchestration.workflow(top.id).deliveryIssues).toEqual([expect.objectContaining({ detail: "Error: runtime unavailable" })]));
    service.tasks.updateTask(child.id, { title: "执行改名" });
    await Promise.resolve();
    expect(put).toHaveBeenCalledTimes(1);
  });

  it("saves actual adopted version and requires an explicit difference decision before acceptance", () => {
    delivery();
    const top = task("总主控", true), child = task("执行", false, top.id);
    const manager = session(top), worker = session(child);
    const draft = service.sharedContext.save(manager.id, { rootTaskId: top.id, title: "共同需求", baseRevision: 0, body: "三枚投币", changeNote: "初版", sources: [{ kind: "user_requirement", source: "用户明确要求" }] });
    const first = service.sharedContext.publishVersion(manager.id, draft.id, draft.revision);
    service.sharedContext.apply(manager.id, { contextId: first.id, version: 1, taskIds: [child.id] });
    service.sharedContext.getForSession(worker.id);
    service.sharedContext.adopt(worker.id, { contextId: first.id, version: 1 });
    const changed = service.sharedContext.save(manager.id, { rootTaskId: top.id, title: "共同需求", baseRevision: first.revision, body: "五枚投币", changeNote: "调整数量", sources: [{ kind: "user_requirement", source: "用户明确调整" }] });
    service.sharedContext.publishVersion(manager.id, changed.id, changed.revision);
    service.sharedContext.apply(manager.id, { contextId: first.id, version: 2, taskIds: [child.id] });
    const result = service.orchestration.submit(worker.id, "资源完成", "素材检查通过", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    expect(result).toMatchObject({ state: "submitted", contextBasis: { contextId: first.id, version: 1 }, contextMismatch: expect.any(String) });
    expect(() => service.orchestration.review(manager.id, result.id, true, "通过")).toThrow(/contextExplanation/);
    expect(service.orchestration.results(child.id).at(-1)?.state).toBe("submitted");
    const accepted = service.orchestration.review(manager.id, result.id, true, "通过", "本任务只交付通用投币图标，数量变化不影响素材");
    expect(accepted.contextBasis?.version).toBe(1);
    expect(accepted.contextResolution).toEqual({ explanation: "本任务只交付通用投币图标，数量变化不影响素材", requiredBasis: { contextId: first.id, version: 2 } });
    expect(service.sharedContext.isResultCurrent(child.id, accepted)).toBe(true);
  });

  it("requires settled human review of the root's final delivery and reopens only for new work", async () => {
    delivery();
    const top = task("总主控", true), manager = session(top);
    requireNextRootVersion(manager.id, top.id);
    service.publish({ type: "session.upserted", session: store.updateSession(manager.id, { status: "running" }) });
    const result = service.orchestration.submit(manager.id, "最终汇总", "隔离检查通过", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    expect(result.state).toBe("submitted");
    expect(store.getTask(top.id)?.column).toBe("review");
    expect(() => service.orchestration.review(manager.id, result.id, true, "通过")).toThrow(/不能自行验收/);
    expect(() => service.orchestration.reviewByUser(top.id, result.id, true, "通过")).toThrow(/仍在工作/);
    // Submitting during a turn and subsequent status updates keep review pending.
    service.publish({ type: "session.upserted", session: store.getSession(manager.id)! });
    service.tasks.reviewSettleMs = 0;
    service.publish({ type: "session.upserted", session: store.updateSession(manager.id, { status: "idle" }) });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(service.orchestration.results(top.id).at(-1)?.state).toBe("submitted");
    expect(() => service.orchestration.reviewByUser(top.id, result.id, true, "通过")).toThrow(/contextExplanation/);
    const accepted = service.orchestration.reviewByUser(top.id, result.id, true, "最终通过", "实际采用一版；已逐条核对二版数量变化不影响此份汇总中的通用资源结论");
    expect(accepted).toMatchObject({ state: "accepted", reviewedBy: "user" });
    expect(service.orchestration.results(top.id).at(-1)?.state).toBe("accepted");
    expect(store.getTask(top.id)?.column).toBe("done");
    // A root's conversation alone is not new work. Explicit reopening still invalidates acceptance, even mid-turn.
    service.publish({ type: "session.upserted", session: store.updateSession(manager.id, { status: "running" }) });
    expect(store.getTask(top.id)?.column).toBe("done");
    queueMessagePurpose(store, manager.id, "reopen", false);
    service.publish({ type: "session.upserted", session: store.getSession(manager.id)! });
    expect(store.getTask(top.id)?.column).toBe("doing");
    expect(service.orchestration.results(top.id).at(-1)?.state).toBe("returned");
  });

  it("blocks human acceptance while any session of the root is running", () => {
    delivery();
    const top = task("总主控", true), manager = session(top), other = session(top);
    requireNextRootVersion(manager.id, top.id);
    service.publish({ type: "session.upserted", session: store.updateSession(manager.id, { status: "running" }) });
    service.publish({ type: "session.upserted", session: store.updateSession(other.id, { status: "running" }) });
    const result = service.orchestration.submit(manager.id, "最终汇总", "隔离检查通过", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    expect(() => service.orchestration.reviewByUser(top.id, result.id, true, "通过", "逐条核对通过")).toThrow(/仍在工作/);
    expect(service.orchestration.results(top.id).at(-1)?.state).toBe("submitted");
  });

  it.each(["root", "child"])("rechecks active %s sessions inside the acceptance transaction", (mode) => {
    delivery();
    const top = task("总主控", true), manager = session(top);
    const owner = mode === "root" ? top : task("执行", false, top.id), worker = mode === "root" ? manager : session(owner);
    if (mode === "root") requireNextRootVersion(manager.id, top.id);
    const blocking = mode === "root" ? session(top) : worker;
    const result = service.orchestration.submit(worker.id, "交付", "隔离验证", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    const transaction = store.transaction.bind(store);
    vi.spyOn(store, "transaction").mockImplementationOnce((fn) => {
      // A worker or another root session begins after the initial activity check.
      store.updateSession(blocking.id, { status: "running" });
      return transaction(fn);
    });
    expect(() => mode === "root" ? service.orchestration.reviewByUser(top.id, result.id, true, "通过", "逐条核对通过") : service.orchestration.review(manager.id, result.id, true, "通过", "逐条核对通过")).toThrow(/仍在工作/);
    expect(service.orchestration.results(owner.id).at(-1)?.state).toBe("submitted");
  });

  it("rechecks the required version inside the acceptance transaction", () => {
    delivery();
    const top = task("总主控", true), child = task("执行", false, top.id);
    const manager = session(top), worker = session(child);
    const draft = service.sharedContext.save(manager.id, { rootTaskId: top.id, title: "共同需求", baseRevision: 0, body: "三枚投币", changeNote: "初版", sources: [{ kind: "user_requirement", source: "用户目标" }] });
    const first = service.sharedContext.publishVersion(manager.id, draft.id, draft.revision);
    service.sharedContext.apply(manager.id, { contextId: first.id, version: 1, taskIds: [child.id] });
    service.sharedContext.getForSession(worker.id);
    service.sharedContext.adopt(worker.id, { contextId: first.id, version: 1 });
    const result = service.orchestration.submit(worker.id, "完成", "按一版验证通过", { acceptanceChecks: [{ criterion: "完成任务要求", status: "verified", detail: "测试验证通过" }] });
    const changed = service.sharedContext.save(manager.id, { rootTaskId: top.id, title: "共同需求", baseRevision: first.revision, body: "五枚投币", changeNote: "调整数量", sources: [{ kind: "user_requirement", source: "用户调整" }] });
    service.sharedContext.publishVersion(manager.id, changed.id, changed.revision);
    const transaction = store.transaction.bind(store);
    vi.spyOn(store, "transaction").mockImplementationOnce((fn) => {
      // Simulate another operation committing an explicit requirement change after review's initial read.
      service.sharedContext.apply(manager.id, { contextId: first.id, version: 2, taskIds: [child.id] });
      return transaction(fn);
    });
    expect(() => service.orchestration.review(manager.id, result.id, true, "通过")).toThrow(/contextExplanation/);
    expect(service.orchestration.results(child.id).at(-1)?.state).toBe("submitted");
    expect(store.getTask(child.id)?.column).toBe("review");
  });

  it("requires non-empty acceptanceChecks on submit and blocks manager acceptance of 0-check or failed deliveries", async () => {
    const send = delivery(), top = task("总主控", true), child = task("HUD", false, top.id);
    const manager = session(top), worker = session(child);
    const draft = service.sharedContext.save(manager.id, { rootTaskId: top.id, title: "统一规范", baseRevision: 0, body: "复用公用组件", changeNote: "初版", sources: [{ kind: "user_requirement", source: "知识库" }] });
    service.sharedContext.publishVersion(manager.id, draft.id, draft.revision);

    expect(() => service.orchestration.submit(worker.id, "完成 HUD", "已测试")).toThrow(/acceptanceChecks/);
    expect(() => service.orchestration.submit(worker.id, "完成 HUD", "已测试", { acceptanceChecks: [] })).toThrow(/至少提供一条/);

    const failed = service.orchestration.submit(worker.id, "完成 HUD", "已测试", {
      acceptanceChecks: [
        { criterion: "复用 WholeProgressRoot", status: "failed", detail: "未接通公用组件" },
        { criterion: "界面显示", status: "unverified", detail: "待实机核对" },
      ],
    });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0]?.[1]).toContain('"checks":2');
    expect(send.mock.calls[0]?.[1]).toContain('"failed":1');
    expect(send.mock.calls[0]?.[1]).toContain('"unverified":1');
    expect(send.mock.calls[0]?.[1]).toContain('"context":"unbound"');

    // Direct manager cannot accept a delivery that still contains failed checks, but can return it.
    expect(() => service.orchestration.review(manager.id, failed.id, true, "放行")).toThrow(/failed/);
    expect(service.orchestration.review(manager.id, failed.id, false, "请先修复公用组件接入").state).toBe("returned");

    // Simulate a legacy stored 0-check submission waiting in review: direct manager cannot accept it.
    const legacy = { id: "result-legacy-0", taskId: child.id, sessionId: worker.id, managerTaskId: top.id, summary: "旧交付", verification: "旧证据", state: "submitted", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    store.setKv(`task-results:${child.id}`, JSON.stringify([...service.orchestration.results(child.id), legacy]));
    store.updateTask(child.id, { column: "review" });
    expect(() => service.orchestration.review(manager.id, legacy.id, true, "放行")).toThrow(/缺少逐项验收检查/);
    expect(service.orchestration.review(manager.id, legacy.id, false, "请补齐 acceptanceChecks").state).toBe("returned");
  });
});
