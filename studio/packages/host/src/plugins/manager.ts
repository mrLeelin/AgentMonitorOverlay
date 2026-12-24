import { z } from "zod";
import type { HostEvent, InternalPluginStatus, InternalPluginPreferences } from "@amo-studio/protocol";
import { HostError } from "../core/shared.js";
import type { Store } from "../store/store.js";
import { internalCatalog, operations } from "./catalog.js";
import { PluginProcess } from "./process.js";
import type { Input, Operation, Output, PluginRegistration, RefreshEvent } from "./sdk.js";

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
      ...manifest, installed, enabled, preferences: { ...preferences },
      state: !installed ? "uninstalled" : !enabled ? "disabled" : this.worker.state,
      ...(this.invalid ? { error: "本地安装记录损坏或来自不兼容版本，请检查工作台版本。" } :
        this.worker.error ? { error: this.worker.error } : {}),
    };
  }

  allows(operation: Operation) {
    if (this.closed || !this.record.enabled || !this.spec.operations.includes(operation)) return false;
    const { permission, kind } = operations[operation];
    if (!this.spec.permissions.includes(permission)) return false;
    if (kind === "event") return this.record.preferences.autoRefresh;
    if (kind === "tool") return this.record.preferences.sessionTool;
    return true;
  }

  async call<K extends Operation>(operation: K, input: () => Input<K>): Promise<Output<K>> {
    if (this.changing) throw new HostError("conflict", "插件正在切换，请稍后重试。");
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

  async change(control: Control) {
    if (this.closed || this.changing) throw new HostError("conflict", "插件正在切换或工作台正在关闭。");
    if (this.invalid) throw new HostError("conflict", "安装记录无法读取，未覆盖原数据。");
    const { installed, enabled } = this.record;
    const { action } = control;
    if (!installed && action !== "install") throw new HostError("conflict", "请先安装插件。");
    this.changing = true;
    try {
      if (action === "configure") {
        const prefs: InternalPluginPreferences = control.preferences;
        if ((prefs.sessionTool && !this.spec.tools.length) || (prefs.autoRefresh && !this.spec.events.length)) {
          throw new HostError("read_only", "当前插件未提供此能力。");
        }
        this.save({ ...this.record, preferences: prefs });
      } else if (action === "install") {
        if (installed) return;
        // Validate the actual local payload and its API before committing the installation.
        try { await this.worker.start(); } finally { await this.worker.stop(); }
        this.save({ ...this.record, installed: true, enabled: false });
      } else if (action === "disable" || action === "uninstall") {
        // A tombstone distinguishes uninstall from first launch. Never delete usage history or preferences.
        this.save({ ...this.record, installed: action !== "uninstall", enabled: false });
        await this.worker.stop();
      } else {
        if (action === "restart") {
          if (!enabled) throw new HostError("conflict", "请先启用插件。");
          this.generation++;
          await this.worker.stop();
          if (this.closed) throw new HostError("conflict", "工作台正在关闭。");
        }
        if (!enabled) this.save({ ...this.record, enabled: true });
        await this.worker.start();
      }
    } finally {
      this.changing = false;
      if (!this.closed) this.host.changed();
    }
  }

  stop() {
    this.closed = true;
    this.generation++;
    this.listen();
    return this.worker.stop();
  }
}

/** Installation state belongs to this Host, never to a browser window or a global process registry. */
export class InternalPluginManager {
  private readonly entries: Map<string, InstalledPlugin>;
  constructor(host: PluginHost) {
    this.entries = new Map(internalCatalog.map(spec => [spec.id, new InstalledPlugin(spec, host)]));
  }

  list() { return [...this.entries.values()].map(entry => entry.status()); }

  private get(id: string) {
    const entry = this.entries.get(id);
    if (!entry) throw new HostError("not_found", "当前版本没有这个内部插件。");
    return entry;
  }

  async change(id: string, body: unknown) {
    const entry = this.get(id);
    const control = changeSchema.safeParse(body);
    if (!control.success) throw new HostError("bad_request", "请检查插件操作和设置。");
    await entry.change(control.data);
  }

  allows(id: string, operation: Operation) { return this.get(id).allows(operation); }

  call<K extends Operation>(id: string, operation: K, input: () => Input<K>) {
    return this.get(id).call(operation, input);
  }

  async stop() { await Promise.all([...this.entries.values()].map(entry => entry.stop())); }
}
