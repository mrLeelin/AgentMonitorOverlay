import { describe, expect, it } from "vitest";
import { GROUPS, PAGES, matchedKeyword, pageMeta, pinnedPages, settingsPages } from "./catalog.js";

describe("settings catalog", () => {
  it("keeps stable, unique page ids and exposes each page once", () => {
    const grouped = GROUPS.flatMap(group => PAGES.filter(page => page.group === group.id));
    expect(new Set(PAGES.map(page => page.id)).size).toBe(PAGES.length);
    expect([...grouped, ...pinnedPages].map(page => page.id).sort()).toEqual(PAGES.map(page => page.id).sort());
    expect(pinnedPages.map(page => page.id)).toEqual(["gorilla"]);
  });

  it("searches across group names, titles and keywords including a pinned platform", () => {
    expect(settingsPages(["模型与会话", "智能规划"]).map(page => page.id)).toEqual(["execution-plan"]);
    expect(settingsPages(["猩球办公", "配对码"]).map(page => page.id)).toEqual(["gorilla"]);
    expect(matchedKeyword(pageMeta("gorilla"), ["配对码"])).toBe("配对码");
    expect(matchedKeyword(pageMeta("gorilla"), ["平台"])).toBeNull();
    expect(settingsPages([])).toEqual(PAGES);
  });
});
