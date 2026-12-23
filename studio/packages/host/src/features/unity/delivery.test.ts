import { expect, it } from "vitest";
import { assertPlayModeEntry, assertPlayModeScope, pendingRunNotice } from "./delivery.js";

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

it("retains one retry notice per delivery and leaves ordinary source objections alone", () => {
  const notice = pendingRunNotice("尚无本轮共享 Unity runId", "current");
  expect(notice?.id).toBe("i-current-unity-candidate-order");
  expect(notice?.text).toContain("执行交付 current 仍待审核");
  expect(pendingRunNotice("Missing shared Unity NUnit", "current")).toEqual(notice);
  expect(pendingRunNotice("缺少录像", "next")?.id).not.toBe(notice?.id);
  expect(pendingRunNotice("缺少测试入口，源码存在错误", "current")).toBeUndefined();
  expect(pendingRunNotice("PlayMode failed", "current")).toBeUndefined();
});
