import { parentPort, workerData } from "node:worker_threads";
import { unitySnapshotInputs } from "../unityproject/unity-project.js";
import { localGit, pinTestScope, taskFilePins, testTreeSnapshot } from "./snapshot.js";

// The Host owns the database. Only resolved checkout paths and the input policy cross this boundary.
const { cwd, unity, paths, files } = workerData as { cwd: string; unity: boolean; paths?: string[]; files?: string[] };
if (files) {
  parentPort!.postMessage(taskFilePins(cwd, files));
} else {
  const head = localGit(cwd, "rev-parse", "--verify", "HEAD^{commit}");
  const snapshot = head ? testTreeSnapshot(cwd, unity ? unitySnapshotInputs : undefined) : undefined;
  // A changed or unreadable Git tree must not be mistaken for an ordinary project without Git.
  if (head && !snapshot?.version.startsWith(head + "/")) throw new Error("Unstable test snapshot");
  parentPort!.postMessage(pinTestScope(cwd, snapshot, paths));
}
