import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { checkProgram, GithubClient } from "./github.js";
import { githubRepository, releaseVersion } from "./github-releases.js";
import { readJsonFile, writeJsonFile } from "./json.js";
import { Installer } from "./installer.js";
import { channelVersion, checkManifest } from "./manifest.js";
import { packageSource } from "./package-install.js";
import { amoLocalHome, type Env } from "./paths.js";
import { runningExePaths } from "./system.js";
import { compareVersions, names, type Channel, type ToolId, type UpdateAction, type UpdateProgress, type UpdateView } from "./updates.js";

export type BuildMode = "source" | "standalone" | "portable";
export interface UpdateOptions {
  id: ToolId;
  repository: string;
  version: string;
  mode: BuildMode;
  programDir?: string;
  env?: Env;
  request?: typeof fetch;
  launch?: (file: string, restart: boolean) => Promise<void>;
}

/** No shared installation index between unrelated tools, accounts or forks. */
export function updateHome(id: ToolId, repository: string, env?: Env) {
  if (!Object.hasOwn(names, id) || !githubRepository(repository)) throw new Error("更新来源无效");
  const source = createHash("sha256").update(repository.toLowerCase()).digest("hex").slice(0, 20);
  return join(amoLocalHome(env), "standalone", source, id);
}

function installerAt(home: string) {
  return new Installer({ appsDir: join(home, "versions"), programsFile: join(home, "installed.json"), runningPaths: runningExePaths });
}

/** Only a complete version under this tool's own root can be launched. Never take a path from a renderer or old registry. */
function executable(installer: Installer, id: ToolId, version: string, repository: string): string {
  if (!releaseVersion(version)) throw new Error("安装记录中的版本号无效");
  const dir = resolve(installer.appsDir, id, version);
  const file = join(dir, names[id] + ".exe");
  if (realpathSync(dir) !== dir || !existsSync(file) || realpathSync(file) !== file) throw new Error("安装目录异常，请重新安装。");
  checkProgram(dir, id, version, repository);
  return file;
}

/** The original unpacked exe remains a working shortcut across updates and rollbacks. */
export function currentProgram(id: ToolId, version: string, repository: string, env?: Env): string | null {
  const installer = installerAt(updateHome(id, repository, env));
  const current = installer.currentVersion(id);
  if (!current) return null;
  // A person deliberately opened a newly downloaded release. Don't bounce them into an older install.
  if (compareVersions(version, current) > 0 && !installer.versions(id).some(v => v.version === version)) return null;
  return executable(installer, id, current, repository);
}

/** Source and installed Studio can both run. Serialize only the short-lived install/rollback work. */
function acquire(home: string) {
  mkdirSync(home, { recursive: true });
  const lock = join(home, "install.lock");
  const busy = () => new Error("另一个窗口正在安装，请稍后重试。");
  let fd;
  try { fd = openSync(lock, "wx"); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    const pid = Number(readFileSync(lock, "utf8"));
    if (!Number.isSafeInteger(pid) || pid <= 0) {
      if (Date.now() - statSync(lock).mtimeMs < 60_000) throw busy();
    } else {
      try { process.kill(pid, 0); throw busy(); }
      catch (err) { if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw busy(); }
    }
    unlinkSync(lock);
    fd = openSync(lock, "wx");
  }
  try { writeFileSync(fd, String(process.pid)); } finally { closeSync(fd); }
  return () => { try { unlinkSync(lock); } catch { /* already gone */ } };
}

export class ToolUpdater {
  private readonly client: GithubClient;
  private readonly home: string;
  private readonly installer: Installer;
  private readonly prefs: string;
  private readonly listeners = new Set<() => void>();
  private readonly state: UpdateView;
  private busy = false;

  constructor(private readonly options: UpdateOptions) {
    const { id, repository, env } = options;
    this.home = updateHome(id, repository, env);
    this.client = new GithubClient(options.request, repository);
    this.installer = installerAt(this.home);
    this.prefs = join(this.home, "settings.json");
    const channel = readJsonFile<{ channel: Channel }>(this.prefs)?.channel === "test" ? "test" : "stable";
    this.state = { id, repository, channel, state: "idle", checkedAt: 0, installed: null, available: null, notes: "", rollback: null, error: null, progress: null, restart: false };
    this.local();
  }

  private local() {
    const { mode, id, version } = this.options;
    const versions = this.installer.versions(id);
    const selected = versions.find(v => v.current)?.version;
    // Opening a newer ZIP directly takes precedence over an older, unrelated installation.
    const newer = mode === "standalone" && selected && compareVersions(version, selected) > 0 && !versions.some(v => v.version === version);
    const current = newer ? null : selected;
    this.state.installed = current ?? (mode === "standalone" ? version : null);
    this.state.rollback = current ? versions.find(v => !v.current)?.version ?? null : null;
    this.state.dismissed = readJsonFile<{ version: string }>(this.seenFile())?.version;
    this.state.restart = mode === "standalone" && !!current && current !== version;
    if (this.state.restart) delete this.state.downloaded;
  }

  // A Host port can change between launches, so Chromium localStorage alone cannot remember a dismissal.
  private seenFile() { return join(this.home, `seen-${this.options.mode}-${this.state.channel}.json`); }

  view(): UpdateView { return { ...this.state }; }
  subscribe(fn: () => void) { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; }
  private changed() { for (const fn of this.listeners) fn(); }
  private progress = (progress: UpdateProgress) => {
    this.state.progress = progress;
    this.changed();
  };

  private async check() {
    delete this.state.downloaded;
    this.state.state = "checking";
    this.changed();
    try {
      const channels = await this.client.channels();
      const version = channelVersion(channels, this.state.channel, this.options.id);
      const notes = version ? (await this.client.summary(this.options.id, version)).notes : "";
      Object.assign(this.state, { state: "online", checkedAt: Date.now(), available: version, notes });
    } catch (error) {
      this.state.state = "offline";
      throw error;
    }
  }

  private get autoDownload() {
    return this.options.id === "studio" && this.options.mode === "standalone" && this.state.channel === "stable";
  }

  private async downloadUpdate() {
    const { available, installed, restart } = this.state;
    if (!this.autoDownload || restart || !available || !installed || compareVersions(available, installed) <= 0) return;
    const unlock = acquire(this.home);
    try {
      await this.client.download(this.installer, this.options.id, available, this.progress);
      this.state.downloaded = available;
    } finally { unlock(); }
  }

  private async launch(version: string, restart: boolean) {
    const { id, mode, repository, launch } = this.options;
    if (!launch || restart !== (mode === "standalone") || this.installer.currentVersion(id) !== version || (restart && !this.state.restart))
      throw new Error("安装状态已变化，请重新核对。");
    await launch(executable(this.installer, id, version, repository), restart);
  }

  /** The first downloaded ZIP supplies an inventory so that the first update has a rollback target too. */
  private async keepOriginal() {
    const { mode, programDir, id, version, repository } = this.options;
    if (mode !== "standalone" || !programDir || this.installer.currentVersion(id) === version) return;
    checkProgram(programDir, id, version, repository);
    const file = join(programDir, "amo-version.json");
    const manifest = checkManifest(readJsonFile(file), id, version);
    if (manifest.exe !== names[id] + ".exe") throw new Error("当前版本的主程序与清单不一致。");
    await this.installer.install(id, version, packageSource(manifest, programDir), p =>
      this.progress({ phase: "backup", done: p.doneFiles, total: p.totalFiles }), { fresh: true });
  }

  async run(action: UpdateAction) {
    if (action.action === "dismiss") {
      if (action.version !== this.state.available || action.channel !== this.state.channel || !releaseVersion(action.version)) return;
      writeJsonFile(this.seenFile(), { version: action.version });
      this.state.dismissed = action.version;
      this.changed();
      return;
    }
    if (this.busy) throw new Error("已有检查或安装正在进行。");
    this.busy = true;
    this.state.error = null;
    const { id, repository } = this.options;
    try {
      this.local();
      if (action.action === "check" || action.action === "channel") {
        if (action.action === "channel") {
          if (action.channel !== "test" && action.channel !== "stable") throw new Error("请选择测试版或稳定版。");
          writeJsonFile(this.prefs, { channel: action.channel });
          Object.assign(this.state, { channel: action.channel, notes: "", available: null });
        }
        await this.check();
        await this.downloadUpdate();
        return;
      }
      if (!releaseVersion(action.version)) throw new Error("版本号无效。");
      if (action.action === "restart" || action.action === "open") {
        await this.launch(action.version, action.action === "restart");
        return;
      }
      const unlock = acquire(this.home);
      try {
        if (action.action === "rollback") {
          if (action.version !== this.installer.rollbackTarget(id)?.version) throw new Error("可回退的版本已变化，请刷新。");
          executable(this.installer, id, action.version, repository);
          this.progress({ phase: "switching", done: 0, total: 0 });
          this.installer.rollback(id);
        } else if (action.action === "install" || action.action === "apply") {
          const wanted = action.version;
          if (action.action === "apply" && (!this.autoDownload || this.state.restart || this.state.downloaded !== wanted || !this.options.launch))
            throw new Error("更新包尚未就绪，请重新检查更新。");
          if (this.state.available !== wanted || this.state.state !== "online" || (this.state.installed && compareVersions(wanted, this.state.installed) <= 0))
            throw new Error("版本已变化，请重新检查。");
          await this.check();
          if (this.state.available !== wanted) throw new Error("通道中的版本已变化，请重新确认。");
          this.progress({ phase: "manifest", done: 0, total: 0 });
          await this.installer.repair(id);
          await this.keepOriginal();
          await this.client.install(this.installer, id, wanted, this.progress, action.action === "apply");
        } else throw new Error("未知的更新操作。");
      } finally { unlock(); }
      // Only the explicit top-bar click requests a restart. If the Host is busy,
      // keep the installed version selected and let the person retry when idle.
      if (action.action === "apply") {
        this.local();
        await this.launch(action.version, true);
      }
    } catch (error) {
      this.state.error = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      this.state.progress = null;
      this.busy = false;
      this.local();
      this.changed();
    }
  }
}
