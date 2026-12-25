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
    orchestration: { results: () => [result], recordPlaneBotVerification: record } };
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
