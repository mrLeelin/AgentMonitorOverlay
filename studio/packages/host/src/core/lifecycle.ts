/** A running Host owns its observers and background work. Quiesce every producer before waiting for pending writes. */
export class HostLifecycle {
  private readonly cleanup: Array<() => void | Promise<void>> = [];
  private readonly started = new Set<string>();
  private closing?: Promise<void>;

  get stopped() { return !!this.closing; }

  onStop(stop: () => void | Promise<void>): void {
    if (this.stopped) throw new Error("Host 正在关闭，不能再注册服务。");
    this.cleanup.push(stop);
  }

  start(name: string, start: () => void, stop?: () => void | Promise<void>): void {
    if (this.stopped) throw new Error("Host 正在关闭，不能重新启动服务。");
    if (this.started.has(name)) return;
    this.started.add(name);
    if (stop) this.onStop(stop);
    start();
  }

  stop(): Promise<void> {
    if (this.closing) return this.closing;
    // Save the promise before running callbacks. A synchronous stop can itself emit a shutdown request.
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
    this.closing = promise;
    const pending = this.cleanup.splice(0).reverse().map(async stop => { await stop(); });
    void Promise.allSettled(pending).then(results => {
      const errors = results.flatMap(r => r.status === "rejected" ? [r.reason] : []);
      if (errors.length) reject(new AggregateError(errors, "Host 模块停止时发生错误。"));
      else resolve();
    });
    return promise;
  }
}

/** Track accepted operations until their existing callers have received success or failure. */
export class PendingWork {
  private readonly pending = new Set<Promise<unknown>>();
  private closing = false;

  track<T>(work: () => Promise<T>): Promise<T> {
    if (this.closing) return Promise.reject(new Error("工作台正在关闭。"));
    // Remember the operation before invoking user code, including synchronous event callbacks.
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason: unknown) => void;
    const job = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
    this.pending.add(job);
    const remove = () => this.pending.delete(job);
    void job.then(remove, remove);
    try { resolve(work()); } catch (error) { reject(error); }
    return job;
  }

  async drain(): Promise<void> {
    this.closing = true;
    await Promise.allSettled(this.pending);
  }
}
