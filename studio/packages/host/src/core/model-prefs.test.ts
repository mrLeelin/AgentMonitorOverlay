import { describe, expect, it } from "vitest";
import type { ProfileChoices } from "@amo-studio/protocol";
import { applyModelPrefs, fillDefaults, readModelPrefs, writeModelPrefs } from "./model-prefs.js";
import { Store } from "../store/store.js";
import { preserveLegacyModelLimits, readExecutionPolicy, saveExecutionPolicy } from "../store/execution-policy.js";

const choices: ProfileChoices = {
  profileId: "gpt",
  source: "cli",
  models: [
    { id: "sol", label: "Sol 6.1", efforts: ["low", "medium", "high"], defaultEffort: "medium", isDefault: true },
    { id: "luna", label: "Luna", efforts: ["low", "medium"], defaultEffort: "low" },
    { id: "new", label: "New", efforts: [] },
  ],
  permissions: [
    { id: "ask", label: "逐条询问", description: "" },
    { id: "auto", label: "帮我审批", description: "" },
  ],
  defaultPermission: "ask",
};

describe("model prefs", () => {
  it("never imports full access and only preserves a restriction on installations without a unified policy", () => {
    const store = new Store(":memory:");
    try {
      store.setKv("settings:model-prefs", JSON.stringify({ a: { permission: "full-auto" } }));
      preserveLegacyModelLimits(store);
      expect(readExecutionPolicy(store)).toEqual({ projects: [] });
      store.setKv("settings:model-prefs", JSON.stringify({ a: { permission: "workspace-write" }, b: { permission: "plan" } }));
      preserveLegacyModelLimits(store);
      expect(readExecutionPolicy(store)).toEqual({ defaultMode: "read-only", projects: [] });
      saveExecutionPolicy(store, { expected: readExecutionPolicy(store), value: { projects: [] } });
      preserveLegacyModelLimits(store);
      expect(readExecutionPolicy(store)).toEqual({ projects: [] });
    } finally { store.close(); }
  });
  it("orders the models and sets efforts without applying an old channel permission", () => {
    const old = { order: ["luna", "gone", "sol"], model: "luna", effort: "high", permission: "auto" };
    const out = applyModelPrefs(choices, old);
    expect(out.models.map((m) => m.id)).toEqual(["luna", "sol", "new"]);
    expect(out.models.filter((m) => m.isDefault).map((m) => m.id)).toEqual(["luna"]);
    // high only where the model takes it.
    expect(out.models.map((m) => m.defaultEffort)).toEqual(["low", "high", undefined]);
    expect(out.defaultPermission).toBe("ask");
  });

  it("skips prefs naming what the CLI no longer offers", () => {
    const out = applyModelPrefs(choices, { model: "gone" });
    expect(out.models.find((m) => m.isDefault)?.id).toBe("sol");
    expect(out.defaultPermission).toBe("ask");
    expect(applyModelPrefs(choices, undefined)).toBe(choices);
  });

  it("fills a new session's unchosen options from the prefs, keeps what was chosen", () => {
    const prefs = { model: "luna", effort: "medium", permission: "auto" };
    expect(fillDefaults({}, applyModelPrefs(choices, prefs), prefs)).toEqual({ model: "luna", effort: "medium" });
    expect(fillDefaults({ model: "sol", effort: "low" }, applyModelPrefs(choices, prefs), prefs)).toEqual({ model: "sol", effort: "low" });
    // An effort the model does not take stays the model's own default.
    expect(fillDefaults({ model: "new" }, choices, { effort: "high" })).toEqual({ model: "new" });
    expect(fillDefaults({}, choices, undefined)).toEqual({});
  });

  it("ignores retired permissions from storage and older clients without losing other model preferences", () => {
    const store = new Store(":memory:");
    try {
      const model = { model: "luna", effort: "high", fast: true, continuousMode: true, failover: true, fallbackProfiles: ["relay"] };
      const old = { gpt: { ...model, permission: "full-auto" }, relay: { permission: "read-only" } };
      store.setKv("settings:model-prefs", JSON.stringify(old));
      expect(readModelPrefs(store)).toEqual({ gpt: model });
      writeModelPrefs(store, [{ id: "gpt", runtime: "codex" }], { gpt: { permission: "read-only" } });
      expect(readModelPrefs(store)).toEqual({ gpt: model });
      writeModelPrefs(store, [{ id: "gpt", runtime: "codex" }, { id: "relay", runtime: "codex" }], old);
      expect(JSON.parse(store.getKv("settings:model-prefs")!.value)).toEqual({ gpt: model });
    } finally { store.close(); }
  });

  it.each(["codex-default", "ch-relay"])("defaults new sessions in %s to Fast when the resolved model supports it", (profileId) => {
    const prefs = { fast: true };
    const codex = { ...choices, profileId, models: choices.models.map((m) => m.id === "sol" ? { ...m, fast: { tier: "priority" } } : m) };
    const offered = applyModelPrefs(codex, prefs);
    expect(offered.defaultFast).toBe(true);
    expect(fillDefaults({}, offered, prefs)).toEqual({ fast: true });
    expect(fillDefaults({ model: "sol", effort: "low", permission: "ask" }, offered, prefs)).toEqual({ model: "sol", effort: "low", permission: "ask", fast: true });
    expect(fillDefaults({ fast: false }, offered, prefs)).toEqual({ fast: false });
    expect(fillDefaults({ model: "luna" }, offered, prefs)).toEqual({ model: "luna" });
    expect(fillDefaults({ model: "gone" }, offered, prefs)).toEqual({ model: "gone" });
    expect(fillDefaults({}, codex, { fast: false })).toEqual({});
    expect(fillDefaults({}, { ...choices, profileId }, prefs)).toEqual({});
  });

  it("hides models independently of ordering and picks a visible default for new sessions", () => {
    const prefs = { order: ["luna", "sol"], model: "sol", hidden: ["sol", "unlisted"], effort: "medium" };
    const out = applyModelPrefs(choices, prefs);
    expect(out.models.map((m) => m.id)).toEqual(["luna", "new"]);
    expect(out.hiddenModels?.map((m) => m.id)).toEqual(["sol"]);
    expect(out.models.find((m) => m.isDefault)?.id).toBe("luna");
    expect(fillDefaults({}, out, prefs)).toMatchObject({ model: "luna", effort: "medium" });
    expect(fillDefaults({ model: "sol" }, out, { ...prefs, effort: "high" })).toMatchObject({ model: "sol", effort: "high" });

    const restored = applyModelPrefs(choices, { ...prefs, hidden: ["unlisted"] });
    expect(restored.models.map((m) => m.id)).toEqual(["luna", "sol", "new"]);
    expect(restored.models.find((m) => m.isDefault)?.id).toBe("sol");
    expect(restored.hiddenModels).toBeUndefined();
  });

  it("keeps the native default available when the catalog only returns models marked hidden", () => {
    const prefs = { order: ["luna", "sol"], hidden: ["sol", "luna", "new"] };
    const out = applyModelPrefs(choices, prefs);
    expect(out.models.map((m) => m.id)).toEqual(["sol"]);
    expect(out.hiddenModels?.map((m) => m.id)).toEqual(["luna", "new"]);
    expect(fillDefaults({}, out, prefs)).toMatchObject({ model: "sol" });
  });
});
