import { describe, expect, it } from "vitest";
import type { InternalPluginStatus } from "@amo-studio/protocol";
import { settingsPageForPlugin } from "../modules/internalPlugins.js";
import { GROUPS, PAGES, matchingFields, matchedKeyword, pageAvailable, pageMeta, pinnedPages, settingsPages } from "./catalog.js";

describe("settings catalog", () => {
  it("keeps stable, unique page ids and exposes each page once", () => {
    const grouped = GROUPS.flatMap(group => PAGES.filter(page => page.group === group.id));
    expect(new Set(PAGES.map(page => page.id)).size).toBe(PAGES.length);
    expect([...grouped, ...pinnedPages].map(page => page.id).sort()).toEqual(PAGES.map(page => page.id).sort());
    expect(pinnedPages.map(page => page.id)).toEqual(["plugins", "gorilla", "maintenance"]);
  });

  it("matches settings by action and group without returning an unrelated field", () => {
    expect(matchingFields("chat", ["使用偏好", "回车"])).toEqual(["发送与开始快捷键"]);
    expect(matchingFields("safety", ["归档"])).toEqual(["归档确认"]);
    expect(settingsPages(["自动放宽"]).map(p => p.id)).toEqual(["chat"]);
    expect(settingsPages(["主控读写权限"]).map(p => p.id)).toEqual(["chat"]);
    for (const term of ["默认执行权限", "需要审批", "完全访问"]) {
      expect(settingsPages([term]).map(p => p.label)).toContain("对话与快捷键");
    }
    expect(settingsPages(["外部插件"]).map(p => p.id)).toEqual(["plugins"]);
  });

  it("searches across group names, titles and keywords including a pinned platform", () => {
    expect(settingsPages(["使用偏好", "智能规划"]).map(page => page.id)).toEqual(["chat"]);
    expect(matchingFields("chat", ["智能规划"])).toEqual(["执行清单"]);
    for (const term of ["子代理", "subagent", "主动协作", "仅按要求"]) {
      expect(settingsPages([term]).map(page => page.id)).toEqual(["chat"]);
      expect(matchingFields("chat", [term])).toEqual(["子代理协作"]);
    }
    expect(settingsPages(["代理"]).map(page => page.id)).toEqual(["network"]);
    expect(settingsPages(["猩球办公", "配对码"]).map(page => page.id)).toEqual(["gorilla"]);
    expect(matchedKeyword(pageMeta("gorilla"), ["配对码"])).toBe("配对码");
    expect(matchedKeyword(pageMeta("gorilla"), ["平台"])).toBeNull();
    expect(settingsPages([])).toEqual(PAGES.filter(page => page.id !== "unity-verification" && page.id !== "refs-drive"));
  });
});

it("keeps legacy statistics and filters plugin pages and search using live Host capabilities", () => {
  const usage: InternalPluginStatus = {
    id: "usage", name: "用量统计", description: "查看用量", version: "1.0.0", apiVersion: 1,
    permissions: [], settingsPage: "stats", tools: [], events: [], installed: true, enabled: true,
    state: "ready", preferences: { sessionTool: false, autoRefresh: true },
  };
  expect(pageAvailable("stats", {})).toBe(true);
  expect(pageAvailable("stats", null)).toBe(false);
  expect(settingsPages(["用量统计"], {}).map(page => page.id)).toEqual(["stats"]);
  expect(pageAvailable("plugins", {})).toBe(true);
  expect(pageAvailable("internal-plugins", { internalPlugins: [] })).toBe(true);
  expect(pageAvailable("stats", { internalPlugins: [] })).toBe(false);
  expect(pageMeta("plugins").group).toBeNull();
  const settings = { internalPlugins: [usage] };
  expect(settingsPages(["用量统计"], settings).map(page => page.id)).toEqual(["stats"]);
  expect(settingsPageForPlugin(usage)?.id).toBe("stats");
  for (const plugin of [{ ...usage, enabled: false }, { ...usage, installed: false }, { ...usage, settingsPage: "other" }, { ...usage, id: "other" }]) {
    expect(pageAvailable("stats", { internalPlugins: [plugin] })).toBe(false);
    expect(settingsPages(["用量统计"], { internalPlugins: [plugin] }).map(p => p.id)).toEqual(plugin.enabled && plugin.installed ? [] : ["plugins"]);
    expect(settingsPageForPlugin(plugin)).toBeUndefined();
  }
});

it("uses Host assembly for search and pinned links independently of the board switch", () => {
  const legacy = { teamTasksEnabled: false };
  const unavailable = { modules: { teamPlatform: false, unity: true }, teamTasksEnabled: true };
  expect(settingsPages(["猩球办公"], legacy).map(p => p.id)).toEqual(["gorilla"]);
  expect(settingsPages(["猩球办公"], unavailable)).toEqual([]);
  expect(settingsPages([], unavailable).filter(p => p.group === null).map(p => p.id)).toEqual(["plugins", "maintenance"]);
  expect(settingsPages([], null).map(p => p.id)).not.toContain("gorilla");
  expect(settingsPages([], unavailable).map(p => p.id)).toContain("worktrees");
});

it("advertises the Unity page only through a matching enabled plugin with local validation access", () => {
  const unity: InternalPluginStatus = {
    id: "unity", name: "Unity 验收", description: "", version: "1", apiVersion: 1, settingsPage: "unity-verification",
    installed: true, enabled: true, permissions: ["unity.verify"], tools: [], events: [], state: "ready",
    preferences: { sessionTool: false, autoRefresh: false },
  };
  expect(settingsPageForPlugin(unity)?.id).toBe("unity-verification");
  expect(settingsPages(["后台验收"], { internalPlugins: [unity] }).map(page => page.id)).toEqual(["unity-verification"]);
  for (const override of [{ enabled: false }, { installed: false }, { id: "usage" }, { settingsPage: undefined }, { permissions: [] }]) {
    expect(pageAvailable("unity-verification", { internalPlugins: [{ ...unity, ...override }] })).toBe(false);
  }
  expect(pageAvailable("unity-verification", {})).toBe(false);
});
