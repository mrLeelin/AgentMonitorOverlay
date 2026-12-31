import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { removeTempDir } from "@amo-studio/testkit";
import { reviewGit } from "../repository/review-repository.js";
import { checkLiveTree, incompatibleProjection, inspectEditorOutput, liveChanges, repinLiveTree, syncLiveTree } from "./live-checkout.js";
import { legacyFolderMeta } from "./legacy-fixture-output.js";
import type { UnityReviewRun } from "./shared-review.js";
import { editModeLayout, editModeProjection } from "./external-editmode.js";
import { isolateInterruptedLibrary } from "./library-recovery.js";
import { archiveTeamOutput } from "./team-output.js";

it("warms an older failed team checkout only with its exact import receipt, then archives the meta on handoff", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amo-legacy-output-"));
  const repo = join(dir, "source"), tree = join(dir, "checkout"), cwd = join(tree, "Client");
  const evidence = join(dir, "evidence"), recovery = join(dir, "recovery");
  const git = (...args: string[]) => reviewGit(repo, ["-c", "user.name=Test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false", ...args]).trim();
  const path = "Assets/QA/Tests", folder = "Client/" + path, name = folder + ".meta", source = folder + "/Probe.cs";
  const file = join(tree, name), guid = "a".repeat(32);
  const contents = "fileFormatVersion: 2\nguid: " + guid + "\nfolderAsset: yes\nDefaultImporter:\n  externalObjects: {}\n  userData: \n  assetBundleName: \n  assetBundleVariant: \n";
  try {
    mkdirSync(join(repo, folder), { recursive: true });
    mkdirSync(evidence);
    git("init", "-q");
    writeFileSync(join(repo, ".gitignore"), folder + "/\n" + name + "\n");
    git("add", ".gitignore");
    git("commit", "-qm", "approved target");
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(repo, source), "class Probe {}");
    git("add", "-f", source);
    git("commit", "-qm", "old candidate");
    const commit = git("rev-parse", "HEAD");
    git("worktree", "add", "--detach", tree, commit);
    const started = Date.now() - 1000;
    writeFileSync(file, contents);
    const row: UnityReviewRun = { id: "previous", state: "failed", item: "test", jobId: "job", taskId: "task", key: "key",
      path: repo, project: cwd, resultId: "result", editor: "Unity.exe", seconds: 20, automated: true, requestSource: "team",
      method: "UnityTests.PlayMode.Test.Probe.Open", base, commit, unityTestSource: source, unityDirectory: "Client", started,
      finishedAt: Date.now() + 60_000, report: { pid: 123, released: true, nunit: "failed" } };
    const proof = (run = row) => legacyFolderMeta(tree, cwd, commit, run, evidence);
    const log = join(evidence, "editor.log");
    const line = "Start importing " + path + " using Guid(" + guid + ") (DefaultImporter) -> (artifact id: 'test')";
    writeFileSync(join(evidence, "launch.json"), JSON.stringify({ cwd, runId: row.id, commit, automated: true, method: row.method }));
    writeFileSync(join(evidence, "owner.json"), JSON.stringify({ hostRunId: row.id }));
    writeFileSync(join(evidence, "status.json"), JSON.stringify({ report: { pid: 123 } }));
    expect(await proof()).toBeUndefined();
    writeFileSync(log, line);
    expect(await proof({ ...row, id: "another" })).toBeUndefined();
    expect(await proof({ ...row, fixtureChecked: commit })).toBeUndefined();
    expect(await proof({ ...row, finishedAt: started })).toBeUndefined();
    const legacy = await proof();
    expect(legacy).toEqual({ commit, name, contents });
    const standby = () => inspectEditorOutput(tree, cwd, commit, false, legacy);
    await standby();
    await expect(checkLiveTree(tree, cwd, commit)).rejects.toThrow("Tests.meta");
    writeFileSync(file, contents.replace(guid, "b".repeat(32)));
    expect(await proof()).toBeUndefined();
    await expect(standby()).rejects.toThrow("Tests.meta");
    writeFileSync(file, contents.replace("userData: ", "userData: custom"));
    expect(await proof()).toBeUndefined();
    writeFileSync(file, contents);
    const extra = join(tree, folder, "Extra.cs");
    writeFileSync(extra, "unexpected");
    await expect(standby()).rejects.toThrow("额外改动");
    unlinkSync(extra);
    await archiveTeamOutput(tree, cwd, commit, recovery, () => {}, legacy, true);
    expect(readFileSync(file, "utf8")).toBe(contents);
    await archiveTeamOutput(tree, cwd, commit, recovery, () => {}, legacy);
    expect(existsSync(file)).toBe(false);
    expect(readFileSync(join(recovery, readdirSync(recovery)[0]!, "files", name), "utf8")).toBe(contents);
    expect(reviewGit(tree, ["rev-parse", "HEAD"]).trim()).toBe(commit);
    expect(row.report?.nunit).toBe("failed");
  } finally { removeTempDir(dir); }
}, 30_000);

it("archives recognized output only, preserves unknown ignored files, and never overwrites a concurrent write", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amo-team-output-"));
  const repo = join(dir, "repo"), tree = join(dir, "checkout"), cwd = join(tree, "Game"), archive = join(dir, "recovery");
  const git = (...args: string[]) => reviewGit(repo, ["-c", "user.name=Test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false", ...args]).trim();
  const auto = "Assets/Editor/Auto.asset", meta = auto + ".meta", tests = "Assets/QA/Tests.meta";
  const guid = (id: string) => "guid: " + id.repeat(32) + "\n";
  try {
    mkdirSync(join(repo, "Game/Assets/Editor"), { recursive: true });
    mkdirSync(join(repo, "Game/Assets/QA"));
    git("init", "-q");
    writeFileSync(join(repo, ".gitignore"), "*.csproj\nGame/Library/\nGame/" + auto + "\nGame/" + tests + "\n");
    writeFileSync(join(repo, "Game", meta), guid("1"));
    writeFileSync(join(repo, "Game/Assets/QA/Keep.txt"), "tracked");
    git("add", ".");
    git("commit", "-qm", "fixture");
    const commit = git("rev-parse", "HEAD");
    git("worktree", "add", "--detach", tree, commit);
    const recover = (guard = () => {}) => archiveTeamOutput(tree, cwd, commit, archive, guard);
    mkdirSync(join(cwd, "Library"));
    writeFileSync(join(cwd, "Library/cache"), "preserve");
    writeFileSync(join(cwd, auto), "settings");
    writeFileSync(join(cwd, meta), guid("2"));
    writeFileSync(join(cwd, tests), guid("3") + "folderAsset: yes\n");
    await expect(recover()).rejects.toThrow("Tests.meta");
    expect(readFileSync(join(cwd, auto), "utf8")).toBe("settings");
    expect(existsSync(archive)).toBe(false);
    unlinkSync(join(cwd, tests));
    await recover();
    const backup = join(archive, readdirSync(archive)[0]!);
    expect(readFileSync(join(backup, "files/Game", auto), "utf8")).toBe("settings");
    expect(readFileSync(join(backup, "files/Game", meta), "utf8")).toBe(guid("2"));
    expect(readFileSync(join(cwd, meta), "utf8").trim()).toBe(guid("1").trim());
    expect(readFileSync(join(cwd, "Library/cache"), "utf8")).toBe("preserve");
    expect(reviewGit(tree, ["status", "--porcelain"])).toBe("");
    writeFileSync(join(cwd, auto), "settings");
    writeFileSync(join(cwd, meta), guid("4"));
    await expect(recover(() => {
      if (!existsSync(join(cwd, meta))) throw new Error("simulate Host shutdown");
    })).rejects.toThrow("simulate Host shutdown");
    expect(existsSync(join(cwd, meta))).toBe(false);
    await recover();
    expect(readFileSync(join(cwd, meta), "utf8").trim()).toBe(guid("1").trim());
    expect(existsSync(join(dir, "pending-editor-output.json"))).toBe(false);
    writeFileSync(join(cwd, auto), "settings");
    writeFileSync(join(cwd, meta), guid("4"));
    let replaced = false;
    await expect(recover(() => {
      if (!replaced && !existsSync(join(cwd, meta))) {
        writeFileSync(join(cwd, meta), "concurrent");
        replaced = true;
      }
    })).rejects.toThrow();
    expect(readFileSync(join(cwd, meta), "utf8")).toBe("concurrent");
  } finally { removeTempDir(dir); }
}, 30_000);

it("uses the frozen diff for projected script counts and rejects unsupported handoffs before touching the live folder", async () => {
  const repo = mkdtempSync(join(tmpdir(), "amo-projection-diff-")), cwd = join(repo, "Game");
  const git = (...args: string[]) => reviewGit(repo, ["-c", "user.name=Test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false", ...args]).trim();
  const file = "UnityTests/EditMode/Count.cs", projection = { ...editModeLayout("", file), remove: false };
  const names = Array.from({ length: 33 }, (_, i) => "Assets/Code" + String(i).padStart(2, "0") + ".cs");
  function freeze() { git("add", "."); git("commit", "-qm", "fixture"); return git("rev-parse", "HEAD"); }
  try {
    mkdirSync(join(cwd, "Assets"), { recursive: true });
    git("init", "-q");
    for (const name of names) {
      writeFileSync(join(cwd, name), "before\n");
      writeFileSync(join(cwd, name + ".meta"), "guid: " + names.indexOf(name).toString(16).padStart(32, "a") + "\n");
    }
    const base = freeze();
    mkdirSync(join(cwd, projection.folder));
    for (const [name, bytes] of editModeProjection("", { file }, Buffer.from("class Count {}")).files) writeFileSync(join(cwd, name), bytes);
    const revisions = [];
    for (const n of [10, 32, 33]) {
      for (const name of names.slice(0, n)) writeFileSync(join(cwd, name), "after\n");
      revisions.push([n, freeze()] as const);
    }
    writeFileSync(join(cwd, "Assets/Extra.asset"), "extra");
    const unsupported = freeze();
    expect(await incompatibleProjection(repo, cwd, base, unsupported, projection)).toBe(true);
    for (const [n, commit] of revisions) {
      expect(await incompatibleProjection(repo, cwd, base, commit, projection)).toBe(n === 33);
      const remove = { ...projection, remove: true };
      expect(await liveChanges(repo, cwd, commit, base, undefined, remove)).toEqual(n === 33 ? undefined : [...names.slice(0, n), projection.projectedFile]);
    }
    expect(await incompatibleProjection(repo, cwd, base, "invalid", projection)).toBe(false);
    expect(git("rev-parse", "HEAD")).toBe(unsupported);
    expect(git("status", "--porcelain")).toBe("");
  } finally { removeTempDir(repo); }
}, 30_000);

it("moves only the declared embedded test script and rechecks its package before writing the detached tree", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amo-package-checkout-"));
  const repo = join(dir, "source"), tree = join(dir, "checkout"), cwd = join(tree, "Game");
  const git = (...args: string[]) => reviewGit(repo, ["-c", "user.name=Test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false", ...args]).trim();
  const commit = () => { git("add", "."); git("commit", "-qm", "test script"); return git("rev-parse", "HEAD"); };
  const name = "com.example.amo.tests", pkg = "Packages/" + name, test = pkg + "/Tests/PlayMode/Render.cs", file = "Game/" + test;
  const asmdef = "Game/" + pkg + "/Tests/Render.asmdef", lock = "Game/Packages/packages-lock.json";
  const manifest = "Game/" + pkg + "/package.json";
  const definition = JSON.stringify({ name: "Game.Play.Tests", optionalUnityReferences: ["TestAssemblies"] });
  const setLock = (source: string) => writeFileSync(join(tree, lock), JSON.stringify({ dependencies: {
    [name]: { version: "file:" + name, depth: 0, source, dependencies: {} } } }));
  try {
    mkdirSync(join(repo, "Game", pkg, "Tests/PlayMode"), { recursive: true });
    git("init", "-q");
    writeFileSync(join(repo, lock), '{"dependencies":{}}');
    writeFileSync(join(repo, manifest), JSON.stringify({ name, version: "1.0.0" }));
    writeFileSync(join(repo, asmdef), definition);
    writeFileSync(join(repo, asmdef + ".meta"), "guid: " + "a".repeat(32) + "\n");
    writeFileSync(join(repo, file), "class A {}");
    writeFileSync(join(repo, file + ".meta"), "guid: " + "b".repeat(32) + "\n");
    const a = commit();
    writeFileSync(join(repo, file), "class B {}");
    const b = commit();
    writeFileSync(join(repo, asmdef), JSON.stringify({ name: "Game.Play.Tests" }));
    const mixed = commit();
    git("worktree", "add", "--detach", tree, a);
    setLock("registry");
    expect(await liveChanges(tree, cwd, a, b, file)).toBeUndefined();
    setLock("embedded");
    for (const source of [undefined, test, file.toLowerCase(), file + ".meta"]) expect(await liveChanges(tree, cwd, a, b, source)).toBeUndefined();
    expect(await liveChanges(tree, cwd, a, mixed, file)).toBeUndefined();
    writeFileSync(join(tree, asmdef), JSON.stringify({ name: "Game.Runtime" }));
    expect(await liveChanges(tree, cwd, a, b, file)).toBeUndefined();
    writeFileSync(join(tree, asmdef), definition);
    expect(await liveChanges(tree, cwd, a, b, file)).toEqual([test]);
    expect(await liveChanges(tree, cwd, a, b, file.replaceAll("/", "\\"))).toEqual([test]);
    expect(await liveChanges(tree, cwd, a, b, "other/../" + file)).toBeUndefined();
    await expect(syncLiveTree(tree, cwd, a, b, [test])).rejects.toThrow(/清单/);
    expect(reviewGit(tree, ["rev-parse", "HEAD"]).trim()).toBe(a);
    await syncLiveTree(tree, cwd, a, b, [test], file);
    expect(readFileSync(join(tree, file), "utf8")).toBe("class B {}");
    await syncLiveTree(tree, cwd, b, a, [test], file);
    expect(readFileSync(join(tree, file), "utf8")).toBe("class A {}");
    expect(git("rev-parse", "HEAD")).toBe(mixed);
    expect(git("status", "--porcelain")).toBe("");
  } finally { removeTempDir(dir); }
}, 30_000);

it("moves only detached, unchanged plugin checkouts between two small asset revisions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amo-live-checkout-"));
  const repo = join(dir, "source"), tree = join(dir, "checkout");
  const git = (...args: string[]) => reviewGit(repo, ["-c", "user.name=Test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false", ...args]).trim();
  const commit = () => { git("add", "."); git("commit", "-qm", "sample"); return git("rev-parse", "HEAD"); };
  const asset = "Game/Assets/Panel.cs";
  try {
    mkdirSync(join(repo, "Game", "Assets"), { recursive: true });
    git("init", "-q");
    git("config", "core.autocrlf", "true");
    writeFileSync(join(repo, ".gitignore"), "*.csproj\nGame/Assets/Editor/Auto.asset\n");
    mkdirSync(join(repo, "Game", "Assets", "Editor"));
    mkdirSync(join(repo, "Game", "Packages", "com.example.tests"), { recursive: true });
    writeFileSync(join(repo, "Game", "Packages", "com.example.tests", "package.json"), JSON.stringify({ name: "com.example.tests" }));
    writeFileSync(join(repo, "Game", "Packages", "packages-lock.json"), JSON.stringify({ dependencies: { pinned: { version: "1.0.0" } } }));
    writeFileSync(join(repo, "Game", "Assets", "Editor", "Auto.asset.meta"), "guid: " + "a".repeat(32) + "\n");
    writeFileSync(join(repo, asset), "class A {}\n");
    writeFileSync(join(repo, asset + ".meta"), "guid: 0123456789abcdef0123456789abcdef\n");
    const a = commit();
    git("commit", "--allow-empty", "-qm", "another freeze");
    const identical = git("rev-parse", "HEAD");
    writeFileSync(join(repo, asset), "class B {}\n");
    const b = commit();
    writeFileSync(join(repo, asset + ".meta"), "guid: 2223456789abcdef0123456789abcdef\n");
    const c = commit();
    git("worktree", "add", "--detach", tree, a);
    const cwd = join(tree, "Game");
    mkdirSync(join(cwd, "Library"));
    writeFileSync(join(cwd, "Library", "generated"), "not a project input");
    writeFileSync(join(tree, asset), "class A {}\n");
    await checkLiveTree(tree, cwd, a);
    const lock = join(cwd, "Packages", "packages-lock.json");
    const embedded = { source: "embedded", depth: 0, version: "file:com.example.tests", dependencies: {} };
    const setLock = (version: string, source = "embedded") => writeFileSync(lock, JSON.stringify({ dependencies: {
      pinned: { version }, "com.example.tests": { ...embedded, source } } }));
    writeFileSync(join(cwd, "Generated.csproj"), "generated");
    writeFileSync(join(cwd, "Assets", "Editor", "Auto.asset"), "editor preferences");
    writeFileSync(join(cwd, "Assets", "Editor", "Auto.asset.meta"), "guid: " + "b".repeat(32) + "\n");
    setLock("1.0.0", "registry");
    await expect(checkLiveTree(tree, cwd, a)).rejects.toThrow(/额外改动/);
    setLock("2.0.0");
    await expect(checkLiveTree(tree, cwd, a)).rejects.toThrow(/额外改动/);
    setLock("1.0.0");
    await checkLiveTree(tree, cwd, a);
    const meta = join(cwd, "Packages", "com.example.tests", "package.json.meta");
    const imported = "fileFormatVersion: 2\nguid: " + "a".repeat(32) + "\nPackageManifestImporter:\n  externalObjects: {}\n  userData: \n  assetBundleName: \n  assetBundleVariant: \n";
    for (const changed of [imported.replace("userData: ", "userData: custom"), imported.replace("PackageManifestImporter", "DefaultImporter"), imported + "other: true\n"]) {
      writeFileSync(meta, changed);
      await expect(checkLiveTree(tree, cwd, a)).rejects.toThrow(/额外改动/);
    }
    writeFileSync(meta, imported.replaceAll("\n", "\r\n"));
    await checkLiveTree(tree, cwd, a);
    expect(readFileSync(meta, "utf8").replaceAll("\r\n", "\n")).toBe(imported);
    await expect(repinLiveTree(tree, cwd, a, b)).rejects.toThrow("工程文件不同");
    await repinLiveTree(tree, cwd, a, identical);
    expect(reviewGit(tree, ["rev-parse", "HEAD"]).trim()).toBe(identical);
    await repinLiveTree(tree, cwd, identical, a);
    expect(await liveChanges(tree, cwd, a, b)).toEqual(["Assets/Panel.cs"]);
    expect(await liveChanges(tree, cwd, a, c)).toBeUndefined();
    expect(await liveChanges(tree, cwd, b, c)).toBeUndefined();
    await expect(syncLiveTree(tree, cwd, a, b, ["Assets/Other.cs"])).rejects.toThrow();
    await expect(syncLiveTree(repo, join(repo, "Game"), c, a, ["Assets/Panel.cs"])).rejects.toThrow();
    await syncLiveTree(tree, cwd, a, b, ["Assets/Panel.cs"]);
    expect(readFileSync(join(tree, asset), "utf8").trim()).toBe("class B {}");
    await syncLiveTree(tree, cwd, b, a, ["Assets/Panel.cs"]);
    expect(readFileSync(join(tree, asset), "utf8").trim()).toBe("class A {}");
    writeFileSync(join(tree, asset), "class C {}\n");
    await expect(checkLiveTree(tree, cwd, a)).rejects.toThrow(/额外改动/);
    await expect(syncLiveTree(tree, cwd, a, b, ["Assets/Panel.cs"])).rejects.toThrow();
    expect(existsSync(join(cwd, "Library", "generated"))).toBe(true);
    await expect(isolateInterruptedLibrary(tree, cwd, () => { throw new Error("occupied"); })).rejects.toThrow("occupied");
    expect(existsSync(join(cwd, "Library", "generated"))).toBe(true);
    const backup = await isolateInterruptedLibrary(tree, cwd, () => {});
    expect(readFileSync(join(backup!, "Library", "generated"), "utf8")).toBe("not a project input");
    expect(existsSync(join(cwd, "Library"))).toBe(false);
    mkdirSync(join(cwd, "Library"));
    await expect(isolateInterruptedLibrary(tree, cwd, () => {})).rejects.toThrow(/备份/);
    expect(readFileSync(join(backup!, "Library", "generated"), "utf8")).toBe("not a project input");
    expect(git("rev-parse", "HEAD")).toBe(c);
    expect(git("status", "--porcelain")).toBe("");
  } finally { removeTempDir(dir); }
}, 30_000);
