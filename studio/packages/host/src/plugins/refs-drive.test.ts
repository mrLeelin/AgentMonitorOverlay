import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RefsDriveStatus } from "@amo-studio/protocol";
import { Store } from "../store/store.js";
import { InternalPluginManager } from "./manager.js";
import { refsDrive } from "./refs-drive.js";
import * as windows from "./refs-windows.js";

function elevatedBody(cmd: string) {
  const wide = cmd.match(/-EncodedCommand ([a-z0-9+/=]+)/i);
  if (wide) return Buffer.from(wide[1]!, "base64").toString("utf16le");
  return Buffer.from(cmd.match(/FromBase64String\(''([a-z0-9+/=]+)''/i)![1]!, "base64").toString();
}

it.skipIf(process.platform !== "win32")("runs identity and formatting guards against isolated storage objects", () => {
  const code = elevatedBody(windows.elevationCommand(create));
  const image = code.slice(code.indexOf("function Image-Disk"), code.indexOf("function Check-Storage"));
  const checks = code.slice(code.indexOf("  $d=Image-Disk $path\n  if ($d.PartitionStyle"), code.indexOf("  $script:step=25"));
  expect(checks).toContain("Format-Volume -Partition");
  // Never load a storage module or submit an actual disk command. Replace all storage verbs before execution.
  const isolated = (image + "\nfunction Check-Fixture {\n" + checks + "\n}")
    .replace(/\b(Get-DiskImage|Get-Disk|Initialize-Disk|New-Partition|Get-Partition|Format-Volume|Get-Volume)\b/g, "Fake$1");
  expect(isolated).not.toMatch(/\b(?:Get|Set|New|Format|Initialize|Mount|Clear|Remove|Start)-|\.exe|::|&/i);
  const harness = String.raw`
$ErrorActionPreference='Stop'
$PSModuleAutoLoadingPreference='None'
$path='fixture'
$c=@{letter='W';sizeGiB=80}
function FakeGet-DiskImage { @{ImagePath='fixture'; Number=42; Attached=$true; CimInstanceProperties=@{StorageType=@{Value=3}}} }
function FakeGet-Disk { $d0 }
function FakeInitialize-Disk { $script:initialized++; $d0.PartitionStyle='GPT'; $d0.Guid='image-guid' }
function FakeNew-Partition { if ($case -eq 'swap') { $script:d0=$d0.Clone(); $script:d0.Guid='replacement' }; $partition }
function FakeGet-Partition { $partition }
function FakeFormat-Volume { param($Partition) if ($Partition.Guid -ne 'new-partition') {throw 'target'}; $script:formatted++; $vol0 }
function FakeGet-Volume { $vol0 }
$vol0=@{FileSystem='ReFS';UniqueId='fixture-volume';DriveLetter='W'}
` + isolated + String.raw`
foreach($case in 'physical','boot','system','used','swap','wrong-letter','ok') {
  $d0=@{Number=42;Path='fixture-device';CimInstanceProperties=@{BusType=@{Value=15}};PartitionStyle='RAW';NumberOfPartitions=0;Size=80GB}
  $partition=@{DiskNumber=42;Guid='new-partition';DriveLetter=[char]0}
  if ($case -eq 'physical') { $d0.CimInstanceProperties.BusType.Value=17 }
  if ($case -eq 'boot') { $d0.IsBoot=$true }
  if ($case -eq 'system') { $d0.IsSystem=$true }
  if ($case -eq 'used') { $d0.PartitionStyle='GPT' }
  if ($case -eq 'wrong-letter') { $partition.DriveLetter='Q' }
  $initialized=0; $formatted=0; $ok=$false
  try { Check-Fixture; $ok=$true } catch { if ($case -eq 'ok') {throw} }
  if ($ok -ne ($case -eq 'ok') -or $formatted -ne [int]($case -eq 'ok') -or $initialized -ne [int]($case -in 'ok','wrong-letter','swap')) { throw $case }
}
`;
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(harness, "utf16le").toString("base64")], { windowsHide: true });
});

it.skipIf(process.platform !== "win32")("resumes only the matching image, partition and ReFS volume and never takes an occupied letter", () => {
  const s = windows.startupScript;
  const isolated = s.slice(s.indexOf("function Attach-Drive"), s.indexOf("if ($Setup)"))
    .replace(/\b(Get-DiskImage|Get-PSDrive|Mount-DiskImage|Get-Partition|Set-Partition|Get-Volume)\b/g, "Fake$1");
  expect(isolated).not.toMatch(/\b(?:Get|Set|New|Format|Initialize|Mount|Clear|Remove|Start)-|\.exe|::|&/i);
  const harness = String.raw`
$ErrorActionPreference='Stop'
$PSModuleAutoLoadingPreference='None'
$c=@{host='D';letter='W';part='original';id='volume';disk='26517691-5540-4f41-859d-2cd0fe0d08a6'}
function Check-Host { if ($case -eq 'host') { throw 'host' } }
function Check-Storage { if ($case -eq 'link') { throw 'link' } }
function FakeGet-DiskImage { @{Attached=($case -eq 'mounted')} }
function FakeGet-PSDrive { if ($case -eq 'busy') { 'other' } }
function FakeMount-DiskImage { $script:mounts++ }
function Image-Disk { if ($case -eq 'swap') { return @{Guid=[guid]::Empty} }; @{Guid=$c.disk} }
function FakeGet-Partition { $p0 }
function FakeGet-Volume { $vol0 }
function FakeSet-Partition { param($InputObject,$NewDriveLetter) if ($InputObject.Guid -ne 'original' -or $NewDriveLetter -ne 'W') { throw 'target' }; $script:sets++ }
` + isolated + String.raw`
foreach($case in 'host','link','busy','swap','partition','ntfs','volume','mounted','offline') {
  $mounts=0; $sets=0; $ok=$false
  $p0=@{Guid='original';DriveLetter=[char]0}
  $vol0=@{UniqueId='volume';FileSystem='ReFS'}
  if ($case -eq 'partition') { $p0.Guid='other' }
  if ($case -eq 'ntfs') { $vol0.FileSystem='NTFS' }
  if ($case -eq 'volume') { $vol0.UniqueId='different' }
  if ($case -eq 'mounted') { $p0.DriveLetter='W' }
  try { Attach-Drive $c; $ok=$true } catch { if ($case -in 'mounted','offline') {throw} }
  if ($ok -ne ($case -in 'mounted','offline') -or $sets -ne [int]($case -eq 'offline') -or $mounts -ne [int]($case -notin 'host','link','busy','mounted')) { throw $case }
}
`;
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(harness, "utf16le").toString("base64")], { windowsHide: true });
});

it.skipIf(process.platform !== "win32")("offers recovery only for the original unlettered volume and detects corrupt registration", () => {
  const script = windows.inspectScript;
  const read = script.slice(script.indexOf("function Read-Config"), script.indexOf("function Volume-Id"));
  const state = script.slice(script.indexOf("try { $c=Read-Config"), script.indexOf("@{hosts=$hosts"));
  const isolated = (read + state).replace(/\b(Test-Path|Get-ItemProperty|Get-Item)\b/g, "Fake$1").replace("exit 12", "throw 'bad-record'");
  expect(isolated).not.toMatch(/\b(?:Get|Set|New|Format|Initialize|Mount|Clear|Remove|Start|Test)-|\.exe|&/i);
  const harness = String.raw`
$ErrorActionPreference='Stop'
function FakeTest-Path { $true }
function FakeGet-Item { @{Length=123456} }
function FakeGet-ItemProperty { @{Config=($record | ConvertTo-Json -Compress)} }
function Plan-State { 'excluded' }
$record=@{host='D';letter='W';sizeGiB=80;auto=$false;part='{26517691-5540-4f41-859d-2cd0fe0d08a6}';volume='08a15bea-ee16-47a3-9258-930b8f4894ed';disk='26517691-5540-4f41-859d-2cd0fe0d08a6';id='\\?\Volume{08a15bea-ee16-47a3-9258-930b8f4894ed}\'}
$hosts=@(@{host='D';volume=$record.volume})
$vols=@([pscustomobject]@{UniqueId=$record.id;FileSystem='ReFS';DriveLetter=[char]0;SizeRemaining=70GB})
$letters=@('W')
function Inspect-Fixture {
` + isolated + String.raw`
  return $d.state
}
if ((Inspect-Fixture) -ne 'offline') { throw 'unlettered' }
$letters=@()
if ((Inspect-Fixture) -ne 'conflict') { throw 'occupied' }
$vols[0].DriveLetter='W'
if ((Inspect-Fixture) -ne 'mounted') { throw 'mounted' }
$record.part='corrupt'
try { Inspect-Fixture; throw 'accepted' } catch { if ($_.Exception.Message -ne 'bad-record') {throw} }
exit 0
`;
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(harness, "utf16le").toString("base64")], { windowsHide: true });
});

const volume = "08a15bea-ee16-47a3-9258-930b8f4894ed", disk = "26517691-5540-4f41-859d-2cd0fe0d08a6";
const create = { action: "create", host: "D", volume, letter: "R", sizeGiB: 100, auto: true } as const;
const drive = { host: "D", volume, letter: "R", sizeGiB: 100, disk, state: "mounted", auto: true, freeGiB: 98, fileBytes: 4096, volumeId: "fixture" } as const;
let store: Store, manager: InternalPluginManager;
let data: Omit<RefsDriveStatus, "suggestion">;
const request = (body: unknown) => refsDrive(manager, body);
async function enable() {
  await manager.change("refs-drive", { action: "enable" });
}
beforeEach(() => {
  store = new Store(":memory:");
  manager = new InternalPluginManager({ store, refresh: vi.fn(), changed: vi.fn(), subscribe: vi.fn() });
  data = { hosts: [{ host: "D", volume, freeGiB: 156, occupied: false }], letters: ["R", "W"], drive: null };
  vi.spyOn(windows, "inspectDisks").mockImplementation(async () => data);
  vi.spyOn(windows, "changeDisk").mockResolvedValue(undefined);
});
afterEach(async () => {
  await manager.stop();
  store.close();
  vi.restoreAllMocks();
});

it("requires activation, selects an anonymous capacity and rejects stale or injected requests before elevation", async () => {
  await expect(request(create)).rejects.toThrow(/停用/);
  expect(windows.inspectDisks).not.toHaveBeenCalled();
  await enable();
  await expect(request({ action: "inspect" })).resolves.toEqual({ ...data, suggestion: { index: 0, sizeGiB: 100 } });
  for (const bad of [{ path: "C:\\" }, { letter: "C" }, { volume: disk }, { sizeGiB: 49 }, { sizeGiB: 147 }, { host: "D:" }, { auto: 1 }, { sizeGiB: 50.1 }])
    await expect(request({ ...create, ...bad })).rejects.toThrow();
  data.hosts[0]!.occupied = true;
  await expect(request(create)).rejects.toThrow(/变化/);
  await expect(request({ action: "inspect" })).resolves.toMatchObject({ suggestion: null });
  expect(windows.changeDisk).not.toHaveBeenCalled();
});

it("serializes changes, reads back the new identity, refuses duplicates, and only remounts the recorded offline image", async () => {
  await enable();
  vi.mocked(windows.changeDisk).mockImplementationOnce(async () => { data.drive = drive; });
  const first = request(create);
  await expect(request(create)).rejects.toThrow(/正在处理/);
  await expect(first).resolves.toMatchObject({ drive });
  await expect(request(create)).rejects.toThrow(/变化/);
  await expect(request({ action: "mount", disk })).rejects.toThrow(/变化/);
  data.drive = { ...drive, state: "offline", freeGiB: null };
  await expect(request({ action: "mount", disk: volume })).rejects.toThrow(/变化/);
  vi.mocked(windows.changeDisk).mockImplementationOnce(async () => { data.drive = drive; });
  await expect(request({ action: "mount", disk })).resolves.toMatchObject({ drive });
  await expect(request({ action: "disable", disk })).rejects.toThrow(/未确认/);
  expect(windows.changeDisk).toHaveBeenCalledTimes(3);
});

it("upgrades only a mounted legacy registration, with a verified readback", async () => {
  await enable();
  const action = { action: "upgrade-startup", disk };
  for (const state of [{ auto: false }, { startupUpgrade: false }, { state: "offline" as const }]) {
    data.drive = { ...drive, startupUpgrade: true, ...state };
    await expect(request(action)).rejects.toThrow(/变化/);
  }
  data.drive = { ...drive, startupUpgrade: true };
  await expect(request({ ...action, disk: volume })).rejects.toThrow(/变化/);
  await expect(request({ ...action, args: "other" })).rejects.toThrow(/操作/);
  expect(windows.changeDisk).not.toHaveBeenCalled();
  await expect(request(action)).rejects.toThrow(/未确认开机挂载/);
  vi.mocked(windows.changeDisk).mockImplementationOnce(async () => { data.drive = { ...drive, startupUpgrade: false }; });
  await expect(request(action)).resolves.toMatchObject({ drive: { startupUpgrade: false, auto: true } });
});

it("protects only a registered included disk and checks the result after elevation", async () => {
  await enable();
  const action = { action: "protect", disk };
  for (const optimization of ["custom", "disabled", "unknown", "managed", "excluded"] as const) {
    data.drive = { ...drive, optimization };
    await expect(request(action)).rejects.toThrow(/变化/);
  }
  data.drive = { ...drive, state: "offline", optimization: "included" };
  await expect(request(action)).rejects.toThrow(/变化/);
  data.drive = { ...drive, optimization: "included" };
  await expect(request({ ...action, disk: volume })).rejects.toThrow(/变化/);
  await expect(request({ ...action, letter: "X" })).rejects.toThrow(/操作/);
  expect(windows.changeDisk).not.toHaveBeenCalled();
  await expect(request(action)).rejects.toThrow(/未确认虚拟盘已排除/);
  vi.mocked(windows.changeDisk).mockImplementationOnce(async () => { data.drive = { ...drive, optimization: "managed" }; });
  await expect(request(action)).resolves.toMatchObject({ drive: { optimization: "managed" } });
});

it("requires a matching mounted disk, live occupancy check and explicit target confirmation", async () => {
  await enable();
  const check = vi.fn(async () => {});
  const release = { action: "release", disk, letter: "R", confirmation: "R:" };
  const perform = (body: unknown) => refsDrive(manager, body, check);
  data.drive = drive;
  await expect(request(release)).rejects.toThrow(/占用/);
  for (const change of [{ letter: "D" }, { disk: volume }, { confirmation: "D:" }, { confirmation: "" }, { path: "injected" }])
    await expect(perform({ ...release, ...change })).rejects.toThrow();
  for (const state of ["missing", "conflict", "offline"] as const) {
    data.drive = { ...drive, state };
    await expect(perform(release)).rejects.toThrow(/变化/);
  }
  expect(check).not.toHaveBeenCalled();
  data.drive = drive;
  check.mockRejectedValueOnce(new Error("占用"));
  await expect(perform(release)).rejects.toThrow(/占用/);
  expect(check).toHaveBeenCalledWith("R", true, drive.volumeId);
  expect(windows.changeDisk).not.toHaveBeenCalled();
  await expect(perform(release)).rejects.toThrow(/释放/);
  vi.mocked(windows.changeDisk).mockImplementationOnce(async () => { data.drive = null; });
  await expect(perform(release)).resolves.toMatchObject({ drive: null });
});

it("retries only the remaining cleanup of a removed image with startup disabled", async () => {
  await enable();
  const cleanup = { action: "cleanup", disk };
  for (const state of ["mounted", "missing", "offline", "conflict"] as const) {
    data.drive = { ...drive, state, auto: false, fileBytes: null };
    await expect(request(cleanup)).rejects.toThrow(/变化/);
  }
  data.drive = { ...drive, state: "cleanup", auto: false };
  await expect(request(cleanup)).rejects.toThrow(/变化/);
  expect(windows.changeDisk).not.toHaveBeenCalled();
  data.drive.fileBytes = null;
  vi.mocked(windows.changeDisk).mockImplementationOnce(async () => { data.drive = null; });
  await expect(request(cleanup)).resolves.toMatchObject({ drive: null });
});

it("only grows the registered idle disk and verifies refreshed size, volume and startup state", async () => {
  await enable();
  data.drive = drive;
  const idle = vi.fn(async () => {});
  const grow = (sizeGiB: number, fromGiB = 100) => refsDrive(manager, { action: "expand", letter: "R", disk, sizeGiB, fromGiB }, idle);
  for (const n of [99, 100, 101.2, 147, 65537]) await expect(grow(n)).rejects.toThrow();
  await expect(grow(120, 90)).rejects.toThrow();
  idle.mockRejectedValueOnce(new Error("busy"));
  await expect(grow(120)).rejects.toThrow("busy");
  expect(windows.changeDisk).not.toHaveBeenCalled();
  await expect(grow(120)).rejects.toThrow(/未确认/);
  data.drive = { ...drive, expandingGiB: 120 };
  await expect(grow(121)).rejects.toThrow();
  await expect(refsDrive(manager, { action: "compact", letter: "R", disk }, idle)).resolves.toMatchObject({ drive: { expandingGiB: 120 } });
  vi.mocked(windows.changeDisk).mockImplementationOnce(async () => { data.drive = { ...drive, sizeGiB: 120 }; });
  await expect(grow(120)).resolves.toMatchObject({ drive: { ...drive, sizeGiB: 120 } });
  expect(idle).toHaveBeenCalledWith("R", false, drive.volumeId);
});

it("checks the mount and automatic startup state after compact and detach", async () => {
  await enable();
  data.drive = drive;
  const check = vi.fn(async () => {});
  const perform = (action: string) => refsDrive(manager, { action, letter: "R", disk }, check);
  await expect(perform("compact")).resolves.toMatchObject({ drive });
  expect(check).toHaveBeenCalledWith("R", false, drive.volumeId);
  vi.mocked(windows.changeDisk).mockImplementationOnce(async () => { data.drive = { ...drive, auto: false }; });
  await expect(perform("compact")).rejects.toThrow(/未确认/);
  await expect(perform("detach")).rejects.toThrow(/未确认/);
  vi.mocked(windows.changeDisk).mockImplementationOnce(async () => { data.drive = { ...drive, state: "offline", freeGiB: null, auto: false }; });
  await expect(perform("detach")).resolves.toMatchObject({ drive: { state: "offline", auto: false } });
});

it.skipIf(process.platform !== "win32")("attempts protection and startup independently after a verified creation", () => {
  const script = elevatedBody(windows.elevationCommand(create));
  const flow = script.slice(script.indexOf("    $c=Create-Drive $inputData"), script.indexOf("\n  } else {\n    $c=Read-Config"))
    .replace(/exit (\d+)/g, "throw '$1'");
  expect(flow).toContain("Protect-Drive $c");
  expect(flow.replaceAll("Set-Startup", "FixtureStartup")).not.toMatch(/\b(?:Get|Set|New|Format|Initialize|Mount|Clear|Remove|Start)-|\.exe|::|&/i);
  const harness = String.raw`
$ErrorActionPreference='Stop'
$PSModuleAutoLoadingPreference='None'
function Create-Drive { @{disk='owned'} }
function Read-Config { @{disk='owned'} }
function Attach-Drive($disk,$requireMounted) {
  if (!$requireMounted -or $case -eq 'swapped') { throw 'volume' }
  $script:events+='check '
}
function Protect-Drive { $script:events+='protect '; if ($case -eq 'failed') { throw 'plan' } }
function Set-Startup { $script:events+='startup '; if ($case -eq 'busy') { throw 'startup' } }
function Run-Fixture {
` + flow + String.raw`
}
foreach ($case in 'swapped','failed','busy','no-auto','ok') {
  $inputData=@{auto=($case -ne 'no-auto')}
  $events=''; $failure=''
  try { Run-Fixture } catch { $failure=$_.Exception.Message }
  $expected=if ($case -eq 'swapped') {''} elseif ($case -eq 'no-auto') {'check protect '} else {'check protect startup '}
  $errorText=if ($case -eq 'swapped') {'volume'} elseif ($case -eq 'failed') {'47'} elseif ($case -eq 'busy') {'startup'} else {''}
  if ($events -ne $expected -or $failure -ne $errorText) { throw "$case $events $failure" }
}
`;
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(harness, "utf16le").toString("base64")], { windowsHide: true });
});

it.skipIf(process.platform !== "win32")("upgrades only the recorded boot action and reconciles an interrupted registration in isolation", () => {
  const script = elevatedBody(windows.elevationCommand({ action: "upgrade-startup", disk }));
  const isolated = script.slice(script.indexOf("function Set-Startup"), script.indexOf("$mutex="))
    .replace(/\b((?:Get|Set|New|Register|Unregister)-ScheduledTask(?:Trigger|Action|SettingsSet)?)\b/g, "Fake$1")
    .replace(/exit (\d+)/g, "throw '$1'");
  expect(isolated).toContain("FakeSet-ScheduledTask");
  expect(isolated).not.toMatch(/\b(?:Get|Set|New|Register|Unregister|Remove|Start|Stop)-ScheduledTask|Set-ItemProperty|Invoke-|[&]/i);
  const harness = String.raw`
$ErrorActionPreference='Stop'
Import-Module Microsoft.PowerShell.Utility
$PSModuleAutoLoadingPreference='None'
$boot={ 'fixture' }
function Save-Config($record) { $script:saved=$record | ConvertTo-Json -Compress | ConvertFrom-Json }
function FakeGet-ScheduledTask { $script:task }
function FakeSet-ScheduledTask {
  param($TaskName,$TaskPath,$Action)
  if ($TaskName -ne 'AMO Studio ReFS' -or $TaskPath -ne '\') { throw 'wrong task' }
  $script:writes++
  if ($case -eq 'readback') { $script:task.Actions[0].Arguments='other' }
  if ($case -eq 'changedUser') { $script:task.Principal.UserId='other' }
  if ($case -eq 'changedTrigger') { $script:task.Triggers[0].Enabled=$false }
}
function FakeNew-ScheduledTaskAction { param($Execute,$Argument) @{Execute=$Execute;Arguments=$Argument} }
function FakeNew-ScheduledTaskTrigger { $trigger }
function FakeNew-ScheduledTaskSettingsSet {}
function FakeRegister-ScheduledTask {
  param($Action)
  $script:writes++
  $script:task=$original
  $script:task.Actions=@($Action)
}
function FakeUnregister-ScheduledTask { throw 'unexpected removal' }
` + isolated + String.raw`
foreach ($case in 'legacy','absent','resume','foreign','running','principal','trigger','disabled','readback','changedUser','changedTrigger','off') {
  $writes=0; $saved=$null
  $c=[pscustomobject]@{auto=$true;bootArgs='old';optimizationBefore='keep'}
  $trigger=@{Enabled=$true;CimClass=@{CimClassName='MSFT_TaskBootTrigger'}}
  $task=[pscustomobject]@{State='Ready';TaskName='AMO Studio ReFS';Principal=@{UserId='SYSTEM'};Triggers=@($trigger);Actions=@(@{Execute="$PSHOME\powershell.exe";Arguments='old'})}
  $original=$task
  switch ($case) {
    absent { $task=$null }
    resume { $task.Actions[0].Arguments=$updated }
    foreign { $task.Actions[0].Arguments='foreign' }
    running { $task.State='Running' }
    principal { $task.Principal.UserId='different' }
    trigger { $trigger.Enabled=$false }
    disabled { $task.State='Disabled' }
    off { $c.auto=$false }
  }
  $ok=$false
  try { Set-Startup $c $true $true; $ok=$true } catch { if ($_.Exception.Message -notin '21','26') { throw } }
  if ($ok -ne ($case -in 'legacy','absent','resume')) { throw "unexpected result $case" }
  if ($writes -ne [int]($case -in 'legacy','absent','readback','changedUser','changedTrigger')) { throw "unexpected write $case" }
  if ($ok) {
    if (!$saved.auto -or $saved.bootVersion -ne 2 -or $saved.bootArgs -eq 'old' -or $saved.optimizationBefore -ne 'keep') { throw 'registration' }
    $updated=$saved.bootArgs
  } elseif ($saved) { throw 'incorrect acknowledgement' }
}
`;
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "[Console]::InputEncoding=[Text.Encoding]::UTF8; . ([scriptblock]::Create([Console]::In.ReadToEnd()))"], { input: harness, windowsHide: true });
});

it.skipIf(process.platform !== "win32")("parses the actual Windows commands without invoking them and keeps formatting out of all recovery paths", { timeout: 30000 }, () => {
  const parse = (script: string) => {
    // Parse untrusted text from stdin as data only. Never pass the generated storage command to a shell.
    const parser = "[Console]::InputEncoding=[Text.Encoding]::UTF8;$errors=$null;[void][Management.Automation.Language.Parser]::ParseInput([Console]::In.ReadToEnd(),[ref]$null,[ref]$errors);if($errors){throw ($errors|ForEach-Object {$_.Extent.StartLineNumber.ToString()+' '+$_.Message}|Out-String)}";
    execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", parser], { input: script, windowsHide: true });
  };
  parse(windows.inspectScript);
  parse(windows.startupScript);
  expect(windows.startupScript).not.toMatch(/Initialize-Disk|Format-Volume|New-Partition|DiskPart|Register-ScheduledTask/i);
  for (const action of ["create", "mount", "protect", "upgrade-startup", "disable", "enable", "release", "detach", "compact", "expand", "cleanup"] as const) {
    const cmd = windows.elevationCommand(action === "create" ? create : action === "release" ? { action, disk, letter: "R", confirmation: "R:" } :
      action === "expand" ? { action, disk, letter: "R", sizeGiB: 120, fromGiB: 100 } : action === "detach" || action === "compact" ? { action, disk, letter: "R" } : { action, disk });
    if (action === "expand") expect(cmd).toContain("-Command . ([scriptblock]::Create");
    expect(cmd.length).toBeLessThan(32000);
    const body = elevatedBody(cmd);
    expect(body.includes("Set-ScheduledTask @defragTask ")).toBe(["create", "protect", "release", "cleanup"].includes(action));
    if (action === "protect") expect(body).toContain("Attach-Drive $c $true\n      Protect-Drive $c");
    if (action === "release" || action === "cleanup") expect(body).toContain("if ($c.optimizationBefore) { Restore-Plan $c }");
    parse(cmd);
    parse(body);
    if (action === "cleanup") {
      expect(body).toContain("$c.releasing -ne $c.disk");
      expect(body).not.toMatch(/DeleteImage|Dismount-DiskImage|CompactVirtualDisk/);
    }
    if (action === "release" || action === "detach" || action === "compact" || action === "expand") {
      const source = body.match(/Add-Type -TypeDefinition @'\n([\s\S]+?)\n'@/)![1]!;
      execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "$ErrorActionPreference='Stop'; Add-Type -TypeDefinition ([Console]::In.ReadToEnd())"], { input: source, windowsHide: true });
      expect(body.indexOf("::Lock($c.id)")).toBeLessThan(body.indexOf("Dismount-DiskImage"));
      expect(body.includes("::DeleteImage(")).toBe(action === "release");
      expect(body.includes("::Compact(")).toBe(action === "compact");
      expect(body.includes("Unregister-ScheduledTask")).toBe(action !== "compact" && action !== "expand");
      expect(body.includes("Resize-Partition")).toBe(action === "expand");
      expect(body).not.toMatch(/-Recurse|Remove-Item\s|Clear-Disk/);
    }
    if (action === "create") {
      expect(body).toContain("PartitionStyle -ne 'RAW'");
      expect(body).toContain("Format-Volume -Partition $p");
      expect(body).not.toMatch(/Clear-Disk|Format-Volume -DriveLetter|Initialize-Disk -Number/i);
    } else expect(body).not.toMatch(/Initialize-Disk|Format-Volume|New-Partition|DiskPart/i);
  }
});
