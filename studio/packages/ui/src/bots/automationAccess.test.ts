import { expect, it } from "vitest";
import type { InternalPluginPermission, InternalPluginStatus } from "@amo-studio/protocol";
import { automationAccess } from "./automationAccess.js";

function plugin(id: string, ...permissions: InternalPluginPermission[]): InternalPluginStatus {
  return { id, name: id, apiVersion: 1, version: "1.0.0", description: "", permissions, tools: [], events: [],
    enabled: true, installed: true, state: "ready", preferences: { autoRefresh: false, sessionTool: false } };
}

const automation = plugin("automation", "automation.patrol", "automation.checks");
const memory = plugin("memory", "memory.organize");
const patrol = { action: { kind: "bot", botId: "a", prompt: "巡视" } } as const;
const organize = { action: { ...patrol.action, job: "memory" } } as const;

it("waits for settings, keeps legacy Hosts usable and fails closed on partial catalogs", () => {
  expect(automationAccess(null)).toMatchObject({ patrol: false, checks: false, memory: false });
  for (const internalPlugins of [undefined, [plugin("usage", "usage.read"), plugin("unity", "unity.verify")]]) {
    expect(automationAccess({ internalPlugins })).toMatchObject({ patrol: true, checks: true, memory: true });
  }
  expect(automationAccess({ internalPlugins: [memory] })).toMatchObject({ patrol: false, checks: false, memory: true });
  expect(automationAccess({ internalPlugins: [plugin("usage", "delivery.read")] }).checks).toBe(false);
});

it("checks each grant and pauses only the owner's schedules without touching ordinary duty", () => {
  const partial = automationAccess({ internalPlugins: [plugin("automation", "automation.patrol"), memory] });
  expect(partial).toMatchObject({ checks: false, patrol: true, memory: true });
  for (const status of [{ installed: false }, { enabled: false }, { state: "faulted" as const }, { permissions: [] }]) {
    const access = automationAccess({ internalPlugins: [{ ...automation, ...status }, memory] });
    expect(access.checks).toBe(false);
    expect(access.pauseReason(patrol)).toContain("机器人自动化");
    expect(access.pauseReason(organize)).toBe("");
    expect(access.pauseReason({ action: { kind: "command", command: "test" } })).toBe("");
    const other = automationAccess({ internalPlugins: [automation, { ...memory, ...status }] });
    expect(other.checks).toBe(true);
    expect(other.pauseReason(patrol)).toBe("");
    expect(other.pauseReason(organize)).toContain("智能记忆");
  }
});
