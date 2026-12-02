import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { PLANE_UNITY_BUILD_TARGETS, type PlaneReviewEvidence, type PlaneUnityReview, type PlaneUnityReviewInput, type PlaneUnityRun } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import type { Store } from "../../store/store.js";
import { git } from "../gitreview/git.js";
import { reviewGit, reviewRef, reviewRoot, withinReviewPath } from "./plane-original-review-git.js";
import { sourceUnityBuildTarget } from "./plane-unity-build-target.js";
import { resolveUnityLayout } from "./plane-unity-layout.js";
import type { UnityLaunch, UnityProcessState } from "./plane-unity-process.js";
import { readUnityChecks } from "./plane-unity-process.js";
import { sequenceTestName } from "./plane-unity-sequence.js";

const KEY = "plane-unity.runs";
const conflict = (message: string) => new HostError("conflict", message);
export type UnityCandidate = { jobId: string; taskId: string; path: string; base: string; item: string; resultId: string; commit: string };
type Run = PlaneUnityRun & Omit<UnityCandidate, "base"> & { base?: string; unityDirectory?: string; key: string; started?: number; launches?: number; automated?: true; expectedChecks?: number };
const live = (run: Run) => ["preparing", "opening", "recording", "playing"].includes(run.state);
const own = (candidate: Pick<UnityCandidate, "taskId" | "jobId">, run: Run) => run.taskId === candidate.taskId && run.jobId === candidate.jobId;
const same = (candidate: Omit<UnityCandidate, "path" | "item" | "base">, run: Run) => own(candidate, run) && run.resultId === candidate.resultId && run.commit === candidate.commit;
const pidAlive = (pid: unknown) => {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
};

function read<T>(file: string): T | undefined {
  try { return JSON.parse(readFileSync(file, "utf8")) as T; } catch { return; }
}

/**
 * Where an Editor of this version may be installed, in order: the Host's own setting, the install location set in Unity
 * Hub (2026-12-02: a team machine had moved it to another drive, and the bot's verification could not find any Editor),
 * then Hub's default under Program Files.
 */
export function unityEditorCandidates(version: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const hub = env.APPDATA ? read<unknown>(join(env.APPDATA, "UnityHub", "secondaryInstallPath.json")) : undefined;
  return [
    ...(env.AMO_STUDIO_UNITY_EDITOR ? [env.AMO_STUDIO_UNITY_EDITOR] : []),
    ...(typeof hub === "string" && isAbsolute(hub) ? [join(hub, version, "Editor", "Unity.exe")] : []),
    ...[env.ProgramFiles, env["ProgramFiles(x86)"]].filter((dir): dir is string => !!dir).map((dir) => join(dir, "Unity", "Hub", "Editor", version, "Editor", "Unity.exe")),
  ];
}

function lockEditor(cwd: string): void {
  for (const name of ["Library", "Temp", "Logs", "UserSettings", "obj"]) {
    const dir = join(cwd, name);
    if (existsSync(dir) && lstatSync(dir).isSymbolicLink()) throw conflict(`验收树的 ${name} 指向其他目录，请检查隔离目录后重试。`);
  }
  const instance = read<{ process_id?: number }>(join(cwd, "Library", "EditorInstance.json"));
  if (pidAlive(instance?.process_id) || existsSync(join(cwd, "Temp", "UnityLockfile"))) throw conflict("共享验收树仍有 Editor 或锁文件，请关闭该验收 Editor 并确认已退出。");
}

function unityCwd(checkout: string, directory: string): string {
  const cwd = join(checkout, directory);
  if (!withinReviewPath(checkout, cwd) || existsSync(cwd) && relative(cwd, realpathSync(cwd))) throw conflict("Unity 工程目录不能指向共享工作树之外或其他目录。");
  return cwd;
}

function verifyTree(checkout: string, cwd: string, commit?: string): void {
  lockEditor(cwd);
  if (commit && reviewRef(checkout) !== commit) throw conflict("共享验收树的实际提交已变化。");
  const workspace = relative(checkout, cwd).replaceAll("\\", "/");
  const cache = new Set(["Library", "Temp", "Logs", "UserSettings", "obj"].map((name) => workspace ? workspace + "/" + name : name));
  const status = reviewGit(checkout, ["status", "--porcelain=v1", "-z", "--no-renames", "--ignored=matching", "--untracked-files=normal"])
    .split("\0").filter(Boolean);
  const unexpected = status.filter((row) => {
    if (!row.startsWith("!! ")) return true;
    const path = row.slice(3).replace(/\/$/, "");
    return ![...cache].some((prefix) => path === prefix || path.startsWith(prefix + "/"));
  });
  if (unexpected.length) throw conflict(`共享验收树有残留，已停止切换：${unexpected.slice(0, 6).map((row) => row.slice(3)).join("、")}。请在隔离目录移走这些文件后重试。`);
}

export class PlaneUnityReviews {
  private timer?: ReturnType<typeof setTimeout>;
  private readonly running = new Set<string>();
  constructor(private readonly getStore: () => Store, private readonly current: (run: Run) => boolean, private readonly changed: (jobId: string) => void,
    private readonly enabled: () => boolean, private readonly startProcess = (dir: string) => {
      const child = spawn(process.execPath, [fileURLToPath(new URL("./plane-unity-process.js", import.meta.url)), dir],
        { detached: true, windowsHide: true, stdio: "ignore", env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } });
      child.on("error", (error) => { console.warn("Could not start Plane Unity runner:", error.message); });
      child.unref();
    }) {}

  private get store(): Store { return this.getStore(); }

  private root() { return join(this.store.path === ":memory:" ? tmpdir() : dirname(this.store.path), "plane-unity"); }
  private key(root: string, directory: string) {
    const path = join(root, directory);
    return createHash("sha256").update(process.platform === "win32" ? path.toLowerCase() : path).digest("hex").slice(0, 24);
  }
  private runs(): Run[] { return JSON.parse(this.store.getKv(KEY)?.value ?? "[]") as Run[]; }
  private save(run: Run): void {
    if (!this.store.db.isOpen) return;
    const runs = this.runs(), i = runs.findIndex((row) => row.id === run.id);
    if (i < 0) runs.push(run); else runs[i] = run;
    this.store.setKv(KEY, JSON.stringify(runs));
    for (const jobId of new Set(runs.filter((row) => row.key === run.key && (live(row) || row.state === "queued" || row.id === run.id)).map((row) => row.jobId))) this.changed(jobId);
  }
  private directory(run: Run) { return join(this.root(), run.key, "runs", run.id); }
  private viewRun({ id, resultId, commit, item, state, seconds, method, editor, buildTarget, project, video, awaitingRecord, message }: Run): PlaneUnityRun {
    return { id, resultId, commit, item, state, seconds, method, editor, buildTarget, project, video, awaitingRecord, message };
  }

  view(candidate: UnityCandidate): PlaneUnityReview | undefined {
    const all = this.runs();
    const current = all.findLast((run) => same(candidate, run));
    const history = all.filter((run) => own(candidate, run) && run.id !== current?.id).reverse().map((run) => this.viewRun(run));
    let layout: ReturnType<typeof resolveUnityLayout>;
    try { layout = resolveUnityLayout(candidate.path, candidate.base, candidate.commit); }
    catch (error) { return { usesSharedRunner: true, blocked: (error as Error).message, history, current: current && this.viewRun(current) }; }
    if (!layout) return;
    const key = this.key(layout.root, layout.directory), runs = all.filter((row) => row.key === key);
    const occupant = runs.find(live);
    return { current: current && this.viewRun(current), occupant: occupant && { id: occupant.id, item: occupant.item, state: occupant.state },
      usesSharedRunner: true, projectDirectory: layout.directory || ".", editorHint: runs.at(-1)?.editor, history,
      buildTargetHint: runs.findLast((run) => run.buildTarget)?.buildTarget,
      ...(current?.state === "queued" ? { position: runs.filter((run) => run.state === "queued").findIndex((run) => run.id === current.id) + 1 } : {}) };
  }

  enqueue(candidate: UnityCandidate, input: PlaneUnityReviewInput, automated?: true, expectedChecks?: number): string {
    if (process.platform !== "win32") throw conflict("共享 Unity 录像目前支持 Windows。");
    const layout = resolveUnityLayout(candidate.path, candidate.base, candidate.commit);
    if (!layout) throw conflict("批准的 Git 版本在登记目录内没有 Unity 工程。");
    const { editor, method, buildTarget: requestedTarget, seconds = 20 } = input;
    if (typeof editor !== "string" || !isAbsolute(editor) || basename(editor).toLowerCase() !== "unity.exe" || !statSync(editor, { throwIfNoEntry: false })?.isFile()) {
      throw new HostError("bad_request", "请选择本机已安装的 Unity.exe 的完整路径。");
    }
    if (method !== undefined && (typeof method !== "string" || method.length > 250 || !/^(?:[A-Za-z_]\w*\.)+[A-Za-z_]\w*$/.test(method)) ||
        !Number.isInteger(seconds) || seconds < 3 || seconds > 600) throw new HostError("bad_request", "请填写 3 至 600 秒的录制时长，以及可选的 Unity 类名.方法名。");
    if (requestedTarget !== undefined && (typeof requestedTarget !== "string" || !Object.hasOwn(PLANE_UNITY_BUILD_TARGETS, requestedTarget))) {
      throw new HostError("bad_request", "请选择支持的 Unity 构建目标。");
    }
    if (automated && !method) throw new HostError("bad_request", "机器人验收须提供自动运行游戏的 Unity Editor 入口。");
    const old = this.runs().findLast((run) => same(candidate, run));
    if (old && (live(old) || old.state === "queued" || old.state === "ready" && (!automated || old.automated))) return old.id;
    const buildTarget = requestedTarget ?? (automated ? sourceUnityBuildTarget(join(layout.root, layout.directory)) : undefined);
    const id = randomUUID();
    this.save({ ...candidate, unityDirectory: layout.directory, key: this.key(layout.root, layout.directory), editor: realpathSync(editor), buildTarget, method, seconds, id, state: "queued", ...(automated ? { automated, expectedChecks } : {}) });
    this.resume();
    return id;
  }

  botEditor(candidate: UnityCandidate): string {
    const layout = resolveUnityLayout(candidate.path, candidate.base, candidate.commit);
    if (!layout) throw conflict("找不到本版 Unity 工程。");
    const versionFile = [layout.directory, "ProjectSettings/ProjectVersion.txt"].filter(Boolean).join("/");
    const text = reviewGit(layout.root, ["show", `${candidate.commit}:${versionFile}`]);
    const version = /^m_EditorVersion:\s*([\w.]+)\s*$/m.exec(text)?.[1];
    if (!version) throw conflict("验收提交的 ProjectVersion.txt 缺少 Unity 版本。");
    const key = this.key(layout.root, layout.directory);
    const editors = [...unityEditorCandidates(version),
      this.runs().findLast((run) => run.key === key && run.editor.split(/[\\/]/).includes(version))?.editor];
    const editor = editors.find((path): path is string => !!path && isAbsolute(path) && basename(path).toLowerCase() === "unity.exe" && !!statSync(path, { throwIfNoEntry: false })?.isFile());
    if (!editor) throw conflict(`找不到 Unity ${version}（已查 Unity Hub 安装位置和 Program Files）。请在 Unity Hub 安装该版本，或为 Host 配置 AMO_STUDIO_UNITY_EDITOR。`);
    return editor;
  }

  async botOutcome(candidate: UnityCandidate) {
    const run = this.runs().findLast((row) => same(candidate, row) && row.automated);
    if (!run) return;
    const view = this.viewRun(run);
    const empty = { ...view, checks: [], complete: false };
    if (run.state !== "ready" && run.state !== "failed") return empty;
    try {
      return { ...view, ...await readUnityChecks(this.media(run.taskId, run.id, "log").path, !!sequenceTestName(run.method)) };
    } catch {
      if (run.state === "failed") return empty;
      return { ...empty, state: "failed" as const, message: "找不到可读取的本轮 Unity 运行日志。" };
    }
  }

  proof(candidate: Omit<UnityCandidate, "path" | "item" | "base">): PlaneReviewEvidence | undefined {
    const run = this.runs().findLast((row) => same(candidate, row) && row.state === "ready" && row.video);
    if (!run) return;
    try { this.media(run.taskId, run.id, "video"); } catch { return; }
    const target = run.buildTarget ? ` · ${PLANE_UNITY_BUILD_TARGETS[run.buildTarget]}` : "";
    return { environment: `共享隔离验收树${target} · ${run.editor}\n验收提交 ${run.commit}`,
      tested: run.method ? `Unity 已运行 ${run.method}，并保存了本次运行录像。` : "已启动隔离工程并保存试玩录像，请查看实际操作。",
      untested: "录像外的功能及平台需按工单要求另行检查。", artifacts: "" };
  }

  async record(taskId: string, runId: string): Promise<void> {
    const run = this.runs().find((row) => row.taskId === taskId && row.id === runId);
    if (!run || run.method || !live(run) || !this.current(run)) throw conflict("这版运行已结束或工单已换版，请刷新验收卡片。");
    const dir = this.directory(run), marker = join(dir, "record");
    if (existsSync(marker)) return;
    const status = read<UnityProcessState>(join(dir, "status.json"));
    if (!status?.awaitingRecord || !pidAlive(status.editorPid)) throw conflict("请等共享验收 Editor 打开后再开始录制。");
    await writeFile(marker, "");
  }

  media(taskId: string, runId: string, kind: "video" | "log" | "capture"): { path: string; size: number } {
    const run = this.runs().find((row) => row.taskId === taskId && row.id === runId);
    if (!run || kind === "video" && !run.video) throw new HostError("not_found", "找不到这版运行证据。");
    const path = join(this.directory(run), { video: "runtime.mp4", log: "editor.log", capture: "capture.log" }[kind]);
    const stat = statSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile() || lstatSync(path).isSymbolicLink()) throw new HostError("not_found", "运行证据未保存。");
    return { path, size: stat.size };
  }

  resume(): void {
    if (this.timer || !this.store.db.isOpen) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (!this.store.db.isOpen) return;
      const rows = this.runs().filter((run) => live(run) || run.state === "queued");
      for (const key of new Set(rows.map((row) => row.key))) {
        if (this.running.has(key)) continue;
        const run = rows.find((row) => row.key === key && live(row)) ?? (this.enabled() ? rows.find((row) => row.key === key) : undefined);
        if (!run) continue;
        this.running.add(key);
        void this.advance(run).catch((error: unknown) => console.warn("Plane Unity review:", error)).finally(() => this.running.delete(key));
      }
      if (rows.length) this.resume();
    }, 750);
    this.timer.unref();
  }

  private async advance(run: Run): Promise<void> {
    const dir = this.directory(run);
    if (run.state === "queued" || run.state === "preparing") {
      if (!this.enabled()) return;
      try {
        if (!this.current(run)) throw conflict("工单已换版或已验收，请从最新交付重新排队。");
        if (run.state === "queued") this.save({ ...run, state: "preparing" });
        const cwd = await this.prepare(run);
        if (!this.store.db.isOpen) return;
        if (!this.current(run)) throw conflict("准备期间工单已换版，请从最新交付重新排队。");
        await mkdir(dir, { recursive: true });
        const spec: UnityLaunch = { cwd, editor: run.editor, buildTarget: run.buildTarget, method: run.method, seconds: run.seconds, commit: run.commit, automated: run.automated, expectedChecks: run.expectedChecks };
        await writeFile(join(dir, "launch.json"), JSON.stringify(spec));
        this.save({ ...run, project: cwd, state: "opening", started: Date.now(), launches: 1 });
        this.startProcess(dir);
      } catch (error) {
        this.save({ ...run, state: "failed", message: error instanceof Error ? error.message.slice(0, 900) : "无法准备共享验收树。" });
      }
      return;
    }
    const status = read<UnityProcessState>(join(dir, "status.json"));
    const ownerFile = join(dir, "owner.json"), owner = read<{ pid: number }>(ownerFile);
    if (status?.state === "ready" || status?.state === "failed") {
      let { state, message } = status;
      if (state === "ready") {
        try {
          const { checkout, cwd } = this.runTree(run);
          if (!run.project || relative(cwd, run.project)) throw conflict("录制使用的 Unity 工程目录与这版验收记录不匹配。");
          verifyTree(checkout, cwd, run.commit);
          if (!this.current(run)) throw conflict("录制期间工单已换版，视频保留为历史。");
        } catch (error) { state = "failed"; message = error instanceof Error ? error.message : "无法核对运行版本。"; }
      }
      this.save({ ...run, state, message, video: status.video, awaitingRecord: undefined });
      return;
    }
    if (status && (status.state !== run.state || status.message !== run.message || status.video !== run.video || status.awaitingRecord !== run.awaitingRecord)) {
      this.save({ ...run, state: status.state, message: status.message, video: status.video, awaitingRecord: status.awaitingRecord });
    }
    if (pidAlive(owner?.pid) || pidAlive(status?.editorPid)) return;
    if (Date.now() - (run.started ?? 0) < 12_000) return;
    if (!existsSync(ownerFile) && !status && (run.launches ?? 0) < 2 && this.current(run)) {
      // The detached supervisor takes an exclusive on-disk claim before it opens Unity.
      this.save({ ...run, started: Date.now(), launches: (run.launches ?? 0) + 1 });
      this.startProcess(dir);
    } else {
      this.save({ ...run, state: "failed", message: "运行进程已中断。请确认共享验收 Editor 已退出，再重试。", video: status?.video, awaitingRecord: undefined });
    }
  }

  private runTree(run: Run) {
    const layout = resolveUnityLayout(run.path, run.base ?? run.commit, run.commit);
    if (!layout || run.unityDirectory !== undefined && run.unityDirectory !== layout.directory || this.key(layout.root, layout.directory) !== run.key) {
      throw conflict("验收记录的 Unity 工程目录已变化，请从最新交付重新排队。");
    }
    const source = layout.root, directory = join(this.root(), run.key), checkout = join(directory, "worktree");
    return { source, directory, checkout, cwd: unityCwd(checkout, layout.directory), unityDirectory: layout.directory };
  }

  private async prepare(run: Run): Promise<string> {
    const { source, directory, checkout, cwd, unityDirectory } = this.runTree(run);
    if (!withinReviewPath(source, run.path) || withinReviewPath(source, directory) || withinReviewPath(directory, source)) {
      throw conflict("共享验收数据目录须在原 Git 仓库之外。");
    }
    await mkdir(directory, { recursive: true });
    if (relative(directory, realpathSync(directory)) || existsSync(checkout) && relative(checkout, realpathSync(checkout))) throw conflict("共享验收路径不能指向其他目录。");
    if (!existsSync(checkout)) {
      await git(source, ["-c", "core.hooksPath=/dev/null", "worktree", "add", "--detach", "--", checkout, run.commit], undefined, 180_000);
    } else {
      const common = (dir: string) => realpathSync(reviewGit(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim());
      if (relative(checkout, reviewRoot(checkout)) || relative(common(source), common(checkout)) || !lstatSync(join(checkout, ".git")).isFile()) {
        throw conflict("共享验收目录与已登记的 Git 工作树不匹配。");
      }
      verifyTree(checkout, cwd);
      if (!this.current(run)) throw conflict("工单已换版，已停止切换运行版本。");
      await git(checkout, ["-c", "core.hooksPath=/dev/null", "checkout", "--detach", "--no-overwrite-ignore", run.commit], undefined, 180_000);
    }
    if ((await git(checkout, ["config", "--bool", "core.sparseCheckout"]).catch(() => "")).trim() === "true") await git(checkout, ["sparse-checkout", "disable"], undefined, 180_000);
    unityCwd(checkout, unityDirectory);
    if (!existsSync(join(cwd, "ProjectSettings", "ProjectVersion.txt"))) throw conflict("待验收版本没有 Unity 项目设置。");
    verifyTree(checkout, cwd, run.commit);
    return cwd;
  }
}
