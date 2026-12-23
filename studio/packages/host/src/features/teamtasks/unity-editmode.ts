// The project session must first verify the checkout, running instance and unsaved scene state.
// Host returns a recipe, never spawns a process. The fixture must isolate data before exercising production code.
export function editModeCommands(project: string, method: string, retestUntil?: number, runId?: string) {
  const config = JSON.stringify({ project, method, retestUntil, runId });
  // The single-quoted here-string holds one JSON line. Project paths are never interpolated as PowerShell code.
  const powershell = String.raw`& {
  $ErrorActionPreference = 'Stop'
  $run = ConvertFrom-Json -InputObject @'
${config}
'@
  $target = @('command','--project-path',$run.project)
  function Confirm-AmoTestEditor {
    $wait = [System.Diagnostics.Stopwatch]::StartNew()
    do {
      $ready = @(unity @target editor status --timeout 10)
      $path = [string]($ready -match '^projectPath: ' | Select-Object -First 1)
      if ($LASTEXITCODE -ne 0 -or ($path -replace '^projectPath: ', '').Trim() -ne $run.project -or $ready -notcontains 'playMode: stopped') { break }
      if ($ready -contains 'status: ready' -and $ready -contains 'compiling: false') { return }
      if ($ready -notcontains 'compiling: true') { break }
      if ($run.retestUntil -and [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -ge $run.retestUntil) { break }
      Start-Sleep -Milliseconds 1500
    } while ($wait.Elapsed.TotalSeconds -lt 300)
    $ready
    throw '未确认指定工程已就绪并停止运行，请先核对现有实例和现场。'
  }
  Confirm-AmoTestEditor
  if ($run.retestUntil -and [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -ge $run.retestUntil) { throw '复测窗口已过，恢复并交还后再排队。' }
  $start = @(unity @target test run --mode editmode --filter $run.method --async-tests true --timeout 15)
  $start
  if ($LASTEXITCODE -ne 0) { throw '启动未确认，可能仍在执行。请检查本次运行和弹窗，勿直接重试。' }
  $observed = $start -contains 'status: running' -or $start -contains 'status: completed'
  $watch = [System.Diagnostics.Stopwatch]::StartNew()
  do {
    $state = @(unity @target test status --detail summary --timeout 10)
    if ($LASTEXITCODE -ne 0) { $state; throw '读取中断，先核对本次测试状态。' }
    if ($state -contains 'status: completed') { break }
    if ($state -notcontains 'status: running') { $state; throw '测试状态不明，请检查现场。' }
    $observed = $true
    Start-Sleep -Milliseconds 1500
  } while ($watch.Elapsed.TotalSeconds -lt 300)
  if ($state -notcontains 'status: completed') { throw '等待结果超时。请检查运行和弹窗，勿强制终止或重复启动。' }
  $details = @(unity @target test status --timeout 10)
  $details
  if ($LASTEXITCODE -ne 0 -or !$observed -or $details -notcontains 'status: completed') { throw '缺少本次运行的完整证据，请核对最新结果。' }
  Confirm-AmoTestEditor
  $summary = ConvertFrom-Json -InputObject ([string]($details -match '^summary: ' | Select-Object -First 1) -replace '^summary: ', '')
  $results = ConvertFrom-Json -InputObject ([string]($details -match '^results: ' | Select-Object -First 1) -replace '^results: ', '')
  if ($summary.total -ne 1 -or @($results).Count -ne 1 -or $results.fullName -cne $run.method) { throw '用例数量或名称不匹配，请核对本次实测。' }
  if ($summary.failed -eq 1 -and $results.status -eq 'Failed') { 'EditMode 测试失败，请回报 failed 并保留证据。' }
  elseif ($summary.passed -eq 1 -and $results.status -eq 'Passed') {
    if ($run.runId) { @{runId=$run.runId; testMethod=$results.fullName; outcome='passed'; action='result'} | ConvertTo-Json -Compress }
    'EditMode 用例通过，仅覆盖测试断言。请核对证据后回报 passed。'
  }
  else { throw '没有得到明确的通过或失败结果。' }
}`;
  return {
    mode: "EditMode", powershell, runId,
    note: "仅用于已核对版本、实例和现场的现有编辑器。先确认用例不切换 PlayMode，不启动游戏、不登录、不连真实服务。只给夹具内的临时实例注入数据，不写正式资源或真实存档。动态 UI 用两组不同输入驱动正式绑定入口，断言最终显示变化。超时或不支持时先核对状态，不自动改用真实运行。回报 result 并注明未覆盖的运行时行为。",
  };
}
