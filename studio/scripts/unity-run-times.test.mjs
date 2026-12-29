import { expect, it } from "vitest";
import { summarize } from "./unity-run-times.mjs";

it("does not double count nested Unity timings or infer missing legacy stages", () => {
  const row = { id: "original", actual: "background", mode: "compile", queuedAt: 300, startedAt: 500, finishedAt: 1300,
    timings: { editorMs: 750, importMs: 600, compileMs: 300, preflightWaitMs: 100, preflightMs: 50, queueMs: 200 } };
  const result = summarize([{ ...row, actual: "foreground" }, { ...row, reusedFrom: {} }, { ...row, selfTest: true }, row,
    { ...row, id: "unknown", startedAt: undefined }], 2);
  expect(result.rows.map(r => r.elapsedMs)).toEqual([1150, undefined]);
  expect(result.meanMs).toBe(1150);
  expect(result.invalidatedMs).toBeUndefined();
  expect(result.retryMs).toBeUndefined();
});

it("reports failed attempts and subsequent runs separately, even when queue waits overlap", () => {
  const report = summarize([
    { id: "b", actual: "background", accounting: { elapsedMs: 1500, finalizeMs: 200, cleanupMs: 100, retryOf: "a", previousElapsedMs: 2400 } },
    { id: "a", actual: "background", accounting: { elapsedMs: 2400, invalidatedAt: "execution" } },
  ], 2);
  expect(report).toMatchObject({ meanMs: 1950, invalidatedMs: 2400, retryMs: 1500, measured: 2 });
  expect(report.rows[0]).toMatchObject({ retryOf: "a", cleanupMs: 100, finalizeMs: 200 });
});
