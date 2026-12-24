import type { ModuleFactoryHost, ModuleLifecycle } from "../module-ports.js";
import { UnityVerification } from "../features/unity/task-review.js";
import { UnityEditorSlots } from "../features/unity/editmode/unity-editor-slot.js";
import { unitySnapshotInputs } from "../features/unity/project.js";
import { testTreeSnapshot } from "../features/checkout/snapshot.js";
import { noRoutes } from "../feature-registration.js";
import { unityTools } from "../features/unity/mcp.js";
import { pluginEnabled } from "../plugins/ports.js";

declare module "../builtin-loader.js" {
  interface Builtins { unity: typeof import("./unity.js"); }
}

export type { UnityVerification, UnityEditorSlots };
export const features = { unity: { routes: noRoutes, tools: unityTools } };
export const bindings = { unity: { owner: "unity" } };

export function create(host: ModuleFactoryHost<"unity">) {
  const verification = new UnityVerification(host.queue.store);
  const editor = new UnityEditorSlots(host.queue);
  const reviews = verification.reviews;
  const active = () => pluginEnabled(host.queue.store, "unity");
  let queue: ReturnType<typeof host.registerQueue>;
  let started = false;
  return {
    verification, editor, snapshotInputs: unitySnapshotInputs,
    plugins: {
      unity: {
        busy: () => editor.hasLiveTickets() || reviews.pluginBusy(),
        pause() {
          editor.pause();
          queue.detach();
          host.queue.publish({ type: "resource-queues.changed" });
        },
        resume() {
          queue.attach();
          if (started) reviews.resume();
          host.queue.publish({ type: "resource-queues.changed" });
        },
      },
    },
    register() {
      host.setCheckouts(() => reviews.worktreeCheckouts());
      editor.version = path => testTreeSnapshot(path, unitySnapshotInputs)?.version;
      editor.baseline = (path, files) => testTreeSnapshot(path, unitySnapshotInputs, files)?.version;
      queue = host.registerQueue(editor, active());
      if (!active()) editor.pause();
    },
    prepare(lifecycle: ModuleLifecycle) { lifecycle.onStop(() => reviews.stop()); },
    resume() { started = true; if (active()) reviews.resume(); },
  };
}
