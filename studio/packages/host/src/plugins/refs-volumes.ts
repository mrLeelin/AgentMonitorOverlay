import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { statSync } from "node:fs";
import { createHash } from "node:crypto";
import type { RefsVolume } from "@amo-studio/protocol";
import { HostError } from "../core/shared.js";

const run = promisify(execFile);
type Volume = { id: string; refs: boolean; root: string | null; freeBytes?: number; healthy?: boolean; backingBytes?: number };
type Volumes = { local: Volume | null; alternatives: Volume[] };

const volumeScript = `
[Console]::OutputEncoding = [Text.Encoding]::UTF8
function Read-Volume($volume) {
  if ($null -eq $volume) { return }
  $info = @{ id = $volume.UniqueId; refs = ($volume.FileSystem -eq 'ReFS' -and $volume.DriveType -eq 'Fixed'); root = $(if ($volume.DriveLetter) { [string]$volume.DriveLetter + ':\\' }); freeBytes = $volume.SizeRemaining; healthy = ($volume.HealthStatus -eq 'Healthy') }
  if ($managed -and $managed.id -eq $volume.UniqueId) {
    $hostVolume = $all | Where-Object { $_.DriveLetter -eq $managed.host -and $_.UniqueId -eq ('\\\\?\\Volume{' + $managed.volume + '}\\') }
    $info.backingBytes = if ($hostVolume -and $hostVolume.HealthStatus -eq 'Healthy' -and $hostVolume.FileSystem -eq 'NTFS') { $hostVolume.SizeRemaining } else { 0 }
  }
  $info
}
if ($env:AMO_WORKTREE_LIST_VOLUMES -eq '2') {
  $ErrorActionPreference = 'Stop'
  $all = Get-Volume
  $config = Get-ItemProperty -LiteralPath 'HKLM:\\SOFTWARE\\AMOStudioReFS' -Name Config -ErrorAction SilentlyContinue
  if ($config.Config) { $managed = $config.Config | ConvertFrom-Json }
  $other = $all | Where-Object { $_.FileSystem -eq 'ReFS' -and $_.DriveType -eq 'Fixed' -and $_.DriveLetter } | Sort-Object SizeRemaining -Descending
  @{ alternatives = @($other | ForEach-Object { Read-Volume $_ }) } | ConvertTo-Json -Depth 4 -Compress
  return
}
$current = Get-Volume -FilePath $env:AMO_WORKTREE_VOLUME_PATH -ErrorAction SilentlyContinue | Select-Object -First 1
@{ local = (Read-Volume $current) } | ConvertTo-Json -Depth 4 -Compress
`;

async function volumes(path: string, list = false): Promise<Volumes | null> {
  const powershell = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  try {
    const { stdout } = await run(powershell, ["-NoProfile", "-NonInteractive", "-Command", volumeScript], {
      env: { ...process.env, AMO_WORKTREE_VOLUME_PATH: path, AMO_WORKTREE_LIST_VOLUMES: list ? "2" : "0" },
      encoding: "utf8", timeout: 8000, windowsHide: true,
    });
    return JSON.parse(stdout) as Volumes;
  } catch {
    return null;
  }
}

export async function fixedRefsVolumes() {
  if (process.platform !== "win32") return [];
  return (await volumes("", true))?.alternatives;
}

export async function localRefsVolume(path: string) {
  return (await volumes(path))?.local;
}

export const volumeSerial = (path: string) => String(statSync(path, { bigint: true }).dev);
export const volumeDigest = (drive: string, nativeId: string, serial: string) =>
  createHash("sha256").update(JSON.stringify([drive, nativeId.toLowerCase(), serial])).digest("hex");

// Sole Windows probe for new placements and re-opening registered checkouts. A mount's
// letter alone is never an identity. Old locations remain verifiable with the plugin off.
export function describeVolume(volume: Volume): (RefsVolume & { freeBytes: number }) | undefined {
  if (!volume?.refs || !volume.healthy || !volume.id || !volume.root || !/^[A-Z]:\\$/i.test(volume.root) ||
      !Number.isSafeInteger(volume.freeBytes) || volume.freeBytes! < 0 ||
      volume.backingBytes !== undefined && (!Number.isSafeInteger(volume.backingBytes) || volume.backingBytes < 0)) return;
  try {
    const drive = volume.root[0]!.toUpperCase(), serial = volumeSerial(volume.root);
    const id = volumeDigest(drive, volume.id, serial);
    return { drive, serial, id, freeBytes: Math.min(volume.freeBytes!, volume.backingBytes ?? volume.freeBytes!) };
  } catch { return; }
}

const maintenance = new Set<string>();
const writers = new Map<string, number>();
export function assertVolumeAvailable(drive: string) {
  if (maintenance.has(drive)) throw new HostError("conflict", drive + ": 正在维护，请稍后重试。");
}
export function reserveVolume(drive: string) {
  assertVolumeAvailable(drive);
  writers.set(drive, (writers.get(drive) ?? 0) + 1);
  return () => {
    const count = (writers.get(drive) ?? 1) - 1;
    if (count) writers.set(drive, count);
    else writers.delete(drive);
  };
}
export function reserveMaintenance(drive: string) {
  assertVolumeAvailable(drive);
  if (writers.has(drive)) throw new HostError("conflict", drive + ": 正在准备工作树，请稍后重试。");
  maintenance.add(drive);
  return () => maintenance.delete(drive);
}
