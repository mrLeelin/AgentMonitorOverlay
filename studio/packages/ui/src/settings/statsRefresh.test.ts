import { expect, it, vi } from "vitest";
import { emitHostEvent } from "../host/events.js";
import { watchStatsRefresh } from "./statsRefresh.js";

const emitRefresh = (pluginId = "usage") => emitHostEvent({ seq: 1, type: "plugin.refresh", pluginId });

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

it("waits for the current query, then coalesces matching events into a serial follow-up", async () => {
  const initial = deferred();
  const first = deferred();
  let pending: Promise<void> | undefined = initial.promise;
  const refresh = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue(undefined);
  const stop = watchStatsRefresh("usage", () => pending, refresh);
  try {
    emitRefresh("other");
    expect(refresh).not.toHaveBeenCalled();
    emitRefresh();
    emitRefresh();
    expect(refresh).not.toHaveBeenCalled();
    pending = undefined;
    initial.resolve();
    await initial.promise;
    expect(refresh).toHaveBeenCalledTimes(1);
    emitRefresh();
    emitRefresh();
    expect(refresh).toHaveBeenCalledTimes(1);
    first.resolve();
    await first.promise;
    expect(refresh).toHaveBeenCalledTimes(2);
  } finally {
    stop();
  }
});

it("drops queued refreshes on cleanup and listens again when reopened", async () => {
  const initial = deferred();
  const refresh = vi.fn().mockResolvedValue(undefined);
  const stop = watchStatsRefresh("usage", () => initial.promise, refresh);
  emitRefresh();
  stop();
  initial.resolve();
  await initial.promise;
  emitRefresh();
  expect(refresh).not.toHaveBeenCalled();

  const stopReopened = watchStatsRefresh("usage", () => undefined, refresh);
  try {
    emitRefresh("other");
    expect(refresh).not.toHaveBeenCalled();
    emitRefresh();
    expect(refresh).toHaveBeenCalledTimes(1);
  } finally {
    stopReopened();
  }
});

it("does not run a queued follow-up when disabled during an automatic refresh", async () => {
  const running = deferred();
  const refresh = vi.fn().mockReturnValue(running.promise);
  const stop = watchStatsRefresh("usage", () => undefined, refresh);
  emitRefresh();
  emitRefresh();
  expect(refresh).toHaveBeenCalledTimes(1);
  stop();
  running.resolve();
  await running.promise;
  expect(refresh).toHaveBeenCalledTimes(1);
});
