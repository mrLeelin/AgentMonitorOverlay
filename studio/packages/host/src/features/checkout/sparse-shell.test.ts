import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { removeTempDir } from "@amo-studio/testkit";
import { Store } from "../../store/store.js";
import { rememberDirectWorktree } from "./registry.js";
import { guardSparsePaths, sparseCommandProblem, unityRoots } from "./sparse-unity.js";
import { unityRoots as localEditorRoots } from "../unityproject/unity-project.js";
import { codexAgentShell, guardAgentShell } from "../../host-runtimes.js";

it("blocks whole Unity directories before checkout and guards the sparse shell without changing Host PATH", async () => {
  const root = mkdtempSync(join(tmpdir(), "amo sparse "));
  const cwd = join(root, "repo");
  const store = new Store(join(root, "studio.db"));
  try {
    const dir = join(cwd, "Game", "ProjectSettings");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "ProjectVersion.txt"), "m_EditorVersion: 6000.3.6f1");
    const git = (...args: string[]) => execFileSync("git", args, { cwd, windowsHide: true, encoding: "utf8" });
    git("init", "-q");
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "baseline");
    git("read-tree", "--empty");
    expect(unityRoots(cwd)).toEqual(["Game"]);
    // The sparse guard needs only the tracked version marker. A local editor also needs the package manifest.
    expect(localEditorRoots(cwd)).toEqual([]);
    mkdirSync(join(cwd, "Game", "Packages"));
    writeFileSync(join(cwd, "Game", "Packages", "manifest.json"), "{}");
    expect(localEditorRoots(cwd).map(path => path.replaceAll("\\", "/").split("/").at(-1))).toEqual(["Game"]);
    expect(() => guardSparsePaths(cwd, "", ["Game"])).toThrow(/整个 Unity/);
    expect(() => guardSparsePaths(cwd, "Game", ["ASSETS/"])).toThrow(/整个 Assets/);
    guardSparsePaths(cwd, "", ["Game/Assets/UI", "Game/Assets.meta"]);
    if (process.platform !== "win32") return;
    const project = store.addWorkspace({ name: "fixture", path: cwd });
    const env = { ...process.env };
    expect(codexAgentShell(store, cwd)["shell_environment_policy.set.PATH"]).toContain("agent-tools");
    rememberDirectWorktree(store, { checkout: cwd, directory: root, cwd, sparse: true }, project, "task", "task");
    expect(sparseCommandProblem(store, cwd, "git status; & 'C:/Program Files/Git/cmd/git.exe' sparse-checkout add -- '/Game/'")).toContain("共享 Unity");
    expect(sparseCommandProblem(store, cwd, "& 'C:/Unity/Editor/Unity.exe' -batchmode -projectPath Game")).toContain("共享 Unity");
    expect(sparseCommandProblem(store, cwd, "git sparse-checkout add -- '/Game/Assets/UI/'")).toBeUndefined();
    expect(sparseCommandProblem(store, cwd, "git sparse-checkout list; git config core.sparseCheckout")).toBeUndefined();
    guardAgentShell(store, cwd, env);
    expect(codexAgentShell(store, cwd)["shell_environment_policy.set.PATH"]).toContain("sparse-tools");
    expect(process.env.PATH).not.toContain(root);
    const shell = (command: string) => spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command + "; exit $LASTEXITCODE"], { env, cwd, windowsHide: true, encoding: "utf8" });
    expect(shell("(Get-Command unity.exe).Source").stdout).toContain("sparse-tools");
    expect(shell("(Get-Command git.exe).Source").stdout).toContain("sparse-tools");
    for (const command of ["git sparse-checkout add -- '/Game/' '/Doc/ai/'", "git sparse-checkout set --no-cone -- '/Game/Assets/'", "git sparse-checkout disable", "git config core.sparseCheckout false", "unity open ./Game", "unity.exe -batchmode -projectPath ./Game"]) {
      expect(shell(command).status, command).toBe(64);
    }
    const result = shell("git -C '" + cwd + "' rev-parse HEAD");
    expect(result.stdout.trim(), result.stderr).toBe(git("rev-parse", "HEAD").trim());
    expect(shell("git sparse-checkout set --no-cone -- '/Game/Assets/UI/'").status).toBe(0);
    expect(shell("git sparse-checkout add -- '/Game/Assets/Art/'").status).toBe(0);
  } finally {
    store.close();
    await removeTempDir(root);
  }
}, 30000);
