import { PerformanceObserver } from "node:perf_hooks";

// Labels come only from registered routes/tools and fixed operation names. Never record
// a request URL, arguments, SQL, command line, session contents or exception text.
type Operation = "SQLite transaction" | "SQLite history" | "Git checkout check" | "Git delivery diff" | "Git test snapshot" | "broadcast" | "spawn codex" | "GC" | `HTTP ${string}` | `MCP ${string}`;
const tickMs = 100;

export class StallWindow {
  private slow: { label: Operation; ms: number }[] = [];
  constructor(private last: number) {}

  record(label: Operation, ms: number) {
    if (ms < 10) return;
    this.slow.push({ label, ms });
    this.slow.sort((a, b) => b.ms - a.ms);
    if (this.slow.length > 5) this.slow.length = 5;
  }

  tick(now: number): string | undefined {
    const late = now - this.last - tickMs;
    this.last = now;
    const slow = this.slow;
    this.slow = [];
    if (late < 500) return;
    const { rss, heapUsed } = process.memoryUsage();
    // Nested work can overlap. These are observations, not additive breakdowns.
    const details = slow.map(({ label, ms }) => `${label} ${Math.round(ms)}ms`).join(", ");
    return `Host stalled ${Math.round(late)}ms (event loop) rss=${Math.round(rss / 1048576)}MiB heap=${Math.round(heapUsed / 1048576)}MiB sync=[${details || "unknown"}]`;
  }
}

let active: StallWindow | undefined;

// Measure only synchronous work. Waiting on a network response doesn't block the event loop.
export function timeSync<T>(label: Operation, run: () => T): T {
  if (!active) return run();
  const start = performance.now();
  try { return run(); }
  finally { active.record(label, performance.now() - start); }
}

export function monitorStalls() {
  const window = active = new StallWindow(performance.now());
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) window.record("GC", entry.duration);
  });
  observer.observe({ entryTypes: ["gc"] });
  const timer = setInterval(() => {
    for (const entry of observer.takeRecords()) window.record("GC", entry.duration);
    const message = window.tick(performance.now());
    if (message) console.log(message);
  }, tickMs).unref();
  return () => {
    clearInterval(timer);
    observer.disconnect();
    if (active === window) active = undefined;
  };
}
