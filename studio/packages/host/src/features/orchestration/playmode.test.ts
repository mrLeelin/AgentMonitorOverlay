import { expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertPlayModeEntry, assertPlayModeScope, checkPlayModeReport, checkPlayModeSource, pendingRunNotice } from "./playmode.js";

it("preflights count, order, size and binding format without crediting preview data", () => {
  const row = { criterion: "入口", detail: "待运行", status: "unverified" as const };
  const bindingRow = { ...row, criterion: "显示", testEvidence: { isolation: "离线", diffReview: "已核对", binding: { entry: "Panel.Bind", samples: [] } } };
  const checks = [row, bindingRow];
  const observed = JSON.stringify({ entry: "Panel.Bind", samples: ["A", "B"].map(input => ({ input, expected: input, display: input })) });
  const plan = [{ index: 1, observed: "x".repeat(1800) }, { index: 2, observed }];
  checkPlayModeReport(checks, { playModePreview: plan }, true);
  expect(checks[1]?.status).toBe("unverified");
  expect(bindingRow.testEvidence.binding.samples).toHaveLength(0);
  expect(() => checkPlayModeReport(checks, { playModeCheckCount: 1 }, true)).toThrow("playModeCheckCount");
  expect(() => checkPlayModeReport(checks, { playModePreview: [...plan].reverse() }, true)).toThrow("顺序");
  expect(() => checkPlayModeReport(checks, { playModePreview: [plan[0]!, { index: 2, observed: "{}" }] }, true)).toThrow("动态绑定");
  expect(() => checkPlayModeReport(checks, { playModePreview: [{ index: 1, observed: "x".repeat(1801) }, plan[1]!] }, true)).toThrow("1801");
});

it("requires the named PlayMode source in the assigned directory, without treating it as a pass", () => {
  const root = mkdtempSync(join(tmpdir(), "amo-preflight-"));
  try {
    const entry = "Client.Tests.Verify";
    for (const file of [undefined, "../Probe.cs", "missing.cs", ".git/Probe.cs", "C:/Probe.cs"]) {
      expect(() => checkPlayModeSource(root, file, entry)).toThrow();
    }
    writeFileSync(join(root, "Probe.cs"), "namespace Client; class Tests { /* void Verify() */ public IEnumerator Run() { yield break; } }");
    for (const wrong of [entry, "Other.Tests.Run", "Client.Missing.Run", "Client.Tests.Ru"]) {
      expect(() => checkPlayModeSource(root, "Probe.cs", wrong)).toThrow(/入口/);
    }
    expect(checkPlayModeSource(root, "Probe.cs", "Client.Tests.Run")).toContain("未运行");
    expect(() => checkPlayModeSource(root, "missing.cs", "Client.Tests.Run", true)).toThrow(/EditMode.*1 MiB/);
    expect(checkPlayModeSource(root, "Probe.cs", "Client.Tests.Run", true)).toContain("EditMode 源码预检（未运行）");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("accepts no entry for a plain delivery and a qualified entry for a shared candidate only", () => {
  const entry = "Client.Tests.Verify";
  assertPlayModeEntry(undefined, false);
  assertPlayModeScope(undefined, false, false);
  assertPlayModeEntry(entry, true);
  assertPlayModeScope(entry, true, true);
  for (const invalid of [null, 1, "", "Verify", "UnityTests.PlayMode.Verify", "A." + "x".repeat(229)]) {
    expect(() => assertPlayModeEntry(invalid, true)).toThrow("完整");
  }
  expect(() => assertPlayModeEntry(entry, false)).toThrow("acceptanceChecks");
  expect(() => assertPlayModeScope(entry, false, false)).toThrow("总主控");
  expect(() => assertPlayModeScope(undefined, true, true)).toThrow("unityPlayModeTest");
});

it("reminds the lead about deferred runs without interpreting review text", () => {
  const row = { criterion: "打开", status: "unverified" as const, detail: "核对入口" };
  expect(pendingRunNotice([{ ...row, deferTo: "shared" }])).toContain("总主控提交候选");
  expect(pendingRunNotice([{ ...row, deferTo: "shared-unity" }])).toContain("总主控提交候选");
  expect(pendingRunNotice([row])).toBe("");
  expect(pendingRunNotice()).toBe("");
});
