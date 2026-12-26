import { it, expect } from "vitest";
import type { TaskResult } from "@amo-studio/protocol";
import { testChangeSummary } from "./test-preview.js";

const result = (version: string, changedPaths: string[], changedCount = changedPaths.length) => ({
  id: "delivery", acceptanceChecks: [{ testEvidence: { source: { version, changedCount, changedPaths } } }],
} as TaskResult);

it("keeps an unknown change open for old, partial or different-commit evidence, and never exposes sibling paths", () => {
  const current = { version: "head/second", changedPaths: ["project/a", "project/b", "outside/private"], projectPrefix: "project/", fileDigests: ["1", "2", null] };
  for (const before of [result("head/first", ["project/a", "outside/sibling"], 5), result("other/first", ["project/a", "outside/sibling"])]) {
    const summary = testChangeSummary(current, before);
    expect(summary).toMatchObject({ sameVersion: false, changes: [{ path: "a", change: "check" }, { path: "b", change: "check" }] });
    expect(JSON.stringify(summary)).not.toMatch(/outside\/private|outside\/sibling/);
  }
  const first = testChangeSummary(current);
  expect(first).not.toHaveProperty("previousVersion");
  expect(first.changes).toHaveLength(2);
});

it("never upgrades matching file hints to a matching test version, and bounds a large response", () => {
  const before = result("head/first", ["a"]);
  before.acceptanceChecks![0]!.testEvidence!.source!.fileDigests = ["same"];
  expect(testChangeSummary({ version: "head/new-index", changedPaths: ["a"], fileDigests: ["same"] }, before))
    .toMatchObject({ matchingFiles: 1, sameVersion: false, changes: [] });
  const snapshot = { version: "head/first", changedPaths: Array.from({ length: 400 }, (_, i) => String(i)) };
  const large = testChangeSummary(snapshot);
  expect(large.changes).toHaveLength(100);
  expect(large.nextOffset).toBe(100);
  const paths = large.changes.map(row => row.path);
  let page = large;
  while (page.nextOffset !== null) {
    page = testChangeSummary(snapshot, undefined, page.nextOffset, page.diffId);
    paths.push(...page.changes.map(row => row.path));
  }
  expect(paths).toEqual(snapshot.changedPaths);
  expect(() => testChangeSummary({ ...snapshot, version: "head/changed" }, undefined, 100, large.diffId)).toThrow(/不同版本/);
  expect(() => testChangeSummary(snapshot, result("head/first", ["a"]), 100, large.diffId)).toThrow(/不同版本/);
  expect(() => testChangeSummary(snapshot, undefined, 100)).toThrow();
});
