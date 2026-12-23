/** Evidence and checkout cleanup both touch Git. Run them in sequence and let an active pass finish on shutdown. */
export class RetentionSchedule {
  private timer?: NodeJS.Timeout;
  private first?: NodeJS.Immediate;
  private stopped = false;
  private pending?: Promise<void>;
  private nextEvidence = 0;

  constructor(private readonly log: (message: string) => void,
    private readonly evidence?: (now: number, stopping: () => boolean) => Promise<void>,
    private readonly worktrees?: (now: number, stopping: () => boolean) => Promise<void>) {}

  get running() { return !!this.pending; }

  start(): void {
    if (this.timer || this.stopped || !this.evidence && !this.worktrees) return;
    const tick = () => { void this.run().catch(error => this.log(`Retention: ${String(error)}`)); };
    this.timer = setInterval(tick, 60_000).unref();
    this.first = setImmediate(tick).unref();
  }

  run(now = Date.now()): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.pending) return this.pending;
    this.pending = Promise.resolve().then(async () => {
      if (this.stopped) return;
      if (this.evidence && now >= this.nextEvidence) {
        this.nextEvidence = now + 3_600_000;
        try { await this.evidence(now, () => this.stopped); }
        catch (error) { this.log(`Evidence retention: ${String(error)}`); }
      }
      if (!this.stopped) await this.worktrees?.(now, () => this.stopped);
    }).finally(() => { this.pending = undefined; });
    return this.pending;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearImmediate(this.first);
    clearInterval(this.timer);
    await this.pending?.catch(() => undefined);
  }
}
