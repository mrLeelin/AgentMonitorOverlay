// PowerShell 7 launchers and Windows PowerShell can have different module paths. Use the same .NET
// SHA-256 implementation on both, and fail the check on any open or read error.
export const fileHashCommand = String.raw`function Get-AmoFileHash([string]$LiteralPath) {
  $stream = [IO.File]::OpenRead($LiteralPath)
  try {
    $hash = [Security.Cryptography.SHA256]::Create()
    try { [BitConverter]::ToString($hash.ComputeHash($stream)).Replace('-', '') }
    finally { $hash.Dispose() }
  } finally { $stream.Dispose() }
}`;
