import { expect, it, vi } from "vitest";
import { TeamBoardPoller } from "./team-board-poller.js";

it("replaces the running interval without triggering extra rounds or restarting after stop", async () => {
  vi.useFakeTimers();
  const poller = new TeamBoardPoller(() => true, vi.fn());
  const pass = vi.fn(async () => {});
  poller.add("questions", pass);
  try {
    poller.start();
    await vi.advanceTimersByTimeAsync(1000);
    poller.setIntervalMs(5000);
    await vi.advanceTimersByTimeAsync(24000);
    expect(pass).toHaveBeenCalledTimes(5);
    poller.stop();
    poller.setIntervalMs(10000);
    await vi.advanceTimersByTimeAsync(30000);
    expect(pass).toHaveBeenCalledTimes(5);
  } finally { poller.stop(); vi.useRealTimers(); }
});

it("runs every pass in one round, reruns once when poked mid-round, and keeps going past a failing pass", async () => {
  const log = vi.fn();
  const poller = new TeamBoardPoller(() => true, log);
  const calls: string[] = [];
  let release!: () => void;
  const first = vi.fn(async () => {
    calls.push("first");
    if (calls.length === 1) await new Promise<void>((resolve) => { release = resolve; });
  });
  poller.add("first", first);
  poller.add("broken", async () => { calls.push("broken"); throw new Error("offline"); });
  poller.add("last", async () => { calls.push("last"); });

  const round = poller.poke();
  await vi.waitFor(() => expect(release).toBeTypeOf("function"));
  // Two pokes while the round runs still give exactly one follow-up round.
  expect(poller.poke()).toBe(round);
  void poller.poke();
  release();
  await round;
  expect(calls).toEqual(["first", "broken", "last", "first", "broken", "last"]);
  expect(log).toHaveBeenCalledWith(expect.stringContaining("broken"));
});

it("does nothing once stopped or inactive", async () => {
  let active = false;
  const pass = vi.fn(async () => undefined);
  const poller = new TeamBoardPoller(() => active, () => undefined);
  poller.add("pass", pass);
  await poller.poke();
  expect(pass).not.toHaveBeenCalled();
  active = true;
  await poller.poke();
  expect(pass).toHaveBeenCalledTimes(1);
  poller.stop();
  await poller.poke();
  expect(poller.running).toBe(false);
  expect(pass).toHaveBeenCalledTimes(1);
});

it("drains the current pass without letting a queued poke or a concurrent start reopen polling", async () => {
  let release!: () => void;
  const poller = new TeamBoardPoller(() => true, vi.fn());
  const first = vi.fn(async () => {}).mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
  const last = vi.fn(async () => {});
  poller.add("first", first);
  poller.add("last", last);
  const round = poller.poke();
  await Promise.resolve();
  expect(first).toHaveBeenCalledTimes(1);
  expect(poller.poke()).toBe(round);
  const paused = poller.pause();
  poller.start();
  await poller.poke();
  expect(poller.running).toBe(false);
  expect(poller.checking).toBe(true);
  release();
  await paused;
  expect(last).not.toHaveBeenCalled();
  expect(poller.checking).toBe(false);
  try {
    poller.resume();
    await vi.waitFor(() => expect(last).toHaveBeenCalledTimes(1));
    expect(first).toHaveBeenCalledTimes(2);
  } finally { await poller.shutdown(); }
});

it("skips timer ticks while a slow round runs instead of running rounds back to back", async () => {
  vi.useFakeTimers();
  try {
    let release!: () => void;
    const pass = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));
    const poller = new TeamBoardPoller(() => true, () => undefined, 1_000);
    poller.add("slow", pass);
    poller.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(pass).toHaveBeenCalledTimes(1);
    // Three ticks pass while the board is slow; none of them queues a round.
    await vi.advanceTimersByTimeAsync(3_500);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(pass).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(pass).toHaveBeenCalledTimes(2);
    release();
    poller.stop();
  } finally {
    vi.useRealTimers();
  }
});
