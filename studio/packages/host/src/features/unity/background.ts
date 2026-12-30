import { createServer, type Server } from "node:net";
import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { UnityMetrics } from "@amo-studio/protocol";
import { queryUnityCapacity, UnityProcessMetrics } from "./process-metrics.js";
import { EditorOwner, type EditorLaunch } from "./editor-owner.js";
import { ResidentUnity, type ResidentTarget, type WarmProgress } from "./resident-unity.js";
import { runUnityReviewProcess, type UnityLaunch } from "./shared-process.js";
import type { UnityReviewRun } from "./shared-review.js";
import type { EditorRecorder, ReleaseCause } from "./editor-events.js";

// A multi-install desktop may have several independent Hosts and data directories.
// Never accept commands on the lease pipe. Windows releases it when its owner exits.
export class EditorLease {
  private server?: Server;
  private acquiring?: Promise<boolean>;
  private revision = 0;
  reason?: string;
  constructor(private readonly pipe = "\\\\.\\pipe\\amo-studio-unity-acceptance-v1", private readonly owner = new EditorOwner()) {}
  async acquire(): Promise<boolean> {
    if (this.server?.listening) return true;
    if (process.platform !== "win32") return false;
    return this.acquiring ??= this.claim(this.revision).finally(() => { this.acquiring = undefined; });
  }
  private async claim(revision: number) {
    this.reason = undefined;
    const server = createServer(socket => socket.destroy());
    const listening = await new Promise<boolean>(resolve => {
      server.once("error", () => resolve(false));
      server.listen(this.pipe, () => {
        server.unref();
        resolve(true);
      });
    });
    if (!listening) return false;
    try {
      this.reason = await this.owner.blocker();
      if (this.reason || revision !== this.revision) return false;
      this.server = server;
      return true;
    } finally {
      if (this.server !== server) server.close();
    }
  }
  async noteEditor(pid: number, launch: EditorLaunch) {
    if (!this.server?.listening) throw new Error("后台 Unity 未取得独占运行许可。");
    await this.owner.noteEditor(pid, launch);
  }
  release() {
    this.revision++;
    if (this.server) this.owner.release();
    this.server?.close();
    this.server = undefined;
  }
}

export function capacityWarning(availableBytes?: number, commitAvailableBytes?: number) {
  const gib = 1024 ** 3;
  for (const [label, value, threshold] of [["系统可用内存", availableBytes, 4], ["系统可用提交额度", commitAvailableBytes, 2]] as const) {
    if (value === undefined || !Number.isFinite(value) || value >= threshold * gib) continue;
    // A one-decimal display can round up to the launch threshold, e.g. 2030 MB shows as 2.0 GB.
    const gb = (Math.max(0, value) / gib).toFixed(1);
    const precise = Number(gb) >= threshold || Number(gb) === 0;
    const remaining = precise ? Math.floor(Math.max(0, value) / 1024 ** 2) + " MB" : gb + " GB";
    const required = precise ? threshold * 1024 + " MB" : threshold + " GB";
    return label + "仅剩 " + remaining + "，启动后台 Unity 至少需要 " + required + "。";
  }
}

type Capacity = Pick<UnityMetrics, "availableBytes" | "commitAvailableBytes">;
const critical = (s: Capacity) => (s.availableBytes ?? Infinity) < 1024 ** 3 || (s.commitAvailableBytes ?? Infinity) < 512 * 1024 ** 2;
const counters = (s: Capacity) => ({ availableBytes: s.availableBytes, commitAvailableBytes: s.commitAvailableBytes });

/** The lease spans idle periods too. Only the child handle or the bound resident adapter may stop Unity. */
export class BackgroundUnity {
  private readonly lease = new EditorLease();
  readonly resident = new ResidentUnity();
  readonly metrics = new UnityProcessMetrics();
  private active?: { id: string; abort: AbortController; done: Promise<void>; pid?: number; started?: number };
  private retiring?: Promise<void>;
  private generation = 0;
  private idleTimer?: NodeJS.Timeout;
  private launchError?: { id: string; message: string };
  private searchFailureId?: string;
  failedBeforeDispatch(id: string) { return this.searchFailureId === id; }
  reason?: string;
  private pressureSince?: number;
  private capacityBlocked = false;
  get waitingForMemory() { return this.capacityBlocked; }
  private footprint?: { pid: number; started: number; physical: number; commit: number; runId: string; sampledAt: number; high: number };
  private low?: { pid: number; started: number; since: number; last: number };
  private interrupted?: { pid: number; cause: "pressure" | "visible" };
  private readonly processEvent: EditorRecorder = event => {
    // A safety abort also cancels the underlying command. Preserve its original cause
    // in the exit summary instead of attributing it to a cancellation by the user.
    if (event.event === "start") this.interrupted = undefined;
    if (this.interrupted && event.pid === this.interrupted.pid && (event.event === "release" || event.event === "exit")) {
      event = { ...event, cause: this.interrupted.cause };
      if (event.event === "exit") this.interrupted = undefined;
    }
    this.record?.(event);
  };
  constructor(private readonly pauseUnsafe?: () => void, private readonly record?: EditorRecorder, private readonly released?: () => void) {
    this.resident.onEvent = this.processEvent;
    this.metrics.onSample = (sample, target) => {
      if (target.pid !== this.pid) return;
      const low = critical(sample);
      this.pressureSince = low ? this.pressureSince ?? sample.sampledAt : undefined;
      if (!sample.visibleEditor && (this.pressureSince === undefined || sample.sampledAt - this.pressureSince < 10_000)) return;
      this.reason = sample.visibleEditor ? "后台 Editor 出现可见窗口，已停止并暂停接单。请检查工程启动项。" :
        "可用内存不足 1 GB 或剩余提交额度不足 512 MB 已持续 10 秒，后台验收已让出资源。";
      const cause = sample.visibleEditor ? "visible" : "pressure";
      if (this.interrupted?.pid === target.pid) return;
      this.interrupted = { pid: target.pid, cause };
      this.record?.({ event: "protection", cause, pid: target.pid, runId: this.active?.id ?? this.status.runId, started: this.startedAt,
        sampledAt: sample.sampledAt, ...counters(sample) });
      if (sample.visibleEditor) this.pauseUnsafe?.();
      if (this.active) this.active.abort.abort(new Error(this.reason));
      else void this.release(cause).catch(() => {});
    };
  }

  get busy() { return !!this.active || !!this.retiring; }
  get activeRunId() { return this.active?.id; }
  get stopping() { return !!this.retiring; }
  get status() { return this.resident.status; }
  get pid() { return this.status.pid ?? this.active?.pid; }
  get startedAt() { return this.status.started ?? this.active?.started; }
  error(id: string) { return this.launchError?.id === id ? this.launchError.message : undefined; }
  owns(project?: string) {
    return !!project && !!this.status.cwd && this.status.state !== "closed" && !relative(project, this.status.cwd);
  }
  // The launch floor still blocks dispatch. Give the same healthy idle process two polling
  // intervals to recover from temporary demand, never counting the same sample twice.
  private holdIdle(capacity: Capacity, at: number) {
    const { pid, started, state, runId } = this.status;
    if (!pid || !started || state !== "idle" || critical(capacity)) return false;
    const prior = this.low;
    if (!prior || prior.pid !== pid || prior.started !== started || at - prior.last > 30_000) {
      this.low = { pid, started, since: at, last: at };
      this.record?.({ event: "idle-low", pid, started, runId, sampledAt: at, ...counters(capacity) });
    } else if (at > prior.last) {
      prior.last = at;
      if (at - prior.since >= 20_000) return false;
    }
    return true;
  }

  private recovered(at: number) {
    if (!this.low || at < this.low.last) return;
    this.record?.({ event: "recovered", pid: this.low.pid, started: this.low.started, sampledAt: at });
    this.low = undefined;
  }

  async reserve(runId?: string): Promise<string | undefined> {
    this.capacityBlocked = false;
    if (this.retiring) await this.retiring;
    if (this.active) return "上一轮正在退出，释放后继续。";
    const generation = this.generation;
    const capacity = await queryUnityCapacity();
    if (this.generation !== generation) return "后台 Unity 正在退出。";
    const wait = capacityWarning(capacity.availableBytes, capacity.commitAvailableBytes);
    if (wait) {
      this.capacityBlocked = true;
      const sampledAt = Date.now();
      this.record?.({ event: "capacity-wait", pid: this.pid, started: this.startedAt, runId, sampledAt, ...counters(capacity) });
      if (!this.holdIdle(capacity, sampledAt)) { this.reason = wait; await this.release("admission-capacity"); }
      return wait;
    }
    this.recovered(Date.now());
    return this.claimCheckout(generation);
  }
  // Restoring files never starts an Editor. It still needs the cross-Host lease,
  // even when the machine does not have enough free memory for a new Editor.
  async reserveCleanup(): Promise<string | undefined> {
    if (this.retiring) await this.retiring;
    if (this.active) return "上一轮正在退出，释放后继续。";
    return this.claimCheckout(this.generation);
  }
  private async claimCheckout(generation: number): Promise<string | undefined> {
    if (!await this.lease.acquire()) return this.lease.reason ?? "另一工作台正在使用后台 Unity，释放后自动继续。";
    if (this.generation !== generation) { this.lease.release(); return "后台 Unity 正在退出。"; }
    clearInterval(this.idleTimer);
    this.idleTimer = undefined;
  }

  async warm(directory: string, target: ResidentTarget, signal: AbortSignal, progress?: WarmProgress) {
    this.reason = undefined;
    this.launchError = undefined;
    await this.bootstrap("standby", target.cwd, undefined, (cancel, started) =>
      this.resident.warm(directory, target, AbortSignal.any([signal, cancel]), pid => started(pid, target.editor), progress));
  }

  async bootstrap<T>(id: string, project: string, logPath: string | undefined, work: (signal: AbortSignal, started: (pid: number, editor: string) => Promise<void>) => Promise<T>) {
    if (this.busy) throw new Error("后台 Unity 尚未释放。");
    const abort = new AbortController();
    this.pressureSince = undefined;
    const result = Promise.resolve().then(() => work(abort.signal, async (pid, editor) => {
      const resident = logPath === undefined ? this.status : undefined;
      const log = logPath ?? resident?.logPath;
      if (!log || resident && (resident.pid !== pid || !resident.started)) throw new Error("常驻预热的进程已变化。");
      const startedAt = resident?.started ?? Date.now();
      const target = { editor, project, logPath: log, startedAt };
      await this.lease.noteEditor(pid, target);
      abort.signal.throwIfAborted();
      if (this.active?.id !== id) throw new Error("本轮预热已结束。");
      this.active.pid = pid;
      this.active.started = startedAt;
      this.metrics.update({ ...target, pid, ...(!resident && { runId: id, runnerPid: process.pid }) });
    })).finally(() => { this.active = undefined; this.metrics.close(); });
    this.active = { id, abort, done: result.then(() => {}, () => {}) };
    return result;
  }

  start(dir: string, run: Pick<UnityReviewRun, "id">, spec: UnityLaunch, onPid?: (pid: number) => void, requireResident = false) {
    if (this.active || this.retiring) throw new Error("后台 Unity 尚未释放上一轮运行。");
    const abort = new AbortController();
    if (!requireResident) this.pressureSince = undefined;
    this.launchError = undefined;
    this.searchFailureId = undefined;
    this.reason = undefined;
    const priorPid = this.status.pid;
    const done = runUnityReviewProcess(dir, {
      searchStartupFailed: () => { if (!requireResident && !abort.signal.aborted) this.searchFailureId = run.id; },
      signal: abort.signal,
      record: this.processEvent,
      spec,
      execution: pid => this.status.pid === pid ? { execution: priorPid === pid ? "reused" : "resident" } :
        { execution: "batch", reason: this.reason },
      started: async pid => {
        if (!this.active || this.active.id !== run.id) throw new Error("后台验收的申请已失效。");
        const editor = this.status;
        const startedAt = editor.started ?? Date.now();
        this.record?.({ event: "dispatch", runId: run.id, pid, started: startedAt,
          execution: editor.pid === pid ? priorPid === pid ? "reused" : "resident" : "batch" });
        const target = { editor: spec.editor, project: spec.cwd, startedAt, logPath: editor.logPath ?? join(dir, "editor.log") };
        await this.lease.noteEditor(pid, target);
        abort.signal.throwIfAborted();
        if (this.active?.id !== run.id) throw new Error("这次后台验收已经结束。");
        this.active.pid = pid;
        this.active.started = startedAt;
        onPid?.(pid);
        this.metrics.update({ ...target, pid, runId: run.id, runnerPid: editor.pid ? undefined : process.pid });
      },
      run: async (input, started, executing) => {
        if (this.resident.supports(input)) {
          try {
            const result = await this.resident.run(dir, input, started, abort.signal, requireResident, executing);
            if (result === "completed") { this.reason = undefined; return result; }
          } catch (error) {
            await this.resident.release("failure");
            this.reason = this.status.reason;
            throw error;
          }
        }
        if (requireResident) throw new Error(this.reason ?? this.status.reason ?? "连续自检的后台实例已退出，未启动替代进程。");
        await this.resident.release("incompatible");
        this.reason = this.status.reason ?? "本轮未满足常驻复用条件，使用单次后台批处理。";
        return "unsupported";
      },
    }).catch(error => {
      this.launchError = { id: run.id, message: error instanceof Error ? error.message : "后台验收运行器异常退出。" };
    }).finally(() => { this.active = undefined; });
    this.active = { id: run.id, abort, done };
  }
  get completion() { return this.active?.done; }

  cancel(id: string) {
    if (this.active?.id === id) this.active.abort.abort(new Error("用户已停止本轮后台 Unity 验收。"));
  }

  // Compare the Editor itself across completed runs. Import workers, paged-in memory and
  // repeated idle polls must not turn a single expensive test into a forced restart.
  private growthWarning(pid: number, started: number, runId: string | undefined, sample?: UnityMetrics) {
    if (!runId) return;
    const prior = this.footprint;
    const same = prior && prior.pid === pid && prior.started === started;
    if (same && prior.runId === runId) return;
    const editor = sample?.processes?.find(p => p.role === "editor" && p.pid === pid);
    const physical = editor?.privateWorkingSetBytes, commit = editor?.privateBytes;
    if (!sample || sample.stale || !sample.runPeakBytes || !physical || !commit || same && sample.sampledAt <= prior.sampledAt) {
      if (same) prior.high = 0;
      return;
    }
    if (!same) {
      this.footprint = { pid, started, physical, commit, runId, sampledAt: sample.sampledAt, high: 0 };
      return;
    }
    prior.runId = runId;
    prior.sampledAt = sample.sampledAt;
    const mb = 1024 ** 2;
    const elevated = physical - prior.physical >= Math.max(256 * mb, prior.physical / 2) && commit - prior.commit >= 256 * mb;
    prior.high = elevated ? prior.high + 1 : 0;
    if (prior.high >= 3) return "常驻 Editor 连续 3 轮内存偏高，专用工作集从 " + Math.round(prior.physical / mb) + " MB 增至 " +
      Math.round(physical / mb) + " MB。本轮已结束，释放后下次验收会自动启动新实例。";
  }

  /** After a run, release the process slot unless we still own a live, reusable Editor. */
  idle() {
    if (this.busy) return;
    if (!this.status.pid || this.status.state === "closed") {
      this.footprint = undefined;
      this.lease.release();
      this.metrics.update();
      return;
    }
    const check = () => {
      if (this.busy) return;
      const { pid, cwd, editor, started, logPath, runId, state } = this.status;
      if (!pid || !cwd || !editor || !started) { void this.release().catch(() => {}); return; }
      this.metrics.update({ pid, project: cwd, editor, startedAt: started, logPath, runId, idle: true });
      const sample = this.metrics.snapshot();
      if (state !== "idle") return;
      const growth = this.growthWarning(pid, started, runId, sample);
      if (growth) { this.reason = growth; void this.release("growth").catch(() => {}); return; }
      if (!sample || sample.stale) return;
      const warning = capacityWarning(sample.availableBytes, sample.commitAvailableBytes);
      const at = sample.sampledAt ?? Date.now();
      if (!warning) { this.recovered(at); return; }
      if (this.holdIdle(sample, at)) return;
      this.reason = warning;
      this.record?.({ event: "protection", pid, started, runId, cause: "idle-capacity", sampledAt: at, ...counters(sample) });
      void this.release("idle-capacity").catch(() => {});
    };
    this.idleTimer ??= setInterval(check, 10_000);
    this.idleTimer.unref();
    check();
  }

  release(cause: ReleaseCause = "release") {
    this.generation++;
    if (this.retiring) return this.retiring;
    this.retiring = (async () => {
      clearInterval(this.idleTimer);
      this.idleTimer = undefined;
      this.footprint = undefined;
      this.low = undefined;
      await this.active?.done;
      await this.resident.release(cause);
      this.lease.release();
      this.metrics.update();
    })().finally(() => {
      this.retiring = undefined;
      if (cause !== "shutdown" && !this.pid) this.released?.();
    });
    return this.retiring;
  }

  async stop() {
    this.active?.abort.abort(new Error("工作台退出，本轮后台 Unity 验收已停止。"));
    try { await this.release("shutdown"); }
    finally { this.metrics.close(); }
  }
}

export function activeEditorVersion(project?: string) {
  if (!project) return;
  const path = join(project, "ProjectSettings", "ProjectVersion.txt");
  try { if (existsSync(path)) return /^m_EditorVersion:\s*(\S+)/m.exec(readFileSync(path, "utf8"))?.[1]; }
  catch { /* An interrupted checkout has no verified Editor version. */ }
}
