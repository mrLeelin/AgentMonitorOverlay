import { z } from "zod";
import { UNITY_PLAYMODE_TEST_NAME } from "@amo-studio/protocol";
import { fileHashCommand } from "./powershell-hash.js";

const scalar = z.union([z.string().max(1000), z.boolean(), z.number().int().min(-2147483648).max(2147483647)]);
export const logicPreview = z.object({
  sources: z.array(z.string().max(512).regex(/^(?!.*(?:^|\/)\.{1,2}\/)(?:[\p{L}\p{N}_. -]+\/)*[\p{L}\p{N}_. -]+\.cs$/u)).min(1).max(32),
  cases: z.array(z.object({ method: z.string().max(230).regex(UNITY_PLAYMODE_TEST_NAME),
    args: z.array(scalar).max(12), expected: scalar }).strict()).min(1).max(100),
}).strict().describe("Optional offline precheck. Explicit trusted pure C# files relative to the assigned directory. Public static methods with int32, string or bool arguments and results. No Unity types, services, saved data or side effects.");

// The caller executes this in its own authorized terminal. The Host never loads or
// runs project code. Compile one immutable set of source bytes for all cases.
export function logicCommands(plan: z.infer<typeof logicPreview>) {
  const payload = JSON.stringify(plan).replace(/[\u0085\u2028\u2029]/g, c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
  return String.raw`& {
  $ErrorActionPreference = 'Stop'
  ${fileHashCommand}
  $plan = ConvertFrom-Json -InputObject @'
${payload}
'@
  $root = (Get-Location -PSProvider FileSystem).ProviderPath
  $utf = [Text.UTF8Encoding]::new($false, $true)
  $hashes = [ordered]@{}
  $paths = @{}
  $bytes = 0
  $sources = foreach ($name in $plan.sources) {
    $path = $root
    foreach ($part in $name.Split('/')) {
      if (!$part -or $part -in @('.','..','.git') -or $part.Trim() -cne $part -or $part.EndsWith('.')) { throw '源码路径无效。' }
      $path = [IO.Path]::Combine($path, $part)
      if ([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint) { throw '不读取链接。' }
    }
    if ($paths.ContainsKey($name)) { throw '源码重复。' }
    $paths[$name] = $path
    $bytes += [IO.FileInfo]::new($path).Length
    if ($bytes -gt 4194304) { throw '纯逻辑源码超过 4 MiB。' }
    $raw = [IO.File]::ReadAllBytes($path)
    $hashes[$name] = [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($raw)).Replace('-','')
    $utf.GetString($raw).TrimStart([char]0xfeff)
  }
  $provider = [Microsoft.CSharp.CSharpCodeProvider]::new()
  $options = [CodeDom.Compiler.CompilerParameters]::new()
  $options.GenerateInMemory = $true
  $options.CompilerOptions = '/noconfig /optimize+'
  $null = $options.ReferencedAssemblies.Add('System.dll')
  $null = $options.ReferencedAssemblies.Add('System.Core.dll')
  try { $compiled = $provider.CompileAssemblyFromSource($options, [string[]]@($sources)) }
  finally { $provider.Dispose() }
  if ($compiled.Errors.HasErrors) { throw ('独立编译未通过，不能推断 Unity 编译结果。' + ($compiled.Errors -join ' ')) }
  $assembly = $compiled.CompiledAssembly
  $rows = foreach ($case in $plan.cases) {
    $split = $case.method.LastIndexOf('.')
    $type = $assembly.GetType($case.method.Substring(0,$split), $true, $false)
    $values = [object[]]@($case.args)
    $types = [type[]]::new($values.Length)
    for ($i=0; $i -lt $values.Length; $i++) {
      if ($values[$i] -is [long]) { $values[$i] = [int]$values[$i] }
      $types[$i] = $values[$i].GetType()
    }
    $method = $type.GetMethod($case.method.Substring($split+1), [Reflection.BindingFlags]'Public,Static,DeclaredOnly,ExactBinding', $null, $types, $null)
    if (!$method -or $method.ContainsGenericParameters -or $method.ReturnType -notin @([bool],[int],[string])) { throw ('无法独立验证 ' + $case.method) }
    $expected = $case.expected
    if ($expected -is [long]) { $expected = [int]$expected }
    $actual = $method.Invoke($null,$values)
    [pscustomobject]@{ method=$case.method; input=$values; expected=$expected; actual=$actual; passed=[object]::Equals($expected,$actual) }
  }
  foreach ($name in $plan.sources) {
    if ((Get-AmoFileHash -LiteralPath $paths[$name]) -cne $hashes[$name]) { throw '预检过程中源码变化，结果已失效。' }
  }
  $ok = @($rows).Count -eq $plan.cases.Count -and @($rows).Count -gt 0 -and !(@($rows).passed -contains $false)
  ConvertTo-Json -Depth 6 -Compress -InputObject @{kind='dotnet-precheck'; unity=$false; passed=$ok; sources=$hashes; results=@($rows)}
  if (!$ok) { throw '纯逻辑预检失败。' }
}`;
}
