import { randomUUID } from "node:crypto";
import type { ExternalPreview, ExternalRequest, ExternalResponse, ExternalSignal, ExternalStatus, HostEvent, Task } from "@amo-studio/protocol";
import { PendingWork, StopOnce } from "../../core/lifecycle.js";
import { HostError } from "../../core/shared.js";
import type { Store } from "../../store/store.js";
import { compareVersions, parseExternal, validateExternalResult } from "./package.js";
import { checked, confirmation, control, decode, inputText, inspect, invocation, permissionCheck, previewSchema, settingsFor, type Installation } from "./records.js";
import { ExternalSandbox } from "./sandbox.js";

interface ExternalHost {
  store: Store;
  changed(): void;
  signal(event: ExternalSignal): void;
  createTodo(workspaceId: string, title: string): Promise<string>;
}
type Proposal = { title: string; expires: number };
type Call = Pick<ExternalRequest, "kind" | "id" | "input">;
const externalPluginKey = (id: string) => `external.plugin:${id}`;
const conflict = (message: string) => new HostError("conflict", message);
const denied = () => new HostError("read_only", "插件已停用、授权已变更或调用超出范围，请刷新后重试。");
const local = (task: Task) => !task.remote && !task.botId && !task.archivedAt;
const minute = 60_000;

class Entry {
  readonly sandbox = new ExternalSandbox();
  readonly proposals = new Map<string, Proposal>();
  revision: string = randomUUID();
  timer?: NodeJS.Timeout;
  notificationAt = 0;
  failures: number[] = [];
  error?: string;
  queue: Promise<void> = Promise.resolve();
  waiting = 0;
  confirming = false;
  changing = false;
  cancelWait?: () => void;
  manifest;
  code;
  previous?: ExternalPreview;

  constructor(public record: Installation) {
    const pkg = parseExternal(record.current.source);
    this.manifest = pkg.manifest;
    this.code = pkg.files["main.js"];
    if (record.previous) this.previous = inspect(record.previous.source);
  }

  status(): ExternalStatus {
    const { record, revision, manifest, previous, error } = this;
    return {
      manifest, revision, previous, digest: record.current.digest, error,
      enabled: record.enabled, grants: [...record.grants], workspaceId: record.workspaceId, settings: { ...record.current.settings },
      state: !record.enabled ? "disabled" : error ? "faulted" : this.sandbox.running ? "running" : "ready",
    };
  }

  reset() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.proposals.clear();
    this.revision = randomUUID();
    this.failures = [];
    this.error = undefined;
  }
}

/** External programs never share a realm, capability token or mutable record with bundled plugins. */
export class ExternalPluginManager {
  private readonly entries = new Map<string, Entry>();
  private readonly closing = new StopOnce();
  private readonly confirmations = new PendingWork();
  private readonly queued = new Set<() => void>();
  private running = 0;
  private readonly unavailable = new Set<string>();
  private changing = false;

  constructor(private readonly host: ExternalHost) {
    for (const row of host.store.listKv("external.plugin:")) {
      const id = row.key.slice("external.plugin:".length);
      try { this.entries.set(id, new Entry(decode(id, row.value))); }
      catch { this.unavailable.add(id); } // Fail closed. A newer version's record is never implicitly replaced.
    }
  }

  list() { return [...this.entries.values()].map(entry => entry.status()); }

  get busy() {
    return this.changing || [...this.entries.values()].some(entry => entry.waiting || entry.timer || entry.confirming);
  }

  // A burst of task updates must not spawn one Wasm engine per installed plugin at once.
  private async reserve(entry: Entry) {
    if (this.running >= 3) {
      await new Promise<void>((resolve, reject) => {
        const ready = () => {
          this.queued.delete(ready);
          entry.cancelWait = undefined;
          resolve();
        };
        entry.cancelWait = () => {
          this.queued.delete(ready);
          entry.cancelWait = undefined;
          reject(denied());
        };
        this.queued.add(ready);
      });
    } else this.running++;
    return () => {
      const next = this.queued.values().next().value;
      if (next) next();
      else this.running--;
    };
  }

  preview(body: unknown) { return inspect(checked(previewSchema, body).source); }

  private workspace(id?: string) {
    if (!id) return;
    const workspace = this.host.store.getWorkspace(id);
    if (!workspace || workspace.archivedAt || workspace.builtin) throw denied();
  }

  private require(id: string, revision: string) {
    const entry = this.entries.get(id);
    if (!entry || entry.changing || this.closing.started || entry.revision !== revision) throw denied();
    return entry;
  }

  private active(id: string, revision: string) {
    const entry = this.require(id, revision);
    if (!entry.record.enabled) throw denied();
    this.workspace(entry.record.workspaceId);
    return entry;
  }

  private write(id: string, record: Installation) {
    if (this.closing.started) throw denied();
    this.host.store.setKv(externalPluginKey(id), JSON.stringify(record));
  }

  async change(id: string, body: unknown) {
    if (this.changing || this.closing.started) throw conflict("插件正在切换或工作台正在关闭。");
    if (this.unavailable.has(id)) throw conflict("安装记录损坏或来自更高版本，已保留原始记录。");
    const command = checked(control, body);
    const old = this.entries.get(id);
    if (command.revision !== old?.revision) throw denied();
    if (old?.confirming) throw conflict("请等待当前任务创建完成。");
    let installation: Installation | undefined;
    if (command.action === "install") {
      const info = inspect(command.source);
      if (info.digest !== command.digest || info.manifest.id !== id) throw conflict("文件与预览不一致，请重新选择。");
      if (old && compareVersions(info.manifest.version, old.manifest.version) <= 0) throw conflict("升级版本必须高于当前版本。");
      if (!old && this.entries.size >= 24) throw conflict("最多可安装 24 个外部插件。");
      installation = { schema: 1, enabled: false, grants: [], previous: old?.record.current,
        current: { source: command.source, digest: info.digest, buckets: old?.record.current.buckets ?? [],
          settings: settingsFor(info.manifest, old?.record.current.settings ?? {}, true) } };
      if (!old) {
        this.write(id, installation);
        this.entries.set(id, new Entry(installation));
        this.host.changed();
        return;
      }
    }
    if (!old) throw denied();
    this.changing = old.changing = true;
    const row = old.record;
    try {
      let next: Installation | undefined;
      let probe = false;
      switch (command.action) {
        case "enable":
          if (row.enabled) throw conflict("请先停用插件，再重新授权。");
          permissionCheck(old.manifest, command.grants, command.workspaceId);
          this.workspace(command.workspaceId);
          next = { ...row, enabled: true, grants: command.grants, workspaceId: command.workspaceId };
          probe = true;
          break;
        case "restart":
          if (!row.enabled) throw denied();
          next = row;
          probe = true;
          break;
        case "configure":
          next = { ...row, current: { ...row.current, settings: settingsFor(old.manifest, command.settings) } };
          break;
        case "install":
          next = installation!;
          break;
        case "rollback":
          if (!row.previous) throw conflict("没有可回退的版本。");
          next = { schema: 1, current: row.previous, enabled: false, grants: [] };
          break;
        case "disable":
          next = { ...row, enabled: false, grants: [], workspaceId: undefined };
          break;
        case "uninstall": break;
      }
      // Revocation fences both queued and executing calls before waiting for the old child to exit.
      clearTimeout(old.timer);
      old.timer = undefined;
      old.cancelWait?.();
      await old.sandbox.stop();
      await old.queue;
      if (this.closing.started) throw denied();
      if (next) {
        if (probe) {
          const release = await this.reserve(old);
          try {
            if (this.closing.started) throw denied();
            await old.sandbox.execute(old.code, null);
          } finally { release(); }
          if (this.closing.started) throw denied();
          this.workspace(next.workspaceId);
        }
        this.write(id, next);
        this.entries.set(id, new Entry(next));
      } else {
        this.host.store.deleteKv(externalPluginKey(id));
        this.entries.delete(id);
      }
      old.reset();
    } finally {
      this.changing = old.changing = false;
      if (!this.closing.started) this.host.changed();
    }
  }

  async invoke(id: string, body: unknown) {
    const command = checked(invocation, body);
    const { manifest } = this.active(id, command.revision);
    if (command.kind === "panel" ? !manifest.contributes.sidebar || command.id !== undefined && command.id !== "sidebar"
      : !manifest.contributes.commands.some(c => c.id === command.id)) throw denied();
    return this.enqueue(id, command.revision, { kind: command.kind, id: command.id ?? "sidebar", input: command.input ?? "" });
  }

  tool(id: string, revision: string, name: string, input: unknown, allowed: () => boolean) {
    const entry = this.active(id, revision);
    if (!entry.record.grants.includes("tools") || !entry.manifest.contributes.tools.some(tool => tool.id === name)) throw denied();
    return this.enqueue(id, revision, { kind: "tool", id: name, input: checked(inputText, input) }, allowed);
  }

  async confirm(id: string, body: unknown) {
    const { revision, proposalId } = checked(confirmation, body);
    const entry = this.active(id, revision);
    const proposal = entry.proposals.get(proposalId);
    const { grants, workspaceId } = entry.record;
    if (!workspaceId || !grants.includes("tasks.create") || !proposal || proposal.expires < Date.now() || entry.confirming) throw denied();
    entry.proposals.delete(proposalId);
    entry.confirming = true;
    try { return { taskId: await this.confirmations.track(() => this.host.createTodo(workspaceId, proposal.title)) }; }
    finally { entry.confirming = false; }
  }

  private enqueue(id: string, revision: string, call: Call, allowed = () => true) {
    const entry = this.active(id, revision);
    if (entry.waiting >= 6) throw conflict("插件请求过多，请稍后再试。");
    const check = () => {
      if (this.active(id, revision) !== entry || !allowed()) throw denied();
    };
    entry.waiting++;
    const job = entry.queue.then(async () => {
      check();
      const release = await this.reserve(entry);
      try {
        check();
        return await this.execute(entry, call, check);
      } finally { release(); }
    });
    entry.queue = job.then(() => {}, () => {}).finally(() => { entry.waiting--; });
    return job;
  }

  private async execute(entry: Entry, call: Call, check: () => void) {
    const { revision, manifest: { id } } = entry;
    entry.failures = entry.failures.filter(time => Date.now() - time < minute);
    if (entry.failures.length >= 3) throw conflict("插件连续失败，请在外部插件设置中重试。");
    const { current, grants, workspaceId } = entry.record;
    const request: ExternalRequest = { ...call, settings: current.settings, grants };
    if (grants.includes("storage")) request.data = current.buckets.find(row => row.workspaceId === workspaceId)?.data;
    if (grants.includes("tasks.read")) request.tasks = this.host.store.listTasks()
      .filter(task => local(task) && task.workspaceId === workspaceId)
      .slice(0, 100).map(({ title, column }) => ({ title: title.slice(0, 512), column }));
    let result;
    try {
      const raw = await entry.sandbox.execute(entry.code, JSON.stringify(request));
      check();
      result = validateExternalResult(JSON.parse(raw), request);
    } catch (error) {
      check();
      entry.failures.push(Date.now());
      entry.error = entry.failures.length >= 3 ? "连续失败，已暂停自动调用。请重试或停用插件。" : "插件执行失败，请检查插件或授权。";
      this.host.changed();
      throw error instanceof HostError ? error : new HostError("runtime_error", "插件返回了无效内容。");
    }
    const reply: ExternalResponse = {};
    if (result.text !== undefined) reply.text = result.text;
    if (result.view) reply.view = result.view;
    if (result.data !== undefined) {
      const buckets = current.buckets.filter(row => row.workspaceId !== workspaceId);
      if (buckets.length >= 16) throw conflict("此插件已达到工作区存储上限。");
      buckets.push({ workspaceId, data: result.data });
      const next = { ...entry.record, current: { ...current, buckets } };
      this.write(id, next);
      entry.record = next;
    }
    if (result.task) {
      const proposalId = randomUUID();
      entry.proposals.clear();
      entry.proposals.set(proposalId, { title: result.task.title, expires: Date.now() + 5 * minute });
      reply.task = result.task;
      reply.proposalId = proposalId;
    }
    if (entry.error) { entry.error = undefined; this.host.changed(); }
    if (result.data !== undefined || result.notification || call.kind === "event") {
      const notification = Date.now() - entry.notificationAt >= 1500 ? result.notification : undefined;
      if (notification) entry.notificationAt = Date.now();
      this.host.signal({ type: "external-plugin.updated", pluginId: id, revision, notification });
    }
    return reply;
  }

  onEvent(event: HostEvent) {
    if (this.closing.started || event.type !== "task.upserted" || event.task.remote || event.task.botId) return;
    for (const [id, entry] of this.entries) {
      if (entry.changing || entry.timer || !entry.record.enabled || !entry.record.grants.includes("events")
        || entry.record.workspaceId && entry.record.workspaceId !== event.task.workspaceId) continue;
      const revision = entry.revision;
      entry.timer = setTimeout(() => {
        entry.timer = undefined;
        try {
          void this.enqueue(id, revision, { kind: "event", id: "tasks.changed", input: "" }).catch(() => {});
        } catch { /* Revoked, archived or already at capacity. */ }
      }, 400);
      entry.timer.unref();
    }
  }

  stop() {
    return this.closing.run(async () => {
      const results = await Promise.allSettled([...this.entries.values()].map(async entry => {
        entry.reset();
        entry.cancelWait?.();
        await entry.sandbox.stop();
        await entry.queue;
      }));
      await this.confirmations.drain();
      const failures = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
      if (failures.length) throw new AggregateError(failures, "外部插件回收失败。");
    });
  }
}
