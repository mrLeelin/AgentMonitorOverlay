import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import type { UnitySelfTestScenario } from "@amo-studio/protocol";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { REVIEW_RUNS_KEY } from "../../store/review-checkouts.js";
import { Store } from "../../store/store.js";
import { configureUnity, pauseUnity, unityControlSchema, unityPaused, unitySettings } from "./acceptance-settings.js";
import { BackgroundUnity, EditorLease } from "./background.js";
import { bindUnityTestPlugin } from "./plugin.test-support.js";
import { SharedUnityReviews, type UnityReviewRun } from "./shared-review.js";

const prepare = vi.hoisted(() => vi.fn<(root: string, signal: AbortSignal, onStart: unknown) =>
  Promise<{ path: string; commit: string; editor: string }>>());
const clean = vi.hoisted(() => vi.fn<(root: string) => Promise<void>>());
vi.mock("./self-test-project.js", () => ({ prepareSelfTestProject: prepare, cleanSelfTestProject: clean }));
vi.mock("./shared-process.js", () => ({ runUnityReviewProcess: vi.fn(), readUnityChecks: vi.fn() }));

let root: string, store: Store, plugin: ReturnType<typeof bindUnityTestPlugin>, queue: SharedUnityReviews;
let settle: (() => void) | undefined;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "amo-unity-self-test-")));
  store = new Store(join(root, "studio.db"));
  plugin = bindUnityTestPlugin(store);
  queue = new SharedUnityReviews(() => store, () => true, () => {}, () => true);
  plugin.manager.attach("unity", { busy: () => queue.pluginBusy() });
  // The fixture has no Editor, no business workspaces and no access to the installed Studio's process lease.
  vi.spyOn(EditorLease.prototype, "acquire").mockResolvedValue(true);
  clean.mockResolvedValue();
  vi.spyOn(BackgroundUnity.prototype, "reserve").mockResolvedValue(undefined);
  vi.spyOn(BackgroundUnity.prototype, "start").mockImplementation(() => { throw new Error("Unexpected Editor launch"); });
  prepare.mockImplementation((_dir, signal) => new Promise((_resolve, reject) => {
    settle = () => reject(new Error("Fixture disposed"));
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
});

afterEach(async () => {
  const closing = queue.stop();
  settle?.();
  settle = undefined;
  await closing;
  await plugin.stop();
  store.close();
  prepare.mockReset();
  clean.mockReset();
  vi.restoreAllMocks();
  removeTempDir(root);
});

function businessRows() {
  return { workspaces: store.listWorkspaces(), tasks: store.listTasks(), sessions: store.listSessions() };
}

function enqueueBusinessRow() {
  const row: UnityReviewRun = {
    key: "other", id: randomUUID(), taskId: "task", resultId: "result", executionSessionId: "local", jobId: "job",
    path: root, item: "原验收", mode: "compile", seconds: 20, commit: "a".repeat(40), editor: join(root, "Unity.exe"),
    state: "queued", requested: "background", requestSource: "personal", routeRevision: 0, automated: true, queuedAt: Date.now(),
  };
  store.setKv(REVIEW_RUNS_KEY, JSON.stringify([row]));
  return row;
}

async function warmup(scenario: UnitySelfTestScenario = "startup") {
  await queue.control({ action: "self-test", scenario });
  await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce());
  const view = queue.consoleState();
  expect(view.current).toMatchObject({ selfTest: true });
  expect(view.selfTest).toMatchObject({ scenario, state: "preparing", completed: 0 });
  expect(view.selfTest!.total).toBeGreaterThan(0);
  expect(relative(root, view.selfTest!.directory)).not.toMatch(/^(?:\.\.|[a-z]:|[\\/])/i);
  return { id: view.selfTest!.id, runId: view.current!.id, signal: prepare.mock.calls[0]![1] };
}

async function deferredWarmup() {
  let finish!: () => void;
  // Simulate an adapter which happens to finish its last file operation after receiving abort.
  prepare.mockImplementationOnce(dir => new Promise((resolve, reject) => {
    settle = () => reject(new Error("Fixture disposed"));
    finish = () => {
      mkdirSync(join(dir, "runs"), { recursive: true });
      resolve({ path: join(dir, "project"), editor: join(dir, "Unity.exe"), commit: "a".repeat(40) });
    };
  }));
  return { ...await warmup("repeat"), finish };
}

it("accepts only the six bundled scenarios and an opaque cleanup ID, never a local path, executable or method", () => {
  for (const scenario of ["startup", "repeat", "visual", "failure", "long", "full"])
    expect(unityControlSchema.safeParse({ action: "self-test", scenario }).success).toBe(true);
  const id = randomUUID();
  expect(unityControlSchema.safeParse({ action: "clean-self-test", id }).success).toBe(true);
  expect(unityControlSchema.safeParse({ action: "self-test", scenario: "full", previousId: id }).success).toBe(true);
  for (const body of [
    { action: "self-test" }, { action: "self-test", scenario: "custom" },
    { action: "self-test", scenario: "full", previousId: "../other" },
    { action: "self-test", scenario: "startup", editor: "Unity.exe" },
    { action: "self-test", scenario: "repeat", project: root }, { action: "self-test", scenario: "long", method: "Run.Any" },
    { action: "clean-self-test", id: ".." }, { action: "clean-self-test", id, path: root },
  ]) expect(unityControlSchema.safeParse(body).success).toBe(false);
});

it("protects warmup from duplicate requests, cleanup, plugin teardown and Runtime restart", async () => {
  const { id, runId, signal } = await warmup("full");
  expect(runId).not.toBe(id);
  expect(queue.hasActiveWork()).toBe(true);
  expect(queue.pluginBusy()).toBe(true);
  expect(queue.fenceRestart(true)).toBe(false);
  await expect(queue.control({ action: "self-test", scenario: "repeat" })).rejects.toThrow();
  await expect(queue.control({ action: "clean-self-test", id })).rejects.toThrow();
  await expect(queue.control({ action: "stop", runId: randomUUID() })).rejects.toThrow();
  await expect(queue.control({ action: "stop", runId: id })).rejects.toThrow();
  await expect(plugin.manager.change("unity", { action: "disable" })).rejects.toThrow();
  await expect(plugin.manager.change("unity", { action: "uninstall" })).rejects.toThrow();
  expect(prepare).toHaveBeenCalledOnce();
  expect(signal.aborted).toBe(false);
  expect(queue.consoleState().current?.id).toBe(runId);
});

it("stops only the current warmup, without adding a business task, changing the acceptance modes or granting a pass", async () => {
  configureUnity(store, { action: "configure", source: "personal", mode: "foreground", revision: 0 });
  configureUnity(store, { action: "configure", source: "team", mode: "foreground", revision: 1 });
  const before = businessRows(), settings = unitySettings(store);
  const { id, runId, signal } = await warmup("visual");
  expect(businessRows()).toEqual(before);
  expect(queue.hasPendingOrders()).toBe(false);
  await queue.control({ action: "stop", runId });
  await vi.waitFor(() => expect(queue.consoleState().selfTest).toMatchObject({ id, state: "canceled" }));
  expect(signal.aborted).toBe(true);
  expect(queue.consoleState().current).toBeUndefined();
  expect(queue.hasActiveWork()).toBe(false);
  expect(queue.pluginBusy()).toBe(false);
  expect(BackgroundUnity.prototype.start).not.toHaveBeenCalled();
  expect(businessRows()).toEqual(before);
  expect(unitySettings(store)).toEqual(settings);
  expect(queue.fenceRestart(true)).toBe(true);
});

it("does not jump the normal queue or start during a restart fence", async () => {
  expect(queue.fenceRestart(true)).toBe(true);
  await expect(queue.control({ action: "self-test", scenario: "startup" })).rejects.toThrow();
  queue.fenceRestart(false);
  const row = enqueueBusinessRow();
  await expect(queue.control({ action: "self-test", scenario: "long" })).rejects.toThrow();
  expect(queue.consoleState().queue).toMatchObject([{ id: row.id }]);
  expect(prepare).not.toHaveBeenCalled();
});

it("keeps a newly queued task outside the background slot while the project is being prepared", async () => {
  const { runId } = await warmup("repeat");
  const count = vi.mocked(BackgroundUnity.prototype.reserve).mock.calls.length;
  const plan = vi.spyOn(plugin.manager, "call").mockRejectedValue(new Error("Unexpected business dispatch"));
  const row = enqueueBusinessRow();
  queue.resume();
  await new Promise(resolve => setImmediate(resolve));
  expect(queue.consoleState().current?.id).toBe(runId);
  expect(queue.consoleState().queue).toMatchObject([{ id: row.id }]);
  expect(BackgroundUnity.prototype.reserve).toHaveBeenCalledTimes(count);
  expect(plan).not.toHaveBeenCalled();
});

it("never silently resumes a paused queue to run a self-test", async () => {
  pauseUnity(store, true);
  await expect(queue.control({ action: "self-test", scenario: "startup" })).rejects.toThrow();
  expect(unityPaused(store)).toBe(true);
  expect(prepare).not.toHaveBeenCalled();
});

it("validates a self-test id before yielding a healthy standby process and reserves the queue while it exits", async () => {
  vi.spyOn(queue["standby"], "ready", "get").mockReturnValue(true);
  let release!: () => void;
  const standby = vi.spyOn(queue["standby"], "yieldToSelfTest").mockImplementation(() => new Promise<void>(done => { release = done; }));
  await expect(queue.control({ action: "self-test", scenario: "startup", previousId: randomUUID() })).rejects.toThrow("记录已变化");
  await expect(queue.control({ action: "clean-self-test", id: randomUUID() })).rejects.toThrow("记录已更新");
  expect(standby).not.toHaveBeenCalled();
  prepare.mockRejectedValueOnce(new Error("模拟自检结束"));
  await queue.control({ action: "self-test", scenario: "startup" });
  await vi.waitFor(() => expect(standby).toHaveBeenCalledTimes(1));
  expect(prepare).not.toHaveBeenCalled();
  expect(queue.pluginBusy()).toBe(true);
  expect(queue.fenceRestart(true)).toBe(false);
  release();
  await vi.waitFor(() => expect(queue.consoleState().selfTest?.state).toBe("failed"));
  expect(prepare).toHaveBeenCalledTimes(1);
  const id = queue.consoleState().selfTest!.id;
  standby.mockResolvedValueOnce();
  await queue.control({ action: "clean-self-test", id });
  expect(standby).toHaveBeenCalledTimes(2);
  expect(queue.consoleState().selfTest).toBeUndefined();
});

it("retains a failed warmup for inspection and refuses a stale cleanup ID", async () => {
  const marker = join(root, "keep.txt");
  writeFileSync(marker, "unchanged");
  prepare.mockRejectedValueOnce(new Error("模拟预热失败"));
  await queue.control({ action: "self-test", scenario: "failure" });
  await vi.waitFor(() => expect(queue.consoleState().selfTest?.state).toBe("failed"));
  const view = queue.consoleState().selfTest!;
  expect(view.completed).toBe(0);
  expect(view.message).toBeTruthy();
  await expect(queue.control({ action: "clean-self-test", id: randomUUID() })).rejects.toThrow();
  expect(queue.consoleState().selfTest?.id).toBe(view.id);
  expect(readFileSync(marker, "utf8")).toBe("unchanged");
  expect(BackgroundUnity.prototype.start).not.toHaveBeenCalled();
  expect(queue.pluginBusy()).toBe(false);
});

it("cancels pending preparation on full shutdown instead of dispatching a late result", async () => {
  const { signal } = await warmup("long");
  await queue.stop();
  expect(signal.aborted).toBe(true);
  expect(BackgroundUnity.prototype.start).not.toHaveBeenCalled();
});

it("requires the previous report's exact ID before replacing it or cleaning up its directory", async () => {
  prepare.mockRejectedValueOnce(new Error("first")).mockRejectedValueOnce(new Error("second"));
  await queue.control({ action: "self-test", scenario: "startup" });
  await vi.waitFor(() => expect(queue.consoleState().selfTest?.state).toBe("failed"));
  const first = queue.consoleState().selfTest!;
  mkdirSync(first.directory, { recursive: true });
  for (const previousId of [randomUUID(), undefined]) {
    await expect(queue.control({ action: "self-test", scenario: "repeat", previousId })).rejects.toThrow();
  }
  expect(clean).not.toHaveBeenCalled();
  expect(prepare).toHaveBeenCalledOnce();
  await queue.control({ action: "self-test", scenario: "repeat", previousId: first.id });
  await vi.waitFor(() => expect(queue.consoleState().selfTest).toMatchObject({ state: "failed", scenario: "repeat" }));
  const second = queue.consoleState().selfTest!;
  expect(second.id).not.toBe(first.id);
  expect(clean).toHaveBeenCalledExactlyOnceWith(first.directory);
  await expect(queue.control({ action: "clean-self-test", id: first.id })).rejects.toThrow();
  await expect(queue.control({ action: "self-test", scenario: "full", previousId: first.id })).rejects.toThrow();
  expect(queue.consoleState().selfTest?.id).toBe(second.id);
  mkdirSync(second.directory, { recursive: true });
  await queue.control({ action: "clean-self-test", id: second.id });
  expect(clean).toHaveBeenLastCalledWith(second.directory);
  expect(clean).toHaveBeenCalledTimes(2);
  expect(queue.consoleState().selfTest).toBeUndefined();
});

it("does not bootstrap a project when the machine slot is unavailable", async () => {
  vi.mocked(BackgroundUnity.prototype.reserve).mockResolvedValueOnce("外部占用");
  await queue.control({ action: "self-test", scenario: "startup" });
  await vi.waitFor(() => expect(queue.consoleState().selfTest?.state).toBe("failed"));
  expect(prepare).not.toHaveBeenCalled();
  expect(queue.hasActiveWork()).toBe(false);
  expect(BackgroundUnity.prototype.start).not.toHaveBeenCalled();
});

it("keeps a short memory dip retryable without starting an editor before capacity recovers", async () => {
  vi.spyOn(BackgroundUnity.prototype, "waitingForMemory", "get").mockReturnValue(true);
  vi.mocked(BackgroundUnity.prototype.reserve).mockResolvedValueOnce("仅剩 2044 MB");
  await queue.control({ action: "self-test", scenario: "startup" });
  await vi.waitFor(() => expect(queue.consoleState().selfTest?.message).toContain("自动重试"));
  expect(prepare).not.toHaveBeenCalled();
  expect(queue.hasActiveWork()).toBe(true);
  await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce(), { timeout: 10_000 });
  expect(BackgroundUnity.prototype.reserve).toHaveBeenCalledTimes(2);
  await queue.control({ action: "stop", runId: queue.consoleState().current!.id });
  await vi.waitFor(() => expect(queue.consoleState().selfTest?.state).toBe("canceled"));
}, 15_000);

it("allows immediate cancellation while waiting for memory without a late retry", async () => {
  vi.spyOn(BackgroundUnity.prototype, "waitingForMemory", "get").mockReturnValue(true);
  vi.mocked(BackgroundUnity.prototype.reserve).mockResolvedValue("内存不足");
  await queue.control({ action: "self-test", scenario: "startup" });
  await vi.waitFor(() => expect(queue.consoleState().selfTest?.message).toContain("自动重试"));
  await queue.control({ action: "stop", runId: queue.consoleState().current!.id });
  await vi.waitFor(() => expect(queue.consoleState().selfTest?.state).toBe("canceled"));
  expect(prepare).not.toHaveBeenCalled();
  expect(queue.pluginBusy()).toBe(false);
});

it("preserves the complete prior result and reports the cleanup error when a rerun cannot take over its directory", async () => {
  const previous = {
    id: randomUUID(), scenario: "startup", state: "passed", completed: 2, total: 2, message: "上一次检查已完成",
    steps: [{ name: "warmup", state: "passed", pid: 128, elapsedMs: 912 }, { name: "check", state: "passed", pid: 256, elapsedMs: 123, message: "ok" }],
  };
  store.setKv("unity.acceptance.self-test", JSON.stringify(previous));
  const before = structuredClone(queue.consoleState().selfTest!);
  mkdirSync(before.directory, { recursive: true });
  clean.mockRejectedValueOnce(new Error("fixture cleanup error"));
  await queue.control({ action: "self-test", scenario: "full", previousId: previous.id });
  await vi.waitFor(() => expect(queue.pluginBusy()).toBe(false));
  const after = queue.consoleState().selfTest!;
  expect({ ...after, message: before.message }).toEqual(before);
  expect(after.message).toContain("fixture cleanup error");
  expect(JSON.parse(store.getKv("unity.acceptance.self-test")!.value)).toMatchObject({ ...previous, message: after.message });
  expect(clean).toHaveBeenCalledExactlyOnceWith(before.directory);
  expect(prepare).not.toHaveBeenCalled();
  expect(BackgroundUnity.prototype.start).not.toHaveBeenCalled();
});

it("does not start warmup after a canceled machine lease eventually becomes available", async () => {
  vi.mocked(BackgroundUnity.prototype.reserve).mockImplementationOnce(() => new Promise(resolve => { settle = () => resolve(undefined); }));
  await queue.control({ action: "self-test", scenario: "startup" });
  await vi.waitFor(() => expect(BackgroundUnity.prototype.reserve).toHaveBeenCalledOnce());
  const runId = queue.consoleState().current!.id;
  expect(queue.pluginBusy()).toBe(true);
  expect(queue.fenceRestart(true)).toBe(false);
  await queue.control({ action: "stop", runId });
  settle!();
  await vi.waitFor(() => expect(queue.consoleState().selfTest?.state).toBe("canceled"));
  expect(prepare).not.toHaveBeenCalled();
  expect(BackgroundUnity.prototype.start).not.toHaveBeenCalled();
});

it("discards a late bootstrap result after a targeted stop", async () => {
  const { runId, signal, finish } = await deferredWarmup();
  await queue.control({ action: "stop", runId });
  expect(signal.aborted).toBe(true);
  finish();
  await vi.waitFor(() => expect(queue.consoleState().selfTest).toMatchObject({ state: "canceled", completed: 0 }));
  expect(BackgroundUnity.prototype.reserve).toHaveBeenCalledOnce();
  expect(BackgroundUnity.prototype.start).not.toHaveBeenCalled();
});

it("pauses between steps, assigns the resumed step a new ID, and ignores a stale stop", async () => {
  const { runId, finish } = await deferredWarmup();
  await queue.control({ action: "pause" });
  finish();
  await vi.waitFor(() => expect(queue.consoleState().selfTest).toMatchObject({ state: "paused", completed: 1 }));
  expect(BackgroundUnity.prototype.reserve).toHaveBeenCalledOnce();
  vi.mocked(BackgroundUnity.prototype.reserve).mockImplementationOnce(() => new Promise(resolve => { settle = () => resolve(undefined); }));
  await queue.control({ action: "resume" });
  await vi.waitFor(() => expect(BackgroundUnity.prototype.reserve).toHaveBeenCalledTimes(2));
  const next = queue.consoleState().current!;
  expect(next.selfTest).toBe(true);
  expect(next.id).not.toBe(runId);
  await expect(queue.control({ action: "stop", runId })).rejects.toThrow();
  expect(unityPaused(store)).toBe(false);
  await queue.control({ action: "stop", runId: next.id });
  settle!();
  await vi.waitFor(() => expect(queue.consoleState().selfTest?.state).toBe("canceled"));
  expect(BackgroundUnity.prototype.start).not.toHaveBeenCalled();
});

it("preserves malformed self-test data without breaking normal queue controls", async () => {
  store.setKv("unity.acceptance.self-test", "{");
  expect(queue.consoleState().message).toContain("自检记录");
  await queue.control({ action: "pause" });
  expect(queue.consoleState().paused).toBe(true);
  await queue.control({ action: "resume" });
  await expect(queue.control({ action: "self-test", scenario: "startup" })).rejects.toThrow(/自检记录/);
  expect(store.getKv("unity.acceptance.self-test")?.value).toBe("{");
  expect(prepare).not.toHaveBeenCalled();
});

it("recovers an interrupted report without reopening the Editor or trusting a stored directory", () => {
  const id = randomUUID();
  store.setKv("unity.acceptance.self-test", JSON.stringify({
    id, scenario: "repeat", state: "running", completed: 1, total: 6, directory: join(root, "other"), message: "interrupted",
    steps: [{ name: "boot", state: "passed" }, { name: "next", state: "running" }],
  }));
  queue.resume();
  const restored = queue.consoleState();
  expect(restored.current).toBeUndefined();
  expect(restored.selfTest).toMatchObject({ id, state: "failed", steps: [{ state: "passed" }, { state: "failed" }] });
  expect(restored.selfTest?.directory).toBe(join(root, "plugins", "unity", "self-tests", id));
  expect(prepare).not.toHaveBeenCalled();
  expect(clean).not.toHaveBeenCalled();
  expect(BackgroundUnity.prototype.reserve).not.toHaveBeenCalled();
});

it.each(["success", "different-pid", "wrong-failure", "same-image", "missing-evidence"])("requires all receipts in a full plugin plan (%s)", async variation => {
  prepare.mockImplementationOnce(async dir => {
    mkdirSync(join(dir, "runs"), { recursive: true });
    return { editor: "Unity.exe", commit: "a".repeat(40), path: join(dir, "project") };
  });
  let rejected = false;
  vi.mocked(BackgroundUnity.prototype.start).mockImplementation((dir, run, spec, started) => {
    expect(spec.runId).toBe(run.id);
    expect(spec.recipe.args).toContain("-batchmode");
    const visual = spec.mode === "visual", fails = spec.method?.endsWith(".Reject");
    started?.(visual ? 300 : rejected || variation === "different-pid" && spec.method?.endsWith("Check3") ? 200 : 100);
    rejected ||= !!fails;
    if (visual) writeFileSync(join(dir, "runtime.png"), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10,
      variation === "same-image" || spec.method?.endsWith(".A") ? 1 : 2]));
    writeFileSync(join(dir, "status.json"), JSON.stringify({
      state: fails ? "failed" : "ready",
      message: fails ? "SampleSelf.Reject " + (variation === "wrong-failure" ? "Editor error" : "AMO_SELF_TEST_EXPECTED_FAILURE") : undefined,
      evidence: variation === "missing-evidence" ? undefined : { nunitPassed: !fails, logVerified: !fails, completion: false,
        image: visual ? "png" : undefined, assertions: visual ? { count: 1, complete: true, passed: true } : null },
    }));
  });
  await queue.control({ action: "self-test", scenario: "full" });
  await vi.waitFor(() => expect(queue.pluginBusy()).toBe(false), { timeout: 12_000 });
  const report = queue.consoleState().selfTest!;
  if (variation === "success") {
    expect(report, report.message).toMatchObject({ state: "passed", completed: 10, total: 10 });
    const calls = vi.mocked(BackgroundUnity.prototype.start).mock.calls;
    expect(calls.slice(0, 5).map(call => call[4])).toEqual([false, true, true, true, true]);
    expect(BackgroundUnity.prototype.reserve).toHaveBeenCalledTimes(6);
    expect(report.steps.filter(step => step.imageDataUrl)).toHaveLength(2);
    expect(report.steps[6]?.message).toContain("正确拒绝");
  } else {
    expect(report.state).toBe("failed");
    expect(report.steps.at(-1)?.state).toBe("failed");
  }
  expect(store.getKv(REVIEW_RUNS_KEY)).toBeUndefined();
  expect(store.listTasks()).toHaveLength(0);
  expect(queue.hasActiveWork()).toBe(false);
}, 15_000);
