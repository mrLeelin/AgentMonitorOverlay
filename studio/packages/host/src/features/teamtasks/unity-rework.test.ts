import { expect, it } from "vitest";
import { bindingIssues, earlyFailures, earlyFailureEvidence, earlyRework, failureStreak, reworkDocument, reworkInstruction, videoDocument, videoRequirements } from "./unity-rework.js";

it("returns the actual fixture, partial assertions, stack and diagnostic captures without asserting a pass", () => {
  const entry = { file: "Assets/Tests/Probe.cs", method: "Tests.Open" };
  const row = { criterion: "点击", status: "unverified" as const, detail: "待实测" };
  const checks = [{ index: 1, passed: true, observed: "面板已打开" }, { index: 2, passed: false, observed: "未关闭" }];
  const message = earlyFailureEvidence(entry, [row, row, row], { checks, complete: false, protocolError: "缺少 COMPLETE",
    diagnostics: { category: "nunit", summary: "清理失败", details: ["Probe.cs:72", "token=private"] },
    diagnosticPaths: ["frames/001.png"] }, "清理失败");
  for (const part of ["Tests.Open", "通过 1，失败 2，无有效回执 3", "未关闭", "缺少 COMPLETE", "Probe.cs:72", "同轮诊断图", "frames/001.png"])
    expect(message).toContain(part);
  expect(message).not.toContain("private");
  const cleanup = earlyFailureEvidence(entry, [row], { checks: checks.slice(0, 1), complete: true }, "Shutdown");
  expect(cleanup).toContain("本轮未通过");
  expect(cleanup).toContain("Shutdown");
  expect(cleanup).toContain("无可核实");
});

it("distinguishes a passing assertion from incomplete binding evidence even with a nonempty run message", () => {
  const entry = { file: "Assets/Tests/Probe.cs", method: "Tests.Open" };
  const check = { criterion: "绑定", status: "unverified" as const, detail: "待实测", testEvidence: {
    isolation: "离线", diffReview: "已核对", binding: { entry: "Panel.Bind", samples: [] } } };
  const observed = JSON.stringify({ entry: "Panel.Bind", samples: [{ input: "A" }] });
  const message = earlyFailureEvidence(entry, [check], { checks: [{ index: 1, passed: true, observed }], complete: true,
    screenshotPaths: ["steps/1.png"] }, "运行结束");
  expect(message).toContain("运行断言 CHECK 通过 1");
  expect(message).toContain("绑定证据未通过 CHECK 1 samples 仅 1 组");
  expect(message).toContain("缺 expected、display");
  expect(message).toContain("steps/1.png");
  expect(message).toContain("运行结束");
});

it("keeps an escalated failure across manager returns without counting an environmental hold or duplicate", () => {
  const base = { jobId: "job", termId: "term", generation: 1, method: "Panel.Show", file: "Panel.cs" };
  const row = (candidateId: string, state: "failed" | "blocked" | "passed", failure?: "test" | "fixture" | "review") =>
    ({ state: "returned" as const, planePlanHash: "plan", earlyUnity: { ...base, state, failure, candidateId } });
  const rows = [row("legacy", "failed"), row("test", "failed", "test"), row("environment", "blocked"),
    row("meta", "blocked", "fixture"), row("duplicate", "blocked"), row("rejected", "passed", "review")];
  const count = (history: Parameters<typeof earlyFailures>[0]) => earlyFailures(history, "job", "plan");
  expect(count(rows.slice(0, 3))).toBe(2);
  expect(earlyRework(count(rows.slice(0, 5)))).toContain("整体核对");
  expect(count(rows)).toBe(4);
  expect(earlyRework(count(rows))).toContain("独立只读复核");
  expect(count([...rows, { ...row("pass", "passed"), state: "accepted" }])).toBe(0);
  expect(earlyFailures(rows, "other", "plan")).toBe(0);
  expect(earlyFailures(rows, "job", "other")).toBe(0);
});

it("uses individual screenshot ordinals for steps, keeping motion and overlap checks for continuous frames", () => {
  const checks = ["打开", "刷新"].map(videoStep => ({ criterion: videoStep, videoStep, status: "unverified" as const, detail: "待测" }));
  const ranges = checks.map(({ videoStep }, i) => ({ index: i + 1, first: i, last: i, observed: videoStep + "后数量符合预期" }));
  const audit = { frames: 2, changes: "Ag==", warnings: [], screenshots: checks.map(({ videoStep }) => ({ label: videoStep, sha256: "a".repeat(64) })) };
  expect(videoDocument(checks, 2, ranges, audit)).toContain("独立截图 1–1");
  expect(() => videoDocument(checks, 2, ranges, { ...audit, screenshots: undefined })).toThrow(/连续动作/);
  expect(() => videoDocument(checks, 2, [ranges[0]!, { ...ranges[1]!, first: 0 }], audit)).toThrow(/不重叠/);
});

it("accepts a single real screenshot for a visible step, keeping missing or out-of-range evidence blocked", () => {
  const checks = [{ criterion: "弹窗状态", videoStep: "点击后显示弹窗", status: "unverified" as const, detail: "待测" }];
  const range = { index: 1, first: 0, last: 0, observed: "弹窗标题已显示" };
  const audit = { frames: 1, changes: "AA==", warnings: [] };
  expect(videoDocument(checks, 1, [range], audit)).toContain("本轮截图 · 弹窗标题已显示");
  expect(() => videoDocument(checks, 1, [], audit)).toThrow();
  expect(() => videoDocument(checks, 1, [{ ...range, last: 1 }], audit)).toThrow();
  expect(() => videoDocument(checks, 1, [range], { ...audit, warnings: [{ first: 0, last: 0, issue: "flat" }] })).toThrow(/visualReview/);
});

it("requires an explicit review of flagged frames even without declared steps, and checks motion inside each step", () => {
  const audit = { frames: 10, changes: Buffer.from([0b00010010, 0]).toString("base64"), warnings: [{ issue: "white" as const, first: 2, last: 6 }] };
  const checks = [{ criterion: "按下", videoStep: "点击", status: "unverified" as const, detail: "待测" }];
  const step = [{ index: 1, first: 4, last: 9, observed: "按钮" }];
  expect(() => videoDocument([], 10, undefined, audit)).toThrow(/2–6/);
  expect(() => videoDocument(checks, 10, step, audit, "2–6 白色")).toThrow(/4–9/);
  expect(videoDocument(checks, 10, step, audit, "2–6 设计白色，4–9 静态确认")).toContain("静态确认");
  expect(() => videoDocument(checks, 10, step, audit, "2 6 4 9")).toThrow(/visualReview/);
  expect(() => videoDocument(checks, 12, step, audit)).toThrow(/帧数/);
  expect(videoDocument(checks, 10, [{ ...step[0]!, first: 3 }], { ...audit, warnings: [] })).toContain("按钮");
});

it("requires each visual action in order on this recording without assigning ranges to static checks", () => {
  const check = { criterion: "测试", status: "unverified" as const, detail: "待测" };
  const checks = [{ ...check, videoStep: "开启" }, check, { ...check, videoStep: "合成" }];
  expect(videoRequirements(checks)).toEqual([{ index: 1, step: "开启" }, { index: 3, step: "合成" }]);
  const a = { index: 1, first: 0, last: 15, observed: "按钮可见" }, b = { index: 3, first: 16, last: 29, observed: "拖动升级" };
  expect(videoDocument(checks, 30, [a, b])).toContain("第 16–29 帧（1.07–1.93 秒）");
  expect(videoDocument([check])).toBe("");
  expect(() => videoDocument(checks, undefined, [a, b])).toThrow(/frame-index/);
  for (const invalid of [[b, a], [a], [a, a], [a, { ...b, last: 30 }], [a, { ...b, first: 15 }], [a, { ...b, last: 16 }], [a, { ...b, observed: "" }]])
    expect(() => videoDocument(checks, 30, invalid)).toThrow();
});

it("counts rejected evidence after NUnit success, ignoring other plans and environmental retries", () => {
  const reports = ["A", "B", "C", "D"].map(docId => ({ docId, passed: docId === "C", planHash: docId === "D" ? "other" : "current" }));
  expect(failureStreak(reports, "current", ["A", undefined, "B", "D"], true)).toBe(3);
  expect(failureStreak(reports, "current", ["A", "B", "C", "D"], false)).toBe(0);
});

it("pinpoints each short binding name or plain text and preserves the original requirements", () => {
  const check = { criterion: "入口", status: "unverified" as const, detail: "待验证",
    testEvidence: { isolation: "离线", diffReview: "已核对", binding: { entry: "Panel.Bind", samples: [] } } };
  const rows = [{ index: 1, observed: '{"entry":"Bind"}' }, { index: 2, observed: "passed" },
    { index: 3, observed: '{"entry":"Panel.Bind","samples":[]}' }];
  expect(bindingIssues([check, check, check], rows)).toEqual([
    expect.stringMatching(/CHECK 1 .*Panel.Bind/), expect.stringMatching(/CHECK 2 .*JSON/), expect.stringMatching(/CHECK 3 .*samples/),
  ]);
});

it("escalates different failures cumulatively and records review before more rework", () => {
  expect(reworkInstruction(1)).toBe("");
  expect(reworkInstruction(2)).toContain("后续依赖");
  expect(reworkDocument(2)).toBe("");
  expect(() => reworkDocument(3)).toThrow("fixture");
  const review = { fixture: "服务注册", resources: "字体回退", timing: "按动画相位", reporting: "逐项核对" };
  expect(reworkDocument(3, review)).toContain("字体回退");
  expect(() => reworkDocument(4, review)).toThrow("independent");
  expect(reworkInstruction(4)).toContain("先保存失败报告，再安排独立只读复核");
  expect(reworkInstruction(4)).toContain("报告前不要新建任务卡");
  expect(reworkDocument(5, { ...review, independent: "只读复核，检查终点帧" })).toContain("检查终点帧");
});
