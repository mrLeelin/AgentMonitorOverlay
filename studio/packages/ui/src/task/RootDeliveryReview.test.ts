import { describe, expect, it } from "vitest";
import { deliveryGaps, gapSummary } from "./DeliveryGaps.js";
import type { Session, SharedContextView, Task, TaskResult, TaskWorkflow } from "@amo-studio/protocol";
import { leadProgressRows, leadProgressSummary } from "./LeadProgress.js";
import { deriveRootDelivery, describeContextMismatch, rootResultStatusBadge } from "./RootDeliveryReview.js";
import { deliveryChildRows, optionalAdoption, rootAcceptanceBlockers, rootReviewGate, reviewableDelivery } from "./rootDeliveryReviewState.js";

const now = "2026-12-08T12:00:00.000Z";
const makeTask = (overrides: Partial<Task>): Task => ({
  id: "task-1",
  title: "先来10关策划与波次数值",
  workspaceId: "ws-1",
  topicId: "topic-1",
  column: "review",
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  ...overrides,
});

const makeResult = (overrides: Partial<TaskResult>): TaskResult => ({
  id: "res-1",
  taskId: "root",
  sessionId: "sess-1",
  managerTaskId: null,
  summary: "已完成前 10 关配置",
  verification: "校验通过",
  state: "submitted",
  createdAt: now,
  updatedAt: now,
  ...overrides,
});

const makeDelivery = (root: Task, tasks: Task[], results: TaskResult[], fields: Partial<TaskWorkflow> = {}) => {
  const workflow = { rootTaskId: root.id, decisions: [], deliveryIssues: [], results, ...fields };
  return { ...deriveRootDelivery(root, tasks, workflow), workflow, contextView: undefined, mismatch: "", error: "", refreshing: false, reload() {} };
};

describe("root acceptance gates", () => {
  it("distinguishes a local adoption from discarding the same delivery without acceptance", () => {
    const base = { fileCount: 1, digest: "source" };
    expect(rootResultStatusBadge(makeResult({ state: "manual", botDelivery: { ...base, status: "discarded" } }))).toEqual({ tone: "idle", text: "已放弃" });
    expect(rootResultStatusBadge(makeResult({ state: "accepted", reviewedBy: "user", botDelivery: { ...base, status: "adopted" } }))).toEqual({ tone: "accepted", text: "已采用" });
    expect(rootResultStatusBadge(makeResult({ state: "returned", botDelivery: { ...base, status: "pending" } })).text).toBe("已退回修改");
    expect(rootResultStatusBadge(makeResult({ state: "returned", chatRevision:true, review:"把卡背改成蓝灰色" }))).toEqual({tone:"idle",text:"已提出修改"});
    expect(rootResultStatusBadge(makeResult({ state: "returned", reopened: true, botDelivery: { ...base, status: "adopted" } })).text).toBe("重开前的交付");
    expect(rootResultStatusBadge(makeResult({ state: "manual" })).text).toBe("用户手动完成");
  });
  const root = makeTask({ id: "root", title: "主控", lead: true });
  const child = makeTask({ id: "child", title: "执行", managerTaskId: root.id, column: "done" });
  const accepted = makeResult({ id: "child-v1", taskId: child.id, managerTaskId: root.id, state: "accepted", reviewedBy: "manager" });

  it("keeps a delivered version complete before and after feedback, with local adoption separate", () => {
    const done = { ...root, column: "done" as const };
    const report = makeResult({ state:"delivered", botDelivery:{ status:"pending", fileCount:2, digest:"frozen" } });
    for (const recognizedAt of [undefined, now]) {
      const latest = { ...report, recognizedAt };
      const delivery = makeDelivery(done, [done], [latest]);
      expect(delivery.pendingReview).toBeNull();
      expect(reviewableDelivery(delivery, latest.id)).toBeNull();
      expect(optionalAdoption(delivery)).toBe(latest);
      expect(rootResultStatusBadge(latest)).toEqual({ tone:"idle", text:recognizedAt ? "已认可" : "已交付" });
    }
    for (const newer of [makeResult({ id:"v2", state:"delivered" }), makeResult({ ...report, reopened:true }), makeResult({ ...report, withdrawn:true })]) {
      expect(optionalAdoption(makeDelivery(done, [done], [report, newer]))).toBeNull();
    }
    expect(optionalAdoption(makeDelivery(root, [root], [report]))).toBeNull();
  });

  it("surfaces an in-flight preview, the previous return and all current deliveries without declaring final acceptance", () => {
    const worker = makeTask({ id: "worker", managerTaskId: root.id, column: "doing" });
    const pending = makeTask({ id: "check", managerTaskId: root.id });
    const later = "2026-12-08T12:05:00.000Z";
    const delivery = makeDelivery(root, [root, child, worker, pending], [
      accepted, makeResult({ id: "filter-v1", taskId: worker.id, managerTaskId: root.id, state: "returned", reviewedBy: "manager", review: "加强滤镜" }),
      makeResult({ id: "check-v1", taskId: pending.id, managerTaskId: root.id, summary: "性能测试" }),
    ], { runningProgress: { worker: { at: later, sessionId: "s", itemId: "preview", text: "新版已生成，尚未实测" } } });
    const session = { id: "s", kind: "main", taskId: worker.id, status: "running" } as Session;
    const rows = leadProgressRows(delivery, [session], null);
    expect(rows[0]).toMatchObject({ label: "执行中 · 上版退回", text: "新版已生成，尚未实测", at: later, accepted: false });
    expect(rows.find(r => r.task.id === child.id)).toMatchObject({ accepted: true, label: "已验收" });
    expect(rows.find(r => r.task.id === pending.id)).toMatchObject({ label: "待主控验收", text: "性能测试", accepted: false });
    expect(leadProgressRows(delivery, [], null).find(r => r.task.id === worker.id)).toMatchObject({ label: "已退回", text: "加强滤镜" });
  });

  it("never presents an obsolete, reassigned or merely finished result as accepted", () => {
    const rows = (result: TaskResult, staleResultIds?: string[]) => leadProgressRows(makeDelivery(root, [root, child], [result], { staleResultIds }), [], null);
    expect(rows(accepted, [accepted.id])[0]).toMatchObject({ accepted: false, label: "待复核" });
    expect(rows({ ...accepted, managerTaskId: "old" })[0]).toMatchObject({ accepted: false, text: "" });
    expect(rows({ ...accepted, state: "manual" })[0]?.accepted).toBe(false);
  });

  it("shows the unmet criterion on the current submission without carrying the blocker into a revision", () => {
    const item = { ...child, column: "review" as const };
    const result = makeResult({ taskId: item.id, managerTaskId: root.id });
    const row = (id: string) => leadProgressRows(makeDelivery(root, [root, item], [{ ...result, id }], { checkBlockers: { [result.id]: "缺少浏览器实测证据" } }), [], null)[0];
    expect(row(result.id)).toMatchObject({ label: "验收受阻", text: "缺少浏览器实测证据", accepted: false });
    expect(row("new")).toMatchObject({ label: "待主控验收", text: result.summary });
  });

  it("summarizes accepted, running, pending, blocked and awaiting root summary counts for the header capsule and sidebar", () => {
    const runningTask = makeTask({ id: "w-run", managerTaskId: root.id, column: "doing" });
    const blockedTask = makeTask({ id: "w-block", managerTaskId: root.id, column: "review" });
    const pendingTask = makeTask({ id: "w-pend", managerTaskId: root.id, column: "review" });
    const runningSession = { id: "s-run", kind: "main", taskId: runningTask.id, status: "running" } as Session;
    const delivery = makeDelivery(root, [root, child, runningTask, blockedTask, pendingTask], [
      accepted,
      makeResult({ id: "r-block", taskId: blockedTask.id, managerTaskId: root.id, state: "submitted" }),
      makeResult({ id: "r-pend", taskId: pendingTask.id, managerTaskId: root.id, state: "submitted" }),
    ], { checkBlockers: { "r-block": "缺少实测图" } });
    expect(leadProgressSummary(delivery, [runningSession], null)).toMatchObject({
      total: 4, accepted: 1, running: 1, blocked: 1, pending: 1, attentionCount: 2, awaitingSummary: false,
    });
    const activeRoot = { ...root, column: "doing" as const };
    const doneDelivery = makeDelivery(activeRoot, [activeRoot, child], [accepted]);
    expect(leadProgressSummary(doneDelivery, [], null)).toMatchObject({ total: 1, accepted: 1, awaitingSummary: true });
    expect(leadProgressSummary(makeDelivery(root, [root], []), [], null)).toBeNull();
  });

  it("preserves a reviewed completion archive and blocks a reopened, stale, or superseded child", () => {
    const archived = { ...child, archivedAt: now, completionArchived: true as const };
    const submission = makeResult({ includedResultIds: [accepted.id] });
    expect(rootAcceptanceBlockers(makeDelivery(root, [root, archived], [accepted, submission]))).toEqual([]);
    expect(rootAcceptanceBlockers(makeDelivery(root, [root, child], [accepted, submission], { staleResultIds: [accepted.id] }))).toEqual(["执行 · 交付依据或归属已失效，须由主控重新核对"]);
    const reopened = makeDelivery(root, [root, { ...child, column: "doing" }], [{ ...accepted, reopened: true, state: "returned" }, submission]);
    expect(rootAcceptanceBlockers(reopened)).toEqual(["执行 · 任务已重开，原交付已失效"]);
    const second = makeResult({ ...accepted, id: "child-v2" });
    expect(deliveryChildRows(makeDelivery(root, [root, child], [accepted, second, submission]))[0]).toMatchObject({ version: 2, originalVersion: 1, blocker: expect.stringContaining("已失效") });
  });

  it("blocks failed evidence and unaccepted children while leaving optional unverified and human checks visible", () => {
    const submission = makeResult({ acceptanceChecks: [
      { criterion: "真机", status: "failed", detail: "启动失败" },
      { criterion: "跑分", status: "unverified", detail: "范围外" },
      { criterion: "样式", status: "needs-human", detail: "确认布局" },
    ] });
    const pending = { ...accepted, state: "submitted" as const };
    const delivery = makeDelivery(root, [root, child], [pending, submission]);
    expect(rootAcceptanceBlockers(delivery)).toEqual(["主控 · 真机未通过", "执行 · 尚未由直属主控验收"]);
    expect(rootAcceptanceBlockers(makeDelivery(root, [root], [makeResult({ acceptanceChecks: submission.acceptanceChecks?.slice(1) })]))).toEqual([]);
    const missing = makeResult({ acceptanceChecks: [{ criterion: "编译", status: "verified", detail: " " }] });
    expect(rootAcceptanceBlockers(makeDelivery(root, [root], [missing]))).toEqual(["主控 · 编译缺少核验说明"]);
  });

  it("applies Host gates and continuations only to the version on screen", () => {
    const old = makeResult({ id: "v1" });
    const current = makeResult({ id: "v2" });
    const rootReviewGateFixture = { resultId: "v2", blockers: ["缺少必测证据"], nextTasks: [{ taskId: "next", title: "联调" }], continuationIds: ["grant"] };
    const delivery = makeDelivery(root, [root], [old, current], { rootReviewGate: rootReviewGateFixture });
    expect(reviewableDelivery(delivery, "v1")).toBeNull();
    expect(reviewableDelivery(delivery, "v2")).toBe(current);
    expect(rootReviewGate(delivery, "v1")).toBeUndefined();
    expect(rootReviewGate(delivery, "v2")).toEqual(rootReviewGateFixture);
    expect(rootAcceptanceBlockers(delivery)).toEqual(["缺少必测证据"]);
    expect(rootAcceptanceBlockers(makeDelivery(root, [root], [old], { rootReviewGate: rootReviewGateFixture }))).toEqual([]);
    const reopened = { ...root, column: "doing" as const };
    expect(reviewableDelivery(makeDelivery(reopened, [reopened], [old, current]), "v2")).toBeNull();
  });
});

describe("deriveRootDelivery", () => {
  it("uses the persisted version count when the task page only requested current results", () => {
    const root = makeTask({ id: "root", lead: true }), latest = makeResult({ id: "v27" });
    const delivery = makeDelivery(root, [root], [latest], { rootResultCount: 27 });
    expect(delivery.version).toBe(27);
    expect(delivery.pendingReview?.id).toBe("v27");
  });

  it("shows only current checks across levels and keeps missing or stale evidence visible", () => {
    const root = makeTask({ id: "root", lead: true });
    const mid = makeTask({ id: "mid", lead: true, managerTaskId: "root" });
    const leaf = makeTask({ id: "leaf", managerTaskId: "mid" });
    const workflow: TaskWorkflow = { rootTaskId:"root", decisions:[], deliveryIssues:[], results:[
      makeResult({ acceptanceChecks: [{ status: "needs-human", criterion: "真机", detail: "打开首页" }] }),
      makeResult({ taskId: "mid", managerTaskId:"root", id:"m" }),
      makeResult({ taskId: "leaf", managerTaskId:"mid", id:"old", acceptanceChecks:[{status:"failed",criterion:"旧",detail:"旧版"}] }),
      makeResult({ taskId: "leaf", managerTaskId:"mid", id:"new", acceptanceChecks:[{status:"unverified",criterion:"窄屏",detail:"待测"}] }),
    ] };
    const gaps = () => deliveryGaps({ ...deriveRootDelivery(root, [root,mid,leaf], workflow), workflow });
    expect(gapSummary(gaps())).toBe("1 项需人工复核 · 1 项未记录 · 1 项未验证");
    expect(gaps().at(-1)).toMatchObject({taskId:"leaf",detail:"窄屏 · 待测"});
    workflow.staleResultIds = ["new"];
    expect(gaps().at(-1)?.label).toBe("需重新核对");
  });
  it("folds only identical gaps while preserving the child source and separate causes", () => {
    const root = makeTask({ id: "root", lead: true });
    const child = makeTask({ id: "child", title: "检查键盘导航", managerTaskId: "root" });
    const check = { status: "unverified" as const, criterion: "键盘", detail: "未运行焦点测试" };
    const rows = deliveryGaps(makeDelivery(root, [root, child], [makeResult({ acceptanceChecks: [check] }),
      makeResult({ id: "c", taskId: child.id, managerTaskId: root.id, acceptanceChecks: [check, { ...check, detail: "未检查切回窗口" }] })]));
    expect(gapSummary(rows)).toBe("2 项未验证");
    expect(rows[0]?.sources).toEqual([{ taskId: "child", title: child.title }]);
    expect(rows[1]?.detail).toContain("未检查切回窗口");
  });
  it("drops pending prompts immediately when a standalone task opts out, even with stale workflow data", () => {
    const task = makeTask({ id: "root", commissionedWork: true });
    const workflow = { rootTaskId: null, results: [makeResult({})], decisions: [], deliveryIssues: [] };
    expect(deriveRootDelivery(task, [task], workflow).pendingReview?.id).toBe("res-1");
    const disabled = { ...task, commissionedReviewDisabled: true as const };
    expect(deriveRootDelivery(disabled, [disabled], workflow)).toMatchObject({ root: null, pendingReview: null });
    expect(rootResultStatusBadge(makeResult({ state: "returned", withdrawn: true }))).toEqual({ tone: "idle", text: "已撤回" });
  });

  it("ignores legacy pending deliveries on ordinary tasks with bot participation", () => {
    const task = makeTask({ id: "root", botParticipation: [{ id: "bot", name: "协作", workspaceId: "ws-1", sessionId: "s" }] });
    const workflow = { rootTaskId: task.id, results: [makeResult({})], decisions: [], deliveryIssues: [] };
    expect(deriveRootDelivery(task, [task], workflow)).toMatchObject({ root: null, pendingReview: null });
  });

  it("identifies pending root delivery, version count, and child latest results on root lead", () => {
    const root = makeTask({ id: "root", lead: true, leadMode: "local" });
    const worker = makeTask({ id: "worker", title: "第7-10关波次数值", managerTaskId: "root", column: "done" });
    const wf: TaskWorkflow = {
      rootTaskId: "root",
      results: [
        makeResult({ id: "r-worker", taskId: "worker", managerTaskId: "root", state: "accepted", reviewedBy: "manager" }),
        makeResult({ id: "r-v1", taskId: "root", managerTaskId: null, state: "returned", reviewedBy: "user", review: "第7关偏密" }),
        makeResult({ id: "r-v2", taskId: "root", managerTaskId: null, state: "submitted", summary: "第7关已降速 20%" }),
      ],
      decisions: [],
      deliveryIssues: [],
    };
    const summary = deriveRootDelivery(root, [root, worker], wf);
    expect(summary.isRoot).toBe(true);
    expect(summary.version).toBe(2);
    expect(summary.pendingReview?.id).toBe("r-v2");
    expect(summary.childLatest).toEqual([{ task: worker, result: wf.results[0] }]);
  });

  it("exposes root pending delivery on subordinate worker task so it can link back", () => {
    const root = makeTask({ id: "root", lead: true, leadMode: "local" });
    const worker = makeTask({ id: "worker", title: "第7-10关波次数值", managerTaskId: "root", column: "done" });
    const wf: TaskWorkflow = {
      rootTaskId: "root",
      results: [makeResult({ id: "r-v1", taskId: "root", managerTaskId: null, state: "submitted" })],
      decisions: [],
      deliveryIssues: [],
    };
    const summary = deriveRootDelivery(worker, [root, worker], wf);
    expect(summary.isRoot).toBe(false);
    expect(summary.root?.id).toBe("root");
    expect(summary.version).toBe(1);
    expect(summary.pendingReview?.id).toBe("r-v1");
    expect(summary.childLatest).toEqual([]);
  });

  it("labels manual and refiled reports separately from a user return", () => {
    const accepted = { state: "accepted" as const, review: "通过", reviewedAt: "2026-12-15T03:35:09Z" };
    const previous = makeResult({ state: "returned", review: "交付后任务重新开始，须重新提交验证和验收。", userReview: accepted, managerTaskId: null });
    expect(rootResultStatusBadge(previous).text).toBe("重开前的交付");
    expect(rootResultStatusBadge({ ...previous, reopened: true, userReview: undefined }).text).toBe("重开前的交付");
    expect(rootResultStatusBadge({ ...previous, state: "manual" }).text).toBe("用户手动完成");
  });

  it("clears pendingReview once accepted or returned", () => {
    const root = makeTask({ id: "root", lead: true, leadMode: "local" });
    const accepted = deriveRootDelivery(root, [root], {
      rootTaskId: "root",
      results: [makeResult({ state: "accepted", reviewedBy: "user" })],
      decisions: [],
      deliveryIssues: [],
    });
    expect(accepted.pendingReview).toBeNull();
    expect(rootResultStatusBadge(accepted.latestRootResult)).toEqual({ tone: "accepted", text: "用户已验收" });

    const returned = deriveRootDelivery(root, [root], {
      rootTaskId: "root",
      results: [makeResult({ state: "returned", reviewedBy: "user" })],
      decisions: [],
      deliveryIssues: [],
    });
    expect(returned.pendingReview).toBeNull();
    expect(rootResultStatusBadge(returned.latestRootResult)).toEqual({ tone: "returned", text: "已退回修改" });
  });

  it("reports shared context mismatch consistently with TaskWorkflow", () => {
    const result = makeResult({ contextBasis: { contextId: "ctx-1", version: 1 } });
    const matchingView = { binding: { contextId: "ctx-1", version: 1 }, validBinding: true } as unknown as SharedContextView;
    const outdatedView = { binding: { contextId: "ctx-1", version: 2 }, validBinding: true } as unknown as SharedContextView;
    expect(describeContextMismatch(result, matchingView)).toBe("");
    expect(describeContextMismatch(result, outdatedView)).toContain("不同");
  });
});
