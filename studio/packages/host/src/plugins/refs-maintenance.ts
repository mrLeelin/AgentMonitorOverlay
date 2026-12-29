// Only include the selected operation in the elevated command. No caller-supplied paths or script files.
const handles = String.raw`
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class AmoVolume {
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)]
 static extern SafeFileHandle CreateFile(string name,uint access,int share,IntPtr sa,int mode,int flags,IntPtr tpl);
 [DllImport("kernel32.dll",SetLastError=true)]
 static extern bool DeviceIoControl(SafeFileHandle h,int code,IntPtr input,int len,IntPtr output,int size,out int result,IntPtr asyncPtr);
 [DllImport("kernel32.dll")]
 static extern bool GetFileInformationByHandle(SafeFileHandle h,[Out] uint[] info);
 public static SafeFileHandle Pin(string path) {
   var h=CreateFile(path,0,3,IntPtr.Zero,3,0x2200000,IntPtr.Zero);
   if(h.IsInvalid) throw new Exception("open");
   return h;
 }
 public static string Id(SafeFileHandle h) {
   uint[] info=new uint[13];
   if(!GetFileInformationByHandle(h,info) || info[10]!=1 || (info[0]&0x410)!=0) throw new Exception("identity");
   return info[7]+":"+info[11]+":"+info[12];
 }
 public static SafeFileHandle Lock(string id) {
   var h=CreateFile(id.TrimEnd('\\'),0xc0000000,3,IntPtr.Zero,3,0,IntPtr.Zero);
   int result;
   if(h.IsInvalid || !DeviceIoControl(h,0x90018,IntPtr.Zero,0,IntPtr.Zero,0,out result,IntPtr.Zero)){
     h.Dispose(); throw new Exception("busy");
   }
   return h;
 }
`;

const compactApi = String.raw`
 [StructLayout(LayoutKind.Sequential)] struct Storage { public int Device; public Guid Vendor; }
 [StructLayout(LayoutKind.Sequential)] struct Options { public int Version,InfoOnly,ReadOnly; public Guid Resiliency; }
 [DllImport("virtdisk.dll",CharSet=CharSet.Unicode,ExactSpelling=true)]
 static extern int OpenVirtualDisk(ref Storage type,string path,int access,int flags,ref Options options,out SafeFileHandle h);
 [DllImport("virtdisk.dll")]
 static extern int CompactVirtualDisk(SafeFileHandle h,int flags,IntPtr options,IntPtr asyncPtr);
 public static void Compact(string path){
   var type=new Storage{Device=3,Vendor=new Guid("EC984AEC-A0F9-47E9-901F-71415A66345B")};
   var opt=new Options{Version=2};
   SafeFileHandle h;
   int err=OpenVirtualDisk(ref type,path,0,0,ref opt,out h);
   if(err!=0) throw new System.ComponentModel.Win32Exception(err);
   using(h) {
     err=CompactVirtualDisk(h,0,IntPtr.Zero,IntPtr.Zero);
     if(err!=0) throw new System.ComponentModel.Win32Exception(err);
   }
 }
`;

const releaseApi = String.raw`
 [DllImport("user32.dll",CharSet=CharSet.Unicode)]
 public static extern int MessageBox(IntPtr parent,string text,string caption,int flags);
 [DllImport("kernel32.dll")]
 static extern bool SetFileInformationByHandle(SafeFileHandle h,int kind,ref int data,int size);
 public static void DeleteImage(string path,string id){
   using(var h=CreateFile(path,0x10080,0,IntPtr.Zero,3,0x200000,IntPtr.Zero)){
     int remove=1;
     if(h.IsInvalid || Id(h)!=id || !SetFileInformationByHandle(h,4,ref remove,4)) throw new Exception("delete");
   }
 }
`;

const verify = String.raw`
function Check-Mounted {
  $null=Check-Host $c
  Check-Storage $dir
  Check-Storage $path
  $d=Image-Disk $path
  if ([guid]$d.Guid -ne [guid]$c.disk -or $d.Size -ne $c.sizeGiB*1GB) { throw 'disk' }
  $data=@(Get-Partition -Disk $d | Where-Object { $_.GptType -ne '{e3c9e316-0b5c-4db8-817d-f92df00215ae}' })
  if ($data.Count -ne 1 -or $data[0].Guid -ne $c.part -or $data[0].DriveLetter -ne $c.letter) { throw 'partition' }
  $v=Get-Volume -Partition $data[0]
  if ($v.UniqueId -ne $c.id -or $v.FileSystem -ne 'ReFS' -or (Get-Volume -DriveLetter $c.letter).UniqueId -ne $c.id) { throw 'volume' }
}
function Check-Detached {
  $null=Check-Host $c
  Check-Storage $dir
  Check-Storage $path
  if ((Get-DiskImage -ImagePath $path).Attached) { throw 'attached' }
  $h=[AmoVolume]::Pin($path)
  try { if ([AmoVolume]::Id($h) -ne $fid) {throw 'changed'} } finally { $h.Dispose() }
}
`;

const checkTask = String.raw`
function Check-Task {
  $job=Get-ScheduledTask -TaskPath '\' | Where-Object TaskName -eq 'AMO Studio ReFS'
  if ($job) {
    if (!$c.bootArgs -or $job.Actions.Count -ne 1 -or $job.Actions[0].Execute -ne "$PSHOME\powershell.exe" -or
        $job.Actions[0].Arguments -cne $c.bootArgs -or $job.State -eq 'Running') { throw 'task' }
    return $job
  }
}
  $step=39
  $null=Check-Task
`;

const disable = String.raw`
  $step=39
  $job=Check-Task
  if ($job) {
    Unregister-ScheduledTask -InputObject $job -Confirm:$false
    if (Check-Task) { throw 'task' }
  }
  $c.auto=$false
  $c.bootArgs=''
  Set-ItemProperty -LiteralPath $key -Name Config -Value ($c | ConvertTo-Json -Compress)
`;

const inspectFolder = String.raw`
function Check-Folder {
  Check-Storage $dir
  if (Get-ChildItem -LiteralPath $dir -Force | Where-Object Name -notin @('create.txt','Worktrees.vhdx')) { throw 'extra' }
  if (Test-Path -LiteralPath $note) {
    Check-Storage $note
    $expected=('create vdisk file="{0}" maximum={1} type=expandable' -f $path,($c.sizeGiB*1024))+[Environment]::NewLine
    if ((Get-Item -LiteralPath $note).Length -ne $expected.Length -or [IO.File]::ReadAllText($note) -cne $expected) { throw 'extra' }
  }
}
`;

const confirm = String.raw`
  $step=36
  if ($inputData.confirmation -cne "$($c.letter):") { throw 'confirmation' }
  $note="$dir\create.txt"
  Check-Folder
  function Check-Trees {
    $root="$($c.letter):\AMO"
    foreach ($p in @($root,"$root\Worktrees","$root\UnityAcceptance")) {
      if ((Test-Path -LiteralPath $p) -and ((Get-Item -LiteralPath $p -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'link' }
      if ($p -ne $root -and (Test-Path -LiteralPath $p) -and (Get-ChildItem -LiteralPath $p -Force | Select-Object -First 1)) { throw 'worktrees' }
    }
  }
  Check-Trees
  if ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -ge $inputData.expires) { exit 40 }
  $other=@(Get-ChildItem -LiteralPath "$($c.letter):\" -Force | Where-Object Name -notin @('System Volume Information','$RECYCLE.BIN','AMO'))
  if (Test-Path -LiteralPath "$($c.letter):\AMO") {
    $other+=@(Get-ChildItem -LiteralPath "$($c.letter):\AMO" -Force | Where-Object Name -notin @('Worktrees','UnityAcceptance'))
  }
  $msg="永久删除 $path 和 $($c.letter): 盘内全部文件？此操作无法撤销。"
  if ($other.Count) { $msg+=" 另有 $($other.Count) 个文件或目录也会丢失，请先备份。" }
  if ([AmoVolume]::MessageBox([IntPtr]::Zero,$msg,'AMO Studio · 彻底释放',0x10134) -ne 6) { exit 35 }
  if ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -ge $inputData.expires) { exit 40 }
  Check-Trees
`;

const finish = String.raw`
  $step=38
  if (Test-Path -LiteralPath $path) { throw 'pending' }
  if (Test-Path -LiteralPath $dir) {
    Check-Folder
    if (Test-Path -LiteralPath $note) { [IO.File]::Delete($note) }
    [IO.Directory]::Delete($dir,$false)
  }
  Remove-ItemProperty -LiteralPath $key -Name Config
`;

// A failed cleanup may be retried only if this exact release was started and the image is already absent.
export const cleanupScript = inspectFolder + String.raw`
$mutex=[Threading.Mutex]::new($false,'Global\AmoStudioRefsDrive')
if (!$mutex.WaitOne(0)) { exit 21 }
try {
  $c=Read-Config
  if (!$c -or $c.disk -ne $inputData.disk -or $c.releasing -ne $c.disk -or $c.auto -or $c.bootArgs) { exit 21 }
  $null=Check-Host $c
  $dir="$($c.host):\AMO-ReFS"
  $path="$dir\Worktrees.vhdx"
  $note="$dir\create.txt"
  if (Get-Volume | Where-Object UniqueId -eq $c.id) { exit 21 }
` + finish + String.raw`
} catch { exit 38 } finally { $mutex.ReleaseMutex(); $mutex.Dispose() }
exit 0
`;

const release = String.raw`
  $step=37
  $file.Dispose()
  Check-Detached
  Check-Folder
  $c | Add-Member -NotePropertyName releasing -NotePropertyValue $c.disk -Force
  Set-ItemProperty -LiteralPath $key -Name Config -Value ($c | ConvertTo-Json -Compress)
  if ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -ge $inputData.expires) { exit 40 }
  [AmoVolume]::DeleteImage($path,$fid)
  $folder.Dispose()
` + finish;

const compact = String.raw`
  $step=33
  try { Check-Detached; [AmoVolume]::Compact($path) }
  finally {
    try { Check-Detached; Attach-Drive $c } catch { exit 34 }
  }
`;

export function maintenanceScript(action: "detach" | "compact" | "release", attach: string) {
  const api = handles + (action === "release" ? releaseApi : action === "compact" ? compactApi : "") + "}";
  return (action === "compact" ? attach : action === "release" ? inspectFolder : "") + verify + String.raw`
$mutex=[Threading.Mutex]::new($false,'Global\AmoStudioRefsDrive')
if (!$mutex.WaitOne(0)) { exit 21 }
$step=30
try {
  $c=Read-Config
  if (!$c -or $c.disk -ne $inputData.disk -or $c.letter -cne $inputData.letter -or $inputData.action -cne '` + action + String.raw`') { throw 'changed' }
  $dir="$($c.host):\AMO-ReFS"
  $path="$dir\Worktrees.vhdx"
  Add-Type -TypeDefinition @'
` + api + String.raw`
'@
  Check-Mounted
  $folder=[AmoVolume]::Pin($dir)
  $file=[AmoVolume]::Pin($path)
  $fid=[AmoVolume]::Id($file)
` + (action === "compact" ? "" : checkTask) + (action === "release" ? confirm : "") + String.raw`
  $step=30
  Check-Mounted
  $step=31
  $lock=[AmoVolume]::Lock($c.id)
  try {
    $step=32
    Dismount-DiskImage -ImagePath $path
  } finally { $lock.Dispose() }
` + (action === "compact" ? compact : "\n  Check-Detached\n" + disable) + (action === "release" ? release : "") + String.raw`
} catch { exit $step }
finally {
  if ($file) { $file.Dispose() }
  if ($folder) { $folder.Dispose() }
  $mutex.ReleaseMutex()
  $mutex.Dispose()
}
exit 0
`;
}
