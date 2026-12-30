import { Worker } from "node:worker_threads";
import type { TaskFilePin } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { localGit, type testTreeSnapshot } from "./snapshot.js";

export type TestSnapshot = ReturnType<typeof testTreeSnapshot>;

function readSnapshot<T>(workerData: { cwd: string; unity: boolean; paths?: string[] } | { cwd: string; files: string[] }): Promise<T> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("../../../dist/features/checkout/test-snapshot-worker.js", import.meta.url), { workerData, execArgv: [] });
    const fail = () => reject(new HostError("conflict", "后台核对测试快照失败，请重试。"));
    worker.once("error", fail);
    worker.once("exit", fail);
    worker.once("message", resolve);
  });
}

export function prepareSnapshot(cwd: string, unity: boolean, paths?: string[]): Promise<TestSnapshot> {
  return readSnapshot({ cwd, unity, paths });
}

export function prepareTaskFiles(cwd: string, files: string[]): Promise<TaskFilePin[]> {
  return readSnapshot({ cwd, files });
}

/** Recheck the revision at the point of use. The expensive content digest stays outside the transaction. */
export function assertSnapshotHead(path: string, snapshot: TestSnapshot): void {
  if (snapshot && localGit(path, "rev-parse", "--verify", "HEAD^{commit}") !== snapshot.version.split("/")[0]) {
    throw new HostError("conflict", "计算测试快照期间工程版本已变化，请重新核对。");
  }
}
