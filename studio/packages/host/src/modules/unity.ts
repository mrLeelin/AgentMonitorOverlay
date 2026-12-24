import type { ModuleFactoryHost, ModuleLifecycle } from "../module-ports.js";
import { UnityVerification } from "../features/unity/task-review.js";
import { UnityEditorSlots } from "../features/unity/editmode/unity-editor-slot.js";
import { unitySnapshotInputs } from "../features/unity/project.js";
import { testTreeSnapshot } from "../features/checkout/snapshot.js";
import { noRoutes } from "../feature-registration.js";
import { unityTools } from "../features/unity/mcp.js";

declare module "../builtin-loader.js" {
  interface Builtins { unity: typeof import("./unity.js"); }
}

export type { UnityVerification, UnityEditorSlots };
export const features = { unity: { routes: noRoutes, tools: unityTools } };

export function create(host: ModuleFactoryHost<"unity">) {
  const verification = new UnityVerification(host.queue.store);
  const editor = new UnityEditorSlots(host.queue);
  const reviews = verification.reviews;
  return {
    verification, editor, snapshotInputs: unitySnapshotInputs,
    register() {
      host.setCheckouts(() => reviews.worktreeCheckouts());
      editor.version = path => testTreeSnapshot(path, unitySnapshotInputs)?.version;
      editor.baseline = (path, files) => testTreeSnapshot(path, unitySnapshotInputs, files)?.version;
      host.registerQueue(editor);
    },
    prepare(lifecycle: ModuleLifecycle) { lifecycle.onStop(() => reviews.stop()); },
    resume() { reviews.resume(); },
  };
}
