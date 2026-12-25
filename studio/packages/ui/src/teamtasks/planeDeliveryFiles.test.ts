import { expect, it } from "vitest";
import type { GitChangedFile, PlaneBotJob } from "@amo-studio/protocol";
import { formalCommitFiles, planeDeliveryFiles, projectDeliveryFiles } from "./planeDeliveryFiles.js";

const tree = { sessionId: "session", taskId: "worker", cwd: "repo", baseCommit: "base", changedPaths: ["Checks.meta", "Checks/Proof.cs"] };
const job = {
  botId: "bot", botTaskId: null, botSessionId: null, workspaceId: "ws", itemId: "item", item: { number: "T-1", title: "检查" }, state: "review",
  mode: "managed", taskId: null, rootTaskId: "task", planHash: "plan", baseCommit: "base",
  delivery: { resultId: "current", rootTaskId: "task", sessionId: null, summary: "", verification: "", state: "submitted", worktrees: [tree, { ...tree, taskId: "other" }] },
  originalReview: { resultId: "current", branch: "main", target: "base", commit: "candidate", state: "ready", fixtureFiles: tree.changedPaths },
} satisfies PlaneBotJob;

it("deduplicates overlapping worker evidence, keeping a fixture-only delivery empty", () => {
  expect(planeDeliveryFiles(job).split).toEqual({ formal: [], fixtures: tree.changedPaths, base: "base", commit: "candidate" });
  expect(formalCommitFiles([renamed("one", "two")], new Set())).toEqual([]);
});

it("keeps legacy behavior for missing, stale or mismatched scope", () => {
  for (const patch of [{ fixtureFiles: [] }, { resultId: "previous" }, { target: null }]) {
    expect(planeDeliveryFiles({ ...job, originalReview: { ...job.originalReview, ...patch } })).toEqual({ paths: new Set(tree.changedPaths) });
  }
});

it("converts repository paths to exact project paths without matching a sibling or guessing by directory name", () => {
  expect(projectDeliveryFiles("D:/Repo", "d:\\repo\\Client", ["Client/Tests/One.cs", "Other/Tests/One.cs", "Client2/Two.cs"])).toEqual(new Set(["Tests/One.cs"]));
  expect(() => projectDeliveryFiles("D:/Repo", "D:/Repo2", [])).toThrow();
});

function renamed(oldPath: string, path: string): GitChangedFile {
  return { oldPath, path, status: "renamed", additions: 1, deletions: 1, binary: false };
}

it("never requests a fixture path as the other half of a rename", () => {
  const files = formalCommitFiles([renamed("fixture", "new"), renamed("old", "fixture"), renamed("a", "b")], new Set(["new", "old", "a", "b"]));
  expect(files).toEqual([
    { path: "new", status: "added", additions: 1, deletions: 1, binary: false },
    { path: "old", status: "deleted", additions: 1, deletions: 1, binary: false },
    renamed("a", "b"),
  ]);
});
