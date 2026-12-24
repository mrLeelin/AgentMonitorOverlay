import { DEFAULT_BOARD_REPLIES } from "@amo-studio/protocol";

/** One pass of the poller: reads the boards it cares about and acts on what changed. */
export type TeamBoardPass = () => Promise<void>;

/**
 * The one timer that watches the team boards. Each concern registers a pass: today the Bot's open questions wait for the
 * reviewer's comment on the original card; automatic intake is meant to be another pass on the same loop (2026-12-09, the
 * user: "这个 loop 将来我们需要自动接单 所以写的时候公用一些"). Passes run one after another, never two rounds at once; a
 * poke during a round runs one more round right after it, so a new question is not left for the next tick. A timer tick
 * during a round is skipped.
 */
export class TeamBoardPoller {
  private readonly passes = new Map<string, TeamBoardPass>();
  private pending?: Promise<void>;
  private dirty = false;
  private timer?: ReturnType<typeof setInterval>;
  private stopped = false;
  private paused = false;

  constructor(private readonly active: () => boolean, private readonly log: (message: string) => void,
    public intervalMs = DEFAULT_BOARD_REPLIES.pollSeconds * 1000, private readonly runPass: (pass: TeamBoardPass) => Promise<void> = pass => pass()) {}

  setIntervalMs(ms: number): void {
    if (ms === this.intervalMs) return;
    this.intervalMs = ms;
    if (!this.timer) return;
    clearInterval(this.timer);
    this.schedule();
  }

  /** Whether passes should keep going: false after stop or once team tasks are off or the store is closed. */
  get running(): boolean {
    return !this.stopped && !this.paused && this.active();
  }

  get checking(): boolean { return !!this.pending; }

  add(name: string, pass: TeamBoardPass): void {
    this.passes.set(name, pass);
  }

  start(): void {
    if (this.timer || this.paused) return;
    this.stopped = false;
    void this.poke();
    this.schedule();
  }

  private schedule(): void {
    // A tick during a slow round is skipped, not queued: queuing it would run the rounds back to back for as long as the
    // board stays slow (2026-12-09 review). Only a poke (a new question) asks for one more round.
    this.timer = setInterval(() => { if (!this.pending) void this.poke(); }, this.intervalMs).unref();
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  async shutdown(): Promise<void> {
    this.stop();
    await this.pending;
  }

  pause(): Promise<void> {
    this.paused = true;
    return this.shutdown();
  }

  resume(): void {
    this.paused = false;
    this.start();
    if (!this.pending) void this.poke();
  }

  poke(): Promise<void> {
    if (!this.running) return Promise.resolve();
    if (this.pending) {
      this.dirty = true;
      return this.pending;
    }
    this.pending = Promise.resolve().then(async () => {
      do {
        this.dirty = false;
        for (const [name, pass] of this.passes) {
          if (!this.running) return;
          // One board being unreachable must not keep the other passes from running.
          try { await this.runPass(pass); }
          catch (error) { if (this.running) this.log(`team board poll ${name}: ${String(error)}`); }
        }
      } while (this.dirty && this.running);
    }).finally(() => {
      this.dirty = false;
      this.pending = undefined;
    });
    return this.pending;
  }
}
