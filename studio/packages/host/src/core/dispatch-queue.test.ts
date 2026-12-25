import { expect, it, vi } from "vitest";
import { DispatchQueue } from "./dispatch-queue.js";

it("coalesces overlapping scans by card, serves late work and drains even after an error", async () => {
  const queue = new DispatchQueue();
  let release!: () => void, enter!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { enter = resolve; });
  const old = vi.fn(async () => {}), latest = vi.fn(async () => {});
  const first = queue.run("a", async () => { enter(); await gate; throw new Error("checkout"); });
  await started;
  const second = queue.run("a", old);
  expect(queue.run("a", latest)).toBe(second);
  await queue.run("b", async () => {});
  expect(queue.busy).toBe(true);
  expect(latest).not.toHaveBeenCalled();
  const closing = queue.drain();
  release();
  await expect(first).rejects.toThrow("checkout");
  await closing;
  expect(old).not.toHaveBeenCalled();
  expect(latest).toHaveBeenCalledOnce();
  expect(queue.busy).toBe(false);
});

it("shares four lanes across scans, including while several starts arrive together", async () => {
  const queue = new DispatchQueue();
  let running = 0, high = 0;
  const seen: string[] = [];
  await Promise.all(Array.from({ length: 20 }, (_, i) => queue.run(String(i), async () => {
    seen.push(String(i));
    high = Math.max(high, ++running);
    await new Promise<void>(resolve => setImmediate(resolve));
    running--;
  })));
  expect(high).toBe(4);
  expect(new Set(seen).size).toBe(20);
  expect(queue.busy).toBe(false);
});

it("keeps the active work ahead of requested cards and coalesces duplicate requests in place", async () => {
  const queue = new DispatchQueue(), seen: string[] = [];
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  for (const key of ["one", "two", "three", "four"]) void queue.run(key, async () => { await held; });
  const submit = (key: string, label = key) => queue.run(key, async () => { seen.push(label); });
  void submit("history");
  void submit("active");
  queue.prioritize("active");
  const first = submit("requested");
  queue.prioritize("requested");
  void submit("other");
  queue.prioritize("other");
  expect(submit("requested", "updated")).toBe(first);
  queue.prioritize("requested");
  queue.prioritize("one");
  queue.prioritize("unknown");
  const closed = queue.drain();
  expect(seen).toEqual([]);
  release();
  await closed;
  expect(seen).toEqual(["active", "updated", "other", "history"]);
  expect(queue.busy).toBe(false);
});
