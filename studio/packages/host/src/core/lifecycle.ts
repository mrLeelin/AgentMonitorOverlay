/** Publish completion before notifying listeners. Stop callbacks can synchronously request the same shutdown. */
export class StopOnce {
  private completion?: Promise<void>;
  get started() { return !!this.completion; }

  run(stop: () => Promise<void>): Promise<void> {
    if (!this.completion) {
      let finish!: (pending: Promise<void>) => void;
      let reject!: (reason: unknown) => void;
      this.completion = new Promise<void>((resolve, fail) => { finish = resolve; reject = fail; });
      try { finish(stop()); } catch (error) { reject(error); }
    }
    return this.completion;
  }
}

/** Later releases run even when an earlier one failed. A second failure must not hide the first. */
export async function stopInOrder(...steps: Array<() => void | Promise<void>>): Promise<void> {
  const errors: unknown[] = [];
  for (const step of steps) {
    try { const result = step(); if (result) await result; } catch (error) { errors.push(error); }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, "关闭时有多项清理未完成。");
}

/** A running Host owns its observers and background work. Quiesce every producer before waiting for pending writes. */
export class HostLifecycle {
  private readonly cleanup: Array<() => void | Promise<void>> = [];
  private readonly started = new Set<string>();
  private readonly closing = new StopOnce();

  get stopped() { return this.closing.started; }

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
    return this.closing.run(async () => {
      const pending = this.cleanup.splice(0).reverse().map(async stop => { await stop(); });
      const errors = (await Promise.allSettled(pending)).flatMap(r => r.status === "rejected" ? [r.reason] : []);
      if (errors.length) throw new AggregateError(errors, "Host 模块停止时发生错误。");
    });
  }
}

/** Track accepted operations until their existing callers have received success or failure. */
export class PendingWork {
  private readonly pending = new Set<Promise<unknown>>();
  private closing = false;

  get busy(): boolean { return this.pending.size !== 0; }
  get drained(): boolean { return this.closing && !this.busy; }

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
