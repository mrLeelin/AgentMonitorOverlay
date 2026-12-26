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
  obstacle?: { key: string; first: string; count: number };
};

type Observation = Extract<SessionItem, { type: "tool" }>;

// Different regexes can all fail for the same reason. Only group explicit unusable
// results, not ordinary empty source searches, legitimate polls or new file ranges.
function obstacle(item: Observation) {
  if (item.status === "declined" || !item.detail) return;
  const error = item.detail.slice(0, 1800);
  if (item.kind === "mcp" && item.status === "failed") {
    const failure = /-32602|InputValidationError|Invalid (?:arguments|option)|输入参数|参数校验/i.test(error) ? "参数校验"
      : /-32601|tool not found|unknown tool|没有这个工具/i.test(error) ? "工具不可用"
      : /ECONNREFUSED|EPIPE|connection closed|transport closed|disconnected|连接已关闭/i.test(error) ? "连接中断"
      : /不在指定任务|不在你的管理范围|当前归属|没有访问权限|权限不足|permission denied/i.test(error) ? "权限或任务归属" : undefined;
    if (failure) return { key: item.name + ":" + failure, reason: "同一 MCP 工具反复遇到" + failure + "问题。先核对工具清单、参数和当前任务范围，保留已完成的证据，仍无法继续时向直属主控报告缺口" };
  }
  if (item.kind !== "search" && item.kind !== "read") return;
  let target: unknown;
  if (item.input && item.input.length <= 16_384) {
    try {
      const args = JSON.parse(item.input);
      target = args?.path ?? args?.file_path;
    } catch { /* Some runtimes provide a display string instead of JSON. */ }
  }
  const path = (typeof target === "string" ? target : item.summary.split(" · ").at(-1) ?? "").trim().replaceAll("\\", "/").toLowerCase();
  if (!path) return;
  const binary = /\.(?:db|sqlite3?)(?:-wal|-shm|-journal)?$/.test(path);
  const omitted = /omitted long matching line|binary file matches|cannot read binary files|无法读取二进制/i.test(error);
  const empty = /^(?:no matches found|no files found)\s*$/i.test(error);
  if (!binary && item.kind === "search" && /\.(?:jsonl?|txt|log)$/.test(path) &&
      (error.trim().split(/\r?\n/).every(line => /^(?:\d+:)?\[Omitted long matching line\]$/i.test(line.trim())) || empty && /\/tool-results\//.test(path)))
    return { key: "long:" + path, reason: "同一份长文本反复返回省略或空结果。请回到原工具按页读取，Git 差异用 diffId 和 nextOffset，交付用 task_read_result。仍取不到原文时报告已有证据和具体缺口" };
  const redirected = error.includes("不能靠文本检索 AMO 状态库");
  if (binary && (omitted || empty) || redirected) {
    const file = path.replace(/-(wal|shm|journal)$/, "");
    return { key: redirected ? "studio-store" : "binary:" + file, reason: redirected || /(?:^|\/)studio\.db$/.test(file)
      ? "反复文本搜索 AMO 状态库没有取得可验证的当前记录。机器人建议请用 bot_suggestion_status，任务交付请用 task_workflow 或 task_read_result。缺少权限或编号时只报告缺口，勿重复搜库"
      : "文本工具不能可靠核对二进制数据库。请改用获准的结构化查询，缺少入口时报告已有依据和待核实项" };
  }
  if (item.status === "failed" && /ripgrep search timed out|search timed out after/i.test(error))
    return { key: "timeout:" + path, reason: "同一路径的检索反复超时。请缩小到已知文件或使用专用查询，缺少入口时报告阻塞" };
}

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

  private compare(w: Window, item: Observation) {
    const kind = item.kind;
    const issue = obstacle(item);
    if (issue && kind) {
      const prior = w.obstacle;
      if (prior?.key !== issue.key) w.obstacle = { key: issue.key, first: item.id, count: 1 };
      else if (++prior.count >= 3) {
        this.signal(w, w.step === "observe" ? "remind" : "review", issue.reason, { previous: prior.first, current: item.id, kind });
      }
      return;
    }
    w.obstacle = undefined;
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
    w.obstacle = undefined;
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
