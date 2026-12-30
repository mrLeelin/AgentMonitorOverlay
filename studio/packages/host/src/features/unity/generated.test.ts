import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import { expect, it } from "vitest";
import { clearedDynamicFont, restoreMaterials, restoreRegeneratedUnityFiles, restoreTrackedEditorModifications } from "./generated.js";

const es3 = "Assets/Plugins/Easy Save 3/Resources/ES3/ES3Defaults.asset";
const asset = (names: string[], indent = "    ") => [
  "%YAML 1.1", "--- !u!114 &11400000", "MonoBehaviour:", "  m_Name: ES3Defaults", "  settings:", "    typeChecking: 1",
  names.length ? "    assemblyNames:" : "    assemblyNames: []", ...names.map((name) => `${indent}- ${name}`),
  "    showAdvancedSettings: 0", "  logErrors: 1", "",
].join("\n");
const original = asset(["Core.Runtime", "Feature.Old", "Zebra.Runtime"]);
const updated = asset(["Core.Runtime", "Feature.New", "Zebra.Runtime"]);

async function withCheckout(base: string, changed: string, test: (fixture: {
  cwd: string; commit: string; file: string; archive: string; backup: string; git: (...args: string[]) => string;
}) => Promise<void>, path = es3) {
  const dir = mkdtempSync(join(tmpdir(), "amo-es3-generated-"));
  const cwd = join(dir, "worktree"), file = join(cwd, path), archive = join(dir, "backup"), backup = join(archive, path);
  const git = (...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", windowsHide: true }).trim();
  try {
    mkdirSync(dirname(file), { recursive: true });
    git("init", "-q");
    git("config", "core.autocrlf", "false");
    writeFileSync(file, base);
    git("add", "--", path);
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", "commit", "-qm", "baseline");
    const commit = git("rev-parse", "HEAD");
    writeFileSync(file, changed);
    await test({ cwd, commit, file, archive, backup, git });
  } finally { removeTempDir(dir); }
}

const materialPath = "Assets/Mat/card.mat";
const material = "%YAML 1.1\n--- !u!21 &2100000\nMaterial:\n  m_Texture: {fileID: 1}\n";
it.each([["line endings", material.replaceAll("\n", "\r\n"), true], ["reference", material.replace("fileID: 1", "fileID: 7"), false]] as const)(
  "archives both material versions and rechecks before restoring (%s)", async (_, changed, expected) => {
    await withCheckout(material, changed, async ({ cwd, file, commit, archive, backup, git }) => {
      let guards = 0;
      const observed = git("hash-object", "--no-filters", "--", file);
      const result = await restoreMaterials(cwd, commit, archive, new Map([[materialPath, observed]]), () => { guards++; });
      expect(result).toBe(expected);
      expect(guards).toBeGreaterThanOrEqual(4);
      expect(readFileSync(backup, "utf8")).toBe(changed);
      expect(readFileSync(join(archive + "-frozen", materialPath), "utf8")).toBe(material);
      expect(readFileSync(file, "utf8")).toBe(material);
      expect(git("status", "--short")).toBe("");
    }, materialPath);
  });

it("does not restore a material edited again during exit or staged for commit", async () => {
  await withCheckout(material, "changed again", async ({ cwd, file, commit, archive, git }) => {
    const attempt = () => restoreMaterials(cwd, commit, archive, new Map([[materialPath, "before exit"]]), () => {});
    await expect(attempt()).rejects.toThrow("再次变化");
    git("add", "--", materialPath);
    await expect(attempt()).rejects.toThrow("无法完整归档");
    expect(readFileSync(file, "utf8")).toBe("changed again");
  }, materialPath);
});

it("backs up only the exact dynamic TMP atlas clear on standby and preserves unrelated edits", async () => {
  const font = (empty: boolean) => [
    "%YAML 1.1", "--- !u!114 &11400000", "MonoBehaviour:", "  m_Script: {fileID: 11500000, guid: 71c1514a6bd24e1e882cebbe1904ce04, type: 3}",
    "  m_AtlasPopulationMode: 1", empty ? "  m_GlyphTable: []" : "  m_GlyphTable:\n  - m_Index: 12\n    m_Metrics:\n      m_Width: 1",
    empty ? "  m_CharacterTable: []" : "  m_CharacterTable:\n  - m_ElementType: 1\n    m_Unicode: 65",
    "  m_AtlasTextures:", "  - {fileID: 345}", "  m_AtlasTextureIndex: 0", "  m_ClearDynamicDataOnBuild: 1", "  m_AtlasWidth: 2", "  m_AtlasHeight: 2",
    empty ? "  m_UsedGlyphRects: []" : "  m_UsedGlyphRects:\n  - m_X: 0", "  m_FreeGlyphRects:", empty ? "  - m_X: 0" : "  - m_X: 1",
    "    m_Y: 0", "    m_Width: 1", "    m_Height: 1", "  m_FontFeatureTable:", "--- !u!28 &345", "Texture2D:",
    empty ? "  m_Width: 1\n  m_Height: 1\n  m_CompleteImageSize: 1" : "  m_Width: 2\n  m_Height: 2\n  m_CompleteImageSize: 4",
    "  m_TextureFormat: 1", empty ? "  image data: 1\n  _typelessdata: 00" : "  image data: 4\n  _typelessdata: ff000000", "",
  ].join("\n");
  const base = font(false), cleared = font(true);
  expect(clearedDynamicFont(base, cleared.replace("m_AtlasHeight: 2", "m_AtlasHeight: 1"))).toBe(false);
  expect(clearedDynamicFont(base, cleared.replace("_typelessdata: 00", "_typelessdata: ff"))).toBe(false);
  expect(clearedDynamicFont(base.replace("fileID: 345", "fileID: 999"), cleared.replace("fileID: 345", "fileID: 999"))).toBe(false);
  await withCheckout(base, cleared, async ({ cwd, commit, file, archive, backup }) => {
    const verify = () => {};
    await expect(restoreTrackedEditorModifications(cwd, commit, archive, { verify: () => { throw new Error("busy"); } })).rejects.toThrow("busy");
    expect(readFileSync(file, "utf8")).toBe(cleared);
    expect(await restoreTrackedEditorModifications(cwd, commit, archive, { verify })).toEqual([es3]);
    expect(readFileSync(backup, "utf8")).toBe(cleared);
    expect(readFileSync(file, "utf8")).toBe(base);
    writeFileSync(file, cleared + "  m_Unexpected: 42\n");
    expect(await restoreTrackedEditorModifications(cwd, commit, archive, { verify })).toEqual([]);
    expect(readFileSync(file, "utf8")).toContain("m_Unexpected");
  });
}, 30_000);

it.each([
  ["adds assemblies", original, asset(["Core.Runtime", "Feature.New", "Feature.Old", "Zebra.Runtime"])],
  ["removes assemblies", original, asset(["Core.Runtime"])],
  ["adds and removes arbitrary assemblies", original, updated],
  ["reorders assemblies", original, asset(["Zebra.Runtime", "Feature.Old", "Core.Runtime"])],
  ["refreshes the previously blocked list", asset(["CutsceneEngine", "CutsceneEngine.Samples", "MagicWarrior.Runtime"]),
    asset(["CutsceneEngine", "MagicWarrior.Runtime", "MagicWarrior.Steal.PlayModeTests"])],
  ["populates an empty list", asset([]), asset(["2D.Sample", "Editor Tools Runtime", "My_Game.Runtime-Tests", "项目.Runtime"])],
  ["handles an indented sequence", asset(["Core.Runtime"], "      "), asset(["Feature.New"], "      ")],
  ["preserves the exact Editor bytes with CRLF", original, updated.replaceAll("\n", "\r\n")],
])("backs up and restores ES3 when the Editor %s", async (_label, base, changed) => {
  await withCheckout(base, changed, async ({ cwd, commit, file, archive, backup, git }) => {
    await restoreRegeneratedUnityFiles(cwd, commit, archive);
    expect(readFileSync(backup, "utf8")).toBe(changed);
    expect(readFileSync(file, "utf8")).toBe(base);
    expect(git("status", "--short")).toBe("");
  });
});

it.each([
  ["a setting before the list", updated.replace("typeChecking: 1", "typeChecking: 0")],
  ["a setting after the list", updated.replace("showAdvancedSettings: 0", "showAdvancedSettings: 1")],
  ["a setting outside settings", updated.replace("logErrors: 1", "logErrors: 0")],
  ["an empty generated list", asset([])],
  ["a duplicate assembly", asset(["Core.Runtime", "Core.Runtime"])],
  ["a non-scalar list entry", asset(["[Core.Runtime, Feature.New]"])],
  ["an inline comment", asset(["Core.Runtime # comment"])],
  ["trailing whitespace in the last name", asset(["Feature.New "])],
  ["mixed sequence indentation", updated.replace("    - Feature.New", "      - Feature.New")],
  ["an inline list", updated.replace(/    assemblyNames:\n(?:    - .*\n)+/, "    assemblyNames: [Core.Runtime, Feature.New]\n")],
  ["a duplicate assemblyNames field", updated.replace("    showAdvancedSettings: 0", "    assemblyNames:\n    - Other.Runtime\n    showAdvancedSettings: 0")],
  ["a field placed outside the ES3 settings", updated.replace("  settings:\n", "  unrelated:\n")],
])("preserves the worktree when ES3 has %s", async (_label, changed) => {
  await withCheckout(original, changed, async ({ cwd, commit, file, archive, backup, git }) => {
    await restoreRegeneratedUnityFiles(cwd, commit, archive);
    expect(existsSync(backup)).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(changed);
    expect(git("status", "--short")).toContain("ES3Defaults.asset");
  });
});

it("leaves a staged assembly change and its index intact", async () => {
  await withCheckout(original, updated, async ({ cwd, commit, file, archive, backup, git }) => {
    git("add", "--", es3);
    await restoreRegeneratedUnityFiles(cwd, commit, archive);
    expect(existsSync(backup)).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(updated);
    expect(git("diff", "--cached", "--name-only")).toBe(es3);
  });
});

it("leaves the worktree intact if the expected commit is stale", async () => {
  await withCheckout(original, updated, async ({ cwd, file, archive, backup }) => {
    await expect(restoreRegeneratedUnityFiles(cwd, "0".repeat(40), archive)).rejects.toThrow("验收提交已变化");
    expect(existsSync(backup)).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(updated);
  });
});

it("keeps the edited file when an existing backup differs", async () => {
  await withCheckout(original, updated, async ({ cwd, commit, file, archive, backup }) => {
    mkdirSync(dirname(backup), { recursive: true });
    writeFileSync(backup, "older evidence");
    await expect(restoreRegeneratedUnityFiles(cwd, commit, archive)).rejects.toThrow(/EEXIST/);
    expect(readFileSync(backup, "utf8")).toBe("older evidence");
    expect(readFileSync(file, "utf8")).toBe(updated);
  });
});

it("resumes recovery if the exact bytes were already backed up", async () => {
  await withCheckout(original, updated, async ({ cwd, commit, file, archive, backup, git }) => {
    mkdirSync(dirname(backup), { recursive: true });
    writeFileSync(backup, updated);
    await restoreRegeneratedUnityFiles(cwd, commit, archive);
    await restoreRegeneratedUnityFiles(cwd, commit, archive);
    expect(readFileSync(backup, "utf8")).toBe(updated);
    expect(readFileSync(file, "utf8")).toBe(original);
    expect(git("status", "--short")).toBe("");
  });
});

it("backs up and restores arbitrary Editor-modified tracked assets while keeping untracked and staged files intact", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amo-tracked-editor-mod-"));
  const cwd = join(dir, "worktree");
  const matRel = "Assets/_Art/Materials/card04.mat";
  const matFile = join(cwd, matRel);
  const archive = join(dir, "recovery", "editor-modified");
  const git = (...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", windowsHide: true }).trim();
  try {
    mkdirSync(dirname(matFile), { recursive: true });
    git("init", "-q");
    git("config", "core.autocrlf", "false");
    writeFileSync(matFile, "_Color: {r: 1, g: 1, b: 1, a: 1}\n");
    git("add", "--", matRel);
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", "commit", "-qm", "baseline");
    const commit = git("rev-parse", "HEAD");
    const editorChanged = "_Color: {r: 0.8679245, g: 0.7168005, b: 0.6345674, a: 1}\n";
    writeFileSync(matFile, editorChanged);
    writeFileSync(join(cwd, "Assets", "untracked.txt"), "keep-me");
    const restored = await restoreTrackedEditorModifications(cwd, commit, archive);
    expect(restored).toEqual([matRel]);
    expect(readFileSync(join(archive, matRel), "utf8")).toBe(editorChanged);
    expect(JSON.parse(readFileSync(join(dir, "recovery", "editor-modified.json"), "utf8"))).toMatchObject({ commit, paths: [matRel] });
    expect(readFileSync(matFile, "utf8")).toBe("_Color: {r: 1, g: 1, b: 1, a: 1}\n");
    expect(readFileSync(join(cwd, "Assets", "untracked.txt"), "utf8")).toBe("keep-me");
    expect(git("status", "--short")).toBe("?? Assets/untracked.txt");
  } finally { removeTempDir(dir); }
});
