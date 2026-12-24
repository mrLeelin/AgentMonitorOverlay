import { describe, expect, it } from "vitest";
import { workbenchEntries } from "./entries.js";
import { backTo, withOrigin, visibleViews, viewAvailable, type AnyViewDef } from "./views.js";

describe("where a task page returns", () => {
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
    expect(workbenchEntries(null)).toEqual({ teamPlatform: false, unity: false, teamTasksEnabled: false, botsEnabled: true, orderAttention: false });
    expect(workbenchEntries({ teamTasksEnabled: true })).toEqual({ teamPlatform: true, unity: true, teamTasksEnabled: true, botsEnabled: true, orderAttention: true });
    expect(workbenchEntries({ modules: { teamPlatform: true, unity: false }, teamTasksEnabled: false })).toEqual({
      teamPlatform: true, unity: false, teamTasksEnabled: false, botsEnabled: true, orderAttention: false,
    });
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
