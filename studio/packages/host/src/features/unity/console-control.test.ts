import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { removeTempDir } from "@amo-studio/testkit";
import { expect, it, vi } from "vitest";
import { Store } from "../../store/store.js";
import { reviewGit } from "../repository/review-repository.js";
import { bindUnityTestPlugin } from "./plugin.test-support.js";
import { configureUnity, pauseUnity, unityControlSchema, unitySettings } from "./acceptance-settings.js";
import { rejectedFrameClock, rejectedOversizeChecks, SharedUnityReviews, type UnityReviewRun } from "./shared-review.js";
import type { UnityProcessState } from "./shared-process.js";
import { reviewCheckoutRoot, REVIEW_RUNS_KEY } from "../../store/review-checkouts.js";
import { sequenceEditorEnv, verifySequenceResults } from "./shared-sequence.js";
import { runMessage } from "./console-view.js";

it("only rechecks the health of an otherwise complete resident run with a typed length rejection", () => {
  const recipe = { kind: "sequence" as const, waitForCompletion: false };
  const report = { execution: "reused", pid: 43, nunit: "passed", environment: "passed",
    assertions: { state: "unverified", total: 1, passed: 0 } } as const;
  const evidence = { nunitPassed: true, logVerified: false, completion: false, assertions: { complete: false, passed: false, count: 0 } };
  const receipt: UnityProcessState = { state: "failed", onlyOversizeChecks: true, message: "CHECK 1 的 observed 长度 2399，上限 1800", evidence, report };
  const eligible = (patch: Partial<UnityProcessState>) => rejectedOversizeChecks({ recipe, expectedChecks: 1 }, { ...receipt, ...patch });
  expect(eligible({})).toBe(true);
  expect(rejectedOversizeChecks({ recipe }, receipt)).toBe(false);
  expect(rejectedOversizeChecks({ recipe, expectedChecks: 2 }, receipt)).toBe(false);
  expect(rejectedOversizeChecks({ recipe: { ...recipe, kind: "test" }, expectedChecks: 1 }, receipt)).toBe(false);
  for (const patch of [
    { state: "ready" }, { onlyOversizeChecks: undefined }, { failureStage: "candidate" }, { failureStage: "environment" },
    { report: { ...report, environment: "failed" } }, { report: { ...report, execution: "batch" } }, { report: { ...report, released: true } },
    { report: { ...report, pid: undefined } }, { report: { ...report, nunit: "failed" } }, { report: { ...report, assertions: undefined } },
    { report: { ...report, assertions: { ...report.assertions, samples: { matched: 0, total: 1 } } } },
    { evidence: undefined }, { evidence: { ...evidence, nunitPassed: false } }, { evidence: { ...evidence, assertions: null } },
    { evidence: { ...evidence, assertions: { ...evidence.assertions, complete: true } } }, { image: "png" }, { visualFailure: "sampling" },
  ] satisfies Partial<UnityProcessState>[]) expect(eligible(patch)).toBe(false);
});

it("does not infer a recoverable clock rejection from words, missing data, a different recipe or other failed checks", () => {
  const recipe = { kind: "sequence" as const, waitForCompletion: false };
  const report = { execution: "reused", pid: 43, nunit: "passed", environment: "passed", visual: "failed",
    assertions: { state: "passed", total: 1, passed: 1 } } as const;
  const evidence = { nunitPassed: true, logVerified: false, completion: false, assertions: { complete: true, passed: true, count: 1 } };
  const receipt: UnityProcessState = { state: "failed", visualFailure: "sampling", message: "15 fps", evidence, report };
  const eligible = (patch: Partial<UnityProcessState>) => rejectedFrameClock({ recipe, expectedChecks: 1 }, { ...receipt, ...patch });
  expect(eligible({})).toBe(true);
  expect(rejectedFrameClock({ recipe: { ...recipe, kind: "test" } }, receipt)).toBe(false);
  expect(rejectedFrameClock({ recipe, expectedChecks: 2 }, receipt)).toBe(false);
  for (const patch of [
    { state: "ready" }, { visualFailure: undefined }, { failureStage: "candidate" }, { failureStage: "environment" },
    { report: { ...report, released: true } }, { report: { ...report, environment: "unverified" } },
    { report: { ...report, execution: "batch" } }, { report: { ...report, pid: undefined } },
    { report: { ...report, assertions: { ...report.assertions, samples: { matched: 1, total: 2 } } } },
    { report: { ...report, nunit: "failed" } }, { report: { ...report, assertions: undefined } }, { report: undefined },
    { evidence: undefined }, { evidence: { ...evidence, nunitPassed: false } }, { evidence: { ...evidence, assertions: null } },
    { evidence: { ...evidence, assertions: { ...evidence.assertions, complete: false } } },
    { evidence: { ...evidence, assertions: { ...evidence.assertions, count: 0 } } }, { image: "png" }, { video: true },
  ] satisfies Partial<UnityProcessState>[]) expect(eligible(patch)).toBe(false);
});

it("corrects only the obsolete batch prefix on a historical EditMode record without editing the evidence", () => {
  const row = { mode: "editmode" as const, message: "Unity PlayMode 测试退出码为 2，请查看 tests.xml 和 Editor 日志。\nPlayMode 日志" };
  expect(runMessage(row)).toBe("Unity EditMode 测试退出码为 2，请查看 tests.xml 和 Editor 日志。\nPlayMode 日志");
  expect(row.message).toMatch(/^Unity PlayMode/);
  expect(runMessage({ ...row, mode: "test" })).toBe(row.message);
  expect(runMessage({ ...row, message: "Unity PlayMode 测试超时。" })).toBe("Unity EditMode 测试超时。");
  expect(runMessage({ ...row, message: "Unity PlayMode 测试数据" })).toBe("Unity PlayMode 测试数据");
});

it("rejects stale preference edits and non-desktop control arguments", () => {
  const store = new Store(":memory:");
  try {
    expect(unitySettings(store)).toEqual({ personal: "background", team: "background", revision: 0 });
    configureUnity(store, { action: "configure", source: "personal", mode: "foreground", revision: 0 });
    expect(() => configureUnity(store, { action: "configure", source: "team", mode: "foreground", revision: 0 })).toThrow("刷新");
    expect(unitySettings(store)).toEqual({ personal: "foreground", team: "background", revision: 1 });
    for (const value of [{ action: "stop", pid: 456 }, { action: "release", path: "C:\\Unity" }, { action: "cancel", runId: "a", kill: true },
      { action: "configure", source: "all", mode: "background", revision: 1 }]) expect(unityControlSchema.safeParse(value).success).toBe(false);
  } finally { store.close(); }
});

it("does not let a late plugin response accept queued work after the user has released the background Editor", async () => {
  const store = new Store(":memory:");
  const plugin = bindUnityTestPlugin(store);
  const launch = vi.fn();
  const queue = new SharedUnityReviews(() => store, () => true, () => {}, () => true, launch);
  const row: UnityReviewRun = { key: "p", id: "r", state: "queued", commit: "a", jobId: "j", taskId: "t", resultId: "z", item: "sample",
    seconds: 20, editor: "Unity.exe", path: "fixture", method: "UnityTests.PlayMode.Example.Test" };
  try {
    store.setKv(REVIEW_RUNS_KEY, JSON.stringify([row]));
    let notify!: () => void, resolve!: () => void;
    const ready = new Promise<void>(done => { notify = done; });
    const pending = new Promise<void>(done => { resolve = done; });
    queue["recipe"] = async () => {
      notify();
      await pending;
      return { kind: "compile", args: ["-batchmode"], waitForCompletion: false };
    };
    const prepare = vi.spyOn(queue as unknown as { prepare(row: UnityReviewRun): Promise<string> }, "prepare");
    queue.resume();
    await ready;
    await queue.control({ action: "release" });
    resolve();
    await vi.waitFor(() => expect(queue["running"].size).toBe(0));
    expect(queue.consoleState()).toMatchObject({ paused: true, queue: [{ id: row.id, state: "queued" }] });
    expect(prepare).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
    await expect(queue.control({ action: "stop", runId: row.id })).rejects.toThrow("状态已经变化");
    await queue.control({ action: "cancel", runId: row.id });
    expect(queue.consoleState().history[0]).toMatchObject({ canceled: true, state: "failed" });
  } finally { await queue.stop(); await plugin.stop(); store.close(); }
});

it.runIf(process.platform === "win32")("freezes both routing choices per request and requires an explicit, current, one-shot background decision", async () => {
  const root = mkdtempSync(join(tmpdir(), "amo-unity-routes-"));
  const repo = join(root, "source");
  const store = new Store(join(root, "studio.db")), plugin = bindUnityTestPlugin(store);
  const launch = vi.fn();
  let current = true;
  const queue = new SharedUnityReviews(() => store, () => current, () => {}, () => true, launch);
  try {
    for (const folder of ["Assets", "Packages", "ProjectSettings"]) mkdirSync(join(repo, folder), { recursive: true });
    writeFileSync(join(repo, "Assets", "Object.txt"), "ok");
    writeFileSync(join(repo, "Packages", "manifest.json"), "{}");
    writeFileSync(join(repo, "ProjectSettings", "ProjectVersion.txt"), "m_EditorVersion: 6000.3.6f1\n");
    const git = (...args: string[]) => reviewGit(repo, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", ...args]).trim();
    git("init", "-q");
    git("add", ".");
    git("commit", "-qm", "fixture");
    const commit = git("rev-parse", "HEAD"), editor = join(root, "Unity.exe");
    writeFileSync(editor, "fixture");
    pauseUnity(store, true);
    let i = 0;
    for (const team of ["foreground", "background"] as const) for (const personal of ["foreground", "background"] as const) {
      for (const source of ["team", "personal"] as const) {
        await queue.control({ action: "configure", source, mode: source === "team" ? team : personal, revision: unitySettings(store).revision });
      }
      for (const source of ["team", "personal"] as const) {
        const id = String(++i), mode = source === "team" ? team : personal;
        const candidate = { base: commit, commit, item: "测试", jobId: id, taskId: id, path: repo, resultId: id,
          executionSessionId: source === "personal" ? id : undefined };
        const runId = queue.enqueue(candidate, { ...candidate, editor, method: "UnityTests.PlayMode.Sample.Test" }, true);
        expect(queue.consoleState().queue.find(row => row.id === runId)).toMatchObject({ source, requested: mode, needsBackground: mode === "foreground" });
      }
    }
    expect(queue.consoleState().queue.filter(row => row.needsBackground)).toHaveLength(4);
    const first = queue.consoleState().queue[0]!;
    current = false;
    await expect(queue.control({ action: "background", runId: first.id })).rejects.toThrow("变化");
    current = true;
    await queue.control({ action: "background", runId: first.id });
    expect(queue.consoleState().queue.find(row => row.id === first.id)).toMatchObject({ requested: "foreground", actual: "background", needsBackground: false });
    await expect(queue.control({ action: "background", runId: first.id })).rejects.toThrow("选定");
    expect(queue.consoleState().queue.filter(row => row.needsBackground)).toHaveLength(3);
    expect(unitySettings(store)).toMatchObject({ team: "background", personal: "background" });
    expect(launch).not.toHaveBeenCalled();
    expect(existsSync(join(reviewCheckoutRoot(store), "worktree"))).toBe(false);
    for (const row of queue.consoleState().queue) await queue.control({ action: "cancel", runId: row.id });
    expect(queue.consoleState().queue).toEqual([]);
  } finally { await queue.stop(); await plugin.stop(); store.close(); removeTempDir(root); }
}, 30_000);

it("only passes system paths and the requested test identity to game code", () => {
  const env = sequenceEditorEnv("dir", { runId: "new", commit: "current" }, { Path: "tools", LOCALAPPDATA: "local", AMO_UNITY_RUN_ID: "old",
    AMO_STUDIO_DATA_DIR: "private", EXAMPLE_API_KEY: "private", GIT_INDEX_FILE: "private", CODEX_HOME: "private", secret: "private" });
  expect(env).toMatchObject({ Path: "tools", LOCALAPPDATA: "local", AMO_UNITY_RUN_ID: "new" });
  expect(Object.values(env)).not.toContain("private");
});

it.runIf(process.platform === "win32")("requires the actual EditMode platform on every selected NUnit test", async () => {
  const root = mkdtempSync(join(tmpdir(), "amo-editmode-")), path = join(root, "tests.xml");
  const fixture = (platform: string) => writeFileSync(path, '<test-run result="Passed" total="1" passed="1"><test-suite><properties><property name="platform" value="' +
    platform + '"/></properties><test-case fullname="Feature.Test" result="Passed"/></test-suite></test-run>');
  try {
    fixture("EditMode");
    await verifySequenceResults(path, "Feature.Test", [], false, "EditMode");
    await expect(verifySequenceResults(path, "Feature.Test")).rejects.toThrow("PlayMode");
    fixture("PlayMode");
    await expect(verifySequenceResults(path, "Feature.Test", [], false, "EditMode")).rejects.toThrow("EditMode");
  } finally { removeTempDir(root); }
}, 15_000);
