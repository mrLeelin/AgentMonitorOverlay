import type { Id } from "@amo-studio/protocol";
import type { Store } from "./store/store.js";
import { RuntimeRouter as Router } from "./runtime/runtime.js";
import { assertBotTaskEnabled, taskExecutor } from "./features/botdata/data.js";

export class RuntimeRouter extends Router {
  protected assertExecutor(store: Store, taskId: Id | null) {
    if (taskExecutor(store, taskId)) assertBotTaskEnabled(store, taskId);
  }
}
