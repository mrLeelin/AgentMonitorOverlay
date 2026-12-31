import type { ChildProcess, ForkOptions } from "node:child_process";
import { readdirSync } from "node:fs";
import { EventEmitter, once } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HostEvent } from "@amo-studio/protocol";
import { Store } from "../store/store.js";
import { definePlugins, internalCatalog } from "./catalog.js";
import { InternalPluginManager } from "./manager.js";
import { PluginProcess } from "./process.js";
import { desktopPlan } from "./desktop.js";
import { robotOfficeLayout } from "./robot-office.js";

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
  expect(() => definePlugins([{ ...spec, requires: ["unknown"] }])).toThrow(/缺少/);
  expect(() => definePlugins([{ ...spec, requires: [spec.id] }])).toThrow(/成环/);
  expect(() => definePlugins([{ ...spec, requires: ["a", "a"] }])).toThrow(/重复/);
  expect(definePlugins([...internalCatalog].reverse()).map(entry => entry.id).slice(0, 3)).toEqual(["gorilla", "chat", "orders"]);
  await expect(manager.change("orders", { action: "configure", preferences: { sessionTool: false, autoRefresh: false } })).rejects.toThrow(/能力/);
  await expect(manager.change("unknown", { action: "install" })).rejects.toThrow(/没有/);
  for (const body of [{ action: "install", entry: "other.js" }, { action: "configure" }, { action: "configure", preferences: { sessionTool: true, autoRefresh: 1 } }]) {
    await expect(manager.change("usage", body)).rejects.toThrow(/操作/);
  }
  const read = vi.fn(() => ({ rows: [] }));
  await expect(manager.call("usage", "session_token_usage", read)).rejects.toThrow(/授权/);
  expect(read).not.toHaveBeenCalled();
  expect(launches).toHaveLength(0);
});

it("keeps report sharing opt-in and scoped to the orders plugin", async () => {
  const preferences = { sessionTool: false, autoRefresh: false, deliveryReport: true, reportCode: true };
  const config = { action: "configure", preferences };
  expect(manager.preferences("orders").deliveryReport).toBeUndefined();
  await expect(manager.change("usage", config)).rejects.toThrow(/能力/);
  await expect(manager.change("orders", { ...config, preferences: { ...preferences, deliveryReport: false } })).rejects.toThrow(/能力/);
  await manager.change("orders", config);
  await manager.stop();
  manager = new InternalPluginManager(host());
  expect(manager.preferences("orders")).toEqual(preferences);
  const rendered = await manager.call("orders", "orders.delivery", () => ({
    summary: "验收完成", verification: "内部记录", limit: 200, bound: { branch: "main", automatic: true },
    report: { number: "#1", title: "交付测试" },
  }));
  expect(rendered.html).toContain("验收完成");
  expect(rendered.html).not.toContain("内部记录");
  await manager.change("orders", { action: "disable" });
  await expect(manager.change("orders", config)).rejects.toThrow(/能力/);
});

it("rejects installation and removal for every bundled plugin without changing activation or storage", async () => {
  const snapshot = manager.list();
  const write = vi.spyOn(store, "setKv");
  for (const { id, installed } of snapshot) {
    expect(installed).toBe(true);
    for (const action of ["install", "uninstall"]) {
      await expect(manager.change(id, { action })).rejects.toMatchObject({ code: "bad_request" });
    }
  }
  expect(manager.list()).toEqual(snapshot);
  expect(write).not.toHaveBeenCalled();
  expect(launches).toHaveLength(0);
});

it("only assigns a primary group after explicit activation, and never duplicates a member", async () => {
  const office = () => manager.list().find(p => p.id === "robot-office");
  const changeOffice = (action: string) => manager.change("robot-office", { action });
  const layout = (members: unknown[]) => robotOfficeLayout(manager, { members });
  expect(office()).toMatchObject({ installed: true, enabled: false, state: "disabled", events: [], tools: [] });
  await expect(layout([])).rejects.toThrow(/停用/);
  expect(launches).toHaveLength(0);
  await changeOffice("enable");
  await expect(layout([])).resolves.toEqual({ seats: [] });
  await expect(layout([
    { id: "0", groups: ["3", "1", "3"], previous: "1" },
    { id: "1", groups: [], previous: "3" },
    { id: "2", groups: ["3", "2"], previous: "4" },
    { id: "3", groups: ["1"], previous: "" },
  ])).resolves.toEqual({ seats: [
    { id: "0", group: "1" }, { id: "1", group: "" }, { id: "2", group: "3" }, { id: "3", group: "1" },
  ] });
  const member = { id: "0", groups: ["1"] };
  await expect(layout([member, member])).rejects.toThrow(/重复/);
  for (const fields of [{ name: "private" }, { id: "bot-id" }, { groups: ["private"] }, { previous: "private" }])
    await expect(layout([{ ...member, ...fields }])).rejects.toThrow(/检查/);
  await changeOffice("disable");
  await expect(layout([member])).rejects.toThrow(/停用/);
  expect(office()).toMatchObject({ state: "disabled" });
});

it("refuses replies that omit, duplicate or move office members outside the request", async () => {
  await manager.change("robot-office", { action: "enable" });
  const call = vi.spyOn(manager, "call");
  const member = { id: "1", groups: ["1", "2"], previous: "1" };
  const seat = { id: "1", group: "1" };
  for (const seats of [[], [seat, seat], [{ ...seat, id: "2" }], [{ ...seat, group: "3" }], [{ ...seat, group: "2" }]]) {
    call.mockResolvedValueOnce({ seats });
    await expect(robotOfficeLayout(manager, { members: [member] })).rejects.toThrow(/工位/);
  }
  call.mockRestore();
});

it("plans desktop gestures without window data, refuses capture escalation and invalidates old plans", async () => {
  const plan = (action: string, capture = false) => desktopPlan(manager, { action, capture });
  await expect(plan("region")).rejects.toThrow(/截图授权/);
  await expect(desktopPlan(manager, { action: "open", capture: false, path: "private" })).rejects.toThrow(/检查/);
  expect(launches).toHaveLength(0);
  const first = await plan("open", true);
  expect(first).toMatchObject({ hide: false, capture: false, maxBytes: 0 });
  expect(await plan("point")).toMatchObject({ hide: true, capture: false, timeoutMs: 15000 });
  expect(await plan("drop", true)).toMatchObject({ hide: false, capture: true, timeoutMs: 2800 });
  expect(await plan("region-hidden", true)).toMatchObject({ hide: true, capture: true, timeoutMs: 30000 });
  expect(await plan("media", true)).toMatchObject({ capture: false, maxBytes: 64 * 1024 * 1024 });
  expect(launches).toHaveLength(1);
  await manager.change("desktop", { action: "disable" });
  await expect(plan("open")).rejects.toThrow(/停用/);
  await manager.change("desktop", { action: "enable" });
  expect((await plan("open")).version).toBeGreaterThan(first.version);
});

it("keeps legacy removals disabled with preferences intact until explicit activation", async () => {
  expect(status()).toMatchObject({ installed: true, enabled: true, state: "ready", preferences: { sessionTool: false, autoRefresh: false } });
  expect(launches).toHaveLength(0);
  await configure(true, true);
  expect(events.size).toBe(1);
  await change("disable");
  await manager.stop();
  expect(events.size).toBe(0);
  const key = "internal.plugin:usage";
  const legacy = JSON.stringify({ ...JSON.parse(store.getKv(key)!.value), installed: false });
  store.setKv(key, legacy);
  manager = new InternalPluginManager(host());
  expect(store.getKv(key)!.value).toBe(legacy);
  expect(events.size).toBe(0);
  expect(launches).toHaveLength(0);
  expect(status()).toMatchObject({ installed: true, state: "disabled", enabled: false, preferences: { sessionTool: true, autoRefresh: true } });
  const activating = change("enable");
  await expect(change("enable")).rejects.toThrow(/切换/);
  await activating;
  expect(JSON.parse(store.getKv(key)!.value)).toMatchObject({ installed: true, enabled: true });
  expect(status().state).toBe("running");
  expect(events.size).toBe(1);
  const { child, options, args } = launches[0]!;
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
  expect(launches).toHaveLength(1);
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

it("repairs a failed provider while preserving dependencies and admitted work without replaying lifecycle callbacks", async () => {
  const pause = vi.fn(), resume = vi.fn();
  manager.attach("gorilla", { busy: () => true, pause, resume });
  const read = () => manager.call("gorilla", "gorilla.desktopFiles", () => ({ fileIds: ["a"] }));
  const before = await read();
  await expect(manager.change("gorilla", { action: "restart" })).rejects.toThrow(/请先停用/);
  launches[0]!.child.kill();
  await vi.waitFor(() => expect(manager.list().find(p => p.id === "gorilla")?.state).toBe("faulted"));
  await manager.change("gorilla", { action: "restart" });
  expect(await read()).toEqual(before);
  expect(manager.enabled("orders") && manager.enabled("chat")).toBe(true);
  expect(pause).not.toHaveBeenCalled();
  expect(resume).not.toHaveBeenCalled();
  expect(launches).toHaveLength(2);
});

it("closes admission before waiting for work accepted by more than one plugin", async () => {
  let finish!: () => void;
  const pending = manager.work(["orders", "unity"], () => new Promise<void>(resolve => { finish = resolve; }));
  const exited = vi.fn();
  const closing = manager.stop();
  const shutdown = closing.then(exited);
  expect(manager.stop()).toBe(closing);
  expect(() => manager.work(["orders"], vi.fn())).toThrow(/停用/);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(exited).not.toHaveBeenCalled();
  finish();
  await Promise.all([pending, shutdown]);
  expect(exited).toHaveBeenCalledOnce();
});

it("keeps an active adapter intact on a failed revocation write and prevents calls after a failed pause or activation", async () => {
  const pause = vi.fn(), resume = vi.fn();
  manager.attach("unity", { pause, resume });
  const rejectWrite = vi.spyOn(store, "setKv").mockImplementationOnce(() => { throw new Error("fixture write failed"); });
  try { await expect(manager.change("unity", { action: "disable" })).rejects.toThrow(/write failed/); }
  finally { rejectWrite.mockRestore(); }
  expect(manager.enabled("unity")).toBe(true);
  expect(pause).not.toHaveBeenCalled();
  pause.mockRejectedValueOnce(new Error("fixture pause failed"));
  await expect(manager.change("unity", { action: "disable" })).rejects.toThrow(/pause failed/);
  expect(manager.list().find(p => p.id === "unity")).toMatchObject({ installed: true, enabled: false });
  expect(JSON.parse(store.getKv("internal.plugin:unity")!.value)).toMatchObject({ installed: true, enabled: false });
  expect(() => manager.work(["unity"], vi.fn())).toThrow(/停用/);
  resume.mockRejectedValueOnce(new Error("fixture resume failed"));
  await expect(manager.change("unity", { action: "enable" })).rejects.toThrow(/resume failed/);
  expect(launches[0]!.child.connected).toBe(false);
  expect(manager.enabled("unity")).toBe(false);
  expect(JSON.parse(store.getKv("internal.plugin:unity")!.value)).toMatchObject({ installed: true, enabled: false });
  await manager.change("unity", { action: "enable" });
  expect(manager.enabled("unity")).toBe(true);
  expect(pause).toHaveBeenCalledTimes(3);
  expect(resume).toHaveBeenCalledTimes(2);
});

it("leaves a plugin without lifecycle callbacks disabled after a failed activation write", async () => {
  await change("disable");
  const before = store.getKv("internal.plugin:usage")!.value;
  const rejectWrite = vi.spyOn(store, "setKv").mockImplementationOnce(() => { throw new Error("fixture write failed"); });
  try { await expect(change("enable")).rejects.toThrow(/write failed/); }
  finally { rejectWrite.mockRestore(); }
  expect(store.getKv("internal.plugin:usage")!.value).toBe(before);
  expect(status()).toMatchObject({ installed: true, enabled: false, state: "disabled" });
  expect(launches[0]!.child.connected).toBe(false);
  expect(manager.allows("usage", "usage.report")).toBe(false);
  await change("enable");
  expect(status()).toMatchObject({ enabled: true, state: "running" });
});

it("a responsive real worker exits via IPC disconnect if the OS kill request is unsuccessful", async () => {
  await change("restart");
  const child = launches[0]!.child;
  const kill = vi.spyOn(child, "kill").mockReturnValueOnce(false);
  try {
    await change("disable");
    expect(kill).toHaveBeenCalledOnce();
    expect(child.connected).toBe(false);
    expect(child.exitCode).toBe(0);
    expect(child.signalCode).toBeNull();
  } finally {
    kill.mockRestore();
    if (child.exitCode === null && !child.signalCode) child.kill();
  }
});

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

it("does not revive a dependent on reopen after repairing an inconsistent provider", async () => {
  await manager.stop();
  store.setKv("internal.plugin:gorilla", JSON.stringify({ schema: 1, apiVersion: 1, installed: true, enabled: false, preferences: { sessionTool: false, autoRefresh: false } }));
  manager = new InternalPluginManager(host());
  expect(manager.enabled("orders")).toBe(false);
  expect(manager.enabled("chat")).toBe(false);
  await manager.change("gorilla", { action: "enable" });
  await manager.stop();
  manager = new InternalPluginManager(host());
  expect(manager.enabled("gorilla")).toBe(true);
  expect(manager.enabled("orders")).toBe(false);
  expect(manager.enabled("chat")).toBe(false);
});

it("does not re-enable a broken or newer installation record or overwrite it", async () => {
  await manager.stop();
  for (const raw of ["broken", '{"schema":2,"enabled":true}', '{"schema":1,"apiVersion":2,"installed":true,"enabled":true,"preferences":{"autoRefresh":true,"sessionTool":true}}']) {
    store.setKv("internal.plugin:usage", raw);
    manager = new InternalPluginManager(host());
    expect(status()).toMatchObject({ enabled: false, error: expect.stringMatching(/不兼容/) });
    await expect(change("enable")).rejects.toThrow(/原数据/);
    expect(store.getKv("internal.plugin:usage")!.value).toBe(raw);
    await manager.stop();
  }
  expect(launches).toHaveLength(0);
});
