import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, join, relative } from "node:path";
import { expect } from "vitest";
import type { Store } from "../../store/store.js";
import type { UnityVerification } from "./task-review.js";

// Load compiled entry points as a group: the plugin manager must use the same instance of plugins/ports
// as the compiled verification service. Never launch or connect to the user's workbench here.
export function builtHost() {
  const load = createRequire(import.meta.url);
  const loadBuilt = (name: string) => load("../../../dist/" + name + ".js");
  const store: typeof import("../../store/store.js") = loadBuilt("store/store");
  const plugins: typeof import("../../plugins/manager.js") = loadBuilt("plugins/manager");
  const ports: typeof import("../../plugins/ports.js") = loadBuilt("plugins/ports");
  const git: typeof import("../repository/review-repository.js") = loadBuilt("features/repository/review-repository");
  const tasks: typeof import("./task-review.js") = loadBuilt("features/unity/task-review");
  const background: typeof import("./background.js") = loadBuilt("features/unity/background");
  const metrics: typeof import("./process-metrics.js") = loadBuilt("features/unity/process-metrics");
  const sequence: typeof import("./shared-sequence.js") = loadBuilt("features/unity/shared-sequence");
  return { Store: store.Store, UnityVerification: tasks.UnityVerification, reviewGit: git.reviewGit,
    EditorLease: background.EditorLease, capacityWarning: background.capacityWarning, queryUnityCapacity: metrics.queryUnityCapacity,
    runSequenceEditor: sequence.runSequenceEditor, verifySequenceResults: sequence.verifySequenceResults,
    bindUnityTestPlugin(db: Store) {
      const manager = new plugins.InternalPluginManager({ store: db, changed() {}, refresh() {}, subscribe: () => () => {} });
      const unbind = ports.bindPluginManager(db, manager);
      return { manager, async stop() { unbind(); await manager.stop(); } };
    } };
}

// The marker can only appear after NUnit has entered the method. Hold the second run until a delayed
// control request for the previous run has been rejected. Do not depend on startup or import durations.
export const controlScript = String.raw`using NUnit.Framework;
using UnityEngine;
using UnityEngine.TestTools;
using System;
using System.Collections;
using System.IO;
public class SampleControl {
    [UnityTest] public IEnumerator HoldForStop() { return WaitForHost("stop"); }
    [UnityTest] public IEnumerator AfterResume() { return WaitForHost("resume"); }
    static IEnumerator WaitForHost(string step) {
        Assert.IsTrue(Application.isBatchMode);
        var dir = Environment.GetEnvironmentVariable("AMO_UNITY_EVIDENCE_DIR");
        var id = Environment.GetEnvironmentVariable("AMO_UNITY_RUN_ID");
        Assert.AreEqual(Path.GetFileName(dir), id);
        var receipt = step + "/" + id + "/" + System.Diagnostics.Process.GetCurrentProcess().Id;
        var marker = Path.Combine(dir, "sample.entered");
        File.WriteAllText(marker + ".tmp", receipt);
        File.Move(marker + ".tmp", marker);
        Debug.Log("CONTROL_ENTERED " + receipt);
        var deadline = DateTime.UtcNow.AddSeconds(90);
        var permit = Path.Combine(dir, "sample.finish");
        while (!File.Exists(permit)) {
            if (DateTime.UtcNow >= deadline) Assert.Fail("Host control timeout");
            yield return null;
        }
        Assert.AreEqual("resume", step);
        Assert.AreEqual(receipt, File.ReadAllText(permit));
        Debug.Log("CONTROL_COMPLETED " + receipt);
    }
}`;

function processExited(pid: number) {
  try { process.kill(pid, 0); return false; } // Probe only. Cancellation always goes through the Host.
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return true; throw error; }
}

async function waitFor<T>(label: string, check: () => T | undefined, timeout = 120_000): Promise<T> {
  const limit = Date.now() + timeout;
  do {
    const value = check();
    if (value !== undefined) return value;
    await new Promise(resolve => setTimeout(resolve, 250));
  } while (Date.now() < limit);
  throw new Error("后台验收控制超时：" + label);
}

export async function exerciseStopAndResume(input: {
  store: Store; verification: UnityVerification; session: string; workspaceId: string; firstPid: number;
  root: string; repo: string; git: (...args: string[]) => string; backend: "dist" | "src";
}) {
  const { store, verification, session, workspaceId, firstPid, root, repo, git, backend } = input;
  const { reviews } = verification;
  const head = git("rev-parse", "HEAD");
  const originalBranch = git("branch", "--show-current");
  const readIndex = () => createHash("sha256").update(readFileSync(join(repo, ".git", "index"))).digest("hex");
  const originalIndex = readIndex();
  const assertSource = () => {
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(git("branch", "--show-current")).toBe(originalBranch);
    expect(git("--no-optional-locks", "status", "--porcelain", "--untracked-files=all")).toBe("");
    expect(readIndex()).toBe(originalIndex);
    expect(git("for-each-ref", "--format=%(objectname)", "refs/amo-verify/")).toBe("");
  };
  const start = async (caller: string, name: string) => {
    const reply = await verification.verifyUnityForTask(caller, { action: "start", commit: head, mode: "editmode", buildTarget: "win64",
      noGraphics: true, method: "UnityTests.EditMode.SampleControl." + name });
    if (!("runId" in reply) || !reply.runId) throw new Error("控制回归用例没有运行号。");
    return reply.runId;
  };
  const entered = (runId: string, step: "stop" | "resume") => waitFor(step, () => {
    const state = reviews.consoleState(), row = state.current;
    const finished = state.history.find(r => r.id === runId);
    if (finished) throw new Error(step + " 用例未进入挂起点就已结束：" + finished.message);
    if (state.state === "blocked") throw new Error(state.message ?? "后台 Unity 未获许可。");
    if (row?.id !== runId || !row.evidenceDirectory || !state.pid) return;
    const dir = realpathSync(row.evidenceDirectory);
    const under = relative(root, dir);
    if (!under || isAbsolute(under) || under.startsWith("..")) throw new Error("控制用例的证据目录不在本次隔离样例中。");
    const marker = join(dir, "sample.entered");
    if (!existsSync(marker)) return;
    const receipt = step + "/" + runId + "/" + state.pid;
    expect(readFileSync(marker, "utf8")).toBe(receipt);
    expect(processExited(state.pid)).toBe(false);
    expect(row.canceled).not.toBe(true);
    expect(state.resident).toBe(true);
    expect(state.paused).toBe(false);
    return { runId, pid: state.pid, started: state.editorStartedAt, receipt, dir };
  });
  // Waiting for two samples newer than the marker rules out a cached chart from a prior request.
  const observe = async (target: { runId: string; pid: number }) => {
    const after = Date.now();
    return waitFor("本轮 Editor 内存与 CPU 采样", () => {
      const view = reviews.consoleState(), metrics = view.metrics;
      expect(view.current?.id, view.message).toBe(target.runId);
      expect(view.pid).toBe(target.pid);
      if (!metrics || metrics.stale || metrics.history.filter(point => point.sampledAt > after).length < 2 || metrics.cpuPercent === undefined) return;
      expect(metrics.processes.filter(p => p.role === "editor").map(p => p.pid)).toEqual([target.pid]);
      expect(metrics.privateWorkingSetBytes).toBeGreaterThan(0);
      expect(metrics.privateBytes).toBeGreaterThan(0);
      expect(metrics.runPeakBytes).toBeGreaterThanOrEqual(metrics.privateWorkingSetBytes!);
      expect(metrics.cpuPercent).toBeGreaterThanOrEqual(0);
      expect(metrics.cpuPercent).toBeLessThanOrEqual(100);
      expect(reviews.summary()).toMatchObject({ pid: target.pid, memoryBytes: metrics.privateWorkingSetBytes, cpuPercent: metrics.cpuPercent });
      return { at: metrics.sampledAt, workingSet: metrics.privateWorkingSetBytes!, committed: metrics.privateBytes!,
        cpu: metrics.cpuPercent, peak: metrics.runPeakBytes!, processes: metrics.processes.length };
    }, 35_000);
  };

  assertSource();
  const first = await entered(await start(session, "HoldForStop"), "stop");
  expect(first.pid).toBe(firstPid);
  const otherTask = store.createTask({ title: "停止后恢复", workspaceId }).id;
  const other = store.createSession({ workspaceId, taskId: otherTask, topicId: null, parentId: null, kind: "main", runtime: "codex",
    runtimeRef: null, status: "idle", title: "恢复验收", profileId: "test", writer: "workbench", options: { permission: "workspace-write" } }).id;
  const nextId = await start(other, "AfterResume");
  expect(nextId).not.toBe(first.runId);
  expect(reviews.consoleState().queue.map(r => r.id)).toContain(nextId);
  await expect(reviews.control({ action: "stop", runId: nextId })).rejects.toThrow(/状态已经变化/);
  expect(reviews.fenceRestart(true)).toBe(false);
  await reviews.control({ action: "pause" });
  const firstSample = await observe(first);
  expect(reviews.consoleState()).toMatchObject({ state: "busy", paused: true, waiting: 1 });
  await reviews.control({ action: "resume" });
  expect(reviews.consoleState().current?.id).toBe(first.runId);
  expect(processExited(first.pid)).toBe(false);
  await reviews.control({ action: "stop", runId: first.runId });
  expect(reviews.consoleState().paused).toBe(true);
  const stopped = await waitFor("确认旧进程退出", () => {
    const state = reviews.consoleState();
    const row = state.history.find(r => r.id === first.runId);
    return !state.pid && !state.current && state.state === "paused" && processExited(first.pid) ? row : undefined;
  });
  expect(stopped).toMatchObject({ canceled: true, state: "failed", failureStage: "environment" });
  expect(reviews.consoleState().metrics).toBeUndefined();
  const pending = reviews.consoleState().queue.find(r => r.id === nextId);
  expect(pending).toMatchObject({ state: "queued", taskId: otherTask });
  expect(pending?.startedAt).toBeUndefined();
  expect(pending?.canceled).not.toBe(true);
  expect(existsSync(join(first.dir, "sample.finish"))).toBe(false);
  expect(readFileSync(join(first.dir, "editor.log"), "utf8")).not.toContain("CONTROL_COMPLETED");
  await expect(reviews.control({ action: "cancel", runId: first.runId })).rejects.toThrow(/结束|取消/);
  assertSource();

  await reviews.control({ action: "resume" });
  const second = await entered(nextId, "resume");
  expect(second.pid).not.toBe(first.pid);
  expect(second.dir).not.toBe(first.dir);
  expect(second.started).toBeGreaterThan(first.started!);
  await expect(reviews.control({ action: "stop", runId: first.runId })).rejects.toThrow(/结束|取消/);
  await expect(reviews.control({ action: "release", expected: { runId: first.runId, pid: first.pid, startedAt: first.started } })).rejects.toThrow(/已变化/);
  expect(reviews.consoleState()).toMatchObject({ paused: false, pid: second.pid, current: { id: second.runId } });
  const secondSample = await observe(second);
  await reviews.control({ action: "release", expected: { runId: second.runId, pid: second.pid, startedAt: second.started } });
  expect(reviews.consoleState()).toMatchObject({ state: "stopping", paused: true, pid: second.pid, current: { id: second.runId } });
  expect(processExited(second.pid)).toBe(false);
  const permit = join(second.dir, "sample.finish");
  writeFileSync(permit + ".tmp", second.receipt, { flag: "wx" });
  renameSync(permit + ".tmp", permit);
  const completed = await waitFor("恢复后结果", () => reviews.consoleState().history.find(r => r.id === second.runId));
  expect(completed, completed.message).toMatchObject({ state: "ready", commit: head, resident: true, taskId: otherTask });
  expect(completed.canceled).not.toBe(true);
  expect(completed.peakBytes).toBeGreaterThanOrEqual(secondSample.peak);
  expect(completed.reusedFrom).toBeUndefined();
  const xml = readFileSync(join(second.dir, "tests.xml"), "utf8");
  expect(xml).toContain('fullname="SampleControl.AfterResume"');
  expect(xml).toContain('name="_PID" value="' + second.pid + '"');
  expect(xml).not.toContain("SampleControl.HoldForStop");
  const log = readFileSync(join(second.dir, "editor.log"), "utf8");
  expect(log).toContain("CONTROL_COMPLETED " + second.receipt);
  expect(log).not.toContain(first.receipt);
  expect(reviews.consoleState().history.find(row => row.id === first.runId)).toMatchObject({ state: "failed", canceled: true });
  assertSource();
  await waitFor("确认恢复实例退出", () => {
    const state = reviews.consoleState();
    return state.state === "paused" && !state.pid && !state.metrics && processExited(second.pid) ? true : undefined;
  });
  assertSource();
  const result = { backend, head, index: originalIndex, stopped: { ...first, sample: firstSample, state: stopped.state, canceled: stopped.canceled, exited: true },
    resumed: { ...second, sample: secondSample, state: completed.state, exited: true }, rejectedStaleStop: true, rejectedStaleRelease: true, sourceUnchanged: true };
  writeFileSync(join(root, "sample-lifecycle.json"), JSON.stringify(result, null, 2), { flag: "wx" });
  console.info("Unity live lifecycle", backend, first.pid, "→", second.pid, first.runId, second.runId);
}
