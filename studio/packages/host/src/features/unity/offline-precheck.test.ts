import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { removeTempDir } from "@amo-studio/testkit";
import { reviewGit } from "../repository/review-repository.js";
import { offlinePrecheck, publishStableAssemblies } from "./offline-precheck.js";
import { stableMirror } from "./offline-precheck-mirror.js";

const scratch: string[] = [];
afterEach(() => { for (const dir of scratch.splice(0)) removeTempDir(dir); });

function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "amo-frozen-check-")));
  scratch.push(dir);
  const root = join(dir, "src"), cacheRoot = join(dir, "cache"), editor = join(dir, "Editor", "Unity.exe");
  const project = join(cacheRoot, "worktree", "Game");
  const git = (...args: string[]) => reviewGit(root, ["-c", "user.name=Test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false", ...args]).trim();
  const write = (path: string, content: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  };
  const asset = (name: string, guid: string, content = "data") => {
    const path = join(root, "Game", "Assets", name);
    write(path, content);
    write(path + ".meta", "fileFormatVersion: 2\r\nguid: " + guid + "\r\n");
  };
  mkdirSync(root);
  git("init", "-q");
  write(editor, "fixture, must not execute");
  const freeze = () => {
    git("add", ".");
    git("commit", "-qm", "candidate");
    return git("rev-parse", "HEAD");
  };
  const at = (base: string, commit: string) => ({ root, cacheRoot, directory: "Game", editor, base, commit, buildTarget: "win64" });
  return { dir, root, editor, cacheRoot, project, write, asset, freeze, git, at };
}

it("finds a collision against an unchanged asset in the frozen project, ignoring unrelated projects, missing assets and uncommitted edits", async () => {
  const { root, write, asset, freeze, at, git } = fixture();
  const guid = "a".repeat(32), ok = "b".repeat(32);
  asset("已提交/one.prefab", guid.toUpperCase());
  write(join(root, "Game", "Assets", "orphan.meta"), "guid: " + ok);
  write(join(root, "Other", "Assets", "untouched.prefab"), "data");
  write(join(root, "Other", "Assets", "untouched.prefab.meta"), "guid: " + ok);
  asset("Ignore~/ignored.prefab", ok);
  const base = freeze();
  asset("新目录/two.prefab", guid);
  const duplicate = freeze();
  asset("新目录/two.prefab", ok);
  const fixed = freeze();
  asset("新目录/two.prefab", guid);
  await expect(offlinePrecheck(at(base, duplicate))).resolves.toMatchObject({ status: "failed", message: expect.stringMatching(/GUID 重复.*two\.prefab.*one\.prefab/) });
  await expect(offlinePrecheck(at(base, fixed))).resolves.toMatchObject({ status: "passed", checkedMeta: 1 });
  expect(git("status", "--porcelain")).toContain("two.prefab.meta");
}, 20000);

it("distinguishes a missing move destination from a retained GUID, a real deletion and an unrelated asset", async () => {
  const { asset, freeze, at, git } = fixture();
  const id = "0123456789abcdef".repeat(2), group = "a".repeat(32), entry = "b".repeat(32);
  asset("Legacy/Deal.prefab", id);
  asset("Addressables/Prefabs.asset", group);
  const base = freeze();
  git("rm", "-q", "--", "Game/Assets/Legacy/Deal.prefab", "Game/Assets/Legacy/Deal.prefab.meta");
  asset("Addressables/Prefabs.asset", group, "%YAML 1.1\n  - m_AssetGUID: " + id + "\r\n");
  const missing = freeze();
  // A matching GUID on disk cannot repair a frozen tree that never received the destination.
  asset("New/Deal.prefab", id);
  expect(await offlinePrecheck(at(base, missing))).toMatchObject({ status: "failed",
    message: expect.stringMatching(/Prefabs\.asset.*Legacy\/Deal\.prefab.*新路径/) });
  const moved = freeze();
  expect(await offlinePrecheck(at(base, moved))).toMatchObject({ status: "passed" });
  git("rm", "-q", "--", "Game/Assets/New/Deal.prefab", "Game/Assets/New/Deal.prefab.meta");
  asset("Addressables/Prefabs.asset", group, "%YAML 1.1\n  m_SerializedEntries: []\n");
  asset("Panel.prefab", entry, "%YAML 1.1\n  m_Icon: {fileID: 0, guid: " + id + ", type: 3}\n");
  const removed = freeze();
  expect(await offlinePrecheck(at(base, removed))).toMatchObject({ status: "passed" });
  asset("Panel.prefab", entry, "%YAML 1.1\n  m_Icon: {fileID: 1234, guid: " + id + ", type: 3}\n");
  const reference = freeze();
  expect(await offlinePrecheck(at(base, reference))).toMatchObject({ status: "failed", message: expect.stringContaining("Panel.prefab") });
}, 25_000);

it("isolates malformed script GUIDs from unresolved references, incomplete input and missing DLLs", async () => {
  const { root, write, asset, freeze, at } = fixture();
  asset("base.prefab", "1".repeat(32));
  const base = freeze();
  asset("Entry.cs", "1".repeat(33), "public class Entry { }");
  const broken = freeze();
  asset("Entry.cs", "2".repeat(32), "public class Entry { }");
  const fixed = freeze();
  asset("Feature.asmdef", "3".repeat(32), JSON.stringify({ name: "Feature", references: ["GUID:" + "4".repeat(32)] }));
  const unresolved = freeze();
  write(join(root, "Game", "Assets", "Other.prefab"), "no meta");
  const incomplete = freeze();
  await expect(offlinePrecheck(at(base, broken))).resolves.toMatchObject({ status: "failed", message: expect.stringContaining("32 位 GUID") });
  await expect(offlinePrecheck(at(base, fixed))).resolves.toMatchObject({ status: "inconclusive", message: expect.stringContaining("稳定程序集镜像") });
  await expect(offlinePrecheck(at(fixed, unresolved))).resolves.toMatchObject({ status: "inconclusive", message: expect.stringContaining("未找到程序集引用") });
  await expect(offlinePrecheck(at(unresolved, incomplete))).resolves.toMatchObject({ status: "inconclusive", message: expect.stringContaining(".meta") });
  await expect(offlinePrecheck(at(base, "--help"))).resolves.toMatchObject({ status: "inconclusive" });
  await expect(offlinePrecheck({ ...at(base, fixed), directory: "../Other" })).resolves.toMatchObject({ status: "inconclusive" });
}, 30000);

it("isolates ten simultaneous reads of two frozen versions even while an Editor lock exists", async () => {
  const { asset, freeze, at, project, write } = fixture();
  asset("Existing.prefab", "a".repeat(32));
  const base = freeze();
  asset("Added.prefab", "a".repeat(32));
  const bad = freeze();
  asset("Added.prefab", "b".repeat(32));
  const good = freeze();
  const lock = join(project, "Temp", "UnityLockfile");
  write(lock, "owned by another run");
  const jobs = Array.from({ length: 10 }, (_, i) => i % 2 === 0 ? bad : good);
  const results = await Promise.all(jobs.map(commit => offlinePrecheck(at(base, commit))));
  expect(results.map(r => r.status)).toEqual(jobs.map(commit => commit === bad ? "failed" : "passed"));
  expect(readFileSync(lock, "utf8")).toBe("owned by another run");
}, 60000);

it("pins immutable generations across publication, rejects the wrong platform, corrupted references and unrelated checkout sources", async () => {
  const { root, cacheRoot, project, write, at } = fixture();
  const base = "a".repeat(40), commit = "b".repeat(40), target = at(base, commit);
  const dll = join(project, "Library", "ScriptAssemblies", "Feature.dll");
  write(dll, "first");
  await expect(publishStableAssemblies(target, root)).rejects.toThrow(/隔离工程/);
  await publishStableAssemblies(target, project);
  const reader = await stableMirror(target);
  const first = await reader.reference(reader.assemblies[0]!);
  write(dll, "second");
  await publishStableAssemblies(target, project);
  expect(readFileSync(first, "utf8")).toBe("first");
  const second = await stableMirror(target);
  const next = await second.reference(second.assemblies[0]!);
  expect(readFileSync(next, "utf8")).toBe("second");
  expect(next).not.toBe(first);
  reader.release();
  await vi.waitFor(() => expect(existsSync(first)).toBe(false));
  await expect(stableMirror({ ...target, buildTarget: "android" })).rejects.toThrow(/不匹配/);
  await expect(stableMirror(at(base, "c".repeat(40)))).rejects.toThrow(/不匹配/);
  write(next, "changed");
  await expect(second.reference(second.assemblies[0]!)).rejects.toThrow(/变化/);
  second.release();
  write(join(cacheRoot, "assemblies-stable", "current.json"), JSON.stringify({ id: "../bad" }));
  await expect(stableMirror(target)).rejects.toThrow(/镜像/);
  write(join(project, "Temp", "UnityLockfile"), "");
  await expect(publishStableAssemblies(target, project)).rejects.toThrow(/尚未退出/);
});

const core = join(process.env.SystemRoot ?? "", "Microsoft.NET", "Framework64", "v4.0.30319", "mscorlib.dll");
const sdk = join(process.env.ProgramFiles ?? "", "dotnet", "sdk");
it.skipIf(process.platform !== "win32" || !existsSync(core) || !existsSync(sdk))("uses only frozen sources and approved compiler switches, builds upstream first and treats compiler errors as advisory", async () => {
  const { root, editor, project, write, asset, freeze, at } = fixture();
  asset("Core.cs", "c".repeat(32), "public class Core { public static int Old() => 1; }");
  asset("Front.cs", "d".repeat(32), "public class Front { public int Get() => Core.Old(); }");
  const base = freeze();
  const reference = join(dirname(editor), "Data", "mscorlib.dll");
  mkdirSync(dirname(reference));
  copyFileSync(core, reference);
  const rsp = (name: string, extras: string[]) => write(join(project, "Library", "Bee", "artifacts", "abc.dag", name + ".rsp"),
    [`-out:"Library/Bee/artifacts/abc.dag/${name}.dll"`, "-define:UNITY_EDITOR", "-langversion:9.0", '-r:"' + reference + '"', ...extras, '"Assets/' + name + '.cs"'].join("\n"));
  for (const name of ["Front", "Core"]) write(join(project, "Library", "ScriptAssemblies", name + ".dll"), "invalid old assembly");
  rsp("Core", []);
  rsp("Front", ['-r:"Library/Bee/artifacts/abc.dag/Core.ref.dll"']);
  await publishStableAssemblies(at(base, base), project);
  asset("Core.cs", "c".repeat(32), "public class Core { public static int Added() => 7; }");
  const unchangedConsumer = freeze();
  asset("Front.cs", "d".repeat(32), "public class Front { public int Get() => Core.Added(); }");
  const updated = freeze();
  write(join(root, "Game/Assets/Front.cs"), "public class Front { public int Get() => Core.Missing(); }");
  const broken = freeze();
  await expect(offlinePrecheck(at(base, updated))).resolves.toMatchObject({ status: "passed", assemblies: ["Core.dll", "Front.dll"] });
  await expect(offlinePrecheck(at(base, unchangedConsumer))).resolves.toMatchObject({ status: "inconclusive", message: expect.stringContaining("CS0117") });
  await expect(offlinePrecheck(at(base, broken))).resolves.toMatchObject({ status: "inconclusive", message: expect.stringContaining("CS0117") });
  rsp("Core", ['-analyzer:"untrusted.dll"', "@untrusted.rsp"]);
  await publishStableAssemblies(at(base, base), project);
  await expect(offlinePrecheck(at(base, updated))).resolves.toMatchObject({ status: "inconclusive", message: expect.stringContaining("分析器") });
}, 60000);
