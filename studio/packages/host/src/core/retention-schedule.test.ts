import { expect, it, vi } from "vitest";
import { RetentionSchedule } from "./retention-schedule.js";

it("serializes independent cleanup policies, coalesces concurrent ticks and keeps the original cadence", async () => {
  const order: string[] = [];
  const log = vi.fn();
  const schedule = new RetentionSchedule(log, async () => {
    order.push("evidence");
    if (order.length === 1) throw new Error("unavailable");
  }, async () => { order.push("worktrees"); });
  const first = schedule.run(100);
  expect(schedule.run(110)).toBe(first);
  await first;
  expect(log).toHaveBeenCalledWith(expect.stringContaining("unavailable"));
  await schedule.run(3_600_099);
  await schedule.run(3_600_100);
  expect(order).toEqual(["evidence", "worktrees", "worktrees", "evidence", "worktrees"]);
  expect(schedule.running).toBe(false);
  await schedule.stop();
});

it("does not create a timer without either service and stops before the next owner runs", async () => {
  vi.useFakeTimers();
  try {
    new RetentionSchedule(vi.fn()).start();
    expect(vi.getTimerCount()).toBe(0);
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const worktrees = vi.fn(async () => {});
    const evidence = vi.fn(async (_at: number, stopping: () => boolean) => {
      await wait;
      expect(stopping()).toBe(true);
    });
    const log = vi.fn();
    const schedule = new RetentionSchedule(log, evidence, worktrees);
    schedule.start();
    schedule.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(evidence).toHaveBeenCalledOnce();
    const closed = vi.fn();
    const done = schedule.stop().then(closed);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(closed).not.toHaveBeenCalled();
    expect(schedule.running).toBe(true);
    release();
    await done;
    await schedule.run();
    expect(evidence).toHaveBeenCalledOnce();
    expect(log).not.toHaveBeenCalled();
    expect(worktrees).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});
