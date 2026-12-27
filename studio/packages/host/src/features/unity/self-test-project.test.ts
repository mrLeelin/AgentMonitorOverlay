import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { reviewGit } from "../repository/review-repository.js";
import { runSequenceEditor, verifySequenceResults } from "./shared-sequence.js";
import { cleanSelfTestProject, prepareSelfTestProject } from "./self-test-project.js";

vi.mock("./shared-sequence.js", async importOriginal => ({
  ...await importOriginal<typeof import("./shared-sequence.js")>(),
  runSequenceEditor: vi.fn(),
  verifySequenceResults: vi.fn(),
}));

let sandbox: string, root: string, project: string, editor: string;
const launch = vi.mocked(runSequenceEditor);
const check = vi.mocked(verifySequenceResults);
const onStart = vi.fn(async (_pid: number, _editor: string) => {});
const prepare = (signal = new AbortController().signal) => prepareSelfTestProject(root, signal, onStart);
const clean = () => cleanSelfTestProject(root);
const marker = ".amo-unity-self-test-v1";

beforeEach(() => {
  sandbox = mkdtempSync(join(realpathSync.native(tmpdir()), "amo-studio-test-self-"));
  root = join(sandbox, randomUUID());
  project = join(root, "project");
  editor = join(sandbox, "6000.3.6f1", "Editor", "Unity.exe");
  mkdirSync(join(sandbox, "6000.3.6f1", "Editor"), { recursive: true });
  writeFileSync(editor, "inert test fixture");
  vi.stubEnv("AMO_STUDIO_UNITY_EDITOR", editor);
  check.mockResolvedValue(undefined);
  launch.mockImplementation(async (dir, spec, name, started) => {
    expect(dir).toBe(join(root, "bootstrap"));
    expect(spec).toMatchObject({ cwd: project, editor, mode: "test", noGraphics: true, automated: true, buildTarget: "win64" });
    expect(spec.recipe.args).toContain("-batchmode");
    expect(name).toBe("SampleGraphics.Bootstrap");
    expect(existsSync(join(project, ".git"))).toBe(false);
    await started(3721);
    mkdirSync(join(project, "Library"));
    writeFileSync(join(project, "Library/cache"), "generated");
    writeFileSync(join(project, "Packages/packages-lock.json"), "{}");
    writeFileSync(join(project, "ProjectSettings/SceneTemplateSettings.json"), "{}");
    writeFileSync(join(dir, "editor.log"), "warm");
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  removeTempDir(sandbox);
});

it("warms only the new fixed sample, registers its Editor and commits only source assets, packages and settings to its local Git repo", async () => {
  const unrelatedIndex = join(sandbox, "unrelated.index");
  writeFileSync(unrelatedIndex, "leave this alone");
  vi.stubEnv("GIT_INDEX_FILE", unrelatedIndex);
  vi.stubEnv("GIT_DIR", join(sandbox, "unrelated.git"));
  const result = await prepare();
  vi.unstubAllEnvs();
  expect(result.path).toBe(project);
  expect(result.editor).toBe(editor);
  expect(launch).toHaveBeenCalledOnce();
  expect(onStart).toHaveBeenCalledWith(3721, editor);
  expect(check).toHaveBeenCalledWith(join(root, "bootstrap/tests.xml"), "SampleGraphics.Bootstrap");
  expect(result.commit).toBe(reviewGit(project, ["rev-parse", "HEAD"]).trim());
  expect(reviewGit(project, ["remote"])).toBe("");
  expect(reviewGit(project, ["status", "--porcelain"])).toBe("");
  const names = reviewGit(project, ["ls-files"]).split("\n");
  expect(names).toEqual(expect.arrayContaining(["Packages/packages-lock.json", "ProjectSettings/SceneTemplateSettings.json", "Assets/Edit/SampleSelf.cs", "Assets/Play/SampleGraphics.cs"]));
  expect(names).not.toContain("Library/cache");
  const edit = readFileSync(join(project, "Assets/Edit/SampleSelf.cs"), "utf8");
  for (let i = 1; i <= 5; i++) expect(edit).toContain("void Check" + i + "()");
  expect(edit).toContain('Assert.Fail("AMO_SELF_TEST_EXPECTED_FAILURE")');
  expect(edit).toContain("IEnumerator Hold()");
  expect(edit).toContain("Elapsed.TotalSeconds < 120");
  const play = readFileSync(join(project, "Assets/Play/SampleGraphics.cs"), "utf8");
  expect(play).toContain("Draw(Color.red");
  expect(play).toContain("Draw(Color.blue");
  expect(play).toContain("camera.Render()");
  expect(play).toContain("ReadPixels");
  expect(readFileSync(unrelatedIndex, "utf8")).toBe("leave this alone");
  expect(existsSync(join(sandbox, "unrelated.git"))).toBe(false);
  const run = join(root, "runs", randomUUID());
  mkdirSync(run);
  writeFileSync(join(run, "tests.xml"), "evidence");
  writeFileSync(join(root, "resident", randomUUID() + ".log"), "editor log");
  await clean();
  await clean();
  expect(existsSync(root)).toBe(false);
  expect(readFileSync(editor, "utf8")).toBe("inert test fixture");
}, 20_000);

it("refuses to adopt pre-existing or unmarked folders even if their names look like batch ids", async () => {
  mkdirSync(root);
  writeFileSync(join(root, "keep"), "personal");
  await expect(prepare()).rejects.toThrow();
  await expect(clean()).rejects.toThrow("归属");
  await expect(cleanSelfTestProject(sandbox)).rejects.toThrow("归属");
  expect(readFileSync(join(root, "keep"), "utf8")).toBe("personal");
  expect(launch).not.toHaveBeenCalled();
});

it("propagates cancellation to the launched runner and refuses concurrent cleanup or replacement", async () => {
  const ctl = new AbortController();
  ctl.abort(new Error("early cancellation"));
  await expect(prepare(ctl.signal)).rejects.toThrow("early cancellation");
  expect(existsSync(root)).toBe(false);
  const active = new AbortController();
  let notify!: () => void;
  const registered = new Promise<void>(resolve => { notify = resolve; });
  launch.mockImplementationOnce(async (_dir, _spec, _name, started, signal) => {
    await started(3721);
    notify();
    await new Promise<void>(resolve => signal!.addEventListener("abort", () => resolve(), { once: true }));
    signal!.throwIfAborted();
  });
  const pending = prepare(active.signal);
  await registered;
  await expect(clean()).rejects.toThrow("使用");
  await expect(prepare()).rejects.toThrow("使用");
  active.abort(new Error("cancel during warmup"));
  await expect(pending).rejects.toThrow("cancel during warmup");
  expect(existsSync(join(project, ".git"))).toBe(false);
  expect(check).not.toHaveBeenCalled();
  await clean();
  expect(existsSync(root)).toBe(false);
});

it("does not freeze a failed prewarm and rejects a copied marker, active Editor or foreign child", async () => {
  check.mockRejectedValueOnce(new Error("missing NUnit"));
  await expect(prepare()).rejects.toThrow("missing NUnit");
  expect(existsSync(join(project, ".git"))).toBe(false);
  const file = join(root, marker), original = readFileSync(file);
  writeFileSync(file, "{}");
  await expect(clean()).rejects.toThrow("归属");
  writeFileSync(file, original);
  const other = join(sandbox, randomUUID());
  renameSync(root, other);
  await expect(cleanSelfTestProject(other)).rejects.toThrow("归属");
  renameSync(other, root);
  const pid = join(project, "Library/EditorInstance.json");
  writeFileSync(pid, JSON.stringify({ process_id: process.pid }));
  await expect(clean()).rejects.toThrow(/Editor/);
  unlinkSync(pid);
  const foreign = join(root, "keep");
  writeFileSync(foreign, "user file");
  await expect(clean()).rejects.toThrow("归属");
  expect(readFileSync(foreign, "utf8")).toBe("user file");
  unlinkSync(foreign);
  await clean();
  expect(existsSync(root)).toBe(false);
});

it("does not follow a junction nested inside an owned sample cache", async context => {
  check.mockRejectedValueOnce(new Error("missing NUnit"));
  await expect(prepare()).rejects.toThrow("missing NUnit");
  const external = join(sandbox, "outside"), link = join(project, "Library/nested");
  mkdirSync(external);
  writeFileSync(join(external, "keep"), "external");
  try { symlinkSync(external, link, "junction"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") return context.skip("此环境不允许创建测试 junction");
    throw error;
  }
  try { await expect(clean()).rejects.toThrow("归属"); }
  finally { unlinkSync(link); }
  expect(readFileSync(join(external, "keep"), "utf8")).toBe("external");
  await clean();
  expect(existsSync(root)).toBe(false);
});

it("does not accept a different installation version", async () => {
  const wrong = join(sandbox, "Unity.exe");
  writeFileSync(wrong, "other fixture");
  vi.stubEnv("AMO_STUDIO_UNITY_EDITOR", wrong);
  for (const name of ["APPDATA", "ProgramFiles", "ProgramFiles(x86)"]) vi.stubEnv(name, sandbox);
  await expect(prepare()).rejects.toThrow("6000.3.6f1");
  expect(launch).not.toHaveBeenCalled();
  expect(existsSync(root)).toBe(false);
});
