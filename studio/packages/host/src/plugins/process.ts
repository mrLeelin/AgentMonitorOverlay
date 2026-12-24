import { fork, type ChildProcess } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { operations } from "./catalog.js";
import { HostError } from "../core/shared.js";
import type { Input, Operation, Output, PluginRegistration, PluginReply } from "./sdk.js";

type Waiting = {
  operation?: Operation;
  resolve(value: unknown): void;
  reject(reason: Error): void;
  timer: NodeJS.Timeout;
};

interface Instance {
  child: ChildProcess;
  ready: Promise<void>;
  exited: Promise<void>;
  pending: Map<number, Waiting>;
  online: boolean;
}

function launch(id: string) {
  // Resolve from the immutable program, never a workspace, preference, environment variable or plugin-supplied path.
  const ext = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
  const runner = fileURLToPath(new URL("./runner" + ext, import.meta.url));
  const payload = fileURLToPath(new URL("./packages/" + id + ext, import.meta.url));
  const env: NodeJS.ProcessEnv = { ELECTRON_RUN_AS_NODE: "1" };
  for (const name of ["SystemRoot", "TZ", "LANG"]) if (process.env[name]) env[name] = process.env[name];
  return fork(runner, [id], {
    windowsHide: true, cwd: dirname(runner), env, stdio: ["ignore", "ignore", "ignore", "ipc"],
    execArgv: ["--permission", "--allow-fs-read=" + payload, "--experimental-vm-modules", "--no-addons", "--max-old-space-size=256"],
  });
}

const unavailable = (message: string) => new HostError("runtime_error", message);

/** One process per enabled plugin per Host. No replays: only a subsequent request may start a fresh process. */
export class PluginProcess {
  private current?: Instance;
  private retiring?: Instance;
  private sequence = 0;
  private failures: number[] = [];
  private fault?: string;
  get state() { return this.fault ? "faulted" : this.current?.online ? "running" : "ready"; }
  get error() { return this.fault; }

  constructor(private readonly spec: PluginRegistration, private readonly changed: () => void) {}

  private record(message: string) {
    const now = Date.now();
    this.failures = this.failures.filter(at => now - at < 60000);
    this.failures.push(now);
    this.fault = this.failures.length >= 3 ? "插件连续启动或运行失败，请在内部插件页重试。" : message;
    this.changed();
  }

  private retire(instance: Instance, message: string, failed: boolean) {
    if (this.current !== instance) return;
    this.current = undefined;
    for (const request of instance.pending.values()) {
      clearTimeout(request.timer);
      request.reject(unavailable(message));
    }
    instance.pending.clear();
    this.retiring = instance;
    void instance.exited.then(() => { if (this.retiring === instance) this.retiring = undefined; });
    const child = instance.child;
    if (child.exitCode === null && !child.signalCode) {
      // kill() can return false or throw. The runner also exits when its private pipe closes.
      let signalled = false;
      try { signalled = child.kill(); } catch { /* wait for confirmed exit below */ }
      try { if (!signalled && child.connected) child.disconnect(); } catch { /* already disconnected */ }
    }
    if (failed) this.record(message);
  }

  private wait(instance: Instance, seq: number, operation?: Operation): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.retire(instance, "插件响应超时，请重试。", true), 15000);
      instance.pending.set(seq, { resolve, reject, timer, operation });
    });
  }

  private receive(instance: Instance, reply: PluginReply) {
    if (instance !== this.current) return;
    const invalid = () => this.retire(instance, "插件接口或返回格式不兼容。", true);
    if (!reply || typeof reply !== "object") return invalid();
    const seq = reply.kind === "ready" ? 0 : reply.seq;
    const request = instance.pending.get(seq);
    if (!request) return invalid();
    if (reply.kind === "ready") {
      const spec = this.spec;
      if (instance.online || reply.id !== spec.id || reply.version !== spec.version || reply.apiVersion !== spec.apiVersion ||
        !Array.isArray(reply.operations) || JSON.stringify([...reply.operations].sort()) !== JSON.stringify([...spec.operations].sort())) return invalid();
      instance.online = true;
      // Idle workers must not pin an embedded Host. Pending calls and shutdown have their own deadlines.
      instance.child.unref();
      instance.child.channel?.unref();
      this.fault = undefined;
    } else if (!instance.online || reply.kind !== "result") {
      return this.retire(instance, "插件处理请求失败。", true);
    } else if (!request.operation || !operations[request.operation].reply.safeParse(reply.value).success) {
      // Use the decoder of the original request, never a decoder chosen by the child.
      return invalid();
    }
    clearTimeout(request.timer);
    instance.pending.delete(seq);
    request.resolve(reply.kind === "result" ? reply.value : undefined);
    if (seq === 0) this.changed();
  }

  private open(): Instance {
    if (this.current) return this.current;
    if (this.retiring) throw new HostError("conflict", "上一个插件进程尚未退出，暂时无法启动。");
    if (this.failures.filter(at => Date.now() - at < 60000).length >= 3) throw unavailable(this.fault!);
    let child: ChildProcess;
    try { child = launch(this.spec.id); }
    catch {
      this.record("插件进程启动失败。");
      throw unavailable(this.fault!);
    }
    const instance: Instance = {
      child, online: false, pending: new Map(), ready: Promise.resolve(),
      // On Windows an explicit IPC disconnect can suppress close. exit confirms process death,
      // and close also handles a failed spawn that never obtained a process.
      exited: new Promise<void>(resolve => {
        child.once("exit", () => resolve());
        child.once("close", () => resolve());
      }),
    };
    this.current = instance;
    instance.ready = this.wait(instance, 0).then(() => undefined);
    child.on("message", (reply: PluginReply) => this.receive(instance, reply));
    const failed = () => this.retire(instance, "插件进程意外退出，下次请求会重新启动。", true);
    child.on("error", failed);
    child.once("disconnect", failed);
    child.once("exit", failed);
    child.once("close", failed);
    return instance;
  }

  async start() { await this.open().ready; }

  async call<K extends Operation>(operation: K, read: () => Input<K>): Promise<Output<K>> {
    if (!this.spec.operations.includes(operation)) throw new HostError("read_only", "插件未登记此操作。");
    const instance = this.open();
    await instance.ready;
    if (instance !== this.current) throw unavailable("插件已停止。");
    if (instance.pending.size >= 8) throw new HostError("conflict", "插件正忙，请稍后重试。");
    // Awaiting the handshake can cross a revocation. Read through the broker only at the synchronous send boundary.
    const input = read();
    const seq = ++this.sequence;
    const result = this.wait(instance, seq, operation);
    const failed = () => this.retire(instance, "插件通信中断。", true);
    try { instance.child.send({ seq, operation, input }, error => { if (error) failed(); }); }
    catch { failed(); }
    return await result as Output<K>;
  }

  async stop() {
    if (this.current) this.retire(this.current, "插件已停止。", false);
    const old = this.retiring;
    if (old) {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([old.exited, new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            // Do not let a stuck process pin Host shutdown or authorize a second generation.
            this.fault = "插件进程未在限定时间内退出，请稍后重试。";
            old.child.unref();
            old.child.channel?.unref();
            reject(unavailable(this.fault));
          }, 3000);
        })]);
      } finally { clearTimeout(timer); }
    }
    this.fault = undefined;
    this.failures = [];
  }
}
