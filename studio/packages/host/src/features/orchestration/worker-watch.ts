import { createHash } from "node:crypto";
import type { SessionItem } from "@amo-studio/protocol";

export type WorkTurn = Extract<SessionItem, { type: "turn" }>;
type Evidence = { previous: string; current: string; kind: string };
export type WatchSignal = {
  turn: WorkTurn; stage: "remind" | "review"; reason: string; cycle: number;
  calls: number; compactions: number; evidence?: Evidence; returnedId?: string;
};
type Window = {
  readOnly: boolean; turn: WorkTurn; seen: Set<string>; calls: number; compactions: number;
  queries: Map<string, { id: string; context?: string }>; context?: string;
  lastQuery?: string; remindedPath?: string; transitions: Set<string>; failures: Map<string, string>;
  step: "observe" | "reminded" | "reviewed"; cycle: number; returnedId?: string;
  switchId?: string; pending?: WatchSignal; since: number; lastPulse: number;
};

// Observations can ask a question, never interrupt a turn. Keep only fingerprints and item ids.
// Different ranges, outputs or directories are different evidence, even for the same file name.
export class WorkerWatch {
  private readonly windows = new Map<string, Window>();
  changed?: (sessionId: string) => void;
  invalidated?: (turn: WorkTurn) => void;
  constructor(private readonly alert: (signal: WatchSignal) => boolean | "reviewed" | void) {}

  status(sessionId: string) {
    const w = this.windows.get(sessionId);
    return w && { stage: w.step, since: w.since, calls: w.calls, compactions: w.compactions, ...(w.readOnly && { readOnly: true }) };
  }

  private pulse(w: Window) {
    w.lastPulse = Date.now();
    this.changed?.(w.turn.sessionId);
  }

  watching(turn: WorkTurn, cycle?: number): boolean {
    const w = this.windows.get(turn.sessionId);
    return !!w && w.turn.id === turn.id && (cycle === undefined || w.cycle === cycle);
  }

  current(sessionId: string): { turn: WorkTurn; cycle: number; readOnly: boolean } | undefined {
    const w = this.windows.get(sessionId);
    return w && { turn: w.turn, cycle: w.cycle, readOnly: w.readOnly };
  }

  start(turn: WorkTurn, returnedId?: string, readOnly = false) {
    this.clear(turn.sessionId);
    const w: Window = { turn, readOnly, returnedId, seen: new Set(), queries: new Map(), transitions: new Set(),
      failures: new Map(), calls: 0, compactions: 0, step: "observe", cycle: 0, since: Date.now(), lastPulse: 0 };
    this.windows.set(turn.sessionId, w);
    this.pulse(w);
  }

  requestSwitch(sessionId: string, operationId?: string) {
    const w = this.windows.get(sessionId);
    if (!w || w.readOnly || w.switchId === operationId) return;
    this.progress(sessionId);
    w.switchId = operationId;
    if (operationId) this.signal(w, "review", "直属主控已指定接手人，原回合仍在进行");
  }

  private signal(w: Window, stage: WatchSignal["stage"], reason: string, evidence?: Evidence) {
    const { turn, cycle, calls, compactions, returnedId } = w;
    w.pending = { turn, stage, reason, cycle, calls, compactions, returnedId, evidence };
    this.retry(turn.sessionId);
  }

  // A tool, approval or dispatch in flight can temporarily prevent a notice. Retry on settlement.
  retry(sessionId: string) {
    const w = this.windows.get(sessionId);
    if (!w?.pending) return;
    const signal = w.pending;
    w.pending = undefined;
    const accepted = this.alert(signal);
    if (w !== this.windows.get(sessionId) || w.cycle !== signal.cycle) return;
    if (accepted === false) { w.pending = signal; return; }
    w.step = signal.stage === "review" || accepted === "reviewed" ? "reviewed" : "reminded";
    this.pulse(w);
  }

  observe(item: SessionItem) {
    const w = this.windows.get(item.sessionId);
    if (!w) return;
    if (item.type === "turn") {
      if (item.id === w.turn.id ? item.state !== "running" : item.seq > w.turn.seq) this.clear(item.sessionId);
      return;
    }
    if (item.seq <= w.turn.seq || w.seen.has(item.id)) return;
    if (item.type === "user" && !item.delivery || item.type === "background" || item.type === "approval" || item.type === "question") {
      w.seen.add(item.id);
      this.progress(item.sessionId);
      return;
    }
    const deferred = w.pending;
    if (item.type === "compaction" && item.state === "completed" && item.trigger !== "manual") {
      w.seen.add(item.id);
      w.context = item.id;
      w.compactions++;
    } else if (item.type === "tool" && item.status !== "running") {
      w.seen.add(item.id);
      if (item.kind === "edit" || item.files?.length || item.scriptWrites?.some(file => file.result === "changed")) {
        this.progress(item.sessionId);
        return;
      }
      w.calls++;
      if (!w.pending && w.step !== "reviewed") this.compare(w, item);
    } else return;
    if (deferred) this.retry(item.sessionId);
    // Only the display is throttled. Elapsed time and counters do not select any action.
    if (this.windows.get(item.sessionId) === w && Date.now() - w.lastPulse >= 30_000) this.pulse(w);
  }

  private compare(w: Window, item: Extract<SessionItem, { type: "tool" }>) {
    const kind = item.kind;
    if (!kind || !(item.summary || item.input) || item.status === "declined") return;
    // Frozen history is a read even when the runtime reports it as MCP. Other
    // MCP calls may poll or change state and must not count as repeated investigation.
    const history = kind === "mcp" && /^(?:mcp__amo__)?git_history$/.test(item.name) && !!item.input && !!item.detail?.trim();
    const query = history || kind === "read" || kind === "search" || kind === "list";
    const failed = item.status === "failed" || !!item.exitCode;
    // Command output is an observation, not proof of a write. Do not alert on
    // polling itself. Only compare identical non-empty results across context changes.
    if (!query && !(kind === "command" && item.detail?.trim())) return;
    const key = createHash("sha256").update(JSON.stringify([kind, item.name, item.cwd, item.summary, item.input, item.detail, item.exitCode, item.status])).digest("hex");
    if (failed) {
      const previous = w.failures.get(key);
      w.failures.set(key, item.id);
      if (previous && item.detail) this.signal(w, "review", "相同操作再次返回同一错误，尚未观察到修复", { previous, current: item.id, kind });
      return;
    }
    const prior = w.queries.get(key);
    w.queries.set(key, { id: item.id, context: w.context });
    const edge = query && w.lastQuery && w.lastQuery !== key ? w.lastQuery + key : undefined;
    if (query) w.lastQuery = key;
    const retraced = edge && w.transitions.has(edge);
    if (edge) w.transitions.add(edge);
    if (!prior) return;
    const evidence = { previous: prior.id, current: item.id, kind };
    if (w.context && prior.context !== w.context) {
      this.signal(w, "review", kind === "command" ? "上下文自动压缩后，相同命令得到相同的已记录输出，请核对是否在等待验证" :
        "上下文自动压缩后重新查询了相同资料，请判断是否仍在推进", evidence);
    } else if (retraced && w.step === "observe") {
      w.remindedPath = edge;
      this.signal(w, "remind", "再次沿相同路径查阅资料，请核对是否已有结论", evidence);
    } else if (edge && w.remindedPath === edge && w.step === "reminded") {
      this.signal(w, "review", "提醒后又沿原路径查到了相同资料，请核对是否有新结论", evidence);
    }
  }

  progress(sessionId: string) {
    const w = this.windows.get(sessionId);
    if (!w) return;
    const wasEscalated = w.step !== "observe";
    w.step = "observe";
    w.since = Date.now();
    w.cycle++;
    w.queries.clear();
    w.transitions.clear();
    w.failures.clear();
    w.context = w.lastQuery = w.remindedPath = undefined;
    w.pending = undefined;
    w.calls = w.compactions = 0;
    this.invalidated?.(w.turn);
    if (wasEscalated || w.since - w.lastPulse >= 30_000) this.pulse(w);
  }

  clear(id: string) {
    const w = this.windows.get(id);
    if (!w) return;
    this.windows.delete(id);
    this.invalidated?.(w.turn);
    this.changed?.(id);
  }

  stop() { this.changed = this.invalidated = undefined; this.windows.clear(); }
}
