import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { treeChanges } from "../checkout/snapshot.js";
import { reviewGit } from "../repository/review-repository.js";
import { deliverGit, deliveryOrigin, type GitDelivery } from "./delivery-git.js";

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "amo-delivery-test-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const root = join(dir, "source"), repo = join(root, "Game"), remote = join(dir, "remote.git");
  mkdirSync(repo, { recursive: true });
  const git = (...args: string[]) => reviewGit(root, args).trim();
  git("init", "-q", "-b", "dev");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@amo.invalid");
  writeFileSync(join(repo, "main.txt"), "main");
  mkdirSync(join(root, ".amo"));
  writeFileSync(join(root, ".amo/acceptance.json"), JSON.stringify({ fixturePaths: ["Game/test"] }));
  git("add", ".");
  git("commit", "-qm", "base");
  const baseCommit = git("rev-parse", "HEAD");
  git("clone", "--bare", "--local", root, remote);
  git("remote", "add", "origin", remote);
  const origin = await deliveryOrigin(repo);
  const tip = () => reviewGit(remote, ["rev-parse", "dev"]).trim();
  const checkout = (name: string) => {
    const path = join(dir, name);
    git("worktree", "add", "--detach", path, baseCommit);
    return join(path, "Game");
  };
  const request = (cwd: string, resultId: string, validate: GitDelivery["validate"] = async () => {}): GitDelivery => ({
    repo, branch: "dev", origin, resultId, validate, check: () => {},
    evidence: { taskId: "worker", sessionId: "session", cwd, baseCommit, headCommit: reviewGit(cwd, ["rev-parse", "HEAD"]).trim(),
      ...treeChanges({ id: "worker", cwd, baseCommit }, "plane") },
  });
  return { git, repo, root, checkout, request, tip, baseCommit, remote };
}

it("serializes independent deliveries, removes fixtures and reconciles a lost push receipt after cleanup", async () => {
  const { git, checkout, request, tip, baseCommit, repo } = await setup();
  const a = checkout("a"), b = checkout("b");
  writeFileSync(join(a, "main.txt"), "first");
  mkdirSync(join(a, "test"));
  writeFileSync(join(a, "test/check.ts"), "test-only");
  writeFileSync(join(b, "other.txt"), "second");
  writeFileSync(join(repo, "mine.txt"), "unrelated");
  const validations: string[] = [];
  const validate: GitDelivery["validate"] = async (cwd, commit, target, frozen) => {
    validations.push(target);
    expect(readFileSync(join(cwd, "main.txt"), "utf8")).toBe("first");
    expect(reviewGit(cwd, ["rev-parse", "HEAD"]).trim()).toBe(commit);
    expect(reviewGit(cwd, ["rev-parse", frozen + "^{commit}"]).trim()).toBe(frozen);
  };
  const first = request(a, "first", validate);
  const [one, two] = await Promise.all([deliverGit(first), deliverGit(request(b, "second", validate))]);
  expect(validations).toEqual([baseCommit, one.commit]);
  expect(tip()).toBe(two.commit);
  expect(git("ls-tree", "-r", "--name-only", two.commit)).toBe(".amo/acceptance.json\nGame/main.txt\nGame/other.txt");
  expect(git("status", "--porcelain")).toBe("?? Game/mine.txt");
  expect(git("rev-parse", "HEAD")).toBe(baseCommit);
  git("worktree", "remove", "--force", join(a, ".."));
  expect(await deliverGit(first)).toEqual(one);
  expect(validations).toHaveLength(2);
}, 90_000);

it("revalidates a moving target and replays only the new edits on rework", async () => {
  const { git, repo, checkout, request, tip, baseCommit } = await setup();
  const a = checkout("a");
  writeFileSync(join(a, "main.txt"), "first");
  const validate = vi.fn(async () => {
    if (tip() !== baseCommit) return;
    writeFileSync(join(repo, "parallel.txt"), "parallel");
    git("add", "Game/parallel.txt");
    git("commit", "-qm", "parallel");
    git("push", "origin", "HEAD:refs/heads/dev");
  });
  const first = await deliverGit(request(a, "first", validate));
  expect(validate).toHaveBeenCalledTimes(2);
  const unchanged = await deliverGit({ ...request(a, "no-edits"), previousResultId: "first" });
  expect(unchanged).toMatchObject({ unchanged: true, commit: first.commit });
  writeFileSync(join(a, "main.txt"), "corrected");
  const second = await deliverGit({ ...request(a, "second"), previousResultId: "no-edits" });
  expect(git("rev-parse", second.commit + "^")).toBe(first.commit);
  expect(git("show", tip() + ":Game/main.txt")).toBe("corrected");
  expect(git("show", tip() + ":Game/parallel.txt")).toBe("parallel");
}, 90_000);

it("rejects changed evidence, failed validation, a moved origin and missing destinations without publishing", async () => {
  const { git, checkout, request, tip, baseCommit, repo } = await setup();
  const a = checkout("a");
  const noChange = await deliverGit(request(a, "read-only"));
  expect(noChange).toEqual({ branch: "dev", commit: baseCommit, unchanged: true });
  writeFileSync(join(a, "main.txt"), "approved");
  const stale = request(a, "stale");
  writeFileSync(join(a, "main.txt"), "changed");
  await expect(deliverGit(stale)).rejects.toThrow("执行工作树");
  await expect(deliverGit(request(repo, "main-worktree"))).rejects.toThrow("独立工作树");
  await expect(deliverGit({ ...request(a, "missing"), branch: "missing" })).rejects.toThrow("找不到");
  await expect(deliverGit(request(a, "blocked", async () => { throw new Error("validation failed"); }))).rejects.toThrow();
  git("config", "remote.origin.mirror", "true");
  await expect(deliveryOrigin(repo)).rejects.toThrow("镜像推送");
  git("config", "--unset", "remote.origin.mirror");
  await expect(deliverGit(request(a, "remote", async () => { git("remote", "set-url", "origin", "changed"); }))).rejects.toThrow("origin");
  expect(tip()).toBe(baseCommit);
}, 90_000);

it("never force-pushes conflicts or imports the worker's private history", async () => {
  const { git, checkout, request, tip } = await setup();
  const a = checkout("a"), b = checkout("b");
  writeFileSync(join(a, "main.txt"), "first");
  reviewGit(a, ["commit", "-qam", "private"]);
  const privateTip = reviewGit(a, ["rev-parse", "HEAD"]).trim();
  const first = await deliverGit(request(a, "first"));
  expect(git("rev-list", first.commit)).not.toContain(privateTip);
  writeFileSync(join(b, "main.txt"), "conflict");
  const validate = vi.fn(async () => {});
  await expect(deliverGit(request(b, "second", validate))).rejects.toThrow("合并冲突");
  expect(validate).not.toHaveBeenCalled();
  expect(tip()).toBe(first.commit);
}, 90_000);
