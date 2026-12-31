import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { PlaneUnityRun } from "@amo-studio/protocol";
import { PlaneUnityReview, visualTestEntry } from "./PlaneUnityReview.js";
import { earlyStage, needsUnityEvidence, unityStage } from "./unityEvidence.js";
import { PlaneJobActivity } from "./PlaneJobActivity.js";
import type { PlaneBotJob } from "@amo-studio/protocol";

it("distinguishes startup, actual testing and the lead review in current and early deliveries", () => {
  const current: PlaneUnityRun = { id: "run", resultId: "r", commit: "abc", item: "测试", editor: "", seconds: 20, state: "opening" };
  for (const [state, label, message] of [
    ["opening", "正在启动 Unity", "测试尚未开始"],
    ["playing", "Unity 自动测试中", "Unity 正在执行测试用例"],
    ["ready", "等待主控复核", "主控复核后自动生成验收报告"],
  ] as const) {
    const run = { ...current, state };
    expect(unityStage(run)).toBe(label);
    const html = renderToStaticMarkup(createElement(PlaneUnityReview, {
      link: { url: "", token: "" }, review: { current: run, history: [], botVerification: true },
      taskId: "t", resultId: "r", available: true, pendingDecision: false, onUpdate() {},
    }));
    expect(html).toContain(message);
    expect(html).not.toContain("机器人验收中");
    const job = { state: "executing", activity: { startedAt: new Date().toISOString(), workers: [], consecutiveFailures: 0,
      earlyUnity: { state: state === "ready" ? "passed" : "pending", run } } } satisfies Pick<PlaneBotJob, "state" | "activity">;
    for (const compact of [true, false]) expect(renderToStaticMarkup(createElement(PlaneJobActivity, { job, compact }))).toContain(label);
  }
  expect(unityStage({ state: "queued", waitReason: "preflight" })).toBe("正在预检测试入口");
  expect(earlyStage({ state: "blocked", run: { state: "failed", failureStage: "environment" } })).toBe("Unity 环境受阻");
});

it("only accepts PlayMode NUnit entries and adds the launcher prefix once", () => {
  const qualified = "UnityTests.PlayMode.Tests.Fixture.Sample";
  expect(visualTestEntry(" Tests.Fixture.Sample ")).toBe(qualified);
  expect(visualTestEntry(qualified)).toBe(qualified);
  for (const entry of ["", ".Sample", "Sample", "UnityTests.PlayMode.", "UnityTests.PlayMode." + qualified, "UnityTests.EditMode.Tests.Fixture.Sample", "a.b;c.d"]) {
    expect(visualTestEntry(entry)).toBeUndefined();
  }
});

it("offers an explicit one-run switch without promising a scheduled foreground test", () => {
  const current: PlaneUnityRun = { id: "run", resultId: "r", commit: "abc", item: "测试", editor: "", seconds: 1, state: "queued", waitReason: "foreground" };
  const render = (run: PlaneUnityRun) => renderToStaticMarkup(createElement(PlaneUnityReview, {
    link: { url: "", token: "" }, review: { current: run, history: [], botVerification: true },
    taskId: "t", resultId: "r", available: true, pendingDecision: false, onUpdate() {},
  }));
  expect(render(current)).toContain("本次改用后台");
  expect(render(current)).not.toContain("等待机器人跑完游戏");
  const paused = render({ ...current, waitReason: "paused" });
  expect(paused).not.toContain("本次改用后台");
  expect(paused).toContain("恢复后台接单");
});

it("shows the reason for starting a new process and only the measured timing details", () => {
  const run: PlaneUnityRun = { id: "run", resultId: "r", commit: "abc", item: "测试", editor: "", seconds: 1, state: "ready",
    report: { execution: "resident", pid: 8420, reuseReason: "构建目标已变化，启动新进程。" }, timings: { editorMs: 3000, compileMs: 123, testReadyMs: 1500 } };
  const renderRun = (current: PlaneUnityRun) => renderToStaticMarkup(createElement(PlaneUnityReview, {
    link: { url: "", token: "" }, review: { current, history: [] }, taskId: "t", resultId: "r", available: true, pendingDecision: false, onUpdate() {},
  }));
  const html = renderRun(run);
  expect(html).toContain("PID 8420 · 构建目标已变化，启动新进程。");
  expect(html).toContain("脚本编译</dt><dd>123 毫秒");
  expect(html).toContain("测试准备</dt><dd>1.5 秒");
  expect(html).not.toMatch(/域重载|换版/);
  expect(html).toContain("请勿相加");
  expect(renderRun({ ...run, timings: { editorMs: 1000 }, report: undefined })).not.toMatch(/请勿相加|Editor 进程/);
});

it("requires the matching shared run without blocking other tasks or legacy recording reviews", () => {
  const review = { resultId: "r", commit: "c", target: "t", state: "ready", branch: "main" } as const;
  const current: PlaneUnityRun = { id: "run", resultId: "r", commit: "c", item: "弹窗", editor: "", seconds: 1, state: "ready", image: "png" };
  const unity = { requiresVisual: true as const, current, history: [] };
  expect(needsUnityEvidence(undefined)).toBe(false);
  expect(needsUnityEvidence(review)).toBe(false);
  expect(needsUnityEvidence({ ...review, unity })).toBe(false);
  expect(needsUnityEvidence({ ...review, unity: { history: [], requiresRecording: true, current: { ...current, image: undefined, video: true } } })).toBe(false);
  expect(needsUnityEvidence({ ...review, unity: { ...unity, botVerification: true } })).toBe(true);
  for (const run of [{ ...current, commit: "old" }, { ...current, resultId: "old" }, { ...current, image: undefined }, { ...current, ephemeral: true as const }, { ...current, state: "queued" as const }, undefined])
    expect(needsUnityEvidence({ ...review, unity: { ...unity, current: run } })).toBe(true);
});
