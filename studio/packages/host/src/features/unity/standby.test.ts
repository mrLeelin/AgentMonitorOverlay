import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UnityStandbyPreference } from "@amo-studio/protocol";
import { Store } from "../../store/store.js";
import { REVIEW_RUNS_KEY } from "../../store/review-checkouts.js";
import { configureStandby, standbyPreference, unityControlSchema, unitySettings } from "./acceptance-settings.js";
import type { BackgroundUnity } from "./background.js";
import { bindUnityTestPlugin } from "./plugin.test-support.js";
import { SharedUnityReviews, type UnityReviewRun } from "./shared-review.js";
import { UnityVerification } from "./task-review.js";
import { standbyProjects, UnityStandby } from "./standby.js";
import { UnknownEditorOutput } from "./live-checkout.js";

const a = "a".repeat(24), b = "b".repeat(24);
const row = (key: string, started = 10): UnityReviewRun => ({
  key, id: key + started, taskId: "task", jobId: "job", resultId: "result", item: "check", workspaceId: "workspace",
  executionSessionId: "session", state: "ready", editor: "C:/Editor/Unity.exe", buildTarget: "win64", seconds: 20,
  mode: "editmode", method: "UnityTests.EditMode.Tests.Check", automated: true, started, path: "E:/source/" + key,
  project: "E:/isolation/" + key + "/worktree", commit: "0".repeat(40), tree: "1".repeat(40),
});

it("keeps routing independent, rejects stale writes, injected paths, unknown targets and invalid saved settings", () => {
  const store = new Store(":memory:");
  try {
    const config = { action: "standby" as const, revision: 0, enabled: true, projectKey: a };
    expect(standbyPreference(store)).toEqual({ enabled: false, revision: 0 });
    for (const extra of [{ path: "E:/user" }, { editor: "Unity.exe" }, { pid: 13 }, { projectKey: "../other" }, { revision: -1 }])
      expect(unityControlSchema.safeParse({ ...config, ...extra }).success).toBe(false);
    expect(() => configureStandby(store, config, [b])).toThrow("工程");
    expect(configureStandby(store, config, [a])).toEqual({ revision: 1, enabled: true, projectKey: a });
    expect(() => configureStandby(store, { ...config, enabled: false }, [a])).toThrow("刷新");
    expect(() => configureStandby(store, { action: "retry-standby", revision: 0 }, [a])).toThrow("刷新");
    expect(standbyPreference(store)).toMatchObject({ enabled: true, projectKey: a });
    expect(unitySettings(store)).toEqual({ team: "background", personal: "background", revision: 0 });
    expect(configureStandby(store, { ...config, enabled: false, revision: 1 }, [])).toMatchObject({ enabled: false, revision: 2 });
    store.setKv("unity.acceptance.standby", '{"enabled":"true"}');
    expect(() => standbyPreference(store)).toThrow("常驻设置损坏");
  } finally { store.close(); }
});

it("advertises the latest actual launch per checkout, never a queue item, replay or unrelated legacy record", () => {
  expect(standbyProjects([row(a, 5), row(b, 10), row(a, 9), { ...row(a, 18), reusedFrom: { runId: "old", commit: "0" } },
    { ...row(b, 20), started: undefined }, { ...row(b, 60), automated: undefined }, { ...row(a, 90), workspaceId: undefined },
    row("suspicious")]).map(p => [p.key, p.started])).toEqual([[b, 10], [a, 9]]);
});

it("passes an order hint only to the matching configured background checkout", async () => {
  const store = new Store(":memory:"), plugin = bindUnityTestPlugin(store);
  const verification = new UnityVerification(store), queue = verification.reviews;
  const prepare = verification.forOrders().reviews.prepareWorker!;
  const dispatch = vi.spyOn(queue as unknown as { dispatch: SharedUnityReviews["dispatch"] }, "dispatch").mockImplementation(() => undefined);
  try {
    const target = { ...row(a), mode: "compile", finishedAt: Date.now() };
    store.setKv(REVIEW_RUNS_KEY, JSON.stringify([target]));
    prepare("workspace", target.path, target.commit);
    expect(dispatch).not.toHaveBeenCalled();
    configureStandby(store, { action: "standby", enabled: true, revision: 0, projectKey: a }, [a]);
    prepare("workspace", target.path, "other");
    prepare("other", target.path, target.commit);
    prepare("workspace", "other", target.commit);
    expect(dispatch).not.toHaveBeenCalled();
    prepare("workspace", target.path, target.commit);
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.anything(), target.id);
  } finally { dispatch.mockRestore(); await queue.stop(); await plugin.stop(); store.close(); }
});

it("does not open an unregistered workspace or fabricate runs on resume, even with a saved project id", async () => {
  const store = new Store(":memory:"), plugin = bindUnityTestPlugin(store);
  const queue = new SharedUnityReviews(() => store, () => true, () => {}, () => true);
  const reserve = vi.spyOn(queue["background"], "reserve").mockResolvedValue(undefined);
  const warm = vi.spyOn(queue["background"], "warm").mockResolvedValue();
  try {
    await queue.control({ action: "standby", enabled: true, revision: 0 });
    expect(queue.consoleState()).toMatchObject({ standby: { phase: "waiting" }, queue: [], history: [] });
    expect(reserve).not.toHaveBeenCalled();
    const initial = JSON.stringify([row(a)]);
    store.setKv(REVIEW_RUNS_KEY, initial);
    queue.resume();
    await vi.waitFor(() => expect(queue.consoleState().standby?.phase).toBe("retrying"));
    expect(queue.consoleState().standby?.message).toContain("工作区");
    expect(warm).not.toHaveBeenCalled();
    await queue.control({ action: "pause" });
    await queue.control({ action: "standby", enabled: false, revision: 1 });
    expect(store.getKv(REVIEW_RUNS_KEY)?.value).toBe(initial);
    expect(queue.consoleState()).toMatchObject({ paused: true, standby: { enabled: false } });
  } finally { await queue.stop(); await plugin.stop(); store.close(); }
});

function fixture() {
  const setting: UnityStandbyPreference = { enabled: true, projectKey: a, revision: 1 };
  const input: Parameters<UnityStandby["reconcile"]>[0] = { setting, paused: false, foreground: false, work: false, projects: [row(b), row(a)] };
  const process: { pid?: number; started?: number; cwd?: string } = {};
  const release = vi.fn(async () => { process.pid = process.started = process.cwd = undefined; });
  const reserve = vi.fn<() => Promise<string | undefined>>().mockResolvedValue(undefined);
  const connected = vi.fn(() => true);
  const runtime = { get pid() { return process.pid; }, status: process, resident: { canReuse: connected },
    owns: (cwd: string) => process.cwd === cwd, release, reserve, idle: vi.fn(), reason: undefined as string | undefined };
  let serial = 100;
  const warm = vi.fn(async (project: UnityReviewRun, signal: AbortSignal) => {
    signal.throwIfAborted();
    runtime.reason = undefined;
    Object.assign(process, { pid: ++serial, started: Date.now(), cwd: project.project });
  });
  const tick = () => { manager.reconcile(input); };
  const manager = new UnityStandby(runtime as unknown as BackgroundUnity, tick, warm);
  const view = () => manager.view(setting, input.projects);
  return { setting, input, process, release, reserve, runtime, warm, connected, tick, manager, view };
}

describe("background Unity standby arbitration", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const advance = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

  it("only shortens compile cooldown for the selected worker target and keeps failure backoff", async () => {
    const s = fixture();
    const project = { ...row(a), mode: "compile" as const, finishedAt: Date.now() };
    s.input.projects = [project];
    s.manager.reconcile({ ...s.input, preparing: row(b).id });
    await advance();
    expect(s.warm).not.toHaveBeenCalled();
    s.input.projects = [{ ...project, state: "failed" }];
    s.manager.reconcile({ ...s.input, preparing: project.id });
    await advance();
    expect(s.warm).not.toHaveBeenCalled();
    s.input.projects = [project];
    s.manager.reconcile({ ...s.input, preparing: project.id });
    await advance();
    expect(s.warm).toHaveBeenCalledTimes(1);
  });

  it("avoids a throwaway prewarm between compiles without delaying the next request", async () => {
    const s = fixture();
    s.input.projects = [{ ...row(a), mode: "compile", finishedAt: Date.now() }];
    s.tick(); await advance(45_000);
    expect(s.warm).not.toHaveBeenCalled();
    s.input.work = true;
    s.input.next = { ...row(a), buildTarget: "ios" };
    expect(s.manager.reconcile(s.input)).toBe(false);
    await advance(20_000);
    expect(s.warm).not.toHaveBeenCalled();
    s.input.work = false;
    s.input.next = undefined;
    s.input.projects = [{ ...row(a), state: "failed", finishedAt: Date.now() }];
    s.tick(); await advance(59_999);
    expect(s.warm).not.toHaveBeenCalled();
    await advance(1);
    expect(s.warm).toHaveBeenCalledOnce();
  });

  it("respects pause and foreground, keeps one pinned instance across idle checks and waits for current work before switching off", async () => {
    const s = fixture();
    s.input.paused = true; s.tick();
    s.input.paused = false; s.input.foreground = true; s.tick();
    await advance(60_000);
    expect(s.warm).not.toHaveBeenCalled();
    s.input.foreground = false; s.tick(); s.tick();
    await advance(360_000);
    expect(s.view()).toMatchObject({ phase: "ready", projectKey: a });
    expect(s.process.cwd).toBe(row(a).project);
    expect(s.warm).toHaveBeenCalledTimes(1);
    s.input.work = true; s.manager.reset(true); s.setting.enabled = false; s.tick();
    expect(s.release).not.toHaveBeenCalled();
    s.input.work = false; s.tick();
    await advance(60_000);
    expect(s.view().phase).toBe("off");
    expect(s.process.pid).toBeUndefined();
    expect(s.warm).toHaveBeenCalledTimes(1);
  });

  it("yields to queued work on another project even while the lease is pending, then restores the pinned one", async () => {
    const s = fixture();
    let finish!: () => void;
    s.reserve.mockImplementationOnce(() => new Promise(done => { finish = () => done(undefined); }));
    s.tick(); await advance();
    s.input.next = row(b); s.input.work = true; s.tick();
    finish(); await advance();
    expect(s.warm).not.toHaveBeenCalled();
    expect(s.manager.busy).toBe(false);
    Object.assign(s.process, { pid: 88, started: Date.now(), cwd: row(b).project });
    s.input.next = undefined; s.input.work = false; s.tick(); await advance();
    expect(s.process.cwd).toBe(row(a).project);
    expect(s.warm).toHaveBeenCalledTimes(1);
  });

  it("does not consume the crash retry budget on memory or lease waits and resumes automatically", async () => {
    const s = fixture();
    s.reserve.mockResolvedValue("资源不足");
    s.tick(); await advance(90_000);
    expect(s.view()).toMatchObject({ phase: "retrying", message: "资源不足" });
    expect(s.warm).not.toHaveBeenCalled();
    s.reserve.mockResolvedValue(undefined);
    await advance(15_000);
    expect(s.view().phase).toBe("ready");
    s.runtime.reason = "可用提交额度不足"; await s.release();
    await advance(5_000);
    expect(s.view()).toMatchObject({ phase: "retrying", lastExit: { reason: "可用提交额度不足" } });
    await advance(15_000);
    expect(s.view().phase).toBe("ready");
    expect(s.warm).toHaveBeenCalledTimes(2);
  });

  it("keeps unknown files for inspection without a retry storm or blocking the next order", async () => {
    const s = fixture();
    s.warm.mockRejectedValueOnce(new UnknownEditorOutput("Assets/QA/Tests.meta"));
    s.tick(); await advance(120_000);
    expect(s.warm).toHaveBeenCalledTimes(1);
    expect(s.view()).toMatchObject({ phase: "blocked", message: expect.stringContaining("Tests.meta") });
    expect(s.manager.reconcile({ ...s.input, work: true, next: row(b) })).toBe(false);
    expect(s.view().phase).toBe("waiting");
    await s.manager.suspend();
  });

  it("recovers on loss, limits repeated immediate failures and accepts an explicit retry", async () => {
    const s = fixture();
    s.tick(); await advance();
    const first = s.process.pid;
    await s.release(); await advance(15_000);
    expect(s.process.pid).not.toBe(first);
    expect(s.view()).toMatchObject({ phase: "ready", lastExit: { reason: expect.stringContaining("退出") } });
    await s.release(); await advance(35_000);
    await s.release(); await advance(120_000);
    expect(s.view().phase).toBe("blocked");
    expect(s.warm).toHaveBeenCalledTimes(3);
    s.manager.reset(); s.tick(); await advance();
    expect(s.view().phase).toBe("ready");
    await s.manager.suspend(); await advance(90_000);
    expect(s.warm).toHaveBeenCalledTimes(4);
  });

  it("waits through transient descriptor loss, replaces a stale connection and does not open a missing pin", async () => {
    const s = fixture();
    s.input.projects = [row(b)]; s.tick(); await advance(60_000);
    expect(s.view().phase).toBe("blocked");
    expect(s.warm).not.toHaveBeenCalled();
    s.input.projects.push(row(a)); s.manager.reset(); s.tick(); await advance();
    s.connected.mockReturnValue(false); await advance(20_000);
    expect(s.release).not.toHaveBeenCalled();
    await advance(15_000);
    expect(s.warm).toHaveBeenCalledTimes(2);
    s.connected.mockReturnValue(true); await advance(5_000);
    expect(s.view().phase).toBe("ready");
  });
});
