import { expect, it, vi } from "vitest";
import { HostLifecycle, PendingWork, StopOnce, stopInOrder } from "./lifecycle.js";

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

it("records synchronous failures and shares the original outcome with nested and later callers", async () => {
  const once = new StopOnce();
  let nested: Promise<void> | undefined;
  const retry = vi.fn(async () => {});
  const failure = new Error("failed release");
  const result = once.run(() => {
    expect(once.started).toBe(true);
    nested = once.run(retry);
    throw failure;
  });
  expect(nested).toBe(result);
  await expect(result).rejects.toBe(failure);
  expect(once.run(retry)).toBe(result);
  expect(retry).not.toHaveBeenCalled();
});

it("collects failures in order while still running the final release", async () => {
  const first = new Error("observer");
  const second = new Error("writes");
  const last = vi.fn();
  await expect(stopInOrder(() => { throw first; }, async () => { throw second; }, last)).rejects.toMatchObject({ errors: [first, second] });
  expect(last).toHaveBeenCalledOnce();
  await expect(stopInOrder(() => { throw first; })).rejects.toBe(first);
});
