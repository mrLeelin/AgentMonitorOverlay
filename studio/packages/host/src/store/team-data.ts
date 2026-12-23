import type { Id } from "@amo-studio/protocol";
import type { Store } from "./store.js";

/** Some imported cards have no order. Their source or dispatch would cascade on task deletion. */
export function hasTeamTaskData(store: Store, taskId: Id): boolean {
  return !!store.db.prepare(`SELECT 1 FROM local_team_tickets WHERE task_id = $task
    UNION ALL SELECT 1 FROM local_team_board_links WHERE task_id = $task
    UNION ALL SELECT 1 FROM local_gorilla_board_links WHERE task_id = $task
    UNION ALL SELECT 1 FROM gorilla_board_dispatches WHERE task_id = $task LIMIT 1`).get({ $task: taskId });
}

/** Called inside Store.purge. Legacy worker references have no foreign-key cascade. */
export function purgeTaskOrders(store: Store, tasks: ReadonlySet<Id>): void {
  if (!tasks.size) return;
  const remove = store.db.prepare("DELETE FROM plane_bot_jobs WHERE task_id = $task OR root_task_id = $task");
  for (const id of tasks) remove.run({ $task: id });
}
