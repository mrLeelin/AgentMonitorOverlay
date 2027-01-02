import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { reviewGit } from "../repository/review-repository.js";
import { validateDeliveryCandidate } from "./delivery-validation.js";

function fixture() {
  const repo = mkdtempSync(join(tmpdir(), "amo-delivery-check-"));
  onTestFinished(() => rmSync(repo, { recursive: true, force: true, maxRetries: 5 }));
  const git = (...args: string[]) => reviewGit(repo, args).trim();
  git("init", "-q", "-b", "daily");
  git("config", "core.autocrlf", "false");
  const record = (files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), text);
    }
    git("add", "--all");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgSign=false", "commit", "-qm", "snapshot");
    return git("rev-parse", "HEAD");
  };
  const cwd = join(repo, "Client");
  const base = record({ "Client/game.cs": "// original\n" });
  return { cwd, repo, git, record, base };
}

it("checks immutable objects, including sibling paths, without executing candidate scripts", async () => {
  const { cwd, repo, base, record } = fixture();
  const commit = record({ "Client/package.json": JSON.stringify({ scripts: { test: "echo fail > ran" } }) });
  writeFileSync(join(cwd, "package.json"), "local changes");
  await validateDeliveryCandidate({ cwd, base, commit, verifiedCommit: commit });
  expect(existsSync(join(cwd, "ran"))).toBe(false);
  expect(existsSync(join(repo, "ran"))).toBe(false);
  const bad = record({ "Client/package.json": "{}", "Server/Plugin.asmdef": "{" });
  await expect(validateDeliveryCandidate({ cwd, base, commit: bad, verifiedCommit: bad })).rejects.toThrow("Server/Plugin.asmdef");
  const conflict = record({ "Server/Plugin.asmdef": "{}", "Server/code.cs": "<<<<<<< HEAD\n" });
  await expect(validateDeliveryCandidate({ cwd, base, commit: conflict, verifiedCommit: conflict })).rejects.toThrow("冲突标记");
});

it("requires a verified version for code changes and rejects branch names as object ids", async () => {
  const { cwd, base, record } = fixture();
  const doc = record({ "docs/setup.md": "notes\n" });
  await validateDeliveryCandidate({ cwd, base, commit: doc });
  const commit = record({ "Client/game.cs": "// update\n" });
  await expect(validateDeliveryCandidate({ cwd, base, commit })).rejects.toThrow("验证记录");
  await expect(validateDeliveryCandidate({ cwd, base, commit, verifiedCommit: "HEAD" })).rejects.toThrow("标识无效");
});

it("checks whitespace using the candidate attributes even when local files or Git overrides disagree", async () => {
  const { cwd, repo, base, record, git } = fixture();
  const commit = record({ "Client/game.cs": "// trailing space \n" });
  writeFileSync(join(repo, ".gitattributes"), "*.cs -whitespace\n");
  writeFileSync(join(repo, ".git/info/attributes"), "*.cs -whitespace\n");
  git("config", "core.whitespace", "-trailing-space");
  await expect(validateDeliveryCandidate({ cwd, base, commit, verifiedCommit: commit })).rejects.toThrow("空白错误");
  const allowed = record({ ".gitattributes": "*.cs -whitespace\n" });
  writeFileSync(join(repo, ".git/info/attributes"), "*.cs whitespace\n");
  git("config", "core.whitespace", "trailing-space");
  await validateDeliveryCandidate({ cwd, base, commit: allowed, verifiedCommit: allowed });
});

it("keeps unreadable objects retryable without requesting code repairs", async () => {
  const { cwd, base, record } = fixture();
  const commit = record({ "Client/game.cs": "// change\n" });
  await expect(validateDeliveryCandidate({ cwd, base, commit, verifiedCommit: "a".repeat(40) })).rejects.toMatchObject({ code: "runtime_error" });
});

it("ignores global attributes when checking candidate whitespace", async () => {
  const { cwd, repo, base, record } = fixture();
  const commit = record({ "Client/game.cs": "// trailing space \n" });
  const attributes = join(repo, "global-attributes"), config = join(repo, "test-git-config");
  writeFileSync(attributes, "*.cs -whitespace\n");
  writeFileSync(config, "[core]\nattributesFile = " + JSON.stringify(attributes) + "\n");
  vi.stubEnv("GIT_CONFIG_GLOBAL", config);
  try {
    await expect(validateDeliveryCandidate({ cwd, base, commit, verifiedCommit: commit })).rejects.toThrow("空白错误");
  } finally { vi.unstubAllEnvs(); }
});

it("requires unchanged delivered blobs and disallows Unity evidence reuse across code drift", async () => {
  const { cwd, base, git, record } = fixture();
  const change = { "Client/game.cs": "// ticket\n" };
  const verifiedCommit = record(change);
  git("checkout", "-q", "--detach", base);
  const daily = record({ "Client/other.cs": "// parallel\n" });
  const commit = record(change);
  const current = { cwd, base: daily, commit, verifiedCommit };
  await validateDeliveryCandidate(current);
  await expect(validateDeliveryCandidate({ ...current, strict: true })).rejects.toThrow("Unity");
  const overlap = record({ "Client/game.cs": "// different\n" });
  await expect(validateDeliveryCandidate({ ...current, commit: overlap })).rejects.toThrow("与已验证版本不同");
  git("checkout", "-q", "--detach", base);
  const docs = record({ "README.md": "usage\n" });
  await validateDeliveryCandidate({ cwd, base: docs, commit: record(change), verifiedCommit, strict: true });
});
