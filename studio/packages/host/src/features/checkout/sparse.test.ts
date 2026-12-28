import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { removeTempDir } from "@amo-studio/testkit";
import { guardSparseRequest, previewSparsePaths, setSparsePaths } from "./sparse.js";
import { checkSparseFiles, sparseState, writeSparseRules } from "./sparse-state.js";

let dir: string;
afterEach(async () => { if (dir) await removeTempDir(dir); });

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=AMO test", "-c", "user.email=amo@example.test", "-c", "commit.gpgsign=false",
  "-c", "core.autocrlf=false", "-c", "core.longpaths=true", ...args], { cwd, windowsHide: true, encoding: "utf8" }).trim();
const read = (tree: string, name: string) => readFileSync(join(tree, name), "utf8");
const has = (tree: string, name: string) => existsSync(join(tree, name));
function put(root: string, name: string, data = name) {
  mkdirSync(dirname(join(root, name)), { recursive: true });
  writeFileSync(join(root, name), data);
}
function fixture(paths: string[], prepare?: (repo: string) => void) {
  dir = mkdtempSync(join(tmpdir(), "amo-sparse-"));
  const repo = join(dir, "repo"), tree = join(dir, "tree");
  mkdirSync(repo);
  git(repo, "init", "-qb", "main");
  for (const path of paths) put(repo, path, path.endsWith(".gitattributes") ? "# " + path : path);
  prepare?.(repo);
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "baseline");
  git(repo, "worktree", "add", "-q", "--detach", "--no-checkout", tree);
  return { repo, tree };
}

it("plans a pinned subproject without altering its original checkout and expands only literal paths", async () => {
  const path = "src/价 格/[id].ts";
  const { tree, repo } = fixture(["AGENTS.md", "web/.gitignore", "web/src/CLAUDE.md", "web/src/价 格/.gitattributes", "web/" + path,
    "web/src/价 格/i.ts", "web/src/价 格/[id].ts.meta", "web/src.meta", "web/root.json", "web/assets.meta", "web/assets/data", "outside"]);
  const before = git(repo, "status", "--porcelain=v1"), ref = git(repo, "rev-parse", "HEAD");
  const policy = { alwaysInclude: ["root.json"] };
  const dryRun = await previewSparsePaths(join(repo, "web"), "", [path, "assets.meta", "planned.txt"], false, policy, ref);
  expect(dryRun).toMatchObject({ files: 7, totalFiles: 7, existing: [], missing: ["planned.txt"], unknown: false });
  expect(dryRun.automatic).toEqual(["AGENTS.md", "web/.gitignore", "web/root.json", "web/src/CLAUDE.md", "web/src/价 格/.gitattributes"]);
  await setSparsePaths(tree, "web", [path, "assets.meta", "planned.txt"], false, policy, true);
  for (const file of [...dryRun.automatic, "web/assets.meta", "web/" + path]) expect(read(tree, file)).toContain(file);
  for (const file of ["web/src/价 格/i.ts", "web/src/价 格/[id].ts.meta", "web/src.meta", "web/assets/data", "outside"]) expect(has(tree, file)).toBe(false);
  expect(git(repo, "status", "--porcelain=v1")).toBe(before);
  expect(git(tree, "status", "--porcelain=v1")).toBe("");
  const again = await previewSparsePaths(tree, "web", [path, "planned.txt"], false, policy);
  expect(again).toMatchObject({ files: 0, bytes: 0, totalFiles: 7, totalBytes: dryRun.totalBytes, existing: [path], missing: ["planned.txt"] });
}, 30_000);

it("limits sidecars and recursive directory guards to their own Unity roots in a mixed repository", async () => {
  const { repo, tree } = fixture(["Game/ProjectSettings/ProjectVersion.txt", "Game/Assets.meta", "Game/Assets/Fx.meta", "Game/Assets/Fx/A.prefab",
    "Game/Assets/Fx/A.prefab.meta", "Game/Assets/Fx/B.prefab", "Game/Assets/Other/large", "Server/Assets/a", "Server/Assets/a.meta", "Server/Assets.meta"]);
  expect(() => guardSparseRequest(join(repo, "Game"), "", ["Assets"], "HEAD")).toThrow(/整个 Assets/);
  expect(() => guardSparseRequest(repo, "", ["Game"])).toThrow(/整个 Unity/);
  expect(() => guardSparseRequest(repo, "", ["Game/Assets/Fx.meta"], "HEAD", { preventWholeDirectory: ["Game/Assets/Fx"] })).toThrow(/限制整目录/);
  const path = "Game/Assets/Fx/A.prefab";
  await setSparsePaths(tree, "", [path, "Server/Assets/a"], false, {}, true);
  for (const file of ["Game/Assets.meta", "Game/Assets/Fx.meta", path, path + ".meta", "Server/Assets/a"]) expect(has(tree, file)).toBe(true);
  for (const file of ["Game/Assets/Fx/B.prefab", "Game/Assets/Other/large", "Server/Assets/a.meta", "Server/Assets.meta"]) expect(has(tree, file)).toBe(false);
  await setSparsePaths(tree, "", ["Game/Assets/Fx.meta"]);
  expect(has(tree, "Game/Assets/Fx/B.prefab")).toBe(true);
  expect(has(tree, "Game/Assets/Other/large")).toBe(false);
}, 30_000);

it("honors cumulative budgets before admission, including automatically included files and parent directory requests", async () => {
  const { tree } = fixture(["AGENTS.md", "lib/code", "data/samples/stats", "data/a", "data/b", "data-archive/example"]);
  const policy = { maxFiles: 3, preventWholeDirectory: ["data/samples"] };
  const save = vi.fn();
  await setSparsePaths(tree, "", ["lib/code"], false, policy, true, save);
  await expect(setSparsePaths(tree, "", ["Data"], false, policy, false, save)).rejects.toThrow(/限制整目录/);
  await setSparsePaths(tree, "", ["data/samples/stats"], false, policy, false, save);
  const preview = await previewSparsePaths(tree, "", ["data/a"], false, policy);
  expect(preview).toMatchObject({ totalFiles: 4, blocked: expect.stringContaining("文件数") });
  await expect(setSparsePaths(tree, "", ["data/a"], false, policy, false, save)).rejects.toThrow(/文件数/);
  await expect(setSparsePaths(tree, "", ["data/b"], false, { maxMiB: 0.000001 }, false, save)).rejects.toThrow(/大小/);
  expect(save).toHaveBeenCalledTimes(2);
  await setSparsePaths(tree, "", ["lib/code"], false, policy, false, save);
  expect(save).toHaveBeenCalledTimes(3);
  expect(has(tree, "data/a")).toBe(false);
  expect(has(tree, "data/b")).toBe(false);
  expect(has(tree, "lib/code")).toBe(true);
  expect(has(tree, "data/samples/stats")).toBe(true);
}, 30_000);

it("keeps staged, unstaged and intentionally deleted files plus an external literal addition", async () => {
  const { tree } = fixture(["task.txt", "local.txt", "deleted.txt", "extra", "next"]);
  await setSparsePaths(tree, "", ["task.txt", "deleted.txt"], false, {}, true);
  git(tree, "sparse-checkout", "add", "--", "/extra");
  put(tree, "task.txt", "staged");
  git(tree, "add", "--", "task.txt");
  put(tree, "task.txt", "unstaged");
  unlinkSync(join(tree, "deleted.txt"));
  put(tree, "local.txt", "local collision");
  const before = git(tree, "status", "--porcelain=v1");
  await expect(setSparsePaths(tree, "", ["local.txt"])).rejects.toThrow(/本地/);
  await setSparsePaths(tree, "", ["next"]);
  expect(git(tree, "status", "--porcelain=v1")).toBe(before);
  expect(git(tree, "show", ":task.txt")).toBe("staged");
  expect(read(tree, "task.txt")).toBe("unstaged");
  expect(read(tree, "local.txt")).toBe("local collision");
  expect(has(tree, "deleted.txt")).toBe(false);
  expect(has(tree, "extra")).toBe(true);
  expect(has(tree, "next")).toBe(true);
}, 30_000);

it("never treats an interrupted materialization as an intentional deletion and accepts a repaired checkout", async () => {
  const { tree } = fixture(["a", "b"]);
  await setSparsePaths(tree, "", ["a"], false, {}, true);
  const state = await sparseState(tree, undefined, true);
  // Simulate a process exit between Git accepting the new rules and the Host verifying the materialized files.
  await writeSparseRules(state, new Set(["a", "b"]));
  unlinkSync(join(tree, "b"));
  await expect(setSparsePaths(tree, "", ["b"])).rejects.toThrow(/上次检出未完成/);
  expect(existsSync(state.pending)).toBe(true);
  put(tree, "b");
  await setSparsePaths(tree, "", ["b"]);
  expect(existsSync(state.pending)).toBe(false);
  expect(git(tree, "status", "--porcelain=v1")).toBe("");
}, 30_000);

it("recovers automatically when a crash wrote the sparse rules before clearing skip-worktree or materializing disk files", async () => {
  const { tree } = fixture(["a", "b"]);
  await setSparsePaths(tree, "", ["a"], false, {}, true);
  const state = await sparseState(tree, undefined, true);
  // Simulate Git writing info/sparse-checkout and exiting before updating the index or disk for "b".
  writeFileSync(state.pending, JSON.stringify({ head: state.head, original: state.raw }));
  writeFileSync(state.rules, `${state.raw}/b\n`);
  expect(has(tree, "b")).toBe(false);
  await setSparsePaths(tree, "", ["b"]);
  expect(existsSync(state.pending)).toBe(false);
  expect(read(tree, "b")).toBe("b");
  expect(git(tree, "status", "--porcelain=v1")).toBe("");
}, 30_000);

it("retains the recovery marker for a truncated file, same-length corruption or a changed index without discarding older edits", async () => {
  const { tree } = fixture(["old", "removed", "new"]);
  await setSparsePaths(tree, "", ["old", "removed"], false, {}, true);
  put(tree, "old", "staged");
  git(tree, "add", "old");
  put(tree, "old", "working");
  unlinkSync(join(tree, "removed"));
  const dirty = git(tree, "status", "--porcelain=v1");
  const state = await sparseState(tree, undefined, true);
  await writeSparseRules(state, new Set(["old", "removed", "new"]));
  for (const bad of ["", "zzz"]) {
    put(tree, "new", bad);
    await expect(setSparsePaths(tree, "", ["new"])).rejects.toThrow(/核对.*new/);
    expect(has(tree, "new")).toBe(true);
    expect(read(tree, "new")).toBe(bad);
    expect(existsSync(state.pending)).toBe(true);
  }
  git(tree, "add", "new");
  put(tree, "new", "new");
  await expect(setSparsePaths(tree, "", ["new"])).rejects.toThrow(/索引.*new/);
  expect(git(tree, "show", ":new")).toBe("zzz");
  expect(existsSync(state.pending)).toBe(true);
  git(tree, "restore", "--staged", "--", "new");
  await setSparsePaths(tree, "", ["new"]);
  expect(existsSync(state.pending)).toBe(false);
  expect(git(tree, "status", "--porcelain=v1")).toBe(dirty);
  expect(git(tree, "show", ":old")).toBe("staged");
  expect(read(tree, "old")).toBe("working");
  expect(has(tree, "removed")).toBe(false);
}, 30_000);

it("checks newly written bytes before acknowledging a first checkout", async () => {
  const { tree } = fixture(["new"]);
  const state = await sparseState(tree, undefined, true, true), rules = new Set(["new"]);
  const entries = new Map([["new", { mode: "100644", oid: git(tree, "rev-parse", "HEAD:new"), bytes: 3 }]]);
  const before = await checkSparseFiles(state, rules, entries);
  await writeSparseRules(state, rules);
  put(tree, "new", "zzz");
  await expect(checkSparseFiles(state, rules, entries, before)).rejects.toThrow(/核对.*new/);
  expect(existsSync(state.pending)).toBe(true);
  expect(read(tree, "new")).toBe("zzz");
}, 30_000);

it("does not clear the journal when the index is replaced between verification and acknowledgment", async () => {
  const { tree } = fixture(["old", "new"]);
  await setSparsePaths(tree, "", ["old"], false, {}, true);
  const state = await sparseState(tree, undefined, true), rules = new Set(["old", "new"]);
  const entries = new Map([["new", { mode: "100644", oid: git(tree, "rev-parse", "HEAD:new"), bytes: 3 }]]);
  const before = await checkSparseFiles(state, rules, entries);
  const finish = await writeSparseRules(state, rules);
  await checkSparseFiles(state, rules, entries, before);
  put(tree, "new", "concurrently staged");
  git(tree, "add", "new");
  await expect(finish!()).rejects.toThrow(/索引/);
  expect(existsSync(state.pending)).toBe(true);
  expect(git(tree, "show", ":new")).toBe("concurrently staged");
}, 30_000);

it("checks CRLF conversion across buffer boundaries but does not normalize changes to binary or LF-only files", async () => {
  const lf = "x".repeat(65_535) + "\n换行\n";
  const { tree } = fixture(["old"], repo => {
    git(repo, "config", "core.autocrlf", "false");
    put(repo, ".gitattributes", "*.txt text eol=crlf\n*.bin -text\n*.lf text eol=lf\n");
    put(repo, "note.txt", lf);
    put(repo, "plain.bin", "line\n");
    put(repo, "source.lf", "line\n");
    put(repo, "empty", "");
  });
  await setSparsePaths(tree, "", ["old", "note.txt", "empty"], false, {}, true);
  expect(read(tree, "note.txt")).toBe(lf.replaceAll("\n", "\r\n"));
  expect(read(tree, "empty")).toBe("");
  const state = await sparseState(tree, undefined, true);
  await writeSparseRules(state, new Set([...state.oldRules, "plain.bin", "source.lf"]));
  for (const name of ["plain.bin", "source.lf"]) {
    put(tree, name, "line\r\n");
    await expect(setSparsePaths(tree, "", [name])).rejects.toThrow(/核对/);
    expect(existsSync(state.pending)).toBe(true);
    put(tree, name, "line\n");
  }
  await setSparsePaths(tree, "", ["plain.bin", "source.lf"]);
  expect(existsSync(state.pending)).toBe(false);
}, 30_000);

it("verifies mixed-EOL blobs expanded to CRLF and CRLF blobs normalized to LF while still rejecting edits", async () => {
  const mixed = "first\r\nsecond\nthird\n";
  const crlf = "alpha\r\nbeta\r\n";
  const { tree } = fixture(["old"], repo => {
    git(repo, "config", "core.autocrlf", "false");
    put(repo, ".gitattributes", "*.txt text eol=crlf\n*.sh text eol=lf\n");
    put(repo, "mixed.txt", mixed);
    put(repo, "script.sh", crlf);
  });
  await setSparsePaths(tree, "", ["old", "mixed.txt", "script.sh"], false, {}, true);
  expect(read(tree, "mixed.txt")).toBe("first\r\nsecond\r\nthird\r\n");
  expect(read(tree, "script.sh")).toBe("alpha\nbeta\n");
  // Tampering with either converted file must still fail verification.
  const state = await sparseState(tree, undefined, true);
  writeFileSync(state.pending, JSON.stringify({ head: state.head, original: "/old\n" }));
  put(tree, "mixed.txt", "first\r\nsecond\r\ntampr\r\n");
  await expect(setSparsePaths(tree, "", ["mixed.txt"])).rejects.toThrow(/核对.*mixed.txt/);
  put(tree, "mixed.txt", "first\r\nsecond\r\nthird\r\n");
  put(tree, "script.sh", "alpha\ntampr\n");
  await expect(setSparsePaths(tree, "", ["script.sh"])).rejects.toThrow(/核对.*script.sh/);
  put(tree, "script.sh", "alpha\nbeta\n");
  await setSparsePaths(tree, "", ["mixed.txt", "script.sh"]);
  expect(existsSync(state.pending)).toBe(false);
}, 30_000);

it("verifies raw pointers and hydrated LFS payloads without invoking an external filter for validation", async () => {
  const payload = "payload".repeat(16_384);
  const digest = createHash("sha256").update(payload).digest("hex");
  const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${digest}\nsize ${payload.length}\n`;
  const { tree } = fixture(["old"], repo => {
    // Emulate unavailable optional LFS tooling. The worktree contains a pointer until a separate hydration.
    for (const name of ["process", "clean", "smudge"]) git(repo, "config", "filter.lfs." + name, "");
    git(repo, "config", "filter.lfs.required", "false");
    put(repo, ".gitattributes", "*.bin filter=lfs -text\n");
    put(repo, "pointer.bin", pointer);
    put(repo, "asset.bin", pointer);
    put(repo, "unrelated", pointer);
  });
  await setSparsePaths(tree, "", ["old", "pointer.bin"], false, {}, true);
  expect(read(tree, "pointer.bin")).toBe(pointer);
  const state = await sparseState(tree, undefined, true);
  await writeSparseRules(state, new Set([...state.oldRules, "asset.bin", "unrelated"]));
  put(tree, "asset.bin", "x".repeat(payload.length));
  await expect(setSparsePaths(tree, "", ["asset.bin"])).rejects.toThrow(/核对.*asset.bin/);
  put(tree, "asset.bin", payload);
  put(tree, "unrelated", payload);
  await expect(setSparsePaths(tree, "", ["asset.bin"])).rejects.toThrow(/核对.*unrelated/);
  put(tree, "unrelated", pointer);
  await setSparsePaths(tree, "", ["asset.bin", "unrelated"]);
  expect(existsSync(state.pending)).toBe(false);
  expect(read(tree, "asset.bin")).toBe(payload);
}, 30_000);

it("recovers the old journal format even if Git had not yet changed the old rules", async () => {
  const { tree } = fixture(["a", "b"]);
  await setSparsePaths(tree, "", ["a"], false, {}, true);
  const state = await sparseState(tree, undefined, true);
  writeFileSync(state.pending, JSON.stringify({ head: state.head, original: state.raw }));
  put(tree, "b", "concurrent");
  await expect(setSparsePaths(tree, "", ["b"])).rejects.toThrow(/已有本地/);
  expect(read(tree, "b")).toBe("concurrent");
  expect(existsSync(state.pending)).toBe(true);
  unlinkSync(join(tree, "b"));
  await setSparsePaths(tree, "", ["b"]);
  expect(read(tree, "b")).toBe("b");
  expect(existsSync(state.pending)).toBe(false);
}, 30_000);

it("rejects path escapes, on-disk redirects, case collisions and non-literal external rules", async () => {
  const { repo, tree } = fixture(["lib/A", "other"]);
  await expect(setSparsePaths(repo, "", ["lib"], false, {}, true)).rejects.toThrow(/独立 Git 工作树/);
  for (const path of ["/other", "..", ".git/config", "C:/other", "lib/../../other"]) {
    expect(() => guardSparseRequest(repo, "", [path])).toThrow();
  }
  await setSparsePaths(tree, "", [], false, {}, true);
  await expect(setSparsePaths(tree, "", ["LIB"])).rejects.toThrow(/大小写/);
  await expect(setSparsePaths(tree, "", ["lib/A/new"])).rejects.toThrow(/经过仓库中的文件/);
  symlinkSync(repo, join(tree, "redirect"), process.platform === "win32" ? "junction" : "dir");
  await expect(setSparsePaths(tree, "", ["redirect/other"])).rejects.toThrow(/链接/);
  await expect(setSparsePaths(tree, "", ["redirect"])).rejects.toThrow(/链接/);
  expect(has(tree, "lib/A")).toBe(false);
  git(tree, "sparse-checkout", "set", "--no-cone", "--", "/lib/*");
  await expect(setSparsePaths(tree, "", ["other"])).rejects.toThrow(/外部规则/);
  expect(has(tree, "other")).toBe(false);
}, 30_000);

it("applies long paths without changing the user's Git configuration or hydrating unrelated files", async () => {
  const file = "src/" + "long-folder/".repeat(23) + "deep.ts";
  const { repo, tree } = fixture(["a.txt", file, "ignored/other"]);
  git(repo, "config", "core.longpaths", "false");
  await setSparsePaths(tree, "", ["a.txt"], false, {}, true);
  await setSparsePaths(tree, "", [file]);
  expect(read(tree, file)).toBe(file);
  expect(has(tree, "ignored/other")).toBe(false);
  expect(git(repo, "config", "--local", "--get", "core.longpaths")).toBe("false");
  expect(git(tree, "status", "--porcelain=v1")).toBe("");
}, 30_000);

it("reports LFS and gitlink expansion as unknown in a pinned preview without loading external content", async () => {
  const { repo } = fixture(["big.bin", "small.txt"]);
  const baseline = git(repo, "rev-parse", "HEAD");
  put(repo, ".gitattributes", "*.bin filter=lfs\n");
  git(repo, "add", "--", ".gitattributes");
  git(repo, "update-index", "--add", "--cacheinfo", "160000", baseline, "submodule");
  git(repo, "commit", "-qm", "mark large inputs");
  const candidate = git(repo, "rev-parse", "HEAD");
  expect(await previewSparsePaths(repo, "", ["big.bin"], false, {}, baseline)).toMatchObject({ totalFiles: 1, unknown: false });
  expect(await previewSparsePaths(repo, "", ["big.bin"], false, {}, candidate)).toMatchObject({ totalFiles: 2, unknown: true });
  expect(await previewSparsePaths(repo, "", ["submodule"], false, {}, candidate)).toMatchObject({ totalFiles: 2, unknown: true });
  await expect(previewSparsePaths(repo, "", ["submodule/new"], false, {}, candidate)).rejects.toThrow(/子模块/);
  expect(has(repo, "submodule")).toBe(false);
}, 30_000);

it("blocks unhydrated Git objects without fetching them or touching the original worktree", async () => {
  const { repo } = fixture(["local"]);
  const parent = git(repo, "rev-parse", "HEAD");
  const missing = "a".repeat(parent.length);
  git(repo, "update-index", "--add", "--cacheinfo", "100644", missing, "not-local");
  const tree = git(repo, "write-tree", "--missing-ok");
  const commit = git(repo, "commit-tree", tree, "-p", parent, "-m", "absent blob");
  const preview = await previewSparsePaths(repo, "", ["not-local"], false, {}, commit);
  expect(preview).toMatchObject({ blocked: expect.stringContaining("缺少 Git 对象"), unknown: true });
  expect(git(repo, "rev-parse", "HEAD")).toBe(parent);
  expect(has(repo, "not-local")).toBe(false);
}, 30_000);

it("keeps the approved scope when the caller withdraws before mutation", async () => {
  const { tree } = fixture(["a", "b"]);
  await setSparsePaths(tree, "", ["a"], false, {}, true);
  await expect(setSparsePaths(tree, "", ["b"], false, {}, false, () => { throw new Error("owner changed"); })).rejects.toThrow(/owner changed/);
  expect(await sparseState(tree)).toMatchObject({ marker: null, oldRules: ["a"] });
  expect(has(tree, "b")).toBe(false);
}, 30_000);

it("keeps a 100,001-file monorepo sparse and stops counting as soon as the cumulative limit is exceeded", async () => {
  // Reuse one Git subtree so the fixture needs only a few objects and never writes 100,000 files.
  const { repo } = fixture(["AGENTS.md"]);
  const makeTree = (input: string) => execFileSync("git", ["mktree"], { cwd: repo, input, encoding: "utf8", windowsHide: true }).trim();
  const blob = git(repo, "rev-parse", "HEAD:AGENTS.md");
  const folder = makeTree(Array.from({ length: 100 }, (_, i) => `100644 blob ${blob}\tf${i}.ts\n`).join(""));
  const packages = makeTree(Array.from({ length: 1000 }, (_, i) => `040000 tree ${folder}\tpkg${i}\n`).join(""));
  const ref = makeTree(`100644 blob ${blob}\tAGENTS.md\n040000 tree ${packages}\tpackages\n`);
  const commit = git(repo, "commit-tree", ref, "-m", "large project");
  const target = join(dir, "large");
  git(repo, "worktree", "add", "-q", "--detach", "--no-checkout", target, commit);
  const policy = { maxFiles: 150 };
  await setSparsePaths(target, "", ["packages/pkg987/f1.ts"], false, policy, true);
  expect(readdirSync(join(target, "packages"))).toEqual(["pkg987"]);
  expect(readdirSync(join(target, "packages/pkg987"))).toEqual(["f1.ts"]);
  expect(await previewSparsePaths(target, "", ["packages/pkg999"], false, policy)).toMatchObject({ files: 100, totalFiles: 102 });
  await setSparsePaths(target, "", ["packages/pkg999"], false, policy);
  expect(readdirSync(join(target, "packages/pkg999"))).toHaveLength(100);
  expect(await previewSparsePaths(target, "", ["packages/pkg998"], false, policy)).toMatchObject({ totalFiles: 151, blocked: expect.stringContaining("150") });
  await expect(setSparsePaths(target, "", ["packages/pkg998"], false, policy)).rejects.toThrow(/上限/);
  expect(readdirSync(join(target, "packages")).sort()).toEqual(["pkg987", "pkg999"]);
}, 30_000);
