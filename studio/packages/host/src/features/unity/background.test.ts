import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UnityMetrics } from "@amo-studio/protocol";
import type { ManagedUnityRun, UnityLaunch } from "./shared-process.js";
import type { UnityReviewRun } from "./shared-review.js";
import { BackgroundUnity, capacityWarning, EditorLease } from "./background.js";
import { EditorOwner } from "./editor-owner.js";

const fake = vi.hoisted(() => ({
  status: { state: "idle", editor: "C:\\Editor\\Unity.exe", cwd: "E:\\plugin\\worktree", pid: 127, started: 100, runId: "run", logPath: "E:\\test.log" },
  release: vi.fn<() => Promise<void>>(), supports: vi.fn<() => boolean>(), execute: vi.fn<() => Promise<"completed" | "unsupported">>(),
  operation: vi.fn<(dir: string, managed: ManagedUnityRun) => Promise<void>>(),
  capacity: vi.fn<() => Promise<{ availableBytes?: number; commitAvailableBytes?: number }>>(),
  snapshot: vi.fn<() => Partial<UnityMetrics> | undefined>(), update: vi.fn(), close: vi.fn(),
}));
vi.mock("./shared-process.js", () => ({ runUnityReviewProcess: fake.operation }));
vi.mock("./resident-unity.js", () => ({
  ResidentUnity: class {
    status = fake.status;
    release = fake.release;
    supports = fake.supports;
    run = fake.execute;
  },
}));
vi.mock("./process-metrics.js", () => ({
  queryUnityCapacity: fake.capacity,
  UnityProcessMetrics: class {
    update = fake.update;
    snapshot = fake.snapshot;
    close = fake.close;
  },
}));

const gib = 1024 ** 3;
const spec: UnityLaunch = {
  cwd: fake.status.cwd, editor: fake.status.editor, runId: fake.status.runId, commit: "abcdef", seconds: 20, mode: "compile",
  recipe: { kind: "compile", args: ["-batchmode", "-projectPath", "$project", "-quit"], waitForCompletion: false },
};
const run: UnityReviewRun = { id: "run", key: "project", path: "main", jobId: "job", taskId: "task", resultId: "result", item: "测试", commit: spec.commit,
  state: "opening", editor: spec.editor, seconds: 20 };

it.runIf(process.platform === "win32")("limits background Editor ownership across Hosts and releases the exact test pipe", async () => {
  const pipe = "\\\\.\\pipe\\amo-unity-lease-test-" + randomUUID();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "amo-unity-editor-lease-")));
  const one = new EditorLease(pipe, new EditorOwner(root)), two = new EditorLease(pipe, new EditorOwner(root));
  try {
    expect(await one.acquire()).toBe(true);
    expect(await one.acquire()).toBe(true);
    expect(await two.acquire()).toBe(false);
    two.release();
    expect(await two.acquire()).toBe(false);
    one.release();
    await vi.waitFor(async () => expect(await two.acquire()).toBe(true));
    expect(await one.acquire()).toBe(false);
  } finally {
    one.release();
    two.release();
    removeTempDir(root);
  }
});

it("checks available physical and commit memory separately without inventing missing values", () => {
  expect(capacityWarning()).toBeUndefined();
  expect(capacityWarning(4 * gib, 2 * gib)).toBeUndefined();
  expect(capacityWarning(3.5 * gib, 20 * gib)).toMatch(/可用内存.*3\.5/);
  expect(capacityWarning(24 * gib, 1.5 * gib)).toMatch(/提交额度.*1\.5/);
  expect(capacityWarning(undefined, 0)).toContain("提交额度");
  expect(capacityWarning(30 * gib, 2030 * 1024 ** 2)).toMatch(/提交额度.*2030 MB.*2048 MB/);
  expect(capacityWarning(4 * gib - 1, 2 * gib)).toMatch(/可用内存.*4095 MB.*4096 MB/);
  expect(capacityWarning(4 * gib, 2 * gib - 1)).toMatch(/提交额度.*2047 MB.*2048 MB/);
  expect(capacityWarning(undefined, 17 * 1024 ** 2)).toMatch(/17 MB.*2048 MB/);
});

describe("BackgroundUnity", () => {
  let service: BackgroundUnity;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    fake.status.state = "idle";
    fake.status.runId = "run";
    fake.status.started = 100;
    fake.capacity.mockResolvedValue({});
    fake.release.mockResolvedValue();
    vi.spyOn(EditorLease.prototype, "acquire").mockResolvedValue(true);
    vi.spyOn(EditorLease.prototype, "release").mockImplementation(() => {});
    service = new BackgroundUnity();
  });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  it("requires the checkout lease but not launch capacity to recover a standalone test", async () => {
    fake.capacity.mockResolvedValue({ availableBytes: gib });
    expect(await service.reserve()).toMatch(/内存/);
    expect(EditorLease.prototype.acquire).not.toHaveBeenCalled();
    vi.mocked(EditorLease.prototype.acquire).mockResolvedValueOnce(false);
    expect(await service.reserveCleanup()).toMatch(/工作台/);
    expect(await service.reserveCleanup()).toBeUndefined();
    expect(EditorLease.prototype.acquire).toHaveBeenCalledTimes(2);
    expect(fake.capacity).toHaveBeenCalledOnce();
    expect(fake.execute).not.toHaveBeenCalled();
    await service.release();
  });

  function complete(id: string, physicalMB: number, commitMB: number, overrides: Partial<UnityMetrics> = {}) {
    fake.status.runId = id;
    const bytes = (v: number) => v * 1024 ** 2;
    const editor = { pid: fake.status.pid, startedAt: fake.status.started, name: "Unity", role: "editor" as const,
      privateWorkingSetBytes: bytes(physicalMB), privateBytes: bytes(commitMB) };
    fake.snapshot.mockReturnValue({ stale: false, sampledAt: Date.now(), runPeakBytes: bytes(physicalMB),
      processes: [editor, { ...editor, pid: 777, name: "csc", role: "compiler", privateWorkingSetBytes: bytes(4096) }],
      ...overrides });
    service.idle();
    vi.advanceTimersByTime(100);
  }

  it("recycles a resident only after three separate rounds of sustained private growth and leaves admission open", async () => {
    const pause = vi.fn();
    service = new BackgroundUnity(pause);
    complete("base", 600, 810);
    complete("high-1", 910, 1150);
    complete("high-1", 980, 1230);
    await vi.advanceTimersByTimeAsync(30_000);
    complete("high-2", 920, 1160);
    expect(fake.release).not.toHaveBeenCalled();
    complete("high-3", 930, 1170);
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.release).toHaveBeenCalledOnce();
    expect(EditorLease.prototype.release).toHaveBeenCalledOnce();
    expect(service.reason).toMatch(/连续 3 轮.*600 MB.*930 MB/);
    expect(pause).not.toHaveBeenCalled();
    expect(await service.reserve()).toBeUndefined();
    expect(service.busy).toBe(false);
    await service.stop();
  });

  it("disregards transient spikes, child memory, old samples and growth from a previous Editor generation", async () => {
    complete("base", 500, 700);
    complete("peak", 900, 1200);
    complete("below", 520, 760);
    for (const i of [1, 2, 3, 4]) {
      complete("commit-" + i, 755, 1200);
      complete("working-" + i, 1100, 955);
      complete("stale-" + i, 1300, 1600, { stale: true });
      complete("no-own-sample-" + i, 1600, 1800, { runPeakBytes: undefined });
      complete("wrong-pid-" + i, 1600, 1800, { processes: [] });
    }
    complete("high-1", 960, 1500);
    complete("high-2", 990, 1600);
    fake.status.started++;
    complete("new", 1500, 1800);
    complete("steady", 1920, 2200);
    complete("steady2", 1920, 2200);
    complete("steady3", 1920, 2200);
    expect(fake.release).not.toHaveBeenCalled();
    await service.stop();
  });

  it("pauses on a visible owned Editor window, ignoring another PID", async () => {
    const pause = vi.fn();
    service = new BackgroundUnity(pause);
    const target = { pid: fake.status.pid, editor: fake.status.editor, project: fake.status.cwd, startedAt: fake.status.started };
    const sample = { sampledAt: Date.now(), processors: 4, processes: [], visibleEditor: true };
    service.metrics.onSample!(sample, { ...target, pid: target.pid + 1 });
    expect(pause).not.toHaveBeenCalled();
    service.metrics.onSample!(sample, target);
    await vi.advanceTimersByTimeAsync(0);
    expect(pause).toHaveBeenCalledOnce();
    expect(fake.release).toHaveBeenCalledOnce();
    expect(service.reason).toContain("可见窗口");
  });

  it("ignores a brief memory dip and cancels only after sustained critical pressure", async () => {
    const record = vi.fn();
    service = new BackgroundUnity(undefined, record);
    fake.operation.mockImplementation(async (_, { signal }) => {
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    });
    service.start("test-only", run, spec);
    const target = { pid: fake.status.pid, editor: fake.status.editor, project: fake.status.cwd, startedAt: fake.status.started };
    const sample = (sampledAt: number, availableBytes: number) => service.metrics.onSample!({ sampledAt, availableBytes, processors: 8, processes: [] }, target);
    const signal = fake.operation.mock.calls[0]![1].signal;
    sample(0, gib / 2);
    sample(5000, gib * 5);
    sample(10000, gib / 2);
    expect(signal.aborted).toBe(false);
    sample(20100, gib / 2);
    expect(signal.aborted).toBe(true);
    expect(service.reason).toContain("持续 10 秒");
    fake.operation.mock.calls[0]![1].record?.({ event: "exit", pid: target.pid, cause: "canceled" });
    expect(record).toHaveBeenLastCalledWith(expect.objectContaining({ event: "exit", cause: "pressure" }));
    await service.stop();
  });

  it("reserves no pipe under memory pressure and reports a conflicting Host separately", async () => {
    fake.capacity.mockResolvedValueOnce({ availableBytes: 8 * gib, commitAvailableBytes: gib });
    expect(await service.reserve()).toContain("提交额度");
    expect(EditorLease.prototype.acquire).not.toHaveBeenCalled();
    vi.mocked(EditorLease.prototype.acquire).mockResolvedValueOnce(false);
    expect(await service.reserve()).toContain("另一工作台");
    expect(fake.operation).not.toHaveBeenCalled();
  });

  it("retains the slot across idle checks, ignores stale pressure and yields exactly once on a fresh low sample", async () => {
    expect(await service.reserve()).toBeUndefined();
    expect(service.owns(fake.status.cwd)).toBe(true);
    expect(service.owns(fake.status.cwd + "-other")).toBe(false);
    fake.snapshot.mockReturnValue({ stale: true, availableBytes: 0 });
    service.idle();
    service.idle();
    expect(vi.getTimerCount()).toBe(1);
    expect(fake.update).toHaveBeenCalledWith(expect.objectContaining({ pid: fake.status.pid, project: fake.status.cwd, idle: true }));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fake.release).not.toHaveBeenCalled();
    expect(EditorLease.prototype.release).not.toHaveBeenCalled();
    fake.snapshot.mockReturnValue({ stale: false, availableBytes: 1 * gib });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(service.reason).toContain("可用内存");
    expect(fake.release).toHaveBeenCalledOnce();
    expect(EditorLease.prototype.release).toHaveBeenCalledOnce();
    expect(fake.update).toHaveBeenLastCalledWith();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps one Editor through a short low sample without allowing a launch until admission recovers", async () => {
    const record = vi.fn();
    service = new BackgroundUnity(undefined, record);
    fake.snapshot.mockReturnValue({ sampledAt: Date.now(), availableBytes: 3.3 * gib });
    service.idle();
    await vi.advanceTimersByTimeAsync(10_000);
    fake.capacity.mockResolvedValueOnce({ availableBytes: 3 * gib });
    expect(await service.reserve("waiting")).toContain("内存");
    expect(EditorLease.prototype.acquire).not.toHaveBeenCalled();
    fake.capacity.mockResolvedValueOnce({ availableBytes: 5 * gib, commitAvailableBytes: 3 * gib });
    expect(await service.reserve("waiting")).toBeUndefined();
    expect(fake.release).not.toHaveBeenCalled();
    expect(record.mock.calls.map(([e]) => e.event)).toEqual(["idle-low", "capacity-wait", "recovered"]);
    expect(record.mock.calls[1]![0]).toMatchObject({ pid: 127, runId: "waiting", availableBytes: 3 * gib });
    await service.stop();
  });

  it("counts fresh samples per generation, never repeated polls, and retires after sustained idle pressure", async () => {
    const first = Date.now();
    fake.snapshot.mockReturnValue({ sampledAt: first, commitAvailableBytes: gib });
    service.idle();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fake.release).not.toHaveBeenCalled();
    fake.status.started++;
    fake.snapshot.mockImplementation(() => ({ sampledAt: Date.now(), commitAvailableBytes: gib }));
    service.idle();
    await vi.advanceTimersByTimeAsync(19_999);
    expect(fake.release).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.release).toHaveBeenCalledExactlyOnceWith("idle-capacity");
  });

  it("does not delay critical idle pressure or bypass admission after a persistent shortage", async () => {
    fake.capacity.mockResolvedValue({ availableBytes: 3 * gib });
    expect(await service.reserve()).toContain("内存");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await service.reserve()).toContain("内存");
    expect(fake.release).toHaveBeenCalledWith("admission-capacity");
    fake.snapshot.mockReturnValue({ sampledAt: Date.now(), availableBytes: gib / 2 });
    service.idle();
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.release).toHaveBeenLastCalledWith("idle-capacity");
    expect(EditorLease.prototype.acquire).not.toHaveBeenCalled();
  });

  it("drains a running request before releasing, cancels only its own ID and preserves the reason", async () => {
    fake.operation.mockImplementation(async (_, { signal }) => {
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      signal.throwIfAborted();
    });
    expect(await service.reserve()).toBeUndefined();
    service.start("test-only", run, spec);
    expect(() => service.start("test-only", run, spec)).toThrow();
    service.cancel("different-run");
    expect(fake.operation.mock.calls[0]![1].signal.aborted).toBe(false);
    const retiring = service.release();
    expect(service.release()).toBe(retiring);
    expect(service.stopping).toBe(true);
    expect(fake.release).not.toHaveBeenCalled();
    service.cancel(run.id);
    await retiring;
    expect(service.error(run.id)).toContain("停止");
    expect(service.error("different-run")).toBeUndefined();
    expect(service.busy).toBe(false);
    expect(EditorLease.prototype.release).toHaveBeenCalledOnce();
  });

  it("releases the old resident before allowing the batch fallback and closes the metrics reader when stopped", async () => {
    fake.supports.mockReturnValue(true);
    fake.execute.mockResolvedValue("unsupported");
    fake.operation.mockImplementation(async (_, managed) => {
      const outcome = await managed.run(managed.spec, async () => {}, async () => {});
      expect(outcome).toBe("unsupported");
      expect(fake.release).toHaveBeenCalledOnce();
    });
    expect(await service.reserve()).toBeUndefined();
    service.start("test-only", run, spec);
    await vi.advanceTimersByTimeAsync(0);
    expect(service.error(run.id)).toBeUndefined();
    expect(service.reason).toContain("单次");
    service.idle();
    await service.stop();
    expect(fake.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("binds a search startup failure to one live request and drops it on the next launch", async () => {
    fake.operation.mockImplementationOnce(async (_, managed) => { managed.searchStartupFailed?.(); }).mockResolvedValueOnce(undefined);
    service.start("test-only", run, spec);
    await service.completion;
    expect(service.failedBeforeDispatch(run.id)).toBe(true);
    expect(service.failedBeforeDispatch("other")).toBe(false);
    service.start("test-only", { id: "next" }, { ...spec, runId: "next" });
    await service.completion;
    expect(service.failedBeforeDispatch(run.id)).toBe(false);
    await service.stop();
  });

  it("keeps a healthy Editor after success and never retries a failed resident run in another process", async () => {
    fake.supports.mockReturnValue(true);
    fake.execute.mockResolvedValueOnce("completed").mockRejectedValueOnce(new Error("重载失败"));
    fake.operation.mockImplementation(async (_, managed) => {
      expect(await managed.run(managed.spec, async () => {}, async () => {})).toBe("completed");
    });
    expect(await service.reserve()).toBeUndefined();
    service.start("test-only", run, spec);
    await vi.advanceTimersByTimeAsync(0);
    expect(service.error(run.id)).toBeUndefined();
    expect(fake.release).not.toHaveBeenCalled();
    service.idle();
    expect(await service.reserve()).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    service.start("test-only", { ...run, id: "second" }, { ...spec, runId: "second" });
    await vi.advanceTimersByTimeAsync(0);
    expect(service.error("second")).toBe("重载失败");
    expect(fake.release).toHaveBeenCalledOnce();
    expect(fake.operation).toHaveBeenCalledTimes(2);
    await service.stop();
  });

  it("will not take the process slot after a shutdown while the capacity query is pending", async () => {
    let reply!: () => void;
    fake.capacity.mockImplementationOnce(() => new Promise(resolve => { reply = () => resolve({}); }));
    const pending = service.reserve();
    const stopping = service.stop();
    reply();
    await stopping;
    expect(await pending).toBeTruthy();
    expect(EditorLease.prototype.acquire).not.toHaveBeenCalled();
    expect(fake.close).toHaveBeenCalledOnce();
  });

  it("relinquishes a late lease grant after a stop, even if the pipe had not yet been acquired when stopped", async () => {
    let reply!: () => void;
    let held = false;
    vi.mocked(EditorLease.prototype.acquire).mockImplementationOnce(() => new Promise(resolve => {
      reply = () => { held = true; resolve(true); };
    }));
    vi.mocked(EditorLease.prototype.release).mockImplementation(() => { held = false; });
    const pending = service.reserve();
    await vi.advanceTimersByTimeAsync(0);
    const stopping = service.stop();
    await vi.advanceTimersByTimeAsync(0);
    reply();
    await stopping;
    expect(await pending).toBeTruthy();
    expect(held).toBe(false);
    expect(fake.operation).not.toHaveBeenCalled();
  });
});
