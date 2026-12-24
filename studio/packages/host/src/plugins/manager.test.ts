import type { ChildProcess, ForkOptions } from "node:child_process";
import { readdirSync } from "node:fs";
import { EventEmitter, once } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HostEvent } from "@amo-studio/protocol";
import { Store } from "../store/store.js";
import { definePlugins, internalCatalog } from "./catalog.js";
import { InternalPluginManager } from "./manager.js";
import { PluginProcess } from "./process.js";

const launches = vi.hoisted(() => [] as { child: ChildProcess; args: string[]; options: ForkOptions }[]);
const fixture = vi.hoisted(() => ({ next: undefined as ChildProcess | undefined }));
vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    fork(file: string, args: string[], options: ForkOptions) {
      const child = fixture.next ?? actual.fork(file, args, options);
      fixture.next = undefined;
      launches.push({ child, args, options });
      return child;
    },
  };
});

let store: Store;
const events = new Set<(event: HostEvent) => void>();
const refresh = vi.fn();
const host = () => ({
  store, refresh, changed: vi.fn(),
  subscribe: (listener: (event: HostEvent) => void) => {
    events.add(listener);
    return () => { events.delete(listener); };
  },
});
let manager: InternalPluginManager;
const status = () => manager.list()[0]!;
const change = (action: string) => manager.change("usage", { action });
const configure = (sessionTool: boolean, autoRefresh: boolean) => manager.change("usage", { action: "configure", preferences: { sessionTool, autoRefresh } });
const summary = () => manager.call("usage", "session_token_usage", () => ({ rows: [{ input: 6, cached: 2, output: 8 }] }));
const usage = { type: "item.updated", item: { type: "turn", usage: { input: 9 } } } as HostEvent;

beforeEach(() => {
  launches.length = 0;
  refresh.mockClear();
  store = new Store(":memory:");
  manager = new InternalPluginManager(host());
});
afterEach(async () => {
  await manager.stop();
  store.close();
  expect(events.size).toBe(0);
  for (const { child } of launches) expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
});

it("rejects ambiguous entries, unsupported APIs, forged grants and arbitrary paths", async () => {
  const spec = internalCatalog[0]!;
  expect(readdirSync(new URL("./packages/", import.meta.url)).sort()).toEqual(internalCatalog.map(p => p.id + ".ts").sort());
  expect(Object.isFrozen(spec.permissions)).toBe(true);
  expect(() => definePlugins([spec, spec])).toThrow(/重复/);
  for (const id of ["../elsewhere", "NUL", "aux", "/path", "usage.js", ""]) expect(() => definePlugins([{ ...spec, id }])).toThrow();
  expect(() => definePlugins([{ ...spec, apiVersion: 2 }])).toThrow(/不兼容/);
  expect(() => definePlugins([{ ...spec, permissions: ["usage.read"] }])).toThrow(/授权/);
  expect(() => definePlugins([{ ...spec, tools: ["other"] }])).toThrow(/授权/);
  await expect(manager.change("unknown", { action: "install" })).rejects.toThrow(/没有/);
  for (const body of [{ action: "install", entry: "other.js" }, { action: "configure" }, { action: "configure", preferences: { sessionTool: true, autoRefresh: 1 } }]) {
    await expect(manager.change("usage", body)).rejects.toThrow(/操作/);
  }
  const read = vi.fn(() => ({ rows: [] }));
  await expect(manager.call("usage", "session_token_usage", read)).rejects.toThrow(/授权/);
  expect(read).not.toHaveBeenCalled();
  expect(launches).toHaveLength(0);
});

it("installs from the local package, persists disabled and uninstalled choices, and verifies before activating", async () => {
  expect(status()).toMatchObject({ installed: true, enabled: true, state: "ready", preferences: { sessionTool: false, autoRefresh: false } });
  expect(launches).toHaveLength(0);
  await configure(true, true);
  expect(events.size).toBe(1);
  await change("uninstall");
  expect(events.size).toBe(0);
  await manager.stop();
  manager = new InternalPluginManager(host());
  expect(status()).toMatchObject({ state: "uninstalled", enabled: false });
  await expect(change("enable")).rejects.toThrow(/安装/);
  const installing = change("install");
  await expect(change("install")).rejects.toThrow(/切换/);
  await installing;
  expect(launches).toHaveLength(1);
  expect(launches[0]!.child.connected).toBe(false);
  expect(status()).toMatchObject({ installed: true, state: "disabled", enabled: false, preferences: { sessionTool: true, autoRefresh: true } });
  await change("enable");
  expect(status().state).toBe("running");
  expect(events.size).toBe(1);
  const { child, options, args } = launches[1]!;
  expect(child.pid).not.toBe(process.pid);
  expect(args).toEqual(["usage"]);
  expect(Object.keys(options.env!).every(key => ["SystemRoot", "ELECTRON_RUN_AS_NODE", "TZ", "LANG"].includes(key))).toBe(true);
  expect(options.execArgv).toContain("--permission");
  expect(options.execArgv?.some(a => /^--allow-(fs-write|child-process|worker|addons)/.test(a))).toBe(false);
  expect(await summary()).toEqual({ turns: 1, input: 4, cached: 2, output: 8 });
  await change("disable");
  expect(child.connected).toBe(false);
  await manager.stop();
  manager = new InternalPluginManager(host());
  expect(status().state).toBe("disabled");
  await expect(summary()).rejects.toThrow(/授权/);
  expect(launches).toHaveLength(2);
});

it("coalesces usage changes and removes listeners and pending notifications on revocation", async () => {
  expect(events.size).toBe(0);
  await configure(false, true);
  await configure(false, true);
  expect(events.size).toBe(1);
  for (const send of events) { send(usage); send(usage); }
  await vi.waitFor(() => expect(refresh).toHaveBeenCalledWith("usage"), { timeout: 8000 });
  for (const send of events) send(usage);
  await configure(false, false);
  expect(events.size).toBe(0);
  await new Promise(resolve => setTimeout(resolve, 350));
  expect(refresh).toHaveBeenCalledTimes(1);
}, 15000);

it("rejects pending calls when stopped and isolates the next generation", async () => {
  await configure(true, false);
  const pending = summary();
  const rejected = expect(pending).rejects.toThrow(/停止/);
  await change("disable");
  await rejected;
  await change("enable");
  const pendingResult = summary();
  const revoked = expect(pendingResult).rejects.toThrow(/授权/);
  await configure(false, false);
  await revoked;
  await configure(true, false);
  expect(await summary()).toMatchObject({ input: 4 });
});

it("does not read or transmit usage when permission changes during a cold handshake", async () => {
  await configure(true, false);
  const read = vi.fn(() => ({ rows: [{ input: 1, cached: 0, output: 9 }] }));
  const pending = manager.call("usage", "session_token_usage", read);
  const send = vi.spyOn(launches[0]!.child, "send");
  const rejected = expect(pending).rejects.toThrow(/授权/);
  await configure(false, false);
  await rejected;
  expect(read).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it("recovers on demand from process death, limits repeated failures and supports explicit restart", async () => {
  await configure(true, false);
  for (let n = 1; n <= 3; n++) {
    expect(await summary()).toMatchObject({ turns: 1 });
    expect(launches.length).toBe(n);
    launches.at(-1)!.child.kill();
    await vi.waitFor(() => expect(status().state).toBe("faulted"));
  }
  await expect(summary()).rejects.toThrow(/连续/);
  expect(launches).toHaveLength(3);
  await change("restart");
  expect(await summary()).toMatchObject({ cached: 2 });
  expect(launches).toHaveLength(4);
}, 20000);

it("rejects an incompatible worker handshake and stops the process", async () => {
  const worker = new PluginProcess({ ...internalCatalog[0]!, version: "2.0.0" }, () => {});
  try { await expect(worker.start()).rejects.toThrow(/不兼容/); }
  finally { await worker.stop(); }
});

it("rejects malformed replies and does not accept a late reply on the next process", async () => {
  await configure(true, false);
  await change("restart");
  const child = launches[0]!.child;
  const send = vi.spyOn(child, "send").mockImplementationOnce(() => true);
  const pending = summary();
  const rejected = expect(pending).rejects.toThrow(/不兼容/);
  await Promise.resolve();
  const request = send.mock.calls[0]![0] as { seq: number };
  const closed = once(child, "close");
  child.emit("message", { kind: "result", seq: request.seq, value: { turns: 1, unapproved: true } });
  await rejected;
  await closed;
  const next = summary();
  child.emit("message", { kind: "result", seq: request.seq + 1, value: { turns: 2, input: 0, cached: 0, output: 0 } });
  expect(await next).toEqual({ turns: 1, input: 4, cached: 2, output: 8 });
});

it.each([false, true])("bounds shutdown, blocks replacement until close and rejects racing reads (kill throws: %s)", async throws => {
  const fake = Object.assign(new EventEmitter(), {
    connected: true, signalCode: null, exitCode: null as number | null,
    kill() { if (throws) throw new Error("denied"); return false; },
    disconnect() { this.connected = false; }, unref: vi.fn(),
  });
  fixture.next = fake as unknown as ChildProcess;
  await configure(true, false);
  const starting = summary();
  const refused = expect(starting).rejects.toThrow(/停止/);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const restarting = change("restart");
    const timedOut = expect(restarting).rejects.toThrow(/限定时间/);
    await refused;
    await expect(summary()).rejects.toThrow(/切换/);
    expect(launches).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(3001);
    await timedOut;
    expect(fake.unref).toHaveBeenCalledOnce();
    expect(status().state).toBe("faulted");
    await expect(summary()).rejects.toThrow(/尚未退出/);
    expect(launches).toHaveLength(1);
  } finally {
    vi.useRealTimers();
    fake.exitCode = 1;
    fake.emit("close", 1);
  }
  await change("restart");
  expect(launches).toHaveLength(2);
  expect(await summary()).toMatchObject({ turns: 1 });
});

it("retires a stuck child when the IPC deadline expires", async () => {
  await configure(true, false);
  await change("restart");
  const child = launches[0]!.child;
  vi.spyOn(child, "send").mockImplementationOnce(() => true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const pending = summary();
    const rejected = expect(pending).rejects.toThrow(/超时/);
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(15001);
    await rejected;
    expect(status().state).toBe("faulted");
  } finally { vi.useRealTimers(); }
  await change("restart");
  expect(status().state).toBe("running");
});

it("does not re-enable a broken or newer installation record or overwrite it", async () => {
  await manager.stop();
  for (const raw of ["broken", '{"schema":2,"enabled":true}', '{"schema":1,"apiVersion":2,"installed":true,"enabled":true,"preferences":{"autoRefresh":true,"sessionTool":true}}']) {
    store.setKv("internal.plugin:usage", raw);
    manager = new InternalPluginManager(host());
    expect(status()).toMatchObject({ enabled: false, error: expect.stringMatching(/不兼容/) });
    await expect(change("install")).rejects.toThrow(/原数据/);
    expect(store.getKv("internal.plugin:usage")!.value).toBe(raw);
    await manager.stop();
  }
  expect(launches).toHaveLength(0);
});
