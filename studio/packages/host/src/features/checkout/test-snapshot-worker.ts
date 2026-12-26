import { parentPort, workerData } from "node:worker_threads";
import { unitySnapshotInputs } from "../unityproject/unity-project.js";
import { localGit, testTreeSnapshot } from "./snapshot.js";

// The Host owns the database. Only resolved checkout paths and the input policy cross this boundary.
const { cwd, unity } = workerData as { cwd: string; unity: boolean };
const head = localGit(cwd, "rev-parse", "--verify", "HEAD^{commit}");
const snapshot = head ? testTreeSnapshot(cwd, unity ? unitySnapshotInputs : undefined) : undefined;
// A changed or unreadable Git tree must not be mistaken for an ordinary project without Git.
if (head && !snapshot?.version.startsWith(head + "/")) throw new Error("Unstable test snapshot");
parentPort!.postMessage(snapshot);
