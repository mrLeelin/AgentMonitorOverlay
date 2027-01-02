import { expect, it } from "vitest";
import type { Task, TaskAcceptanceCheck, TaskResult } from "@amo-studio/protocol";
import { enforceRequired, orderCriteria, repairChecks, sharedRunCriterion } from "../botdata/task-brief.js";
import { assertReviewChecks, carryPendingChecks, parseAcceptanceChecks, verifiedRunCheck } from "./acceptance-checks.js";

const pending = { criterion: "父界面绑定", status: "unverified" as const, detail: "等候选" };

it("accepts a scoped static report but keeps missing required evidence blocking", () => {
  const criterion = "核对点击链路并列出实测缺口";
  const task = { requiredChecks: [{ id: "static", criterion }] } as Task;
  const report = { requiredId: "static", criterion, status: "verified" as const, detail: "已核对事件订阅，开窗未实测",
    testEvidence: { isolation: "只读核对", diffReview: "已核对测试目录与生产代码的差异" } };
  const check = (rows: TaskAcceptanceCheck[]) => {
    enforceRequired(task, rows, true, true, true);
    assertReviewChecks(rows, "isolated", true);
  };
  expect(() => check([report])).not.toThrow();
  expect(() => check([{ ...report, status: "unverified" }])).toThrow(/必须验收项/);
  expect(() => check([report, pending])).toThrow(/测试项尚未通过/);
  expect(() => check([])).toThrow(/漏项/);
});

it("extends the local evidence scope only with literal project paths and discards caller-supplied pins", () => {
  const parse = (paths: string[]) => parseAcceptanceChecks([{ ...pending, testEvidence: {
    isolation: "隔离目录", diffReview: "已查看", paths, source: { scope: [{ path: "fake", digest: "fake" }] },
  } }], "isolated")[0]!.testEvidence!;
  expect(parse(["./src\\panel", "src/panel/**"])).toEqual({ isolation: "隔离目录", diffReview: "已查看", paths: ["src/panel"] });
  for (const path of ["../private", "C:/other", ".git/config", "src/*.ts"]) expect(() => parse([path])).toThrow(/testEvidence.paths/);
});

const entry = "PassView.ShowRewards";
const samples = [
  { input: "Coin 10", expected: "Coin ×10", display: "Coin ×10" },
  { input: "Energy 2", expected: "Energy ×2", display: "Energy ×2" },
];
const evidence = { isolation: "隔离预览", diffReview: "核对新增文件", binding: { entry, samples } };
const child = (id: string, acceptanceChecks: TaskAcceptanceCheck[]) => ({ id, acceptanceChecks }) as TaskResult;

it("only suggests a shared runtime field on eligible unverified checks and never treats prose as proof", () => {
  const local = [{ ...pending, criterion: "浏览器实测", detail: "deferTo=shared，环境受限" }];
  const reason = (shared: boolean) => {
    try { assertReviewChecks(local, "dynamic-ui", shared); }
    catch (error) { return (error as Error).message; }
    throw new Error("unverified runtime check was accepted");
  };
  expect(reason(false)).toMatch(/浏览器实测.*没有共享验收.*实测证据/);
  expect(reason(false)).not.toContain("deferTo");
  expect(reason(true)).toContain("deferTo=shared");
  expect(() => assertReviewChecks([{ ...pending, status: "failed" }], "isolated", true)).toThrow(/修复并复测/);
});

it("preserves visible steps through aggregation and rejects relabeling or taking them off the shared run", () => {
  const rows = parseAcceptanceChecks([{ ...pending, videoStep: "拖动合并", deferTo: "shared" }]);
  const summary = parseAcceptanceChecks([pending]);
  carryPendingChecks(summary, [child("worker", rows)], true);
  expect(summary[0]?.videoStep).toBe("拖动合并");
  expect(verifiedRunCheck(summary[0]!, "已合并")?.videoStep).toBe("拖动合并");
  expect(() => carryPendingChecks([{ ...pending, videoStep: "点击" }], [child("worker", rows)], true)).toThrow(/画面步骤/);
  expect(() => carryPendingChecks([{ ...pending, videoStep: "点击" }], [], true)).toThrow(/画面步骤/);
  expect(() => carryPendingChecks(rows, [], false)).toThrow(/不能挂起/);
});

it("preserves pending criteria and provenance up the tree and refuses omitted, duplicated or promoted checks", () => {
  const leaf = child("leaf", parseAcceptanceChecks([{ ...pending, deferTo: "shared-unity", testEvidence: {
    ...evidence, binding: { entry, samples: [] },
  } }], "dynamic-ui"));
  const another = { ...pending, criterion: "刷新绑定", deferTo: "shared-unity" as const };
  expect(() => parseAcceptanceChecks([...leaf.acceptanceChecks!, another], "dynamic-ui")).toThrow(/nonBindingReason/);
  expect(() => carryPendingChecks([{ ...another }, { ...pending }], [child("both", [...leaf.acceptanceChecks!, another])], true)).toThrow(/顺序/);
  expect(() => assertReviewChecks(leaf.acceptanceChecks!, "dynamic-ui", false)).toThrow(/缺少/);
  expect(() => assertReviewChecks(leaf.acceptanceChecks!, "dynamic-ui", true)).not.toThrow();
  const mid = child("mid", [{ ...pending }]);
  carryPendingChecks(mid.acceptanceChecks!, [leaf], true);
  expect(mid.acceptanceChecks).toMatchObject([{ deferTo: "shared-unity", deferredFrom: [{ resultId: "leaf", index: 0 }] }]);
  for (const bad of [[], [{ ...pending }, { ...pending }], [{ ...pending, status: "verified" as const }]]) {
    expect(() => carryPendingChecks(bad, [mid], true)).toThrow(/不能提前/);
  }
  expect(() => carryPendingChecks([{ ...pending, testEvidence: { ...evidence, binding: { entry: "Cell", samples: [] } } }], [mid], true)).toThrow(/入口/);
  const root: TaskAcceptanceCheck[] = [{ ...pending }];
  carryPendingChecks(root, [mid], true);
  expect(root).toMatchObject([{ status: "unverified", testEvidence: { binding: { entry, samples: [] } }, deferredFrom: [{ resultId: "mid", index: 0 }] }]);
  const check = root[0]!;
  const retried = parseAcceptanceChecks(root);
  carryPendingChecks(retried, [mid], true);
  expect(retried).toEqual(root);
  expect(JSON.stringify(retried)).toBe(JSON.stringify(root));
  for (const log of ["true", "截图正常", JSON.stringify({ entry: "Cell", samples }), JSON.stringify({ entry, samples: samples.slice(0, 1) }),
    JSON.stringify({ entry, samples: [samples[0], { ...samples[1], display: "Coin ×2" }] })]) expect(verifiedRunCheck(check, log)).toBeUndefined();
  const measured = verifiedRunCheck(check, JSON.stringify({ entry, samples }));
  expect(measured).toMatchObject({ status: "verified", testEvidence: evidence, deferredFrom: [{ resultId: "mid", index: 0 }] });
  expect(measured).not.toHaveProperty("deferTo");
  expect(check.status).toBe("unverified");
});

it("keeps a component pass out of the shared candidate and checks its planned observations", () => {
  const original = { ...pending, status: "verified" as const, testEvidence: evidence };
  expect(() => carryPendingChecks([], [child("component", [original])], true)).toThrow(/待正式验证/);
  const swapped = samples.map(s => ({ ...s, display: s.display + "!", expected: s.expected + "!" }));
  expect(verifiedRunCheck(original, JSON.stringify({ entry, samples: swapped }))).toBeUndefined();
  expect(() => carryPendingChecks([{ ...pending, deferTo: "shared-unity" }], [], false)).toThrow(/不能挂起/);
});

it("allows documented capped values and separate human design review without excusing missing bindings", () => {
  const binding = { entry, samples: ["100", "1000"].map(input => ({ input, expected: "99+", display: "99+" })) };
  const check = { ...pending, status: "verified", testEvidence: { ...evidence, binding } };
  expect(() => parseAcceptanceChecks([check], "dynamic-ui")).toThrow(/显示未变化/);
  const rows = parseAcceptanceChecks([{ ...check, testEvidence: { ...evidence, binding: { ...binding, sameDisplayReason: "上限为 99+" } } },
    { ...pending, criterion: "固定背景", status: "needs-human", nonBindingReason: "设计确认固定色" }], "dynamic-ui");
  expect(rows[0]?.detail).toContain("上限为 99+");
  expect(rows[1]?.detail).toContain("设计确认固定色");
  expect(() => assertReviewChecks(rows, "dynamic-ui", false)).not.toThrow();
  expect(() => parseAcceptanceChecks([{ ...pending, status: "verified", nonBindingReason: "固定" }], "dynamic-ui")).toThrow(/testEvidence/);
  expect(() => assertReviewChecks([{ ...pending, status: "failed" }], undefined, false)).toThrow(/failed/);
});

it("defers only frozen runtime checks on a shared repair, never the source checks", () => {
  const requiredChecks = repairChecks("repair").map((criterion, i) => ({ criterion, id: String(i), runtime: i >= 2 }));
  const task = { requiredChecks } as Task;
  const rows = requiredChecks.map(({ criterion, id, runtime }): TaskAcceptanceCheck => ({ criterion, detail: "检查记录", requiredId: id,
    ...(runtime ? { status: "unverified", deferTo: "shared-unity" } : { status: "verified" }) }));
  expect(() => enforceRequired(task, rows, true)).toThrow(/必须验收项/);
  expect(() => enforceRequired(task, rows, true, true)).not.toThrow();
  rows[0] = { ...rows[0]!, status: "unverified", deferTo: "shared-unity" };
  expect(() => enforceRequired(task, rows, true, true)).toThrow(/必须验收项/);
});

it.each(["[共享实测]", "2. [共享实测]", "- [ ] ［共享实测］", "• 【共享实测】"])("preserves marked runtime criteria with %s", prefix => {
  const criterion = prefix + " 验证首屏";
  expect(orderCriteria("确认版本\r\n\n  " + criterion + "\r")).toEqual(["确认版本", criterion]);
  expect(sharedRunCriterion(criterion)).toBe(true);
  const task = { requiredChecks: [{ id: "a", criterion, runtime: true }] } as Task;
  const row = { requiredId: "a", criterion, detail: "只读源码" };
  expect(() => enforceRequired(task, [{ ...row, status: "verified" }], true, true, true)).toThrow("共享实测");
  expect(() => enforceRequired(task, [{ ...row, status: "unverified", deferTo: "shared" }], true, true, true)).not.toThrow();
  expect(() => enforceRequired(task, [{ ...row, status: "needs-human" }], true, true, true)).toThrow();
});

it("preserves human review for a static read-only check without excusing a failed or missing condition", () => {
  const task = { requiredChecks: [{ id: "a", criterion: "核对文档" }] } as Task;
  const row = { requiredId: "a", criterion: "核对文档", detail: "等待本人确认" };
  expect(() => enforceRequired(task, [{ ...row, status: "needs-human" }], true, true, true)).not.toThrow();
  expect(() => enforceRequired(task, [{ ...row, status: "failed" }], true, true, true)).toThrow();
  expect(() => enforceRequired(task, [], true, true, true)).toThrow();
  expect(() => orderCriteria("x\n".repeat(101))).toThrow("100 条");
  expect(() => orderCriteria("x".repeat(1001))).toThrow("1000 字");
});
