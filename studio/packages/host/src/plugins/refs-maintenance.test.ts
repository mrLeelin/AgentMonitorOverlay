import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { removeTempDir } from "@amo-studio/testkit";
import { expect, it } from "vitest";
import { maintenanceScript } from "./refs-maintenance.js";

it.skipIf(process.platform !== "win32")("deletes only the original single-link disposable fixture by handle and refuses a substituted file", () => {
  const root = mkdtempSync(join(tmpdir(), "amo-refs-file-test-"));
  const original = join(root, "original.txt"), other = join(root, "other.txt");
  try {
    writeFileSync(original, "fixture");
    writeFileSync(other, "preserve");
    const source = maintenanceScript("release", "").match(/Add-Type -TypeDefinition @'\n([\s\S]+?)\n'@/)![1]!;
    const test = String.raw`
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition ([Console]::In.ReadToEnd())
$a=$env:AMO_FIXTURE_ORIGINAL
$b=$env:AMO_FIXTURE_OTHER
if ([IO.Path]::GetExtension($a) -ne '.txt' -or [IO.Path]::GetExtension($b) -ne '.txt') { throw 'fixture' }
$pin=[AmoVolume]::Pin($a)
try { $id=[AmoVolume]::Id($pin) } finally { $pin.Dispose() }
try { [AmoVolume]::DeleteImage($b,$id); throw 'mismatch' } catch { if ($_.Exception.Message -eq 'mismatch') { throw } }
[AmoVolume]::DeleteImage($a,$id)
exit 0
`;
    execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", test], {
      input: source, windowsHide: true, env: { ...process.env, AMO_FIXTURE_ORIGINAL: original, AMO_FIXTURE_OTHER: other },
    });
    expect(existsSync(original)).toBe(false);
    expect(readFileSync(other, "utf8")).toBe("preserve");
  } finally { removeTempDir(root); }
});

// Execute just the decision flow, without the native API, module autoloading, mutex, registry or disk commands.
function fixture(action: "compact" | "release" | "detach") {
  const script = maintenanceScript(action, "");
  const flow = script.slice(script.indexOf("  Check-Mounted\n  $folder"), script.indexOf("} catch { exit $step }"));
  expect(flow).toContain("Dismount-DiskImage");
  const isolated = flow
    .replace(/\[AmoVolume\]::(\w+)\([^\n;]*?\)(?=\s*(?:$|;|}|-ne))/gm, "(Fake-$1)")
    .replace(/\[IO\.(?:File|Directory)\]::Delete\([^)]+\)/g, "Fake-Cleanup")
    .replace("Add-Member", "FakeAdd-Member")
    .replaceAll('"$PSHOME\\powershell.exe"', "'fixture-task'")
    .replaceAll("[Environment]::NewLine", "''")
    .replaceAll("[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()", "$clock")
    .replaceAll("[IO.FileAttributes]::ReparsePoint", "1024")
    .replace(/\b(Get-ScheduledTask|Get-Item|Get-ChildItem|Unregister-ScheduledTask|Dismount-DiskImage|Remove-ItemProperty|Set-ItemProperty|Test-Path)\b/g, "Fake$1")
    .replace(/exit (\d+)/g, "throw '$1'");
  expect(isolated).not.toMatch(/\b(?:Get|Set|Remove|Test|Dismount|Unregister|Start|New|Add|Mount)-|::|[&]|\.exe\b|\bexit /i);
  return "function Run-" + action + " {\n" + isolated + "\n}";
}

it.skipIf(process.platform !== "win32")("simulates busy, swapped, cancelled, detached, compact and deletion failure paths without storage access", () => {
  const harness = String.raw`
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
Import-Module Microsoft.PowerShell.Utility
$PSModuleAutoLoadingPreference='None'
$c=@{host='fixture';letter='W';id='volume';bootArgs='args';auto=$true}
$inputData=@{confirmation='W:';expires=100}
$dir='fixture'
$path='fixture-image'
function Check-Mounted { if ($case -eq 'swap') {throw 'swap'} }
function Check-Detached { if ($case -eq 'attached') {throw 'attached'} }
function Check-Folder { if ($case -eq 'extra') {throw 'extra'} }
function FakeAdd-Member {}
function Fake-Pin { [IO.MemoryStream]::new() }
function Fake-Id { 'file-id' }
function Fake-Lock { if ($case -eq 'busy') {throw 'busy'}; [IO.MemoryStream]::new() }
function Fake-MessageBox { if ($case -eq 'cancel') {7} else {6} }
function FakeGet-ScheduledTask { if (!$disabled) { [pscustomobject]@{TaskName='AMO Studio ReFS';Actions=@(@{Execute='fixture-task';Arguments='args'});State='Ready'} } }
function FakeUnregister-ScheduledTask { $script:disabled=$true; $script:events+='task ' }
function FakeSet-ItemProperty { $script:events+='save ' }
function FakeTest-Path { param($LiteralPath) $LiteralPath -eq $dir }
function FakeGet-ChildItem { if ($case -eq 'extra') { [pscustomobject]@{Name='extra'} } }
function FakeDismount-DiskImage { if ($case -eq 'error') {throw 'error'}; $script:events+='detach ' }
function Fake-Compact { if ($case -eq 'no-space') {throw 'no-space'}; $script:events+='compact ' }
function Attach-Drive { $script:events+='mount ' }
function Fake-DeleteImage { if ($case -eq 'no-delete') {throw 'no-delete'}; $script:events+='delete ' }
function FakeRemove-ItemProperty { $script:events+='forget ' }
function Fake-Cleanup { $script:events+='cleanup ' }
` + [fixture("release"), fixture("compact"), fixture("detach")].join("\n") + String.raw`
foreach($case in 'swap','busy','cancel','expired','extra','error','attached','no-delete','no-space','detach','compact','release') {
  $clock=if ($case -eq 'expired') { 101 } else { 1 }
  $script:events=''; $script:disabled=$false; $c.bootArgs='args'; $success=$false
  $expected=''
  if ($case -eq 'attached') {$expected='detach '}
  if ($case -eq 'detach') {$expected='detach task save '}
  if ($case -eq 'no-delete') {$expected='detach task save save '}
  if ($case -eq 'no-space') {$expected='detach mount '}
  if ($case -eq 'compact') {$expected='detach compact mount '}
  if ($case -eq 'release') {$expected='detach task save save delete cleanup forget '}
  try {
    if ($case -in 'no-space','compact') { Run-compact }
    elseif ($case -eq 'detach') { Run-detach }
    else { Run-release }
    $success=$true
  } catch { if ($case -in 'detach','release','compact') { throw } }
  if ($events -ne $expected -or $success -ne ($case -in 'detach','release','compact')) { throw "$case [$events]" }
}
exit 0
`;
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "[Console]::InputEncoding=[Text.Encoding]::UTF8; & ([scriptblock]::Create([Console]::In.ReadToEnd()))"], { input: harness, windowsHide: true });
});
