import { parentPort, workerData } from "node:worker_threads";
import { HostError } from "../../core/shared.js";
import { localGit, testTreeSnapshot, treeChanges } from "./snapshot.js";

function computeOne(target: { id: string; cwd: string; baseCommit: string }, kind: "topic" | "plane" | "topic-frozen") {
  const head = localGit(target.cwd, "rev-parse", "--verify", "HEAD^{commit}");
  if (!head) throw new HostError("conflict", "无法读取执行工作树的实际提交。");
  return { head, changes: treeChanges(target, kind) };
}

if (workerData.preview) {
  parentPort!.postMessage(testTreeSnapshot(workerData.cwd, undefined, [], true));
} else if (Array.isArray(workerData.jobs)) {
  const results = workerData.jobs.map((job: { id: string; target: { id: string; cwd: string; baseCommit: string }; kind: "topic" | "plane" | "topic-frozen" }) => {
    try {
      return { id: job.id, ...computeOne(job.target, job.kind) };
    } catch (error) {
      return { id: job.id, error: error instanceof HostError ? error.message : "无法读取执行工作树差异。" };
    }
  });
  parentPort!.postMessage({ results });
} else {
  const { target, kind } = workerData;
  try {
    parentPort!.postMessage(computeOne(target, kind));
  } catch (error) {
    parentPort!.postMessage({ error: error instanceof HostError ? error.message : "无法读取执行工作树差异。" });
  }
}
