import { parentPort, workerData } from "node:worker_threads";
import { localGit, testTreeSnapshot } from "../../checkout/snapshot.js";
import { unitySnapshotInputs } from "../project.js";

const { cwd, allowedList } = workerData as { cwd: string; allowedList: Array<string[] | undefined> };
try {
  const head = localGit(cwd, "rev-parse", "--verify", "HEAD^{commit}");
  const versions = allowedList.map((allowed) => testTreeSnapshot(cwd, unitySnapshotInputs, allowed ?? [])?.version);
  parentPort!.postMessage({ head, versions });
} catch {
  parentPort!.postMessage({ head: null, versions: allowedList.map(() => undefined) });
}
