import type { UnityMetrics, UnityProcessUsage, UnityUsage, UnityUsagePoint } from "@amo-studio/protocol";
import { WindowsProcessProbe, type ProcessCounters, type ProcessProbe, type ProcessSample, type UnityProcessTarget } from "./process-metrics-probe.js";

export type { UnityProcessTarget } from "./process-metrics-probe.js";
export { queryUnityCapacity } from "./process-metrics-probe.js";

const historyMs = 15 * 60_000;
const period = (target?: UnityProcessTarget) => target?.idle ? 10_000 : 2_000;
const counter = (n?: number): n is number => n !== undefined && Number.isFinite(n) && n >= 0;
const measured = (n?: number) => counter(n) ? n : undefined;
const percent = (n: number) => Math.min(100, n);
const max = (peak?: number, current?: number) => current === undefined ? peak : Math.max(peak ?? 0, current);

function sum(rows: UnityProcessUsage[], key: keyof UnityUsage): number | undefined {
  let total = 0;
  for (const row of rows) {
    const n = row[key];
    if (!counter(n)) return;
    total += n;
  }
  return total;
}

function rate(now: number, previous: number | undefined, ms: number) {
  return ms > 0 && counter(now) && counter(previous) && now >= previous ? (now - previous) * 1000 / ms : undefined;
}

function usage(row: ProcessCounters, before: ProcessCounters | undefined, ms: number, processors: number, engines: Map<string, number>): UnityProcessUsage {
  const { pid, startedAt, name, role, workingSetBytes, privateWorkingSetBytes, privateBytes, gpuBytes } = row;
  // The counters measure 100ns ticks. Normalize process CPU to the whole machine. For GPU,
  // add each engine across processes first, then show the busiest engine, never a sum of percentages.
  const cpuRate = rate(row.cpuTicks, before?.cpuTicks, ms);
  let gpuPercent: number | undefined;
  for (const [engine, value] of Object.entries(row.engines ?? {})) {
    const ticks = rate(value, before?.engines?.[engine], ms);
    if (ticks === undefined) continue;
    gpuPercent = max(gpuPercent, percent(ticks / 100_000));
    engines.set(engine, (engines.get(engine) ?? 0) + ticks / 100_000);
  }
  return {
    pid, startedAt, name, role, workingSetBytes: measured(workingSetBytes), privateWorkingSetBytes: measured(privateWorkingSetBytes),
    privateBytes: measured(privateBytes), gpuBytes: measured(gpuBytes), gpuPercent,
    cpuPercent: cpuRate !== undefined && processors > 0 ? percent(cpuRate / (100_000 * processors)) : undefined,
    readBytesPerSecond: rate(row.readBytes, before?.readBytes, ms), writeBytesPerSecond: rate(row.writeBytes, before?.writeBytes, ms),
  };
}

function combine(sample: ProcessSample, previous: ProcessSample | undefined, prior: UnityMetrics | undefined): UnityMetrics {
  const { sampledAt, availableBytes, commitAvailableBytes, freeDiskBytes } = sample;
  const ms = sampledAt - (previous?.sampledAt ?? sampledAt);
  const engines = new Map<string, number>();
  const processes = sample.processes.map(row => usage(row, previous?.processes.find(p => p.pid === row.pid && p.birth === row.birth), ms, sample.processors, engines))
    .sort((a, b) => Number(b.role === "editor") - Number(a.role === "editor") || a.pid - b.pid);
  const privateWorkingSetBytes = sum(processes, "privateWorkingSetBytes");
  const cpu = sum(processes, "cpuPercent");
  const point: UnityUsagePoint = {
    sampledAt, privateWorkingSetBytes, workingSetBytes: sum(processes, "workingSetBytes"), privateBytes: sum(processes, "privateBytes"),
    cpuPercent: cpu === undefined ? undefined : percent(cpu),
    readBytesPerSecond: sum(processes, "readBytesPerSecond"), writeBytesPerSecond: sum(processes, "writeBytesPerSecond"),
    gpuBytes: sum(processes, "gpuBytes"), gpuPercent: engines.size ? percent(Math.max(...engines.values())) : undefined,
  };
  const history = (prior?.history ?? []).filter(p => p.sampledAt >= sampledAt - historyMs).slice(-449);
  return {
    ...point, availableBytes: measured(availableBytes), commitAvailableBytes: measured(commitAvailableBytes), freeDiskBytes: measured(freeDiskBytes),
    processes, stale: false, history: [...history, point],
    peakBytes: max(prior?.peakBytes, privateWorkingSetBytes), runPeakBytes: max(prior?.runPeakBytes, privateWorkingSetBytes),
  };
}

/** One sampler per Host, independent of the number of connected UI views. */
export class UnityProcessMetrics {
  onSample?: (sample: ProcessSample, target: UnityProcessTarget) => void;
  private target?: UnityProcessTarget;
  private probe?: ProcessProbe;
  private timer?: NodeJS.Timeout;
  private previous?: ProcessSample;
  private last?: UnityMetrics;
  private runPeak?: number;

  constructor(private readonly create: (target: UnityProcessTarget) => ProcessProbe | undefined =
    target => process.platform === "win32" ? new WindowsProcessProbe(target) : undefined) {}

  update(target?: UnityProcessTarget) {
    if (!target || !Number.isSafeInteger(target.pid) || target.pid <= 0 || !target.editor || !target.project || !counter(target.startedAt)) {
      this.close();
      return;
    }
    const old = this.target;
    if (old && target.pid === old.pid && target.startedAt === old.startedAt && target.editor === old.editor &&
        target.project === old.project && target.runnerPid === old.runnerPid && target.logPath === old.logPath) {
      if (old.runId !== target.runId) {
        this.runPeak = undefined;
        if (this.last) this.last = { ...this.last, runPeakBytes: undefined };
      }
      this.target = { ...target };
      if (old.idle && !target.idle && this.timer && this.probe) {
        clearTimeout(this.timer);
        void this.collect(this.probe);
      }
      return;
    }
    this.close();
    this.target = { ...target };
    this.probe = this.create(this.target);
    if (this.probe) void this.collect(this.probe);
  }

  snapshot(): UnityMetrics | undefined {
    const result = this.last;
    return result && Date.now() - result.sampledAt > 3 * period(this.target) ? { ...result, stale: true } : result;
  }

  // The Editor can exit well before image encoding or NUnit inspection finishes.
  peakFor(runId: string): number | undefined {
    return this.target?.runId === runId ? this.runPeak : undefined;
  }

  close() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.probe?.close();
    this.probe = undefined;
    this.target = undefined;
    this.previous = undefined;
    this.last = undefined;
    this.runPeak = undefined;
  }

  private async collect(probe: ProcessProbe) {
    this.timer = undefined;
    const target = this.target!;
    const start = Date.now();
    let delay = period(target);
    try {
      const sample = await probe.sample();
      if (this.probe !== probe) return;
      const editor = sample?.processes.find(p => p.role === "editor");
      const prior = this.previous?.processes.find(p => p.role === "editor");
      if (!editor || !sample || editor.pid !== target.pid || editor.startedAt < target.startedAt - 1000 || editor.startedAt > sample.sampledAt ||
          !editor.birth || (prior && prior.birth !== editor.birth)) {
        // A reused PID must never inherit an old measurement, even if it points at the same Unity installation.
        this.last = undefined;
        this.previous = undefined;
        probe.close();
        this.probe = undefined;
        return;
      }
      if (this.target?.runId === target.runId && (!this.previous || sample.sampledAt > this.previous.sampledAt)) {
        this.last = combine(sample, this.previous, this.last);
        this.runPeak = this.last.runPeakBytes;
        this.previous = sample;
        this.onSample?.(sample, target);
      }
      delay = period(this.target);
    } catch {
      if (this.probe !== probe) return;
      if (this.last) this.last = { ...this.last, stale: true };
      delay = 15_000;
    }
    this.timer = setTimeout(() => void this.collect(probe), Math.max(500, delay - (Date.now() - start)));
    this.timer.unref();
  }
}
