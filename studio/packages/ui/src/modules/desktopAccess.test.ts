import { expect, it } from "vitest";
import type { InternalPluginPermission, InternalPluginStatus } from "@amo-studio/protocol";
import { desktopAccess } from "./desktopAccess.js";

function plugin(id: string, ...permissions: InternalPluginPermission[]): InternalPluginStatus {
  return { id, name: id, apiVersion: 1, version: "1.0.0", description: "", permissions, tools: [], events: [],
    enabled: true, installed: true, state: "ready", preferences: { autoRefresh: false, sessionTool: false } };
}

const desktop = plugin("desktop", "desktop.assistant");
const remote = plugin("remote", "remote.control");
const usage = plugin("usage", "usage.read");
const unavailable = { desktop: false, remote: false };

it("waits for settings, supports legacy capabilities and fails closed on missing owners", () => {
  expect(desktopAccess(null)).toEqual(unavailable);
  expect(desktopAccess({})).toEqual({ desktop: true, remote: true });
  expect(desktopAccess({ internalPlugins: [usage] })).toEqual({ desktop: true, remote: true });
  expect(desktopAccess({ internalPlugins: [{ ...usage, revision: 0 }] })).toEqual(unavailable);
  expect(desktopAccess({ internalPlugins: [] })).toEqual(unavailable);
  expect(desktopAccess({ internalPlugins: [usage, remote] })).toEqual({ desktop: false, remote: true });
  expect(desktopAccess({ internalPlugins: [usage, desktop] })).toEqual({ desktop: true, remote: false });
});

it("withdraws only the unavailable capability and restores access after a successful restart", () => {
  for (const change of [{ installed: false }, { enabled: false }, { state: "faulted" as const }, { permissions: [] }]) {
    expect(desktopAccess({ internalPlugins: [{ ...remote, ...change }, desktop] })).toEqual({ desktop: true, remote: false });
    expect(desktopAccess({ internalPlugins: [remote, { ...desktop, ...change }] })).toEqual({ desktop: false, remote: true });
  }
  expect(desktopAccess({ internalPlugins: [{ ...remote, state: "running" }, desktop] })).toEqual({ desktop: true, remote: true });
});
