import { PendingWork } from "../../core/lifecycle.js";
import type { Store } from "../../store/store.js";

// Direct sessions and task plans can both outlive the HTTP connection that submitted a request.
// Count the whole operation, including queue time and the final registration write, per Host.
const operations = new WeakMap<Store, PendingWork>();

function pending(store: Store) {
  let queue = operations.get(store);
  if (!queue) {
    queue = new PendingWork();
    operations.set(store, queue);
  }
  return queue;
}

/** A replacement Host can reuse an open Store. Only construction, never a late callback,
 * may reopen admission after the previous owner finished all writes. */
export function startSparseOperations(store: Store) {
  if (operations.get(store)?.drained) operations.delete(store);
}

export function trackSparseOperation<T>(store: Store, work: () => Promise<T>): Promise<T> {
  return pending(store).track(work);
}

export const sparseOperationsBusy = (store: Store) => operations.get(store)?.busy ?? false;
export const drainSparseOperations = (store: Store) => pending(store).drain();
