import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import { resolveWorktreeSettings } from "@amo-studio/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { createForkWorktree, forkGitOptions } from "./fork-worktree.js";

let root: string | undefined;
afterEach(() => { if (root) removeTempDir(root); root = undefined; });

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=AMO test", "-c", "user.email=amo@example.test", "-c", "commit.gpgsign=false", ...args], { cwd, windowsHide: true, encoding: "utf8" }).trim();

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
});

it("checks out only project guidance and referenced Unity assets, then grows the checkout independently", async () => {
  root = mkdtempSync(join(tmpdir(), "amo-sparse-worktree-test-"));
  const repo = join(root, "repo"), project = join(repo, "Game"), assets = join(project, "Assets");
  mkdirSync(join(assets, "[Gift]"), { recursive: true });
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
    await tree.remove();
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
      await tree.remove();
    }
  } finally {
    vi.unstubAllEnvs();
  }
});
