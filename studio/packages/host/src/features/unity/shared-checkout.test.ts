import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import { expect, it, vi } from "vitest";
import * as repository from "../repository/git.js";
import { reviewBranch, reviewGit, reviewRef } from "../repository/review-repository.js";
import { SharedUnityReviews, type UnityReviewRun } from "./shared-review.js";
import { Store } from "../../store/store.js";

it("reuses a verified detached checkout, but repairs hidden edits, attached HEAD and interrupted EOL transitions", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "amo-unity-clean-")));
  const store=new Store(":memory:");
  const git = (...args: string[]) => reviewGit(root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", ...args]);
  const calls = vi.spyOn(repository, "git");
  const checkouts = () => calls.mock.calls.filter(([, args]) => args.includes("checkout")).length;
  try {
    git("init", "-q");
    const cwd = join(root, "Game");
    mkdirSync(join(cwd, "Library"), { recursive: true });
    const file = join(cwd, "a.txt"), cache = join(cwd, "Library", "cache");
    writeFileSync(file, "a\n");
    writeFileSync(join(cwd, ".gitattributes"), "*.txt text eol=lf\n");
    git("add", ".");
    git("commit", "-qm", "base");
    const base = reviewRef(root)!;
    git("checkout", "--detach", base);
    writeFileSync(cache, "keep");
    writeFileSync(join(cwd, "junk"), "remove");
    // Reuse checks the last task that owned the checkout, including on the very first use.
    const queue = new SharedUnityReviews(() => store, () => true, () => {}, () => true);
    Object.assign(queue, { requireRun: () => {} });
    const clean = (commit = base, before?: string) => queue["cleanCheckout"]({ commit } as UnityReviewRun, root, cwd, join(root, "recovery"), before);
    const stamp = statSync(file).mtimeMs;
    await clean();
    await clean();
    expect(checkouts()).toBe(0);
    expect(statSync(file).mtimeMs).toBe(stamp);
    expect(existsSync(join(cwd, "junk"))).toBe(false);
    git("update-index", "--assume-unchanged", "Game/a.txt");
    writeFileSync(file, "hidden edit");
    await clean();
    expect(checkouts()).toBe(1);
    expect(readFileSync(file, "utf8")).toBe("a\n");
    git("checkout", "-b", "attached");
    await clean();
    expect(reviewBranch(root)).toBeNull();
    writeFileSync(join(cwd, ".gitattributes"), "*.txt text eol=crlf\n");
    git("commit", "-qam", "change attributes");
    await clean(reviewRef(root)!, base);
    expect(readFileSync(file, "utf8")).toBe("a\r\n");
    expect(readFileSync(cache, "utf8")).toBe("keep");
  } finally {
    calls.mockRestore();
    store.close();
    removeTempDir(root);
  }
}, 30000);
