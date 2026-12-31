// Keep the task and its arguments inside the trusted Windows helper. Only a status leaves this boundary.
export const optimizationRead = String.raw`
$defragTask=@{TaskName='ScheduledDefrag';TaskPath='\Microsoft\Windows\Defrag\'}
function Read-Plan([switch]$AllowMissing) {
  try { $job=Get-ScheduledTask @defragTask -ErrorAction Stop }
  catch {
    # Only the scheduler's exact not-found result proves there is nothing to restore.
    if ($AllowMissing -and $_.FullyQualifiedErrorId -eq 'CmdletizationQuery_NotFound,Get-ScheduledTask' -and $_.CategoryInfo.Category -eq 'ObjectNotFound') { return }
    throw
  }
  if (!$job) { throw 'missing' }
  if ($job.Actions.Count -ne 1 -or $job.Actions[0].Execute -notin @('%windir%\system32\defrag.exe','%systemroot%\system32\defrag.exe',"$env:SystemRoot\System32\defrag.exe") -or
      $job.Actions[0].WorkingDirectory -or $job.Principal.UserId -notin @('SYSTEM','S-1-5-18','NT AUTHORITY\SYSTEM')) { return }
  return $job
}
# Recognize the all-volumes switch or an explicit exclusion list. Never reinterpret custom command lines.
function Exclude-Letter([string]$line,$letter) {
  if ($letter -cnotmatch '^[D-Z]$' -or $line -notmatch '\A(?<pre>(?:[-/][ho$] +)*)(?<mode>[-/][ce])(?<list>(?: +[A-Z]:)*)(?<post>(?: +[-/][ho$])*)\z') { return }
  $mode=$Matches.mode
  $list=$Matches.list
  $pre=$Matches.pre
  $post=$Matches.post
  if ($mode -match 'c$') {
    if ($list) { return }
    $mode=$mode.Substring(0,1)+'e'
  } elseif (!$list) { return }
  elseif (($letter+':') -in ($list -split ' +')) { return $line }
  return $pre+$mode+$list+' '+$letter+':'+$post
}
function Plan-State($c) {
  try {
    $job=Read-Plan
    if (!$job) { return 'custom' }
    if ($job.State -eq 'Disabled') { return 'disabled' }
    if ($job.State -notin @('Ready','Running','Queued')) { return 'unknown' }
    $line=$job.Actions[0].Arguments
    $target=Exclude-Letter $line $c.letter
    if (!$target) { return 'custom' }
    if ($target -cne $line) { return 'included' }
    if ($c.optimizationBefore -and (Exclude-Letter $c.optimizationBefore $c.letter) -ceq $line -and $c.optimizationBefore -cne $line) { return 'managed' }
    return 'excluded'
  } catch { return 'unknown' }
}
`;

export const optimizationWrite = String.raw`
function Write-Plan($old,$next,$expectedState,$progress) {
  $job=Read-Plan
  if (!$job -or $job.State -ne $expectedState -or $job.State -notin @('Ready','Disabled') -or $job.Actions[0].Arguments -cne $old) { throw 'changed' }
  $action=$job.Actions[0]
  $action.Arguments=$next
  # The scheduler may commit before its reply reaches us. Keep the snapshot until a read disproves the write.
  if ($progress) { $progress.attempted=$true }
  try { Set-ScheduledTask @defragTask -Action $action -ErrorAction Stop | Out-Null }
  finally {
    $check=Read-Plan
    if ($progress -and $check -and $check.Actions[0].Arguments -ceq $old) { $progress.attempted=$false }
  }
  if (!$check -or $check.Actions[0].Arguments -cne $next) { throw 'unconfirmed' }
}
function Protect-Drive($c) {
  if ((Plan-State $c) -ne 'included') { return }
  $job=Read-Plan
  if (!$job -or $job.State -ne 'Ready') { throw 'busy' }
  $line=$job.Actions[0].Arguments
  $next=Exclude-Letter $line $c.letter
  if (!$next -or $line -ceq $next) { return }
  # A crash after the task update must not orphan the exclusion. Restore requires an exact match.
  $c | Add-Member -NotePropertyName optimizationBefore -NotePropertyValue $line -Force
  $progress=@{attempted=$false}
  try {
    Save-Config $c
    Write-Plan $line $next 'Ready' $progress
  } catch {
    if (!$progress.attempted) {
      $c.PSObject.Properties.Remove('optimizationBefore')
      Save-Config $c
    }
    throw
  }
}
function Restore-Plan($c) {
  $before=$c.optimizationBefore
  if (!$before) { return }
  $owned=Exclude-Letter $before $c.letter
  if (!$owned -or $owned -ceq $before) { return }
  $job=Read-Plan -AllowMissing
  # An externally edited plan supersedes our snapshot. Never replay it onto a different plan.
  if ($job -and $job.Actions[0].Arguments -ceq $owned) { Write-Plan $owned $before $job.State }
}
`;
