import { expect, it } from "vitest";
import { studioCatalog } from "@amo-studio/protocol";
import { moduleEntries } from "./index.js";
import { moduleUi, uniqueEntries } from "./registry.js";
import { visibleViews } from "../shell/views.js";
import { pageAvailable, pageMeta, settingsPages } from "../settings/catalog.js";

it("uses one module owner for views and settings but respects the separate board switch", () => {
  expect(moduleEntries.views.map(v => [v.kind, v.requires])).toEqual([["team", "teamPlatform"]]);
  expect(moduleEntries.settings.map(p => [p.id, p.enabledBy])).toEqual([["gorilla", "teamPlatform"]]);
  expect(pageMeta("gorilla")).toBe(moduleEntries.settings[0]);
  expect(moduleEntries.settings[0]!.render).toBeTypeOf("function");
  for (const teamPlatform of [false, true, false]) for (const teamTasksEnabled of [true, false]) {
    const settings = { modules: studioCatalog.select({ teamPlatform }), teamTasksEnabled };
    expect(visibleViews(moduleEntries.views, settings).map(v => v.kind)).toEqual(teamPlatform && teamTasksEnabled ? ["team"] : []);
    expect(pageAvailable("gorilla", settings)).toBe(teamPlatform);
    expect(settingsPages(["配对码"], settings).map(p => p.id)).toEqual(teamPlatform ? ["gorilla"] : []);
  }
});

it("rejects undeclared module UI and collisions with permanent pages", () => {
  const ui = { teamPlatform: {}, unknown: {} };
  expect(() => moduleUi(studioCatalog.ids, ui)).toThrow(/未声明/);
  expect(() => uniqueEntries([...moduleEntries.settings, { id: "gorilla" }], p => p.id)).toThrow(/重复/);
  expect(() => uniqueEntries([{ kind: "team" }, ...moduleEntries.views], p => p.kind)).toThrow(/重复/);
});
