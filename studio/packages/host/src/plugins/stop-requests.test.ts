import { expect, it, vi } from "vitest";
import { Store } from "../store/store.js";
import { InternalPluginManager } from "./manager.js";
import { bindPluginManager, pluginAccepting } from "./ports.js";

function fixture(store: Store) {
  const manager = new InternalPluginManager({ store, changed: vi.fn(), refresh: vi.fn(), subscribe: () => () => {} });
  const unbind = bindPluginManager(store, manager);
  const status = () => manager.list().find(row => row.id === "unity")!;
  return { manager, status, async close() { unbind(); await manager.stop(); } };
}

it("drains only the requested adapter, persists a pending stop and resumes it after a Host restart", async () => {
  const store = new Store(":memory:");
  let host = fixture(store);
  try {
    const drain = vi.fn(), pause = vi.fn();
    host.manager.attach("unity", { drain, pause, busy: () => true });
    await host.manager.change("unity", { action: "disable" });
    expect(drain).toHaveBeenCalledOnce();
    expect(pluginAccepting(store, "unity")).toBe(false);
    expect(host.status().stopping).toBe(true);
    expect(pause).not.toHaveBeenCalled();
    await host.manager.change("refs-drive", { action: "enable" });
    expect(host.manager.accepting("refs-drive")).toBe(true);
    await host.close();
    host = fixture(store);
    expect(pluginAccepting(store, "unity")).toBe(false);
    host.manager.attach("unity", { drain, pause, busy: () => false });
    host.manager.resumeDrains();
    await vi.waitFor(() => expect(host.status().enabled).toBe(false));
    expect(drain).toHaveBeenCalledTimes(2);
    expect(pause).toHaveBeenCalledOnce();
    expect(host.status().stopping).toBeUndefined();
    expect(host.manager.enabled("refs-drive")).toBe(true);
  } finally { await host.close(); store.close(); }
});

it("shows cleanup errors and retries without admitting work or re-enabling the plugin", async () => {
  const store = new Store(":memory:");
  const host = fixture(store);
  try {
    const pause = vi.fn().mockRejectedValueOnce(new Error("现场仍有占用")).mockResolvedValue(undefined);
    host.manager.attach("unity", { drain() {}, pause });
    await host.manager.change("unity", { action: "disable" });
    expect(host.status()).toMatchObject({ stopping: true, stopError: "现场仍有占用" });
    expect(host.manager.accepting("unity")).toBe(false);
    await expect(host.manager.change("unity", { action: "enable" })).rejects.toThrow(/收尾/);
    await host.manager.change("unity", { action: "disable" });
    await vi.waitFor(() => expect(host.status().enabled).toBe(false));
    expect(pause).toHaveBeenCalledTimes(2);
    expect(host.status().stopError).toBeUndefined();
  } finally { await host.close(); store.close(); }
});

it("does not wait on a different plugin's slow teardown and finishes an admitted disk operation before disabling", async () => {
  const store = new Store(":memory:");
  const host = fixture(store);
  const gate = () => {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
  };
  const disk = gate(), editor = gate();
  try {
    host.manager.attach("unity", { drain() {}, pause: () => editor.promise });
    host.manager.attach("refs-drive", { drain() {} });
    await host.manager.change("refs-drive", { action: "enable" });
    const saving = host.manager.work(["refs-drive"], () => disk.promise);
    const stop = host.manager.change("unity", { action: "disable" });
    await host.manager.change("refs-drive", { action: "disable" });
    expect(host.manager.accepting("refs-drive")).toBe(false);
    expect(host.manager.enabled("refs-drive")).toBe(true);
    disk.resolve();
    await saving;
    await vi.waitFor(() => expect(host.manager.enabled("refs-drive")).toBe(false), { timeout: 3000 });
    expect(host.status().stopping).toBe(true);
    editor.resolve();
    await stop;
    expect(host.status().enabled).toBe(false);
  } finally { disk.resolve(); editor.resolve(); await host.close(); store.close(); }
});
