import { spawn } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryUnityCapacity, UnityProcessMetrics, type UnityProcessTarget } from "./process-metrics.js";
import { importWorkerArgument, WindowsProcessProbe, type ProcessCounters, type ProcessProbe, type ProcessSample } from "./process-metrics-probe.js";

const zero = Date.UTC(2026, 11, 26);
const target: UnityProcessTarget = { pid: 123, editor: "D:\\Editor\\Unity.exe", project: "D:\\data\\worktree", startedAt: zero, runId: "first" };

function editor(changes?: Partial<ProcessCounters>): ProcessCounters {
  return {
    pid: target.pid, startedAt: zero, birth: "134427516587561251", name: "Unity.exe", role: "editor",
    privateWorkingSetBytes: 80, workingSetBytes: 100, privateBytes: 200,
    cpuTicks: 1000, readBytes: 1, writeBytes: 2, ...changes,
  };
}
const sample = (...processes: ProcessCounters[]): ProcessSample => ({
  sampledAt: Date.now(), processors: 4, processes, availableBytes: 500, commitAvailableBytes: 300, freeDiskBytes: 400,
});

it("matches the exact import worker switch emitted by Unity including quoted switches and rejects unrelated Editors", () => {
  for (const line of ['Unity.exe "-name" "AssetImportWorker0" "-projectPath" "E:/sample"',
    'Unity.exe -name "AssetImportWorker1"', 'Unity.exe -name AssetImportWorker', 'Unity.exe "-name" AssetImportWorker12 -logFile worker.log'])
    expect(importWorkerArgument.test(line), line).toBe(true);
  for (const line of ['Unity.exe -logFile "Logs/AssetImportWorker0.log"', 'Unity.exe -name AssetImportWorker0x',
    'Unity.exe "-name" "AssetImportWorker1.log"', 'Unity.exe "-name AssetImportWorker2"', 'Unity.exe -othername AssetImportWorker',
    'Unity.exe -name "AssetImportWorker3', 'Unity.exe /name AssetImportWorker', 'Unity.exe -name Unity'])
    expect(importWorkerArgument.test(line), line).toBe(false);
});

describe("UnityProcessMetrics", () => {
  beforeEach(() => { vi.useFakeTimers({ now: zero }); });
  afterEach(() => { vi.useRealTimers(); });

  it("uses simultaneous private working sets and deltas normalized to the whole machine and busiest GPU engine", async () => {
    const compiler = editor({ pid: 124, birth: "134427516587561255", role: "compiler", name: "csc.exe", privateWorkingSetBytes: 20, gpuBytes: 20, engines: { a: 0 } });
    const probe: ProcessProbe = {
      sample: vi.fn().mockImplementationOnce(async () => sample(compiler, editor({ gpuBytes: 30, engines: { a: 0, b: 0 } })))
        .mockImplementation(async () => sample({ ...compiler, privateWorkingSetBytes: 75, cpuTicks: 2_001_000, engines: { a: 4_000_000 } },
          editor({ privateWorkingSetBytes: 50, cpuTicks: 20_001_000, readBytes: 2001, writeBytes: 402, engines: { a: 2_000_000, b: 9_000_000 }, gpuBytes: 60 }))),
      close: vi.fn(),
    };
    const monitor = new UnityProcessMetrics(() => probe);
    monitor.update(target);
    monitor.update({ ...target });
    await vi.advanceTimersByTimeAsync(0);
    expect(monitor.snapshot()).toMatchObject({ stale: false, peakBytes: 100, cpuPercent: undefined, readBytesPerSecond: undefined, gpuPercent: undefined });
    await vi.advanceTimersByTimeAsync(2000);
    const state = monitor.snapshot()!;
    expect(probe.sample).toHaveBeenCalledTimes(2);
    expect(state).toMatchObject({
      sampledAt: zero + 2000, peakBytes: 125, runPeakBytes: 125, privateWorkingSetBytes: 125, workingSetBytes: 200, privateBytes: 400,
      cpuPercent: 27.5, readBytesPerSecond: 1000, writeBytesPerSecond: 200, gpuPercent: 45, gpuBytes: 80,
      availableBytes: 500, commitAvailableBytes: 300, freeDiskBytes: 400,
    });
    expect(state.history.map(p => p.privateWorkingSetBytes)).toEqual([100, 125]);
    expect(state.processes.map(p => p.role)).toEqual(["editor", "compiler"]);
    expect(state.processes[0]).not.toHaveProperty("birth");
    monitor.close();
    expect(probe.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("limits idle reads, resets only the new run's peak and bounds the 15 minute trend", async () => {
    const probe = { sample: vi.fn(async () => sample(editor({ privateWorkingSetBytes: Date.now() === zero ? 500 : 10 }))), close: vi.fn() };
    const monitor = new UnityProcessMetrics(() => probe);
    monitor.update({ ...target, idle: true });
    await vi.advanceTimersByTimeAsync(9_000);
    expect(probe.sample).toHaveBeenCalledOnce();
    monitor.update({ ...target, runId: "second" });
    await vi.advanceTimersByTimeAsync(0);
    expect(probe.sample).toHaveBeenCalledTimes(2);
    expect(monitor.snapshot()).toMatchObject({ peakBytes: 500, runPeakBytes: 10 });
    await vi.advanceTimersByTimeAsync(17 * 60_000);
    const history = monitor.snapshot()!.history;
    expect(history).toHaveLength(450);
    expect(history[0]!.sampledAt).toBeGreaterThan(Date.now() - 15 * 60_000);
    expect(history.at(-1)!.sampledAt).toBe(Date.now());
    monitor.update(undefined);
    expect(monitor.snapshot()).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("never attributes a reused PID to a previous launch, even with the same millisecond timestamp", async () => {
    const probe = {
      sample: vi.fn().mockImplementationOnce(async () => sample(editor())).mockImplementation(async () => sample(editor({ birth: "134427516587561252" }))),
      close: vi.fn(),
    };
    const monitor = new UnityProcessMetrics(() => probe);
    monitor.update(target);
    await vi.advanceTimersByTimeAsync(1);
    expect(monitor.snapshot()).toBeDefined();
    await vi.advanceTimersByTimeAsync(2000);
    expect(monitor.snapshot()).toBeUndefined();
    expect(probe.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retains the last run's peak through post-processing without attributing it to a later run", async () => {
    const probe = { sample: vi.fn().mockImplementationOnce(async () => sample(editor())).mockResolvedValue(null), close: vi.fn() };
    const monitor = new UnityProcessMetrics(() => probe);
    monitor.update(target);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(monitor.snapshot()).toBeUndefined();
    expect(monitor.peakFor("first")).toBe(80);
    expect(monitor.peakFor("second")).toBeUndefined();
    monitor.close();
    expect(monitor.peakFor("first")).toBeUndefined();
  });

  it("rejects an old process and unknown ownership without substituting a zero", async () => {
    for (const value of [null, sample(editor({ pid: 999 })), sample(editor({ startedAt: zero - 12_000 }))]) {
      const monitor = new UnityProcessMetrics(() => ({ sample: async () => value, close: vi.fn() }));
      monitor.update(target);
      await vi.advanceTimersByTimeAsync(0);
      expect(monitor.snapshot()).toBeUndefined();
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reauthenticates a different launch log and leaves unavailable counters unknown", async () => {
    const create = vi.fn(() => ({
      sample: async () => ({ ...sample(editor({ privateWorkingSetBytes: -1, gpuBytes: Number.NaN })), freeDiskBytes: -1 }),
      close: vi.fn(),
    }));
    const monitor = new UnityProcessMetrics(create);
    monitor.update({ ...target, logPath: "first.log" });
    await vi.advanceTimersByTimeAsync(0);
    const view = monitor.snapshot()!;
    expect(view.privateWorkingSetBytes).toBeUndefined();
    expect(view.processes[0]!.privateWorkingSetBytes).toBeUndefined();
    expect(view.peakBytes).toBeUndefined();
    expect(view.freeDiskBytes).toBeUndefined();
    expect(view.gpuBytes).toBeUndefined();
    monitor.update({ ...target, logPath: "other.log" });
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.results[0]!.value.close).toHaveBeenCalledOnce();
    monitor.close();
    await vi.advanceTimersByTimeAsync(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("marks a failed read stale and drops late replies after a target switch", async () => {
    let reply!: (value: ProcessSample) => void;
    const probe = {
      sample: vi.fn().mockImplementationOnce(async () => sample(editor())).mockRejectedValueOnce(new Error("unavailable"))
        .mockImplementation(() => new Promise<ProcessSample>(resolve => { reply = resolve; })),
      close: vi.fn(),
    };
    const monitor = new UnityProcessMetrics(t => t.pid === target.pid ? probe : { sample: async () => sample(editor({ pid: t.pid })), close: vi.fn() });
    monitor.update(target);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(monitor.snapshot()).toMatchObject({ stale: true, sampledAt: zero });
    await vi.advanceTimersByTimeAsync(15_000);
    monitor.update({ ...target, pid: 345 });
    reply(sample(editor({ privateWorkingSetBytes: 800 })));
    await vi.advanceTimersByTimeAsync(1);
    expect(monitor.snapshot()).toMatchObject({ stale: false, peakBytes: 80, processes: [{ pid: 345 }] });
    monitor.close();
    expect(vi.getTimerCount()).toBe(0);
  });
});

// CIM and the performance registry are inaccessible in some restricted CI jobs. Exercise the
// bundled PowerShell probe against an ordinary child only, never a real project's Editor.
it.runIf(process.platform === "win32" && process.env.AMO_TEST_UNITY_METRICS === "1")("samples only the owned Windows child, honoring a quoted project path and runner identity", async () => {
  const project = join(tmpdir(), "amo-studio-sandbox", "采样 验证");
  const logPath = join(project, "editor.log");
  const child = spawn(process.execPath, ["-e", "process.stdin.resume()", "--", "-batchmode", "-projectPath", project, "-logFile", logPath], { windowsHide: true, stdio: ["pipe", "ignore", "ignore"] });
  const own = { pid: child.pid!, runnerPid: process.pid, project, editor: process.execPath, startedAt: Date.now() };
  const probe = new WindowsProcessProbe({ ...own, project: project + "-short-junction", logPath });
  try {
    for (const mismatch of [{ project: project + "-other" }, { runnerPid: process.pid + 1 }, { logPath: logPath + "-other" }]) {
      const other = new WindowsProcessProbe({ ...own, ...mismatch });
      try { expect(await other.sample()).toBeNull(); } finally { other.close(); }
    }
    const first = await probe.sample();
    const second = await probe.sample();
    expect(first?.processes).toHaveLength(1);
    expect(first?.processes[0]).toMatchObject({ pid: child.pid, role: "editor" });
    expect(first?.processes[0]!.privateWorkingSetBytes).toBeGreaterThan(0);
    expect(second?.processes[0]!.birth).toEqual(first?.processes[0]!.birth);
    expect(first?.availableBytes).toBeGreaterThan(0);
    expect(first?.commitAvailableBytes).toBeGreaterThanOrEqual(0);
    const [capacity, otherRead] = await Promise.all([queryUnityCapacity(), queryUnityCapacity()]);
    expect(capacity.availableBytes).toBeGreaterThan(0);
    expect(capacity.commitAvailableBytes).toBeGreaterThanOrEqual(0);
    expect(otherRead.commitAvailableBytes).toBe(capacity.commitAvailableBytes);
  } finally {
    probe.close();
    const exit = once(child, "exit");
    child.stdin.end();
    await exit;
  }
}, 45_000);
