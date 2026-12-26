import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { PlaneUnityRun } from "@amo-studio/protocol";
import { PlaneUnityReview, visualTestEntry } from "./PlaneUnityReview.js";
import { needsUnityEvidence } from "./unityEvidence.js";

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
