import { execFile, spawn } from "node:child_process";
import type { EditorRecorder } from "./editor-events.js";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { constants as osConstants, setPriority } from "node:os";
import { copyFile, lstat, mkdir, readFile, readdir, realpath, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, parse, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { UNITY_PLAYMODE_TEST_NAME, type UnityImageFormat } from "@amo-studio/protocol";
import type { UnityLaunch } from "./shared-process.js";
import { watchUnityBuild, type UnityBuildFailure } from "./diagnostics.js";
import { inspectVisual } from "./visual-review.js";
import { inspectScreenshots, screenshotLabels } from "./screenshots.js";
import { unityEditorEnv } from "./editor-env.js";

const exec = promisify(execFile);
const methodPrefix = "UnityTests.PlayMode.";
const fps = 15;

export function sequenceTestName(method?: string): string | undefined {
  if (!method?.startsWith(methodPrefix) && method !== "UnityTests.PlayMode") return;
  const test = method.slice(methodPrefix.length);
  if (!UNITY_PLAYMODE_TEST_NAME.test(test)) throw new Error("序列帧验收须指定完整的 PlayMode 测试名称。");
  return test;
}

export function batchTestName(method?: string, mode?: UnityLaunch["mode"]): string | undefined {
  if (mode !== "editmode") return sequenceTestName(method);
  const prefix = "UnityTests.EditMode.";
  const test = method?.startsWith(prefix) && method.slice(prefix.length);
  if (!test || !UNITY_PLAYMODE_TEST_NAME.test(test)) throw new Error("请指定完整的 EditMode 测试名称。");
  return test;
}

async function regularFile(path: string): Promise<void> {
  const info = await lstat(path);
  if (!info.isFile() || !info.size) throw new Error(`本轮运行文件为空或类型无效：${path}`);
}

// Some Unity Editor plug-ins still hit the Windows 260-character path limit when opening files in Library.
// Keep one stable junction per shared checkout (2026-12-03): random per-run temp junctions invalidated Bee's DAG cache
// and broke the next run with DirectoryNotFoundException on deleted short paths.
export async function ensureUnityShortPath(target: string, aliasBase?: string): Promise<string> {
  if (process.platform !== "win32" || target.length <= 90) return target;
  const realTarget = await realpath(target);
  const hash = createHash("sha256").update(realTarget.toLowerCase()).digest("hex").slice(0, 12);
  const alias = join(aliasBase ?? join(parse(realTarget).root, "amo-u"), hash);
  await mkdir(dirname(alias), { recursive: true });
  const existing = await lstat(alias).catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? null : Promise.reject(error));
  if (existing) {
    if (!existing.isSymbolicLink()) throw new Error(`共享验收短路径已被非链接占用：${alias}`);
    const resolved = await realpath(alias).catch(() => "");
    if (resolved && !relative(realTarget, resolved)) return alias;
    await unlink(alias);
  }
  await symlink(realTarget, alias, "junction");
  if (relative(realTarget, await realpath(alias))) throw new Error("验收短路径没有指向本轮全量工作树。");
  return alias;
}

export async function runSequenceEditor(dir: string, spec: UnityLaunch, test: string | undefined, started: (pid: number) => Promise<void>, signal?: AbortSignal, record?: EditorRecorder): Promise<void> {
  if ((await readdir(dir)).some((name) => name !== "launch.json" && name !== "owner.json")) throw new Error("本轮运行目录已有测试或图片产物，请重新排队。");
  const cwd = await ensureUnityShortPath(spec.cwd);
  await runEditor(dir, spec, cwd, test, started, signal, record);
}

/** Standard read-only launch environment injected into shared Unity acceptance runs. */
export function sequenceEditorEnv(dir: string, spec: Pick<UnityLaunch, "runId" | "commit" | "kit" | "method"> & Partial<Pick<UnityLaunch, "recipe">>, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const evidenceDir = resolve(dir);
  return {
    ...unityEditorEnv(baseEnv),
    ...(spec.kit && { AMO_UNITY_KIT_DLL: spec.kit.dll, AMO_UNITY_KIT_ID: spec.kit.id, AMO_UNITY_KIT_SHA256: spec.kit.digest,
      AMO_UNITY_KIT_METHOD: sequenceTestName(spec.method), AMO_UNITY_KIT_MODE: spec.recipe?.kind }),
    AMO_UNITY_EVIDENCE_DIR: evidenceDir,
    AMO_UNITY_RUN_ID: spec.runId ?? basename(evidenceDir),
    AMO_UNITY_COMMIT: spec.commit,
  };
}

function playModeNames(test: string, additionalTests: readonly string[] = []) {
  if (!Array.isArray(additionalTests)) throw new Error("PlayMode 附加测试须为数组。");
  const names = [test, ...additionalTests];
  if (names.some((name, index) => typeof name !== "string" || !UNITY_PLAYMODE_TEST_NAME.test(name) || (index > 0 && name.startsWith(methodPrefix)))) {
    throw new Error("PlayMode 测试须使用完整 NUnit 方法名，附加测试不带 UnityTests.PlayMode. 前缀。");
  }
  if (new Set(names).size !== names.length) throw new Error("PlayMode 测试名称重复。");
  return names;
}

export function sequenceEditorArgs(dir: string, spec: UnityLaunch, cwd: string, test?: string) {
  if (spec.additionalTests !== undefined && (!Array.isArray(spec.additionalTests) || (spec.additionalTests.length && (!test || batchTestName(spec.method, spec.mode) !== test || !spec.recipe.args.includes("$test"))))) {
    throw new Error("附加测试与 PlayMode 主方法不匹配。");
  }
  const parameters = { $project: cwd, $log: join(dir, "editor.log"), $target: spec.buildTarget, $test: test && playModeNames(test, spec.additionalTests).join(";"),
    $results: join(dir, "tests.xml"), $method: spec.method };
  const args = spec.recipe.args.map(arg => {
    if (!arg.startsWith("$")) return arg;
    const value = parameters[arg as keyof typeof parameters];
    if (!value) throw new Error("Unity 验证模式与测试方法不匹配。");
    return value;
  });
  if (spec.testAssembly) {
    if (spec.mode !== "editmode" || !test || !/^Amo\.EditMode\.Tests\.[0-9a-f]{16}$/.test(spec.testAssembly))
      throw new Error("独立 EditMode 用例缺少有效的冻结程序集。");
    args.push("-assemblyNames", spec.testAssembly);
  }
  return args;
}

async function runEditor(dir: string, spec: UnityLaunch, cwd: string, test: string | undefined, started: (pid: number) => Promise<void>, signal?: AbortSignal, record?: EditorRecorder): Promise<void> {
  const compile = spec.recipe.kind === "compile";
  const operation = compile ? "编译" : spec.mode === "editmode" ? "EditMode 测试" : "PlayMode 测试";
  const args = sequenceEditorArgs(dir, spec, cwd, test);
  const checkBuild = watchUnityBuild(dir, cwd, Date.now());
  signal?.throwIfAborted();
  if (!args.includes("-batchmode")) throw new Error("后台 Unity 必须以批处理方式运行。");
  const editor = spawn(spec.editor, [...args, "-silent-crashes", "-noAudio", "-job-worker-count", "2", "-desiredWorkerCount", "2",
    ...((spec.mode === "editmode" || spec.mode === "test") && spec.noGraphics ? ["-nographics"] : [])],
    { cwd, windowsHide: true, stdio: "ignore", env: sequenceEditorEnv(dir, spec) });
  const instance = { pid: editor.pid, started: Date.now(), runId: spec.runId, execution: "batch" as const };
  if (editor.pid) record?.({ event: "start", ...instance });
  const cancel = () => { if (editor.exitCode === null && editor.signalCode === null) editor.kill(); };
  signal?.addEventListener("abort", cancel, { once: true });
  let failure: UnityBuildFailure | undefined, checking: Promise<void> | undefined;
  const inspect = () => checking ??= checkBuild().then((problem) => {
    if (!problem) return;
    failure = problem;
    // Stop only our own batch child after an explicit build failure.
    if (editor.exitCode === null && editor.signalCode === null) editor.kill();
  }).catch(() => {}).finally(() => { checking = undefined; });
  const monitor = setInterval(inspect, 5000);
  let expired = false;
  const timeout = setTimeout(() => { expired = true; editor.kill(); }, 45 * 60_000);
  const exit = new Promise<void>((accept, reject) => {
    editor.once("error", reject);
    editor.once("exit", (code, exitSignal) => {
      record?.({ event: "exit", ...instance, code, signal: exitSignal, forced: editor.killed,
        cause: signal?.aborted ? "canceled" : expired || failure || code !== 0 ? "failure" : undefined });
      if (expired) reject(new Error(`Unity ${operation}超时。`));
      else if (code !== 0) reject(new Error(`Unity ${operation}退出码为 ${code ?? exitSignal}，请查看${compile ? "" : " tests.xml 和"} Editor 日志。`));
      else accept();
    });
  });
  let registering: Promise<void> | undefined;
  try {
    if (editor.pid && process.platform === "win32") setPriority(editor.pid, osConstants.priority.PRIORITY_BELOW_NORMAL);
    registering = editor.pid ? started(editor.pid) : undefined;
    await Promise.all([exit, registering]);
  } catch (error) {
    signal?.throwIfAborted();
    await checking;
    if (!failure && editor.exitCode !== null) await inspect();
    throw failure ?? error;
  } finally {
    signal?.removeEventListener("abort", cancel);
    clearInterval(monitor);
    clearTimeout(timeout);
    if (editor.pid && editor.exitCode === null && editor.signalCode === null) editor.kill();
    await exit.catch(() => {});
    await registering?.catch(() => {});
  }
}

/** A checker failure cannot prove a defect in the candidate or authorize an automatic return. */
export class NUnitInspectionError extends Error {}
export class NUnitResultError extends Error {}

/** Both the primary and additional names are NUnit fullnames without the launch selector. */
export async function verifySequenceResults(path: string, test: string, additionalTests?: readonly string[], visualBatch = false, platform: "PlayMode" | "EditMode" = "PlayMode", assembly?: string): Promise<void> {
  const names = playModeNames(test, additionalTests);
  await regularFile(path);
  // XML arrives from Unity's NUnit runner and may contain arbitrary CDATA/log text. Compare XML elements only.
  const inspect = String.raw`$ErrorActionPreference = 'Stop'
$settings = New-Object System.Xml.XmlReaderSettings
$settings.DtdProcessing = 'Prohibit'
$settings.XmlResolver = $null
$settings.MaxCharactersInDocument = 67108864
$reader = [System.Xml.XmlReader]::Create($env:AMO_NUNIT_RESULT_PATH, $settings)
try {
  $xml = New-Object System.Xml.XmlDocument
  $xml.XmlResolver = $null
  try { $xml.Load($reader) } catch [System.Xml.XmlException] { exit 9 }
  $root = $xml.DocumentElement
  $expected = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
  foreach ($name in $env:AMO_NUNIT_TEST_NAME.Split(';')) { if (!$expected.Add($name)) { exit 2 } }
  $cases = $root.SelectNodes(".//*[local-name()='test-case']")
  if ($root.get_Name() -cne 'test-run' -or $root.get_NamespaceURI()) { exit 4 }
  if (!$cases.Count -or $root.GetAttribute('total') -eq '0') { exit 5 }
  if ($cases.Count -ne $expected.Count) { exit 6 }
  if ($root.GetAttribute('total') -ne [string]$expected.Count) { exit 2 }
  foreach ($attr in 'skipped','inconclusive','not-run','errors') {
    if ($root.HasAttribute($attr) -and $root.GetAttribute($attr) -ne '0') { exit 2 }
  }
  $failed = 0
  foreach ($case in $cases) {
    # PowerShell exposes the NUnit name attribute as .Name. Use the DOM getters.
    if (!$expected.Remove($case.GetAttribute('fullname'))) { exit 7 }
    if ($env:AMO_NUNIT_ASSEMBLY) {
      $assemblies = $case.SelectNodes("ancestor::test-suite[@type='Assembly']")
      if ($assemblies.Count -ne 1) { exit 11 }
      $actual = $assemblies[0].GetAttribute('name')
      if ($actual -cne $env:AMO_NUNIT_ASSEMBLY -and $actual -cne ($env:AMO_NUNIT_ASSEMBLY + '.dll')) { exit 11 }
    }
    if (!$case.SelectSingleNode("ancestor::test-suite/properties/property[@name='platform' and @value='$env:AMO_NUNIT_PLATFORM']")) { exit 8 }
    if ($case.get_Name() -cne 'test-case' -or $case.get_NamespaceURI() -or
        ($case.HasAttribute('executed') -and $case.GetAttribute('executed') -ne 'true') -or
        $case.SelectSingleNode("ancestor::test-suite/properties/property[@name='platform' and @value!='$env:AMO_NUNIT_PLATFORM'] | ancestor::test-case")) { exit 2 }
    if ($case.GetAttribute('result') -ceq 'Failed' -and $case.SelectSingleNode('./failure/message') -and
        !$case.GetAttribute('label') -and (!$case.GetAttribute('site') -or $case.GetAttribute('site') -ceq 'Test')) {
      $failed++
    } elseif ($case.GetAttribute('result') -cne 'Passed' -or $case.SelectSingleNode('./failure')) { exit 2 }
  }
  if ($expected.Count) { exit 2 }
  if ($root.GetAttribute('passed') -ne [string]($cases.Count - $failed)) { exit 2 }
  # Only a matching, fully executed NUnit selection can establish a test failure.
  if ($failed) {
    if ($root.GetAttribute('failed') -eq [string]$failed -and $root.GetAttribute('result') -cin 'Failed','Failed(Child)') { exit 10 }
    exit 2
  }
  if ($root.GetAttribute('result') -cne 'Passed' -or ($root.HasAttribute('failed') -and $root.GetAttribute('failed') -ne '0') -or
      $root.SelectSingleNode(".//test-suite[@result and @result!='Passed'] | .//failure")) { exit 2 }
  if ($env:AMO_NUNIT_PRIMARY) {
    # NUnit associates output with a case, while the Editor log is shared by the entire batch.
    # UnityCheckReader trims READY and COMPLETE but requires CHECK at column zero.
    $space = '[\s\uFEFF]*'
    $ready = '^' + $space + 'AMO_UNITY_RUN_READY' + $space + '$'
    $complete = '^' + $space + 'AMO_UNITY_RUN_COMPLETE' + $space + '$'
    $marker = $ready + '|' + $complete + '|^AMO_UNITY_CHECK '
    $main = $cases | Where-Object { $_.GetAttribute('fullname') -ceq $env:AMO_NUNIT_PRIMARY }
    $lines = @($main.SelectNodes('./output') | ForEach-Object { $_.InnerText -split '\r\n?|\n' } | Where-Object { $_ -cmatch $marker })
    if ($lines.Count -lt 3 -or $lines[0] -cnotmatch $ready -or $lines[-1] -cnotmatch $complete) { exit 3 }
    for ($j = 1; $j -lt $lines.Count - 1; $j++) {
      if ($lines[$j] -cnotmatch '^AMO_UNITY_CHECK ') { exit 3 }
    }
    $folder = [IO.Path]::GetDirectoryName($env:AMO_NUNIT_RESULT_PATH)
    $log = [IO.File]::ReadLines([IO.Path]::Combine($folder,'editor.log'))
    $i = 0
    foreach ($line in $log) {
      if ($line -cmatch $marker) {
        if ($i -ge $lines.Count -or ![string]::Equals($lines[$i], $line, [StringComparison]::Ordinal)) { exit 3 }
        $i++
      }
    }
    if ($i -ne $lines.Count) { exit 3 }
    foreach ($case in $cases) {
      if ($case.GetAttribute('fullname') -ceq $env:AMO_NUNIT_PRIMARY) { continue }
      foreach ($output in $case.SelectNodes('./output')) {
        if (($output.InnerText -split '\r\n?|\n') -cmatch $marker) { exit 3 }
      }
    }
  }
} finally { $reader.Dispose() }`;
  try {
    await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", inspect], {
      windowsHide: true, timeout: 30_000, env: { ...process.env, AMO_NUNIT_RESULT_PATH: resolve(path), AMO_NUNIT_TEST_NAME: names.join(";"),
        AMO_NUNIT_PLATFORM: platform, AMO_NUNIT_ASSEMBLY: assembly ?? "", AMO_NUNIT_PRIMARY: visualBatch && names.length > 1 ? test : "" },
    });
  } catch (error) {
    const code = (error as { code?: number }).code;
    if (code === 3) throw new Error("批量画面验收的 tests.xml 须由主方法的 output 单独提供与 Editor 日志一致的 READY、CHECK、COMPLETE。无法记录方法输出时请只运行主方法。");
    const issue = new Map([[4,"根节点或命名空间不符"], [5,"未执行任何用例"], [6,"实际用例数与筛选清单不同"], [7,"用例全名重复或不在清单内"], [8,"缺少 " + platform + " 平台记录"]]).get(code ?? 0);
    if (issue) throw new Error("本轮 tests.xml " + issue + "，预期 " + names.join(";"));
    if (code === 9) throw new Error("本轮 tests.xml 的 XML 格式无效或包含不允许的外部定义，请核对 NUnit 原始文件。");
    if (code === 11) throw new NUnitInspectionError("本轮 tests.xml 未证实全部用例来自冻结的独立测试程序集 " + assembly + "。");
    if (code === 10) throw new NUnitResultError(`本轮 tests.xml 记录了 ${platform} 用例失败：${names.join(";")}`);
    if (code === 2) throw new Error(`本轮 tests.xml 未证实指定 ${platform} 用例${names.length === 1 ? "单独通过" : "各执行一次且全部通过"}：${names.join(";")}`);
    const reason = (error as { killed?: boolean }).killed ? "检查超时" :
      typeof code === "number" ? `检查进程退出码 ${code}` : "检查进程未能正常启动或结束";
    throw new NUnitInspectionError(`NUnit 核验程序未能完成（${reason}）。请保留候选和原始证据，核对本机 PowerShell 与文件访问后复测同一版本。`);
  }
}

// Only a well-formed timeline with a bad clock is a fixture error. A missing or ambiguous
// artifact still requires the conservative failure path.
export class FrameSamplingError extends Error {}

export function validateSequenceIndex(index: string, expectedCount?: number): number {
  const [header, ...rows] = index.trimEnd().split(/\r?\n/);
  if (header?.replace(/^\uFEFF/, "").split("\t").slice(0, 3).join("\t") !== "index\tunityFrame\tseconds" || !rows.length) {
    throw new Error("截图索引缺少表头或画面。");
  }
  let first = 0, mismatch: FrameSamplingError | undefined;
  for (const [i, line] of rows.entries()) {
    const [order, frame, time] = line.split("\t");
    if (order !== String(i) || !frame || !/^\d+$/.test(frame) || !Number.isSafeInteger(Number(frame)) || !time || !/^\d+(?:\.\d+)?$/.test(time)) {
      throw new Error(`第 ${i + 1} 行序列帧索引无效。`);
    }
    if (!i) first = Number(frame);
    const expectedFrame = first + i * 4, expectedTime = i / fps;
    if (!mismatch && (Number(frame) !== expectedFrame || Math.abs(Number(time) - expectedTime) > 0.000001)) {
      mismatch = new FrameSamplingError(`第 ${i + 1} 行序列帧与 60 Hz 模拟、15 fps 采样不符。预期第 ${expectedFrame} 帧、${expectedTime.toFixed(6)} 秒，实际第 ${Number(frame)} 帧、${Number(time)} 秒。` +
        (rows.length > 1 ? "若为独立截图，请在下次测试中用 screenshots.json 声明步骤，勿同时写入 frame-index.tsv。" : ""));
    }
  }
  if (expectedCount !== undefined && rows.length !== expectedCount) throw new Error("序列帧数量或文件名与本轮索引不一致。");
  if (mismatch) throw mismatch;
  return rows.length;
}

/** A single screenshot is already the deliverable. Multiple rendered PNGs form a GIF directly, with no screen recorder or intermediate video. */
export async function encodeSequence(dir: string, report?: (audit: Awaited<ReturnType<typeof inspectVisual>>) => void, output = dir, signal?: AbortSignal): Promise<UnityImageFormat> {
  signal?.throwIfAborted();
  const index = join(dir, "frame-index.tsv"), frames = join(dir, "frames");
  if (!(await lstat(frames)).isDirectory()) throw new Error("序列帧目录无效。");
  const entries = await readdir(frames, { withFileTypes: true });
  // A standalone screenshot has no timeline. If an index is supplied, even a one-frame index must be valid.
  const indexed = await lstat(index).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  const labels = screenshotLabels(dir);
  if (labels && indexed) throw new Error("独立截图 screenshots.json 和连续帧 frame-index.tsv 不能同时提交。");
  if (!indexed && !labels && entries.length !== 1) throw new Error("多张独立截图须提供 screenshots.json 步骤名称数组，连续帧须提供 frame-index.tsv。");
  if (indexed) await regularFile(index);
  const count = labels?.length ?? (indexed ? entries.length : 1);
  const actual = new Set(entries.filter((entry) => entry.isFile()).map((entry) => entry.name));
  if (entries.length !== count || Array.from({ length: count }, (_, i) => `frame-${String(i).padStart(4, "0")}.png`).some((name) => !actual.has(name))) {
    throw new Error("序列帧数量或文件名与本轮索引不一致。");
  }
  if (indexed) validateSequenceIndex(await readFile(index, "utf8"), count);
  if (labels) {
    const audit = await inspectScreenshots(dir, labels, { signal, output });
    report?.(audit);
    return "png";
  }
  const format = count === 1 ? "png" : "gif";
  const partial = join(output, "runtime.partial." + format);
  if (format === "png") {
    await copyFile(join(frames, "frame-0000.png"), partial, constants.COPYFILE_EXCL);
    await writeFile(join(output, "capture.log"), "已保存本轮原始 PNG 截图。\n");
  } else {
    // Sample only the palette, never the frame indices. A stable palette keeps unchanged UI pixels compressible,
    // without buffering the entire sequence while palettegen waits for EOF.
    const samples = Math.min(16, count);
    const picks = Array.from({ length: samples }, (_, i) => Math.round(i * (count - 1) / (samples - 1)));
    const inputs = picks.flatMap(i => ["-threads", "1", "-i", join(frames, `frame-${String(i).padStart(4, "0")}.png`)]);
    const scale = (edge: number) => `scale='min(iw,${edge})':'min(ih,${edge})':force_original_aspect_ratio=decrease:flags=area`;
    const filter = picks.map((_, i) => `[${i + 1}:v]`).join("") +
      `concat=n=${samples}:v=1:a=0,${scale(320)},palettegen=stats_mode=full[p];` +
      `[0:v]${scale(720)}[s];[s][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle[out]`;
    const encode = await exec("ffmpeg", ["-nostdin", "-hide_banner", "-n", "-xerror", "-filter_complex_threads", "2", "-threads", "2",
      "-framerate", String(fps), "-start_number", "0", "-i", join(frames, "frame-%04d.png"), ...inputs,
      "-filter_complex", filter, "-map", "[out]", "-frames:v", String(count), "-loop", "0", "-threads", "2", partial],
      { windowsHide: true, timeout: 600_000, maxBuffer: 16 * 1024 * 1024, signal });
    await writeFile(join(output, "capture.log"), encode.stderr, "utf8");
  }
  const audit = await inspectVisual(partial, count, signal);
  signal?.throwIfAborted();
  await rename(partial, join(output, "runtime." + format));
  report?.(audit);
  return format;
}
