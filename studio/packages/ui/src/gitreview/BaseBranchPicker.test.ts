import { describe, expect, it } from "vitest";
import type { GitBranchRef } from "@amo-studio/protocol";
import { filterBranches, orderedBranches } from "./BaseBranchPicker.js";

const branch = (name: string, kind: "local" | "remote", extra: Partial<GitBranchRef> = {}): GitBranchRef => ({
  name,
  kind,
  sha: "a".repeat(40),
  date: "2026-12-08T08:00:00+08:00",
  subject: `tip of ${name}`,
  current: false,
  ...extra,
});

describe("BaseBranchPicker ordering and filtering", () => {
  const sample: GitBranchRef[] = [
    branch("Feature/Lin/MergeGame", "local", { current: true }),
    branch("origin/main", "remote"),
    branch("dev", "local"),
    branch("origin/3DCameraNew", "remote"),
    branch("release/v2", "local"),
  ];

  it("places the auto-detected default base first, then other local branches, remote branches, and current last", () => {
    expect(orderedBranches(sample, "origin/3DCameraNew").map((b) => b.name)).toEqual([
      "origin/3DCameraNew",
      "dev",
      "release/v2",
      "origin/main",
      "Feature/Lin/MergeGame",
    ]);
  });

  it("filters by scope and space-separated words", () => {
    expect(filterBranches(sample, "", "local").map((b) => b.name)).toEqual(["Feature/Lin/MergeGame", "dev", "release/v2"]);
    expect(filterBranches(sample, "", "remote").map((b) => b.name)).toEqual(["origin/main", "origin/3DCameraNew"]);
    expect(filterBranches(sample, "origin camera").map((b) => b.name)).toEqual(["origin/3DCameraNew"]);
    expect(filterBranches(sample, "本地 release").map((b) => b.name)).toEqual(["release/v2"]);
  });
});
