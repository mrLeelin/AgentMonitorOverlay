import { expect, it } from "vitest";
import { orderAttentionEnabled, planeBotAttentionWord } from "./planeBotAttention.js";

it("requires team tasks for work-order alerts and respects the Bot switch in both windows", () => {
  expect(orderAttentionEnabled(null)).toBe(false);
  expect(orderAttentionEnabled({ modules: { teamPlatform: false, unity: true }, teamTasksEnabled: true })).toBe(false);
  expect(orderAttentionEnabled({ modules: { teamPlatform: true, unity: false }, teamTasksEnabled: true })).toBe(true);
  expect(orderAttentionEnabled({})).toBe(false);
  expect(orderAttentionEnabled({ teamTasksEnabled: false, botsEnabled: true })).toBe(false);
  expect(orderAttentionEnabled({ teamTasksEnabled: true, botsEnabled: false })).toBe(false);
  expect(orderAttentionEnabled({ teamTasksEnabled: true })).toBe(true);
  expect(orderAttentionEnabled({ teamTasksEnabled: true, botsEnabled: true })).toBe(true);
});

it("distinguishes a held return from a failed writeback and clears it after resuming", () => {
  const job = { state: "failed", manualIntake: true, rootTaskId: "original", failureStage: "rework" } as const;
  expect(planeBotAttentionWord(job)).toBe("返工暂停");
  expect(planeBotAttentionWord({ ...job, failureStage: "writeback" })).toBe("回写失败");
  expect(planeBotAttentionWord({ ...job, failureStage: "execution" })).toBe("失败");
  expect(planeBotAttentionWord({ ...job, state: "executing", failureStage: undefined })).toBeUndefined();
});
