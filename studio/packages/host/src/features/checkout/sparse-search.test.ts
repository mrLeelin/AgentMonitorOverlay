import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import { afterEach, expect, it, vi } from "vitest";
import { searchSparseCheckout } from "./sparse-search.js";

let repo: string;
const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.autocrlf=false", "-c", "user.name=AMO test",
  "-c", "user.email=amo@example.test", "-c", "commit.gpgsign=false", ...args], { cwd: repo, windowsHide: true, encoding: "utf8" }).trim();
const root = "项目 [A]", literal = "文 档[1]";
const files = ["01-present.txt", "02-modified.txt", "03-removed.txt", "04-staged.txt", "05-gone.txt", "06-skipped.txt", "07-replaced.txt"];
function fixture() {
  repo = mkdtempSync(join(tmpdir(), "amo-sparse-find-"));
  const cwd = join(repo, root);
  mkdirSync(join(cwd, literal), { recursive: true });
  mkdirSync(join(cwd, "文 档1"));
  mkdirSync(join(cwd, "redirect"));
  git("init", "-qb", "main");
  for (const file of files) writeFileSync(join(cwd, file), "Match [a].* 字面\n");
  writeFileSync(join(repo, "outside.txt"), "Match [a].* 字面\n");
  writeFileSync(join(cwd, literal, "示例.txt"), "Match [a].* 字面\n");
  writeFileSync(join(cwd, "文 档1", "other.txt"), "Match [a].* 字面\n");
  writeFileSync(join(cwd, "redirect", "sample.txt"), "Match [a].* 字面\n");
  writeFileSync(join(cwd, ".gitignore"), "ignored.txt\n");
  git("add", ".");
  git("commit", "-qm", "fixture");
  git("sparse-checkout", "set", "--no-cone", ...[...files.slice(0, 5), ".gitignore"].map(path => "/项目 \\[A\\]/" + path));
  return cwd;
}
afterEach(() => { vi.unstubAllEnvs(); if (repo) removeTempDir(repo); });

it("annotates committed hits without mistaking a deleted file for a sparse omission or expanding the tree", async () => {
  const cwd = fixture();
  writeFileSync(join(cwd, "02-modified.txt"), "local-only");
  unlinkSync(join(cwd, "03-removed.txt"));
  writeFileSync(join(cwd, "04-staged.txt"), "staged");
  git("add", root + "/04-staged.txt");
  git("rm", "-q", "--", root + "/05-gone.txt");
  writeFileSync(join(cwd, "05-gone.txt"), "untracked replacement");
  writeFileSync(join(cwd, "07-replaced.txt"), "local data");
  writeFileSync(join(cwd, "untracked.txt"), "local-only");
  writeFileSync(join(cwd, "ignored.txt"), "local-only");
  git("update-index", "--skip-worktree", root + "/03-removed.txt");
  const before = readFileSync(join(repo, ".git", "index"));
  const rules = git("sparse-checkout", "list");
  const expected = files.map((path, i) => ({ path, state: ["present", "modified", "deleted", "modified", "deleted", "sparse", "modified"][i] }));
  expect(await searchSparseCheckout(cwd, { query: ".TXT", limit: 7 })).toEqual({
    source: "HEAD", head: git("rev-parse", "HEAD"), kind: "path", matches: expected, truncated: true,
  });
  expect((await searchSparseCheckout(cwd, { query: "Match [a].* 字面", kind: "text" })).matches).toEqual(expect.arrayContaining(expected));
  expect((await searchSparseCheckout(cwd, { query: "local-only", kind: "text" })).matches).toEqual([]);
  expect(readFileSync(join(repo, ".git", "index"))).toEqual(before);
  expect(git("sparse-checkout", "list")).toBe(rules);
  expect(existsSync(join(cwd, "06-skipped.txt"))).toBe(false);
  expect(readFileSync(join(cwd, "07-replaced.txt"), "utf8")).toBe("local data");
});

it("keeps subdirectory, bracket and Unicode paths literal for both searches and ignores inherited Git overrides", async () => {
  const cwd = fixture();
  vi.stubEnv("GIT_DIR", join(repo, "not-a-repository"));
  vi.stubEnv("GIT_WORK_TREE", repo);
  vi.stubEnv("GIT_CONFIG_COUNT", "1");
  vi.stubEnv("GIT_CONFIG_KEY_0", "core.bare");
  vi.stubEnv("GIT_CONFIG_VALUE_0", "true");
  for (const kind of ["path", "text"] as const) {
    const query = kind === "path" ? ".txt" : "字面";
    const result = await searchSparseCheckout(cwd, { kind, query, path: literal, limit: 1 });
    expect(result.matches).toEqual([{ path: literal + "/示例.txt", state: "sparse" }]);
    expect(result.truncated).toBe(false);
    const all = await searchSparseCheckout(cwd, { kind, query });
    expect(all.matches).toHaveLength(10);
    expect(all.matches.map(entry => entry.path)).not.toContain("outside.txt");
    expect((await searchSparseCheckout(cwd, { kind, query, path: "does-not-exist" })).matches).toEqual([]);
  }
});

it("does not inspect a junction target for the local state", async context => {
  const cwd = fixture();
  const target = join(repo, "elsewhere");
  mkdirSync(target);
  writeFileSync(join(target, "sample.txt"), "sensitive contents");
  try { symlinkSync(target, join(cwd, "redirect"), "junction"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") return context.skip("此环境不允许创建测试 junction");
    throw error;
  }
  const hits = await searchSparseCheckout(cwd, { kind: "text", query: "字面" });
  expect(hits.matches).toContainEqual({ path: "redirect/sample.txt", state: "unverified" });
  expect((await searchSparseCheckout(cwd, { kind: "text", query: "sensitive contents" })).matches).toEqual([]);
});

it("does not invoke project filters or expand large working copies to compare local state", async () => {
  const cwd = fixture();
  writeFileSync(join(cwd, "01-present.txt"), "x".repeat(512 * 1024 + 1));
  writeFileSync(join(cwd, ".gitattributes"), "*.txt filter=probe diff=probe\n");
  git("config", "filter.probe.clean", "echo ran >ran-filter; cat");
  git("config", "diff.probe.textconv", "echo ran >ran-filter; cat");
  const hits = await searchSparseCheckout(cwd, { kind: "text", query: "字面" });
  expect(hits.matches).toContainEqual({ path: "01-present.txt", state: "unverified" });
  expect(existsSync(join(repo, "ran-filter")) || existsSync(join(cwd, "ran-filter"))).toBe(false);
});

it("limits both path and text hits in a large commit without checking out its files", async () => {
  const cwd = fixture();
  // A temporary Git tree with thousands of names sharing one object keeps the test independent of disk speed.
  const blob = git("rev-parse", "HEAD:" + root + "/01-present.txt");
  const entries = Array.from({ length: 5000 }, (_, i) => `100644 blob ${blob}\tmatch-${String(i).padStart(4, "0")}.txt\n`).join("");
  const tree = execFileSync("git", ["mktree"], { cwd: repo, windowsHide: true, input: entries, encoding: "utf8" }).trim();
  git("read-tree", "--prefix=" + root + "/many/", tree);
  git("commit", "-qm", "many paths");
  for (const kind of ["path", "text"] as const) {
    const result = await searchSparseCheckout(cwd, { kind, query: kind === "path" ? "match-" : "字面", path: "many", limit: 3 });
    expect(result.truncated).toBe(true);
    expect(result.matches.map(item => item.path)).toEqual(["many/match-0000.txt", "many/match-0001.txt", "many/match-0002.txt"]);
    expect(JSON.stringify(result)).not.toContain("字面");
    expect(existsSync(join(cwd, "many"))).toBe(false);
  }
});

it("does not report a complete body search when Git matches one file but misses another local blob", async () => {
  fixture();
  const blob = git("rev-parse", "HEAD:" + root + "/01-present.txt");
  const input = `100644 blob ${blob}\ta.txt\n100644 blob ${"1".repeat(blob.length)}\tmissing.txt\n`;
  const tree = execFileSync("git", ["mktree", "--missing"], { cwd: repo, windowsHide: true, input, encoding: "utf8" }).trim();
  git("update-ref", "HEAD", git("commit-tree", tree, "-m", "partial objects"));
  await expect(searchSparseCheckout(repo, { kind: "text", query: "字面" })).rejects.toThrow("请检查本地对象");
});

it("rejects invalid inputs and cancellation without forwarding a Git diagnostic", async () => {
  const cwd = fixture();
  for (const path of ["../outside.txt", "/absolute", ".git", "dir/../file", "C:\\file", "dir/**"])
    await expect(searchSparseCheckout(cwd, { query: "test", path })).rejects.toMatchObject({ code: "bad_request" });
  for (const request of [{ query: " " }, { query: "x\ny" }, { query: "x".repeat(201) }, { query: "x", limit: 51 }, { query: "x", limit: 0 }])
    await expect(searchSparseCheckout(cwd, request)).rejects.toMatchObject({ code: "bad_request" });
  await expect(searchSparseCheckout(cwd, { query: "x" }, AbortSignal.abort())).rejects.toThrow("已取消搜索");
  await expect(searchSparseCheckout(join(cwd, "unavailable"), { query: "x" })).rejects.toThrow("无法核对本地 Git");
});
