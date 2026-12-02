import { appendFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { integrateReview, localReviewEdits, prepareReviewCommit, reviewBranch, reviewGit, reviewRef, switchReview } from "./plane-original-review-git.js";

const scratch: string[] = [];
afterEach(() => { for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "amo-original-review-test-"));
  scratch.push(dir);
  const repo = join(dir, "dev"), worker = join(dir, "worker");
  mkdirSync(repo);
  const git = (...args: string[]) => reviewGit(repo, args).trim();
  const write = (file: string, content: string) => writeFileSync(join(repo, file), content);
  const record = (file: string, content: string) => {
    write(file, content);
    git("add", "--", file);
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", file);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "dev");
  const baseCommit = record("release.md", "Original\n");
  git("worktree", "add", "--detach", worker, baseCommit);
  writeFileSync(join(worker, "release.md"), "Worker result\n");
  writeFileSync(join(worker, "asset.bin"), Buffer.from([0, 128, 255, 10]));
  const tree = { version: 1, taskId: "worker", sessionId: "worker-session", cwd: worker, baseCommit, changedPaths: ["asset.bin", "release.md"] };
  const candidate = (target: string, pin = "first") => prepareReviewCommit(repo, tree, target, `refs/amo/test/${pin}`, () => {});
  return { repo, worker, git, write, record, baseCommit, candidate };
}

it("freezes binary and unstaged delivery changes and preserves index, worktree and untracked files through a switch and integration", async () => {
  const { repo, worker, git, write, record, baseCommit, candidate } = fixture();
  record("dev-one.txt", "one");
  record("dev-two.txt", "two");
  const target = record("dev-three.txt", "three");
  write("staged.txt", "staged");
  git("add", "staged.txt");
  write("staged.txt", "unstaged");
  write("untracked.txt", "untracked");
  const status = git("status", "--porcelain");
  const commit = await candidate(target);
  expect(git("rev-parse", `${commit}^`)).toBe(target);
  expect(git("show", `${commit}:dev-three.txt`)).toBe("three");
  expect(git("show", `${commit}:release.md`)).toBe("Worker result");
  expect(reviewRef(worker)).toBe(baseCommit);
  expect(reviewGit(worker, ["diff", "--cached", "--name-only"])).toBe("");
  expect(reviewRef(repo)).toBe(target);
  git("branch", "amo/review/test", commit);
  expect(switchReview(repo, "amo/review/test", target, commit)).toEqual(["staged.txt", "untracked.txt"]);
  expect(readFileSync(join(repo, "asset.bin"))).toEqual(Buffer.from([0, 128, 255, 10]));
  switchReview(repo, "dev", commit, target);
  expect(git("status", "--porcelain")).toBe(status);
  integrateReview(repo, "dev", target, commit, undefined);
  expect(reviewRef(repo)).toBe(commit);
  expect(git("status", "--porcelain")).toBe(status);
}, 30_000);

it("protects local edits and rejects the old candidate after the development branch advances", async () => {
  const { repo, git, write, record, baseCommit, candidate } = fixture();
  const first = await candidate(baseCommit);
  const exclude = join(repo, ".git", "info", "exclude"), previousExclude = readFileSync(exclude);
  appendFileSync(exclude, "\nasset.bin\n");
  write("asset.bin", "local ignored binary");
  expect(() => integrateReview(repo, "dev", baseCommit, first, undefined)).toThrow("asset.bin");
  expect(readFileSync(join(repo, "asset.bin"), "utf8")).toBe("local ignored binary");
  unlinkSync(join(repo, "asset.bin"));
  writeFileSync(exclude, previousExclude);
  write("release.md", "My unsaved revision\n");
  expect(() => integrateReview(repo, "dev", baseCommit, first, undefined)).toThrow("release.md");
  expect(readFileSync(join(repo, "release.md"), "utf8")).toBe("My unsaved revision\n");
  write("release.md", "Original\n");
  git("branch", "amo/review/test", first);
  switchReview(repo, "amo/review/test", baseCommit, first);
  git("worktree", "add", join(repo, ".git", "dev-worktree"), "dev");
  const developer = join(repo, ".git", "dev-worktree");
  writeFileSync(join(developer, "later.txt"), "new development");
  reviewGit(developer, ["add", "later.txt"]);
  reviewGit(developer, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "developer advanced"]);
  const target = reviewRef(developer)!;
  expect(() => integrateReview(repo, "dev", baseCommit, first, "amo/review/test")).toThrow("开发分支已变化");
  expect(reviewBranch(repo)).toBe("refs/heads/amo/review/test");
  git("worktree", "remove", developer);
  switchReview(repo, "dev", first, target);
  const rebased = await candidate(target, "newer");
  expect(rebased).not.toBe(first);
  expect(git("show", `${rebased}:later.txt`)).toBe("new development");
  expect(git("show", `${rebased}:release.md`)).toBe("Worker result");
  git("branch", "amo/review/latest", rebased);
  switchReview(repo, "amo/review/latest", target, rebased);
  integrateReview(repo, "dev", target, rebased, "amo/review/latest");
  expect(reviewBranch(repo)).toBe("refs/heads/dev");
  expect(reviewRef(repo)).toBe(rebased);
  const divergent = record("release.md", "Independent conflicting revision\n");
  await expect(candidate(divergent, "conflict")).rejects.toThrow("release.md");
  expect(reviewRef(repo)).toBe(divergent);
}, 30_000);

it("aggregates separate worker deliveries at the common baseline and refuses conflicts between them", async () => {
  const { repo, worker, git, baseCommit } = fixture();
  const other = join(worker, "..", "other-worker");
  git("worktree", "add", "--detach", other, baseCommit);
  writeFileSync(join(other, "effect.prefab.meta"), "guid: QA");
  const first = { taskId: "first", sessionId: "a", cwd: worker, baseCommit, changedPaths: ["asset.bin", "release.md"] };
  const second = { taskId: "second", sessionId: "b", cwd: other, baseCommit, changedPaths: ["effect.prefab.meta"] };
  const merge = () => prepareReviewCommit(repo, [first, second], baseCommit, "refs/amo/test/parallel", () => {});
  const commit = await merge();
  expect(git("rev-parse", `${commit}^`)).toBe(baseCommit);
  expect(git("show", `${commit}:release.md`)).toBe("Worker result");
  expect(git("show", `${commit}:effect.prefab.meta`)).toBe("guid: QA");
  writeFileSync(join(other, "release.md"), "Conflicting worker result");
  second.changedPaths.push("release.md");
  await expect(merge()).rejects.toThrow("release.md");
  expect(reviewRef(repo)).toBe(baseCommit);
}, 30_000);

it.each([false, true])("protects delivery paths already contained in the branch (all=%s)", async (all) => {
  const { repo, worker, git, write, record, candidate } = fixture();
  record("release.md", "Worker result\n");
  if (all) {
    writeFileSync(join(repo, "asset.bin"), readFileSync(join(worker, "asset.bin")));
    git("add", "asset.bin");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "developer binary");
  }
  const target = reviewRef(repo)!;
  const commit = await candidate(target);
  expect(commit === target).toBe(all);
  expect(git("diff", "--name-only", target, commit)).not.toContain("release.md");
  git("branch", "amo/review/already-delivered", commit);
  write("release.md", "Staged developer revision\n");
  git("add", "release.md");
  write("release.md", "Unstaged developer revision\n");
  const delivery = ["asset.bin", "release.md"];
  expect(() => switchReview(repo, "amo/review/already-delivered", target, commit, delivery)).toThrow("release.md");
  expect(() => integrateReview(repo, "dev", target, commit, undefined, delivery)).toThrow("release.md");
  expect(git("show", ":release.md")).toBe("Staged developer revision");
  expect(readFileSync(join(repo, "release.md"), "utf8")).toBe("Unstaged developer revision\n");
  expect(reviewRef(repo)).toBe(target);
  write("release.md", "Worker result\n");
  git("add", "release.md");
  write("unrelated.txt", "keep me");
  integrateReview(repo, "dev", target, commit, undefined, delivery);
  expect(readFileSync(join(repo, "unrelated.txt"), "utf8")).toBe("keep me");
}, 30_000);

it("ignores 512 sibling Unity cache files and catches ignored files and directories on the actual replacement paths", () => {
  const { repo, git, record } = fixture();
  const project = join(repo, "Game"), assets = join(project, "Assets"), library = join(project, "Library");
  mkdirSync(assets, { recursive: true });
  mkdirSync(library);
  record(".gitignore", "Game/Library/\nGame/Assets/Blocked\nGame/Assets/Replacement\n");
  const target = record("Game/Assets/Rate.txt", "old rate\n");
  const candidate = record("Game/Assets/Rate.txt", "new rate\n");
  for (let i = 0; i < 512; i++) writeFileSync(join(library, `cache-${i}`), "ignored");
  expect(git("status", "--porcelain")).toBe("");
  expect(localReviewEdits(project, target, candidate)).toEqual([]);
  writeFileSync(join(assets, "Blocked"), "ignored file in the way");
  expect(() => localReviewEdits(project, target, candidate, ["Game/Assets/Blocked/Descendant.txt"])).toThrow("Game/Assets/Blocked");
  mkdirSync(join(assets, "Replacement"));
  writeFileSync(join(assets, "Replacement", "local.bin"), "ignored descendant in the way");
  expect(() => localReviewEdits(project, target, candidate, ["Game/Assets/Replacement"])).toThrow("Game/Assets/Replacement/local.bin");
  expect(localReviewEdits(project, target, candidate)).toEqual([]);
}, 30_000);
