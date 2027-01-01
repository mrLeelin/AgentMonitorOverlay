import { expect, it } from "vitest";
import { bindingIssues, earlyFailures, earlyRework, failureStreak, reworkDocument, reworkInstruction, videoDocument, videoRequirements } from "./unity-rework.js";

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
