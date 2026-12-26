import { fileHashCommand } from "../../verification/powershell-hash.js";

// Use a fixed recipe in the owning session, never a Host subprocess or a command supplied in an input sample.
export function importCommands(project: string, attemptId: string, receipt: string, changes: { path: string; after: string; generatedGuid?: string }[], permit = "", editorPid?: number) {
  const config = JSON.stringify({ project, attemptId, receipt, changes, editorPid });
  return String.raw`& {
  $ErrorActionPreference = 'Stop'
  ${fileHashCommand}
  ${permit}
  $run = ConvertFrom-Json -InputObject @'
${config}
'@
  $target = @('command','--project-path',$run.project)
  if ($run.editorPid) {
    $target += @('--pid',[string]$run.editorPid,'--non-interactive','--no-pager')
    $targetJson = $target + @('--json','--result-only')
    $target += @('--format','human')
    $tests = @(unity @target test status --detail summary --timeout 10)
    if (@($tests -match '^status: ').Count -ne 1 -or !($tests -match '^status: (no_tests|completed|cancelled|error)$')) {
      throw '无法确认测试空闲，未触发编译。'
    }
  }
  $watch = [System.Diagnostics.Stopwatch]::StartNew()
  $disconnected = $null
  do {
    ${permit && "Assert-AmoSlot"}
    $state = @(unity @target editor status --timeout 10)
    if ($LASTEXITCODE -eq 0) { break }
    if (!$disconnected) { $disconnected = [System.Diagnostics.Stopwatch]::StartNew() }
    if ($disconnected.Elapsed.TotalSeconds -ge 30) { throw '初次检查时编辑器连接未恢复。' }
    Start-Sleep -Milliseconds 500
  } while ($true)
  if ($state -notcontains ('projectPath: ' + $run.project) -or $state -notcontains 'playMode: stopped' -or
      @($state -match '^projectPath: ').Count -ne 1 -or @($state -match '^playMode: ').Count -ne 1 -or
      @($state -match '^compiling: ').Count -ne 1 -or $state -contains 'refreshing: true') {
    throw '未确认目标工程或编辑器状态。'
  }
  if ($run.editorPid -and ($state -contains 'domainReloadInProgress: true' -or @($state -match '^sceneDirty: ').Count -ne 1 -or
      $state -notcontains 'sceneDirty: false')) {
    throw '原工程正在重载或无法确认已保存，未触发编译。请保留现场，禁止代为保存或丢弃。'
  }
  foreach ($change in $run.changes) {
    $path = Join-Path $run.project $change.path
    if ((Get-AmoFileHash -LiteralPath $path) -ne $change.after) {
      if (!$change.generatedGuid -or !$change.path.EndsWith('.meta')) { throw '本次写入与声明不符。' }
      $meta = @(Get-Content -LiteralPath $path -Encoding UTF8)
      if ($meta[0] -cne 'fileFormatVersion: 2' -or $meta[1] -cne ('guid: ' + $change.generatedGuid)) { throw '新增元数据标识已变化。' }
    }
  }
  if (!$run.changes.Count -and ($state -contains 'compiling: true' -or $state -notcontains 'status: ready')) {
    throw '原工程正在编译或不可用，未启动新编译。'
  }
  ${permit && "Assert-AmoSlot compile"}
  $started = $state -contains 'compiling: true'
  $selector = @()
  if ($run.editorPid) {
    $compile = @(unity @targetJson script recompile --focus false --timeout 15)
    if ($LASTEXITCODE -ne 0) { throw '未确认编译请求，检查本次重载和错误，勿直接重试。' }
    $reply = ConvertFrom-Json -InputObject ($compile -join [Environment]::NewLine)
    if ($reply.status -eq 'up_to_date') { '当前脚本没有变更，本次未触发重新编译。'; return }
    $operation = $reply.operation
    if ($reply.status -notin @('compiling','resolving') -or !$operation -or $operation.id -notmatch '^[a-f0-9]{32}$' -or
        $operation.status.command -ne 'script recompile_status' -or $operation.status.args.id -cne $operation.id) {
      throw '未确认本次重载编号，请检查运行和错误，勿重复触发。'
    }
    $selector = @('--id', $operation.id)
  } elseif (!$started) {
    if ($state -notcontains 'status: ready' -or $state -notcontains 'compiling: false') { throw '编辑器尚未就绪。' }
    $compile = @(unity @target script recompile --focus false --timeout 15)
    if ($LASTEXITCODE -ne 0 -or $compile -notcontains 'status: compiling') {
      throw '未确认本次重载已开始，先核对状态，不重复触发。'
    }
  }
  $disconnected = $null
  do {
    Start-Sleep -Milliseconds 500
    $state = @(unity @target script recompile_status @selector --timeout 10)
    if ($LASTEXITCODE -ne 0) {
      if (!$disconnected) { $disconnected = [System.Diagnostics.Stopwatch]::StartNew() }
      if ($disconnected.Elapsed.TotalSeconds -ge 30) { throw '编辑器重载连接未恢复。' }
      continue
    }
    $disconnected = $null
    if ($run.editorPid -and ($state -cnotcontains ('id: ' + $operation.id) -or $state -contains 'status: superseded')) {
      throw '本次重载已被替代或编号不一致，不能使用其他编译的结果。'
    }
    if ($state -contains 'failed: true' -or $state -contains 'compilationFailed: true') { throw '本轮编译失败，禁止运行旧程序集。' }
    if ($state -contains 'status: up_to_date') { '当前脚本没有变更，本次未触发重新编译。'; return }
    if ($state -contains 'status: completed' -and $state -contains 'failed: false' -and $state -contains 'compilationFailed: false') {
      ${permit && "Assert-AmoSlot"}
      $record = @{compiled=$true; attemptId=$run.attemptId; compileMs=$watch.ElapsedMilliseconds} | ConvertTo-Json -Compress
      $file = [IO.File]::Open($run.receipt, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write)
      try {
        $bytes = [Text.Encoding]::UTF8.GetBytes($record)
        $file.Write($bytes, 0, $bytes.Length)
      } finally { $file.Dispose() }
      $record
      return
    }
  } while ($watch.Elapsed.TotalSeconds -lt 300)
  throw '未确认本次编译结束，保护当前现场。'
}`;
}
