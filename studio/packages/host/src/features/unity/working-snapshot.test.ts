import { afterEach, expect, it } from "vitest";
import { closeSync, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, truncateSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { removeTempDir } from "@amo-studio/testkit";
import { reviewGit } from "../repository/review-repository.js";
import { compatibleSnapshotHead, freezeWorkingSnapshot, isWorkingSnapshotValid, matchesWorkingSnapshot, releaseWorkingSnapshot } from "./working-snapshot.js";

let root: string;
afterEach(() => { if (root) removeTempDir(root); });
const git = (cwd: string, ...args: string[]) => reviewGit(cwd, ["-c", "user.name=AMO test", "-c", "user.email=amo@example.test", "-c", "commit.gpgsign=false", ...args]).trim();
const script = "Game/Assets/Panel.cs", old = "Game/Assets/Old.prefab", fresh = "Game/Assets/[测试] New.prefab";
function write(repo: string, path: string, value: string) {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), value);
}
function repoFixture() {
  root = mkdtempSync(join(tmpdir(), "amo-unity-snapshot-"));
  const repo = join(root, "project");
  mkdirSync(repo);
  git(repo, "init", "-qb", "main");
  git(repo, "config", "core.autocrlf", "false");
  for (const path of [script, old, script + ".meta", old + ".meta", "Game/Packages/manifest.json", "Game/ProjectSettings/ProjectVersion.txt"])
    write(repo, path, "sample");
  write(repo, ".gitattributes", "*.cs text eol=lf\n");
  write(repo, ".gitignore", "Game/Assets/Ignored*\nGame/Library/\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "baseline");
  const head = git(repo, "rev-parse", "HEAD");
  const freeze = (paths: string[], cwd = repo) =>
    freezeWorkingSnapshot({ cwd, head, paths, projectPath: join(repo, "Game"), taskId: "task", sessionId: "session" });
  return { repo, freeze, head };
}
const index = (cwd: string) => readFileSync(git(cwd, "rev-parse", "--path-format=absolute", "--git-path", "index"));

const testFile = "UnityTests/EditMode/棋盘/MergeEnergyTests.cs";
const testBody = "namespace UnityTests.EditMode { public class MergeEnergyTests { [NUnit.Framework.Test] public void VerifyMerge() {} } }";

it("only accepts forward changes to independent inputs outside the Unity project", async () => {
  const { repo, freeze, head } = repoFixture();
  write(repo, script, "changed");
  const frozen = await freeze([script]);
  const advance = (file: string) => {
    write(repo, file, "new");
    git(repo, "add", "--", file);
    git(repo, "commit", "-qm", "revision");
    return git(repo, "rev-parse", "HEAD");
  };
  const docs = advance("docs/Notes.md");
  expect(compatibleSnapshotHead(frozen, docs)).toBe(true);
  expect(compatibleSnapshotHead({ ...frozen, head: docs }, head)).toBe(false);
  expect(await matchesWorkingSnapshot(repo, frozen, docs)).toBe(true);
  expect(await matchesWorkingSnapshot(repo, frozen, head)).toBe(false);
  let prior = docs;
  for (const name of ["Game/Assets/UI.prefab", "Game/Packages/manifest.json", "Game/ProjectSettings/Settings.asset",
    "Game/Assets/README.md", "Game/Assets/New.cs", ".gitattributes", "shared/External.cs", "UnityTests/EditMode/Chosen.cs"]) {
    const next = advance(name);
    const testSource = { file: "UnityTests/EditMode/Chosen.cs", sha256: "0".repeat(64), assembly: "Chosen", projectedFile: "Game/Assets/Chosen.cs" };
    expect(compatibleSnapshotHead({ ...frozen, testSource, head: prior }, next), name).toBe(false);
    prior = next;
  }
  expect(compatibleSnapshotHead(frozen, "a".repeat(40))).toBe(false);
}, 45_000);

it("projects an external EditMode file and its isolated assembly into a nested snapshot, binding only declared inputs", async () => {
  const { repo, head } = repoFixture();
  write(repo, ".gitignore", "UnityTests/\n");
  write(repo, testFile, testBody);
  write(repo, script, "staged unrelated change");
  git(repo, "add", script);
  const before = index(repo);
  const input = { cwd: repo, projectPath: join(repo, "Game"), head, taskId: "task", sessionId: "session", paths: [],
    headOnly: true as const, testSource: { file: testFile, assemblyReferences: ["MagicWarrior.Hotfix", "LFramework.Runtime"] } };
  const s = await freezeWorkingSnapshot(input);
  const source = s.testSource!;
  expect(isWorkingSnapshotValid(repo, s)).toBe(true);
  expect(isWorkingSnapshotValid(repo, { ...s, testSource: { ...source, sha256: "0".repeat(64) } })).toBe(false);
  expect(source.sha256).toMatch(/^[0-9a-f]{64}$/);
  expect(source.projectedFile).toMatch(/^Game\/Assets\/AmoEditMode_\w+\/Tests.cs$/);
  const dir = source.projectedFile.slice(0, -"/Tests.cs".length);
  const show = (path: string) => git(repo, "show", s.commit + ":" + path);
  expect(show(source.projectedFile)).toEqual(testBody);
  expect(show(script)).toBe("sample");
  const asmdef = dir + "/" + source.assembly + ".asmdef";
  expect(JSON.parse(show(asmdef))).toEqual({ name: source.assembly, references: ["LFramework.Runtime", "MagicWarrior.Hotfix"],
    optionalUnityReferences: ["TestAssemblies"], includePlatforms: ["Editor"], autoReferenced: false });
  const ids = [dir, asmdef, source.projectedFile].map(path => /^guid: (\w{32})$/m.exec(show(path + ".meta"))?.[1]);
  expect(ids).not.toContain(undefined);
  expect(new Set(ids).size).toBe(3);
  expect(git(repo, "diff", "--name-only", head, s.commit).split("\n")).toHaveLength(5);
  expect(existsSync(join(repo, dir))).toBe(false);
  expect(index(repo)).toEqual(before);
  expect(s.changedPaths).toEqual([]);
  expect(await matchesWorkingSnapshot(repo, s)).toBe(true);
  write(repo, script, "business edit");
  expect(await matchesWorkingSnapshot(repo, s)).toBe(true);
  const mixed = await freezeWorkingSnapshot({ ...input, headOnly: undefined, paths: [script] });
  expect(git(repo, "show", mixed.commit + ":" + script)).toBe("business edit");
  expect(mixed.testSource).toEqual(source);
  expect(mixed.changedPaths).toEqual([script]);
  expect(await matchesWorkingSnapshot(repo, mixed)).toBe(true);
  write(repo, testFile, testBody + "\n// revised");
  expect(await matchesWorkingSnapshot(repo, mixed)).toBe(false);
  await expect(freezeWorkingSnapshot({ ...input, testSource: { ...input.testSource, sha256: source.sha256 } })).rejects.toThrow(/sha256/);
  expect(await releaseWorkingSnapshot(repo, s)).toBe(true);
  expect(await releaseWorkingSnapshot(repo, mixed)).toBe(true);
  expect(git(repo, "for-each-ref", "refs/amo-verify/")).toBe("");
}, 30_000);

it("requires explicit HEAD scope and never admits malformed, linked, sensitive or colliding test inputs", async () => {
  const { repo, head } = repoFixture();
  const base = { cwd: repo, projectPath: repo, head, taskId: "task", sessionId: "session", paths: [] };
  await expect(freezeWorkingSnapshot(base)).rejects.toThrow(/HEAD/);
  const input = { ...base, headOnly: true as const };
  const s = await freezeWorkingSnapshot(input);
  expect(s.tree).toBe(git(repo, "rev-parse", "HEAD^{tree}"));
  expect(await matchesWorkingSnapshot(repo, s)).toBe(true);
  expect(await releaseWorkingSnapshot(repo, s)).toBe(true);
  const freeze = (file: string) => freezeWorkingSnapshot({ ...input, testSource: { file } });
  await expect(freeze("UnityTests/EditMode/../Other.cs")).rejects.toThrow(/独立测试/);
  await expect(freeze(script)).rejects.toThrow(/独立测试/);
  write(repo, testFile, "password = \"fake_test_value\";");
  await expect(freeze(testFile)).rejects.toThrow(/敏感/);
  writeFileSync(join(repo, testFile), Buffer.from([0xff, 0xff]));
  await expect(freeze(testFile)).rejects.toThrow(/UTF-8/);
  write(repo, testFile, testBody);
  const projected = await freeze(testFile);
  await releaseWorkingSnapshot(repo, projected);
  const collision = projected.testSource!.projectedFile;
  write(repo, collision, "owned by the project");
  write(repo, collision + ".meta", "guid: " + "2".repeat(32));
  write(repo, dirname(collision) + ".meta", "guid: " + "3".repeat(32));
  await expect(freezeWorkingSnapshot({ ...base, paths: [collision], testSource: { file: testFile } })).rejects.toThrow(/冲突/);
  linkSync(join(repo, testFile), join(repo, "second.cs"));
  await expect(freeze(testFile)).rejects.toThrow(/链接/);
  expect(git(repo, "for-each-ref", "refs/amo-verify/")).toBe("");
}, 25_000);

it("freezes only the declared working copy version, includes new and deleted asset sidecars and preserves the staged index", async () => {
  const { repo, freeze, head } = repoFixture();
  write(repo, script, "staged\n");
  git(repo, "add", "--", script);
  write(repo, script, "saved\r\ncontent\r\n");
  rmSync(join(repo, old));
  rmSync(join(repo, old + ".meta"));
  write(repo, fresh, "new");
  write(repo, fresh + ".meta", "new-meta");
  write(repo, "Game/Library/NotAnInput.dll", "ignored");
  write(repo, "Game/Logs/untracked.log", "never part of a snapshot");
  const before = index(repo);
  const s = await freeze([script, old, fresh], join(repo, "Game"));
  expect(index(repo)).toEqual(before);
  expect(s).toMatchObject({ ephemeral: true, source: "working-tree-snapshot", directory: "Game", taskId: "task", sessionId: "session", head });
  expect(s.changedPaths).toEqual([script, fresh, fresh + ".meta", old, old + ".meta"].sort());
  expect(git(repo, "rev-parse", "HEAD")).toBe(head);
  expect(git(repo, "branch", "--show-current")).toBe("main");
  expect(git(repo, "show", ":" + script)).toBe("staged");
  expect(git(repo, "show", s.commit + ":" + script)).toBe("saved\ncontent");
  expect(git(repo, "ls-tree", s.commit, "--", old, old + ".meta")).toBe("");
  expect(git(repo, "show", s.commit + ":" + fresh + ".meta")).toBe("new-meta");
  expect(isWorkingSnapshotValid(repo, s)).toBe(true);
  expect(isWorkingSnapshotValid(repo, { ...s, head: s.commit })).toBe(false);
  expect(isWorkingSnapshotValid(repo, { ...s, sessionId: "other" })).toBe(false);
  expect(isWorkingSnapshotValid(repo, { ...s, changedPaths: [script] })).toBe(false);
  expect(await matchesWorkingSnapshot(repo, s)).toBe(true);
  write(repo, script, "later edit");
  expect(await matchesWorkingSnapshot(repo, s)).toBe(false);
  expect(isWorkingSnapshotValid(repo, s)).toBe(true);
  expect(await releaseWorkingSnapshot(repo, s)).toBe(true);
  expect(isWorkingSnapshotValid(repo, s)).toBe(false);
  expect(await releaseWorkingSnapshot(repo, s)).toBe(true);
}, 30_000);

it("distinguishes removed sparse files from deliberately omitted assets and includes hidden edits", async () => {
  const { repo, freeze } = repoFixture();
  const sparse = join(root, "sparse");
  git(repo, "worktree", "add", "--detach", sparse, "HEAD");
  git(sparse, "sparse-checkout", "set", "--no-cone", "/" + script);
  expect(existsSync(join(sparse, old))).toBe(false);
  git(sparse, "update-index", "--assume-unchanged", script);
  write(sparse, script, "changed");
  const before = index(sparse);
  const s = await freeze([script], join(sparse, "Game"));
  expect(git(repo, "show", s.commit + ":" + script)).toBe("changed");
  expect(git(repo, "show", s.commit + ":" + old)).toBe("sample");
  expect(index(sparse)).toEqual(before);
  expect(existsSync(join(sparse, old))).toBe(false);
  write(repo, script, "changed");
  expect(await matchesWorkingSnapshot(repo, s)).toBe(false);
  write(sparse, old, "other");
  expect(await matchesWorkingSnapshot(sparse, s)).toBe(true);
  const next = await freeze([script], sparse);
  expect(next.tree).toBe(s.tree);
  expect(git(repo, "show", next.commit + ":" + old)).toBe("sample");
}, 25_000);

it("preserves HEAD for hidden unrelated changes but rejects ignored, incomplete or malformed declared paths", async () => {
  const { repo, freeze } = repoFixture();
  git(repo, "update-index", "--skip-worktree", old);
  write(repo, old, "hidden");
  write(repo, script, "new content");
  const s = await freeze([script]);
  expect(git(repo, "show", s.commit + ":" + old)).toBe("sample");
  expect(await releaseWorkingSnapshot(repo, s)).toBe(true);
  git(repo, "update-index", "--no-skip-worktree", old);
  write(repo, old, "sample");
  write(repo, "Game/Assets/Ignored.cs", "not in Git");
  await expect(freeze([script, "Game/Assets/Ignored.cs"])).rejects.toThrow(/被忽略/);
  await expect(freeze(["Game/Assets/../Secrets.cs"])).rejects.toThrow(/相对/);
  await expect(freeze([script, "Game/Tools/Data/One.xlsx", "Game/Tools/Data/Two.xlsx"])).rejects.toThrow(/One\.xlsx.*Two\.xlsx.*导出/);
  write(repo, fresh, "missing sidecar");
  await expect(freeze([script, fresh])).rejects.toThrow(/\.meta/);
  expect(git(repo, "for-each-ref", "refs/amo-verify/")).toBe("");
}, 25_000);

it("projects only declared paths onto HEAD despite unrelated staged, unstaged, deleted, new, sensitive and filtered files", async () => {
  const { repo, freeze, head } = repoFixture();
  const outsider = "Game/Assets/Extra.cs";
  write(repo, outsider, "new");
  write(repo, outsider + ".meta", "new-meta");
  write(repo, script, "mine");
  write(repo, script + ".meta", "other change to this asset's importer");
  write(repo, "Game/Packages/manifest.json", "staged");
  git(repo, "add", "--", outsider, "Game/Packages/manifest.json", script + ".meta");
  write(repo, "Game/Packages/manifest.json", "other uncommitted");
  write(repo, "Game/Assets/credentials.json", "fake credential");
  rmSync(join(repo, old));
  write(repo, ".git/info/attributes", "Game/Packages/manifest.json filter=external\n");
  const before = index(repo);
  const first = await freeze([script]);
  expect(first.changedPaths).toEqual([script]);
  expect(git(repo, "diff", "--no-renames", "--name-only", head, first.commit)).toBe(script);
  expect(git(repo, "show", first.commit + ":" + old)).toBe("sample");
  expect(git(repo, "show", first.commit + ":" + script + ".meta")).toBe("sample");
  expect(git(repo, "show", first.commit + ":Game/Packages/manifest.json")).toBe("sample");
  expect(git(repo, "ls-tree", first.commit, "--", outsider, "Game/Assets/credentials.json")).toBe("");
  write(repo, outsider, "changes after the freeze");
  expect(await matchesWorkingSnapshot(repo, first)).toBe(true);
  expect((await freeze([script])).tree).toBe(first.tree);
  const tagged = await freeze([script, script + ".meta"]);
  expect(git(repo, "show", tagged.commit + ":" + script + ".meta")).toContain("other change");
  expect(index(repo)).toEqual(before);
  expect(git(repo, "rev-parse", "HEAD")).toBe(head);
}, 30_000);

it("keeps a parent directory's tracked metadata at HEAD and includes only the necessary new sidecars", async () => {
  const { repo, freeze } = repoFixture();
  const newAsset = "Game/Assets/Folder/New.asset";
  write(repo, newAsset, "x");
  write(repo, newAsset + ".meta", "asset");
  await expect(freeze([newAsset])).rejects.toThrow(/新目录.*Folder\.meta/);
  await expect(freeze(["Game/Assets/Folder"])).rejects.toThrow(/目录/);
  write(repo, "Game/Assets/Folder.meta", "folder");
  write(repo, "Game/Assets/Folder/Other.asset", "do not include");
  const s = await freeze([newAsset]);
  expect(s.changedPaths).toEqual(["Game/Assets/Folder.meta", newAsset, newAsset + ".meta"]);
  expect(git(repo, "ls-tree", s.commit, "--", "Game/Assets/Folder/Other.asset")).toBe("");
  expect(await matchesWorkingSnapshot(repo, s)).toBe(true);
}, 20_000);

it.each(["staged", "untracked"])("reports only the missing side of a %s GUID move without pulling it or unrelated resources into the snapshot", async state => {
  const { repo } = repoFixture();
  const guid = "1234567890abcdef".repeat(2);
  write(repo, old + ".meta", "fileFormatVersion: 2\nguid: " + guid + "\n");
  git(repo, "commit", "-qam", "script and prefab");
  const head = git(repo, "rev-parse", "HEAD");
  const freeze = (paths: string[]) => freezeWorkingSnapshot({ cwd: repo, projectPath: repo, head, paths, taskId: "task", sessionId: "session" });
  rmSync(join(repo, old));
  rmSync(join(repo, old + ".meta"));
  write(repo, fresh, "moved and changed");
  write(repo, fresh + ".meta", "guid: " + guid.toUpperCase() + "\r\n");
  if (state === "staged") git(repo, "add", "--", fresh, fresh + ".meta");
  write(repo, script, "other");
  const before = index(repo);
  await expect(freeze([old])).rejects.toThrow(/相同 GUID.*Old\.prefab.*New\.prefab/);
  expect(git(repo, "for-each-ref", "refs/amo-verify/")).toBe("");
  const frozen = await freeze([old, fresh]);
  expect(frozen.changedPaths).toEqual([old, old + ".meta", fresh, fresh + ".meta"].sort());
  expect(git(repo, "show", frozen.commit + ":" + script)).toBe("sample");
  expect(index(repo)).toEqual(before);
  expect(await matchesWorkingSnapshot(repo, frozen)).toBe(true);
  expect(await releaseWorkingSnapshot(repo, frozen)).toBe(true);
}, 25_000);

it("rejects orphan sidecars and accepts an intentional deletion when a different asset was added elsewhere", async () => {
  const { repo, freeze } = repoFixture();
  write(repo, fresh + ".meta", "guid: 11111111111111111111111111111111");
  await expect(freeze([fresh + ".meta"])).rejects.toThrow(/对应的新资源/);
  rmSync(join(repo, old + ".meta"));
  await expect(freeze([old + ".meta"])).rejects.toThrow(/不能只删除/);
  rmSync(join(repo, old));
  write(repo, fresh, "other task");
  const s = await freeze([old]);
  expect(s.changedPaths).toEqual([old, old + ".meta"]);
  expect(git(repo, "ls-tree", s.commit, "--", fresh, fresh + ".meta")).toBe("");
}, 25_000);

it("drops a removed folder's metadata only if no other asset remains at HEAD in the projected folder", async () => {
  const { repo } = repoFixture();
  const folder = "Game/Assets/Legacy", one = folder + "/One.prefab", two = folder + "/Two.prefab";
  for (const path of [folder + ".meta", one, one + ".meta", two, two + ".meta"]) write(repo, path, "baseline");
  git(repo, "add", "--", folder, folder + ".meta");
  git(repo, "commit", "-qm", "legacy folder");
  const head = git(repo, "rev-parse", "HEAD");
  const freeze = (paths: string[]) => freezeWorkingSnapshot({ cwd: repo, projectPath: repo, head, paths, taskId: "task", sessionId: "session" });
  for (const path of [one, one + ".meta", two, two + ".meta", folder + ".meta"]) rmSync(join(repo, path));
  const partial = await freeze([one]);
  expect(partial.changedPaths).toEqual([one, one + ".meta"]);
  expect(git(repo, "show", partial.commit + ":" + two)).toBe("baseline");
  expect(git(repo, "show", partial.commit + ":" + folder + ".meta")).toBe("baseline");
  await expect(freeze([one, folder + ".meta"])).rejects.toThrow(/仍有文件/);
  const all = await freeze([one, two]);
  expect(all.changedPaths).toContain(folder + ".meta");
  expect(git(repo, "ls-tree", all.commit, "--", folder, folder + ".meta")).toBe("");
  expect(await matchesWorkingSnapshot(repo, all)).toBe(true);
}, 30_000);

it("does not use another task's conversion attributes or autofreeze metadata of an existing directory", async () => {
  const { repo } = repoFixture();
  write(repo, ".gitattributes", "*.cs -text\n");
  write(repo, "Game/Assets/Sub/nested.cs", "original\n");
  write(repo, "Game/Assets/Sub/nested.cs.meta", "tracked");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "defaults");
  const head = git(repo, "rev-parse", "HEAD");
  const file = "Game/Assets/Sub/nested.cs";
  write(repo, ".gitattributes", "*.cs text eol=lf\n");
  git(repo, "add", ".gitattributes");
  write(repo, "Game/Assets/Sub.meta", "belongs to a different task");
  write(repo, file, "raw\r\nsecond\r\n");
  const expected = git(repo, "hash-object", "--no-filters", file);
  const s = await freezeWorkingSnapshot({ head, cwd: repo, projectPath: repo, paths: [file], taskId: "task", sessionId: "session" });
  expect(s.changedPaths).toEqual([file]);
  expect(git(repo, "rev-parse", s.commit + ":" + file)).toBe(expected);
  write(repo, ".gitattributes", "*.cs filter=another-task\n");
  expect(await matchesWorkingSnapshot(repo, s)).toBe(true);
}, 25_000);

it("blocks link aliases, oversized and sensitive content before it can enter the object database", async () => {
  const { repo, freeze } = repoFixture();
  const credentials = "Game/Assets/credentials.json";
  write(repo, credentials, "private");
  await expect(freeze([credentials])).rejects.toThrow(/凭据/);
  rmSync(join(repo, credentials));
  write(repo, script, 'const string password = "fake-for-tests-only";\n');
  const oid = git(repo, "hash-object", script);
  await expect(freeze([script])).rejects.toThrow(/敏感/);
  expect(() => git(repo, "cat-file", "-e", oid)).toThrow();
  truncateSync(join(repo, script), 50 * 1024 * 1024 + 1);
  await expect(freeze([script])).rejects.toThrow(/50 MB/);
  write(repo, script, "uncommitted");
  linkSync(join(repo, script), join(root, "linked"));
  await expect(freeze([script])).rejects.toThrow(/链接/);
  expect(git(repo, "for-each-ref", "refs/amo-verify/")).toBe("");
}, 25_000);

it("isolates concurrent freezes and releases only exact, owned and unused refs", async () => {
  const { repo, freeze, head } = repoFixture();
  write(repo, script, "same version");
  const [one, two, other] = await Promise.all([freeze([script]), freeze([script]), freeze([script])]);
  expect(one.commit).not.toBe(two.commit);
  expect(one.tree).toBe(two.tree);
  const stale = "refs/amo-verify/" + two.snapshotId;
  git(repo, "update-ref", stale, head);
  expect(await releaseWorkingSnapshot(repo, two)).toBe(false);
  expect(git(repo, "rev-parse", stale)).toBe(head);
  expect(await releaseWorkingSnapshot(repo, one)).toBe(true);
  expect(isWorkingSnapshotValid(repo, other)).toBe(true);
  expect(await releaseWorkingSnapshot(repo, { ...other, snapshotId: "../../heads/main" })).toBe(false);
  expect(await releaseWorkingSnapshot(repo, { ...other, taskId: "different-task" })).toBe(false);
  expect(isWorkingSnapshotValid(repo, other)).toBe(true);
  expect(git(repo, "rev-parse", "HEAD")).toBe(head);
}, 30_000);

it("refuses unresolved entries even if all conflicting paths were declared", async () => {
  const { repo, freeze } = repoFixture();
  git(repo, "switch", "-qc", "other");
  write(repo, script, "branch");
  git(repo, "commit", "-qam", "other");
  git(repo, "switch", "-q", "main");
  write(repo, script, "main");
  git(repo, "commit", "-qam", "main");
  expect(() => git(repo, "merge", "other")).toThrow();
  const before = index(repo);
  await expect(freeze([script])).rejects.toThrow(/基线/);
  await expect(freezeWorkingSnapshot({ cwd: repo, projectPath: repo, head: git(repo, "rev-parse", "HEAD"), paths: [script], taskId: "task", sessionId: "session" })).rejects.toThrow(/冲突/);
  write(repo, old, "this task");
  const s = await freezeWorkingSnapshot({ cwd: repo, projectPath: repo, head: git(repo, "rev-parse", "HEAD"), paths: [old], taskId: "task", sessionId: "session" });
  expect(git(repo, "show", s.commit + ":" + script)).toBe("main");
  expect(git(repo, "show", s.commit + ":" + old)).toBe("this task");
  expect(index(repo)).toEqual(before);
}, 20_000);

it("never publishes a mixed version while the file is being edited", async () => {
  const { repo, freeze } = repoFixture();
  const file = openSync(join(repo, script), "w");
  let version = 0;
  const change = () => writeSync(file, String(++version).padStart(16, "0"), 0);
  change();
  const writer = setInterval(change, 15);
  try {
    await expect(freeze([script])).rejects.toThrow(/工作区仍在修改/);
    expect(git(repo, "for-each-ref", "refs/amo-verify/")).toBe("");
  } finally {
    clearInterval(writer);
    closeSync(file);
  }
}, 25_000);

it("refuses changed gitlinks even when the submodule folder is not populated", async () => {
  const { repo, freeze, head } = repoFixture();
  const path = "Game/Assets/Dependency";
  mkdirSync(join(repo, path));
  git(repo, "update-index", "--add", "--cacheinfo", "160000," + head + "," + path);
  await expect(freeze([path])).rejects.toThrow(/子模块/);
  expect(git(repo, "for-each-ref", "refs/amo-verify/")).toBe("");
}, 20_000);

it("protects the original index when an unverified clean/smudge conversion would change an input", async () => {
  const { repo, freeze } = repoFixture();
  write(repo, ".git/info/attributes", "*.cs filter=local\n");
  write(repo, script, "updated");
  const before = index(repo);
  await expect(freeze([script])).rejects.toThrow(/过滤器/);
  expect(index(repo)).toEqual(before);
  expect(git(repo, "for-each-ref", "refs/amo-verify/")).toBe("");
}, 20_000);
