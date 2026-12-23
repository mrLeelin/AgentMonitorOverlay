import { expect, it, vi } from "vitest";
import { HostLifecycle, PendingWork } from "./lifecycle.js";

it("owns a partially started service and waits for every release even after a failure", async () => {
  const lifecycle = new HostLifecycle();
  const events: string[] = [];
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const start = vi.fn();
  lifecycle.start("one", start, () => { events.push("one"); });
  lifecycle.start("one", start);
  expect(start).toHaveBeenCalledOnce();
  lifecycle.onStop(async () => { events.push("waiting"); await pending; events.push("done"); });
  const failure = new Error("stop");
  expect(() => lifecycle.start("two", () => { throw new Error("start"); }, () => { events.push("two"); throw failure; })).toThrow("start");
  const done = lifecycle.stop();
  expect(lifecycle.stop()).toBe(done);
  expect(events).toEqual(["two", "waiting", "one"]);
  expect(() => lifecycle.start("late", start)).toThrow(/正在关闭/);
  finish();
  await expect(done).rejects.toMatchObject({ errors: [failure] });
  expect(events).toEqual(["two", "waiting", "one", "done"]);
});

it("shares a single close even on synchronous reentry", async () => {
  const lifecycle = new HostLifecycle();
  let nested: Promise<void> | undefined;
  lifecycle.onStop(() => { nested = lifecycle.stop(); });
  const closing = lifecycle.stop();
  expect(nested).toBe(closing);
  await closing;
});

it("tracks work before a reentrant drain and preserves errors for the original caller", async () => {
  const pending = new PendingWork();
  const closed = vi.fn();
  let done!: Promise<void>;
  let release!: () => void;
  const failed = new Error("interrupted");
  const job = pending.track(async () => {
    done = pending.drain().then(closed);
    await new Promise<void>(resolve => { release = resolve; });
    throw failed;
  });
  await expect(pending.track(async () => 1)).rejects.toThrow(/正在关闭/);
  expect(closed).not.toHaveBeenCalled();
  release();
  await expect(job).rejects.toBe(failed);
  await done;
  expect(closed).toHaveBeenCalledOnce();
});
