import { describe, expect, it } from "vitest";
import type { InternalPluginPermission, InternalPluginStatus } from "@amo-studio/protocol";
import { workbenchEntries } from "./entries.js";
import { backTo, taskBoardScope, taskCanvasOrigin, withOrigin, visibleViews, viewAvailable, type AnyViewDef } from "./views.js";

describe("where a task page returns", () => {
  it("保留适用的筛选，跨范围时优先保留原有的筛选类型", () => {
    const project = { kind: "workspace", id: "a" } as const;
    const topic = { kind: "topic", id: "p" } as const;
    expect(taskBoardScope({ kind: "all" }, "a", "p")).toEqual({ kind: "all" });
    expect(taskBoardScope(project, "a", "p")).toBe(project);
    expect(taskBoardScope(topic, "a", "p")).toBe(topic);
    expect(taskBoardScope(project, "b", "q")).toEqual({ kind: "workspace", id: "b" });
    expect(taskBoardScope(topic, "b", "q")).toEqual({ kind: "topic", id: "q" });
    expect(taskBoardScope(topic, "a")).toEqual(project);
    expect(taskBoardScope(project, undefined, "p")).toEqual(topic);
    expect(taskBoardScope(topic)).toEqual({ kind: "all" });
  });

  it("只有直接打开的引用卡可以返回其他专题，来源归档或换任务后不再沿用", () => {
    const source = { id: "p", title: "来源", workspaceIds: [], createdAt: "", updatedAt: "", archivedAt: null };
    const view = { kind: "task", taskId: "t1", back: { kind: "canvas", topicId: "p", referenceTaskId: "t1" } } as const;
    expect(taskCanvasOrigin(view, "q", [source])).toBe(view);
    expect(taskCanvasOrigin({ ...view, taskId: "t2" }, "q", [source])).toMatchObject({ back: { kind: "canvas", topicId: "q" } });
    expect(taskCanvasOrigin(view, undefined, [{ ...source, archivedAt: "gone" }])).toMatchObject({ back: { kind: "board" } });
  });

  it("remembers the board or canvas it was opened from", () => {
    expect(withOrigin({ kind: "task", taskId: "t1" }, { kind: "canvas" })).toEqual({ kind: "task", taskId: "t1", back: { kind: "canvas" } });
    expect(withOrigin({ kind: "new" }, { kind: "board" })).toEqual({ kind: "new", back: { kind: "board" } });
    const page = withOrigin({ kind: "new" }, { kind: "canvas" });
    expect(backTo(page.kind === "new" ? page.back : undefined)).toEqual({ view: { kind: "canvas" }, label: "画布" });
  });

  it("passes the origin on from page to page: new task → its task page, a task → another one", () => {
    const fromCanvas = withOrigin({ kind: "new" }, { kind: "canvas" });
    expect(withOrigin({ kind: "task", taskId: "t2", sessionId: "s" }, fromCanvas)).toEqual({ kind: "task", taskId: "t2", sessionId: "s", back: { kind: "canvas" } });
    const task = withOrigin({ kind: "task", taskId: "t1" }, { kind: "canvas" });
    expect(withOrigin({ kind: "task", taskId: "t3", nav: 5 }, task)).toMatchObject({ taskId: "t3", back: { kind: "canvas" } });
  });

  it("keeps a page's own origin, and leaves other pages alone", () => {
    expect(withOrigin({ kind: "task", taskId: "t1", back: { kind: "board" } }, { kind: "canvas" })).toEqual({ kind: "task", taskId: "t1", back: { kind: "board" } });
    expect(withOrigin({ kind: "canvas" }, { kind: "task", taskId: "t1", back: { kind: "board" } })).toEqual({ kind: "canvas" });
  });
});

describe("workbench views", () => {
  const pages: AnyViewDef[] = [
    { kind: "board", render: () => null },
    { kind: "bots", enabledBy: "botsEnabled", render: () => null },
    { kind: "team", enabledBy: "teamTasksEnabled", render: () => null },
    { kind: "panorama", experimental: "panorama", render: () => null },
  ];
  it("distinguishes a pending Host from an older Host and keeps chat available when only the board is off", () => {
    expect(workbenchEntries(null)).toEqual({ teamPlatform: false, unity: false, orders: false, chat: false, teamTasksEnabled: false, botsEnabled: true, orderAttention: false });
    expect(workbenchEntries({ teamTasksEnabled: true })).toEqual({ teamPlatform: true, unity: true, orders: true, chat: true, teamTasksEnabled: true, botsEnabled: true, orderAttention: true });
    expect(workbenchEntries({ modules: { teamPlatform: true, unity: false }, teamTasksEnabled: false })).toEqual({
      teamPlatform: true, unity: false, orders: true, chat: true, teamTasksEnabled: false, botsEnabled: true, orderAttention: false,
    });
  });

  it("gates each plugin from successive Host snapshots and preserves the legacy usage-only catalog", () => {
    const plugin = (id: string, permission: InternalPluginPermission): InternalPluginStatus => ({
      id, name: id, description: "", version: "1.0.0", apiVersion: 1, permissions: [permission],
      tools: [], events: [], installed: true, enabled: true, state: "ready", preferences: { sessionTool: false, autoRefresh: false },
    });
    const gorilla = plugin("gorilla", "gorilla.board");
    const orders = plugin("orders", "orders.manage");
    const chat = plugin("chat", "chat.messaging");
    const unity = plugin("unity", "unity.verify");
    const usage = plugin("usage", "usage.read");
    const fromHost = (internalPlugins: InternalPluginStatus[], teamTasksEnabled = true) => ({
      modules: { teamPlatform: true, unity: true }, teamTasksEnabled, internalPlugins,
    });
    const both = fromHost([gorilla, orders, chat, unity, usage]);
    expect(workbenchEntries(both)).toEqual({
      teamPlatform: true, orders: true, chat: true, unity: true, teamTasksEnabled: true, botsEnabled: true, orderAttention: true,
    });
    const connectorOnly = fromHost([gorilla, { ...orders, permissions: [] }, { ...chat, enabled: false, state: "disabled" }]);
    expect(workbenchEntries(connectorOnly)).toEqual({
      teamPlatform: true, orders: false, chat: false, unity: false, teamTasksEnabled: false, botsEnabled: true, orderAttention: false,
    });
    const chatOnly = fromHost([gorilla, chat, { ...unity, state: "faulted" }], false);
    expect(workbenchEntries(chatOnly)).toMatchObject({ chat: true, orders: false, unity: false, teamTasksEnabled: false, orderAttention: false });
    const ordersOnly = fromHost([gorilla, orders, { ...chat, permissions: [] }]);
    expect(visibleViews(pages, ordersOnly).map(page => page.kind)).toEqual(["board", "bots", "team"]);
    expect(workbenchEntries(ordersOnly)).toMatchObject({ chat: false, orders: true, unity: false, teamTasksEnabled: true, orderAttention: true });
    expect(workbenchEntries({ ...both, botsEnabled: false })).toMatchObject({ chat: true, teamTasksEnabled: true, orderAttention: false });
    expect(workbenchEntries({ ...both, teamTasksEnabled: false })).toMatchObject({ chat: true, orders: true, teamTasksEnabled: false, orderAttention: false });
    expect(workbenchEntries(fromHost([{ ...gorilla, permissions: [] }, orders, chat]))).toMatchObject({ teamPlatform: false, orders: false, chat: false });
    expect(workbenchEntries(fromHost([]))).toMatchObject({ teamPlatform: false, orders: false, chat: false, unity: false });
    expect(workbenchEntries(fromHost([usage]))).toEqual(workbenchEntries(both));
    expect(workbenchEntries(both)).toMatchObject({ chat: true, teamTasksEnabled: true, unity: true, orderAttention: true });
  });
  it("does not restore a missing platform even with a saved board switch", () => {
    const settings = { teamTasksEnabled: true, modules: { teamPlatform: false, unity: true } };
    const current = visibleViews(pages, settings);
    expect(current.map(page => page.kind)).toEqual(["board", "bots"]);
    expect(backTo({ kind: "team" }, current)).toEqual({ view: { kind: "board" }, label: "看板" });
    expect(visibleViews(pages, { ...settings, modules: { teamPlatform: true, unity: false } }).map(page => page.kind)).toEqual(["board", "bots", "team"]);
  });

  it("uses the same choices for navigation, restoring history and returning from a task", () => {
    const boot = visibleViews(pages, null);
    expect(boot.map(v => v.kind)).toEqual(["board", "bots"]);
    const before = visibleViews(pages, { teamTasksEnabled: true, botsEnabled: false, experimentalFeatures: ["panorama"] });
    expect(before.map(v => v.kind)).toEqual(["board", "team", "panorama"]);
    const linked = { kind: "team" as const, gorillaItem: "item", gorillaProject: "project" };
    expect(backTo(linked, before)).toEqual({ view: linked, label: "团队任务" });
    expect(backTo({ kind: "bots" }, before).view).toEqual({ kind: "board" });
    const after = visibleViews(pages, { teamTasksEnabled: false, botsEnabled: true, experimentalFeatures: [] });
    expect(after.map(v => v.kind)).toEqual(["board", "bots"]);
    expect(viewAvailable(after, "team")).toBe(false);
    expect(backTo(linked, after)).toEqual({ view: { kind: "board" }, label: "看板" });
    expect(backTo({ kind: "panorama" }, after)).toEqual({ view: { kind: "board" }, label: "看板" });
  });
});
