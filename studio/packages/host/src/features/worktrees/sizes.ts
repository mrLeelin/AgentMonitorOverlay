import { lstat, opendir, realpath } from "node:fs/promises";
import { join, relative } from "node:path";
import type { Id, WorktreeSizes } from "@amo-studio/protocol";

// Include ignored build caches and local files. Never follow a junction into another tree.
async function measure(root: string, active: () => boolean) {
  let bytes = 0, partial = false;
  const directories = [root];
  while (directories.length && active()) {
    const dir = directories.pop()!;
    try {
      if (relative(dir, await realpath(dir))) {
        if (dir === root) return null;
        partial = true;
        continue;
      }
      for await (const item of await opendir(dir)) {
        if (!active()) return null;
        if (item.isSymbolicLink() || (dir === root && item.name.toLowerCase() === ".git")) continue;
        const path = join(dir, item.name);
        if (item.isDirectory()) directories.push(path);
        else if (item.isFile()) {
          const stat = await lstat(path).catch(() => undefined);
          if (stat?.isFile()) bytes += stat.size;
          else partial = true;
        }
      }
    } catch {
      if (dir === root) return null;
      partial = true;
    }
  }
  return active() ? { bytes, partial } : null;
}

/** One inventory per Host. Only a management list refresh supplies roots, never a path from the client. */
export class WorktreeSizeScan {
  private current: WorktreeSizes = { sizes: {}, scanning: false };
  private requestedAt = 0;

  stop() {
    this.current = { sizes: {}, scanning: false };
  }

  read(): WorktreeSizes {
    this.requestedAt = Date.now();
    return this.current;
  }

  start(roots: Map<Id, string>) {
    const scan: WorktreeSizes = this.current = { sizes: {}, scanning: roots.size > 0 };
    this.requestedAt = Date.now();
    const active = () => this.current === scan && Date.now() - this.requestedAt < 15_000;
    const pending = roots.entries();
    // Keep a second lane free for smaller trees alongside a large Unity checkout.
    const run = async () => {
      for (const [id, root] of pending) {
        if (!active()) return;
        scan.sizes[id] = await measure(root, active);
      }
    };
    void Promise.all([run(), run()]).finally(() => { scan.scanning = false; });
  }
}
