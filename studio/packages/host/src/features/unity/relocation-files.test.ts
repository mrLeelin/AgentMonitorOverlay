import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, parse } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { removeTempDir } from "@amo-studio/testkit";
import * as volumes from "../../plugins/refs-volumes.js";
import { refsVolumes } from "../../plugins/refs-storage.js";
import { reviewGit } from "../repository/review-repository.js";
import { prepareRelocation, removeRelocationBackup, verifyRelocationCurrent, type RelocationTree } from "./relocation-files.js";

let root: string, source: string, from: RelocationTree, to: RelocationTree, head: string;
const git = (cwd: string, ...args: string[]) => reviewGit(cwd, ["-c", "user.name=Test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false", ...args]).trim();
const checkout = (tree: RelocationTree) => join(tree.directory, "worktree");
const project = (tree: RelocationTree) => join(checkout(tree), tree.unityDirectory);
const library = (tree: RelocationTree) => join(project(tree), "Library");
const ok = () => {};
const file = (path: string) => readFileSync(path, "utf8").trim();
beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "amo-relocation-files-")));
  source = join(root, "source");
  from = { source, directory: join(root, "data", "a".repeat(24)), unityDirectory: "Game" };
  to = { source, directory: join(root, "destination", "b".repeat(24)), unityDirectory: "Game" };
  mkdirSync(join(source, "Game", "ProjectSettings"), { recursive: true });
  mkdirSync(join(source, "Game", "UserSettings", "Layouts"), { recursive: true });
  writeFileSync(join(source, "Game", "UserSettings", "Layouts", "default-2023.dwlt"), "tracked layout");
  writeFileSync(join(source, ".gitignore"), "Library/\nTemp/\n*.ignored\n");
  writeFileSync(join(source, "Game", "ProjectSettings", "ProjectVersion.txt"), "m_EditorVersion: 6000.3.6f1\n");
  writeFileSync(join(source, "Game", "file.txt"), "first");
  git(source, "init", "-q");
  git(source, "add", ".");
  git(source, "commit", "-qm", "first");
  head = git(source, "rev-parse", "HEAD");
  git(source, "worktree", "add", "--detach", checkout(from), head);
  mkdirSync(library(from));
  writeFileSync(join(library(from), "ArtifactDB"), "cached");
  writeFileSync(join(from.directory, "evidence"), "keep");
});
afterEach(() => { vi.restoreAllMocks(); removeTempDir(root); });

it("creates and retries an isolated checkout, switches back at a later HEAD, removes only the retained worktree", async () => {
  writeFileSync(join(source, "Game", "file.txt"), "second");
  git(source, "commit", "-qam", "second");
  const next = git(source, "rev-parse", "HEAD");
  const transferred: number[][] = [];
  await prepareRelocation(from, to, head, ok, step => {
    if (step.stage === "copy") transferred.push([step.copiedBytes, step.totalBytes]);
  });
  expect(transferred).toEqual([[0, 6], [6, 6]]);
  expect(file(join(project(to), "file.txt"))).toBe("first");
  expect(file(join(project(to), "UserSettings", "Layouts", "default-2023.dwlt"))).toBe("tracked layout");
  expect(file(join(library(to), "ArtifactDB"))).toBe("cached");
  writeFileSync(join(library(to), "ArtifactDB"), "new cache");
  await prepareRelocation(from, to, head, ok);
  expect(file(join(library(to), "ArtifactDB"))).toBe("new cache");
  expect(file(join(library(from), "ArtifactDB"))).toBe("cached");
  git(checkout(to), "checkout", "--detach", next);
  await expect(prepareRelocation(to, from, next, ok)).rejects.toThrow(/备份版本/);
  await prepareRelocation(to, { ...from, expectedHead: head }, next, ok);
  expect(file(join(project(from), "file.txt"))).toBe("second");
  await verifyRelocationCurrent(from, next, ok);
  await expect(verifyRelocationCurrent(from, head, ok)).rejects.toThrow(/提交/);
  writeFileSync(join(to.directory, "runs.txt"), "history");
  await removeRelocationBackup(to, next, ok);
  await removeRelocationBackup(to, next, ok);
  expect(existsSync(checkout(to))).toBe(false);
  expect(file(join(to.directory, "runs.txt"))).toBe("history");
  expect(file(join(from.directory, "evidence"))).toBe("keep");
  expect(git(source, "rev-parse", "HEAD")).toBe(next);
  expect(git(source, "status", "--porcelain")).toBe("");
}, 90_000);

it("refuses live, edited, hidden or redirected sources and does not adopt a foreign target", async () => {
  const instance = join(library(from), "EditorInstance.json"), input = join(project(from), "file.txt");
  writeFileSync(instance, JSON.stringify({ process_id: process.pid }));
  await expect(prepareRelocation(from, to, head, ok)).rejects.toThrow(/Editor/);
  unlinkSync(instance);
  writeFileSync(input, "private");
  await expect(prepareRelocation(from, to, head, ok)).rejects.toThrow(/额外改动/);
  git(checkout(from), "update-index", "--assume-unchanged", "Game/file.txt");
  await expect(prepareRelocation(from, to, head, ok)).rejects.toThrow(/隐藏文件/);
  git(checkout(from), "update-index", "--no-assume-unchanged", "Game/file.txt");
  writeFileSync(input, "first");
  expect(existsSync(checkout(to))).toBe(false);
  const link = join(library(from), "redirected");
  symlinkSync(source, link, "junction");
  await expect(prepareRelocation(from, to, head, ok)).rejects.toThrow(/链接|重定向/);
  unlinkSync(link);
  git(source, "worktree", "add", "--detach", checkout(to), head);
  await expect(prepareRelocation(from, to, head, ok)).rejects.toThrow(/归属/);
  await expect(removeRelocationBackup(to, head, ok)).rejects.toThrow(/归属/);
  expect(existsSync(checkout(to))).toBe(true);
}, 45_000);

it("does not install a partial Library on revoked access or discard an ignored file during cleanup", async () => {
  const abort = () => {
    if (existsSync(to.directory) && readdirSync(to.directory).some(name => name.startsWith(".amo-copy-"))) throw new Error("revoked");
  };
  await expect(prepareRelocation(from, to, head, abort)).rejects.toThrow("revoked");
  expect(existsSync(library(to))).toBe(false);
  expect(readdirSync(to.directory).some(name => name.startsWith(".amo-copy-"))).toBe(false);
  await prepareRelocation(from, to, head, ok);
  writeFileSync(join(checkout(from), "private.ignored"), "private");
  await expect(removeRelocationBackup(from, head, ok)).rejects.toThrow(/额外改动/);
  expect(file(join(checkout(from), "private.ignored"))).toBe("private");
  expect(file(join(library(from), "ArtifactDB"))).toBe("cached");
}, 60_000);

it("can finish an interrupted removal but will not authorize a replacement checkout", async () => {
  await prepareRelocation(from, to, head, ok);
  git(source, "worktree", "remove", "--", checkout(to));
  await removeRelocationBackup(to, head, ok);
  expect(existsSync(join(to.directory, ".amo-relocation-owner"))).toBe(false);
  await prepareRelocation(from, to, head, ok);
  git(source, "worktree", "move", checkout(to), join(root, "displaced"));
  git(source, "worktree", "add", "--detach", checkout(to), head);
  await expect(verifyRelocationCurrent(to, head, ok)).rejects.toThrow(/归属/);
  await expect(removeRelocationBackup(to, head, ok)).rejects.toThrow(/归属/);
  expect(file(join(project(to), "file.txt"))).toBe("first");
}, 45_000);

it.runIf(process.platform === "win32")("accounts for backing capacity, verifies original volume and preserves its owner for reuse", async () => {
  const disk = { id: "fixture", root: parse(root).root, refs: true, healthy: true, freeBytes: 50 * 1024 ** 3 };
  const probe = vi.spyOn(volumes, "fixedRefsVolumes").mockResolvedValue([{ ...disk, backingBytes: 1024 ** 3 }]);
  const { id, drive, serial } = (await refsVolumes()).volumes[0]!;
  to = { ...to, directory: join(root, "AMO", "UnityAcceptance", "b".repeat(24)), refs: { id, drive, serial } };
  await expect(prepareRelocation(from, to, head, ok)).rejects.toThrow(/空间不足/);
  expect(existsSync(checkout(to))).toBe(false);
  probe.mockResolvedValue([disk]);
  await prepareRelocation(from, to, head, ok);
  probe.mockResolvedValue([{ ...disk, id: "replacement" }]);
  await expect(removeRelocationBackup(to, head, ok)).rejects.toThrow(/离线/);
  expect(existsSync(checkout(to))).toBe(true);
  probe.mockResolvedValue([disk]);
  await removeRelocationBackup(to, head, ok);
  expect(existsSync(join(to.directory, ".amo-unity-owner"))).toBe(true);
}, 45_000);

it("does not copy Editor-generated settings as source files and archives them outside the old tree before cleanup", async () => {
  const name = "Assets/Plugins/Easy Save 3/Resources/ES3/ES3Defaults.asset";
  const tracked = "MonoBehaviour:\n  settings:\n    assemblyNames:\n    - Game.Runtime\n    - Legacy.Runtime\n    typeChecking: 1\n";
  const generated = tracked.replace("    - Legacy.Runtime\n", "");
  mkdirSync(dirname(join(project(from), name)), { recursive: true });
  writeFileSync(join(project(from), name), tracked);
  git(checkout(from), "add", ".");
  git(checkout(from), "commit", "-qm", "settings");
  head = git(checkout(from), "rev-parse", "HEAD");
  writeFileSync(join(project(from), name), generated);
  await prepareRelocation(from, to, head, ok);
  expect(file(join(project(to), name))).toContain("Legacy.Runtime");
  expect(file(join(project(from), name))).not.toContain("Legacy.Runtime");
  await removeRelocationBackup(from, head, ok);
  const recovery = readdirSync(from.directory).find(entry => entry.startsWith("relocation-recovery-"))!;
  expect(file(join(from.directory, recovery, "editor-regenerated", name))).toBe(generated.trim());
}, 45_000);
