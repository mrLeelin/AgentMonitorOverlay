import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import type { RefsDriveRequest } from "@amo-studio/protocol";
import { HostError } from "../core/shared.js";
import { cleanupScript, maintenanceScript } from "./refs-maintenance.js";
import { optimizationRead, optimizationWrite } from "./refs-optimization.js";

const run = promisify(execFile);
const powershell = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const args = ["-NoLogo", "-NoProfile", "-NonInteractive"];
const encode = (s: string) => Buffer.from(s, "utf16le").toString("base64");
type Change = Exclude<RefsDriveRequest, { action: "inspect" }>;

// The startup task contains only this fixed, mount-only code. It never executes a file on the data volume.
const common = String.raw`
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$env:PSModulePath="$PSHOME\Modules"
$key='HKLM:\SOFTWARE\AMOStudioReFS'
function Read-Config {
  if (Test-Path -LiteralPath $key) {
    $raw=(Get-ItemProperty -LiteralPath $key).Config
    if ($null -eq $raw) { return }
    $c=$raw | ConvertFrom-Json
    if ($c.host -cnotmatch '^[A-Z]$' -or $c.letter -cnotmatch '^[D-Z]$' -or $c.auto -isnot [bool] -or
      $c.id -notmatch '^\\\\\?\\Volume\{[0-9a-f-]{36}\}\\$') { throw 'config' }
    foreach ($id in @($c.disk,$c.volume,$c.part,$c.id.Split('{}'.ToCharArray())[1])) {
      if (!$id -or [guid]$id -eq [guid]::Empty) { throw 'config' }
    }
    return $c
  }
}
function Volume-Id($v) { ([guid]($v.UniqueId.Split('{}'.ToCharArray())[1])).ToString() }
function Check-Host($c) {
  $v=Get-Volume -DriveLetter $c.host
  if ($v.DriveType -ne 'Fixed' -or $v.FileSystem -ne 'NTFS' -or (Volume-Id $v) -ne $c.volume) { throw 'host' }
  return $v
}
`;

export const inspectScript = common + optimizationRead + String.raw`
[Console]::OutputEncoding=[Text.Encoding]::UTF8
if ([Environment]::OSVersion.Version.Build -lt 22621 -or !(Get-Command Format-Volume).Parameters.ContainsKey('DevDrive')) { exit 11 }
$vols=Get-Volume
$hosts=@(foreach ($v in $vols) {
  if ($v.DriveLetter -and $v.DriveType -eq 'Fixed' -and $v.FileSystem -eq 'NTFS') {
    @{host=[string]$v.DriveLetter; volume=Volume-Id $v; freeGiB=[math]::Floor($v.SizeRemaining/1GB); occupied=(Test-Path -LiteralPath "$($v.DriveLetter):\AMO-ReFS")}
  }
})
$used=(Get-PSDrive -PSProvider FileSystem).Name
$letters=@('RDEFGHIJKLMNOPQSTUVWXYZ'.ToCharArray() | ForEach-Object { if ([string]$_ -notin $used -and $_ -notin $vols.DriveLetter) { [string]$_ } })
try { $c=Read-Config } catch { exit 12 }
$d=$null
if ($c) {
  $state='missing'
  $free=$null
  $bytes=$null
  $present=$hosts | Where-Object { $_.volume -eq $c.volume -and $_.host -eq $c.host }
  if ($present -and (Test-Path -LiteralPath "$($c.host):\AMO-ReFS\Worktrees.vhdx" -PathType Leaf)) {
    $bytes=(Get-Item -LiteralPath "$($c.host):\AMO-ReFS\Worktrees.vhdx" -Force).Length
    $v=$vols | Where-Object UniqueId -eq $c.id
    if ($v -and $v.FileSystem -eq 'ReFS' -and $v.DriveLetter -eq $c.letter) { $state='mounted'; $free=[math]::Floor($v.SizeRemaining/1GB) }
    elseif ($c.letter -in $letters -and (!$v -or ($v.FileSystem -eq 'ReFS' -and (!$v.DriveLetter -or $v.DriveLetter -eq [char]0)))) { $state='offline' }
    else { $state='conflict' }
  } elseif ($present -and !$c.auto -and $c.releasing -eq $c.disk) { $state='cleanup' }
  $d=@{host=$c.host;volume=$c.volume;letter=$c.letter;disk=$c.disk;sizeGiB=$c.sizeGiB;auto=$c.auto;state=$state;freeGiB=$free;fileBytes=$bytes;volumeId=$c.id}
  if ($c.expandingGiB) { $d.expandingGiB=$c.expandingGiB }
  if ($state -eq 'mounted') { $d.optimization=Plan-State $c }
  if ($c.auto) { $d.startupUpgrade=($c.bootVersion -ne 2) }
}
@{hosts=$hosts;letters=$letters;drive=$d} | ConvertTo-Json -Depth 4 -Compress
`;

const mount = String.raw`
function Image-Disk($path) {
  $image=Get-DiskImage -ImagePath $path
  if (!$image.Attached -or $image.ImagePath -ne $path -or $image.CimInstanceProperties['StorageType'].Value -ne 3 -or $null -eq $image.Number) { throw 'image' }
  $d=Get-Disk -Number $image.Number
  if (@($d).Count -ne 1 -or !$d.Path -or $d.Number -ne $image.Number -or $d.CimInstanceProperties['BusType'].Value -ne 15 -or $d.IsBoot -or $d.IsSystem -or $d.IsReadOnly -or $d.IsOffline) { throw 'disk' }
  return $d
}
function Check-Storage($file) {
    if ((Get-Item -LiteralPath $file -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'link' }
    $acl=Get-Acl -LiteralPath $file
    if ($acl -is [Security.AccessControl.DirectorySecurity] -and !$acl.AreAccessRulesProtected) { throw 'inheritance' }
    if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin @('S-1-5-32-544','S-1-5-18')) { throw 'owner' }
    foreach ($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
      if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin @('S-1-5-32-544','S-1-5-18') -and ($rule.FileSystemRights -band 0x500d0156)) { throw 'acl' }
    }
}
`;
const attach = String.raw`
function Attach-Drive($c,$requireMounted=$false) {
  $null=Check-Host $c
  $dir="$($c.host):\AMO-ReFS"
  $path="$dir\Worktrees.vhdx"
  Check-Storage $dir
  Check-Storage $path
  if (!(Get-DiskImage -ImagePath $path).Attached) {
    if ($requireMounted) { throw 'offline' }
    if (Get-PSDrive -Name $c.letter -ErrorAction SilentlyContinue) { throw 'letter' }
    Mount-DiskImage -ImagePath $path -NoDriveLetter | Out-Null
  }
  $d=Image-Disk $path
  if ([guid]$d.Guid -ne [guid]$c.disk) { throw 'identity' }
  $p=Get-Partition -Disk $d | Where-Object { $_.Guid -eq $c.part }
  if (@($p).Count -ne 1) { throw 'partition' }
  $v=Get-Volume -Partition $p
  if ($v.UniqueId -ne $c.id -or $v.FileSystem -ne 'ReFS') { throw 'volume' }
  if (!$p.DriveLetter -or $p.DriveLetter -eq [char]0) {
    if ($requireMounted) { throw 'unassigned' }
    Set-Partition -InputObject $p -NewDriveLetter $c.letter
  }
  elseif ($p.DriveLetter -ne $c.letter) { throw 'letter' }
  if ((Get-Volume -DriveLetter $c.letter).UniqueId -ne $c.id) { throw 'assignment' }
}
`;
export const startupScript = "param([switch]$Setup)\n" + common + mount + optimizationRead + attach + String.raw`
if ($Setup) { return }
$c=Read-Config
if ($c -and $c.auto) {
  Attach-Drive $c
  if ((Plan-State $c) -in @('included','unknown','custom')) { Write-Warning 'Check ScheduledDefrag in AMO Studio ReFS settings.' }
}
`;

const create = String.raw`
function Create-Drive($c) {
  $v=Check-Host $c
  $dir="$($c.host):\AMO-ReFS"
  $path="$dir\Worktrees.vhdx"
  if ((Read-Config) -or (Test-Path -LiteralPath $dir) -or $v.SizeRemaining -lt (($c.sizeGiB+10)*1GB) -or (Get-PSDrive -Name $c.letter -ErrorAction SilentlyContinue)) { exit 21 }
  if (!(Test-Path -LiteralPath $key)) { New-Item -Path $key | Out-Null }
  # No inherited grants from the host root. Users may inspect the folder, never replace the image or the DiskPart input.
  $acl=New-Object Security.AccessControl.DirectorySecurity
  $acl.SetSecurityDescriptorSddlForm('O:BAG:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;;0x1200a9;;;BU)')
  $stage="$dir-pending-$([guid]::NewGuid())"
  $null=[IO.Directory]::CreateDirectory($stage,$acl)
  Check-Storage $stage
  [IO.Directory]::Move($stage,$dir)
  $script:owned=$true
  Check-Storage $dir
  $script:step=22
  # DiskPart gets exactly one create command. No select, attach, initialize, clean or format by disk number.
  $script="$dir\create.txt"
  $stream=[IO.File]::Open($script,'CreateNew','Write','None')
  try {
    $bytes=[Text.Encoding]::ASCII.GetBytes(('create vdisk file="{0}" maximum={1} type=expandable' -f $path,($c.sizeGiB*1024))+[Environment]::NewLine)
    $stream.Write($bytes,0,$bytes.Length)
  } finally { $stream.Dispose() }
  & ([IO.Path]::Combine([Environment]::SystemDirectory,'diskpart.exe')) /s $script | Out-Null
  if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $path -PathType Leaf)) { throw 'create' }
  $owner=Get-Acl -LiteralPath $path
  $owner.SetOwner([Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))
  Set-Acl -LiteralPath $path -AclObject $owner
  $script:step=23
  Check-Storage $path
  if ((Get-DiskImage -ImagePath $path).Attached) { throw 'attached' }
  Mount-DiskImage -ImagePath $path -NoDriveLetter | Out-Null
  $script:attached=$true
  $d=Image-Disk $path
  if ($d.PartitionStyle -ne 'RAW' -or $d.NumberOfPartitions -ne 0 -or $d.Size -ne ($c.sizeGiB*1GB)) { throw 'raw' }
  Initialize-Disk -InputObject $d -PartitionStyle GPT -Confirm:$false
  $g=Image-Disk $path
  if ($g.Path -ne $d.Path -or $g.PartitionStyle -ne 'GPT' -or !$g.Guid) { throw 'gpt' }
  $p=New-Partition -InputObject $g -UseMaximumSize
  $check=Image-Disk $path
  if ($check.Guid -ne $g.Guid -or !$p.Guid -or $p.DiskNumber -ne $check.Number -or ($p.DriveLetter -and $p.DriveLetter -ne [char]0) -or
    $p.Guid -notin (Get-Partition -Disk $check).Guid) { throw 'partition' }
  $script:step=24
  $formatted=Format-Volume -Partition $p -FileSystem ReFS -DevDrive -NewFileSystemLabel 'AMO Worktrees' -Confirm:$false
  $vol=Get-Volume -Partition $p
  if ($vol.FileSystem -ne 'ReFS' -or !$vol.UniqueId -or $vol.UniqueId -ne $formatted.UniqueId) { throw 'volume' }
  $script:step=25
  $record=@{host=$c.host;volume=$c.volume;letter=$c.letter;sizeGiB=$c.sizeGiB;disk=([guid]$g.Guid).ToString();part=$p.Guid;id=$vol.UniqueId;auto=$false;bootArgs=''}
  Save-Config $record
  $script:owned=$false
  $script:step=27
  Attach-Drive $record
  return $record
}
function Preserve-Failure($c) {
  $null=Check-Host $c
  if (Read-Config) { return }
  $dir="$($c.host):\AMO-ReFS"
  Check-Storage $dir
  if ($script:attached) {
    $path="$dir\Worktrees.vhdx"
    Check-Storage $path
    $null=Image-Disk $path
    Dismount-DiskImage -ImagePath $path | Out-Null
  }
  [IO.Directory]::Move($dir,"$dir-failed-$([guid]::NewGuid())")
}
`;

const control = String.raw`
function Save-Config($record) { Set-ItemProperty -LiteralPath $key -Name Config -Value ($record | ConvertTo-Json -Compress) }
function Set-Startup($c,$wanted,$upgrade=$false) {
  function Assert-Startup($task) {
    if (!$task -or $task.State -ne 'Ready' -or $task.Principal.UserId -notin @('SYSTEM','S-1-5-18','NT AUTHORITY\SYSTEM') -or
        $task.Actions.Count -ne 1 -or $task.Actions[0].Execute -ne $exe -or $task.Actions[0].WorkingDirectory -or
        $task.Triggers.Count -ne 1 -or !$task.Triggers[0].Enabled -or $task.Triggers[0].CimClass.CimClassName -ne 'MSFT_TaskBootTrigger') { exit 26 }
  }
  $name='AMO Studio ReFS'
  $exe="$PSHOME\powershell.exe"
  $cmd='-NoLogo -NoProfile -NonInteractive -EncodedCommand '+[Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($boot.ToString()))
  $existing=Get-ScheduledTask -TaskPath '\' -ErrorAction Stop | Where-Object TaskName -eq $name
  $expected=if ($c.bootArgs) { $c.bootArgs } else { $cmd }
  if ($upgrade -and (!$c.auto -or !$c.bootArgs -or $c.bootVersion -eq 2)) { exit 21 }
  if ($existing -and ($existing.Actions.Count -ne 1 -or $existing.Actions[0].Execute -ne $exe -or
      ($existing.Actions[0].Arguments -cne $expected -and !($upgrade -and $existing.Actions[0].Arguments -ceq $cmd)))) { exit 26 }
  if ($wanted -and $existing) {
    Assert-Startup $existing
    if ($existing.Actions[0].Arguments -cne $cmd) {
      if (!$upgrade) { exit 26 }
      $action=$existing.Actions[0]
      $action.Arguments=$cmd
      Set-ScheduledTask -TaskName $name -TaskPath '\' -Action $action -ErrorAction Stop | Out-Null
    }
  }
  if ($wanted -and !$existing) {
    $a=New-ScheduledTaskAction -Execute $exe -Argument $cmd
    $t=New-ScheduledTaskTrigger -AtStartup
    $s=New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
    Register-ScheduledTask -TaskName $name -TaskPath '\' -Action $a -Trigger $t -User 'SYSTEM' -RunLevel Highest -Settings $s | Out-Null
  } elseif (!$wanted -and $existing) {
    Unregister-ScheduledTask -InputObject $existing -Confirm:$false
  }
  if ($wanted) {
    $registered=Get-ScheduledTask -TaskName $name -TaskPath '\' -ErrorAction Stop
    Assert-Startup $registered
    if ($registered.Actions[0].Arguments -cne $cmd) { exit 26 }
    if ($c -is [hashtable]) { $c.bootVersion=2 } else { $c | Add-Member -NotePropertyName bootVersion -NotePropertyValue 2 -Force }
  }
  $c.auto=$wanted
  $c.bootArgs=if ($wanted) { $cmd } else { '' }
  Save-Config $c
}
$mutex=[Threading.Mutex]::new($false,'Global\AmoStudioRefsDrive')
if (!$mutex.WaitOne(0)) { exit 21 }
try {
  $script:step=21
  if ($inputData.action -eq 'create') {
    $c=Create-Drive $inputData
    $recordedDisk=$c.disk
    $step=47
    $c=Read-Config
    if (!$c -or $c.disk -ne $recordedDisk) { throw 'changed' }
    Attach-Drive $c $true
    # Startup registration and protection are independent once the volume is mounted.
    $protectionFailed=$false
    try { Protect-Drive $c } catch { $protectionFailed=$true }
    $step=26
    if ($inputData.auto) { Set-Startup $c $true }
    if ($protectionFailed) { exit 47 }
  } else {
    $c=Read-Config
    if (!$c -or $c.disk -ne $inputData.disk -or ($inputData.action -eq 'enable' -and $c.auto) -or ($inputData.action -eq 'disable' -and !$c.auto)) { exit 21 }
    if ($inputData.action -eq 'upgrade-startup') {
      $step=27
      Attach-Drive $c $true
      $step=26
      Set-Startup $c $true $true
    } elseif ($inputData.action -eq 'protect') {
      $step=47
      Attach-Drive $c $true
      Protect-Drive $c
    } elseif ($inputData.action -eq 'mount') {
      $step=27
      Attach-Drive $c
      if ($c.releasing) { $c.PSObject.Properties.Remove('releasing'); Save-Config $c }
    } else {
      $step=26
      Set-Startup $c ($inputData.action -eq 'enable')
    }
  }
} catch {
  if ($script:owned) {
    try { Preserve-Failure $inputData } catch { exit 28 }
    exit ($step+100)
  }
  exit $step
}
finally { $mutex.ReleaseMutex(); $mutex.Dispose() }
exit 0
`;

const errors: Record<number, string> = {
  11: "需要支持开发驱动器的 Windows 11 和 Storage 模块。",
  12: "虚拟磁盘登记损坏或无法读取，请核对 AMOStudioReFS 登记和原卷标识。不会重新格式化。",
  20: "已取消 Windows 管理员授权，未执行操作。",
  21: "磁盘或目录已变化，或另一个操作正在进行。请刷新后重试。",
  22: "未能创建动态 VHDX，请检查目录权限、压缩与可用空间。",
  23: "无法确认新建虚拟磁盘或其分区的身份，已停止。请在磁盘管理中核对。",
  24: "开发驱动器格式化或验证失败。请检查 Windows 开发驱动器策略及磁盘管理。",
  25: "无法保存虚拟磁盘登记，请检查注册表写入权限。",
  26: "开机挂载设置未确认，请刷新并检查 Windows 任务计划程序中的 AMO Studio ReFS。磁盘会保留。",
  27: "无法挂载。请核对原始文件、盘符和卷标识，AMO 不会重新格式化。",
  28: "创建失败，原位置已保留。请在磁盘管理中核对 AMO-ReFS 目录和挂载状态，再手动处理。",
  30: "原始映像、磁盘或分区身份无法核实，操作已停止。",
  31: "虚拟盘仍在使用，或无法独占该卷。请关闭相关程序、终端和 Unity 后重试。",
  32: "无法安全卸载，请刷新后核对盘符和开机挂载设置。",
  33: "Windows 未完成压缩，已重新挂载原盘。请检查宿主盘空间和虚拟磁盘服务。",
  34: "回收后未能重新挂载，请核对盘符并点「立即挂载」。",
  35: "已取消彻底释放，磁盘保持原状。",
  36: "盘内仍有工作树、Git 基准、Unity 验收工程或其他文件。请核对工作树和验收存储，永久保留的目录会阻止释放磁盘。",
  37: "未能删除虚拟盘，文件已保留。请刷新并检查挂载和开机设置。",
  38: "释放后的清理尚未完成，请核对 AMO-ReFS 目录和 Windows 自动优化计划，再重试清理。",
  47: "未能确认自动优化排除设置。虚拟盘已保留，请刷新并在 Windows 自动优化结束后重试。",
  39: "开机任务与登记不符或无法关闭。文件已保留，请刷新盘符并检查任务计划程序。",
  41: "容量或剩余空间已变化，请刷新，并为存放虚拟盘的磁盘保留 10 GiB。",
  42: "虚拟盘文件未确认扩容。请检查剩余空间，刷新后重试扩容。",
  43: "扩容期间未能重新挂载，请核对原盘符，点「立即挂载」后继续扩容。",
  44: "ReFS 分区尚未确认扩展完成。请关闭使用此盘的程序，刷新后继续扩容。",
  46: "虚拟盘文件已扩大，请为原盘留出至少 1 GiB 空间后继续扩容。",
  45: "扩容结果尚未登记，请刷新后继续扩容。",
  40: "删除确认已过期，未删除虚拟盘。请刷新状态后重试。",
};

async function execute(command: string[], timeout: number) {
  if (process.platform !== "win32") throw new HostError("bad_request", "ReFS 虚拟磁盘仅支持 Windows。");
  try {
    return (await run(powershell, [...args, ...command], { windowsHide: true, timeout, maxBuffer: 128 * 1024 })).stdout;
  } catch (error) {
    const e = error as { code?: number; killed?: boolean };
    if (typeof e.code === "number" && e.code >= 121 && e.code <= 125)
      throw new HostError("runtime_error", errors[e.code - 100] + " 本次文件已保存在原盘的 AMO-ReFS-failed- 目录中，可刷新后重试。");
    throw new HostError("runtime_error", e.killed ? "等待 Windows 超时，操作可能仍在进行。请稍后刷新，勿重复操作。" :
      errors[e.code ?? 0] ?? "Windows 存储操作失败，请检查权限、存储服务及磁盘管理。");
  }
}

export async function inspectDisks(): Promise<unknown> {
  const json = await execute(["-Command", inspectScript], 30000);
  try { return JSON.parse(json); } catch { return null; }
}

// Keep the elevation boundary independent of writable temp files, working directories and shell quoting.
export function elevationCommand(input: Change) {
  const payload = encode(JSON.stringify(input.action === "release" ? { ...input, expires: Date.now() + 150000 } : input));
  const data = "$inputData=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('" + payload + "')) | ConvertFrom-Json\n";
  const script = input.action === "cleanup" ? common + mount + optimizationRead + optimizationWrite + data + cleanupScript : input.action !== "create" && "letter" in input
    ? common + mount + (input.action === "release" ? optimizationRead + optimizationWrite : "") + data + maintenanceScript(input.action, attach)
    : "$boot={\n" + startupScript + "\n}\n. $boot -Setup\n" + data + (input.action === "create" ? create : "") +
      (input.action === "create" || input.action === "protect" ? optimizationWrite : "") + control;
  // Use UTF-8 for long commands, still entirely in memory.
  const encoded = encode(script);
  if (input.action === "expand" || encoded.length > 31000) {
    const bytes = Buffer.from(script, "utf8").toString("base64");
    if (bytes.length > 29000) throw new HostError("runtime_error", "磁盘操作超出 Windows 命令长度限制。");
    return elevationLauncher("-Command . ([scriptblock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" + bytes + "'))))");
  }
  return elevationLauncher("-EncodedCommand " + encoded);
}

function elevationLauncher(command: string) {
  return "try { $s=[Diagnostics.ProcessStartInfo]::new([IO.Path]::Combine($PSHOME,'powershell.exe')); " +
    "$s.WorkingDirectory=$PSHOME; $s.UseShellExecute=$true; $s.Verb='runas'; $s.WindowStyle='Hidden'; " +
    "$s.Arguments='-NoLogo -NoProfile -NonInteractive " + command.replaceAll("'", "''") +
    "'; $p=[Diagnostics.Process]::Start($s); $p.WaitForExit(); exit $p.ExitCode } " +
    "catch { if ($_.Exception.GetBaseException().NativeErrorCode -eq 1223) { exit 20 }; exit 1 }";
}

export async function changeDisk(input: Change) {
  await execute(["-Command", elevationCommand(input)], input.action === "compact" || input.action === "expand" ? 3600000 : 180000);
}
