import type { Session, Task } from "@amo-studio/protocol";

export interface WorkingLead {
  task: Task;
  sessions: Session[];
  managed: WorkingItem[];
}

export type WorkingItem = Session | WorkingLead;

/** Fold active sessions by task ownership. A visible lead can have active descendants while it has no active session of its own. */
export function groupWorkingTasks(
  sessions: readonly Session[],
  tasks: ReadonlyMap<string, Task>,
  pinnedTaskIds: ReadonlySet<string>,
  managerOf: (task: Task) => Task | undefined,
) {
  const items: WorkingItem[] = [];
  const leads = new Map<string, WorkingLead>();

  const branchFor = (task: Task): WorkingLead => {
    const existing = leads.get(task.id);
    if (existing) return existing;
    const branch: WorkingLead = { task, sessions: [], managed: [] };
    leads.set(task.id, branch);
    if (!pinnedTaskIds.has(task.id)) {
      const manager = managerOf(task);
      (manager ? branchFor(manager).managed : items).push(branch);
    }
    return branch;
  };

  for (const session of sessions) {
    const task = session.taskId ? tasks.get(session.taskId) : undefined;
    if (task?.lead && !task.archivedAt && !task.remote) {
      branchFor(task).sessions.push(session);
    } else {
      const manager = task && managerOf(task);
      (manager ? branchFor(manager).managed : items).push(session);
    }
  }
  return { items, leads };
}
