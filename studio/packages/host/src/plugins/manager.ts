import { z } from "zod";
import { internalPluginModules, type HostEvent, type InternalPluginStatus, type InternalPluginPreferences, type StudioModules } from "@amo-studio/protocol";
import { HostError } from "../core/shared.js";
import { StopOnce } from "../core/lifecycle.js";
import type { Store } from "../store/store.js";
import { internalCatalog, operations } from "./catalog.js";
import { PluginProcess } from "./process.js";
import type { Input, Operation, Output, PluginRegistration, RefreshEvent, PluginLifecycle } from "./sdk.js";

const preferences = z.strictObject({ sessionTool: z.boolean(), autoRefresh: z.boolean(), deliveryReport: z.boolean().optional(), reportCode: z.boolean().optional() });
const changeSchema = z.union([
  z.strictObject({ action: z.enum(["enable", "disable", "restart"]) }),
  z.strictObject({ action: z.literal("configure"), preferences }),
]);
const recordSchema = z.strictObject({
  schema: z.literal(1), apiVersion: z.number().int(), installed: z.boolean(), enabled: z.boolean(), stopping: z.literal(true).optional(), preferences,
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
  private drainTimer?: NodeJS.Timeout;
  private stopError?: string;
  private finalizing?: Promise<void>;
  get graceful() { return !!this.lifecycle?.drain; }
  get accepting() { return this.enabled && !this.record.stopping; }
  get faulted() { return this.worker.state === "faulted"; }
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
  reconcile(parentEnabled: boolean) {
    // Do not silently re-enable dependents when a provider returns.
    if (!parentEnabled && this.record.enabled) this.save({ ...this.record, enabled: false });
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
    this.record = { schema: 1, apiVersion: spec.apiVersion, installed: true, enabled: initial, preferences: { sessionTool: false, autoRefresh: false } };
    if (saved) {
      try {
        const record = recordSchema.parse(JSON.parse(saved.value));
        if (record.apiVersion !== spec.apiVersion || (record.enabled && !record.installed) || (record.stopping && !record.enabled)) throw new Error();
        // The bundle determines availability. A legacy removal revokes activation but keeps preferences.
        this.record = { ...record, installed: true };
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
      ...(this.record.stopping && { stopping: true as const, ...(this.stopError && { stopError: this.stopError }) }),
      state: !enabled ? "disabled" : this.worker.state,
      ...(this.invalid ? { error: "本地插件记录损坏或来自不兼容版本，请检查工作台版本。" } :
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
      const finishing = this.record.stopping && generation + 1 === this.generation;
      if (generation !== this.generation && !finishing || !this.allows(operation)) throw new HostError("read_only", "插件授权已变更，请重试。");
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

  // The intent is durable before the scheduler is fenced. Only this plugin drains,
  // so neither an Editor exit nor a slow Windows operation holds the global switch.
  resumeDrain() {
    if (!this.record.stopping || this.closed || this.finalizing) return;
    clearTimeout(this.drainTimer);
    this.stopError = undefined;
    try {
      this.lifecycle?.drain?.();
      this.checkDrain();
    } catch (error) { this.drainFailed(error); }
  }

  private drainFailed(error: unknown) {
    if (this.closed) return;
    this.stopError = error instanceof Error ? error.message.slice(0, 360) : "未能完成收尾，请核对占用后重试。";
    this.host.changed();
  }

  private checkDrain() {
    if (this.closed || !this.record.stopping || this.finalizing) return;
    try {
      if (this.workCount || this.lifecycle?.busy?.()) {
        this.drainTimer = setTimeout(() => this.checkDrain(), 500);
        this.drainTimer.unref();
        return;
      }
      this.switching = true;
      this.finalizing = this.pause().then(() => {
        if (!this.closed) this.save({ ...this.record, enabled: false, stopping: undefined });
      }).catch(error => this.drainFailed(error)).finally(() => {
        this.finalizing = undefined;
        this.switching = false;
        if (!this.closed) this.host.changed();
      });
    } catch (error) { this.drainFailed(error); }
  }

  async change(control: Control) {
    if (this.closed || this.changing) throw new HostError("conflict", "插件正在切换或工作台正在关闭。");
    if (this.invalid) throw new HostError("conflict", "插件记录无法读取，未覆盖原数据。");
    const { enabled } = this.record;
    const { action } = control;
    if (this.record.stopping) {
      if (action !== "disable") throw new HostError("conflict", "插件正在停用，请等待收尾完成。");
      if (this.stopError) {
        this.resumeDrain();
        if (!this.stopError) this.host.changed();
      }
      return;
    }
    if (enabled && action === "disable" && this.lifecycle?.drain) {
      this.save({ ...this.record, stopping: true });
      this.resumeDrain();
      this.host.changed();
      // Idle adapters can finish in this request. A busy adapter continues independently.
      if (this.finalizing) await this.finalizing;
      return;
    }
    // Restart a dead worker without disturbing already admitted orders, editor tickets or dependent listeners.
    const repair = enabled && action === "restart" && this.faulted;
    if (enabled && !repair && (action === "disable" || action === "restart") &&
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
        const orders = this.spec.id === "orders" && this.spec.permissions.includes("orders.manage");
        if ((!orders && (!this.spec.tools.length && !this.spec.events.length || prefs.deliveryReport !== undefined || prefs.reportCode !== undefined)) ||
            (orders && (!enabled || prefs.deliveryReport === undefined || prefs.reportCode && !prefs.deliveryReport)) ||
            (prefs.sessionTool && !this.spec.tools.length) || (prefs.autoRefresh && !this.spec.events.length)) {
          throw new HostError("read_only", "当前插件未提供此能力。");
        }
        this.save({ ...this.record, preferences: prefs });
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
        if (action === "disable") return;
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
    clearTimeout(this.drainTimer);
    if (this.finalizing) await this.finalizing;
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

/** Activation state belongs to this Host, never to a browser window or a global process registry. */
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
        entry.reconcile(!!parent?.enabled);
      }
      this.entries.set(spec.id, entry);
    }
  }

  list() { return [...this.entries.values()].map(entry => entry.status()); }

  preferences(id: string) { return this.get(id).status().preferences; }

  revision(id: string) { return this.get(id).revision; }

  resumeDrains() {
    for (const entry of this.entries.values()) entry.resumeDrain();
  }

  accepting(id: string) {
    return !this.closed && this.entries.get(id)?.accepting === true;
  }

  enabled(id: string) {
    return !this.closed && this.entries.get(id)?.enabled === true;
  }

  attach(id: string, lifecycle: PluginLifecycle) { this.get(id).attach(lifecycle); }

  /** Previously discovered tools cannot survive a disable/re-enable cycle. */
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
    if (!control.success) {
      if (body && typeof body === "object" && "action" in body && (body.action === "install" || body.action === "uninstall")) {
        throw new HostError("bad_request", "内部插件不支持安装或卸载操作。");
      }
      throw new HostError("bad_request", "请检查插件操作和设置。");
    }
    if (this.switching || this.closed) throw new HostError("conflict", "插件正在切换或工作台正在关闭。");
    const { action } = control.data;
    for (const parentId of entry.spec.requires ?? []) {
      const parent = this.get(parentId);
      if ((action === "enable" || action === "restart") && !parent.enabled) throw new HostError("conflict", "请先启用" + parent.spec.name + "。");
    }
    for (const child of this.entries.values()) {
      if (!child.spec.requires?.includes(id)) continue;
      if ((action === "disable" || (action === "restart" && !entry.faulted)) && child.enabled) throw new HostError("conflict", "请先停用" + child.spec.name + "。");
    }
    if (action === "disable" && entry.graceful) return entry.change(control.data);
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
