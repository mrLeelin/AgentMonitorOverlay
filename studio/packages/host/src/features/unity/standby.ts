import { basename } from "node:path";
import type { UnityStandbyPreference, UnityStandbyStatus, UnitySummary } from "@amo-studio/protocol";
import type { BackgroundUnity } from "./background.js";
import { UnknownEditorOutput } from "./live-checkout.js";
import type { UnityReviewRun as Run } from "./shared-review.js";

type Phase = Pick<UnityStandbyStatus, "phase" | "message" | "readySince" | "retryAt">;
type Context = { setting: UnityStandbyPreference; projects: Run[]; paused: boolean; foreground: boolean; work: boolean; next?: Run; preparing?: string };
const choose = (setting: UnityStandbyPreference, projects: Run[]) => setting.projectKey ? projects.find(r => r.key === setting.projectKey) : projects[0];

// Only a real background dispatch can establish a checkout. A replay, request, self-test or
// browser-supplied path is never a reason to open an Editor at login.
export function standbyProjects(rows: Run[]) {
  const latest = new Map<string, Run>();
  for (const row of rows) {
    if (!Number.isSafeInteger(row.started) || !row.started || row.reusedFrom || row.automated !== true ||
        !/^[a-f0-9]{24}$/.test(row.key) || [row.workspaceId, row.project, row.path, row.editor, row.commit].some(s => typeof s !== "string" || !s) ||
        row.unityDirectory !== undefined && typeof row.unityDirectory !== "string") continue;
    // Never load a standalone test in an idle Editor. The evidence keeps the
    // original commit, but standby can only reopen the verified restored tree.
    if (row.snapshot?.testSource && !row.restoredTree) continue;
    if ((latest.get(row.key)?.started ?? 0) <= row.started) latest.set(row.key, row.snapshot?.testSource
      ? { ...row, commit: row.snapshot.head, tree: row.restoredTree, snapshot: undefined } : row);
  }
  return [...latest.values()].sort((a, b) => b.started! - a.started!);
}

/** One idle owner per queue. Only the queue may call reconcile, including on timer wakes.
 * This prevents a timer, a late launch or a settings window from competing with incoming work. */
export class UnityStandby {
  private phase: Phase = { phase: "off" };
  private lastExit?: UnityStandbyStatus["lastExit"];
  private seen?: { pid: number; started: number; since: number };
  private timer?: ReturnType<typeof setTimeout>;
  private active?: { row?: Run; abort: AbortController; task: Promise<void> };
  private failures = 0;
  private disconnectedAt?: number;
  private releaseOnIdle = false;
  private suspended = false;
  constructor(private readonly background: BackgroundUnity, private readonly dispatch: () => void,
    private readonly warm: (row: Run, signal: AbortSignal) => Promise<void>) {}

  get busy() { return !!this.active; }
  get key() { return this.active?.row?.key; }
  get ready() { return this.phase.phase === "ready" && !!this.background.status.pid; }
  view(setting: UnityStandbyPreference, projects: Run[]): UnityStandbyStatus {
    return { ...setting, ...this.phase, lastExit: this.lastExit,
      projects: projects.map(row => ({ key: row.key, name: basename(row.unityDirectory || row.path), source: row.path,
        buildTarget: row.buildTarget, noGraphics: row.noGraphics, commit: row.commit })) };
  }

  decorate<T extends UnitySummary>(summary: T): T {
    if (summary.state === "stopping" || summary.paused || summary.waiting || summary.state === "busy") return summary;
    switch (this.phase.phase) {
      case "starting": return { ...summary, state: "starting", stage: "常驻预热中" };
      case "releasing": return { ...summary, state: "stopping", stage: "正在释放" };
      case "ready": return summary.pid ? { ...summary, stage: "常驻就绪" } : { ...summary, state: "starting", stage: "等待恢复常驻" };
      case "retrying": return { ...summary, state: "blocked", stage: "等待恢复常驻" };
      case "blocked": return { ...summary, state: "blocked", stage: "常驻需处理" };
    }
    return summary;
  }

  reset(release = false, reason?: string) {
    clearTimeout(this.timer);
    this.active?.abort.abort();
    this.releaseOnIdle = release;
    this.failures = 0;
    this.disconnectedAt = undefined;
    if (reason && this.background.pid) this.departed(reason);
    this.phase = { phase: "off" };
  }
  async suspend() {
    this.suspended = true;
    this.reset();
    await this.active?.task;
    this.seen = undefined;
  }
  resume() { this.suspended = false; }

  async yieldToSelfTest() {
    this.reset();
    this.phase = { phase: "waiting", message: "自检结束后恢复常驻。" };
    await this.background.release("standby");
    this.departed("已为插件自检释放后台实例。");
  }

  private checkIn(ms: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(this.dispatch, ms);
    this.timer.unref();
  }
  private departed(reason: string) {
    this.seen = undefined;
    this.disconnectedAt = undefined;
    this.lastExit = { at: Date.now(), reason };
  }
  private retry(reason: string, delay?: number) {
    if (delay === undefined && ++this.failures >= 3) {
      this.phase = { phase: "blocked", message: reason + " 连续 3 次未能保持就绪，请检查后重试。" };
      return;
    }
    const wait = delay ?? (this.failures === 1 ? 10_000 : 30_000);
    this.phase = { phase: "retrying", message: reason, retryAt: Date.now() + wait };
    this.checkIn(wait);
  }
  private async start(row: Run | undefined, signal: AbortSignal, reason: string) {
    let keep = false;
    try {
      if (this.background.pid || this.background.stopping || this.seen) {
        await this.background.release("standby");
        this.departed(reason);
      }
      if (!row) { this.phase = { phase: "off" }; return; }
      signal.throwIfAborted();
      this.phase = { phase: "starting", message: "正在核对隔离工程并等待编辑器就绪。" };
      const wait = await this.background.reserve();
      signal.throwIfAborted();
      if (wait) { this.retry(wait, 15_000); return; }
      await this.warm(row, signal);
      signal.throwIfAborted();
      const { pid, started } = this.background.status;
      if (!pid || !started || !this.background.owns(row.project)) throw new Error("常驻预热后未能确认编辑器。");
      this.seen = { pid, started, since: Date.now() };
      this.phase = { phase: "ready", readySince: this.seen.since };
      this.background.idle();
      keep = true;
    } catch (error) {
      if (!signal.aborted) {
        const message = error instanceof Error ? error.message.slice(0, 420) : "未能启动常驻工程。";
        if (error instanceof UnknownEditorOutput) this.phase = { phase: "blocked", message: message + "。已保留现场，核对后重试。" };
        else this.retry(message, this.background.waitingForMemory ? 15_000 : undefined);
      }
    } finally {
      if (!keep && row) await this.background.release("standby");
    }
  }
  private launch(row: Run | undefined, reason: string) {
    const abort = new AbortController();
    this.phase = row ? { phase: "starting", message: "正在准备常驻工程。" } : { phase: "releasing", message: reason };
    const task = Promise.resolve().then(() => this.start(row, abort.signal, reason)).catch(() => {
      this.phase = { phase: "blocked", message: "未能确认后台实例已退出，请检查后重试。" };
    }).finally(() => {
      this.active = undefined;
      if (!this.suspended) this.dispatch();
    });
    this.active = { row, abort, task };
  }

  // True means the queue must wait for an outstanding lease operation. Never interrupt a real run.
  reconcile({ setting, projects, paused, foreground, work, next, preparing }: Context) {
    clearTimeout(this.timer);
    if (this.suspended) return true;
    if (this.active) {
      const opening = this.active.row;
      if (paused || foreground || !setting.enabled || next && opening && (opening.key !== next.key || next.mode === "compile" ||
          (next.tree !== opening.tree && !(next.snapshot?.testSource && next.snapshot.head === opening.commit)) ||
          next.noGraphics !== opening.noGraphics || next.buildTarget !== opening.buildTarget)) this.active.abort.abort();
      return true;
    }
    if (work) {
      this.seen = undefined;
      this.disconnectedAt = undefined;
      this.failures = 0;
      this.phase = setting.enabled ? { phase: "waiting", message: "验收优先，队列空闲后恢复常驻。" } : { phase: "off" };
      return false;
    }
    if (this.background.busy) {
      if (setting.enabled || this.releaseOnIdle) this.checkIn(1_000);
      return false;
    }
    if (this.releaseOnIdle) {
      this.releaseOnIdle = false;
      if (this.background.pid) { this.launch(undefined, "已关闭一直常驻。"); return true; }
    }
    if (!setting.enabled) { this.seen = undefined; this.phase = { phase: "off" }; return false; }
    if (paused || foreground) {
      this.phase = { phase: "waiting", message: paused ? "已暂停接单，恢复接单后继续常驻。" : "两种验收方式均为前台，改用后台后继续常驻。" };
      this.seen = undefined;
      return false;
    }
    const row = choose(setting, projects);
    if (!row) {
      this.phase = setting.projectKey ? { phase: "blocked", message: "所选验收工程已不可用，请重新选择。" } :
        { phase: "waiting", message: "首次后台验收建立隔离工程后，将自动保持就绪。" };
      return false;
    }
    const now = Date.now(), { pid, started } = this.background.status;
    // A burst of compiles or failed retries otherwise starts a fresh Editor between
    // requests, only to abort it mid-Bee. This timer never gates a real request.
    if (!pid && row.finishedAt && (row.mode === "compile" && row.id !== preparing || row.state === "failed")) {
      const remaining = row.finishedAt + 60_000 - now;
      if (remaining > 0 && remaining <= 60_000) {
        this.phase = { phase: "waiting", message: "等待连续编译或重试结束，空闲一分钟后预热。" };
        this.checkIn(remaining);
        return false;
      }
    }
    if (this.seen && (!pid || pid !== this.seen.pid || started !== this.seen.started)) {
      const reason = this.background.reason || "后台 Unity 意外退出。";
      this.departed(reason);
      this.retry(reason, this.background.reason ? 15_000 : undefined);
      return false;
    }
    if (this.phase.phase === "blocked") return false;
    if (this.phase.retryAt && now < this.phase.retryAt) { this.checkIn(this.phase.retryAt - now); return false; }
    if (pid && started && row.project && this.background.owns(row.project)) {
      if (this.background.resident.canReuse({ ...row, cwd: row.project })) {
        this.seen ??= { pid, started, since: now };
        this.disconnectedAt = undefined;
        if (now - this.seen.since >= 60_000) this.failures = 0;
        this.phase = { phase: "ready", readySince: this.seen.since };
        this.checkIn(5_000);
        return false;
      }
      // Pipeline may momentarily disappear during a domain reload.
      this.disconnectedAt ??= now;
      if (now - this.disconnectedAt < 30_000) {
        this.phase = { phase: "starting", message: "正在重新核实常驻编辑器的连接。" };
        this.checkIn(5_000);
        return false;
      }
      this.launch(row, "常驻编辑器连接已失效，重新预热。");
      return true;
    }
    this.launch(row, "切换到选定的常驻工程。");
    return true;
  }
}
