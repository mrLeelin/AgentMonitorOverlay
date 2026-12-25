import { afterEach, expect, it, vi } from "vitest";
import type { TaskResult } from "@amo-studio/protocol";
import * as repo from "../repository/review-repository.js";
import * as history from "../repository/git.js";
import * as layout from "../unityproject/unity-layout.js";
import * as merge from "./plane-original-review-git.js";
import { PlaneOriginalReviews } from "./plane-original-review.js";
import { HostError } from "../../core/shared.js";
import { PlaneBotJobs } from "./plane-bot-jobs.js";

afterEach(() => { vi.restoreAllMocks(); });

// Exercise the Host's real preparation, notification and lead actions without opening a project or a session.
function fixture() {
  const scope = { id: "job", taskId: "root", path: "fixture", planHash: "plan", base: "0".repeat(40) };
  const job = { id: scope.id, root_task_id: scope.taskId, use_worktree: 1, item_data: "{}" };
  const paths = ["A.cs", "B [1].cs", "C.cs"];
  const messages = new Map<string, string>(), results: TaskResult[] = [];
  const workers: TaskResult[] = [];
  const origins = new Map<string, string>();
  let target = "", saved = "", files: merge.ReviewResolution[] = [];
  vi.spyOn(repo, "reviewRef").mockReturnValue(scope.base);
  vi.spyOn(layout, "resolveUnityLayout").mockReturnValue(undefined);
  vi.spyOn(merge, "fixturePaths").mockReturnValue([]);
  vi.spyOn(merge, "reviewOrigin").mockImplementation(async () => target);
  const read = vi.spyOn(history, "git").mockImplementation(async (_, args) => {
    const contents = origins.get(args[args.indexOf("--") - 1]!);
    if (!contents) throw new Error("target unavailable");
    return paths.map((path, i) => "100644 blob " + contents[i]!.repeat(40) + "\t" + path + "\0").join("");
  });
  const freeze = vi.spyOn(merge, "prepareReviewCommit").mockImplementation(async (...args) => {
    if (!args[7]) throw new merge.ReviewMergeConflict(files, paths);
    return "f".repeat(40);
  });
  const store = {
    db: { isOpen: true, prepare: () => ({ get: () => job }) },
    getKv: (key: string) => key.startsWith("task.execution-permission:") ? { value: key.endsWith(":worker") ? "workspace-write" : "read-only" } :
      key.startsWith("plane-bot.shared-unity:") ? { value: "2" } : saved ? { value: saved } : undefined,
    listTasks: () => [{ id: scope.taskId, lead: true }, { id: "worker", managerTaskId: scope.taskId }, { id: "reader", managerTaskId: scope.taskId }],
    setKv: (_: string, value: string) => { saved = value; },
    getItem: (id: string) => messages.get(id),
  };
  const term = { taskId: scope.taskId, sessionId: "lead" };
  const host = {
    store, requireTeamTasks() {}, teamTasksEnabled: () => true,
    sessions: { inbox: { put: async (_: string, text: string, _unused: unknown, key: string) => messages.set(key, text) } },
    botLeads: { currentTerm: () => term, assertManagementSession: () => term },
    orchestration: { deliveryDecisions: () => [], results: (id: string) => id === scope.taskId ? results : id === "worker" ? workers : [], assertUserAcceptance: vi.fn(),
      recordPlaneBotVerification: (_: string, id: string, _doc: unknown, review: string) => {
        expect(id).toBe(results.at(-1)!.id);
        Object.assign(results.at(-1)!, { state: "returned", review });
      } },
  };
  const unity = { latestRun: vi.fn(), proof: vi.fn(), botOutcome: vi.fn(), sameTreeFailedRun: vi.fn(),
    failedBotRuns: () => [], botEditor: () => "editor", enqueue: vi.fn((_candidate: unknown) => "next-run") };
  const reviews = new PlaneOriginalReviews(host as unknown as ConstructorParameters<typeof PlaneOriginalReviews>[0], () => {},
    undefined, undefined, (s, result, files): string | undefined => jobs.reportedCandidate(s.id, s.taskId, result, files));
  const jobs = Object.assign(Object.create(PlaneBotJobs.prototype), {
    host, originalReviews: reviews, originalScope: () => scope, taskJob: () => job, sameAccount: () => true, canVerifyUnity: () => true,
    botUnityReport: () => true,
  });
  Object.defineProperties(jobs, { running: { value: true }, verification: { value: { reviews: unity } } });
  const notify = () => jobs.notifyUnityBot(job, results.at(-1));
  async function submit(id: string, head: string, remote: string, local: string, worker = id, reader = id) {
    target = head.repeat(40);
    origins.set(target, remote);
    files = paths.map((path, i) => ({ path, blob: local[i]!.repeat(40) }));
    const tree = { sessionId: "session", cwd: "shared", baseCommit: scope.base, changedPaths: paths, changeDigest: local };
    if (workers.at(-1)?.id !== "worker-" + worker) workers.push({ id: "worker-" + worker, taskId: "worker", state: "accepted",
      planePlanHash: scope.planHash, worktrees: [{ ...tree, taskId: "worker" }] } as TaskResult);
    results.push({ id, taskId: scope.taskId, state: "submitted", planePlanHash: scope.planHash, planeBotVerification: {},
      planeWorkerResultIds: ["reader-" + reader, "worker-" + worker],
      worktrees: [{ ...tree, taskId: "reader", resultId: "reader-" + reader }] } as TaskResult);
    await reviews.prepare(scope, id, "main", results.length > 1);
    await notify();
    return reviews.conflictReview(scope, id)!;
  }
  const act = (action: string, fields: object = {}) => jobs.verifyUnityByBot("lead", { action, resultId: results.at(-1)!.id, target, ...fields });
  return { submit, act, notify, read, freeze, messages, results, jobs, unity, check: host.orchestration.assertUserAcceptance,
    retry: async () => { await reviews.prepare(scope, results.at(-1)!.id, undefined, true); await notify(); },
    saved: () => JSON.parse(saved),
    legacyBlock: () => {
      const { scope, branch, resultId, target, localTip } = JSON.parse(saved);
      saved = JSON.stringify({ scope, branch, resultId, target, localTip, state: "blocked",
        message: "本任务或下辖还有未处理的业务问题，请先解决再交付。" });
    },
    setTarget: (value: string, contents: string) => { target = value; origins.set(target, contents); } };
}

it("keeps the repair baseline across unrelated upstream commits, but requires fresh confirmation and evidence", async () => {
  const f = fixture();
  const first = await f.submit("first", "1", "abc", "123");
  await expect(f.act("resolve-conflicts", { files: first.files })).rejects.toThrow("先让原执行卡");
  await f.act("rework-conflicts");
  const revised = await f.submit("second", "2", "abc", "456");
  expect(revised.revised).toBe(true);
  expect([...f.messages.values()].at(-1)).toContain("action=resolve-conflicts");
  await expect(f.act("resolve-conflicts", { files: revised.files, target: first.target })).rejects.toThrow();
  await expect(f.act("resolve-conflicts", { files: first.files })).rejects.toThrow();
  await f.act("resolve-conflicts", { files: revised.files });
  expect(f.saved()).toMatchObject({ state: "ready", target: revised.target });
  expect(f.saved().evidence).toBeUndefined();
  expect(f.freeze.mock.calls.at(-1)![7]).toEqual(revised.files);
  await f.submit("third", "3", "abc", "456");
  expect(f.freeze.mock.calls.at(-1)![7]).toBeUndefined();
  expect(f.saved().state).toBe("blocked");
});

it("resets only changed upstream paths and fails closed on unreadable origins", async () => {
  const f = fixture();
  await f.submit("one", "1", "abc", "123");
  await f.act("rework-conflicts");
  const partial = await f.submit("two", "2", "adc", "456");
  expect(f.saved().conflicts.original.map((entry: merge.ReviewResolution) => entry.blob[0])).toEqual(["1", "5", "3"]);
  expect(partial.revised).toBe(false);
  await expect(f.act("resolve-conflicts", { files: partial.files.map(file => ({ ...file, reason: "checked" })) })).rejects.toThrow();
  await f.act("rework-conflicts");
  expect((await f.submit("three", "2", "adc", "476")).revised).toBe(true);
  await f.act("rework-conflicts");
  f.read.mockRejectedValue(new Error("unavailable"));
  const next = await f.submit("four", "3", "adc", "987");
  expect(next.revised).toBe(false);
  expect(f.saved().conflicts.original).toEqual(next.files);
});

it("halts identical rework even under new result ids and requires exact per-file evidence before re-freezing", async () => {
  const f = fixture();
  await f.submit("one", "1", "abc", "123");
  await f.act("rework-conflicts");
  const repeated = await f.submit("two", "1", "abc", "123");
  await f.notify();
  expect(f.messages.size).toBe(2);
  expect(f.saved().message).toContain("连续 2 轮");
  expect(f.saved().message).toContain("已暂停重复返工");
  const notice = [...f.messages.values()].at(-1)!;
  expect(notice).toContain("停止重复返工");
  expect(notice).not.toContain("向用户报告阻塞");
  expect(notice).not.toContain("先调用 team_unity_verification(action=rework-conflicts");
  await expect(f.act("rework-conflicts")).rejects.toThrow("重复");
  expect(f.results.at(-1)?.state).toBe("submitted");
  const files = repeated.files.map(file => ({ ...file, reason: file.path + " 保留远端校验，工作版只在校验后记录事件" }));
  for (const invalid of [repeated.files, files.slice(1), [files[0], files[0], files[2]], files.map(file => ({ ...file, reason: " " }))])
    await expect(f.act("resolve-conflicts", { files: invalid })).rejects.toThrow();
  expect(f.freeze).toHaveBeenCalledTimes(2);
  await f.act("resolve-conflicts", { files });
  expect(f.saved().conflicts.confirmedBy).toBe("lead");
  expect(f.saved().conflicts.evidence).toEqual(files);
  expect(f.saved().state).toBe("ready");
});

it("does not count a read-only resubmission as worker evidence; partial repairs require explanations for untouched paths", async () => {
  const f = fixture();
  await f.submit("one", "1", "abc", "123");
  await f.act("rework-conflicts");
  const replay = await f.submit("two", "1", "abc", "123", "one");
  await expect(f.act("resolve-conflicts", { files: replay.files.map(file => ({ ...file, reason: "已对照" })) })).rejects.toThrow();
  await expect(f.act("rework-conflicts")).rejects.toThrow("重复");
  await f.act("rework-conflicts", { repair: { path: "A.cs", reason: "缺少执行卡对入口的核对" } });
  const partial = await f.submit("three", "1", "abc", "453");
  const files = partial.files.map((file, i) => i === 2 ? { ...file, reason: "原有分支保留了远端取消逻辑" } : file);
  await expect(f.act("resolve-conflicts", { files: partial.files })).rejects.toThrow();
  f.setTarget("2".repeat(40), "abc");
  await expect(f.act("resolve-conflicts", { target: partial.target, files })).rejects.toThrow("远端已变化");
  expect(f.saved()).toMatchObject({ target: "2".repeat(40), state: "blocked" });
  expect(f.saved().conflicts.confirmedBy).toBeUndefined();
  expect(f.freeze.mock.calls.at(-1)![7]).toBeUndefined();
  await f.act("resolve-conflicts", { files });
  expect(f.saved().state).toBe("ready");
});

it("refreshes a moving origin before a return and stops repeated rework without losing the reviewable submission", async () => {
  const f = fixture();
  const initial = await f.submit("one", "1", "abc", "123");
  f.setTarget("2".repeat(40), "abc");
  await expect(f.act("rework-conflicts", { target: initial.target })).rejects.toThrow("远端已变化");
  expect(f.check).toHaveBeenLastCalledWith("root", "one", "lead");
  expect(f.saved().conflicts).toMatchObject({ target: "2".repeat(40), sameRounds: 1 });
  expect(f.results.at(-1)?.state).toBe("submitted");
  await f.act("rework-conflicts");
  await f.submit("two", "3", "abc", "123");
  await expect(f.act("rework-conflicts", { repair: { path: "other.cs", reason: "unknown" } })).rejects.toThrow("路径");
  const repair = { path: "A.cs", reason: "检查遗漏的取消分支" };
  await f.act("rework-conflicts", { repair });
  const third = await f.submit("three", "4", "abc", "123");
  expect(third).toMatchObject({ sameRounds: 3, canResolve: true });
  await expect(f.act("rework-conflicts", { repair })).rejects.toThrow("三轮");
  expect(f.results.at(-1)?.state).toBe("submitted");
  expect([...f.messages.values()].at(-1)).toContain("已暂停再次退回");
});

it("preserves the repair baseline while the submitting turn is settling", async () => {
  const f = fixture();
  await f.submit("one", "1", "abc", "123");
  await f.act("rework-conflicts");
  f.check.mockImplementationOnce(() => { throw new Error("执行任务仍在工作"); });
  await f.submit("two", "2", "abc", "456");
  expect(f.messages.size).toBe(1);
  await f.retry();
  expect(f.saved().conflicts.original.map((file: merge.ReviewResolution) => file.blob[0])).toEqual(["1", "2", "3"]);
  expect([...f.messages.values()].at(-1)).toContain("action=resolve-conflicts");
});

it("keeps a confirmed candidate when a decision arrives during re-preparation, then rechecks the actual new target", async () => {
  const f = fixture();
  await f.submit("one", "1", "abc", "123");
  await f.act("rework-conflicts");
  const revised = await f.submit("two", "1", "abc", "456");
  await f.act("resolve-conflicts", { files: revised.files });
  const original = f.saved();
  expect(original.state).toBe("ready");
  vi.mocked(repo.reviewRef).mockReturnValue("2".repeat(40));
  f.setTarget("2".repeat(40), "abc");
  f.check.mockImplementationOnce(() => { throw new HostError("conflict", "本任务或下辖还有未处理的业务问题，请先解决再交付。"); });
  await f.retry();
  expect(f.saved()).toEqual(original);
  await f.retry();
  expect(f.saved()).toMatchObject({ state: "blocked", target: "2".repeat(40) });
  expect(f.saved().conflicts.confirmedBy).toBeUndefined();
  expect([...f.messages.values()].at(-1)).toContain("action=resolve-conflicts");
});

it("delivers one recovery notice even when the old conflict used the same target and result id", async () => {
  const f = fixture();
  await f.submit("same", "1", "abc", "123");
  expect(f.messages.size).toBe(1);
  f.legacyBlock();
  await f.retry();
  await f.notify();
  await f.retry();
  expect(f.messages.size).toBe(2);
  expect([...f.messages.values()].at(-1)).toContain("待决已清空");
});

it("recovers a fourth-round human review after a restart and queues only the explicitly rechecked version", async () => {
  const f = fixture();
  await f.submit("one", "1", "abc", "123");
  await f.act("rework-conflicts");
  await f.submit("two", "2", "abc", "123");
  await f.act("rework-conflicts", { repair: { path: "A.cs", reason: "核对远端校验" } });
  const third = await f.submit("three", "3", "abc", "123");
  const files = third.files.map(file => ({ ...file, reason: file.path + " 保留远端校验并记录本单事件" }));
  await f.act("resolve-conflicts", { files });
  const prior = f.results.at(-1)!;
  Object.assign(prior, { state: "returned", reviewedBy: "user", userReview: { state: "returned", review: "复查范围" },
    planeBotVerification: { documentId: "report" } });
  const old = f.saved().commit;
  const fourth = await f.submit("four", "4", "abc", "123", "three", "three");
  expect(fourth).toMatchObject({ sameRounds: 4, canResolve: false });
  const key = "plane-origin-conflict:four:" + fourth.target + ":lead";
  expect(f.messages.get(key)).toContain("停止重复返工");
  expect(f.messages.get(key)).toContain("向用户报告阻塞");
  const current = f.results.at(-1)!;
  Object.assign(current, { unityPlayModeTest: "Tests.Play", acceptanceChecks: [{ criterion: "检查交付范围" }] });
  // Restore the previous report, private pin and Git objects after the original blocked notice.
  f.unity.latestRun.mockImplementation((_job, _task, id) => id === prior.id ?
    { id: "run", resultId: id, state: "ready", commit: old, video: true } : undefined);
  f.unity.proof.mockReturnValue({ tested: "recorded" });
  f.jobs.botUnityReport = (_job: string, id: string, commit: string) => id === prior.id && commit === old ?
    { docId: "report", runId: "run", planHash: "plan", passed: true } : undefined;
  vi.mocked(repo.reviewRef).mockImplementation((_, ref) => ref === old + "^" ? third.target :
    ref?.startsWith("refs/amo/") ? old : "0".repeat(40));
  vi.spyOn(repo, "reviewRoot").mockReturnValue("fixture");
  vi.spyOn(repo, "reviewGit").mockImplementation((_, args) => {
    const ref = args[args.indexOf("--") - 1];
    return files.map(({ path, blob }, i) => "100644 blob " + (ref === old ? blob : "abc"[i]!.repeat(40)) + "\t" + path + "\0").join("");
  });
  const deliveries = vi.spyOn(f.jobs.host.sessions.inbox, "put");
  await f.retry();
  await f.retry();
  expect(deliveries).toHaveBeenCalledTimes(1);
  expect([...f.messages.keys()].filter(id => id.startsWith(key))).toEqual([key, key + ":recheck"]);
  const notice = f.messages.get(key + ":recheck")!;
  expect(notice).toContain("action=resolve-conflicts");
  expect(notice).not.toMatch(/实测失败|向用户报告阻塞/);
  expect(await f.act("status")).toMatchObject({ state: "blocked", conflicts: { canResolve: true, priorCandidate: old,
    needsReason: files.map(file => file.path) } });
  await expect(f.act("rework-conflicts")).rejects.toThrow("三轮");
  await expect(f.act("resolve-conflicts", { files: fourth.files })).rejects.toThrow("reason");
  await expect(f.act("resolve-conflicts", { files: files.slice(1) })).rejects.toThrow();
  f.unity.proof.mockReturnValueOnce(undefined);
  await expect(f.act("resolve-conflicts", { files })).rejects.toThrow();
  expect(f.unity.enqueue).not.toHaveBeenCalled();
  const next = "9".repeat(40);
  f.freeze.mockResolvedValueOnce(next);
  await f.act("resolve-conflicts", { files });
  expect(f.saved()).toMatchObject({ state: "ready", commit: next, conflicts: { evidence: files } });
  expect(f.saved().evidence).toBeUndefined();
  expect(current.planeBotVerification).toEqual({});
  expect(f.unity.enqueue).toHaveBeenCalledTimes(1);
  expect(f.unity.enqueue.mock.calls[0]?.[0]).toMatchObject({ resultId: current.id, commit: next });
});
