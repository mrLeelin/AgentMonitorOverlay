import { parentPort, workerData } from "node:worker_threads";
import { HostError } from "../../core/shared.js";
import { localGit, treeChanges } from "./snapshot.js";

const { target, kind } = workerData;
try {
  const head = localGit(target.cwd, "rev-parse", "--verify", "HEAD^{commit}");
  if (!head) throw new HostError("conflict", "无法读取执行工作树的实际提交。");
  parentPort!.postMessage({ head, changes: treeChanges(target, kind) });
} catch (error) {
  parentPort!.postMessage({ error: error instanceof HostError ? error.message : "无法读取执行工作树差异。" });
}
