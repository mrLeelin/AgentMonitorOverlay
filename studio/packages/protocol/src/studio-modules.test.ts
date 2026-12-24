import { expect, it } from "vitest";
import { studioModules } from "./api.js";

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
