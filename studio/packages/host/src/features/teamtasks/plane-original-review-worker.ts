import { parentPort, workerData } from "node:worker_threads";
import { HostError } from "../../core/shared.js";
import { integrationCommit, localReviewEdits, type ReviewScan } from "./plane-original-review-git.js";

// No branch, checkout or database writes here. Filtering a candidate uses a private Git index.
const job: ReviewScan = workerData;
try {
  const value = job.kind === "integration"
    ? integrationCommit(job.cwd, job.from, job.to, job.dirs)
    : localReviewEdits(job.cwd, job.from, job.to, job.delivery, job.alsoFrom);
  parentPort!.postMessage({ value });
} catch (error) {
  parentPort!.postMessage({ error: error instanceof HostError ? error.message : "无法核对原工程文件，请检查 Git 仓库和工作区后重试。" });
}
