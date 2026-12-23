import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Store } from "./store.js";

export const REVIEW_RUNS_KEY = "plane-unity.runs";
export const reviewCheckoutRoot = (store: Store) => join(store.path === ":memory:" ? tmpdir() : dirname(store.path), "plane-unity");

type SavedRun = { key: string; taskId: string; path: string; item: string; project?: string; releasedAt?: string };

/** The worktree inventory must protect retained checkouts even if the runner isn't installed. */
export function reviewCheckouts(store: Store, busy: (key: string) => boolean = () => true) {
  const runs = JSON.parse(store.getKv(REVIEW_RUNS_KEY)?.value ?? "[]") as SavedRun[];
  return [...new Map(runs.map(run => [run.key, run])).values()].map(run => {
    const checkout = join(reviewCheckoutRoot(store), run.key, "worktree");
    return { key: run.key, taskId: run.taskId, source: run.path, name: run.item + " 全量验收树",
      checkout, cwd: run.project ?? checkout, releasedAt: run.releasedAt ?? null, busy: busy(run.key) };
  });
}
