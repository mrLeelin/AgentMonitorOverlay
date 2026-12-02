const DISPATCH_CONCURRENCY = 4;

/** Run a scan with enough lanes for a small split without spawning every queued checkout at once. */
export async function forEachDispatch<T>(entries: readonly T[], run: (entry: T) => Promise<void>): Promise<void> {
  const pending = entries.values();
  await Promise.all(Array.from({ length: Math.min(entries.length, DISPATCH_CONCURRENCY) }, async () => {
    for (const entry of pending) await run(entry);
  }));
}
