import { normalize } from "node:path";

/** Stored reservations and checkout lookup must agree on native path identity. */
export function worktreePathKey(path: string): string {
  const native = normalize(path);
  return process.platform === "win32" ? native.toLowerCase() : native;
}
