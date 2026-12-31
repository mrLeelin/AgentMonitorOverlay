import { expect, it, vi } from "vitest";
import { PlaneBotJobs } from "./plane-bot-jobs.js";
import { PlaneOriginalReviews } from "./plane-original-review.js";
import { teamTasksTools } from "./mcp.js";

function fixture() {
  const commit = "c".repeat(40), target = "d".repeat(40);
  const scope = { taskId: "root", id: "job", planHash: "plan", path: "unused", base: target };
  const result = { id: "current", taskId: "root", state: "submitted", planePlanHash: "plan", planeBotVerification: {} as { documentId?: string },
    unityPlayModeTest: undefined as string | undefined, acceptanceChecks: [{ criterion: "功能" }] };
  const review = { resultId: result.id, state: "ready", target, commit, evidence: undefined as unknown };
  const term = { taskId: "root", sessionId: "lead" };
  const record = vi.fn(() => { result.state = "returned"; });
  const assertCandidate = vi.fn();
  const latestRun = vi.fn<() => unknown>(() => undefined);
  const store = { getTask: () => ({}), getSession: () => ({ taskId: "root" }) };
  const host = { store, requireTeamTasks() {}, teamTasksEnabled: () => true,
    botLeads: { assertManagementSession: () => term },
    orchestration: { singleOrderWorker: () => undefined, deliveryDecisions: () => [], results: () => [result], recordPlaneBotVerification: record } };
  const fixtures = { target, fixturePaths: ["Client/Assets/Spec/Tests"], assemblies: [], source: "gitignore" };
  const jobs = Object.assign(Object.create(PlaneBotJobs.prototype), {
    host, originalScope: () => scope, taskJob: () => ({ id: "job", item_data: "{}" }), canVerifyUnity: () => true,
    originalReviews: { view: () => review, freezeDuration: () => 0, assertUnityCandidate: assertCandidate, fixtureScope: () => undefined },
    botUnityReport: () => undefined, unityFixtures: async () => fixtures,
  });
  Object.defineProperty(jobs, "unityReviews", { value: { latestRun, botOutcome: async () => undefined } });
  const service = { ...host, teamTasks: { planeBots: jobs } };
  const tool = teamTasksTools({ service, caller: { sessionId: "lead" } } as unknown as Parameters<typeof teamTasksTools>[0]).find(t => t.name === "team_unity_verification")!;
  const send = (fields: object = {}) => tool.run({ action: "rework-entry", resultId: result.id, commit, ...fields });
  return { send, tool, record, review, result, latestRun, assertCandidate, fixtures, commit, jobs };
}

it("exposes fixture policy to a planning lead without running Unity and returns only the matching unstarted candidate", async () => {
  const f = fixture();
  const plan = await f.tool.run({ action: "plan", checks: ["source"] });
  expect(JSON.parse(plan.content[0]!.text)).toMatchObject({ launches: 0, fixtures: f.fixtures });
  expect(JSON.parse((await f.tool.run({ action: "status" })).content[0]!.text)).toMatchObject({ fixtures: f.fixtures, canReworkEntry: true });
  const retry = await f.send();
  expect(retry.isError, retry.content[0]?.text).not.toBe(true);
  expect(JSON.parse(retry.content[0]!.text)).toMatchObject({ state: "returned", resultId: "current", commit: f.commit });
  expect(f.assertCandidate).toHaveBeenCalledWith(expect.objectContaining({ taskId: "root" }), "current", f.commit, "lead");
  expect(f.record).toHaveBeenCalledWith("root", "current", undefined, expect.stringContaining("PlayMode"));
  expect((await f.send()).isError).toBe(true);
  expect(f.record).toHaveBeenCalledTimes(1);
  expect(JSON.parse((await f.tool.run({ action: "status" })).content[0]!.text)).toMatchObject({ state: "returned", fixtures: f.fixtures, canReworkEntry: false });
});

it("cannot return a candidate when the directory is unknown or a run starts during fixture lookup", async () => {
  const f = fixture();
  f.jobs.unityFixtures = async () => ({ fixturePaths: [], blocked: "未确认隔离范围" });
  expect((await f.send()).isError).toBe(true);
  f.jobs.unityFixtures = async () => {
    f.latestRun.mockReturnValue({ state: "queued" });
    return f.fixtures;
  };
  expect((await f.send()).isError).toBe(true);
  expect(f.record).not.toHaveBeenCalled();
});

it("reports a stale decision block as pending recovery and refuses to use the superseded commit", async () => {
  const f = fixture();
  Object.assign(f.review, { state: "blocked", commit: undefined, message: "本任务或下辖还有未处理的业务问题，请先解决再交付。" });
  const schedule = f.jobs.scheduleOriginalReview = vi.fn();
  const status = JSON.parse((await f.tool.run({ action: "status" })).content[0]!.text);
  expect(status).toMatchObject({ state: "pending", resultId: "current", canReworkEntry: false });
  expect(status.message).toContain("待决已清空");
  expect(schedule).toHaveBeenCalledTimes(1);
  expect((await f.send()).content[0]!.text).toContain("最新候选");
  expect(f.record).not.toHaveBeenCalled();
});

it("does not reopen stale, active, tested, reported or already configured deliveries for entry repair", async () => {
  const f = fixture();
  expect((await f.send({ resultId: "old" })).isError).toBe(true);
  expect((await f.send({ commit: "a".repeat(40) })).isError).toBe(true);
  for (const state of ["queued", "playing", "ready", "failed"]) {
    f.latestRun.mockReturnValue({ state });
    expect((await f.send()).isError).toBe(true);
  }
  f.latestRun.mockReturnValue(undefined);
  f.review.evidence = {};
  expect((await f.send()).isError).toBe(true);
  f.review.evidence = undefined;
  f.result.planeBotVerification.documentId = "reported";
  expect((await f.send()).isError).toBe(true);
  f.result.planeBotVerification.documentId = undefined;
  f.result.unityPlayModeTest = "Suite.Test.Existing";
  expect((await f.send()).isError).toBe(true);
  f.result.unityPlayModeTest = undefined;
  f.review.state = "blocked";
  expect((await f.send()).isError).toBe(true);
  expect(f.record).not.toHaveBeenCalled();
});

it("only offers the reported integrated version of the same project and branch as a fixture reference", () => {
  const scope = { workspaceId: "work", taskId: "current", id: "job", path: "repo", base: "base", planHash: "current-plan" };
  const old = { id: "old-job", root_task_id: "old-task", approved_plan_hash: "old-plan", sent_result_id: "delivered" };
  const all = vi.fn(() => [old]);
  const review = { scope: { ...scope, taskId: old.root_task_id, id: old.id, planHash: old.approved_plan_hash },
    commit: "a".repeat(40), state: "integrated", branch: "main", fixtures: ["Tests"], resultId: old.sent_result_id };
  const store = { db: { prepare: () => ({ all }) }, getKv: () => ({ value: JSON.stringify(review) }) };
  const reviews = new PlaneOriginalReviews({ store } as unknown as ConstructorParameters<typeof PlaneOriginalReviews>[0], () => {});
  const references = () => reviews.fixtureHistory(scope, "owner", "main");
  expect(references()).toEqual([review.commit]);
  expect(all).toHaveBeenCalledWith("owner", "work", "repo", "main", "job");
  for (const change of [{ state: "ready" }, { branch: "other" }, { resultId: "unreported" }, { fixtures: [] },
    { scope: { ...review.scope, workspaceId: "other" } }, { scope: { ...review.scope, path: "other" } }]) {
    const original = { ...review };
    Object.assign(review, change);
    expect(references()).toEqual([]);
    Object.assign(review, original);
  }
});

it("binds an upstream conflict comparison to the previous run, its failure report and repair scope", () => {
  const f = fixture();
  f.result.state = "returned";
  const run = { id: "run", resultId: f.result.id, state: "failed", commit: f.commit };
  const report = { runId: run.id, docId: "failed", passed: false, planHash: "plan", repairPaths: ["Tests/Probe.cs"] };
  Object.defineProperty(f.jobs, "verification", { value: { reviews: { latestRun: f.latestRun } } });
  f.latestRun.mockReturnValue(run);
  f.result.planeBotVerification.documentId = report.docId;
  f.jobs.botUnityReport = vi.fn(() => report);
  const compare = () => f.jobs.reportedCandidate("job", "root", f.result, [{ path: "A.cs" }]);
  expect(compare()).toBe(f.commit);
  expect(f.latestRun).toHaveBeenCalledWith("job", "root", f.result.id);
  expect(f.jobs.botUnityReport).toHaveBeenCalledWith("job", f.result.id, run.commit);
  for (const override of [{ runId: "old" }, { docId: "other" }, { planHash: "old" }, { passed: true },
    { repairPaths: [] }, { repairPaths: ["A.cs"] }, { repairPathCorrections: [{ repairPaths: ["A.cs"] }] }]) {
    f.jobs.botUnityReport.mockReturnValueOnce({ ...report, ...override });
    expect(compare()).toBeUndefined();
  }
  f.jobs.botUnityReport.mockReturnValueOnce(undefined);
  expect(compare()).toBeUndefined();
  for (const override of [{ failureStage: "environment" }, { state: "queued" }, { state: "playing" }]) {
    f.latestRun.mockReturnValueOnce({ ...run, ...override });
    expect(compare()).toBeUndefined();
  }
});

it("only offers an intact passing run for a human return or a rebase of its own submission", () => {
  const f = fixture();
  const run = { id: "run", resultId: f.result.id, state: "ready", commit: f.commit, video: true };
  const report = { runId: run.id, docId: "verified", passed: true, planHash: "plan" };
  const proof = vi.fn<() => unknown>(() => ({ tested: "recorded" }));
  Object.defineProperty(f.jobs, "verification", { value: { reviews: { latestRun: f.latestRun, proof } } });
  f.latestRun.mockReturnValue(run);
  f.jobs.botUnityReport = vi.fn(() => report);
  const returned = { ...f.result, planeBotVerification: { documentId: report.docId }, state: "returned",
    reviewedBy: "user", userReview: { state: "returned", review: "复查交付范围" } };
  const compare = (changes = {}) => f.jobs.reportedCandidate("job", "root", { ...returned, ...changes }, [{ path: "A.cs" }]);
  expect(compare()).toBe(f.commit);
  expect(proof).toHaveBeenCalledWith({ jobId: "job", taskId: "root", resultId: f.result.id, commit: f.commit });
  expect(compare({ state: "submitted", reviewedBy: undefined, userReview: undefined })).toBe(f.commit);
  for (const change of [{ state: "accepted" }, { userReview: undefined }, { reviewedBy: "manager" }, { reviewedBy: undefined },
    { userReview: { state: "accepted" } }, { withdrawn: true }, { reopened: true }, { managerTaskId: "other" }, { taskId: "other" }])
    expect(compare(change)).toBeUndefined();
  for (const change of [{ state: "failed" }, { state: "opening" }, { resultId: "other" }, { failureStage: "environment" }]) {
    f.latestRun.mockReturnValueOnce({ ...run, ...change });
    expect(compare()).toBeUndefined();
  }
  for (const change of [{ runId: "old" }, { docId: "other" }, { planHash: "old" }, { passed: false, repairPaths: ["Tests/Probe.cs"] }]) {
    f.jobs.botUnityReport.mockReturnValueOnce({ ...report, ...change });
    expect(compare()).toBeUndefined();
  }
  proof.mockReturnValueOnce(undefined);
  expect(compare()).toBeUndefined();
  f.jobs.botUnityReport.mockReturnValueOnce(undefined);
  expect(compare()).toBeUndefined();
});
