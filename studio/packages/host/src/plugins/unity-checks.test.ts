import { expect, it } from "vitest";
import { OBSERVED_LIMIT, UNITY_CHECK, UNITY_COMPLETE, UNITY_READY, UnityCheckReader } from "./unity-checks.js";

const row = (index: number, length = 2399, passed = true) =>
  UNITY_CHECK + JSON.stringify({ index, passed, observed: "字".repeat(length) });
const inspect = (lines: string[], expected?: number, ordered = true) => {
  const reader = new UnityCheckReader(ordered);
  for (const line of lines) reader.line(line);
  return reader.result(expected);
};

it("distinguishes a complete overlength report from accepted evidence without inventing a second COMPLETE", () => {
  const lines = [UNITY_READY, row(1), UNITY_COMPLETE];
  const result = inspect(lines, 1);
  expect(result).toMatchObject({ complete: false, checks: [], onlyOversizeChecks: true });
  expect(result.protocolError).toContain("2399");
  expect(result.protocolError).not.toContain("COMPLETE");
  expect(inspect(lines).onlyOversizeChecks).toBeUndefined();
  expect(inspect(lines, 1, false).onlyOversizeChecks).toBeUndefined();
  expect(inspect(lines, 2).onlyOversizeChecks).toBeUndefined();
  const prefix = row(1, OBSERVED_LIMIT);
  const accepted = inspect([UNITY_READY, prefix, UNITY_COMPLETE], 1);
  expect(accepted.complete).toBe(true);
  expect(accepted.onlyOversizeChecks).toBeUndefined();
  const partiallyRejected = inspect([UNITY_READY, prefix, row(2, OBSERVED_LIMIT + 1), row(3, 5), UNITY_COMPLETE], 3);
  expect(partiallyRejected).toMatchObject({ complete: false, onlyOversizeChecks: true });
  expect(partiallyRejected.checks.map(check => check.index)).toEqual([1]);
});

it("checks binding mismatches before, within and after a rejected row without publishing the discarded samples", () => {
  const binding = (index: number, display: string, size = 1) => UNITY_CHECK + JSON.stringify({ index, passed: true,
    observed: JSON.stringify({ entry: "Inventory", samples: [{ input: "x".repeat(size), expected: "A", display }] }) });
  for (const rows of [[binding(1, "B"), row(2)], [binding(1, "B", 2000)], [row(1), binding(2, "B")]]) {
    const result = inspect([UNITY_READY, ...rows, UNITY_COMPLETE], rows.length);
    expect(result.complete).toBe(false);
    expect(result.onlyOversizeChecks).toBeUndefined();
  }
  expect(inspect([UNITY_READY, binding(1, "A", 2000), binding(2, "A"), UNITY_COMPLETE], 2))
    .toMatchObject({ complete: false, checks: [], onlyOversizeChecks: true });
});

it("refuses to classify a mixed failure as length-only, even past the diagnostic cap", () => {
  const eight = Array.from({ length: 8 }, (_, i) => row(i + 1));
  const lines = [UNITY_READY, ...eight, UNITY_COMPLETE];
  expect(inspect(lines, 8).onlyOversizeChecks).toBe(true);
  for (const extra of [UNITY_COMPLETE, UNITY_READY, row(1), UNITY_CHECK + "{", " " + row(9), "AMO_UNITY_CHECK", "AMO_UNITY_RUN_COMPLETE bad"]) {
    const rejected = inspect([...lines, extra], 8);
    expect(rejected.complete).toBe(false);
    expect(rejected.onlyOversizeChecks).toBeUndefined();
  }
  for (const mixed of [
    [UNITY_READY, row(1), row(2, 1, false), UNITY_COMPLETE],
    [UNITY_READY, row(1, 1, false), row(2), UNITY_COMPLETE],
    [UNITY_READY, row(1), row(2, 2399, false), UNITY_COMPLETE],
    [UNITY_READY, row(1), row(2, 0), UNITY_COMPLETE],
    [UNITY_READY, row(2), row(1), UNITY_COMPLETE],
    [UNITY_READY, row(1), row(3), UNITY_COMPLETE],
    [UNITY_READY, row(1), UNITY_COMPLETE, row(2)],
    [UNITY_READY, row(1), row(2)],
    [row(1), row(2), UNITY_COMPLETE],
  ]) expect(inspect(mixed, 2).onlyOversizeChecks).toBeUndefined();
});
