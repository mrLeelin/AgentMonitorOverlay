import { expect, it } from "vitest";
import { studioModules } from "./api.js";
import { defineStudioModules, studioCatalog } from "./studio-modules.js";

it("uses the same frozen built-ins for old Hosts and partial settings", () => {
  expect(studioModules()).toEqual({ teamPlatform: true, unity: true });
  for (const teamPlatform of [true, false]) {
    for (const unity of [true, false]) {
      const modules = studioModules({ teamPlatform, unity });
      expect(Object.isFrozen(modules)).toBe(true);
      expect(modules).toEqual({ teamPlatform, unity });
    }
  }
  expect(studioModules({ teamPlatform: false })).toEqual({ teamPlatform: false, unity: true });
  expect(studioModules({ unity: false })).toEqual({ teamPlatform: true, unity: false });
});

it("only accepts an explicit false and never forwards undeclared settings", () => {
  const input = JSON.parse('{"teamPlatform":null,"unity":0,"additional":true,"__proto__":false}');
  const modules = studioModules(input);
  expect(Object.keys(modules)).toEqual(["teamPlatform", "unity"]);
  expect(modules).toEqual({ teamPlatform: true, unity: true });
  expect(Object.getPrototypeOf(modules)).toBe(Object.prototype);
});

it("derives fixed paths, wire defaults, optional order and the exact shipping selection from one list", () => {
  expect(studioCatalog.ids).toEqual(["unity", "teamPlatform"]);
  expect(studioCatalog.entries.unity.entry).toBe("./modules/unity.js");
  expect(studioCatalog.entries.teamPlatform.toolsFor).toEqual(["bots"]);
  const after = ["before"], features = ["panel"], toolsFor = ["bots"];
  const spec = defineStudioModules({
    panel: { enabled: false, after, features, toolsFor },
    before: { enabled: true, features: ["base"] },
  });
  after.pop(); features[0] = "changed"; toolsFor.pop();
  expect(spec.ids).toEqual(["before", "panel"]);
  expect(spec.entries.panel).toEqual({ enabled: false, after: ["before"], features: ["panel"], toolsFor: ["bots"], entry: "./modules/panel.js" });
  for (const item of [spec, spec.ids, spec.entries, spec.entries.panel, spec.entries.panel.after, spec.entries.panel.features, spec.entries.panel.toolsFor]) {
    expect(Object.isFrozen(item)).toBe(true);
  }
  expect(spec.select()).toEqual({ before: true, panel: false });
  expect(spec.fromHost()).toEqual({ before: false, panel: false });
  expect(spec.fromHost({ panel: true })).toEqual({ before: false, panel: true });
  expect(studioCatalog.fromHost({ unity: false })).toEqual({ teamPlatform: true, unity: false });
  expect(spec.select({ before: false, panel: true })).toEqual({ before: false, panel: true });
  const distribution = { before: false, panel: true };
  const selected = spec.distribution(distribution);
  distribution.before = true;
  expect(selected).toEqual({ before: false, panel: true });
  expect(spec.distribution(undefined)).toBeUndefined();
  for (const item of [null, [], { before: true }, { ...distribution, more: false }, { ...distribution, before: 0 }]) {
    expect(() => spec.distribution(item)).toThrow(/清单/);
  }
});

it("rejects invalid names, duplicate features, unknown providers and ordering cycles", () => {
  const first = { enabled: true, features: ["one"] };
  const second = { enabled: true, features: ["two"] };
  for (const key of ["constructor", "../other", "__proto__", "foo/bar", "", "none", "nul", "com1"]) {
    expect(() => defineStudioModules({ [key]: first })).toThrow();
  }
  expect(() => defineStudioModules({ foo: first, bar: first })).toThrow(/重复/);
  for (const dataVersion of [0, -1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => defineStudioModules({ foo: { ...first, dataVersion } })).toThrow(/数据版本/);
  }
  expect(() => defineStudioModules({ foo: first, fOo: second })).toThrow(/重名/);
  expect(() => defineStudioModules({ foo: { ...first, features: ["x", "x"] } })).toThrow(/重复/);
  expect(() => defineStudioModules({ foo: { ...first, toolsFor: ["bots", "bots"] } })).toThrow(/重复/);
  expect(() => defineStudioModules({ foo: { ...first, after: ["bar"] } })).toThrow(/未声明/);
  expect(() => defineStudioModules({ foo: { ...first, after: ["bar"] }, bar: { ...second, after: ["foo"] } })).toThrow(/成环/);
});
