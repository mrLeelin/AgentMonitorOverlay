import { appendFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { independentChanges, resolveUnityLayout } from "../unityproject/unity-layout.js";
import { unitySnapshotInputs } from "../unity/project.js";
import { testTreeSnapshot } from "../checkout/snapshot.js";
import { unityEditorPresent } from "../checkout/occupancy.js";
import { reviewBranch, reviewGit, reviewRef } from "../repository/review-repository.js";
import { fixturePaths, integrateReview, isFixtureFile, localReviewEdits, prepareReviewCommit, pushReview, switchReview, integrationCommit } from "./plane-original-review-git.js";

const testTreeVersion = (cwd: string) => testTreeSnapshot(cwd, unitySnapshotInputs)?.version;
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

it("pins untracked, ignored test inputs, working files and staged changes at the same HEAD", () => {
  const { repo, git, write, baseCommit } = fixture();
  for (const name of ["Assets", "Packages", "ProjectSettings"]) mkdirSync(join(repo, name));
  write("Packages/manifest.json", "{}");
  write("ProjectSettings/ProjectVersion.txt", "m_EditorVersion: fixture");
  write(".gitignore", "Assets/Local.cs\n");
  const versions = [testTreeVersion(repo)];
  write("Assets/Local.cs", "fixture v1");
  versions.push(testTreeVersion(repo));
  write("Assets/Local.cs", "fixture v2");
  versions.push(testTreeVersion(repo));
  write("Assets/Other.cs", "new fixture");
  versions.push(testTreeVersion(repo));
  write("release.md", "new source");
  versions.push(testTreeVersion(repo));
  git("add", "--", "release.md");
  versions.push(testTreeVersion(repo));
  expect(versions.every(v => v?.startsWith(baseCommit + "/"))).toBe(true);
  expect(new Set(versions).size).toBe(versions.length);
  expect(testTreeVersion(repo)).toBe(versions.at(-1));
}, 30_000); // Seven complete Git snapshots, including ignored files, can exceed five seconds on Windows.

it.each([false, true])("publishes on top of newer origin only with identical delivery blobs (overlap=%s)", async (overlap) => {
  const { repo, git, baseCommit, candidate, record } = fixture();
  const landing = await candidate(baseCommit);
  const origin = join(repo, ".git", "origin.git");
  git("init", "-q", "--bare", origin);
  git("remote", "add", "origin", origin);
  const teammate = record(overlap ? "release.md" : "other.md", "Teammate\n");
  git("push", "-q", "origin", "dev");
  const publish = () => pushReview(repo, "dev", baseCommit, landing, () => {});
  if (overlap) {
    await expect(publish()).rejects.toThrow("冲突");
    expect(reviewRef(origin, "refs/heads/dev")).toBe(teammate);
    return;
  }
  const tip = await publish();
  expect(reviewRef(origin, "refs/heads/dev")).toBe(tip);
  expect(git("show", "-s", "--format=%P", tip)).toBe(teammate + " " + landing);
  expect(git("show", tip + ":other.md")).toBe("Teammate");
  expect(git("show", tip + ":release.md")).toBe("Worker result");
  await expect(pushReview(repo, "dev", baseCommit, landing, () => {}, tip)).resolves.toBe(tip);
  await expect(pushReview(repo, "dev", baseCommit, landing, () => {}, landing)).rejects.toThrow("手动合并");
  await publish();
  expect(reviewRef(origin, "refs/heads/dev")).toBe(tip);
}, 20000);

it("does not publish unrelated local commits or create missing remote branches", async () => {
  const { repo, git, baseCommit, record, candidate } = fixture();
  const origin = join(repo, ".git", "origin.git");
  git("init", "-q", "--bare", origin);
  git("remote", "add", "origin", origin);
  git("push", "-q", "origin", "dev");
  const target = record("unrelated.txt", "Local only");
  const landing = await candidate(target);
  await expect(pushReview(repo, "dev", target, landing, () => {})).rejects.toThrow("基线");
  await expect(pushReview(repo, "missing", target, landing, () => {})).rejects.toThrow("推送");
  expect(reviewRef(origin, "refs/heads/dev")).toBe(baseCommit);
  expect(reviewRef(origin, "refs/heads/missing")).toBeNull();
}, 20000);

it("rejects ambiguous and overlapping fixture directories and ignores a candidate's attempt to suppress business changes", () => {
  const { repo, record } = fixture();
  mkdirSync(join(repo, ".amo"));
  const manifest = (paths: string[]) => record(".amo/acceptance.json", JSON.stringify({ fixturePaths: paths }));
  for (const paths of [["../outside"], ["Assets/../Core"], ["Assets/QA", "assets/qa/sub"], ["Assets/*"], ["C:/project"]]) {
    const target = manifest(paths);
    expect(() => fixturePaths(repo, target)).toThrow(/fixturePaths/);
  }
  const base = manifest(["Assets/ReviewOnly"]);
  mkdirSync(join(repo, "Assets/Production"), { recursive: true });
  manifest(["Assets/Production"]);
  const changed = record("Assets/Production/View.cs", "production");
  expect(fixturePaths(repo, base)).toEqual(["Assets/ReviewOnly"]);
  expect(integrationCommit(repo, base, changed)).toBe(changed);
});

it("uses the target's fixture list, keeps unrelated Tests and detects production links to an omitted asset", async () => {
  const { repo, worker, git, record } = fixture();
  const dir = "Assets/ReviewOnly", test = dir + "/Case.cs";
  mkdirSync(join(repo, ".amo"));
  record(".gitignore", dir + "/\n");
  const baseCommit = record(".amo/acceptance.json", JSON.stringify({ fixturePaths: [dir] }));
  reviewGit(worker, ["checkout", "--detach", baseCommit]);
  mkdirSync(join(worker, dir), { recursive: true });
  mkdirSync(join(worker, "Tests"));
  const guid = "guid: 1234567890abcdef1234567890abcdef";
  writeFileSync(join(worker, test), "probe");
  writeFileSync(join(worker, test + ".meta"), guid + "\n");
  writeFileSync(join(worker, "Tests/Kept.cs"), "maintained");
  reviewGit(worker, ["add", "-f", "--", test, test + ".meta"]);
  const changedPaths = ["asset.bin", "release.md", test, test + ".meta", "Tests/Kept.cs"];
  const build = (pin: string) => prepareReviewCommit(repo, { taskId:"t", sessionId:"s", cwd:worker, baseCommit, changedPaths }, baseCommit, "refs/amo/test/" + pin, () => {});
  const candidate = await build("isolated");
  expect(git("show", candidate + ":" + test)).toBe("probe");
  const landing = integrationCommit(repo, baseCommit, candidate);
  expect(git("ls-tree", "-r", "--name-only", landing, "--", dir)).toBe("");
  expect(git("show", landing + ":Tests/Kept.cs")).toBe("maintained");
  writeFileSync(join(worker, "Assets/View.prefab"), "sprite: {" + guid + "}\n");
  changedPaths.push("Assets/View.prefab");
  const polluted = await build("linked");
  expect(() => integrationCommit(repo, baseCommit, polluted)).toThrow(/View.prefab/);
  writeFileSync(join(worker, "Assets/View.prefab"), "fixed design\n");
  writeFileSync(join(worker, "Assets/Core.asmdef"), JSON.stringify({ references: ["GUID:" + guid.slice(6)] }));
  changedPaths.push("Assets/Core.asmdef");
  const linkedAssembly = await build("assembly");
  expect(() => integrationCommit(repo, baseCommit, linkedAssembly)).toThrow(/Core.asmdef/);
  git("branch", "amo/review/scoped", candidate);
  switchReview(repo, "amo/review/scoped", baseCommit, candidate);
  const land = () => integrateReview(repo, "dev", baseCommit, landing, "amo/review/scoped", [], false, candidate);
  writeFileSync(join(repo, test), "local edit");
  expect(land).toThrow(/Case.cs/);
  expect(git("rev-parse", "dev")).toBe(baseCommit);
  writeFileSync(join(repo, test), "probe");
  land();
  expect(git("rev-parse", "HEAD")).toBe(landing);
  expect(git("ls-files", "--", dir)).toBe("");
  expect(git("show", "HEAD:Tests/Kept.cs")).toBe("maintained");
}, 30_000);

it("freezes explicitly staged ignored fixtures, then lands only business files on an idle branch without touching a dirty checkout", async () => {
  const { repo, worker, git, write, record } = fixture();
  const dir = "JellybeanUnity/Assets/MagicWarrior/Tests", test = dir + "/Probe.cs";
  record(".gitignore", dir + "/\n" + dir + ".meta\n");
  mkdirSync(join(repo, ".amo"));
  const baseCommit = record(".amo/acceptance.json", JSON.stringify({ fixturePaths: [dir] }));
  const dirs = fixturePaths(repo, baseCommit);
  reviewGit(worker, ["checkout", "--detach", baseCommit]);
  mkdirSync(join(worker, dir), { recursive: true });
  writeFileSync(join(worker, test), "probe");
  writeFileSync(join(worker, dir + ".meta"), "guid");
  writeFileSync(join(worker, dir, "unrelated.txt"), "ignored");
  reviewGit(worker, ["add", "-f", "--", test, dir + ".meta"]);
  const changedPaths = ["asset.bin", "release.md", test, dir + ".meta"];
  const candidate = await prepareReviewCommit(repo, { taskId: "t", sessionId: "s", cwd: worker, baseCommit, changedPaths }, baseCommit, "refs/amo/test/full", () => {});
  expect(git("show", candidate + ":" + test)).toBe("probe");
  expect(git("ls-tree", "-r", "--name-only", candidate, "--", dir)).toBe(test);
  git("switch", "-c", "feature");
  write("release.md", "my staged change");
  git("add", "release.md");
  write("release.md", "my unstaged change");
  mkdirSync(join(repo, dir), { recursive: true });
  write(test, "local test");
  const before = git("status", "--porcelain");
  const landing = integrationCommit(repo, baseCommit, candidate);
  expect(git("rev-parse", landing + "^")).toBe(baseCommit);
  expect(git("ls-tree", "-r", "--name-only", landing, "--", dir, dir + ".meta")).toBe("");
  expect(git("show", landing + ":release.md")).toBe("Worker result");
  expect(isFixtureFile(dir + "Extra/real.cs", dirs)).toBe(false);
  expect(isFixtureFile("Assets/Other/Tests/real.cs", dirs)).toBe(false);
  const deliver = () => integrateReview(repo, "dev", baseCommit, landing, undefined, changedPaths.filter((file) => !isFixtureFile(file, dirs)), true);
  git("worktree", "add", join(repo, ".git", "busy"), "dev");
  expect(deliver).toThrow("另一个工作树");
  git("worktree", "remove", join(repo, ".git", "busy"));
  deliver();
  expect(deliver).toThrow("分支已变化");
  expect(git("rev-parse", "dev")).toBe(landing);
  expect(reviewBranch(repo)).toBe("refs/heads/feature");
  expect(reviewRef(repo)).toBe(baseCommit);
  expect(git("status", "--porcelain")).toBe(before);
  expect(git("show", ":release.md")).toBe("my staged change");
  expect(readFileSync(join(repo, "release.md"), "utf8")).toBe("my unstaged change");
  expect(readFileSync(join(repo, test), "utf8")).toBe("local test");
}, 30_000);

it("keeps tracked fixtures at their target version, including when the delivery removes them", () => {
  const { repo, git, record } = fixture();
  const dir = "JellybeanUnity/Assets/MagicWarrior/Tests", file = dir + "/Probe.cs";
  mkdirSync(join(repo, dir), { recursive: true });
  mkdirSync(join(repo, ".amo"));
  record(".amo/acceptance.json", JSON.stringify({ fixturePaths: [dir] }));
  const target = record(file, "old");
  const onlyTests = record(file, "new");
  expect(integrationCommit(repo, target, onlyTests)).toBe(target);
  git("rm", "--", file);
  const candidate = record("release.md", "new");
  const business = integrationCommit(repo, target, candidate);
  expect(git("show", business + ":" + file)).toBe("old");
  expect(git("diff", "--name-only", target, business)).toBe("release.md");
}, 30_000);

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

it("includes ignored fixtures in a nested project and protects its live editor", () => {
  const { repo, write } = fixture();
  const project = "Client";
  for (const name of ["Assets", "Packages", "ProjectSettings", "Temp"]) mkdirSync(join(repo, project, name), { recursive: true });
  write(project + "/Packages/manifest.json", "{}");
  write(project + "/ProjectSettings/ProjectVersion.txt", "m_EditorVersion: fixture");
  write(".gitignore", "Client/Assets/OnlyLocal.cs\nClient/Temp/\n");
  write("Client/Assets/OnlyLocal.cs", "version one");
  const before = testTreeVersion(repo);
  expect(before).toBeTruthy();
  write("Client/Assets/OnlyLocal.cs", "version two");
  const after = testTreeVersion(repo);
  expect(after).toBeTruthy();
  expect(before).not.toBe(after);
  expect(unityEditorPresent(repo, true)).toBe(false);
  write("Client/Temp/UnityLockfile", "");
  expect(unityEditorPresent(repo, true)).toBe(true);
  expect(testTreeVersion(repo)).toBe(after);
});

it("requires a scoped policy for a shared candidate, never for an ordinary unconfigured repository", () => {
  const { repo, baseCommit, git, record, write } = fixture();
  expect(fixturePaths(repo, baseCommit)).toEqual([]);
  for (const name of ["Assets", "Packages", "ProjectSettings"]) mkdirSync(join(repo, "Client", name), { recursive: true });
  write("Client/Assets/Icon.asset", "asset");
  write("Client/ProjectSettings/ProjectVersion.txt", "version");
  git("add", "--", "Client");
  const base = record("Client/Packages/manifest.json", "{}");
  expect(resolveUnityLayout(repo, base)?.directory).toBe("Client");
  expect(() => fixturePaths(repo, base, "Client")).toThrow(/fixturePaths/);
  expect(independentChanges(repo, base, ["Server/service.ts"])).toBe(true);
  expect(independentChanges(repo, base, ["Server/service.ts", "Client/Assets/Icon.asset"])).toBe(false);
  expect(independentChanges(repo, base, ["root.json"])).toBe(false);
  const external = record("Client/Packages/manifest.json", JSON.stringify({ dependencies: { local: "file:../../Server" } }));
  expect(independentChanges(repo, base, ["Server/service.ts"], external)).toBe(false);
  const legacy = record(".gitignore", "Client/Assets/Game/Tests/\n");
  expect(fixturePaths(repo, legacy, "Client")).toEqual(["Client/Assets/Game/Tests"]);
  expect(fixturePaths(repo, legacy)).toEqual([]);
  mkdirSync(join(repo, ".amo"));
  const scoped = record(".amo/acceptance.json", JSON.stringify({ fixturePaths: ["Server/Acceptance", "Client/QA"] }));
  expect(fixturePaths(repo, scoped, "Client")).toEqual(["Client/QA"]);
  expect(fixturePaths(join(repo, "Client"), scoped)).toEqual(["Client/QA"]);
  expect(() => fixturePaths(repo, scoped, "Other")).toThrow(/fixturePaths/);
});

it("refuses a forced ignored input outside the target policy before freezing", async () => {
  const { repo, worker, record, git } = fixture();
  const baseCommit = record(".gitignore", "fixture.dat\n");
  reviewGit(worker, ["checkout", "--detach", baseCommit]);
  writeFileSync(join(worker, "fixture.dat"), "not for delivery");
  reviewGit(worker, ["add", "-f", "--", "fixture.dat"]);
  const evidence = { taskId: "a", sessionId: "b", cwd: worker, baseCommit, changedPaths: ["asset.bin", "release.md", "fixture.dat"] };
  await expect(prepareReviewCommit(repo, evidence, baseCommit, "refs/amo/test/ignored", () => {})).rejects.toThrow(/fixturePaths.*fixture.dat/);
  expect(git("rev-parse", "HEAD")).toBe(baseCommit);
  expect(reviewRef(repo, "refs/amo/test/ignored")).toBeNull();
});

it("checks non-engine imports and keeps unrelated maintained tests", () => {
  const { repo, record, git } = fixture();
  for (const name of [".amo", "test-data", "src", "tests"]) mkdirSync(join(repo, name));
  const base = record(".amo/acceptance.json", JSON.stringify({ fixturePaths: ["test-data"] }));
  record("test-data/input.ts", "export const value = 123;");
  record("tests/real.ts", "export const test = true;");
  const polluted = record("src/load.ts", "import {value} from '../test-data/input';");
  expect(() => integrationCommit(repo, base, polluted)).toThrow(/src\/load.ts/);
  const fixed = record("src/load.ts", "export const load = () => {};");
  const landed = integrationCommit(repo, base, fixed);
  expect(git("ls-tree", "-r", "--name-only", landed, "--", "tests", "test-data", "src")).toBe("src/load.ts\ntests/real.ts");
});
