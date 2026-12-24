import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Store } from "../../store/store.js";
import { ExternalPluginManager } from "./manager.js";
import { ExternalSandbox } from "./sandbox.js";
import type { ExternalPermission } from "@amo-studio/protocol";

let store: Store;
let manager: ExternalPluginManager;
const signal = vi.fn();
const make = () => new ExternalPluginManager({ store, signal, changed() {}, createTodo: async () => { throw new Error("no creation authorized"); } });
const pkg = (id = "test.notes", version = "1.0.0", body = 'return r.kind === "panel" ? {text:r.data || "empty"} : {data:r.input}') => JSON.stringify({
  manifest: {
    id, name: "隔离测试", description: "生命周期", version, apiVersion: 1, entry: "main.js", permissions: ["storage", "tasks.read", "notifications.send"],
    contributes: { commands: [{ id: "store", label: "写入", description: "本机数据" }], settings: [], tools: [], events: [], sidebar: { label: "打开" } },
  },
  files: { "main.js": "function activate(r){" + body + "}" },
});
const state = (id = "test.notes") => manager.list().find(p => p.manifest.id === id)!;
async function install(source = pkg()) {
  const { digest, manifest: { id } } = manager.preview({ source });
  await manager.change(id, { action: "install", source, digest, revision: state(id)?.revision });
}
async function enable(grants: ExternalPermission[] = ["storage"], workspaceId?: string, id = "test.notes") {
  await manager.change(id, { action: "enable", revision: state(id).revision, grants, workspaceId });
}
const run = (input?: string, id = "test.notes") => manager.invoke(id, input
  ? { revision: state(id).revision, kind: "command", id: "store", input }
  : { revision: state(id).revision, kind: "panel" });
const revoke = () => manager.change("test.notes", { action: "disable", revision: state().revision });

beforeEach(() => {
  signal.mockClear();
  store = new Store(":memory:");
  manager = make();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await manager.stop();
  store.close();
});

it("stores independent data for each project and denies access to an archived project", async () => {
  await install();
  const a = store.addWorkspace({ name: "a", path: "a" }), b = store.addWorkspace({ name: "b", path: "b" });
  for (const [workspace, expected, next] of [[a, "empty", "one"], [b, "empty", "two"], [a, "one", "updated"]] as const) {
    await enable(["storage", "tasks.read"], workspace.id);
    expect(await run()).toEqual({ text: expected });
    await run(next);
    await revoke();
  }
  await enable(["storage", "tasks.read"], b.id);
  expect(await run()).toEqual({ text: "two" });
  store.setWorkspaceArchived(b.id, new Date().toISOString());
  await expect(run()).rejects.toThrow(/授权/);
}, 20000);

it("never activates a damaged persisted record or overwrites it on reinstall", async () => {
  await install();
  await enable();
  await manager.stop();
  const key = "external.plugin:test.notes";
  const raw = JSON.parse(store.getKv(key)!.value);
  raw.current.source = pkg("test.notes", "2.0.0");
  const damaged = JSON.stringify(raw);
  store.setKv(key, damaged);
  manager = make();
  expect(manager.list()).toEqual([]);
  await expect(install()).rejects.toThrow(/原始记录/);
  expect(store.getKv(key)?.value).toBe(damaged);
});

it("fences late writes and queued effects even if the interpreter races cancellation", async () => {
  await install();
  await enable(["storage", "notifications.send"]);
  let finish!: (reply: string) => void;
  const worker = vi.spyOn(ExternalSandbox.prototype, "execute").mockImplementationOnce(() => new Promise<string>(resolve => { finish = resolve; }));
  const first = run("first"), second = run("second");
  const rejected = Promise.all([expect(first).rejects.toThrow(/授权/), expect(second).rejects.toThrow(/授权/)]);
  await vi.waitFor(() => expect(worker).toHaveBeenCalledTimes(1));
  const stopped = revoke();
  finish(JSON.stringify({ data: "leaked", notification: "unexpected" }));
  await Promise.all([stopped, rejected]);
  expect(worker).toHaveBeenCalledTimes(1);
  expect(signal).not.toHaveBeenCalled();
  await enable();
  expect(await run()).toEqual({ text: "empty" });
}, 10000);

it("limits simultaneous guests and cancels an entry still waiting for a slot", async () => {
  const ids = ["test.a", "test.b", "test.c", "test.d"];
  for (const id of ids) { await install(pkg(id)); await enable(["storage"], undefined, id); }
  const release: Array<() => void> = [];
  const jobs = vi.spyOn(ExternalSandbox.prototype, "execute").mockImplementation(() => new Promise<string>(resolve => {
    release.push(() => resolve("{}"));
  }));
  const running = ids.slice(0, 3).map(id => run(undefined, id));
  const pending = expect(run(undefined, ids[3]!)).rejects.toThrow(/授权/);
  await vi.waitFor(() => expect(jobs).toHaveBeenCalledTimes(3));
  await manager.change(ids[3]!, { action: "uninstall", revision: state(ids[3]).revision });
  await pending;
  for (const done of release) done();
  await Promise.all(running);
  expect(jobs).toHaveBeenCalledTimes(3);
  expect(manager.busy).toBe(false);
}, 15000);

it("requires reauthorization after an update and recovers from a broken entry using its old snapshot", async () => {
  await install();
  await enable();
  await run("before");
  await install(pkg("test.notes", "2.0.0", "syntax error"));
  expect(state()).toMatchObject({ enabled: false, grants: [], previous: { manifest: { version: "1.0.0" } } });
  await expect(enable()).rejects.toThrow(/运行失败/);
  expect(state().enabled).toBe(false);
  await manager.change("test.notes", { action: "rollback", revision: state().revision });
  await enable();
  expect(await run()).toEqual({ text: "before" });
}, 15000);
