import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import { expect, it, vi } from "vitest";
import { callPlugin } from "../../plugins/ports.js";
import type { Input } from "../../plugins/sdk.js";
import type { UnityRunEvidence } from "../../plugins/unity.js";
import { REVIEW_RUNS_KEY, reviewCheckoutRoot } from "../../store/review-checkouts.js";
import { Store } from "../../store/store.js";
import { bindUnityTestPlugin } from "./plugin.test-support.js";
import { SharedUnityReviews, type UnityReviewRun } from "./shared-review.js";
import { UnityVerification } from "./task-review.js";

it("uses the sandboxed Unity plugin to plan local and order launch arguments and evaluate distinct evidence", async () => {
  const store = new Store(":memory:");
  const plugin = bindUnityTestPlugin(store);
  try {
    const plan = (input: Input<"unity.planRun">) => callPlugin(store, "unity", "unity.planRun", () => input);
    const compile = await plan({ mode: "compile", method: "none", automated: true, hasBuildTarget: false });
    expect(compile).toEqual({ ok: true, recipe: { kind: "compile", waitForCompletion: false,
      args: ["-batchmode", "-projectPath", "$project", "-logFile", "$log", "-quit"] } });
    const order = await plan({ method: "editor", automated: true, hasBuildTarget: true });
    expect(order).toEqual({ ok: true, recipe: { kind: "window", waitForCompletion: true,
      args: ["-projectPath", "$project", "-logFile", "$log", "-buildTarget", "$target", "-executeMethod", "$method"] } });
    await expect(plan({ mode: "test", method: "editor", automated: true, hasBuildTarget: false })).resolves.toEqual({ ok: false });
    await expect(plan({ method: "none", automated: false, hasBuildTarget: false })).resolves.toMatchObject({ ok: true,
      recipe: { kind: "manual", waitForCompletion: false } });

    const evidence: UnityRunEvidence = { logVerified: true, nunitPassed: false, video: false, completion: false, assertions: null };
    const assess = (kind: "compile" | "test" | "sequence" | "window", facts: Partial<UnityRunEvidence> = {}) =>
      callPlugin(store, "unity", "unity.assessRun", () => ({ kind, expectedChecks: 2, waitForCompletion: kind === "window",
        evidence: { ...evidence, ...facts }, runnerFailed: false }));
    await expect(assess("compile")).resolves.toEqual({ ready: true });
    await expect(assess("test")).resolves.toEqual({ ready: false, reason: "nunit" });
    await expect(assess("test", { nunitPassed: true })).resolves.toEqual({ ready: true });
    await expect(assess("window", { video: true })).resolves.toEqual({ ready: false, reason: "completion" });
    await expect(assess("sequence", { nunitPassed: true, video: true, assertions: { count: 1, complete: true, passed: true } }))
      .resolves.toEqual({ ready: false, reason: "count" });
    await expect(assess("sequence", { nunitPassed: true, video: true, assertions: { count: 2, complete: true, passed: true } }))
      .resolves.toEqual({ ready: true });
  } finally {
    await plugin.stop();
    store.close();
  }
});

it("stops admissions, freezes pending requests and records the in-flight result before releasing the adapter", async () => {
  const directory = mkdtempSync(join(tmpdir(), "amo-unity-plugin-"));
  const store = new Store(join(directory, "host.db"));
  const plugin = bindUnityTestPlugin(store);
  const launch = vi.fn();
  const reviews = new SharedUnityReviews(() => store, () => true, vi.fn(), () => true, launch);
  const run: UnityReviewRun = { id: "running", key: "fixture", jobId: "job", taskId: "task", item: "one", resultId: "result",
    path: directory, commit: "fixture", seconds: 20, editor: "fixture", state: "opening", executionSessionId: "local",
    recipe: { kind: "compile", waitForCompletion: false } };
  const queued = { ...run, id: "waiting", state: "queued", queuedAt: 123 };
  store.setKv(REVIEW_RUNS_KEY, JSON.stringify([run, queued]));
  const output = join(reviewCheckoutRoot(store), run.key, "runs", run.id);
  mkdirSync(output, { recursive: true });
  writeFileSync(join(output, "status.json"), JSON.stringify({ state: "ready", evidence: {
    video: false, logVerified: false, completion: false, nunitPassed: false, assertions: null,
  } }));
  try {
    plugin.manager.attach("unity", { drain: () => reviews.beginDrain(), busy: () => reviews.pluginBusy(),
      pause: () => reviews.releaseBackground(), resume: () => reviews.endDrain() });
    await plugin.manager.change("unity", { action: "disable" });
    expect(plugin.manager.accepting("unity")).toBe(false);
    await expect(reviews.control({ action: "resume" })).rejects.toThrow(/停用/);
    await vi.waitFor(() => expect(plugin.manager.list().find(p => p.id === "unity")?.enabled).toBe(false), { timeout: 6000 });
    const rows = JSON.parse(store.getKv(REVIEW_RUNS_KEY)!.value);
    expect(rows[0]).toMatchObject({ id: run.id, state: "failed" });
    expect(rows[1]).toEqual(queued);
    expect(store.getKv("unity.acceptance.paused")).toBeUndefined();
    expect(launch).not.toHaveBeenCalled();
  } finally { await reviews.stop(); await plugin.stop(); store.close(); removeTempDir(directory); }
});

it("retries a failed queued cleanup immediately without unfreezing the request or launching Unity", async () => {
  const store = new Store(":memory:");
  const plugin = bindUnityTestPlugin(store);
  const launch = vi.fn(), reviews = new SharedUnityReviews(() => store, () => true, vi.fn(), () => true, launch);
  const run: UnityReviewRun = { id: "queued", key: "fixture", jobId: "local", taskId: "task", item: "fixture", resultId: "result",
    path: "fixture", commit: "frozen", seconds: 20, editor: "fixture", state: "queued", executionSessionId: "local", cleanup: { from: null } };
  store.setKv(REVIEW_RUNS_KEY, JSON.stringify([run]));
  const restore = vi.spyOn(reviews as unknown as { restoreStandalone(row: UnityReviewRun): Promise<void> }, "restoreStandalone")
    .mockRejectedValueOnce(new Error("fixture lock")).mockResolvedValueOnce(undefined);
  const state = () => plugin.manager.list().find(p => p.id === "unity")!;
  try {
    plugin.manager.attach("unity", { drain: () => reviews.beginDrain(), busy: () => reviews.pluginBusy(), pause: () => reviews.releaseBackground() });
    await plugin.manager.change("unity", { action: "disable" });
    await vi.waitFor(() => expect(state().stopError).toContain("fixture lock"), { timeout: 3500 });
    const failed = JSON.parse(store.getKv(REVIEW_RUNS_KEY)!.value)[0];
    expect(failed).toMatchObject({ state: "queued", id: run.id, commit: run.commit });
    expect(failed.cleanup.retryAt).toBeGreaterThan(Date.now());
    await plugin.manager.change("unity", { action: "disable" });
    await vi.waitFor(() => expect(state().enabled).toBe(false), { timeout: 3500 });
    expect(restore).toHaveBeenCalledTimes(2);
    const frozen = JSON.parse(store.getKv(REVIEW_RUNS_KEY)!.value)[0];
    expect(frozen).toMatchObject({ id: run.id, state: "queued", commit: run.commit });
    expect(frozen.cleanup).toBeUndefined();
    expect(launch).not.toHaveBeenCalled();
  } finally { restore.mockRestore(); await reviews.stop(); await plugin.stop(); store.close(); }
});

it("leaves pending Unity rows untouched without an enabled plugin, then resumes and rejects incomplete evidence", async () => {
  const directory = mkdtempSync(join(tmpdir(), "amo-unity-plugin-"));
  const store = new Store(join(directory, "host.db"));
  const current = vi.fn(() => true), changed = vi.fn(), spawn = vi.fn();
  const reviews = new SharedUnityReviews(() => store, current, changed, () => true, spawn);
  const run: UnityReviewRun = { id: "pending", key: "fixture", jobId: "order", taskId: "task", item: "TEST-1", resultId: "result",
    path: directory, commit: "fixture", seconds: 20, editor: "fixture", state: "opening", expectedChecks: 2,
    recipe: { kind: "sequence", waitForCompletion: false } };
  const old = { ...run, id: "historical", state: "ready" as const };
  const stored = JSON.stringify([old, run]);
  store.setKv(REVIEW_RUNS_KEY, stored);
  const output = join(reviewCheckoutRoot(store), run.key, "runs", run.id);
  mkdirSync(output, { recursive: true });
  writeFileSync(join(output, "status.json"), JSON.stringify({ state: "ready", video: true, evidence: {
    video: true, logVerified: false, nunitPassed: true, completion: false, assertions: { complete: true, count: 1, passed: true },
  } }));
  const plugin = bindUnityTestPlugin(store);
  try {
    await plugin.manager.change("unity", { action: "disable" });
    plugin.manager.attach("unity", { busy: () => reviews.pluginBusy(), resume: () => reviews.resume() });
    vi.useFakeTimers();
    try {
      reviews.resume();
      expect(vi.getTimerCount()).toBe(0);
      expect(reviews.pluginBusy()).toBe(true);
      expect(store.getKv(REVIEW_RUNS_KEY)?.value).toBe(stored);
    } finally { vi.useRealTimers(); }
    await plugin.manager.change("unity", { action: "enable" });
    await expect(plugin.manager.change("unity", { action: "disable" })).rejects.toThrow(/仍有任务或资源/);
    await vi.waitFor(() => {
      const [historical, pending] = JSON.parse(store.getKv(REVIEW_RUNS_KEY)!.value);
      expect(historical).toEqual(old);
      expect(pending).toMatchObject({ id: run.id, state: "failed", video: true });
      expect(reviews.pluginBusy()).toBe(false);
    }, { timeout: 6000 });
    expect(changed).toHaveBeenCalledOnce();
    expect(spawn).not.toHaveBeenCalled();
    await plugin.manager.change("unity", { action: "disable" });
    expect(plugin.manager.enabled("unity")).toBe(false);
  } finally {
    await reviews.stop();
    await plugin.stop();
    store.close();
    removeTempDir(directory);
  }
});

it("parks legacy order rows while orders is disabled and never notifies a superseded order", async () => {
  const root = mkdtempSync(join(tmpdir(), "amo-unity-old-order-"));
  const store = new Store(join(root, "host.db"));
  const plugin = bindUnityTestPlugin(store);
  const verification = new UnityVerification(store);
  const orders = verification.forOrders();
  const current = vi.fn(() => false), changed = vi.fn();
  orders.connect({ enabled: () => true, current, changed });
  const run: UnityReviewRun = { id: "old", key: "fixture", jobId: "job", taskId: "task", item: "TEST-1", resultId: "old-result",
    path: root, commit: "fixture", seconds: 20, editor: "fixture", state: "playing" };
  const saved = JSON.stringify([run]);
  store.setKv(REVIEW_RUNS_KEY, saved);
  const dir = join(reviewCheckoutRoot(store), run.key, "runs", run.id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "status.json"), JSON.stringify({ state: "failed", message: "旧交付的运行记录" }));
  try {
    await plugin.manager.change("orders", { action: "disable" });
    expect(() => orders.reviews.enqueue({ ...run, base: run.commit }, run)).toThrow(/工单验收当前不可用/);
    await expect(orders.reviews.record(run.taskId, run.id)).rejects.toThrow(/停用/);
    verification.reviews.resume();
    await new Promise<void>(resolve => setTimeout(resolve, 850));
    expect(store.getKv(REVIEW_RUNS_KEY)?.value).toBe(saved);
    expect(existsSync(join(dir, "record"))).toBe(false);
    expect(current).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
    await plugin.manager.change("orders", { action: "enable" });
    verification.reviews.resume();
    await vi.waitFor(() => expect(orders.reviews.latestRun(run.jobId, run.taskId, run.resultId)).toMatchObject({
      state: "failed", message: "旧交付的运行记录",
    }), { timeout: 6000 });
    expect(current).toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
  } finally {
    await verification.reviews.stop();
    await plugin.stop();
    store.close();
    removeTempDir(root);
  }
});

it.each([true, false])("preserves order state when the order gate closes during assessment (reply succeeds: %s)", async (succeeds) => {
  const root = mkdtempSync(join(tmpdir(), "amo-unity-order-assessment-"));
  const store = new Store(join(root, "host.db"));
  const plugin = bindUnityTestPlugin(store);
  let enabled = true;
  const changed = vi.fn(() => { throw new Error("fixture notification failed"); }), spawn = vi.fn();
  const reviews = new SharedUnityReviews(() => store, () => true, changed, () => enabled, spawn);
  const run: UnityReviewRun = { id: "order", key: "fixture", jobId: "job", taskId: "task", item: "TEST-1", resultId: "result",
    path: root, commit: "fixture", seconds: 20, editor: "fixture", state: "recording", expectedChecks: 2,
    recipe: { kind: "sequence", waitForCompletion: false } };
  const saved = JSON.stringify([run]);
  store.setKv(REVIEW_RUNS_KEY, saved);
  const dir = join(reviewCheckoutRoot(store), run.key, "runs", run.id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "status.json"), JSON.stringify({ state: "ready", video: true, evidence: {
    video: true, logVerified: false, nunitPassed: true, completion: false, assertions: { complete: true, count: 1, passed: true },
  } }));
  let releaseAssessment!: () => void;
  const gate = new Promise<void>(resolve => { releaseAssessment = resolve; });
  const call = vi.spyOn(plugin.manager, "call").mockImplementationOnce(async () => {
    await gate;
    if (!succeeds) throw new Error("fixture plugin unavailable");
    return { ready: false, reason: "count" };
  });
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    reviews.resume();
    await vi.waitFor(() => expect(call).toHaveBeenCalledOnce(), { timeout: 4000 });
    await expect(plugin.manager.change("orders", { action: "disable" })).rejects.toThrow(/仍有任务或资源/);
    enabled = false;
    releaseAssessment();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(warning).not.toHaveBeenCalled();
    expect(store.getKv(REVIEW_RUNS_KEY)?.value).toBe(saved);
    expect(changed).not.toHaveBeenCalled();
    enabled = true;
    reviews.resume();
    await vi.waitFor(() => expect(reviews.latestRun(run.jobId, run.taskId, run.resultId)).toMatchObject({
      state: "failed", message: expect.stringContaining("断言数量"),
    }), { timeout: 6000 });
    expect(changed).toHaveBeenCalledOnce();
    expect(warning).toHaveBeenCalledExactlyOnceWith("Unity review notification:", expect.any(Error));
    expect(spawn).not.toHaveBeenCalled();
  } finally {
    releaseAssessment();
    await reviews.stop();
    warning.mockRestore();
    call.mockRestore();
    await plugin.stop();
    store.close();
    removeTempDir(root);
  }
});
