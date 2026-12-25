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
