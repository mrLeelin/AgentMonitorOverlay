import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { HostError } from "../../../core/shared.js";
import { fileHashCommand } from "../../verification/powershell-hash.js";
import { assetFile, discoverTests, generatedMeta, type Change } from "./discovery.js";
import { exchangeFolder } from "./exchange.js";

const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
type File = Change & { content?: string };
export type Injection = { resumed?: boolean; project: string; targetFile: string; staged: string; files: File[] };

export function stagingFile(project: string, session: string, method: string) {
  return join(exchangeFolder(project), digest(JSON.stringify([session, method])) + ".cs");
}

// The execution session writes and precompiles its own draft. Host never executes it or writes project files.
export function planInjection(workspace: string, session: string, targetFile: string, method: string, hash: string): Injection {
  const location = discoverTests(workspace, targetFile, method);
  const project = location.projectPath;
  const staged = stagingFile(project, session, method);
  if (!existsSync(staged) || !lstatSync(staged).isFile() || lstatSync(staged).size > 512000)
    throw new HostError("bad_request", "请在本次 discover 给出的草稿位置准备完整的 Editor 测试。");
  const source = readFileSync(staged);
  if (digest(source) !== hash || !/^\s*#if UNITY_EDITOR && UNITY_INCLUDE_TESTS\s*$/m.test(source.toString().split(/\r?\n/, 1)[0]!) ||
      !source.toString().trimEnd().endsWith("#endif") || !source.toString().includes(method.split(".").at(-1)! + "("))
    throw new HostError("conflict", "核对草稿摘要、Editor 测试条件编译和完整方法名。");
  const files: File[] = [];
  function file(path: string, content: string) {
    files.push({ path, content, before: null, after: digest(content) });
  }
  const meta = (path: string, folder = false) => {
    const guid = randomUUID().replaceAll("-", "");
    file(path + ".meta", "fileFormatVersion: 2\nguid: " + guid + "\n" + (folder ? "folderAsset: yes\n" : ""));
    files.at(-1)!.generatedGuid = guid;
  };
  let directory: string;
  if (location.kind === "create" && location.definition && location.directory) {
    directory = location.directory;
    const definition = directory + "/" + location.definition.name + ".asmdef";
    meta(directory, true);
    meta(definition);
    file(definition, JSON.stringify(location.definition, null, 2) + "\n");
  } else if (location.kind === "reuse" && location.selected && !location.candidates?.some(c => c.matches.length)) {
    directory = location.selected.directory;
  } else throw new HostError("conflict", "已有匹配方法或未确认隔离程序集，请复核并优先复用已有测试。");
  const path = directory + "/" + method.split(".").slice(-2).join(".") + ".cs";
  meta(path);
  files.push({ path, before: null, after: hash });
  for (const entry of files) if (existsSync(assetFile(project, entry.path))) throw new HostError("conflict", "已有同名文件，不覆盖 " + entry.path);
  return { project, staged, files, targetFile };
}

export function journalKey(task: string, workspace: string, target: string, method: string) {
  return "editmode-install:" + digest(JSON.stringify([task, workspace, target, method]));
}

// An interrupted install is a prefix of the saved, ordered plan. Never infer ownership from the filename.
export function resumeInjection(saved: Injection, hash: string): Injection {
  if (saved.files.at(-1)?.after !== hash || !existsSync(saved.staged) || !lstatSync(saved.staged).isFile() || lstatSync(saved.staged).size > 512000 || digest(readFileSync(saved.staged)) !== hash)
    throw new HostError("conflict", "原测试草稿已变更，不能接续安装。");
  let missing = false;
  const files = saved.files.map(file => {
    const path = assetFile(saved.project, file.path);
    if (!existsSync(path)) { missing = true; return { ...file, before: null }; }
    if (missing || lstatSync(path).size > 512000) throw new HostError("conflict", "安装顺序或已有文件不符。");
    const before = digest(readFileSync(path));
    if (before !== file.after && !(file.generatedGuid && generatedMeta(path, file.generatedGuid)))
      throw new HostError("conflict", "安装中断后文件已被修改，请保护现场。");
    return { ...file, before };
  });
  return { ...saved, files, resumed: true };
}

export function verifyDestination(workspace: string, injection: Injection, method: string) {
  const recovering = injection.resumed && injection.files.some(f => f.path.endsWith(".asmdef"))
    ? dirname(injection.files.at(-1)!.path).replaceAll("\\", "/") : undefined;
  if (recovering) {
    const dir = join(injection.project, recovering);
    if (existsSync(dir) && readdirSync(dir).some(name => !injection.files.some(f => f.path === recovering + "/" + name) && !name.endsWith("~")))
      throw new HostError("conflict", "恢复目录中出现清单外文件。");
  }
  const current = discoverTests(workspace, injection.targetFile, method, recovering);
  const directory = current.kind === "reuse" ? current.selected?.directory : current.kind === "create" ? current.directory : undefined;
  const definition = current.kind === "create" ? current.definition : undefined;
  if (current.projectPath !== injection.project || !directory || dirname(injection.files.at(-1)!.path).replaceAll("\\", "/") !== directory ||
      !!definition !== injection.files.some(f => f.path.endsWith(".asmdef")) ||
      definition && !injection.files.some(f => f.content === JSON.stringify(definition, null, 2) + "\n"))
    throw new HostError("conflict", "排队期间测试程序集或路径已变化，请重新发现。");
}

export function installCommands(injection: Injection, permit = "") {
  const config = JSON.stringify(injection);
  return String.raw`& {
  $ErrorActionPreference = 'Stop'
  ${fileHashCommand}
  ${permit}
  $plan = ConvertFrom-Json -InputObject @'
${config}
'@
  $target = @('command','--project-path',$plan.project)
  $editor = @(unity @target editor status --timeout 10)
  if ($LASTEXITCODE -ne 0 -or $editor -notcontains ('projectPath: ' + $plan.project) -or $editor -notcontains 'playMode: stopped' -or
      $editor -notcontains 'status: ready' -or $editor -notcontains 'compiling: false') { throw '现场未就绪。' }
  $current = @(unity @target test status --detail summary --timeout 10)
  if ($LASTEXITCODE -ne 0 -or !$current -or $current -contains 'status: running') { throw '无法确认测试空闲。' }
  $draft = [IO.File]::ReadAllBytes($plan.staged)
  $digest = [Security.Cryptography.SHA256]::Create()
  try {
    $pending = foreach ($entry in $plan.files) {
      $path = Join-Path $plan.project $entry.path
      if ($entry.before) {
        if ((Get-AmoFileHash -LiteralPath $path) -ne $entry.before) { throw '接续安装时已有文件发生变化。' }
        continue
      }
      if (Test-Path -LiteralPath $path) { throw '同名文件冲突。' }
      $parent = [IO.Path]::GetDirectoryName($path)
      while ($parent -ne $plan.project) {
        if (!$parent -or ((Test-Path -LiteralPath $parent) -and ((Get-Item -Force -LiteralPath $parent).Attributes -band [IO.FileAttributes]::ReparsePoint))) { throw '路径越界或包含链接。' }
        $parent = [IO.Path]::GetDirectoryName($parent)
      }
      $bytes = $draft
      if ($null -ne $entry.content) { $bytes = [Text.Encoding]::UTF8.GetBytes($entry.content) }
      if ([BitConverter]::ToString($digest.ComputeHash($bytes)).Replace('-', '') -ne $entry.after) { throw '草稿内容已变更。' }
      @{path=$path; bytes=$bytes}
    }
    ${permit && "Assert-AmoSlot install"}
    foreach ($item in $pending) {
      ${permit && "Assert-AmoSlot"}
      [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($item.path))
      $tmp = $item.path + '.' + [Guid]::NewGuid().ToString('N') + '~'
      $file = [IO.File]::Open($tmp, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write)
      try { $file.Write($item.bytes, 0, $item.bytes.Length) } finally { $file.Dispose() }
      ${permit && "Assert-AmoSlot"}
      [IO.File]::Move($tmp, $item.path)
    }
  } catch {
    throw ("安装未完成，禁止重复执行旧脚本。现场安全后 release，由原任务重新 discover 并 acquire 续装。" + $_.Exception.Message)
  } finally { $digest.Dispose() }
  if ($pending) { $pending.path }
}`;
}
