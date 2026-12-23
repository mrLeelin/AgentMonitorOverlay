import { expect, it } from "vitest";
import { orderAttentionEnabled } from "./planeBotAttention.js";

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
