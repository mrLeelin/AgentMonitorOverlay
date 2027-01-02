import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import { resolveWorktreeSettings } from "@amo-studio/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { createForkWorktree, forkGitOptions } from "./fork-worktree.js";
import { captureFork, rollbackFork } from "./fork-rollback.js";
import * as sparse from "./sparse.js";
import * as repository from "../repository/git.js";

let root: string | undefined;
afterEach(async () => { vi.restoreAllMocks(); if (root) await removeTempDir(root); root = undefined; });

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=AMO test", "-c", "user.email=amo@example.test", "-c", "commit.gpgsign=false", ...args], { cwd, windowsHide: true, encoding: "utf8" }).trim();

function pendingFork() {
  root = mkdtempSync(join(tmpdir(), "amo-fork-rollback-"));
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(repo, "init", "-qb", "main");
  writeFileSync(join(repo, ".gitignore"), "*.local\n");
  writeFileSync(join(repo, "tracked.txt"), "baseline");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "baseline");
  const base = git(repo, "rev-parse", "HEAD");
  const settings = { ...resolveWorktreeSettings(undefined), startFromRemote: false };
  const options = { settings, promptHint: "fix review", checkout: { kind: "sparse" as const, referencedPaths: ["tracked.txt"] } };
  return { repo, base, options, create: () => createForkWorktree(repo, repo, undefined, base, options) };
}

it("preflights sparse limits before allocating a checkout or branch", async () => {
  const { repo, base, options } = pendingFork();
  const apply = vi.spyOn(sparse, "setSparsePaths");
  await expect(createForkWorktree(repo, repo, undefined, base, {
    ...options, settings: { ...options.settings, sparsePolicy: { maxFiles: 1 } },
  })).rejects.toThrow(/上限/);
  expect(apply).not.toHaveBeenCalled();
  expect(readdirSync(root!)).toEqual(["repo"]);
  expect(git(repo, "branch", "--list")).toBe("* main");
}, 20_000);

it("retains the checkout, branch and a concurrent note when initialization fails after materialization", async () => {
  const { repo, create } = pendingFork();
  const apply = sparse.setSparsePaths;
  let checkout = "";
  vi.spyOn(sparse, "setSparsePaths").mockImplementationOnce(async (...args) => {
    await apply(...args);
    checkout = args[0];
    writeFileSync(join(checkout, "concurrent-note.txt"), "not created by AMO");
    throw new Error("synthetic failure after checkout");
  });
  const error = await create().catch((err: Error) => err);
  expect(error).toBeInstanceOf(Error);
  expect(checkout).toBeTruthy();
  expect(existsSync(join(checkout, "concurrent-note.txt"))).toBe(true);
  expect(readFileSync(join(checkout, "concurrent-note.txt"), "utf8")).toBe("not created by AMO");
  expect(String(error)).toContain("synthetic failure after checkout");
  expect(String(error)).toContain(checkout);
  expect(git(checkout, "branch", "--show-current")).toBe("amo/fix-review");
  expect(git(repo, "worktree", "list", "--porcelain")).toContain(checkout.replaceAll("\\", "/"));
}, 20_000);

it("removes only the untouched tree and its own newly created branch on rollback", async () => {
  const { repo, create } = pendingFork();
  const original = git(repo, "worktree", "list", "--porcelain");
  const fork = await create();
  await fork.remove();
  expect(existsSync(fork.directory)).toBe(false);
  expect(git(repo, "worktree", "list", "--porcelain")).toBe(original);
  expect(git(repo, "branch", "--list")).toBe("* main");
}, 20_000);

it("checks for late ignored writes after isolating the checkout and returns changed files to the original directory", async () => {
  const { create } = pendingFork();
  const tree = await create();
  const callGit = repository.git;
  let injected = false;
  vi.spyOn(repository, "git").mockImplementation((cwd, args, ...rest) => {
    if (!injected && args.includes("worktree") && args.includes("move")) {
      injected = true;
      writeFileSync(join(tree.checkout, "late.local"), "user data");
    }
    return callGit(cwd, args, ...rest);
  });
  await expect(tree.remove()).rejects.toThrow(/保留/);
  expect(injected).toBe(true);
  expect(readFileSync(join(tree.checkout, "late.local"), "utf8")).toBe("user data");
  expect(git(tree.checkout, "branch", "--show-current")).toBe(tree.branch);
}, 20_000);

it("keeps an identically named branch created by another process before worktree add", async () => {
  const { repo, create, base } = pendingFork();
  const callGit = repository.git;
  vi.spyOn(repository, "git").mockImplementation((cwd, args, ...rest) => {
    if (args.includes("worktree") && args.includes("add")) git(repo, "branch", "amo/fix-review", base);
    return callGit(cwd, args, ...rest);
  });
  await expect(create()).rejects.toThrow();
  expect(git(repo, "rev-parse", "refs/heads/amo/fix-review")).toBe(base);
}, 20_000);

it("will not clean up a replacement checkout at the same path and commit", async () => {
  const { repo, create, base } = pendingFork();
  const fork = await create(), moved = join(root!, "moved");
  git(repo, "worktree", "move", "--", fork.checkout, moved);
  git(repo, "worktree", "add", "-q", "--detach", "--", fork.checkout, base);
  await expect(fork.remove()).rejects.toThrow(/保留/);
  expect(git(fork.checkout, "rev-parse", "HEAD")).toBe(base);
  expect(git(moved, "branch", "--show-current")).toBe(fork.branch);
}, 20_000);

it.skipIf(process.platform !== "win32")("rechecks the volume before moving or removing a checkout on a replaced ReFS mount", async () => {
  const { repo, create, base } = pendingFork();
  const fork = await create();
  const owned = await captureFork(repo, fork.checkout);
  const storage = { directory: fork.directory, volumeId: "unavailable-former-refs-volume" };
  await expect(rollbackFork(repo, fork.directory, storage, owned, base, fork.branch)).rejects.toThrow(/ReFS/);
  expect(git(fork.checkout, "branch", "--show-current")).toBe(fork.branch);
  expect(readFileSync(join(fork.checkout, "tracked.txt"), "utf8")).toBe("baseline");
}, 30_000);

it("never deletes a new commit that arrived after Git released the worktree", async () => {
  const { repo, create, base } = pendingFork();
  const tree = await create();
  const ref = "refs/heads/" + tree.branch;
  const advanced = git(repo, "commit-tree", git(repo, "rev-parse", "HEAD^{tree}"), "-p", base, "-m", "worker result");
  const callGit = repository.git;
  vi.spyOn(repository, "git").mockImplementation((cwd, args, ...rest) => {
    if (args.includes("update-ref") && args.includes("-d")) git(repo, "update-ref", ref, advanced, base);
    return callGit(cwd, args, ...rest);
  });
  await expect(tree.remove()).rejects.toThrow(/Git 已移除工作树/);
  expect(git(repo, "rev-parse", ref)).toBe(advanced);
}, 20_000);

it("preserves ignored local files, shadowed edits and a branch advanced after startup", async () => {
  const { repo, create } = pendingFork();
  const ignored = await create();
  writeFileSync(join(ignored.cwd, "settings.local"), "user preferences");
  await expect(ignored.remove()).rejects.toThrow(/保留/);
  expect(readFileSync(join(ignored.cwd, "settings.local"), "utf8")).toBe("user preferences");
  const hidden = await create();
  git(hidden.cwd, "update-index", "--assume-unchanged", "tracked.txt");
  writeFileSync(join(hidden.cwd, "tracked.txt"), "hidden changes");
  await expect(hidden.remove()).rejects.toThrow(/保留/);
  expect(readFileSync(join(hidden.cwd, "tracked.txt"), "utf8")).toBe("hidden changes");
  const moved = await create();
  git(moved.cwd, "commit", "--allow-empty", "-qm", "concurrent commit");
  const head = git(moved.cwd, "rev-parse", "HEAD");
  await expect(moved.remove()).rejects.toThrow(/保留/);
  expect(git(repo, "rev-parse", "refs/heads/" + moved.branch)).toBe(head);
  expect(git(moved.cwd, "rev-parse", "HEAD")).toBe(head);
}, 30_000);

it("rejects a vanished branch and cleans up a checkout whose project directory is missing", async () => {
  root = mkdtempSync(join(tmpdir(), "amo-fork-worktree-test-"));
  const repo = join(root, "repo");
  mkdirSync(repo);
  expect(await forkGitOptions(repo)).toBeNull();
  git(repo, "init", "-qb", "main");
  git(repo, "commit", "--allow-empty", "-qm", "no game project yet");
  git(repo, "branch", "without-game");
  const project = join(repo, "Game");
  mkdirSync(project);
  writeFileSync(join(project, "project.txt"), "project");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "new game project");
  const originalWorktrees = git(repo, "worktree", "list", "--porcelain");

  await expect(createForkWorktree(project, project, "deleted-branch")).rejects.toThrow("所选本地分支已不存在");
  await expect(createForkWorktree(project, project, "without-game")).rejects.toThrow("所选分支没有当前项目的子目录");
  await expect(createForkWorktree(project, project, "without-game", undefined, { checkout: { kind: "sparse", referencedPaths: [] } })).rejects.toThrow("所选分支没有当前项目的子目录");
  const sparse = await createForkWorktree(project, project, "main", undefined, { checkout: { kind: "sparse", referencedPaths: [] } });
  try {
    expect(existsSync(sparse.cwd)).toBe(true);
    expect(existsSync(join(sparse.cwd, "project.txt"))).toBe(false);
    expect(git(sparse.cwd, "status", "--porcelain")).toBe("");
  } finally {
    await sparse.remove();
  }
  expect(git(repo, "worktree", "list", "--porcelain")).toBe(originalWorktrees);
  expect(git(repo, "branch", "--show-current")).toBe("main");
}, 20_000);

it("checks out only project guidance and referenced Unity assets, then grows the checkout independently", async () => {
  root = mkdtempSync(join(tmpdir(), "amo-sparse-worktree-test-"));
  const repo = join(root, "repo"), project = join(repo, "Game"), assets = join(project, "Assets");
  mkdirSync(join(assets, "[Gift]"), { recursive: true });
  mkdirSync(join(project, "ProjectSettings"));
  writeFileSync(join(project, "ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: 6000.3.6f1");
  git(repo, "init", "-qb", "main");
  for (const path of ["AGENTS.md", "Game/CLAUDE.md", "Game/Assets/AGENTS.md", "Game/Assets/[Gift]/Gift.prefab", "Game/Assets/[Gift].meta", "Game/Assets.meta", "Game/Assets/G", "other.txt"]) {
    writeFileSync(join(repo, path), path);
  }
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "baseline");
  const referencedPaths = [join(assets, "[Gift].meta"), join(repo, "other.txt")];
  const tree = await createForkWorktree(project, project, "main", undefined, { checkout: { kind: "sparse", referencedPaths } });
  try {
    expect(tree.sparse).toBe(true);
    expect(git(tree.cwd, "config", "--bool", "core.sparseCheckout")).toBe("true");
    expect(existsSync(join(tree.checkout, "AGENTS.md"))).toBe(true);
    expect(existsSync(join(tree.checkout, "other.txt"))).toBe(false);
    for (const name of ["CLAUDE.md", "Assets/AGENTS.md", "Assets/[Gift]/Gift.prefab", "Assets/[Gift].meta", "Assets.meta"]) {
      expect(readFileSync(join(tree.cwd, name), "utf8")).toBe("Game/" + name);
    }
    expect(existsSync(join(tree.cwd, "Assets/G"))).toBe(false);
    expect(git(tree.cwd, "status", "--porcelain")).toBe("");
    writeFileSync(join(tree.cwd, "Assets/[Gift]/Gift.prefab"), "edited by this task");
    git(tree.checkout, "sparse-checkout", "add", "--", "/Game/Assets/G");
    expect(existsSync(join(tree.cwd, "Assets/G"))).toBe(true);
    expect(readFileSync(join(tree.cwd, "Assets/[Gift]/Gift.prefab"), "utf8")).toBe("edited by this task");
    expect(readFileSync(join(assets, "[Gift]/Gift.prefab"), "utf8")).toBe("Game/Assets/[Gift]/Gift.prefab");
    expect(existsSync(join(repo, "other.txt"))).toBe(true);
  } finally {
    await expect(tree.remove()).rejects.toThrow(/保留/);
    expect(readFileSync(join(tree.cwd, "Assets/[Gift]/Gift.prefab"), "utf8")).toBe("edited by this task");
  }
  git(repo, "sparse-checkout", "set", "--no-cone", "/AGENTS.md");
  const full = await createForkWorktree(repo, repo, "main", undefined, { checkout: { kind: "full" } });
  try {
    expect(git(full.cwd, "config", "--bool", "--default", "false", "--get", "core.sparseCheckout")).toBe("false");
    expect(existsSync(join(full.cwd, "other.txt"))).toBe(true);
    expect(git(repo, "config", "--bool", "core.sparseCheckout")).toBe("true");
    expect(existsSync(join(repo, "other.txt"))).toBe(false);
  } finally {
    await full.remove();
  }
});

it("checks out the pinned commit and rejects a missing commit or a non-commit object", async () => {
  root = mkdtempSync(join(tmpdir(), "amo-fork-worktree-test-"));
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(repo, "init", "-qb", "main");
  git(repo, "commit", "--allow-empty", "-qm", "approved baseline");
  const baseline = git(repo, "rev-parse", "HEAD");
  git(repo, "commit", "--allow-empty", "-qm", "new project commit");
  const head = git(repo, "rev-parse", "HEAD");
  const originalWorktrees = git(repo, "worktree", "list", "--porcelain");

  const fork = await createForkWorktree(repo, repo, undefined, baseline);
  try {
    expect(git(fork.cwd, "rev-parse", "HEAD")).toBe(baseline);
    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
  } finally {
    await fork.remove();
  }

  await expect(createForkWorktree(repo, repo, undefined, "0".repeat(head.length))).rejects.toMatchObject({ code: "conflict" });
  await expect(createForkWorktree(repo, repo, undefined, git(repo, "rev-parse", "HEAD^{tree}"))).rejects.toMatchObject({ code: "conflict" });
  await expect(createForkWorktree(repo, repo, undefined, "HEAD")).rejects.toMatchObject({ code: "bad_request" });
  expect(git(repo, "worktree", "list", "--porcelain")).toBe(originalWorktrees);
});

it("initializes only included gitlinks when sparse tasks enable submodules", async () => {
  root = mkdtempSync(join(tmpdir(), "amo-sparse-submodules-test-"));
  const repo = join(root, "repo"), lib = join(root, "lib"), project = join(repo, "Game");
  mkdirSync(project, { recursive: true });
  mkdirSync(lib);
  git(lib, "init", "-qb", "main");
  writeFileSync(join(lib, "lib.txt"), "submodule contents");
  git(lib, "add", ".");
  git(lib, "commit", "-qm", "module");
  git(repo, "init", "-qb", "main");
  const pinned = git(lib, "rev-parse", "HEAD");
  for (const name of ["[Lib]", "L"]) {
    const path = "Game/" + name;
    git(repo, "config", "--file", ".gitmodules", `submodule.${name}.path`, path);
    git(repo, "config", "--file", ".gitmodules", `submodule.${name}.url`, lib.replaceAll("\\", "/"));
    git(repo, "update-index", "--add", "--cacheinfo", "160000", pinned, path);
  }
  git(repo, "add", ".gitmodules");
  git(repo, "commit", "-qm", "two libraries");
  vi.stubEnv("GIT_ALLOW_PROTOCOL", "file");
  try {
    const tree = await createForkWorktree(project, project, "main", undefined, {
      checkout: { kind: "sparse", referencedPaths: ["[Lib]"] },
      settings: { ...resolveWorktreeSettings(undefined), branchNaming: "detached", submodules: "recursive" },
    });
    try {
      expect(existsSync(join(tree.checkout, ".gitmodules"))).toBe(true);
      expect(readFileSync(join(tree.cwd, "[Lib]", "lib.txt"), "utf8")).toBe("submodule contents");
      expect(existsSync(join(tree.cwd, "L", "lib.txt"))).toBe(false);
      expect(git(tree.checkout, "status", "--porcelain")).toBe("");
    } finally {
      // Git refuses to remove a checkout with initialized submodules. Never override that refusal.
      await expect(tree.remove()).rejects.toThrow(/保留/);
      expect(readFileSync(join(tree.cwd, "[Lib]", "lib.txt"), "utf8")).toBe("submodule contents");
    }
  } finally {
    vi.unstubAllEnvs();
  }
});
