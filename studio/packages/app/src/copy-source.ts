import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";

/** Host links already carry resolved paths. Reject UNC, devices, streams and ambiguous Win32 names before any I/O. */
export function sourcePath(value: unknown): string {
  if (typeof value !== "string" || !/^[a-z]:[\\/]/i.test(value)) throw new Error("Invalid file");
  const file = value.replaceAll("/", "\\");
  for (const part of file.slice(3).split("\\")) {
    if (!part || /[\x00-\x1f<>:"|?*]|[. ]$/.test(part) || /^(con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(part))
      throw new Error("Invalid file");
  }
  return file;
}

// Check the drive before touching the path, and every ancestor before descending through it.
// The name is passed as data, never interpolated in the command. Test shells omit the clipboard write entirely.
const validate = [
  "$ErrorActionPreference='Stop'",
  "$file=$env:AMO_COPY_FILE",
  "$root=$file.Substring(0,3)",
  "if ([IO.DriveInfo]::new($root).DriveType -notin 'Fixed','Removable') { throw 'Invalid drive' }",
  "$current=$root",
  "foreach ($part in $file.Substring(3).Split('\\')) { $current=[IO.Path]::Combine($current,$part); $attr=[IO.File]::GetAttributes($current); if ($attr -band [IO.FileAttributes]::ReparsePoint) { throw 'Invalid link' } }",
  "if ($attr -band [IO.FileAttributes]::Directory) { throw 'Invalid file' }",
].join("; ");
const writeDrop = "Add-Type -AssemblyName System.Windows.Forms; $files = New-Object System.Collections.Specialized.StringCollection; [void]$files.Add($file); [System.Windows.Forms.Clipboard]::SetFileDropList($files)";

export async function copySourceFile(value: unknown, dryRun: boolean): Promise<string> {
  const file = sourcePath(value);
  await promisify(execFile)(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), [
    "-NoProfile", "-NonInteractive", "-STA", "-Command", dryRun ? validate : validate + "; " + writeDrop,
  ], { windowsHide: true, timeout: 10000, env: { ...process.env, AMO_COPY_FILE: file } });
  return file;
}
