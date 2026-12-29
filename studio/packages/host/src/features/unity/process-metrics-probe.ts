import { execFile, spawn, type ChildProcessByStdio } from "node:child_process";
import { constants, freemem, setPriority } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { UnityProcessUsage } from "@amo-studio/protocol";

export type UnityProcessTarget = {
  pid: number; editor: string; project: string; startedAt: number;
  runnerPid?: number; logPath?: string; idle?: boolean; runId?: string;
};

export interface ProcessCounters extends Omit<UnityProcessUsage, "cpuPercent" | "readBytesPerSecond" | "writeBytesPerSecond" | "gpuPercent"> {
  birth: string;
  cpuTicks: number;
  readBytes: number;
  writeBytes: number;
  engines?: Record<string, number>;
}

export interface ProcessSample {
  sampledAt: number;
  processors: number;
  processes: ProcessCounters[];
  availableBytes?: number;
  commitAvailableBytes?: number;
  freeDiskBytes?: number;
  visibleEditor?: boolean;
}

export interface ProcessProbe {
  sample(): Promise<ProcessSample | null>;
  close(): void;
}

const shell = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const shellArgs = ["-NoProfile", "-NoLogo", "-NonInteractive", "-Command"];
function lowerPriority(pid?: number) {
  if (pid) {
    try { setPriority(pid, constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* Reader exited already. */ }
  }
}
const commitScript = `$ErrorActionPreference = 'Stop'
$m = Get-CimInstance Win32_PerfRawData_PerfOS_Memory -Property CommitLimit,CommittedBytes
if ($null -ne $m.CommitLimit -and $m.CommitLimit -gt 0 -and $null -ne $m.CommittedBytes) {
  [Console]::WriteLine(([long]$m.CommitLimit - [long]$m.CommittedBytes))
}`;

let reading: Promise<number | undefined> | undefined;
let recent: { at: number; bytes?: number } | undefined;

/** Ask once for concurrent launch attempts. No persistent monitor just to inspect an idle machine. */
export async function queryUnityCapacity(): Promise<{ availableBytes?: number; commitAvailableBytes?: number }> {
  let commitAvailableBytes: number | undefined;
  if (process.platform === "win32") {
    if (recent && Date.now() - recent.at >= 0 && Date.now() - recent.at < 5_000) commitAvailableBytes = recent.bytes;
    else {
      reading ??= new Promise<number | undefined>((resolve) => {
        const child = execFile(shell, [...shellArgs, commitScript], { windowsHide: true, timeout: 5_000, maxBuffer: 1024 }, (error, stdout) => {
          const value = stdout?.trim() ?? "";
          resolve(!error && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : undefined);
        });
        lowerPriority(child.pid);
      }).catch(() => undefined).then(bytes => {
        reading = undefined;
        recent = { at: Date.now(), bytes };
        return bytes;
      });
      commitAvailableBytes = await reading;
    }
  }
  let availableBytes: number | undefined;
  try { availableBytes = freemem(); } catch { /* Some restricted environments expose no memory counters. */ }
  return { availableBytes, commitAvailableBytes };
}

// Unity 6000.3 also quotes the switch itself. Keep the executable, direct parent and
// FILETIME checks below, and require two complete tokens rather than a log-file substring.
export const importWorkerArgument = /(?:^|\s)(?:"-name"|-name)\s+(?:"AssetImportWorker[0-9]*"|AssetImportWorker[0-9]*)(?=\s|$)/i;

// Keep one hidden, low-priority reader for the lifetime of the Editor. ReadCategory gives us
// one consistent process table, including creation times, even when #N instance names shift.
// No command line or unrelated process data leaves the helper. It has no process-control verbs.
const probeScript = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$request = [Console]::ReadLine() | ConvertFrom-Json
$root = [int]$request.pid
$birth = $null
$workers = @{}
$table = [Diagnostics.PerformanceCounterCategory]::new('Process')
$memory = [Diagnostics.PerformanceCounterCategory]::new('Memory')
$gpu = [Diagnostics.PerformanceCounterCategory]::new('GPU Engine')
$vram = [Diagnostics.PerformanceCounterCategory]::new('GPU Process Memory')
function Test-Argument($line, $name, $value) {
  if (!$value) { return $false }
  $m = [regex]::Match($line, '(?i)(?:^|\s)-' + $name + '\s+(?:"([^"]+)"|([^\s"]+))(?=\s|$)')
  return $m.Success -and (($m.Groups[1].Value + $m.Groups[2].Value).Replace('/', '\') -eq $value.Replace('/', '\'))
}
function Read-Birth {
  $p = Get-CimInstance Win32_Process -Filter "ProcessId=$root" -Property ExecutablePath,CommandLine,CreationDate,ParentProcessId
  if (!$p -or $p.ExecutablePath -ne $request.editor -or ($request.runnerPid -and $p.ParentProcessId -ne $request.runnerPid)) { return }
  if ($p.CommandLine -notmatch '(?:^|\s)-batchmode(?=\s|$)') { return }
  # Some projects launch through a short junction. Prefer the exact per-launch log if available.
  if ($request.logPath) {
    if (!(Test-Argument $p.CommandLine 'logFile' $request.logPath)) { return }
  } elseif (!(Test-Argument $p.CommandLine 'projectPath' $request.project)) { return }
  return $p.CreationDate.ToFileTimeUtc()
}
function Read-Counters($rows, $key, $role, $name) {
  $ticks = $rows['Elapsed Time'][$key].RawValue
  return @{
    pid = [int]$rows['ID Process'][$key].RawValue; birth = [string]$ticks
    startedAt = [DateTimeOffset]::new([DateTime]::FromFileTimeUtc($ticks)).ToUnixTimeMilliseconds()
    name = $name; role = $role
    privateWorkingSetBytes = $rows['Working Set - Private'][$key].RawValue
    workingSetBytes = $rows['Working Set'][$key].RawValue; privateBytes = $rows['Private Bytes'][$key].RawValue
    cpuTicks = $rows['% Processor Time'][$key].RawValue
    readBytes = $rows['IO Read Bytes/sec'][$key].RawValue; writeBytes = $rows['IO Write Bytes/sec'][$key].RawValue
  }
}
function Read-Children($rows, $owned) {
  $pending = @{}
  $refreshed = $false
  foreach ($entry in $rows['ID Process'].Values) {
    $key = $entry.InstanceName
    $name = $key -replace '#\d+$','' -replace '\.exe$',''
    if ($entry.RawValue -eq $root -or $name -notmatch '^(Unity|UnityPackageManager|UnityShaderCompiler|bee_backend|dotnet|csc|il2cpp|Unity\.ILPP\.Runner|ffmpeg)$') { continue }
    $pending[[int]$entry.RawValue] = @{ key = $key; parent = [int]$rows['Creating Process ID'][$key].RawValue; name = $name }
  }
  do {
    $added = $false
    foreach ($id in @($pending.Keys)) {
      $row = $pending[$id]
      $parent = $owned[$row.parent]
      if (!$parent) { continue }
      $pending.Remove($id)
      $ticks = $rows['Elapsed Time'][$row.key].RawValue
      if ($ticks -lt [long]$parent.birth) { continue }
      $role = 'compiler'
      if ($row.name -eq 'Unity') {
        # Import workers share the editor executable. Validate an entire new set once, not once per PID per poll.
        if (!$refreshed -and [Math]::Abs([long]$workers[$id] - $ticks) -ge 10) {
          $refreshed = $true
          $workers.Clear()
          try {
            foreach ($child in (Get-CimInstance Win32_Process -Filter "ParentProcessId=$root AND Name='Unity.exe'" -Property ProcessId,ExecutablePath,CommandLine,CreationDate)) {
              if ($child.ExecutablePath -eq $request.editor -and $child.CommandLine -match '${importWorkerArgument.source}') {
                $workers[[int]$child.ProcessId] = $child.CreationDate.ToFileTimeUtc()
              }
            }
          } catch {}
        }
        if ([Math]::Abs([long]$workers[$id] - $ticks) -ge 10) { continue }
        $role = 'import'
      } elseif ($row.name -eq 'UnityPackageManager') {
        if ($row.parent -ne $root) { continue }
        $role = 'packages'
      } elseif ($row.name -eq 'ffmpeg') { $role = 'encoder' }
      $owned[$id] = Read-Counters $rows $row.key $role ($row.name + '.exe')
      $added = $true
    }
  } while ($added)
}
function Read-Gpu($owned) {
  try {
    foreach ($entry in $gpu.ReadCategory()['Running Time'].Values) {
      if ($entry.InstanceName -match '^pid_(\d+)_(luid_\w+_phys_\d+_eng_\d+)_') {
        $p = $owned[[int]$Matches[1]]
        if ($p) {
          if (!$p.engines) { $p.engines = @{} }
          $p.engines[$Matches[2]] = $entry.RawValue
        }
      }
    }
  } catch {}
  try {
    foreach ($entry in $vram.ReadCategory()['Dedicated Usage'].Values) {
      if ($entry.InstanceName -match '^pid_(\d+)_') {
        $p = $owned[[int]$Matches[1]]
        if ($p) { $p.gpuBytes += $entry.RawValue }
      }
    }
  } catch {}
}
function Read-Sample {
  $rows = $table.ReadCategory()
  $when = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  $key = $null
  foreach ($entry in $rows['ID Process'].Values) {
    if ($entry.RawValue -eq $root) { $key = $entry.InstanceName; break }
  }
  # CIM truncates to microseconds. Hold the exact FILETIME in the JS collector as well.
  if (!$key -or [Math]::Abs($rows['Elapsed Time'][$key].RawValue - $birth) -ge 10) { return }
  $owned = @{}
  $owned[$root] = Read-Counters $rows $key 'editor' ([IO.Path]::GetFileName($request.editor))
  Read-Children $rows $owned
  Read-Gpu $owned
  $sample = @{ sampledAt = $when; processors = [Environment]::ProcessorCount; processes = @($owned.Values) }
  # Read only the verified Editor's own visible main window. No desktop capture, activation or input.
  try {
    $editor = [Diagnostics.Process]::GetProcessById($root)
    try {
      if ($editor.MainWindowHandle -ne [IntPtr]::Zero -and [Math]::Abs($editor.StartTime.ToFileTimeUtc() - $birth) -lt 10) {
        $sample.visibleEditor = $true
      }
    } finally { $editor.Dispose() }
  } catch {}
  try {
    $m = $memory.ReadCategory()
    $sample.availableBytes = @($m['Available Bytes'].Values)[0].RawValue
    $sample.commitAvailableBytes = @($m['Commit Limit'].Values)[0].RawValue - @($m['Committed Bytes'].Values)[0].RawValue
  } catch {}
  try { $sample.freeDiskBytes = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($request.project)).AvailableFreeSpace } catch {}
  return $sample
}
while ([Console]::ReadLine() -eq 'sample') {
  try {
    if (!$birth) { $birth = Read-Birth }
    $result = if ($birth) { Read-Sample }
    if ($result) { [Console]::WriteLine(($result | ConvertTo-Json -Depth 5 -Compress)) }
    else { [Console]::WriteLine('null') }
  } catch { [Console]::WriteLine('error') }
}
`;

type Reader = ChildProcessByStdio<Writable, Readable, null>;

export class WindowsProcessProbe implements ProcessProbe {
  private child?: Reader;
  private pending?: (sample: ProcessSample | null, error?: boolean) => void;
  constructor(private readonly target: UnityProcessTarget) {}

  private start() {
    const child = spawn(shell, [...shellArgs, probeScript],
      { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    this.child = child;
    lowerPriority(child.pid);
    const failed = () => { if (this.child === child) this.close(); };
    child.once("error", failed);
    child.once("close", failed);
    child.stdin.on("error", failed);
    child.stdout.on("error", failed);
    child.stdout.setEncoding("utf8");
    let buffer = "";
    child.stdout.on("data", (chunk: string) => {
      if (this.child !== child) return;
      buffer += chunk;
      if (buffer.length > 512 * 1024) return failed();
      if (!buffer.includes("\n")) return;
      const line = buffer.trim();
      buffer = "";
      if (line === "error") this.pending?.(null, true);
      else {
        try { this.pending?.(JSON.parse(line) as ProcessSample | null); } catch { failed(); }
      }
    });
    child.stdin.write(JSON.stringify(this.target) + "\n");
    return child;
  }

  sample(): Promise<ProcessSample | null> {
    return new Promise((resolve, reject) => {
      if (this.pending) throw new Error("已有进程采样正在进行。");
      const child = this.child ?? this.start();
      const timeout = setTimeout(() => this.close(), 15_000);
      this.pending = (sample, error) => {
        clearTimeout(timeout);
        this.pending = undefined;
        if (error) reject(new Error("系统进程计数器不可用。"));
        else resolve(sample);
      };
      child.stdin.write("sample\n");
    });
  }

  close() {
    const child = this.child;
    this.child = undefined;
    this.pending?.(null, true);
    if (child?.pid && child.exitCode === null && child.signalCode === null) child.kill();
  }
}
