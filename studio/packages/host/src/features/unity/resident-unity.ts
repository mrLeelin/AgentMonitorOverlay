import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, lstatSync, readFileSync, realpathSync } from "node:fs";
import { lstat, mkdir, open, readdir, realpath } from "node:fs/promises";
import { constants, setPriority } from "node:os";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { createInterface } from "node:readline";
import { pipeline } from "node:stream/promises";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";
import type { UnityMoveEditor } from "@amo-studio/protocol";
import type { UnityLaunch } from "./shared-process.js";
import { batchTestName, ensureUnityShortPath, sequenceEditorArgs, sequenceEditorEnv } from "./shared-sequence.js";
import { finishScript, readyScript, reconnectScript, reloadScript, testScript, type ResidentContext } from "./resident-context.js";
import { eligibleChanges, transitionAssets } from "./resident-transition.js";
import type { ProjectionChange } from "./external-editmode.js";
import { startupFailure, UnityBuildFailure, watchUnityBuild } from "./diagnostics.js";
import { unityEditorEnv as isolatedEnv } from "./editor-env.js";
import type { EditorRecorder, ReleaseCause } from "./editor-events.js";
import { compileRecipe } from "./resident-compile.js";

const exec = promisify(execFile);
const unityVersion = "6000.3.6f1";
type Request = Pick<UnityLaunch, "mode" | "cwd" | "editor" | "method" | "buildTarget"> & { noGraphics?: true };
export type ResidentTarget = Pick<UnityLaunch, "cwd" | "editor" | "commit" | "buildTarget" | "noGraphics">;
type Target = ResidentTarget;
type Instance = Target & { child: ChildProcess; cli: string; ctx: ResidentContext; exited: Promise<void>; logPath: string; started: number; runId?: string; stopping?: Promise<void>;
  cause?: ReleaseCause; forced?: boolean;
  reloaded?: { nonce: string; runId: string; logStart: number; compiled: boolean } };
type Status = { state: "idle" | "running" | "closed"; pid?: number; editor?: string; cwd?: string; buildTarget?: Target["buildTarget"]; logPath?: string; runId?: string; started?: number; reason?: string };

function regularText(path: string, limit = 128 * 1024) {
  const st = lstatSync(path);
  if (!st.isFile() || st.size > limit || relative(path, realpathSync(path))) throw new Error("Unity 文件指向其他目录、类型不符或超过限制。");
  return readFileSync(path, "utf8").replace(/^\uFEFF/, "");
}

function officialCli() {
  const home = process.env.LOCALAPPDATA;
  if (!home || !isAbsolute(home)) return;
  const path = join(home, "Unity", "bin", "unity.exe");
  if (lstatSync(path, { throwIfNoEntry: false })?.isFile() && !relative(path, realpathSync(path))) return path;
}

// Only versions exercised together are eligible. A project-embedded copy of a package can shadow the lock.
export function residentProjectReason(cwd: string, playMode = false): string | undefined {
  try {
    if (!isAbsolute(cwd) || relative(cwd, realpathSync(cwd))) return "未确认隔离工程的物理位置。";
    const version = regularText(join(cwd, "ProjectSettings", "ProjectVersion.txt"), 4096).match(/^m_EditorVersion:\s*([^\s]+)/m)?.[1];
    if (version !== unityVersion) return "该 Editor 版本尚未验证常驻运行，使用单次批处理。";
    const packages = join(cwd, "Packages");
    const declared = JSON.parse(regularText(join(packages, "manifest.json"))).dependencies;
    const locked = JSON.parse(regularText(join(packages, "packages-lock.json"), 2 * 1024 * 1024)).dependencies;
    const pipeline = locked["com.unity.pipeline"], tests = locked["com.unity.test-framework"];
    if (pipeline?.source !== "registry" || pipeline.url !== "https://packages.unity.com" || pipeline.version !== "1.1.0" ||
        tests?.source !== "builtin" || tests.version !== "1.6.0" ||
        ["com.unity.pipeline", "com.unity.test-framework"].some(id => declared[id] !== locked[id].version || lstatSync(join(packages, id), { throwIfNoEntry: false }))) {
      return "需要工程已安装官方 Unity Pipeline 1.1.0 和内置 Test Framework 1.6.0，当前使用单次批处理。";
    }
    // Only accept the default reload or a project that already opts out of domain reload. Never
    // modify these settings or substitute the Pipeline summary for the original XML.
    if (playMode) {
      // On its first PlayMode run Unity writes this file into a previously untouched checkout. Keep
      // such projects on the existing disposable process so the ordinary checkout recovery can run.
      if (!lstatSync(join(cwd, "ProjectSettings", "SceneTemplateSettings.json"), { throwIfNoEntry: false })?.isFile())
        return "首次播放可能生成场景模板设置，使用单次后台进程并在退出后核对验收树。";
      const settings = regularText(join(cwd, "ProjectSettings", "EditorSettings.asset"));
      if (!/^  m_EnterPlayModeOptionsEnabled: [01]\r?$/m.test(settings) || !/^  m_EnterPlayModeOptions: [01]\r?$/m.test(settings))
        return "此工程的播放模式配置无法保证保留本次测试回调，使用单次批处理获取原始 NUnit 报告。";
    }
  } catch { return "无法确认工程内已有的常驻测试入口，使用单次批处理。"; }
}

function eligible(spec: Request) {
  if (spec.mode === "compile") return "没有可核实的本轮增量编译回执，使用单次批处理。";
  // Keep the requested graphics device. A switch between graphics and -nographics requires a new Editor.
  if ((spec.mode === "visual" || !spec.mode) && spec.noGraphics) return "画面验收需要图形设备。";
  try {
    if (!batchTestName(spec.method, spec.mode)) return "常驻运行需要已登记的测试方法。";
  } catch { return "无法确认常驻 Editor 或测试入口，使用单次批处理。"; }
  return environmentReason(spec, spec.mode !== "editmode");
}

function environmentReason(spec: Pick<Target, "cwd" | "editor">, playMode: boolean) {
  if (process.platform !== "win32") return "此系统暂不支持后台常驻。";
  try {
    if (!officialCli()) return "本机未找到 Unity 官方命令行工具，使用单次批处理。";
    if (!isAbsolute(spec.editor) || basename(spec.editor).toLowerCase() !== "unity.exe" || !lstatSync(spec.editor).isFile() ||
        relative(spec.editor, realpathSync(spec.editor))) return "未确认 Unity Editor 路径。";
  } catch { return "无法确认常驻 Editor 或测试入口，使用单次批处理。"; }
  return residentProjectReason(spec.cwd, playMode);
}

function alive(s: Instance) { return s.child.exitCode === null && s.child.signalCode === null && !!s.child.pid; }

// Never discover Editors globally. The Pipeline descriptor belongs to our launch; credentials stay inside
// Unity's CLI. Do not forward Editor output, environment or CLI error objects into status or host logs.
function connected(s: Instance): boolean {
  if (!alive(s)) return false;
  try {
    const library = join(s.cwd, "Library");
    const descriptor = JSON.parse(regularText(join(library, "Pipeline", ".unity-pipeline-port"), 64 * 1024));
    const editor = JSON.parse(regularText(join(library, "EditorInstance.json"), 16 * 1024));
    return descriptor.mode === "batchmode" && descriptor.pid === s.ctx.pid && editor.process_id === s.ctx.pid &&
      descriptor.unityVersion === s.ctx.version && !relative(s.cwd, realpathSync(descriptor.projectPath)) &&
      !relative(s.cwd, realpathSync(s.ctx.project)) && !relative(s.editor, realpathSync(editor.app_path));
  } catch { return false; }
}

class PipelineFailure extends UnityBuildFailure {}

async function command(s: Instance, code?: string, signal?: AbortSignal): Promise<unknown> {
  signal?.throwIfAborted();
  if (!connected(s)) throw new UnityBuildFailure("后台 Unity 的项目或进程身份无法确认。");
  try {
    const args = ["--json", "--non-interactive", "--no-pager", "command", "--project-path", s.ctx.project, "--pid", String(s.ctx.pid), "--result-only"];
    const result = await exec(s.cli, [...args, ...(code ? ["script", "eval", code] : ["editor", "quit"])],
      { cwd: dirname(s.logPath), windowsHide: true, timeout: code ? 30_000 : 5000, maxBuffer: 64 * 1024, signal, env: isolatedEnv() });
    return JSON.parse(result.stdout);
  } catch (error) {
    signal?.throwIfAborted();
    if (!alive(s)) throw new PipelineFailure("后台 Unity 在 Pipeline 命令完成前退出。");
    if ((error as { killed?: boolean })?.killed) throw new PipelineFailure("后台 Unity 的 Pipeline 命令超时，已停止复用。");
    throw new PipelineFailure("后台 Unity 的 Pipeline 命令失败或返回内容无效，已停止复用。");
  }
}

function closing(s: Instance) {
  return s.stopping ??= (async () => {
    if (alive(s) && connected(s)) {
      await command(s).catch(() => {});
      if (alive(s)) await Promise.race([s.exited, wait(5000, undefined, { ref: false })]);
    }
    if (alive(s)) s.forced = s.child.kill(); // The original ChildProcess handle, never a PID resolved from disk.
    await s.exited;
  })();
}

export type WarmProgress = (stage: "started" | "refresh" | "refreshed" | "connected" | "ready" | "activity", editor?: UnityMoveEditor) => void;
async function checkReady(s: Instance, signal: AbortSignal, afterReload?: string, timeout = 15 * 60_000, logStart = 0, progress?: WarmProgress) {
  // The official Pipeline listener needs a few ticks after startup/reload, and may rebind its port.
  const deadline = Date.now() + (afterReload ? 120_000 : timeout);
  let detail: UnityMoveEditor = { pid: s.ctx.pid, deadlineAt: deadline };
  progress?.("started", detail);
  const inspect = watchUnityBuild(dirname(s.logPath), s.cwd, s.started, s.logPath, logStart, progress, progress && ((logUpdatedAt, activity, imports) => {
    detail = { ...detail, logUpdatedAt, imports, ...(activity && { activity, activityAt: logUpdatedAt }) };
    progress("activity", detail);
  }));
  let retries = 0;
  while (Date.now() < deadline && alive(s)) {
    signal.throwIfAborted();
    const failure = await inspect().catch(() => undefined); // Unity creates the log after spawn.
    if (failure) throw failure;
    if (connected(s)) {
      progress?.("connected");
      const result = await command(s, readyScript(s.ctx, process.pid, afterReload), signal).catch(error => {
        if (++retries > 3) throw error;
        return "wait";
      });
      if (result === "ready") return;
      if (result !== "wait") throw new UnityBuildFailure(typeof result === "string" && result.startsWith("dirty:") ?
        "后台 Editor 初始环境异常，" + result.slice(6, 406) : "无法确认后台 Editor 版本、平台、场景初始状态或编译结果，已停止复用。");
    }
    await wait(500, undefined, { signal });
  }
  throw new PipelineFailure(alive(s) ? "后台 Unity 初始化或域重载超时，未启动测试。" : "后台 Unity 在就绪之前退出。");
}

async function verifyFile(path: string) {
  const info = await lstat(path);
  if (!info.isFile() || !info.size || info.nlink !== 1 || relative(path, await realpath(path))) throw new UnityBuildFailure("本轮 Unity 产物为空、类型无效或指向其他文件。");
  return info;
}

// The session log remains outside every evidence directory. Each round owns only the bytes logged after
// its handshake. Never rewrite a previous editor.log while retaining the process for another request.
async function copyLog(s: Instance, dir: string, from: number, nonce?: string) {
  const to = (await verifyFile(s.logPath)).size;
  if (to <= from) throw new UnityBuildFailure("未找到本轮独立 Unity 日志。");
  const dest = join(dir, "editor.log");
  await pipeline(createReadStream(s.logPath, { start: from, end: to - 1 }), createWriteStream(dest, { flags: "wx" }));
  if ((await verifyFile(dest)).size !== to - from) throw new UnityBuildFailure("本轮 Unity 日志封存不完整。");
  if (!nonce) return;
  const source = createReadStream(dest, { encoding: "utf8" });
  const lines = createInterface({ input: source, crlfDelay: Infinity });
  let markers = 0;
  try {
    for await (const line of lines) {
      if (line === "AMO_RESIDENT_BEGIN " + nonce && markers === 0) markers++;
      else if (line === "AMO_RESIDENT_STARTED " + nonce && markers === 1) markers++;
      else if (line === "AMO_RESIDENT_END " + nonce && markers === 2) markers++;
      else if (/^AMO_RESIDENT_/.test(line.trimStart()) || markers !== 2 && /^AMO_UNITY_(RUN_READY|CHECK |RUN_COMPLETE)/.test(line.trimStart()))
        throw new UnityBuildFailure("后台 Unity 日志混入其他轮次的测试回执。");
    }
  } finally { lines.close(); source.destroy(); }
  if (markers !== 3) throw new UnityBuildFailure("后台 Unity 缺少本轮开始或完成记录。");
}

async function resumePlay(s: Instance, script: string, signal: AbortSignal) {
  const deadline = Date.now() + 90_000;
  while (alive(s) && Date.now() < deadline) {
    signal.throwIfAborted();
    if (connected(s)) {
      // An interrupted request is safe to repeat: reconnected is recorded before releasing the pause.
      const reply = await command(s, script, signal).catch(() => "wait");
      if (reply === "resumed") return;
      if (reply !== "wait") throw new UnityBuildFailure("未能在本轮 PlayMode 测试开始前确认进程、首帧和运行上下文，已停止常驻验收。");
    }
    await wait(300, undefined, { signal });
  }
  throw new UnityBuildFailure("后台 Unity 未能在进入播放模式后重新建立本轮测试回调。");
}

async function waitForXml(s: Instance, dir: string, nonce: string, execution: string, signal: AbortSignal) {
  const xml = join(dir, "tests.xml");
  const log = await open(s.logPath, "r");
  let cursor = 0;
  try {
    let deadline = Date.now() + 45 * 60_000, pending = "";
    while (alive(s) && Date.now() < deadline) {
      signal.throwIfAborted();
      const size = (await log.stat()).size;
      if (size !== cursor) {
        const n = Math.min(65536, size);
        const { buffer, bytesRead } = await log.read(Buffer.alloc(n), 0, n, size - n);
        if (buffer.toString("utf8", 0, bytesRead).includes("AMO_RESIDENT_ERROR " + nonce)) throw new UnityBuildFailure("后台 Unity 测试回调报告错误。");
        cursor = size;
      }
      if (await lstat(xml).catch((e: NodeJS.ErrnoException) => { if (e.code !== "ENOENT") throw e; })) {
        deadline = Math.min(deadline, Date.now() + 90_000);
        await verifyFile(xml);
        const finish = await command(s, finishScript(s.ctx, nonce, execution), signal).catch(() => "wait");
        if (finish === "wait" || typeof finish === "string" && finish.startsWith("wait:")) {
          pending = finish === "wait" ? "等待编辑器或 Pipeline 响应" : finish.slice(5, 405);
          await wait(500, undefined, { signal });
          continue;
        }
        if (typeof finish === "string" && finish.startsWith("dirty:")) throw new UnityBuildFailure("后台环境恢复失败，" + finish.slice(6, 406) + "。已停止复用。");
        if (finish === "unknown-job") throw new UnityBuildFailure("无法核对本轮 Test Runner 的清理状态，已停止复用。");
        if (finish === "target" || finish === "graphics") throw new UnityBuildFailure("后台测试结束时" + (finish === "target" ? "构建平台" : "图形设备") + "与启动配置不一致。");
        if (finish === "unsafe") throw new UnityBuildFailure("后台测试结束后仍在播放、暂停或编译失败。");
        if (finish !== "clean") throw new UnityBuildFailure("后台测试收尾或运行号核验失败。");
        return;
      }
      await wait(300, undefined, { signal });
    }
    throw new UnityBuildFailure(alive(s) ? "后台 Unity 测试或清理超时。" + pending : "后台 Unity 在本轮测试完成前退出。");
  } finally { await log.close(); }
}

export class ResidentUnity {
  onEvent?: EditorRecorder;
  private current?: Instance;
  private active?: AbortController;
  private reason?: string;
  get status(): Status {
    const s = this.current;
    if (!s || !alive(s)) return { state: "closed", reason: this.reason ?? (s ? "后台 Unity 已退出。" : undefined) };
    return { state: this.active ? "running" : "idle", pid: s.ctx.pid, cwd: s.cwd, editor: s.editor, logPath: s.logPath,
      runId: s.runId, started: s.started, buildTarget: s.buildTarget, reason: this.reason };
  }

  supports(spec: Request | UnityLaunch): boolean {
    if (spec.mode === "compile" && "recipe" in spec) {
      const reload = this.current?.reloaded;
      if (reload?.compiled && reload.runId === spec.runId && compileRecipe(spec) && this.canReuse(spec) && !environmentReason(spec, false)) {
        this.reason = undefined;
        return true;
      }
    }
    this.reason = eligible(spec);
    return this.reason === undefined;
  }

  reuseProblem(target: Target): string | undefined {
    const s = this.current;
    if (!s || s.stopping || this.active) return "常驻 Editor 不在空闲状态。";
    if (relative(s.cwd, target.cwd) || relative(s.editor, target.editor)) return "隔离工程或 Editor 路径已变化。";
    if (s.commit !== target.commit) return "常驻 Editor 的版本与隔离工作树不符。";
    if (s.buildTarget !== target.buildTarget || s.noGraphics !== target.noGraphics) return "构建平台或图形模式已变化。";
    if (!connected(s)) return "无法核对常驻 Editor 的 Pipeline 连接。";
  }

  canReuse(target: Target): boolean {
    return !this.reuseProblem(target);
  }

  /** A freshly frozen snapshot can have the same tree with a different commit id. The checkout owner
   * verifies both trees before moving detached HEAD. Dispatch still requires a domain reload. */
  async repin(target: Target, prior: string, update: () => Promise<void>) {
    const current = this.current;
    if (!current || !this.canReuse({ ...target, commit: prior })) return false;
    const attempt = this.active = new AbortController();
    try {
      await update();
      if (current !== this.current || !connected(current) || attempt.signal.aborted) return false;
      current.commit = target.commit;
      current.reloaded = undefined;
      return true;
    } finally { this.active = undefined; }
  }

  async release(cause: ReleaseCause = "release") {
    this.active?.abort();
    await this.retire(cause);
  }

  private async retire(cause: ReleaseCause) {
    const s = this.current;
    if (!s) return;
    if (!s.cause && alive(s)) {
      s.cause = cause;
      this.onEvent?.({ event: "release", pid: s.ctx.pid, started: s.started, runId: s.runId, cause });
    }
    await closing(s);
    if (this.current === s) this.current = undefined;
  }

  /** The checkout owner validates the Git inputs and supplies a narrow sync operation. A project or build
   * target change always needs an exit. A failed handshake never authorizes continuing with old assemblies. */
  async transition(target: Target & { id?: string; mode?: UnityLaunch["mode"] }, oldCommit: string, relativeAssetPaths: readonly string[], sync: () => Promise<void>, projection?: ProjectionChange): Promise<boolean> {
    const s = this.current;
    const paths = [...relativeAssetPaths];
    const compiled = target.mode === "compile";
    if (compiled && (!target.id || projection || target.noGraphics || environmentReason(target, false) ||
        paths.some(path => !path.startsWith("Assets/") || !path.endsWith(".cs")))) return false;
    if (!s || oldCommit === target.commit || !eligibleChanges(paths, projection) || !this.canReuse({ ...target, commit: oldCommit })) return false;
    const attempt = this.active = new AbortController();
    const nonce = randomUUID();
    try {
      const logStart = (await verifyFile(s.logPath)).size;
      await transitionAssets(s.cwd, s.ctx, paths, nonce, script => command(s, script, attempt.signal), sync,
        () => checkReady(s, attempt.signal, nonce, undefined, logStart), projection, compiled);
      attempt.signal.throwIfAborted();
      if (s !== this.current || !connected(s)) throw new UnityBuildFailure("切换版本时后台进程已变化。");
      s.commit = target.commit;
      // Transition already required a new domain. Recheck its receipt at dispatch instead of reloading twice.
      // Only the request that performed the transition may claim its compilation log and reload receipt.
      s.reloaded = target.id ? { nonce, runId: target.id, logStart, compiled } : undefined;
      return true;
    } catch {
      this.reason = "无法确认常驻 Editor 已完整加载新版本，退出后重新准备本轮。";
      await this.release("transition");
      return false;
    } finally { this.active = undefined; }
  }

  // Warm an already verified checkout without a test filter, run id or evidence directory.
  // Its first real dispatch uses the same domain reload and receipt checks as any subsequent job.
  async warm(directory: string, target: Target, signal: AbortSignal, started: (pid: number) => Promise<void>, progress?: WarmProgress) {
    if (this.active || this.status.pid) throw new UnityBuildFailure("已有后台 Unity 正在运行。");
    signal.throwIfAborted();
    this.reason = environmentReason(target, false);
    if (this.reason) throw new UnityBuildFailure(this.reason);
    const attempt = this.active = new AbortController();
    const cancel = AbortSignal.any([signal, attempt.signal]);
    try {
      const cached = lstatSync(join(target.cwd, "Library", "ArtifactDB"), { throwIfNoEntry: false })?.size;
      const s = await this.launch(directory, target, cancel);
      await started(s.ctx.pid);
      await checkReady(s, cancel, undefined, cached ? undefined : 45 * 60_000, 0, progress);
      cancel.throwIfAborted();
      if (!connected(s)) throw new UnityBuildFailure("预热完成时无法确认后台 Unity 的进程身份。");
      progress?.("ready");
    } catch (error) {
      await this.release(cancel.aborted ? "standby" : "failure");
      throw error;
    } finally { this.active = undefined; }
  }

  private async launch(directory: string, spec: Target, signal: AbortSignal): Promise<Instance> {
    const cli = officialCli();
    if (!cli) throw new UnityBuildFailure("未找到 Unity 命令行工具。");
    const project = await ensureUnityShortPath(spec.cwd);
    const generation = randomUUID(), logs = join(directory, "resident");
    await mkdir(logs, { recursive: true });
    if (relative(logs, await realpath(logs))) throw new UnityBuildFailure("常驻日志目录不能经过链接。");
    const logPath = join(logs, generation + ".log");
    // Job threads and AssetImportWorker processes have separate limits. Bound both for our batch
    // instance so idle importers cannot consume the commit headroom needed for the next run.
    const args = ["-batchmode", ...(spec.noGraphics ? ["-nographics"] : []), "-silent-crashes", "-noAudio",
      "-job-worker-count", "2", "-desiredWorkerCount", "2", "-projectPath", project, "-logFile", logPath];
    if (spec.buildTarget) args.push("-buildTarget", spec.buildTarget);
    signal.throwIfAborted();
    const started = Date.now();
    const child = spawn(spec.editor, args, { cwd: project, stdio: "ignore", windowsHide: true, env: { ...isolatedEnv(), AMO_UNITY_RESIDENT_ID: generation } });
    const stopOnExit = () => { if (child.exitCode === null && child.signalCode === null && child.pid) child.kill(); };
    const exited = new Promise<void>(resolve => {
      process.once("exit", stopOnExit);
      child.once("error", () => { if (!child.pid) resolve(); });
      child.once("exit", () => resolve());
    }).finally(() => { process.removeListener("exit", stopOnExit); });
    if (!child.pid) {
      await exited;
      throw new UnityBuildFailure("未能启动后台 Unity。");
    }
    const ctx = { pid: child.pid, generation, project, version: unityVersion, buildTarget: spec.buildTarget, noGraphics: spec.noGraphics };
    const s: Instance = this.current = { cwd: spec.cwd, editor: spec.editor, commit: spec.commit, buildTarget: spec.buildTarget, noGraphics: spec.noGraphics, child, cli, ctx, exited, started, logPath };
    this.onEvent?.({ event: "start", started, pid: ctx.pid, execution: "resident" });
    child.once("exit", (code, signal) => this.onEvent?.({ event: "exit", pid: ctx.pid, runId: s.runId,
      started, cause: s.cause ?? "unexpected", forced: !!s.forced, code, signal }));
    setPriority(child.pid, constants.priority.PRIORITY_BELOW_NORMAL);
    return s;
  }

  async run(dir: string, spec: UnityLaunch, started: (pid: number) => Promise<void>, signal?: AbortSignal, requireResident = false, executing?: () => Promise<void>): Promise<"completed" | "unsupported"> {
    if (this.active) throw new UnityBuildFailure("后台 Unity 正在运行另一项测试。");
    signal?.throwIfAborted();
    if (!this.supports(spec) || !spec.automated || spec.mode === "editmode" && (spec.kit || spec.requireFramework)) {
      await this.release("incompatible");
      this.reason ??= "此验收要求独立启动 Unity。";
      return "unsupported";
    }
    if (spec.mode === "compile") {
      const s = this.current, receipt = s?.reloaded;
      if (!s || !receipt?.compiled || receipt.runId !== spec.runId || !spec.runId || !isAbsolute(dir) ||
          basename(dir) !== spec.runId || basename(dirname(dir)) !== "runs") throw new UnityBuildFailure("本轮增量编译凭据不一致。");
      s.reloaded = undefined;
      s.runId = spec.runId;
      const attempt = this.active = new AbortController();
      const cancel = signal ? AbortSignal.any([attempt.signal, signal]) : attempt.signal;
      try {
        if (relative(dir, await realpath(dir)) || (await readdir(dir)).some(name => name !== "owner.json" && name !== "launch.json"))
          throw new UnityBuildFailure("增量编译必须使用本轮独立目录。");
        await started(s.ctx.pid);
        await checkReady(s, cancel, receipt.nonce, undefined, receipt.logStart);
        await copyLog(s, dir, receipt.logStart, receipt.nonce);
        cancel.throwIfAborted();
        if (this.current !== s || !connected(s)) throw new UnityBuildFailure("增量编译结束时进程已变化。");
        return "completed";
      } catch (error) {
        await this.release(cancel.aborted ? "canceled" : "failure");
        throw error;
      } finally { this.active = undefined; }
    }
    const mode = spec.mode === "editmode" ? "EditMode" : "PlayMode";
    const kind = spec.mode === "editmode" && !spec.teamCheckout || spec.mode === "test" ? "test" : "sequence";
    if (spec.recipe.kind !== kind || !spec.recipe.args.includes("-batchmode") || !spec.recipe.args.includes(mode) ||
      !spec.recipe.args.includes("$test") || !spec.runId || !isAbsolute(dir) || basename(dir) !== spec.runId || basename(dirname(dir)) !== "runs")
      throw new UnityBuildFailure("本轮常驻验收参数无效。");
    const test = batchTestName(spec.method, spec.mode)!;
    sequenceEditorArgs(dir, spec, spec.cwd, test); // Applies the unified name, count and duplicate checks.
    const previous = this.canReuse(spec) ? this.current : undefined;
    if (requireResident && !previous) throw new UnityBuildFailure("连续自检需要同一后台实例，原实例已退出或无法核实，未启动替代进程。");
    const attempt = this.active = new AbortController();
    const cancel = signal ? AbortSignal.any([attempt.signal, signal]) : attempt.signal;
    let s: Instance | undefined, from = 0, checkingReady = false;
    try {
      if (relative(dir, await realpath(dir)) || (await readdir(dir)).some(name => name !== "owner.json" && name !== "launch.json"))
        throw new UnityBuildFailure("常驻验收目录必须为本轮独立目录。");
      if (!previous && this.current) await this.retire("incompatible");
      cancel.throwIfAborted();
      s = previous ?? await this.launch(dirname(dirname(dir)), spec, cancel);
      s.runId = spec.runId;
      const transition = previous?.reloaded?.runId === spec.runId && !previous.reloaded.compiled ? previous.reloaded : undefined;
      if (previous) from = transition?.logStart ?? (await verifyFile(s.logPath)).size;
      await started(s.ctx.pid);
      const nonce = randomUUID();
      if (previous && !transition) {
        // Reload can tear down the Pipeline socket before its response arrives. The nonce in SessionState
        // and the cleared AppDomain marker, checked together after reconnect, are the actual receipt.
        const reload = await command(s, reloadScript(s.ctx, nonce), cancel).catch(() => undefined);
        if (reload !== undefined && reload !== "requested") throw new UnityBuildFailure("后台 Unity 状态有残留，已停止复用。");
      }
      checkingReady = true;
      await checkReady(s, cancel, previous && !transition ? nonce : transition?.nonce, undefined, from);
      // A lost reply to testScript is ambiguous even if no XML or STARTED marker reached disk.
      checkingReady = false;
      s.reloaded = undefined;
      const request = { mode, env: sequenceEditorEnv(dir, spec, {}), nonce, directory: dir, methods: [test, ...(spec.additionalTests ?? [])], testAssembly: spec.testAssembly } as const;
      const reply = await command(s, testScript(s.ctx, request), cancel);
      const match = typeof reply === "string" && /^(reconnect:)?([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/i.exec(reply);
      if (!match || !match[2] || match[1] && mode !== "PlayMode")
        throw new UnityBuildFailure("后台 Unity 未返回有效的测试执行编号。");
      const execution = match[2];
      if (match[1]) await resumePlay(s, reconnectScript(s.ctx, request, execution), cancel);
      await executing?.();
      await waitForXml(s, dir, nonce, execution, cancel);
      await copyLog(s, dir, from, nonce);
      cancel.throwIfAborted();
      return "completed";
    } catch (error) {
      const inspectStartup = checkingReady && error instanceof PipelineFailure && !cancel.aborted && !requireResident;
      this.reason = cancel.aborted ? "本轮已取消，后台 Unity 已释放。" : error instanceof UnityBuildFailure ? error.message : "后台 Unity 环境核验失败，已停止复用。";
      await this.release(cancel.aborted ? "canceled" : "failure");
      const sealed = s && await copyLog(s, dir, from).then(() => true, () => false);
      if (sealed && inspectStartup && !signal?.aborted) {
        const failure = await startupFailure(join(dir, "editor.log"), this.reason).catch(() => undefined);
        if (failure) { this.reason = failure.message; throw failure; }
      }
      throw new UnityBuildFailure(this.reason);
    } finally { this.active = undefined; }
  }
}
