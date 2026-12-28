import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_WORKTREE_SETTINGS, resolveWorktreeSettings } from "@amo-studio/protocol";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { Store } from "../../store/store.js";
import { HostService } from "../../service.js";
import { buildWorktreeBranchName, createForkWorktree } from "./fork-worktree.js";
import { rememberDirectWorktree } from "./registry.js";
import { checkWorktreeSettings, readWorktreeSettings, writeWorktreeSettings } from "./settings.js";
import { normalizeSparsePaths } from "./sparse-input.js";
import { hasLocalChanges } from "../worktrees/service.js";

const dirs: string[] = [];
const stores: Store[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
}

function initRepo(dir: string): void {
  git(dir, "init", "-b", "main");
  writeFileSync(join(dir, ".gitignore"), ".env\n", "utf8");
  writeFileSync(join(dir, "app.txt"), "hello\n", "utf8");
  git(dir, "add", ".gitignore", "app.txt");
  git(dir, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "initial");
}

afterEach(() => {
  while (stores.length) stores.pop()!.close();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("worktree settings validation and resolution", () => {
  it("preserves a saved checkout mode on legacy writes and rejects a stale editor before changing retention", () => {
    const store = new Store(join(tempDir("amo-wt-settings-"), "studio.db"));
    stores.push(store);
    const host = new HostService(store, new CodexRuntime({ store, servers: new FakeServers([]), profiles: [] }), [], { deferWorkflows: true });
    const workspace = store.addWorkspace({ path: tempDir("amo-wt-project-"), name: "示例" });
    const before = readWorktreeSettings(store);
    const current = writeWorktreeSettings(store, { checkoutMode: "sparse", branchPrefix: "feature",
      projects: { [workspace.id]: { sparsePolicy: { maxFiles: 8 } } } });
    const previousDays = host.config.settings().planeWorktreeRetentionDays;
    expect(() => host.config.updateSettings({ worktrees: before, expectedWorktrees: before, planeWorktreeRetentionDays: 14 })).toThrow(/其他窗口/);
    expect(host.config.settings().planeWorktreeRetentionDays).toBe(previousDays);
    expect(readWorktreeSettings(store)).toEqual(current);
    host.config.updateSettings({ planeWorktreeRetentionDays: 7 });
    host.config.updateSettings({ expectedPlaneWorktreeRetentionDays: 7, planeWorktreeRetentionDays: null });
    expect(() => host.config.updateSettings({ expectedWorktrees: current, worktrees: before, expectedPlaneWorktreeRetentionDays: 7, planeWorktreeRetentionDays: 3 })).toThrow(/回收时间已/);
    expect(host.config.settings().planeWorktreeRetentionDays).toBeNull();
    expect(readWorktreeSettings(store)).toEqual(current);
    const { checkoutMode: _missing, ...legacy } = current;
    const result = host.config.updateSettings({ worktrees: { ...legacy, cleanup: { ...legacy.cleanup, inactiveDays: 21 } } });
    expect(result.worktrees).toEqual({ ...current, cleanup: { ...current.cleanup, inactiveDays: 21 } });
    host.config.updateSettings({ expectedWorktrees: result.worktrees, worktrees: { ...result.worktrees, checkoutMode: "full" } });
    expect(readWorktreeSettings(store).checkoutMode).toBe("full");
  });

  it("defaults to full and inherits checkout mode without changing the project's sparse rules", () => {
    expect(resolveWorktreeSettings(undefined, "app").checkoutMode).toBe("full");
    const settings = checkWorktreeSettings({ checkoutMode: "sparse", projects: { app: { checkoutMode: "full", sparsePolicy: { maxFiles: 50 } } } });
    expect(resolveWorktreeSettings(settings, "other").checkoutMode).toBe("sparse");
    expect(resolveWorktreeSettings(settings, "app")).toMatchObject({ checkoutMode: "full", sparsePolicy: { maxFiles: 50 } });
    expect(() => checkWorktreeSettings({ checkoutMode: "auto" })).toThrow(/检出方式/);
  });

  it("keeps legacy defaults and resolves project-specific sparse paths, groups and budgets", () => {
    const checked = checkWorktreeSettings({ projects: {
      app: { checkoutMode: "sparse", sparsePolicy: {
        alwaysInclude: ["构建 文档.md", "构建 文档.md"], preventWholeDirectory: ["data/"],
        groups: { " 手机端 ": ["web\\[route]", "web/package.json"] }, maxFiles: 2500, maxMiB: 1024,
      } },
      api: { checkoutMode: "full" },
      legacy: { sparsePolicy: { groups: {}, alwaysInclude: [], preventWholeDirectory: [] } },
    } });
    expect(resolveWorktreeSettings(checked, "app")).toMatchObject({
      checkoutMode: "sparse", sparsePolicy: { alwaysInclude: ["构建 文档.md"], preventWholeDirectory: ["data"],
        groups: { "手机端": ["web/[route]", "web/package.json"] }, maxFiles: 2500, maxMiB: 1024 },
    });
    expect(resolveWorktreeSettings(checked, "api").checkoutMode).toBe("full");
    expect(resolveWorktreeSettings(checked, "api")).not.toHaveProperty("sparsePolicy");
    expect(resolveWorktreeSettings(checked, "legacy")).toStrictEqual(resolveWorktreeSettings(undefined));
    expect(checked.projects).not.toHaveProperty("legacy");
    expect(() => checkWorktreeSettings({ projects: { app: { checkoutMode: "auto" } } })).toThrow(/检出方式/);
  });

  it("requires literal project paths for both configured and on-demand selections", () => {
    for (const path of ["", ".", "../out", "dir/../out", "dir/.", "/root", "\\\\machine\\share", "C:\\temp", "path//file",
      ".Git/index", "src/GIT~1/HEAD", "*.ts", "glob?", "bad\"name", "NUL.txt", "dir/con .cs", "lpt¹", "log:stream", "tail.", "tail ", "break\nout", "x".repeat(256)]) {
      expect(() => normalizeSparsePaths([path]), path).toThrow(/项目相对路径/);
      expect(() => checkWorktreeSettings({ projects: { app: { sparsePolicy: { groups: { files: [path] } } } } }), path).toThrow();
    }
    expect(normalizeSparsePaths(["[id]/index.ts", "合法 空格\\foo/", "合法 空格/foo", ".github"])).toEqual([".github", "[id]/index.ts", "合法 空格/foo"]);
    expect(() => normalizeSparsePaths(Array(101).fill("src"))).toThrow(/1 至 100/);
    expect(normalizeSparsePaths(Array(101).fill("src"), 101)).toEqual(["src"]);
  });

  it("rejects ambiguous group names, unbounded settings and invalid budgets", () => {
    for (const sparsePolicy of [null, [], { maxFiles: 0 }, { maxFiles: 0.1 }, { maxFiles: "10" }, { maxMiB: NaN },
      { maxFiles: 10_000_001 }, { maxMiB: 10_485_761 }, { maxMiB: -1 }, { preventWholeDirectory: "." },
      { alwaysInclude: Array(101).fill("x") }, { groups: [] }, { groups: { data: [] } }, { groups: { " ": ["x"] } },
      { groups: { ["__proto__"]: ["x"] } }, { groups: { constructor: ["x"] } }, { groups: { " src": ["x"], SRC: ["y"] } },
      { groups: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [String(i), ["x"]])) }]) {
      expect(() => checkWorktreeSettings({ projects: { app: { sparsePolicy } } })).toThrow();
    }
  });

  it("blocks a conflicting group or initial selection before it can strand a new tree", () => {
    const check = (paths: object) => checkWorktreeSettings({ projects: { app: { sparsePolicy: { preventWholeDirectory: ["Game/Data"], ...paths } } } });
    expect(() => check({ alwaysInclude: ["game"] })).toThrow(/限制整目录检出/);
    expect(() => check({ groups: { demo: ["GAME/data/"] } })).toThrow(/限制整目录检出/);
    expect(() => check({ groups: { demo: ["Game/Data/sample.csv", "Game/DataTools", "Games"] } })).not.toThrow();
  });

  it("validates settings and resolves per-project overrides", () => {
    const checked = checkWorktreeSettings({
      location: "D:\\worktrees",
      startFromRemote: false,
      submodules: "recursive",
      branchNaming: "prefix",
      branchPrefix: "t3/",
      cleanup: { deleteMerged: true, inactiveDays: 14, completedDays: 0, keepDirty: "tracked" },
      projects: { ws1: { startFromRemote: true, branchPrefix: "feat", autoCleanup: "disabled" } },
    }, new Set(["ws1"]));

    expect(checked.branchPrefix).toBe("t3");
    expect(checked.cleanup.inactiveDays).toBe(14);
    expect(checked.cleanup.completedDays).toBe(0);

    const globalResolved = resolveWorktreeSettings(checked);
    expect(globalResolved.startFromRemote).toBe(false);
    expect(globalResolved.branchPrefix).toBe("t3");
    expect(globalResolved.autoCleanupEnabled).toBe(true);

    const projectResolved = resolveWorktreeSettings(checked, "ws1");
    expect(projectResolved.startFromRemote).toBe(true);
    expect(projectResolved.branchPrefix).toBe("feat");
    expect(projectResolved.autoCleanupEnabled).toBe(false);

    expect(() => checkWorktreeSettings({ location: "relative/path" })).toThrow(/绝对路径/);
    expect(() => checkWorktreeSettings({ branchPrefix: "bad..name" })).toThrow(/不允许的字符/);
  });

  it("builds unique branch names from prompts and supports detached mode", () => {
    expect(buildWorktreeBranchName({ branchNaming: "detached", branchPrefix: "amo" }, "Add search", [])).toBeNull();
    expect(buildWorktreeBranchName({ branchNaming: "prefix", branchPrefix: "amo/" }, "Add search bar", [])).toBe("amo/add-search-bar");
    expect(buildWorktreeBranchName({ branchNaming: "prefix", branchPrefix: "amo" }, "Add search bar", ["amo/add-search-bar"])).toBe("amo/add-search-bar-2");
    expect(buildWorktreeBranchName({ branchNaming: "bare", branchPrefix: "amo" }, "Add search bar", [])).toBe("add-search-bar");
  });
});

describe("createForkWorktree with custom location, remote base and branches", () => {
  it("creates worktree in custom location with prefixed branch from remote latest commit", async () => {
    const root = tempDir("amo-wt-create-");
    const remote = join(root, "origin.git");
    const local = join(root, "repo");
    const customLoc = join(root, "custom-worktrees");
    mkdirSync(remote);
    mkdirSync(local);
    git(remote, "init", "--bare", "-b", "main");
    initRepo(local);
    git(local, "remote", "add", "origin", remote);
    git(local, "push", "-u", "origin", "main");

    // Advance remote via a second clone so origin/main is ahead of local main.
    const peer = join(root, "peer");
    git(root, "clone", remote, peer);
    writeFileSync(join(peer, "remote-only.txt"), "from remote\n", "utf8");
    git(peer, "add", "remote-only.txt");
    git(peer, "-c", "user.name=Peer", "-c", "user.email=peer@example.invalid", "commit", "-m", "remote commit");
    git(peer, "push", "origin", "main");
    const remoteHead = git(peer, "rev-parse", "HEAD");

    const resolved = resolveWorktreeSettings({
      ...DEFAULT_WORKTREE_SETTINGS,
      location: customLoc,
      startFromRemote: true,
      branchNaming: "prefix",
      branchPrefix: "amo/",
    });
    const created = await createForkWorktree(local, local, "main", undefined, {
      settings: resolved,
      promptHint: "Add search settings",
    });

    expect(created.checkout.startsWith(customLoc)).toBe(true);
    expect(created.branch).toBe("amo/add-search-settings");
    expect(git(created.checkout, "rev-parse", "HEAD")).toBe(remoteHead);
    expect(git(created.checkout, "rev-parse", "--abbrev-ref", "HEAD")).toBe("amo/add-search-settings");
    expect(existsSync(join(created.checkout, "remote-only.txt"))).toBe(true);

    await created.remove();
    expect(existsSync(created.checkout)).toBe(false);
  });
});

describe("WorktreesFeature auto cleanup and keepDirty policies", () => {
  it("respects keepDirty policies (any / uncommitted / tracked) and cleans up eligible worktrees", async () => {
    const root = tempDir("amo-wt-cleanup-");
    const repo = join(root, "repo");
    mkdirSync(repo);
    initRepo(repo);

    const store = new Store(join(root, "studio.db"));
    stores.push(store);
    const servers = new FakeServers([]);
    const host = new HostService(store, new CodexRuntime({ store, servers, profiles: [] }), [], { deferWorkflows: true });
    const ws = store.addWorkspace({ path: repo, name: "Demo" });
    const head = git(repo, "rev-parse", "HEAD");

    // Create a worktree with a branch at HEAD (no new commits relative to main).
    const wtDir = join(root, "wt-1");
    const wtPath = join(wtDir, "worktree");
    mkdirSync(wtDir, { recursive: true });
    git(repo, "worktree", "add", "-b", "amo/test-cleanup", "--", wtPath, head);
    rememberDirectWorktree(store, { checkout: wtPath, directory: wtDir, cwd: wtPath }, ws, undefined, "task");

    // Add an ignored .env file.
    writeFileSync(join(wtPath, ".env"), "SECRET=1\n", "utf8");
    expect(await hasLocalChanges(wtPath, "any")).toBe(true);
    expect(await hasLocalChanges(wtPath, "uncommitted")).toBe(false);
    expect(await hasLocalChanges(wtPath, "tracked")).toBe(false);

    // With keepDirty: "any", cleanup skips it.
    writeWorktreeSettings(store, {
      ...readWorktreeSettings(store),
      cleanup: { ...DEFAULT_WORKTREE_SETTINGS.cleanup, deleteUnchanged: true, keepDirty: "any" },
    });
    const skipped = await host.worktrees.runAutoCleanup("manual");
    expect(skipped.removed).toHaveLength(0);
    expect(existsSync(wtPath)).toBe(true);

    // With project override autoCleanup: "disabled", cleanup also skips it even under keepDirty: "uncommitted".
    writeWorktreeSettings(store, {
      ...readWorktreeSettings(store),
      cleanup: { ...DEFAULT_WORKTREE_SETTINGS.cleanup, deleteUnchanged: true, keepDirty: "uncommitted" },
      projects: { [ws.id]: { autoCleanup: "disabled" } },
    });
    const disabled = await host.worktrees.runAutoCleanup("manual");
    expect(disabled.removed).toHaveLength(0);
    expect(existsSync(wtPath)).toBe(true);

    // Re-enable for project -> removes the worktree directory while preserving the Git branch.
    writeWorktreeSettings(store, {
      ...readWorktreeSettings(store),
      cleanup: { ...DEFAULT_WORKTREE_SETTINGS.cleanup, deleteUnchanged: true, keepDirty: "uncommitted" },
      projects: {},
    });
    const cleaned = await host.worktrees.runAutoCleanup("manual");
    expect(cleaned.removed).toHaveLength(1);
    expect(existsSync(wtPath)).toBe(false);
    expect(git(repo, "branch", "--list", "amo/test-cleanup")).toContain("amo/test-cleanup");
  });
});
