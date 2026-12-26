import { Worker } from "node:worker_threads";
import { HostError } from "../../core/shared.js";
import { localGit, type testTreeSnapshot } from "./snapshot.js";

export type TestSnapshot = ReturnType<typeof testTreeSnapshot>;

export function prepareSnapshot(cwd: string, unity: boolean): Promise<TestSnapshot> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("../../../dist/features/checkout/test-snapshot-worker.js", import.meta.url), { workerData: { cwd, unity }, execArgv: [] });
    const fail = () => reject(new HostError("conflict", "后台核对测试快照失败，请重试。"));
    worker.once("error", fail);
    worker.once("exit", fail);
    worker.once("message", resolve);
  });
}

/** Recheck the revision at the point of use. The expensive content digest stays outside the transaction. */
export function assertSnapshotHead(path: string, snapshot: TestSnapshot): void {
  if (snapshot && localGit(path, "rev-parse", "--verify", "HEAD^{commit}") !== snapshot.version.split("/")[0]) {
    throw new HostError("conflict", "计算测试快照期间工程版本已变化，请重新核对。");
  }
}
