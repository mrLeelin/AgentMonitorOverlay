import type { HostService } from "../service.js";
import type { HostLifecycle } from "../core/lifecycle.js";
import { UnityVerification } from "../features/unity/task-review.js";
import { queueHost } from "../features/verification/resource-queue.js";
import { UnityEditorSlots } from "../features/unity/editmode/unity-editor-slot.js";
import { unitySnapshotInputs } from "../features/unity/project.js";
import { testTreeSnapshot } from "../features/checkout/snapshot.js";
import { noRoutes } from "../feature-registration.js";
import { unityTools } from "../features/unity/mcp.js";

export type { UnityVerification, UnityEditorSlots };
export const features = { unity: { routes: noRoutes, tools: unityTools } };

type UnityHost = Parameters<typeof queueHost>[0] & Pick<HostService, "registerResourceQueue" | "worktrees">;

export function create(host: UnityHost) {
  const verification = new UnityVerification(host.store);
  const editor = new UnityEditorSlots(queueHost(host));
  const reviews = verification.reviews;
  return {
    verification, editor, snapshotInputs: unitySnapshotInputs,
    register() {
      host.worktrees.reviewCheckouts = () => reviews.worktreeCheckouts();
      editor.version = path => testTreeSnapshot(path, unitySnapshotInputs)?.version;
      editor.baseline = (path, files) => testTreeSnapshot(path, unitySnapshotInputs, files)?.version;
      host.registerResourceQueue(editor);
    },
    prepare(lifecycle: HostLifecycle) { lifecycle.onStop(() => reviews.stop()); },
    resume() { reviews.resume(); },
  };
}
