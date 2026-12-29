import { Worker } from "node:worker_threads";
import type { ModuleFactoryHost, ModuleLifecycle } from "../module-ports.js";
import { UnityVerification } from "../features/unity/task-review.js";
import { UnityEditorSlots } from "../features/unity/editmode/unity-editor-slot.js";
import { unitySnapshotInputs } from "../features/unity/project.js";
import { registerCheckoutAccelerator } from "../features/checkout/accelerate.js";
import { finishUnityClone, unityProjects } from "../features/checkout/unity-worktree.js";
import { testTreeSnapshot } from "../features/checkout/snapshot.js";
import { unityRoutes } from "../features/unity/routes.js";
import { unityRoute } from "../features/unity/acceptance-settings.js";
import { stopUnityStorage } from "../features/unity/plugin-storage.js";
import { unityTools } from "../features/unity/mcp.js";
import { pluginEnabled } from "../plugins/ports.js";

declare module "../builtin-loader.js" {
  interface Builtins { unity: typeof import("./unity.js"); }
}

export type { UnityVerification, UnityEditorSlots };
export const features = { unity: { routes: unityRoutes, tools: unityTools } };
export const bindings = { unity: { owner: "unity" } };

export function create(host: ModuleFactoryHost<"unity">) {
  const verification = new UnityVerification(host.queue.store);
  const editor = new UnityEditorSlots(host.queue, unityRoute);
  const reviews = verification.reviews;
  const active = () => pluginEnabled(host.queue.store, "unity");
  let queue: ReturnType<typeof host.registerQueue>;
  let started = false, draining = false;
  return {
    verification, editor, snapshotInputs: unitySnapshotInputs,
    keepsHostAlive: () => active() && reviews.hasActiveWork(),
    snapshotWorker: new URL("../../dist/features/unity/editmode/snapshot-worker.js", import.meta.url),
    plugins: {
      unity: {
        drain() {
          draining = true;
          stopUnityStorage(host.queue.store);
          reviews.beginDrain();
        },
        busy: () => (draining ? editor.hasAcquiredTickets() : editor.hasLiveTickets()) || reviews.pluginBusy(),
        async pause() {
          editor.pause();
          queue.detach();
          host.queue.publish({ type: "resource-queues.changed" });
          stopUnityStorage(host.queue.store);
          await reviews.releaseBackground();
        },
        resume() {
          draining = false;
          reviews.endDrain();
          queue.attach();
          if (started) reviews.resume();
          host.queue.publish({ type: "resource-queues.changed" });
        },
      },
    },
    register() {
      registerCheckoutAccelerator(host.queue.store, {
        plugin: "unity",
        async checkout(root, projectDir, target, commit) {
          const projects = await unityProjects(root, projectDir, commit);
          await finishUnityClone(root, target, commit, projects);
          return true;
        },
      });
      host.setCheckouts(() => reviews.worktreeCheckouts());
      editor.version = path => testTreeSnapshot(path, unitySnapshotInputs, [], false)?.version;
      editor.baseline = (path, files) => testTreeSnapshot(path, unitySnapshotInputs, files, false)?.version;
      editor.prepareSnapshots = (cwd, allowedList) => new Promise((resolve) => {
        const worker = new Worker(new URL("../../dist/features/unity/editmode/snapshot-worker.js", import.meta.url), { workerData: { cwd, allowedList }, execArgv: [] });
        const fallback = () => resolve({ head: null, versions: allowedList.map(() => undefined) });
        worker.once("error", fallback);
        worker.once("exit", fallback);
        worker.once("message", (reply: { head: string | null; versions: Array<string | undefined> }) => resolve(reply));
      });
      queue = host.registerQueue(editor, active());
      if (!active()) editor.pause();
    },
    prepare(lifecycle: ModuleLifecycle) {
      lifecycle.onStop(() => { stopUnityStorage(host.queue.store); return reviews.stop(); });
    },
    resume() { started = true; if (active()) reviews.resume(); },
  };
}
