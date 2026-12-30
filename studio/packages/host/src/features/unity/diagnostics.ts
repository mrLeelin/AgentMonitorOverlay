import { createReadStream } from "node:fs";
import { open, stat, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { PlaneUnityRun } from "@amo-studio/protocol";
import { UNITY_CHECK } from "../../plugins/unity-checks.js";
import type { RunLogPage, UnityFailureDiagnostics } from "../verification/order-contract.js";

export class UnityBuildFailure extends Error {}
// Only the resident handshake can issue this error, before sending the test script.
export class UnitySearchStartupFailure extends UnityBuildFailure {}

// The shared Library survives runs. Only consult a fresh Bee log after this Editor reports a broken build.
export function watchUnityBuild(dir: string, project: string, started: number, path = join(dir, "editor.log"), offset = 0,
  onRefresh?: (stage: "refresh" | "refreshed") => void, onActivity?: (updated: number, activity: string | undefined, imports: number) => void) {
  let pending = "", broken = false, blocked = false, imports = 0;
  return async (): Promise<UnityBuildFailure | undefined> => {
    const { size, mtimeMs } = await stat(path);
    if (size <= offset) return;
    let activity: string | undefined;
    const stream = createReadStream(path, { start: offset, end: size - 1, encoding: "utf8" });
    for await (const chunk of stream) {
      const lines = (pending + chunk).split(/\r?\n/);
      pending = lines.pop()!.slice(-512);
      for (const line of lines) {
        if (onRefresh && line === "Application.AssetDatabase Initial Refresh Start") onRefresh("refresh");
        if (onRefresh && line === "Application.AssetDatabase Initial Refresh End") onRefresh("refreshed");
        // Only send known event names and counts to the UI. Editor output can contain private paths and arguments.
        if (onActivity) {
          if (line === "Application.AssetDatabase Initial Refresh Start") activity = "开始首次资源刷新";
          else if (line === "Application.AssetDatabase Initial Refresh End") activity = "首次资源刷新完成";
          else if (line.startsWith("Start importing ")) { imports++; activity = "开始导入资源"; }
          else if (line.startsWith("[ScriptCompilation] Requested script compilation")) activity = "请求编译脚本";
          else if (line.startsWith("AssetDatabase: script compilation time:")) activity = "脚本编译结束";
          else if (line.startsWith("Asset Pipeline Refresh ") && line.includes("Total:")) activity = "一轮资源刷新结束";
          else if (line.startsWith("Begin MonoManager ReloadAssembly")) activity = "开始重载程序集";
          else if (line.startsWith("Initializing Unity extensions:")) activity = "初始化 Unity 扩展";
        }
        // Bee has already refused this invocation. Never try to kill the PID printed in the log.
        if (/^bee_backend: error: More than one copy of bee_backend running in .+ -- PID \d+ waiting\s*$/.test(line))
          return new UnityBuildFailure("Unity 编译工具 Bee 报告同一工程有多个实例，编译未启动。已停止本轮，请等上轮编译退出后重试。");
        if (line.startsWith("Internal build system error.") && line.includes("BuildFinishedMessage")) broken = true;
        if (broken && line === "All compiler errors have to be fixed before you can enter playmode!") blocked = true;
      }
    }
    offset = size;
    onActivity?.(Math.floor(mtimeMs), activity, imports);
    if (!blocked) return;
    const bee = join(project, "Library", "Bee", "tundra.log.json");
    const info = await stat(bee).catch(() => undefined);
    if (info && info.mtimeMs >= started && info.isFile()) {
      const input = createReadStream(bee, { encoding: "utf8", end: info.size - 1 });
      let tail = "";
      try {
        for await (const chunk of input) {
          const text = tail + chunk;
          if (/Out of memory\.|0x800705AF|0x8007000E/i.test(text)) {
            return new UnityBuildFailure("系统可用内存不足，Unity 编译中断，测试未开始。请先保存工作，关闭闲置的 Unity 或其他高内存程序。在任务管理器的「性能 → 内存」确认已提交内存有余量后，回到工单让机器人重试本版。");
          }
          tail = text.slice(-32);
        }
      } catch { /* Bee can exit without flushing the build log. */ }
    }
    return new UnityBuildFailure("Unity 构建进程异常中断，测试未开始。请检查可用内存、磁盘空间和 Unity 日志，恢复后回到工单重试本版。");
  };
}


const COMPILE_ERROR = /\berror CS\d+:/;
const ENV_ERROR = /DirectoryNotFoundException:.*(?:amo-unity-|Library[\\/]Bee|\.mvfrm)|Multiple Unity instances cannot open the same project|Another Unity instance is running/i;
const RUNTIME_ERROR = /\b(?:AssertionException|NullReferenceException|MissingReferenceException|ArgumentException|InvalidOperationException|KeyNotFoundException|DirectoryNotFoundException|FileNotFoundException|UnityException)\b/;

function decodeXml(text: string): string {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .trim();
}

function clamp(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max - 1) + "…";
}

function pushUnique(list: string[], seen: Set<string>, key: string, value: string, maxItems: number, maxLineLength = 260): void {
  const normKey = key.replace(/\s+/g, " ").trim();
  const cleaned = clamp(value.replace(/\s+/g, " ").trim(), maxLineLength);
  if (!normKey || !cleaned || seen.has(normKey) || list.length >= maxItems) return;
  seen.add(normKey);
  list.push(cleaned);
}

async function readNunitFailure(testsXmlPath: string, platform: string): Promise<{ details: string[]; empty: boolean } | undefined> {
  const info = await stat(testsXmlPath).catch(() => null);
  if (!info?.isFile() || !info.size) return;
  const handle = await open(testsXmlPath, "r").catch(() => null);
  if (!handle) return;
  let xml = "";
  try {
    const length = Math.min(info.size, 2 * 1024 * 1024);
    const buf = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buf, 0, length, 0);
    xml = buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
  const total = /<test-run\b[^>]*\btotal="(\d+)"/.exec(xml)?.[1];
  if (total === "0") return { details: ["tests.xml 显示匹配并执行的 " + platform + " 用例数为 0（请检查测试全名、程序集或 .meta GUID）。"], empty: true };
  const details: string[] = [];
  const seen = new Set<string>();
  const caseRegex = /<test-case\b[^>]*\bresult="Failed"[^>]*>([\s\S]*?)<\/test-case>/g;
  for (const match of xml.matchAll(caseRegex)) {
    const openTag = match[0].slice(0, match[0].indexOf(">") + 1);
    const fullname = /\bfullname="([^"]+)"/.exec(openTag)?.[1];
    const body = match[1] ?? "";
    const msg = /<message>([\s\S]*?)<\/message>/.exec(body)?.[1];
    const stack = /<stack-trace>([\s\S]*?)<\/stack-trace>/.exec(body)?.[1];
    if (fullname) { const v = decodeXml(fullname); pushUnique(details, seen, v, v, 8, 260); }
    if (msg) {
      for (const line of decodeXml(msg).split(/\r?\n/).slice(0, 4)) pushUnique(details, seen, line, line, 8, 260);
    }
    if (stack) {
      for (const line of decodeXml(stack).split(/\r?\n/).slice(0, 3)) pushUnique(details, seen, line, line, 8, 260);
    }
    if (details.length >= 6) break;
  }
  if (!details.length) return;
  return { details, empty: false };
}

async function scanEditorLog(logPath: string, checkedRows = false) {
  const info = await stat(logPath).catch(() => null);
  if (!info?.isFile() || !info.size) return;
  const compile: string[] = [];
  const environment: string[] = [];
  const runtime: string[] = [];
  let exceptionLines = 0, firstException: string | undefined;
  let stopped = false, searchBlocked = false, unloading = false, crash = false, merging = false, testMarker = false;
  const seenCompile = new Set<string>(), seenEnv = new Set<string>(), seenRuntime = new Set<string>();
  const stream = createReadStream(logPath, { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    let lineNo = 0;
    for await (const raw of lines) {
      lineNo++;
      // Once the runner verified the CHECK envelopes, their observed strings are sample data.
      if (checkedRows && raw.startsWith(UNITY_CHECK)) continue;
      const line = raw.trim();
      if (!line) continue;
      if (line.startsWith("[Pipeline] Pipeline started")) stopped = searchBlocked = unloading = false;
      if (line === "[Pipeline] Pipeline stopped") stopped = true;
      if (stopped && /^SearchTask 'Build' thread did not stop within \d+ seconds\./.test(line)) searchBlocked = true;
      if (searchBlocked && line.startsWith("UnityEditor.Search.SearchTask") && line.includes(":OnBeforeAssemblyReload")) unloading = true;
      if (line === "Crash!!!" || line === "Native Crash Reporting") crash = true;
      if (crash && /(?:LMDBIndexStorage::MergeArtifactsBatch|UnityEditor\.Search\.LMDBIndexStorage:.*MergeArtifacts)/.test(line)) merging = true;
      if (/^AMO_(?:RESIDENT_|UNITY_(?:RUN_READY|CHECK |RUN_COMPLETE))/.test(line)) testMarker = true;
      if (COMPILE_ERROR.test(line)) {
        pushUnique(compile, seenCompile, line, `L${lineNo}: ${line}`, 10, 260);
      } else if (ENV_ERROR.test(line)) {
        pushUnique(environment, seenEnv, line, `L${lineNo}: ${line}`, 6, 260);
      } else if (RUNTIME_ERROR.test(line)) {
        exceptionLines++;
        firstException ??= RUNTIME_ERROR.exec(line)?.[0];
        pushUnique(runtime, seenRuntime, line, `L${lineNo}: ${line}`, 6, 260);
      }
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  return { compile, environment, runtime, exceptionLines, firstException, testMarker, crash, merging, unloading, stopped };
}

/** Inspect only the log sealed for this handshake. A stale warning followed by a new listener is not a stall. */
export async function startupFailure(logPath: string, fallback: string): Promise<UnityBuildFailure> {
  const log = await scanEditorLog(logPath);
  if (!log || log.testMarker || log.compile.length || log.environment.length || log.runtime.length) return new UnityBuildFailure(fallback);
  if (log.merging) return new UnitySearchStartupFailure("Unity Search 合并 LMDB 索引时崩溃，尚未发送测试命令。");
  if (log.crash) return new UnityBuildFailure("后台 Unity 在测试前崩溃，请查看本轮 Editor 日志。");
  if (log.unloading) return new UnitySearchStartupFailure("程序集重载时 Unity Search 索引线程未能及时退出，Pipeline 未恢复，尚未发送测试命令。");
  return new UnityBuildFailure(log.stopped ? "后台 Unity 在程序集重载后未恢复 Pipeline 连接，测试未启动。" : fallback);
}

// Count lines, not distinct failures. Import-time plug-ins can repeatedly throw before
// their own configuration is imported. Keep that evidence separate from the test log.
export async function inspectInitialImport(dir: string) {
  const log = await scanEditorLog(join(dir, "editor.log"));
  if (!log) throw new UnityBuildFailure("未取得本次预热的 Editor 日志。");
  if (log.compile.length || log.environment.length) throw new UnityBuildFailure("预热日志包含编译或环境错误，请查看预热日志。");
  return { exceptionLines: log.exceptionLines, firstException: log.firstException };
}

/** Extract concise compile/NUnit/environment failure details from a Unity run directory for leads and status notices. */
export async function readUnityFailureDiagnostics(dir: string, mode?: PlaneUnityRun["mode"], checkedRows = false): Promise<UnityFailureDiagnostics | undefined> {
  const platform = mode === "editmode" ? "EditMode" : mode === "compile" ? "NUnit" : "PlayMode";
  const [nunit, log] = await Promise.all([
    readNunitFailure(join(dir, "tests.xml"), platform),
    scanEditorLog(join(dir, "editor.log"), checkedRows),
  ]);
  if (log?.compile.length) {
    const details = log.compile;
    return { category: "compile", details, summary: clamp(`Unity 脚本编译失败：\n${details.slice(0, 6).join("\n")}`, 900) };
  }
  if (nunit && !nunit.empty && nunit.details.length) {
    return { category: "nunit", details: nunit.details, summary: clamp(`${platform} 用例失败 · ${nunit.details.slice(0, 6).join("\n")}`, 900) };
  }
  if (log?.environment.length) {
    return { category: "environment", details: log.environment, summary: clamp(`共享 Unity 环境异常：\n${log.environment.slice(0, 4).join("\n")}`, 900) };
  }
  if (nunit?.empty) {
    return { category: "nunit", details: nunit.details, summary: clamp(nunit.details.join("\n"), 900) };
  }
  if (log?.runtime.length) {
    return { category: "unknown", details: log.runtime, summary: clamp(`Unity 运行异常：\n${log.runtime.slice(0, 5).join("\n")}`, 900) };
  }
  return undefined;
}

// Only MCP log previews go through this path. Keep original evidence intact for the reviewer.
const ENCODED_MIN = 1024;
const LOG_OVERLAP = ENCODED_MIN + 256; // Also covers a partial first/last row and CRLFs.
const LOG_CHUNK = 64 * 1024;
const OMITTED = "[已跳过疑似 Base64 长串。请用 status 的 screenshotPaths 查看截图，勿将图片写入日志。]";

// Walk fixed-width MIME/PEM rows iteratively. Don't join arbitrary lines of log text,
// or consume diagnostics immediately following the last '=' of a padded image.
function* encodedBlocks(text: string) {
  const word = /[A-Za-z0-9+/]+={0,2}/g, row = /\r?\n([A-Za-z0-9+/]+={0,2})/y;
  let match: RegExpExecArray | null;
  while ((match = word.exec(text))) {
    const width = match[0].length;
    let size = width;
    if ((width === 64 || width === 76) && !match[0].endsWith("=")) {
      for (;;) {
        row.lastIndex = word.lastIndex;
        const next = row.exec(text)?.[1];
        if (!next || next.length > width || next.length % 4) break;
        const padded = next.endsWith("=");
        // After a full unpadded row, a new log line such as FAIL or FailureCode=123
        // can also look like a valid short Base64 suffix. Prefer preserving the diagnostic.
        if (next.length < width && (/^[A-Z]{4,12}$/.test(next) && !/[<\]]/.test(text[row.lastIndex] ?? "") ||
            /^[A-Za-z][A-Za-z0-9]*=$/.test(next) && /\d/.test(text[row.lastIndex] ?? ""))) break;
        // A shorter, unpadded final row must end at a line or XML boundary.
        if (next.length < width && !padded && row.lastIndex < text.length && !/[\r\n<\]]/.test(text[row.lastIndex]!)) break;
        word.lastIndex = row.lastIndex;
        size += next.length;
        if (padded || next.length < width) break;
      }
    }
    if (size >= ENCODED_MIN) yield { start: match.index, end: word.lastIndex };
  }
}

// Probe both boundaries, including for 256-byte requests inside a screenshot.
// latin1 indexes bytes one-to-one; decode only the retained text as UTF-8.
async function logWindow(handle: FileHandle, total: number, start: number, limit: number) {
  const base = Math.max(0, start - LOG_OVERLAP);
  const buf = Buffer.alloc(Math.min(total, start + limit + LOG_OVERLAP) - base);
  const { bytesRead } = await handle.read(buf, 0, buf.length, base);
  const raw = buf.toString("latin1", 0, bytesRead);
  const from = start - base;
  let to = Math.min(from + limit, bytesRead);
  while (to > from && to < bytesRead && (buf[to]! & 0xc0) === 0x80) to--;
  if (to === from) to = Math.min(from + limit, bytesRead);
  return { buf, raw, base, from, to };
}

async function skipEncodedBlock(handle: FileHandle, offset: number, total: number) {
  while (offset < total) {
    const { raw, base, from, to } = await logWindow(handle, total, offset, LOG_CHUNK);
    let after = from;
    for (const block of encodedBlocks(raw)) {
      if (block.start > from) break;
      if (block.end > from) after = block.end;
    }
    if (after <= to || to <= from) return base + after;
    offset = base + to;
  }
  return offset;
}

async function logPage(handle: FileHandle, total: number, start: number, limit: number, tail: boolean, query: boolean) {
  const { buf, raw, base, from, to } = await logWindow(handle, total, start, limit);
  let first = from;
  if (tail && start > 0) {
    const nl = raw.indexOf("\n", from);
    if (nl >= 0 && nl < to - 1) first = nl + 1;
  }
  let cursor = first, end = base + to, content = "";
  for (const block of encodedBlocks(raw)) {
    if (block.end <= first || block.start >= to) continue;
    content += buf.toString("utf8", cursor, block.start);
    if (!query || block.start >= first) content += OMITTED;
    if (query) {
      // Preserve original line numbers while eliminating the payload from searches.
      content += raw.slice(Math.max(first, block.start), Math.min(to, block.end)).replace(/[^\n]+/g, "");
    } else if (block.end > to) {
      end = await skipEncodedBlock(handle, end, total);
    }
    cursor = block.end;
  }
  content += buf.toString("utf8", cursor, to);
  return { offset: base + first, end, content };
}

async function searchLog(handle: FileHandle, totalBytes: number, query: string, limit: number): Promise<RunLogPage> {
  const needle = query.toLowerCase(), matches: string[] = [];
  let lineNo = 1, matchedLines = 0, contentChars = 0, truncated = false;
  // Keep just a preview and enough of a search suffix for a match across windows.
  let preview = "", suffix = "", found = false;
  for (let start = 0; start < totalBytes;) {
    const { content, end } = await logPage(handle, totalBytes, start, LOG_CHUNK, false, true);
    if (end <= start) break;
    const lines = content.split("\n");
    for (const [i, part] of lines.entries()) {
      const lower = suffix + part.toLowerCase();
      found ||= lower.includes(needle);
      preview += part.slice(0, 401 - preview.length);
      if (i === lines.length - 1 && end < totalBytes) {
        suffix = lower.slice(-needle.length);
        continue;
      }
      if (found) {
        matchedLines++;
        const formatted = "L" + lineNo + ": " + clamp(preview.replace(/\r$/, ""), 400);
        if (matches.length < 80 && contentChars + formatted.length + 1 <= limit) {
          matches.push(formatted);
          contentChars += formatted.length + 1;
        } else truncated = true;
      }
      lineNo++;
      preview = suffix = "";
      found = false;
    }
    start = end;
  }
  return { totalBytes, offset: 0, nextOffset: null, truncated, content: matches.join("\n"), matchedLines };
}

export async function readUnityRunFile(
  path: string,
  options: { offset?: number; limit?: number; tail?: boolean; query?: string } = {},
): Promise<RunLogPage> {
  const limit = Math.max(256, Math.min(options.limit ?? 12_000, 32_000));
  const handle = await open(path, "r");
  try {
    const totalBytes = (await handle.stat()).size;
    if (options.query) return await searchLog(handle, totalBytes, options.query, limit);
    const tail = options.offset === undefined && options.tail !== false;
    const start = tail ? Math.max(0, totalBytes - limit) : Math.min(Math.max(0, options.offset ?? 0), totalBytes);
    const { offset, end, content } = await logPage(handle, totalBytes, start, limit, tail, false);
    const nextOffset = end < totalBytes && end > start ? end : null;
    return { totalBytes, offset, nextOffset, truncated: nextOffset !== null || tail && start > 0, content };
  } finally {
    await handle.close();
  }
}
