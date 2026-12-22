// The project session must first verify the checkout, running instance and unsaved scene state.
// Host returns a recipe, never spawns a process. Only the fixture can capture the right frames and undo its changes.
export function playModeCommands(project: string, method: string, retestUntil?: number) {
  const config = JSON.stringify({ project, method, retestUntil });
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
  $start = @(unity @target test run --mode playmode --filter $run.method --async-tests true --timeout 15)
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
  if ($summary.failed -eq 1 -and $results.status -eq 'Failed') { '实测断言失败，请回报 failed 并保留证据。' }
  elseif ($summary.passed -eq 1 -and $results.status -eq 'Passed') { '用例通过，请核对取证后回报 passed。' }
  else { throw '没有得到明确的通过或失败结果。' }
}`;
  return {
    powershell,
    note: "仅限已核对版本、实例、未保存现场并支持 Pipeline 的工程。用单条 PowerShell 命令运行，截图、断言、清理由测试夹具负责。输出保留在工具记录，必要时另存证据。超时先查运行和弹窗，勿重复启动。结束后回报 result 并核对恢复情况。",
  };
}
