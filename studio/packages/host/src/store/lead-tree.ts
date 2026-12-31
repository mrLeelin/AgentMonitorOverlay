import { isManagedBy, managementRoot, type Id, type Task } from "@amo-studio/protocol";
import type { Store } from "./store.js";

// 总主控的共享执行树 (2026-12-02, plans/lead-shared-worktree.md): only the top lead owns checkouts, one per project, and
// every task it manages works in them. A new top lead records how its tree works: in its shared trees, or (the person
// turned it off) everyone in the project folder. Roots appointed before this record nothing and keep their per-task
// checkouts (the user's decision C).
const LEAD_TREE_KEY = "taskplans.lead-tree:";

type LeadTreePolicy = "tree" | "project";
type PolicyRecord = { enabledAt?: string; homeInPlace?: boolean; inPlace?: boolean; since?: string; inherited?: { taskId: Id; workspaceId: Id } };

function record(store: Store, rootId: Id): PolicyRecord | null {
  const value = store.getKv(LEAD_TREE_KEY + rootId)?.value;
  if (!value) return null;
  try { return JSON.parse(value) as PolicyRecord; } catch { return {}; }
}

function policy(store: Store, rootId: Id): LeadTreePolicy | null {
  const value = record(store, rootId);
  return value ? (value.inPlace ? "project" : "tree") : null;
}

/**
 * homeInPlace: the lead's own project had no commit at its appointment (not a Git repository yet, or the folder only on
 * this machine), so that project stays in the project folder for good; its other projects still get trees.
 */
export function enableLeadTree(store: Store, rootId: Id, homeInPlace = false, inherited?: PolicyRecord["inherited"]): void {
  if (!store.getKv(LEAD_TREE_KEY + rootId)) store.setKv(LEAD_TREE_KEY + rootId, JSON.stringify({ enabledAt: new Date().toISOString(), ...(homeInPlace ? { homeInPlace: true } : {}), inherited }));
}

/** A relay borrows the original checkout. Repeated relays use one sparse scope and one reclamation owner. */
export function leadTreeOwner(store: Store, rootId: Id, workspaceId: Id): Id {
  const inherited = record(store, rootId)?.inherited;
  return inherited?.workspaceId === workspaceId ? inherited.taskId : rootId;
}

export function leadHomeInPlace(store: Store, rootId: Id): boolean {
  return !!record(store, rootId)?.homeInPlace;
}

/** A lead moved to another project before it ran: whether its new own project stays in the folder (see enableLeadTree). */
export function setLeadHomeInPlace(store: Store, rootId: Id, homeInPlace: boolean): void {
  const value = record(store, rootId);
  if (!value || value.inPlace) return;
  const { homeInPlace: _previous, ...rest } = value;
  store.setKv(LEAD_TREE_KEY + rootId, JSON.stringify({ ...rest, ...(homeInPlace ? { homeInPlace: true } : {}) }));
}

/** The person turned the tree off for this top lead: it and everything it manages work in the project folder. */
export function keepLeadInProject(store: Store, rootId: Id): void {
  if (!store.getKv(LEAD_TREE_KEY + rootId)) store.setKv(LEAD_TREE_KEY + rootId, JSON.stringify({ inPlace: true, since: new Date().toISOString() }));
}

export function usesLeadTree(store: Store, rootId: Id): boolean {
  return policy(store, rootId) === "tree";
}

function rootWith(store: Store, taskId: Id, wanted: (value: LeadTreePolicy | null) => boolean): Task | null {
  const task = store.getTask(taskId);
  if (!task || (!task.lead && !task.managerTaskId)) return null;
  const root = managementRoot(id => store.getTask(id), taskId);
  return root && wanted(policy(store, root.id)) ? root : null;
}

/** The live top lead whose shared checkouts this task works in, if it uses them. */
export function leadTreeRoot(store: Store, taskId: Id): Task | null {
  return rootWith(store, taskId, (value) => value === "tree");
}

/**
 * The top lead that decided where its management tree works (its shared trees, or the project folder). Either way no
 * task under it gets a checkout of its own; null under a lead from before 2026-12-02.
 */
export function leadPolicyRoot(store: Store, taskId: Id): Task | null {
  return rootWith(store, taskId, (value) => value !== null);
}

// A task that already worked in its project when a tree came to it stays there (decision C, no migration): it joined
// a tree lead's management after it ran, or a tree was recorded for its project after it ran.
const IN_PLACE_KEY = "taskplans.lead-tree-in-place:";

export function keepInPlace(store: Store, taskId: Id): void {
  if (!store.getKv(IN_PLACE_KEY + taskId)) store.setKv(IN_PLACE_KEY + taskId, JSON.stringify({ since: new Date().toISOString() }));
}

export function keptInPlace(store: Store, taskId: Id): boolean {
  return !!store.getKv(IN_PLACE_KEY + taskId);
}

/**
 * Tasks of this list that already ran (any session, archived ones too: an archived card restored later goes on where
 * it ran): they keep their directory when a tree comes to them.
 */
export function keepStartedInPlace(store: Store, tasks: readonly Task[]): void {
  for (const task of tasks) if (store.listSessions({ taskId: task.id }).length) keepInPlace(store, task.id);
}

/** The tasks under this lead, archived ones counted as still under it (restored, they come back there). */
export function underIncludingArchived(store: Store, managerId: Id): Task[] {
  const tasks = store.listTasks().map((task) => (task.archivedAt ? { ...task, archivedAt: null } : task));
  return tasks.filter((task) => isManagedBy(tasks, task.id, managerId));
}
