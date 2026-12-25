const DISPATCH_CONCURRENCY = 4;

type Dispatch = { start: () => void; work: () => Promise<void>; done: Promise<void> };

/** Keep the concurrency limit across scans without making a late arrival wait for the slowest earlier start.
 * One follow-up per busy task is enough: its work reads the committed intent again when it gets a lane. */
export class DispatchQueue {
  private readonly priority = new Map<string, Dispatch>();
  private readonly pending = new Map<string, Dispatch>();
  private readonly running = new Map<string, Promise<void>>();

  get busy(): boolean { return this.running.size > 0 || this.pending.size > 0 || this.priority.size > 0; }

  /** Move only a waiting job, preserving its promise and the order of earlier requests. */
  prioritize(key: string): void {
    const job = this.pending.get(key);
    if (!job) return;
    this.pending.delete(key);
    this.priority.set(key, job);
  }

  run(key: string, work: () => Promise<void>): Promise<void> {
    const queued = this.priority.get(key) ?? this.pending.get(key);
    if (queued) {
      queued.work = work;
      return queued.done;
    }
    let start!: () => void;
    const ready = new Promise<void>(resolve => { start = resolve; });
    const job: Dispatch = {
      start, work, done: ready.then(() => job.work()).finally(() => {
        this.running.delete(key);
        this.pump();
      }),
    };
    this.pending.set(key, job);
    this.pump();
    return job.done;
  }

  private pump(): void {
    for (const queue of [this.priority, this.pending]) for (const [key, job] of queue) {
      if (this.running.size === DISPATCH_CONCURRENCY) return;
      if (this.running.has(key)) continue;
      queue.delete(key);
      this.running.set(key, job.done);
      job.start();
    }
  }

  async drain(): Promise<void> {
    await Promise.allSettled([...this.running.values(), ...Array.from(this.priority.values(), job => job.done), ...Array.from(this.pending.values(), job => job.done)]);
  }
}

/** Run a scan with enough lanes for a small split without spawning every queued checkout at once. */
export async function forEachDispatch<T>(entries: readonly T[], run: (entry: T) => Promise<void>): Promise<void> {
  const pending = entries.values();
  await Promise.all(Array.from({ length: Math.min(entries.length, DISPATCH_CONCURRENCY) }, async () => {
    for (const entry of pending) await run(entry);
  }));
}
