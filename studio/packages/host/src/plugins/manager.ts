import { z } from "zod";
import { internalPluginModules, type HostEvent, type InternalPluginStatus, type InternalPluginPreferences, type StudioModules } from "@amo-studio/protocol";
import { HostError } from "../core/shared.js";
import { StopOnce } from "../core/lifecycle.js";
import type { Store } from "../store/store.js";
import { internalCatalog, operations } from "./catalog.js";
import { PluginProcess } from "./process.js";
import type { Input, Operation, Output, PluginRegistration, RefreshEvent, PluginLifecycle } from "./sdk.js";

const preferences = z.strictObject({ sessionTool: z.boolean(), autoRefresh: z.boolean() });
const changeSchema = z.union([
  z.strictObject({ action: z.enum(["install", "enable", "disable", "uninstall", "restart"]) }),
  z.strictObject({ action: z.literal("configure"), preferences }),
]);
const recordSchema = z.strictObject({
  schema: z.literal(1), apiVersion: z.number().int(), installed: z.boolean(), enabled: z.boolean(), preferences,
});
type InstallRecord = z.infer<typeof recordSchema>;
type Control = z.infer<typeof changeSchema>;

export interface PluginHost {
  store: Pick<Store, "getKv" | "setKv">;
  modules?: StudioModules;
  changed(): void;
  refresh(id: string): void;
  subscribe(listener: (event: HostEvent) => void): () => void;
}

class InstalledPlugin {
  private readonly worker: PluginProcess;
  private record: InstallRecord;
  private invalid = false;
  private changing = false;
  private closed = false;
  private generation = 0;
  private lifecycle?: PluginLifecycle;
  private workCount = 0;
  private drained?: () => void;
  private switching = false;
  private recovering = false;
  private needsPause = false;
  get faulted() { return this.worker.state === "faulted"; }
  get installed() { return this.record.installed; }
  get enabled() { return !this.closed && !this.switching && this.record.enabled; }
  get revision() { return this.generation; }

  attach(lifecycle: PluginLifecycle) {
    if (this.lifecycle) throw new Error("内部插件重复绑定 " + this.spec.id);
    this.lifecycle = lifecycle;
  }

  enter() {
    if (!this.enabled) throw new HostError("read_only", this.spec.name + "已停用或正在切换。");
    this.workCount++;
    return () => { if (--this.workCount === 0) this.drained?.(); };
  }

  // Inconsistent data must not activate a dependent in the absence of its provider.
  reconcile(installed: boolean, enabled: boolean) {
    if (this.invalid || (installed && enabled)) return;
    const next = { ...this.record, installed: this.record.installed && installed, enabled: this.record.enabled && installed && enabled };
    // Restoring the provider and reopening the Host must not silently re-grant a previously blocked dependent.
    if (next.installed !== this.record.installed || next.enabled !== this.record.enabled) this.save(next);
  }
  private unsubscribe?: () => void;
  private readonly refreshTimers = new Map<RefreshEvent, NodeJS.Timeout>();

  constructor(readonly spec: PluginRegistration, private readonly host: PluginHost) {
    this.worker = new PluginProcess(spec, () => {
      if (!this.closed && !this.changing) this.host.changed();
    });
    const key = `internal.plugin:${spec.id}`;
    const saved = host.store.getKv(key);
    const initial = !saved && spec.preinstalled === true;
    this.record = { schema: 1, apiVersion: spec.apiVersion, installed: initial, enabled: initial, preferences: { sessionTool: false, autoRefresh: false } };
    if (saved) {
      try {
        const record = recordSchema.parse(JSON.parse(saved.value));
        if (record.apiVersion !== spec.apiVersion || (record.enabled && !record.installed)) throw new Error();
        this.record = record;
      } catch {
        // Never enable a preinstalled plugin on malformed or newer data. Keep the original record untouched.
        this.invalid = true;
      }
    }
    this.listen();
  }

  status(): InternalPluginStatus {
    const { operations: _, ...manifest } = this.spec;
    const { installed, enabled, preferences } = this.record;
    return {
      ...manifest, installed, enabled, revision: this.revision, preferences: { ...preferences },
      state: !installed ? "uninstalled" : !enabled ? "disabled" : this.worker.state,
      ...(this.invalid ? { error: "本地安装记录损坏或来自不兼容版本，请检查工作台版本。" } :
        this.worker.error ? { error: this.worker.error } : {}),
    };
  }

  allows(operation: Operation) {
    if (!this.enabled || !this.spec.operations.includes(operation)) return false;
    const { permission, kind } = operations[operation];
    if (!this.spec.permissions.includes(permission)) return false;
    if (kind === "event") return this.record.preferences.autoRefresh;
    if (kind === "tool") return this.record.preferences.sessionTool;
    return true;
  }

  async call<K extends Operation>(operation: K, input: () => Input<K>): Promise<Output<K>> {
    if (this.switching || this.recovering) throw new HostError("conflict", "插件正在切换，请稍后重试。");
    if (!this.allows(operation)) throw new HostError("read_only", "内部插件已停用或未获授权。");
    const generation = this.generation;
    const check = () => {
      if (generation !== this.generation || !this.allows(operation)) throw new HostError("read_only", "插件授权已变更，请重试。");
    };
    const value = await this.worker.call(operation, () => {
      check();
      return input();
    });
    check();
    return value;
  }

  private listen() {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    for (const timer of this.refreshTimers.values()) clearTimeout(timer);
    this.refreshTimers.clear();
    const topics = this.spec.operations.filter((key): key is RefreshEvent => operations[key].kind === "event" && this.allows(key));
    if (!topics.length) return;
    this.unsubscribe = this.host.subscribe(event => {
      for (const topic of topics) {
        if (!this.allows(topic) || this.refreshTimers.has(topic) || !operations[topic].matches(event)) continue;
        this.refreshTimers.set(topic, setTimeout(() => {
          this.refreshTimers.delete(topic);
          // No transcript, task, or session fields are forwarded to the subscriber.
          void this.call(topic, () => null).then(result => {
            if (result.refresh && this.allows(topic)) this.host.refresh(this.spec.id);
          }).catch(() => { /* Retired requests cannot refresh the UI. Worker faults surface in settings. */ });
        }, 250));
      }
    });
  }

  private save(next: InstallRecord) {
    if (this.closed) throw new HostError("conflict", "工作台正在关闭。");
    const key = `internal.plugin:${this.spec.id}`;
    this.host.store.setKv(key, JSON.stringify(next));
    this.record = next;
    this.generation++;
    this.listen();
  }

  private async pause() {
    this.needsPause = true;
    try {
      await this.lifecycle?.pause?.();
      this.needsPause = false;
    } finally {
      await this.worker.stop();
    }
  }

  async change(control: Control) {
    if (this.closed || this.changing) throw new HostError("conflict", "插件正在切换或工作台正在关闭。");
    if (this.invalid) throw new HostError("conflict", "安装记录无法读取，未覆盖原数据。");
    const { installed, enabled } = this.record;
    const { action } = control;
    if (!installed && action !== "install") throw new HostError("conflict", "请先安装插件。");
    // Restart a dead worker without disturbing already admitted orders, editor tickets or dependent listeners.
    const repair = enabled && action === "restart" && this.faulted;
    if (enabled && !repair && (action === "disable" || action === "uninstall" || action === "restart") &&
      (this.workCount || this.lifecycle?.busy?.())) {
      throw new HostError("conflict", this.spec.name + "仍有任务或资源在使用，请先完成或取消后再试。");
    }
    this.changing = true;
    try {
      if (repair) {
        this.recovering = true;
        await this.worker.stop();
        if (this.closed) throw new HostError("conflict", "工作台正在关闭。");
        await this.worker.start();
      } else if (action === "configure") {
        const prefs: InternalPluginPreferences = control.preferences;
        if ((!this.spec.tools.length && !this.spec.events.length) ||
            (prefs.sessionTool && !this.spec.tools.length) || (prefs.autoRefresh && !this.spec.events.length)) {
          throw new HostError("read_only", "当前插件未提供此能力。");
        }
        this.save({ ...this.record, preferences: prefs });
      } else if (action === "install") {
        if (installed) return;
        // Validate the actual local payload and its API before committing the installation.
        try { await this.worker.start(); } finally { await this.worker.stop(); }
        this.save({ ...this.record, installed: true, enabled: false });
      } else {
        if (action === "restart" && !enabled) throw new HostError("conflict", "请先启用插件。");
        if (action === "enable" && enabled) return;
        // If storage refuses revocation, leave the adapter and all of its observers untouched.
        // If teardown fails later, a new Host must not assume the operation completed successfully.
        if (enabled && action !== "restart") this.save({ ...this.record, enabled: false });
        this.switching = true;
        this.generation++;
        this.listen();
        if (enabled || this.needsPause) await this.pause();
        else await this.worker.stop();
        if (action === "disable" || action === "uninstall") {
          if (action === "uninstall") this.save({ ...this.record, installed: false, enabled: false });
          return;
        }
        if (this.closed) throw new HostError("conflict", "工作台正在关闭。");
        await this.worker.start();
        if (this.closed) throw new HostError("conflict", "工作台正在关闭。");
        this.switching = false;
        try {
          this.save({ ...this.record, enabled: true });
          await this.lifecycle?.resume?.();
        } catch (error) {
          this.switching = true;
          await this.pause();
          throw error;
        }
      }
    } catch (error) {
      if (this.switching && !this.closed && this.record.enabled && this.lifecycle) {
        this.save({ ...this.record, enabled: false });
      }
      throw error;
    } finally {
      this.switching = false;
      this.recovering = false;
      this.changing = false;
      if (!this.closed) this.host.changed();
    }
  }

  async stop() {
    this.closed = true;
    this.generation++;
    this.listen();
    const exit = this.worker.stop();
    if (!this.workCount) return exit;
    // Revoke new work immediately, but let already admitted host adapters finish before closing their store.
    const drain = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new HostError("runtime_error", this.spec.name + "仍有未退出的操作。")), 15000);
      this.drained = () => { clearTimeout(timer); resolve(); };
    });
    const results = await Promise.allSettled([exit, drain]);
    const error = results.find(result => result.status === "rejected");
    if (error) throw error.reason;
  }
}

/** Installation state belongs to this Host, never to a browser window or a global process registry. */
export class InternalPluginManager {
  private readonly entries: Map<string, InstalledPlugin>;
  private readonly ending = new StopOnce();
  private switching = false;
  private closed = false;
  constructor(host: PluginHost) {
    this.entries = new Map();
    for (const spec of internalCatalog) {
      const module = internalPluginModules[spec.id];
      if (module && host.modules && !host.modules[module]) continue;
      const entry = new InstalledPlugin(spec, host);
      for (const dependency of spec.requires ?? []) {
        const parent = this.entries.get(dependency);
        entry.reconcile(!!parent?.installed, !!parent?.enabled);
      }
      this.entries.set(spec.id, entry);
    }
  }

  list() { return [...this.entries.values()].map(entry => entry.status()); }

  revision(id: string) { return this.get(id).revision; }

  enabled(id: string) {
    return !this.closed && this.entries.get(id)?.enabled === true;
  }

  attach(id: string, lifecycle: PluginLifecycle) { this.get(id).attach(lifecycle); }

  /** Previously discovered tools cannot survive a disable/reinstall cycle. */
  guard(ids: readonly string[]) {
    const entries = ids.map(id => this.get(id));
    const revisions = entries.map(entry => entry.revision);
    return () => entries.every((entry, index) => entry.enabled && entry.revision === revisions[index]);
  }

  /** Reserve all required capabilities before permitting side effects. Release synchronously for synchronous tools. */
  work<T>(ids: readonly string[], work: () => T): T {
    const entries = [...new Set(ids)].map(id => this.get(id));
    if (entries.some(entry => !entry.enabled)) throw new HostError("read_only", "内部插件已停用或正在切换。");
    const release = entries.map(entry => entry.enter());
    const done = () => { for (const leave of release) leave(); };
    try {
      const result = work();
      if (result instanceof Promise) return result.finally(done) as T;
      done();
      return result;
    } catch (error) { done(); throw error; }
  }

  private get(id: string) {
    const entry = this.entries.get(id);
    if (!entry) throw new HostError("not_found", "当前版本没有这个内部插件。");
    return entry;
  }

  async change(id: string, body: unknown) {
    const entry = this.get(id);
    const control = changeSchema.safeParse(body);
    if (!control.success) throw new HostError("bad_request", "请检查插件操作和设置。");
    if (this.switching || this.closed) throw new HostError("conflict", "插件正在切换或工作台正在关闭。");
    const { action } = control.data;
    for (const parentId of entry.spec.requires ?? []) {
      const parent = this.get(parentId);
      if (action === "install" && !parent.installed) throw new HostError("conflict", "请先安装" + parent.spec.name + "。");
      if ((action === "enable" || action === "restart") && !parent.enabled) throw new HostError("conflict", "请先启用" + parent.spec.name + "。");
    }
    for (const child of this.entries.values()) {
      if (!child.spec.requires?.includes(id)) continue;
      if (action === "uninstall" && child.installed) throw new HostError("conflict", "请先卸载" + child.spec.name + "。");
      if ((action === "disable" || (action === "restart" && !entry.faulted)) && child.enabled) throw new HostError("conflict", "请先停用" + child.spec.name + "。");
    }
    this.switching = true;
    try { await entry.change(control.data); } finally { this.switching = false; }
  }

  allows(id: string, operation: Operation) { return this.get(id).allows(operation); }

  call<K extends Operation>(id: string, operation: K, input: () => Input<K>) {
    return this.get(id).call(operation, input);
  }

  stop() {
    return this.ending.run(async () => {
      this.closed = true;
      const results = await Promise.allSettled([...this.entries.values()].reverse().map(entry => entry.stop()));
      const failures = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
      if (failures.length) throw new AggregateError(failures, "内部插件退出失败。");
    });
  }
}
