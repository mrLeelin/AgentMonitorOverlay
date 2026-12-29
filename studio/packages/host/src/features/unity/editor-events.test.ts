import { expect, it, vi } from "vitest";
import type { Store } from "../../store/store.js";
import { editorEventsKey, editorRecorder } from "./editor-events.js";

it("retains bounded lifecycle diagnostics and keeps a damaged record intact", () => {
  let value = JSON.stringify(Array.from({ length: 512 }, (_, pid) => ({ pid })));
  const setKv = vi.fn((key: string, next: string) => { expect(key).toBe(editorEventsKey); value = next; });
  const record = editorRecorder(() => ({ db: { isOpen: true }, getKv: () => ({ value }), setKv } as unknown as Store));
  record({ event: "exit", pid: 700, cause: "unexpected", code: 11 });
  expect(JSON.parse(value)).toHaveLength(512);
  expect(JSON.parse(value)[0].pid).toBe(1);
  expect(JSON.parse(value).at(-1)).toMatchObject({ event: "exit", pid: 700, cause: "unexpected", code: 11, at: expect.any(Number) });
  value = "{";
  record({ event: "start" });
  expect(setKv).toHaveBeenCalledTimes(1);
  expect(() => editorRecorder(() => { throw new Error(); })({ event: "release" })).not.toThrow();
});
