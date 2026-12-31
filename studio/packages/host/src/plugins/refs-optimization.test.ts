import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import { optimizationRead, optimizationWrite } from "./refs-optimization.js";

it.skipIf(process.platform !== "win32")("edits only an isolated plan, preserves user settings and never starts optimization", () => {
  const isolated = (optimizationRead + optimizationWrite)
    .replace(/\b(Get|Set)-ScheduledTask\b/g, "Fake$1-ScheduledTask");
  expect(isolated).not.toMatch(/\b(?:Get|Set|Start|Register|Unregister|Remove|Enable|Disable)-|[&]|::|Invoke-/i);
  const harness = String.raw`
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
Import-Module Microsoft.PowerShell.Utility
$PSModuleAutoLoadingPreference='None'
function FakeGet-ScheduledTask {
  [CmdletBinding()]
  param($TaskPath,$TaskName)
  if ($TaskPath -ne '\Microsoft\Windows\Defrag\' -or $TaskName -ne 'ScheduledDefrag') { throw 'path' }
  if ($absent) {
    $PSCmdlet.ThrowTerminatingError([Management.Automation.ErrorRecord]::new([Exception]::new('absent'),'CmdletizationQuery_NotFound',[Management.Automation.ErrorCategory]::ObjectNotFound,$null))
  }
  if ($missing) { throw 'missing' }
  @{State=$state;Principal=@{UserId=$user};Actions=@(@{Execute=$exe;Arguments=$script:line})}
}
function FakeSet-ScheduledTask {
  param($TaskPath,$TaskName,$Action)
  if ($TaskPath -ne '\Microsoft\Windows\Defrag\' -or $TaskName -ne 'ScheduledDefrag' -or !$script:saved) { throw 'target' }
  $script:writes++
  if ($loseRead) { $script:missing=$true }
  if (!$drop) { $script:line=$Action.Arguments }
  if ($lostReply) { throw 'lost reply' }
  if ($vanish) { $script:absent=$true }
}
function Save-Config($record) {
  $script:saved=$record | ConvertTo-Json -Compress | ConvertFrom-Json
  if ($race) { $script:line='-e S: -o' }
}
function Reset-Fixture([string]$initial) {
  $script:c=[pscustomobject]@{letter='W'}
  $script:line=$initial
  $script:exe='%windir%\system32\defrag.exe'
  $script:state='Ready'
  $script:user='SYSTEM'
  $script:missing=$false
  $script:absent=$false
  $script:loseRead=$false
  $script:lostReply=$false
  $script:vanish=$false
  $script:drop=$false
  $script:race=$false
  $script:writes=0
  $script:saved=$null
}
` + isolated + String.raw`
foreach ($pair in @(@('-c -h -o -$','-e W: -h -o -$'),@('/H /E X: R: /O','/H /E X: R: W: /O'),@('/C /O','/e W: /O'))) {
  Reset-Fixture $pair[0]
  if ((Plan-State $c) -ne 'included') { throw 'included' }
  Protect-Drive $c
  Protect-Drive $c
  if ($writes -ne 1 -or $line -cne $pair[1] -or $saved.optimizationBefore -cne $pair[0] -or (Plan-State $saved) -ne 'managed') { throw "protect $line" }
  Restore-Plan $saved
  Restore-Plan $saved
  if ($writes -ne 2 -or $line -cne $pair[0]) { throw 'restore' }
}
foreach ($case in 'manual','disabled','custom','missing','other','principal','invalid','empty','multiple','command') {
  Reset-Fixture '-c -h -o -$'
  $expected='custom'
  switch ($case) {
    manual { $line='-e Z: w: -o'; $expected='excluded' }
    disabled { $state='Disabled'; $expected='disabled' }
    custom { $line='C: D: /O' }
    missing { $missing=$true; $expected='unknown' }
    other { $exe='other.exe' }
    principal { $user='other' }
    invalid { $line='-c X: -o' }
    empty { $line='-e -o' }
    multiple { $line='-c -e X: -o' }
    command { $line='-c -o; other' }
  }
  if ((Plan-State $c) -ne $expected) { throw $case }
  Protect-Drive $c
  Restore-Plan $c
  if ($writes -or $saved) { throw "modified $case" }
}
Reset-Fixture '-c -o'
Protect-Drive $c
$line='-e W: Y: -o'
Restore-Plan $saved
if ($line -ne '-e W: Y: -o' -or $writes -ne 1 -or (Plan-State $saved) -ne 'excluded') { throw 'external edit' }
$line='-c -h -o'
Protect-Drive $c
if ($line -cne '-e W: -h -o' -or $saved.optimizationBefore -ne '-c -h -o') { throw 'repair' }
Reset-Fixture '-c -o'
$loseRead=$true
try { Protect-Drive $c; throw 'read unexpectedly succeeded' } catch { if ($_.Exception.Message -ne 'missing') { throw } }
if ($saved.optimizationBefore -ne '-c -o' -or $line -ne '-e W: -o') { throw 'lost snapshot' }
try { Restore-Plan $saved; throw 'read failure swallowed' } catch { if ($_.Exception.Message -ne 'missing') { throw } }
$missing=$false; $loseRead=$false
if ((Plan-State $saved) -ne 'managed') { throw 'lost ownership' }
$absent=$true
Restore-Plan $saved
if ($writes -ne 1) { throw 'recreated missing plan' }
$absent=$false
Restore-Plan $saved
if ($writes -ne 2 -or $line -ne '-c -o') { throw 'retry after failed read' }
Reset-Fixture '-e R: -o'
$lostReply=$true
try { Protect-Drive $c; throw 'expected failure' } catch { if ($_.Exception.Message -ne 'lost reply') { throw } }
if ((Plan-State $saved) -ne 'managed' -or $line -ne '-e R: W: -o') { throw 'untracked write' }
$lostReply=$false; $vanish=$true
try { Restore-Plan $saved; throw 'expected missing task' } catch { if ($_.CategoryInfo.Category -ne 'ObjectNotFound') { throw } }
Restore-Plan $saved
if ($writes -ne 2 -or $line -ne '-e R: -o') { throw 'replayed restore' }
foreach ($case in 'race','busy','dropped','refused') {
  Reset-Fixture '-c -o'
  $race=$case -eq 'race'
  $drop=$case -in 'dropped','refused'
  $lostReply=$case -eq 'refused'
  if ($case -eq 'busy') { $state='Running' }
  $failed=$false
  try { Protect-Drive $c } catch { $failed=$true }
  if (!$failed -or $saved.optimizationBefore -or ($race -and $line -ne '-e S: -o') -or (!$drop -and $writes)) { throw $case }
}
`;
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "[Console]::InputEncoding=[Text.Encoding]::UTF8; . ([scriptblock]::Create([Console]::In.ReadToEnd()))"], { input: harness, windowsHide: true });
});
