import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, parse, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { UNITY_PLAYMODE_TEST_NAME } from "@amo-studio/protocol";
import type { UnityLaunch } from "./shared-process.js";
import { watchUnityBuild, type UnityBuildFailure } from "./diagnostics.js";

const exec = promisify(execFile);
const methodPrefix = "UnityTests.PlayMode.";
const fps = 15;

export function sequenceTestName(method?: string): string | undefined {
  if (!method?.startsWith(methodPrefix) && method !== "UnityTests.PlayMode") return;
  const test = method.slice(methodPrefix.length);
  if (!UNITY_PLAYMODE_TEST_NAME.test(test)) throw new Error("序列帧验收须指定完整的 PlayMode 测试名称。");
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

export async function runSequenceEditor(dir: string, spec: UnityLaunch, test: string | undefined, started: (pid: number) => Promise<void>): Promise<void> {
  if ((await readdir(dir)).some((name) => name !== "launch.json" && name !== "owner.json")) throw new Error("本轮运行目录已有测试或录制产物，请重新排队。");
  const cwd = await ensureUnityShortPath(spec.cwd);
  await runEditor(dir, spec, cwd, test, started);
}

/** Standard read-only launch environment injected into shared Unity acceptance runs. */
export function sequenceEditorEnv(dir: string, spec: Pick<UnityLaunch, "runId" | "commit">, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const evidenceDir = resolve(dir);
  return {
    ...baseEnv,
    AMO_UNITY_EVIDENCE_DIR: evidenceDir,
    AMO_UNITY_RUN_ID: spec.runId ?? basename(evidenceDir),
    AMO_UNITY_COMMIT: spec.commit,
  };
}

export function sequenceEditorArgs(dir: string, spec: UnityLaunch, cwd: string, test?: string) {
  const parameters = { $project: cwd, $log: join(dir, "editor.log"), $target: spec.buildTarget, $test: test,
    $results: join(dir, "tests.xml"), $method: spec.method };
  return spec.recipe.args.map(arg => {
    if (!arg.startsWith("$")) return arg;
    const value = parameters[arg as keyof typeof parameters];
    if (!value) throw new Error("Unity 验证模式与测试方法不匹配。");
    return value;
  });
}

async function runEditor(dir: string, spec: UnityLaunch, cwd: string, test: string | undefined, started: (pid: number) => Promise<void>): Promise<void> {
  const compile = spec.recipe.kind === "compile";
  const args = sequenceEditorArgs(dir, spec, cwd, test);
  const checkBuild = watchUnityBuild(dir, cwd, Date.now());
  const editor = spawn(spec.editor, args, { cwd, windowsHide: true, stdio: "ignore", env: sequenceEditorEnv(dir, spec) });
  let failure: UnityBuildFailure | undefined, checking: Promise<void> | undefined;
  const inspect = () => checking ??= checkBuild().then((problem) => {
    if (!problem) return;
    failure = problem;
    // Only stop the batch child we launched, after Unity explicitly refused to enter PlayMode.
    if (editor.exitCode === null && editor.signalCode === null) editor.kill();
  }).catch(() => {}).finally(() => { checking = undefined; });
  const monitor = setInterval(inspect, 5000);
  let expired = false;
  const timeout = setTimeout(() => { expired = true; editor.kill(); }, 45 * 60_000);
  const exit = new Promise<void>((accept, reject) => {
    editor.once("error", reject);
    editor.once("exit", (code, signal) => {
      if (expired) reject(new Error(compile ? "Unity 编译超时。" : "Unity PlayMode 测试超时。"));
      else if (code !== 0) reject(new Error(compile ? `Unity 编译退出码为 ${code ?? signal}，请查看 Editor 日志。` : `Unity PlayMode 测试退出码为 ${code ?? signal}，请查看 tests.xml 和 Editor 日志。`));
      else accept();
    });
  });
  try {
    await Promise.all([exit, editor.pid ? started(editor.pid) : Promise.resolve()]);
  } catch (error) {
    await checking;
    if (!failure && editor.exitCode !== null) await inspect();
    throw failure ?? error;
  } finally {
    clearInterval(monitor);
    clearTimeout(timeout);
    if (editor.pid && editor.exitCode === null && editor.signalCode === null) editor.kill();
    await exit.catch(() => {});
  }
}

export async function verifySequenceResults(path: string, test: string): Promise<void> {
  await regularFile(path);
  // XML arrives from Unity's NUnit runner and may contain arbitrary CDATA/log text. Compare XML elements only.
  const inspect = `$ErrorActionPreference = 'Stop'
$settings = New-Object System.Xml.XmlReaderSettings
$settings.DtdProcessing = 'Prohibit'
$settings.XmlResolver = $null
$settings.MaxCharactersInDocument = 67108864
$reader = [System.Xml.XmlReader]::Create($env:AMO_NUNIT_RESULT_PATH, $settings)
try {
  $xml = New-Object System.Xml.XmlDocument
  $xml.XmlResolver = $null
  $xml.Load($reader)
  $root = $xml.DocumentElement
  $cases = $root.SelectNodes('.//test-case')
  if ($root.Name -cne 'test-run' -or $root.GetAttribute('result') -cne 'Passed' -or
      $root.GetAttribute('total') -ne '1' -or $root.GetAttribute('passed') -ne '1' -or $cases.Count -ne 1 -or
      $cases[0].GetAttribute('fullname') -cne $env:AMO_NUNIT_TEST_NAME -or $cases[0].GetAttribute('result') -cne 'Passed' -or
      !$cases[0].SelectSingleNode("ancestor::test-suite/properties/property[@name='platform' and @value='PlayMode']")) { exit 2 }
} finally { $reader.Dispose() }`;
  try {
    await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", inspect], {
      windowsHide: true, timeout: 30_000, env: { ...process.env, AMO_NUNIT_RESULT_PATH: resolve(path), AMO_NUNIT_TEST_NAME: test },
    });
  } catch { throw new Error(`本轮 tests.xml 未证实指定 PlayMode 用例单独通过：${test}`); }
}

export function validateSequenceIndex(index: string): number {
  const [header, ...rows] = index.trimEnd().split(/\r?\n/);
  if (header?.replace(/^\uFEFF/, "").split("\t").slice(0, 3).join("\t") !== "index\tunityFrame\tseconds" || rows.length < 2) {
    throw new Error("序列帧索引缺少表头或连续画面。");
  }
  let first = 0;
  for (const [i, line] of rows.entries()) {
    const [order, frame, time] = line.split("\t");
    if (order !== String(i) || !frame || !/^\d+$/.test(frame) || !Number.isSafeInteger(Number(frame)) || !time || !/^\d+(?:\.\d+)?$/.test(time)) {
      throw new Error(`第 ${i + 1} 行序列帧索引无效。`);
    }
    if (!i) first = Number(frame);
    if (Number(frame) !== first + i * 4 || Math.abs(Number(time) - i / fps) > 0.000001) {
      throw new Error(`第 ${i + 1} 行序列帧与 60 Hz 模拟、15 fps 采样不符。`);
    }
  }
  return rows.length;
}

export async function encodeSequence(dir: string): Promise<void> {
  const index = join(dir, "frame-index.tsv"), frames = join(dir, "frames");
  await regularFile(index);
  const count = validateSequenceIndex(await readFile(index, "utf8"));
  if (!(await lstat(frames)).isDirectory()) throw new Error("序列帧目录无效。");
  const entries = await readdir(frames, { withFileTypes: true });
  const actual = new Set(entries.filter((entry) => entry.isFile()).map((entry) => entry.name));
  if (entries.length !== count || Array.from({ length: count }, (_, i) => `frame-${String(i).padStart(4, "0")}.png`).some((name) => !actual.has(name))) {
    throw new Error("序列帧数量或文件名与本轮索引不一致。");
  }
  const partial = join(dir, "runtime.partial.mp4");
  const options = { windowsHide: true, timeout: 10 * 60_000, maxBuffer: 16 * 1024 * 1024 };
  // Measure decoded source frames before compression so codec noise in a static image cannot qualify as movement.
  const stats = "format=yuv420p,signalstats,metadata=print:key=lavfi.signalstats.YMAX,metadata=print:key=lavfi.signalstats.YDIF";
  const encode = await exec("ffmpeg", ["-nostdin", "-hide_banner", "-n", "-xerror", "-framerate", String(fps), "-start_number", "0",
    "-i", join(frames, "frame-%04d.png"), "-map", "0:v:0", "-frames:v", String(count), "-vf", stats, "-an", "-c:v", "libx264", "-threads", "4",
    "-pix_fmt", "yuv420p", "-movflags", "+faststart", partial], options);
  await writeFile(join(dir, "capture.log"), encode.stderr, "utf8");
  if (![...encode.stderr.matchAll(/lavfi\.signalstats\.YMAX=([\d.]+)/g)].some((m) => Number(m[1]) > 24) ||
      ![...encode.stderr.matchAll(/lavfi\.signalstats\.YDIF=([\d.eE+-]+)/g)].some((m) => Number(m[1]) > 0)) {
    throw new Error("序列帧没有可核对的可见运动。");
  }
  const decode = await exec("ffmpeg", ["-nostdin", "-hide_banner", "-xerror", "-progress", "pipe:1", "-i", partial,
    "-map", "0:v:0", "-an", "-f", "null", "-"], options);
  if (Number([...decode.stdout.matchAll(/^frame=(\d+)\r?$/gm)].at(-1)?.[1]) !== count) throw new Error("录像解码后的帧数与本轮索引不一致。");
  await rename(partial, join(dir, "runtime.mp4"));
}
