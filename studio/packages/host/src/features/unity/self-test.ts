import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { UnityConsole, UnityConsoleRun, UnitySelfTest as Result, UnitySelfTestScenario, UnitySummary } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { callPlugin, withPluginWork } from "../../plugins/ports.js";
import { unityRunEvidence } from "../../plugins/unity.js";
import { reviewCheckoutRoot } from "../../store/review-checkouts.js";
import type { Store } from "../../store/store.js";
import { pauseUnity, selfTestScenario, unityPaused } from "./acceptance-settings.js";
import { BackgroundUnity, EditorLease } from "./background.js";
import { cleanSelfTestProject, prepareSelfTestProject } from "./self-test-project.js";
import type { UnityProcessState } from "./shared-process.js";

const key = "unity.acceptance.self-test";
const conflict = (message: string) => new HostError("conflict", message);
const errorText = (e: unknown) => e instanceof Error ? e.message.slice(0, 900) : "自检未完成。";
const saved = z.object({
  id: z.string().uuid(), scenario: selfTestScenario, total: z.number().int(), completed: z.number().int(),
  state: z.enum(["preparing", "running", "paused", "passed", "failed", "canceled"]), message: z.string(),
  steps: z.array(z.object({ name: z.string(), state: z.enum(["running", "passed", "failed", "canceled"]), pid: z.number().optional(),
    elapsedMs: z.number().optional(), message: z.string().optional(), imageDataUrl: z.string().max(350000).regex(/^data:image\/png;base64,[a-zA-Z0-9+/=]+$/).optional() })).max(12),
});
type Step = Result["steps"][number];
type Check = { name: string; method: string; expectFailure?: boolean; visual?: boolean; reuse?: boolean };
const repeat: Check[] = Array.from({ length: 5 }, (_, i) => ({ name: "连续验收 " + (i + 1) + " / 5", method: "SampleSelf.Check" + (i + 1), reuse: true }));
const failure: Check[] = [{ name: "识别预期断言失败", method: "SampleSelf.Reject", expectFailure: true }, { name: "失败后重新验收", method: "SampleSelf.Check1" }];
const visual: Check[] = [{ name: "渲染红色画面", method: "SampleGraphics.A", visual: true }, { name: "渲染蓝色画面", method: "SampleGraphics.B", visual: true }];
const plans: Record<UnitySelfTestScenario, Check[]> = {
  startup: [{ name: "启动与 EditMode 检查", method: "SampleSelf.Check1" }], repeat, failure, visual,
  long: [{ name: "持续运行 120 秒", method: "SampleSelf.Hold" }], full: [...repeat, ...failure, ...visual],
};

function png(dir: string) {
  const path = join(dir, "runtime.png");
  const info = lstatSync(path);
  if (!info.isFile() || info.nlink !== 1 || info.size > 250_000 || relative(path, realpathSync(path))) throw conflict("无法核对自检截图。");
  const data = readFileSync(path);
  if (data.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") throw conflict("自检画面缺少 PNG 标记。");
  return "data:image/png;base64," + data.toString("base64");
}

/** Only fixed, locally generated inputs can enter this lane. No task, session or model is created. */
export class UnitySelfCheck {
  private report?: Result;
  private loaded = false;
  private job?: Promise<void>;
  private controller?: AbortController;
  private current?: UnityConsoleRun;
  private ending = false;
  private wake?: () => void;
  constructor(private readonly getStore: () => Store, private readonly background: BackgroundUnity, private readonly dispatch: () => void) {}
  private get store() { return this.getStore(); }
  get busy() { return !!this.job; }
  private directory(id: string) {
    const data = this.store.path === ":memory:" ? dirname(dirname(reviewCheckoutRoot(this.store))) : dirname(this.store.path);
    return join(data, "plugins", "unity", "self-tests", id);
  }
  private load() {
    if (!this.loaded) {
      const raw = this.store.getKv(key)?.value;
      if (raw) {
        let parsed;
        try { parsed = saved.parse(JSON.parse(raw)); }
        catch { throw conflict("自检记录无法识别，已保留原目录。"); }
        this.report = { ...parsed, directory: this.directory(parsed.id) };
        if (["running", "preparing", "paused"].includes(parsed.state)) {
          this.report.state = "failed";
          this.report.message = "工作台退出导致自检中断。请重新运行。";
          for (const step of this.report.steps) if (step.state === "running") step.state = "failed";
        }
      }
      this.loaded = true;
    }
    return this.report;
  }
  private persist() {
    if (this.report) this.store.setKv(key, JSON.stringify(this.report));
    else this.store.deleteKv(key);
  }
  decorate<T extends UnitySummary>(view: T): T {
    if ("history" in view) {
      const detail = view as unknown as UnityConsole;
      try { detail.selfTest = this.load(); }
      catch (error) {
        // Corrupt self-test metadata must not hide the real Editor or its stop controls.
        if (!(error instanceof HostError)) throw error;
        detail.message = error.message;
      }
      if (this.current) {
        detail.current = this.current;
        detail.message = this.report?.message;
        if (detail.instance) detail.instance.completed = this.report?.steps.filter(s => s.pid === view.pid && s.state === "passed").length ?? 0;
      }
    }
    if (this.current) {
      view.state = this.ending || this.controller?.signal.aborted ? "stopping" : this.report?.state === "paused" ? "paused" : view.pid ? "busy" : "starting";
      view.stage = view.state === "stopping" ? "正在结束自检" : view.state === "paused" ? "自检已暂停" : "插件自检中";
    }
    return view;
  }
  private async removePrevious(report = this.load()) {
    if (!report) return;
    if (existsSync(report.directory)) {
      const lease = new EditorLease();
      if (!await lease.acquire()) throw conflict(lease.reason ?? "后台 Unity 正在使用，暂不能清理自检。");
      try { await cleanSelfTestProject(report.directory); } finally { lease.release(); }
    }
    if (this.report === report) { this.report = undefined; this.persist(); }
  }
  async clean(id: string, yieldStandby?: () => Promise<void>) {
    if (this.busy || this.load()?.id !== id) throw conflict("自检仍在运行或记录已更新，请刷新后重试。");
    this.job = Promise.resolve().then(async () => {
      if (yieldStandby) await yieldStandby();
      await this.removePrevious();
    }).finally(() => { this.job = undefined; this.dispatch(); });
    return this.job;
  }
  start(scenario: UnitySelfTestScenario, previousId?: string, yieldStandby?: () => Promise<void>) {
    if (this.busy || this.background.pid && !yieldStandby || this.background.busy) throw conflict("请先结束当前运行并释放后台 Unity。");
    if (unityPaused(this.store)) throw conflict("后台验收已暂停，请先恢复接单。");
    const previous = this.load();
    if (previous?.id !== previousId) throw conflict("上一轮自检记录已变化，请刷新后重新确认。");
    const id = randomUUID(), directory = this.directory(id);
    const plan = plans[scenario];
    const report: Result = { id, directory, scenario, state: "preparing", message: "正在准备空白工程", steps: [], total: plan.length + 1, completed: 0 };
    this.ending = false;
    const controller = this.controller = new AbortController();
    this.report = report;
    this.begin(report, "编译和预热空白工程");
    const task = Promise.resolve().then(() => withPluginWork(this.store, "unity", async () => {
      if (yieldStandby) await yieldStandby();
      controller.signal.throwIfAborted();
      if (previous) {
        try { await this.removePrevious(previous); }
        catch (e) {
          this.report = { ...previous, message: "上次自检清理失败，已保留原结果。" + errorText(e) + " " + previous.message.slice(-900) };
          throw e;
        }
      }
      this.persist();
      await this.run(report, plan, controller.signal);
    }));
    this.job = task.finally(() => this.background.release()).then(() => {
      controller.signal.throwIfAborted();
      report.state = "passed";
      report.message = "自检通过，后台 Unity 已释放。";
    }).catch(error => {
      const canceled = controller.signal.aborted || this.ending;
      report.state = canceled ? "canceled" : "failed";
      report.message = canceled ? "自检已停止，未完成的检查不计为通过。" : errorText(error);
      const step = report.steps.at(-1);
      if (step?.state === "running") {
        step.state = report.state;
        step.message = report.message;
      }
    }).finally(() => {
      this.current = undefined;
      this.controller = undefined;
      this.job = undefined;
      this.wake = undefined;
      this.ending = false;
      this.persist();
      this.dispatch();
    });
  }
  stopRun(id: string) {
    if (this.current?.id !== id || !this.controller || this.controller.signal.aborted) throw conflict("自检轮次已变化，请刷新。");
    pauseUnity(this.store, true);
    this.controller.abort();
    this.background.cancel(id);
    this.wake?.();
  }
  resume() { this.wake?.(); }
  finish() { this.ending = true; this.wake?.(); }
  async shutdown() {
    this.controller?.abort();
    if (this.current) this.background.cancel(this.current.id);
    this.wake?.();
    await this.job;
  }
  private begin(report: Result, name: string, spec?: { editor: string; commit: string; path: string }, test?: Check) {
    const step: Step = { name, state: "running" };
    report.steps.push(step);
    report.message = name;
    const id = randomUUID();
    this.current = { id, selfTest: true, taskId: "", item: "插件自检 · " + name, editor: spec?.editor ?? "", commit: spec?.commit ?? "",
      project: spec?.path ?? join(report.directory, "project"), source: "personal", requested: "background", actual: "background",
      state: test ? "opening" : "preparing", startedAt: Date.now(), stage: name, method: test?.method,
      mode: test ? test.visual ? "visual" : "editmode" : "compile", buildTarget: "win64" };
    return step;
  }
  private done(report: Result, step: Step) {
    step.state = "passed";
    step.elapsedMs = Date.now() - this.current!.startedAt!;
    report.completed++;
    this.persist();
  }
  private async run(report: Result, plan: Check[], signal: AbortSignal) {
    const root = report.directory;
    const base = dirname(root);
    for (const dir of [dirname(dirname(base)), dirname(base), base]) {
      if (!existsSync(dir)) mkdirSync(dir);
      if (relative(dir, realpathSync(dir)) || !lstatSync(dir).isDirectory()) throw conflict("自检目录不能使用链接。");
    }
    const reserve = async () => {
      const message = report.message;
      // Windows can take several samples to return the bootstrap process's commit charge.
      // Keep the original launch thresholds and let a person stop the wait immediately.
      for (let attempt = 0; ; attempt++) {
        signal.throwIfAborted();
        if (attempt && unityPaused(this.store) && !this.ending) {
          report.state = "paused";
          report.message = "自检已暂停，恢复接单后重新检查内存。";
          await new Promise<void>(resolve => { this.wake = resolve; });
          this.wake = undefined;
          signal.throwIfAborted();
        }
        if (this.ending) throw conflict("自检提前结束。");
        report.state = report.completed ? "running" : "preparing";
        const reason = await this.background.reserve();
        signal.throwIfAborted();
        if (!reason) { report.message = message; this.current!.message = undefined; return; }
        if (!this.background.waitingForMemory || attempt >= 15) throw conflict(reason);
        this.current!.message = report.message = reason + " 6 秒后自动重试。";
        await delay(6000, undefined, { signal });
      }
    };
    await reserve();
    const boot = report.steps[0]!;
    const project = await this.background.bootstrap(this.current!.id, join(root, "project"), join(root, "bootstrap", "editor.log"),
      (abort, started) => prepareSelfTestProject(root, abort, async (pid, editor) => {
        boot.pid = pid;
        this.current!.editor = editor;
        await started(pid, editor);
      }));
    signal.throwIfAborted();
    await this.background.release();
    this.done(report, boot);
    let first: number | undefined, rejected: number | undefined, red: string | undefined;
    const runs = join(root, "runs");
    if (relative(runs, realpathSync(runs))) throw conflict("自检证据目录不能使用链接。");
    for (const test of plan) {
      let paused = false;
      if (!this.ending && !signal.aborted && unityPaused(this.store)) {
        paused = true;
        this.background.idle();
        report.state = "paused";
        report.message = "已暂停，恢复接单后继续下一项。";
        this.current!.stage = report.message;
        await new Promise<void>(resolve => { this.wake = resolve; });
        this.wake = undefined;
      }
      signal.throwIfAborted();
      if (this.ending) throw conflict("自检提前结束。");
      report.state = "running";
      const step = this.begin(report, test.name, project, test);
      // A five-method reuse probe is one continuous workload. A real pause may retire
      // the Editor. Never start a replacement under the previous process's lease.
      const continuing = !!test.reuse && first !== undefined;
      if (!continuing || paused) {
        if (test.visual && !red && this.background.pid) await this.background.release();
        await reserve();
      }
      const current = this.current!;
      const mode = test.visual ? "visual" : "editmode";
      const selected = await callPlugin(this.store, "unity", "unity.planRun", () => ({
        mode, method: test.visual ? "playmode" as const : "editmode" as const, automated: true, hasBuildTarget: true,
      }));
      if (!selected.ok) throw conflict("插件拒绝了本轮自检。");
      const dir = join(runs, current.id);
      mkdirSync(dir);
      current.evidenceDirectory = dir;
      signal.throwIfAborted();
      this.background.start(dir, current, {
        recipe: selected.recipe, runId: current.id, editor: project.editor, commit: project.commit, cwd: project.path,
        buildTarget: "win64", automated: true, mode, seconds: 180, noGraphics: test.visual ? undefined : true,
        expectedChecks: test.visual ? 1 : undefined, method: (test.visual ? "UnityTests.PlayMode." : "UnityTests.EditMode.") + test.method,
      }, pid => { step.pid = pid; }, continuing);
      await this.background.completion;
      signal.throwIfAborted();
      const launchError = this.background.error(current.id);
      if (launchError) throw conflict(launchError);
      const status = JSON.parse(readFileSync(join(dir, "status.json"), "utf8")) as UnityProcessState;
      const evidence = unityRunEvidence.safeParse(status.evidence);
      const verdict = await callPlugin(this.store, "unity", "unity.assessRun", () => ({
        kind: selected.recipe.kind, waitForCompletion: selected.recipe.waitForCompletion, runnerFailed: status.state !== "ready",
        expectedChecks: test.visual ? 1 : undefined, evidence: evidence.success ? evidence.data : null,
      }));
      signal.throwIfAborted();
      if (!step.pid) throw conflict(status.message ?? "没有收到本轮 Editor 的进程号。");
      if (test.expectFailure) {
        if (verdict.ready || status.state !== "failed" || !status.message?.includes("AMO_SELF_TEST_EXPECTED_FAILURE") ||
            !status.message.includes(test.method)) throw conflict(status.message ?? "未识别到指定的预期断言失败。");
        step.message = "已正确拒绝故意失败的断言。";
        rejected = step.pid;
        await this.background.release();
      } else {
        if (!verdict.ready) throw conflict(status.message ?? "插件未通过本轮结果核验。");
        if (test.reuse) {
          first ??= step.pid;
          if (step.pid !== first) throw conflict("用例完成，但未复用同一后台 Editor。请检查常驻条件。");
        }
        if (rejected === step.pid) throw conflict("未确认故障后的进程换代。");
        if (test.visual) {
          step.imageDataUrl = png(dir);
          step.imagePath = join(dir, "runtime.png");
          if (red === step.imageDataUrl) throw conflict("两次渲染画面相同。");
          red = step.imageDataUrl;
        }
        if (!test.reuse) this.background.idle();
      }
      this.done(report, step);
    }
  }
}
