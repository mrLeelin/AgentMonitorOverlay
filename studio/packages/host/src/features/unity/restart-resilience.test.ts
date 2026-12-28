import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { REVIEW_RUNS_KEY, reviewCheckoutRoot } from "../../store/review-checkouts.js";
import { Store } from "../../store/store.js";
import { pauseUnity } from "./acceptance-settings.js";
import { BackgroundUnity } from "./background.js";
import { bindUnityTestPlugin } from "./plugin.test-support.js";
import { runUnityReviewProcess, type UnityLaunch } from "./shared-process.js";
import { SharedUnityReviews, type UnityReviewRun } from "./shared-review.js";

// Test the actual in-process owner and scheduler without opening an Editor or taking the machine's lease.
vi.mock("./shared-process.js", () => ({ runUnityReviewProcess: vi.fn(), readUnityChecks: vi.fn() }));

let root: string, store: Store, plugin: ReturnType<typeof bindUnityTestPlugin>, queue: SharedUnityReviews, ordersAttached: boolean;

beforeEach(() => {
  vi.useFakeTimers();
  root = mkdtempSync(join(tmpdir(), "amo-unity-restart-"));
  store = new Store(join(root, "studio.db"));
  plugin = bindUnityTestPlugin(store);
  ordersAttached = true;
  queue = new SharedUnityReviews(() => store, () => true, () => {}, () => true, undefined, row => !!row.executionSessionId || ordersAttached);
  vi.spyOn(BackgroundUnity.prototype, "reserve").mockResolvedValue("另一工作台正在使用后台 Unity。");
});

afterEach(async () => {
  await queue.stop();
  await plugin.stop();
  store.close();
  vi.mocked(runUnityReviewProcess).mockReset();
  vi.restoreAllMocks();
  vi.useRealTimers();
  removeTempDir(root);
});

function persist(change: Partial<UnityReviewRun> = {}) {
  const row: UnityReviewRun = {
    key: "test", id: "run", taskId: "task", resultId: "result", executionSessionId: "local", jobId: "job",
    path: root, item: "后台验收", mode: "compile", seconds: 20, commit: "a".repeat(40), editor: join(root, "Unity.exe"),
    state: "opening", requested: "background", requestSource: "personal", routeRevision: 0, automated: true, queuedAt: Date.now() - 60_000,
    ...change,
  };
  if (row.state === "opening") row.started = Date.now() - 30_000;
  store.setKv(REVIEW_RUNS_KEY, JSON.stringify([row]));
  const dir = join(reviewCheckoutRoot(store), row.key, "runs", row.id);
  if (row.started) {
    mkdirSync(dir, { recursive: true });
    // New runners share the Host process. This PID is live even when the test has disappeared.
    writeFileSync(join(dir, "owner.json"), JSON.stringify({ pid: process.pid }));
  }
  return { row, dir };
}

function compileRecipe(): UnityLaunch["recipe"] {
  return { kind: "compile", args: ["-batchmode", "-projectPath", "$project", "-quit"], waitForCompletion: false };
}

function activeRun(row: UnityReviewRun, dir: string) {
  vi.mocked(runUnityReviewProcess).mockImplementationOnce(async (_, managed) => {
    if (!managed) throw new Error("Expected a Host-managed runner");
    await new Promise<void>(resolve => managed.signal.addEventListener("abort", () => resolve(), { once: true }));
  });
  const spec: UnityLaunch = { cwd: root, mode: "compile", editor: row.editor, runId: row.id, seconds: row.seconds, commit: row.commit, recipe: compileRecipe() };
  queue["background"].start(dir, row, spec);
}

it.each([
  [REVIEW_RUNS_KEY, "{", "截断的 JSON"],
  [REVIEW_RUNS_KEY, "{}", "错误的队列结构"],
  [REVIEW_RUNS_KEY, "[null]", "缺失的队列项"],
  [REVIEW_RUNS_KEY, '[{"key":"p","state":"queued"}]', "缺少运行号"],
  [REVIEW_RUNS_KEY, '[{"key":"p","id":"../escape","state":"opening"}]', "非法运行目录"],
  [REVIEW_RUNS_KEY, '[{"key":"../escape","id":"local","state":"opening"}]', "非法工程目录"],
  [REVIEW_RUNS_KEY, '[{"key":"p","id":"id","state":"queued"},{"key":"p","id":"id","state":"ready"}]', "冲突运行号"],
  ["unity.acceptance.settings", "{}", "损坏的前后台偏好"],
  ["unity.acceptance.standby", '{"enabled":true,"projectKey":"../other","revision":1}', "无效的常驻工程"],
  ["unity.acceptance.storage", "unknown", "未知的目录登记"],
])("isolates invalid Unity data (%s, %s, %s) from Host startup, retention and shutdown", async (key, value) => {
  persist({ state: "queued" });
  store.setKv(key, value);
  const recover = vi.spyOn(queue.snapshots, "recover");
  const plan = vi.fn(async () => compileRecipe());
  queue["recipe"] = plan;
  queue.resume();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(queue.summary()).toMatchObject({ state: "error", paused: true });
  expect(() => queue.consoleState()).toThrow(/Unity 验收/);
  await expect(queue.control({ action: "resume" })).rejects.toThrow(/Unity 验收/);
  expect(queue.hasActiveWork()).toBe(false);
  expect(queue.fenceRestart(true)).toBe(true);
  queue.fenceRestart(false);
  await queue.reclaimStorage(Date.now(), () => false, () => {}, true);
  expect(recover).not.toHaveBeenCalled();
  expect(plan).not.toHaveBeenCalled();
  expect(runUnityReviewProcess).not.toHaveBeenCalled();
  expect(store.getKv(key)?.value).toBe(value);
});

it("returns the lease if the queue becomes unreadable during asynchronous preparation", async () => {
  persist({ state: "queued" });
  const release = vi.spyOn(queue["background"], "release");
  queue["recipe"] = async () => compileRecipe();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.mocked(BackgroundUnity.prototype.reserve).mockImplementationOnce(async () => {
    store.setKv(REVIEW_RUNS_KEY, "[");
    return undefined;
  });
  queue.resume();
  await vi.advanceTimersByTimeAsync(3_000);
  expect(release).toHaveBeenCalledOnce();
  expect(queue.hasActiveWork()).toBe(false);
  expect(runUnityReviewProcess).not.toHaveBeenCalled();
  expect(store.getKv(REVIEW_RUNS_KEY)?.value).toBe("[");
});

it("does not expire an active in-process run just because the Editor has not written status yet", async () => {
  const { row, dir } = persist();
  activeRun(row, dir);
  queue.resume();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(queue.hasActiveWork()).toBe(true);
  expect(queue.consoleState().current?.id).toBe(row.id);
  expect(queue.consoleState().history).toHaveLength(0);
  expect(runUnityReviewProcess).toHaveBeenCalledOnce();
});

it.each(["missing", "truncated"])("releases the managed run when the Host PID is alive but the owner has gone and the terminal state is %s", async kind => {
  const { row, dir } = persist();
  if (kind === "truncated") writeFileSync(join(dir, "status.json"), '{"state":');
  queue.resume();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(queue.consoleState().history).toMatchObject([{ id: row.id, state: "failed", failureStage: "environment" }]);
  expect(queue.pluginBusy()).toBe(false);
  expect(queue.hasActiveWork()).toBe(false);
  expect(runUnityReviewProcess).not.toHaveBeenCalled();
});

it("records a cancellation, not a permanent stopping state or a relaunch, when the runner cannot publish its last message", async () => {
  const { row, dir } = persist();
  activeRun(row, dir);
  queue.resume();
  await vi.advanceTimersByTimeAsync(0);
  await queue.control({ action: "stop", runId: row.id });
  await vi.advanceTimersByTimeAsync(15_000);
  const result = queue.consoleState();
  expect(result.paused).toBe(true);
  expect(result.current).toBeUndefined();
  expect(result.history).toMatchObject([{ id: row.id, state: "failed", failureStage: "environment", canceled: true, message: expect.stringContaining("取消") }]);
  expect(queue.pluginBusy()).toBe(false);
  expect(queue.hasActiveWork()).toBe(false);
  expect(runUnityReviewProcess).toHaveBeenCalledOnce();
});

it("keeps the Host alive between attempts to acquire the background slot, except when paused or awaiting a local decision", () => {
  persist({ state: "queued", message: "另一工作台正在使用后台 Unity。" });
  queue["blockedUntil"] = Date.now() + 10_000;
  queue.resume();
  expect(queue.hasActiveWork()).toBe(true);
  pauseUnity(store, true);
  expect(queue.hasActiveWork()).toBe(false);
  pauseUnity(store, false);
  persist({ state: "queued", requested: "foreground" });
  expect(queue.hasActiveWork()).toBe(false);
  persist({ state: "queued", requested: "foreground", backgroundAt: Date.now() });
  expect(queue.hasActiveWork()).toBe(true);
  expect(runUnityReviewProcess).not.toHaveBeenCalled();
});

function failedAssessment() {
  const { row, dir } = persist({ recipe: { kind: "compile", waitForCompletion: false } });
  writeFileSync(join(dir, "status.json"), JSON.stringify({ state: "ready", evidence: {
    nunitPassed: false, logVerified: true, video: false, completion: false, assertions: null,
  } }));
  const calls = vi.spyOn(plugin.manager, "call").mockRejectedValue(new Error("测试用评估插件不可用"));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  return { row, calls };
}

it("fails closed and releases the queue when the assessment plugin stays unavailable", async () => {
  const { row, calls } = failedAssessment();
  queue.resume();
  await vi.advanceTimersByTimeAsync(75_000);
  expect(calls).toHaveBeenCalledWith("unity", "unity.assessRun", expect.any(Function));
  expect(queue.consoleState().history).toMatchObject([{ id: row.id, state: "failed", failureStage: "environment" }]);
  expect(queue.pluginBusy()).toBe(false);
  expect(queue.hasActiveWork()).toBe(false);
  expect(runUnityReviewProcess).not.toHaveBeenCalled();
});

it("finishes cancellation even if a terminal receipt arrives while the assessment plugin is unavailable", async () => {
  const { row } = failedAssessment();
  await queue.control({ action: "stop", runId: row.id });
  await vi.advanceTimersByTimeAsync(15_000);
  const view = queue.consoleState();
  expect(view.paused).toBe(true);
  expect(view.current).toBeUndefined();
  expect(view.history).toMatchObject([{ id: row.id, state: "failed", canceled: true, failureStage: "environment", message: expect.stringContaining("取消") }]);
  expect(queue.pluginBusy()).toBe(false);
  expect(runUnityReviewProcess).not.toHaveBeenCalled();
});

it("does not resume another persisted preparation ahead of standalone cleanup for the same checkout", async () => {
  const { row } = persist({ state: "failed", cleanup: { from: null, retryAt: Date.now() + 3_000 } });
  const manual = { ...row, id: "manual", automated: undefined, state: "preparing", cleanup: undefined };
  store.setKv(REVIEW_RUNS_KEY, JSON.stringify([manual, row]));
  const plan = vi.fn(async () => compileRecipe());
  queue["recipe"] = plan;
  const restore = vi.fn(async () => {});
  queue["restoreStandalone"] = restore;
  queue.resume();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(plan).not.toHaveBeenCalled();
  expect(restore).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(restore).toHaveBeenCalledOnce();
  expect(plan).toHaveBeenCalledOnce();
  expect(restore.mock.invocationCallOrder[0]).toBeLessThan(plan.mock.invocationCallOrder[0]!);
  expect(runUnityReviewProcess).not.toHaveBeenCalled();
});

it("returns an interrupted preparation to the paused queue instead of starting an Editor on reopen", async () => {
  const { row } = persist({ state: "preparing", preparingAt: Date.now() - 1_000 });
  pauseUnity(store, true);
  const plan = vi.spyOn(plugin.manager, "call").mockRejectedValue(new Error("unexpected launch plan"));
  queue.resume();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(queue.consoleState()).toMatchObject({ paused: true, queue: [{ id: row.id, state: "queued" }] });
  expect(queue.hasActiveWork()).toBe(false);
  expect(plan).not.toHaveBeenCalled();
  expect(BackgroundUnity.prototype.reserve).not.toHaveBeenCalled();
  expect(runUnityReviewProcess).not.toHaveBeenCalled();
});

it("keeps an unattached historical order intact without occupying another project's personal slot", async () => {
  ordersAttached = false;
  const { row } = persist({ state: "queued" });
  const dormant = { ...row, state: "opening", key: "other", jobId: "order", id: "legacy", taskId: "lead", executionSessionId: undefined, requestSource: "team" };
  store.setKv(REVIEW_RUNS_KEY, JSON.stringify([dormant, row]));
  const plan = vi.fn(async () => compileRecipe());
  queue["recipe"] = plan;
  queue.resume();
  await vi.advanceTimersByTimeAsync(1_500);
  expect(plan).toHaveBeenCalledOnce();
  expect(BackgroundUnity.prototype.reserve).toHaveBeenCalledOnce();
  expect(queue.consoleState().queue).toMatchObject([{ id: row.id, state: "queued", message: expect.stringContaining("另一工作台") }]);
  expect(JSON.parse(store.getKv(REVIEW_RUNS_KEY)!.value)[0]).toEqual(JSON.parse(JSON.stringify(dormant)));
  expect(runUnityReviewProcess).not.toHaveBeenCalled();
});

it("does not reinterpret a request awaiting a foreground decision on recovery, resume or a new default", async () => {
  const { row } = persist({ state: "queued", requested: "foreground" });
  const plan = vi.spyOn(plugin.manager, "call").mockRejectedValue(new Error("unexpected launch plan"));
  queue.resume();
  expect(queue.fenceRestart(true)).toBe(true);
  queue.fenceRestart(false);
  await queue.control({ action: "resume" });
  await vi.advanceTimersByTimeAsync(90_000);
  expect(queue.consoleState()).toMatchObject({ settings: { personal: "background" }, queue: [{ id: row.id, requested: "foreground", needsBackground: true }] });
  expect(queue.hasActiveWork()).toBe(false);
  expect(plan).not.toHaveBeenCalled();
  expect(BackgroundUnity.prototype.reserve).not.toHaveBeenCalled();
  expect(runUnityReviewProcess).not.toHaveBeenCalled();
});

it("discards a delayed release request if the task or the Editor identity changed on its way to the Host", async () => {
  const { row } = persist();
  const release = vi.spyOn(queue["background"], "release");
  for (const expected of [{ runId: "older" }, { runId: row.id, pid: 243, startedAt: 1000 }]) {
    await expect(queue.control({ action: "release", expected })).rejects.toThrow(/已变化/);
    expect(queue.consoleState().paused).toBe(false);
    expect(release).not.toHaveBeenCalled();
  }
  await queue.control({ action: "release", expected: { runId: row.id } });
  expect(queue.consoleState().paused).toBe(true);
  expect(release).not.toHaveBeenCalled();
});

it("keeps queued work fenced through a Runtime handover and resumes it exactly once on rollback", async () => {
  const { row } = persist({ state: "queued" });
  const plan = vi.fn(async () => compileRecipe());
  queue["recipe"] = plan;
  expect(queue.fenceRestart(true)).toBe(true);
  queue.resume();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(plan).not.toHaveBeenCalled();
  expect(queue.consoleState().queue[0]?.id).toBe(row.id);
  queue.fenceRestart(false);
  queue.fenceRestart(false);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(plan).toHaveBeenCalledOnce();
  expect(BackgroundUnity.prototype.reserve).toHaveBeenCalledOnce();
});

it("lets an unrelated queued project proceed after a corrupt reply from a resident Editor", async () => {
  const { row, dir } = persist();
  const next = { ...row, id: "next", jobId: "new-job", key: "second", state: "queued", started: undefined };
  store.setKv(REVIEW_RUNS_KEY, JSON.stringify([row, next]));
  writeFileSync(join(dir, "status.json"), JSON.stringify({ state: "opening", editorPid: process.pid }));
  const plan = vi.fn(async () => compileRecipe());
  queue["recipe"] = plan;
  queue.resume();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(queue.consoleState().history).toMatchObject([{ id: row.id, state: "failed", failureStage: "environment" }]);
  expect(queue.consoleState().queue).toMatchObject([{ id: next.id }]);
  expect(plan).toHaveBeenCalledOnce();
  expect(BackgroundUnity.prototype.reserve).toHaveBeenCalledOnce();
});
