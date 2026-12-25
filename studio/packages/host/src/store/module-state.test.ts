import { afterEach, beforeEach, expect, it } from "vitest";
import { openModuleState, type ModuleUpgrade } from "./module-state.js";
import { Store } from "./store.js";
import { KV_KEYS, kvPrefixes } from "./kv-keys.js";

let store: Store;
beforeEach(() => { store = new Store(":memory:"); });
afterEach(() => store.close());

it("leaves module keys to their owners when purging matching task, session and workspace ids", () => {
  const prefixes = KV_KEYS.filter(key => key.scope === "module").map(key => key.key);
  expect(prefixes).toEqual(["external.plugin:", "internal.plugin:", "module.state:", "plan-review:"]);
  const id = "same-id";
  for (const prefix of prefixes) store.setKv(prefix + id, prefix);
  const scoped = ["visual.task:", "lead-digest:", "visual.project:"];
  for (const prefix of scoped) store.setKv(prefix + id, prefix);
  store.purge({ taskIds: [id], sessionIds: [id], workspaceIds: [id], topicIds: [] });
  for (const prefix of scoped) expect(store.getKv(prefix + id)).toBeUndefined();
  for (const prefix of prefixes) expect(store.getKv(prefix + id)?.value).toBe(prefix);
});

it("keeps documents with their module, outside task and session cleanup", () => {
  for (const scope of ["task", "session", "workspace"] as const) expect(kvPrefixes(scope)).not.toContain("module.state:");
  expect(openModuleState(store, "plain")).toBeUndefined();
  expect(store.listKv("module.state:")).toEqual([]);
  const init = [() => "initial"];
  const a = openModuleState(store, "alpha", 1, init)!;
  const b = openModuleState(store, "beta", 1, init)!;
  expect(Object.keys(a).sort()).toEqual(["read", "version", "write"]);
  expect(Object.isFrozen(a)).toBe(true);
  a.write("甲");
  b.write("乙");
  expect([a.read(), b.read()]).toEqual(["甲", "乙"]);
  const before = store.listKv("module.state:");
  expect(openModuleState(store, "beta", 1, [() => "unexpected"])!.read()).toBe("乙");
  expect(store.listKv("module.state:")).toEqual(before);
  const next = openModuleState(store, "alpha", 3, [...init, x => x + "2", x => x + "3"])!;
  expect([next.version, next.read(), b.read()]).toEqual([3, "甲23", "乙"]);
  expect(() => a.write("stale")).toThrow(/更高版本/);
  expect(() => openModuleState(store, "alpha", 1, init)).toThrow(/更高版本/);
  expect(() => openModuleState(store, "alpha")).toThrow(/更高版本/);
  expect(next.read()).toBe("甲23");
});

it("rolls back the whole selected set and leaves malformed or unsupported data untouched", () => {
  const init = () => "before";
  const a = openModuleState(store, "alpha", 1, [init])!;
  const broken = () => { throw new Error("failed"); };
  const before = store.listKv("module.state:");
  expect(() => store.transaction(() => {
    openModuleState(store, "alpha", 2, [init, () => "after"]);
    openModuleState(store, "beta", 2, [init, broken]);
  })).toThrow("failed");
  expect(store.listKv("module.state:")).toEqual(before);
  expect(a.read()).toBe("before");
  expect(() => openModuleState(store, "alpha", 2, [init])).toThrow(/步骤/);
  expect(() => openModuleState(store, "alpha", 2, [init, (() => undefined) as unknown as ModuleUpgrade])).toThrow(/同步/);
  expect(() => a.write(3 as unknown as string)).toThrow(/字符串/);
  expect(store.listKv("module.state:")).toEqual(before);
  for (const invalid of ["!", "null", "{}", '{"version":0,"value":"v"}', '{"version":1,"value":false}']) {
    store.setKv("module.state:alpha", invalid);
    expect(() => openModuleState(store, "alpha", 1, [init])).toThrow(/数据/);
    expect(() => a.write("repair")).toThrow(/数据/);
    expect(store.getKv("module.state:alpha")!.value).toBe(invalid);
  }
});
