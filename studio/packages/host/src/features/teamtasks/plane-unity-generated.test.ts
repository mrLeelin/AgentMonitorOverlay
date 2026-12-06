import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import { expect, it } from "vitest";
import { restoreRegeneratedUnityFiles } from "./plane-unity-generated.js";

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
}) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "amo-es3-generated-"));
  const cwd = join(dir, "worktree"), file = join(cwd, es3), archive = join(dir, "backup"), backup = join(archive, es3);
  const git = (...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", windowsHide: true }).trim();
  try {
    mkdirSync(dirname(file), { recursive: true });
    git("init", "-q");
    git("config", "core.autocrlf", "false");
    writeFileSync(file, base);
    git("add", "--", es3);
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", "commit", "-qm", "baseline");
    const commit = git("rev-parse", "HEAD");
    writeFileSync(file, changed);
    await test({ cwd, commit, file, archive, backup, git });
  } finally { removeTempDir(dir); }
}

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
