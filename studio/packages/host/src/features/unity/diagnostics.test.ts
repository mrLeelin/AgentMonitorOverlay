import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import { expect, it } from "vitest";
import { readUnityRunFile, startupFailure, UnitySearchStartupFailure } from "./diagnostics.js";

function logFile(text: string, cleanup: (fn: () => void) => void) {
  const dir = mkdtempSync(join(tmpdir(), "amo-unity-log-"));
  cleanup(() => removeTempDir(dir));
  const path = join(dir, "tests.xml");
  writeFileSync(path, text);
  return path;
}

const png = "iVBORw0KGgo+" + "A/B+".repeat(180_000) + "AQ==";

it("requires a stalled Search unload or LMDB crash and rejects unrelated or superseded warnings", async ({ onTestFinished }) => {
  const unload = "[Pipeline] Pipeline stopped\nSearchTask 'Build' thread did not stop within 5 seconds.\nUnityEditor.Search.SearchTask:OnBeforeAssemblyReload ()\n";
  const inspect = (text: string) => startupFailure(logFile(text, onTestFinished), "命令超时");
  expect(await inspect(unload)).toBeInstanceOf(UnitySearchStartupFailure);
  expect(await inspect("[Pipeline] Pipeline stopped")).toMatchObject({ message: expect.stringContaining("程序集重载") });
  for (const suffix of ["[Pipeline] Pipeline started (HTTP port 1)", "AMO_RESIDENT_BEGIN id", "AMO_UNITY_CHECK {}",
    "Tests.cs(1,2): error CS0012: missing", "NullReferenceException: actual", "Crash!!!\nUnrelatedPlugin"])
    expect(await inspect(unload + suffix)).not.toBeInstanceOf(UnitySearchStartupFailure);
  expect(await inspect("SearchTask 'Build' thread did not stop within 5 seconds.")).not.toBeInstanceOf(UnitySearchStartupFailure);
});

it.for([[64, "\n"], [76, "\r\n"]] as const)("skips %i-column Base64 in pages, tails and searches without swallowing diagnostics", async ([width, newline], { onTestFinished }) => {
  const rows = [];
  for (let i = 0; i < png.length; i += width) rows.push(png.slice(i, i + width));
  const head = "测试开始\r\n<output><![CDATA[PNG0 ";
  const tail = "FailureCode=123]]></output>\r\n结束❗";
  const image = rows.join(newline);
  const after = Buffer.byteLength(head + image);
  const path = logFile(head + image + tail, onTestFinished);
  for (const offset of [0, 48_742, 120_970, after - 12]) {
    const page = await readUnityRunFile(path, { offset, limit: 256 });
    expect(page.content).toContain("screenshotPaths");
    expect(page.content).not.toMatch(/iVBORw0|A\/B\+|AQ==/);
    if (offset < after - 256) expect(page.nextOffset).toBe(after);
    else expect(page.content).toContain(tail);
  }
  const last = await readUnityRunFile(path, { offset: after, limit: 256 });
  expect(last).toMatchObject({ nextOffset: null, content: tail });
  const tailed = await readUnityRunFile(path, { tail: true, limit: 256 });
  expect(tailed.content).toContain(tail);
  expect(tailed.content).not.toContain("A/B+");
  expect(await readUnityRunFile(path, { query: "A/B+" })).toMatchObject({ matchedLines: 0 });
  expect((await readUnityRunFile(path, { query: "PNG0" })).content).toContain("L2: <output><![CDATA[PNG0 [已跳过");
  expect((await readUnityRunFile(path, { query: "FailureCode" })).content).toContain("L" + (rows.length + 1) + ": FailureCode=123");
  expect(readFileSync(path, "utf8")).toBe(head + image + tail);
});

it("stops at base64 padding even when it falls on a scan boundary", async ({ onTestFinished }) => {
  const tail = "FailureCode=123";
  for (const length of [65_792, 65_793, 65_794, 65_795, 720_016]) {
    const path = logFile("A".repeat(length - 2) + "==" + tail, onTestFinished);
    expect((await readUnityRunFile(path, { offset: 0, limit: 256 })).nextOffset).toBe(length);
    expect((await readUnityRunFile(path, { offset: length, limit: 256 })).content).toBe(tail);
  }
});

it("keeps ordinary multiline logs, short wrapped values and split query matches", async ({ onTestFinished }) => {
  const head = "编译开始\r\n" + ("a".repeat(64) + "\r\n").repeat(15) + "Finished processing\r\n";
  const row = "Assets/Foo.cs(3,1): error CS0246: Unable to resolve symbol\r\n";
  const message = head + row.repeat(120);
  const path = logFile(message, onTestFinished);
  expect(await readUnityRunFile(path, { offset: 0 })).toMatchObject({ content: message, nextOffset: null });
  const split = "x\n".repeat(32_766) + "FailureCode=123\r\n后续信息";
  const another = logFile(split, onTestFinished);
  expect(await readUnityRunFile(another, { query: "failurecode" })).toMatchObject({ matchedLines: 1, content: "L32767: FailureCode=123" });
});

it("preserves diagnostic lines following a complete unpadded image row", async ({ onTestFinished }) => {
  const payload = ("A/B+".repeat(16) + "\n").repeat(1100);
  for (const diagnostic of ["FAIL", "FailureCode=123"]) {
    const path = logFile(payload + diagnostic + "\n", onTestFinished);
    const first = await readUnityRunFile(path, { offset: 0, limit: 256 });
    expect(first.nextOffset).toBe(payload.length - 1);
    expect((await readUnityRunFile(path, { offset: first.nextOffset! })).content).toBe("\n" + diagnostic + "\n");
    expect((await readUnityRunFile(path, { query: diagnostic })).matchedLines).toBe(1);
  }
});

it("masks the final short unpadded row in XML", async ({ onTestFinished }) => {
  const head = "<output><![CDATA[PNG0 ";
  const payload = ("A/B+".repeat(19) + "\r\n").repeat(14) + "A/B+";
  const path = logFile(head + payload + "]]></output>", onTestFinished);
  const first = await readUnityRunFile(path, { offset: 0, limit: 256 });
  expect(first.nextOffset).toBe(head.length + payload.length);
  expect((await readUnityRunFile(path, { query: "A/B+" })).matchedLines).toBe(0);
});

it("jumps across screenshot bytes from the first page or a small interior page and resumes at the XML suffix", async ({ onTestFinished }) => {
  const head = "<test-case>中文\r\n<output><![CDATA[PNG0 ";
  const tail = "]]></output><message>布局失败</message></test-case>";
  const path = logFile(head + png + tail, onTestFinished);
  const nextOffset = Buffer.byteLength(head + png);
  for (const offset of [0, 30_000, nextOffset - 12]) {
    const page = await readUnityRunFile(path, { offset, limit: 256 });
    expect(page.content).toContain("screenshotPaths");
    expect(page.content).not.toMatch(/iVBORw0|A\/B\+|AQ==/);
    if (!offset) expect(page.content).toContain(head);
    if (offset < nextOffset - 256) expect(page.nextOffset).toBe(nextOffset);
    else expect(page.content).toContain(tail);
  }
  expect(await readUnityRunFile(path, { offset: nextOffset })).toMatchObject({ nextOffset: null, truncated: false, content: tail });
  expect(readFileSync(path, "utf8")).toBe(head + png + tail);
});

it("masks inline images in queries and tail reads, including a payload that fills the last page", async ({ onTestFinished }) => {
  const path = logFile("passed\nPNG0 " + png + " end\nPNG1 " + png, onTestFinished);
  const result = await readUnityRunFile(path, { query: "PNG" });
  expect(result).toMatchObject({ matchedLines: 2, nextOffset: null });
  expect(result.content).toContain("L2: PNG0 [已跳过");
  expect(result.content).toContain("] end");
  expect(result.content).not.toContain("iVBORw0");
  for (const options of [{ tail: true }, { offset: png.length + 128 }]) {
    const page = await readUnityRunFile(path, { ...options, limit: 256 });
    expect(page.nextOffset).toBeNull();
    expect(page.content).toContain("screenshotPaths");
    expect(page.content).not.toContain("A/B+");
  }
});

it("reads all diagnostics around nine embedded screenshots without paging through their bytes", async ({ onTestFinished }) => {
  const text = Array.from({ length: 9 }, (_, i) => `PNG${i} ${png}\n`).join("") + "<failure>点击失败</failure>";
  const path = logFile(text, onTestFinished);
  let offset = 0;
  for (let i = 0; i < 9; i++) {
    const page = await readUnityRunFile(path, { offset, limit: 32_000 });
    expect(page.content).toContain(`PNG${i} [已跳过`);
    expect(page.content.length).toBeLessThan(100);
    expect(page.nextOffset).toBeGreaterThan(offset);
    offset = page.nextOffset!;
  }
  expect(await readUnityRunFile(path, { offset })).toMatchObject({ content: "\n<failure>点击失败</failure>", nextOffset: null });
});

it("keeps ordinary text, byte pagination and final partial pages intact", async ({ onTestFinished }) => {
  const text = "Test.Suite ".repeat(23) + "中文错误❗\n".repeat(56);
  const path = logFile(text, onTestFinished);
  let content = "", offset: number | null = 0;
  while (offset !== null) {
    const page = await readUnityRunFile(path, { offset, limit: 256 });
    expect(page.offset).toBe(offset);
    content += page.content;
    offset = page.nextOffset;
  }
  expect(content).toBe(text);
  expect(await readUnityRunFile(path, { offset: Buffer.byteLength(text) })).toMatchObject({ content: "", nextOffset: null });
});
