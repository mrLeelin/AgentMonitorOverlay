import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { constants, homedir, setPriority } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { z } from "zod";

export type EditorLaunch = { editor: string; project: string; logPath: string; startedAt: number };
const path = z.string().min(1).refine(isAbsolute);
const pid = z.number().int().min(1).max(0x7fffffff);
const marker = z.strictObject({
  version: z.literal(1), id: z.string().uuid(), hostPid: pid, pid, editor: path, project: path, logPath: path,
  startedAt: z.number().int().positive(), birth: z.string().regex(/^\d{15,20}$/).optional(),
});
type Owner = z.infer<typeof marker>;
type Inspection = { birth: string; matches: boolean };
type Observe = (owner: Owner) => Promise<Inspection | undefined>;

function alive(pid: number): boolean | undefined {
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException).code === "ESRCH" ? false : undefined; }
}

// Only inspect the recorded PID. The creation time comes from the same Windows process object
// as the executable, and command lines must not leave this read-only helper.
const inspectScript = String.raw`
$ErrorActionPreference = 'Stop'
function Read-PathArgument($line, $name) {
  $m = [regex]::Match($line, '(?i)(?:^|\s)-' + $name + '\s+(?:"([^"]+)"|([^\s"]+))(?=\s|$)')
  if ($m.Success) { return ($m.Groups[1].Value + $m.Groups[2].Value).Replace('/', '\') }
}
$id = [int]$env:AMO_CHECK_PID
$p = [Diagnostics.Process]::GetProcessById($id)
$birth = $p.StartTime.ToFileTimeUtc()
$owned = $false
if ($p.MainModule.FileName -eq $env:AMO_CHECK_EXE) {
  $row = Get-CimInstance Win32_Process -Filter "ProcessId=$id" -Property CreationDate,ParentProcessId,CommandLine
  if ($row -and $row.ParentProcessId -eq [int]$env:AMO_CHECK_HOST -and [Math]::Abs($row.CreationDate.ToFileTimeUtc() - $birth) -lt 10) {
    $project = Read-PathArgument $row.CommandLine 'projectPath'
    $sameProject = $project -eq $env:AMO_CHECK_PROJECT
    if (!$sameProject -and $project -match '^[a-z]:\\amo-u\\[a-f0-9]{12}$') {
      $alias = Get-Item -LiteralPath $project -Force
      $sameProject = $alias.LinkType -eq 'Junction' -and $alias.Target -contains $env:AMO_CHECK_PROJECT
    }
    $owned = $sameProject -and $row.CommandLine -match '(?:^|\s)-batchmode(?=\s|$)' -and
      (Read-PathArgument $row.CommandLine 'logFile') -eq $env:AMO_CHECK_LOG
  }
}
[Console]::WriteLine(([string]$birth + '/' + [int]$owned))
`;

function inspect(owner: Owner) {
  return new Promise<Inspection | undefined>(resolve => {
    const shell = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const child = execFile(shell, ["-NoLogo", "-NonInteractive", "-NoProfile", "-Command", inspectScript], {
      windowsHide: true, timeout: 5000, maxBuffer: 1024,
      env: { ...process.env, AMO_CHECK_PID: String(owner.pid), AMO_CHECK_HOST: String(owner.hostPid), AMO_CHECK_EXE: owner.editor,
        AMO_CHECK_LOG: owner.logPath, AMO_CHECK_PROJECT: owner.project },
    }, (error, stdout) => {
      const result = !error && /^(\d{15,20})\/([01])$/.exec(stdout.trim());
      resolve(result ? { birth: result[1]!, matches: result[2] === "1" } : undefined);
    });
    if (child.pid) {
      try { setPriority(child.pid, constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* Exited before the adjustment. */ }
    }
  });
}

/** The named pipe serializes all changes. This record outlives a crashed Host and is shared
 * across installations of the same Windows user, independent of the selected Studio data root. */
export class EditorOwner {
  private readonly file: string;
  private mine?: string;
  constructor(private readonly root = join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "AMO", "Runtime"),
    private readonly isAlive: typeof alive = alive, private readonly observe: Observe = inspect) {
    this.file = join(root, "unity-editor-owner.v1.json");
  }

  private read() {
    if (!isAbsolute(this.root)) throw new Error("后台 Unity 运行登记路径无效。");
    mkdirSync(this.root, { recursive: true });
    if (relative(this.root, realpathSync(this.root))) throw new Error("后台 Unity 运行登记目录指向其他路径。");
    const st = lstatSync(this.file, { throwIfNoEntry: false });
    if (!st) return;
    if (!st.isFile() || st.nlink !== 1 || st.size > 128 * 1024) throw new Error("后台 Unity 运行登记异常。");
    return marker.parse(JSON.parse(readFileSync(this.file, "utf8")));
  }

  private remove(id: string) {
    if (this.read()?.id !== id) throw new Error("后台 Unity 运行登记已变化。");
    unlinkSync(this.file);
  }

  async blocker(): Promise<string | undefined> {
    try {
      const owner = this.read();
      if (!owner) return;
      if (this.isAlive(owner.pid) === false) { this.remove(owner.id); return; }
      const found = await this.observe(owner);
      // A changed FILETIME proves PID reuse. Never close the new process or trust an executable name alone.
      if (this.isAlive(owner.pid) === false || (owner.birth && found && owner.birth !== found.birth)) {
        this.remove(owner.id);
        return;
      }
      if (found?.matches) return `上一工作台启动的后台 Unity（PID ${owner.pid}）仍在运行，等待退出后继续。`;
      return `无法确认上一后台 Unity（PID ${owner.pid}）已退出，已保留登记并暂缓启动。`;
    } catch {
      return "无法核对后台 Unity 运行登记，请检查 " + this.file;
    }
  }

  async noteEditor(pid: number, launch: EditorLaunch) {
    const prior = this.read();
    if (prior) {
      if (prior.id !== this.mine) throw new Error("后台 Unity 的登记不属于本次启动。");
      if (prior.pid === pid && !relative(prior.logPath, launch.logPath) && !relative(prior.project, launch.project) && !relative(prior.editor, launch.editor)) return;
      if (this.isAlive(prior.pid) !== false) throw new Error("上一后台 Unity 尚未确认退出。");
      this.remove(prior.id);
    }
    const owner = marker.parse({ ...launch, version: 1, hostPid: process.pid, id: randomUUID(), pid });
    // Persist before the first await. If the Host dies while reading counters, the provisional PID still blocks.
    writeFileSync(this.file, JSON.stringify(owner), { flag: "wx", flush: true });
    this.mine = owner.id;
    const found = await this.observe(owner).catch(() => undefined);
    if (!found?.matches || this.mine !== owner.id || this.read()?.id !== owner.id) return;
    const temporary = this.file + "." + owner.id + ".tmp";
    writeFileSync(temporary, JSON.stringify({ ...owner, birth: found.birth }), { flag: "wx", flush: true });
    try { renameSync(temporary, this.file); }
    catch (error) { unlinkSync(temporary); throw error; }
  }

  release() {
    const id = this.mine;
    this.mine = undefined;
    if (!id) return;
    try {
      const current = this.read();
      if (current?.id === id && this.isAlive(current.pid) === false) this.remove(id);
    } catch { /* Never break a remaining owner's protection on release. The next claim reports the problem. */ }
  }
}
