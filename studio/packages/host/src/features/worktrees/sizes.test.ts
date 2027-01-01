import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import { expect, it, vi } from "vitest";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { rememberDirectWorktree, worktreeId } from "../checkout/registry.js";
import { git } from "../repository/git.js";
import { worktreeRoutes } from "./routes.js";
import { WorktreeSizeScan } from "./sizes.js";

vi.mock("../repository/git.js", { spy: true });

it("only the management request scans registered paths and refreshes their sizes", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "amo-size-routes-")));
  const servers = new FakeServers([]);
  const store = new Store(join(root, "studio.db"));
  const host = new HostService(store, new CodexRuntime({ store, servers, profiles: [] }), [], { deferWorkflows: true });
  try {
    const repo = join(root, "repo"), directory = join(root, "checkout"), checkout = join(directory, "worktree"), external = join(root, "external");
    for (const path of [repo, checkout, external]) mkdirSync(path, { recursive: true });
    vi.mocked(git).mockImplementation(async (_, args) => args[0] === "worktree"
      ? [repo, checkout, external].map(path => "worktree " + path + "\0HEAD " + "a".repeat(40) + "\0\0").join("") : "");
    const workspace = store.addWorkspace({ path: repo, name: "Demo" });
    rememberDirectWorktree(store, { checkout, directory, cwd: checkout }, workspace, undefined, "task");
    const routes = worktreeRoutes(host);
    const get = (path: string, query = "") => routes.find(r => r.path === path && r.method === "GET")!.handle({
      method: "GET", path, query: new URLSearchParams(query), params: {}, body: undefined,
    });
    const status = () => get("/api/worktrees/sizes");
    await get("/api/worktrees");
    expect(status()).toEqual({ scanning: false, sizes: {} });
    for (const bytes of [8, 4096]) {
      writeFileSync(join(checkout, "data"), Buffer.alloc(bytes));
      expect(await get("/api/worktrees", "measure=true")).toHaveLength(1);
      await expect.poll(status).toEqual({ scanning: false, sizes: { [worktreeId(checkout)]: { bytes, partial: false } } });
    }
  } finally {
    vi.mocked(git).mockRestore();
    await servers.close();
    store.close();
    removeTempDir(root);
  }
});

it("counts local files and ignored caches, skips Git metadata and junctions, and isolates missing directories", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "amo-tree-sizes-")));
  const scan = new WorktreeSizeScan();
  try {
    const first = join(root, "first"), second = join(root, "second"), cache = join(first, "Library");
    mkdirSync(cache, { recursive: true });
    mkdirSync(second);
    writeFileSync(join(first, ".git"), "gitdir: elsewhere");
    writeFileSync(join(first, ".gitignore"), "Library/");
    writeFileSync(join(cache, "cache"), Buffer.alloc(2048));
    writeFileSync(join(first, "local"), "abc");
    symlinkSync(second, join(first, "linked"), "junction");
    const roots = new Map([["a", first], ["b", second], ["missing", join(root, "missing")]]);
    scan.start(roots);
    expect(scan.read().scanning).toBe(true);
    await expect.poll(() => scan.read().scanning).toBe(false);
    expect(scan.read().sizes).toEqual({ a: { bytes: 2059, partial: false }, b: { bytes: 0, partial: false }, missing: null });
    writeFileSync(join(second, "new"), Buffer.alloc(1024));
    scan.start(roots);
    await expect.poll(() => scan.read().scanning).toBe(false);
    expect(scan.read().sizes).toEqual({ a: { bytes: 2059, partial: false }, b: { bytes: 1024, partial: false }, missing: null });
    scan.start(roots);
    scan.start(new Map([["b", second]]));
    await expect.poll(() => scan.read().scanning).toBe(false);
    expect(scan.read().sizes).toEqual({ b: { bytes: 1024, partial: false } });
  } finally {
    scan.stop();
    removeTempDir(root);
  }
});
