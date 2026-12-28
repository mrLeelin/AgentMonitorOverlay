import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { removeTempDir } from "@amo-studio/testkit";
import { Store } from "../../store/store.js";
import { rememberDirectWorktree } from "./registry.js";
import { guardSparsePaths, sparseCommandProblem, unityRoots } from "./sparse-unity.js";
import { unityRoots as localEditorRoots } from "../unityproject/unity-project.js";
import { agentCommandProblem, codexAgentShell, guardAgentShell } from "../../host-runtimes.js";

// These cases exercise both the command preview and the real Windows launcher. A boolean
// following a --get can be a value pattern, not an instruction to change the checkout.
const gitCases = [
  { deny: false, args: ["config", "core.sparseCheckout"] },
  { deny: false, args: ["config", "--bool", "--get", "core.sparseCheckoutCone"] },
  { deny: false, args: ["config", "--get", "core.sparseCheckout", "true"] },
  { deny: false, args: ["config", "--get-all", "core.sparseCheckoutCone", "false"] },
  { deny: false, args: ["-C", ".", "config", "--get", "core.sparsecheckout", "false"] },
  { deny: false, args: ["config", "get", "--value=false", "core.sparseCheckoutCone"] },
  { deny: false, args: ["config", "--get-regexp", "core.sparsecheckout"] },
  { deny: false, args: ["-c", "color.ui=false", "sparse-checkout", "list"] },
  { deny: false, args: ["sparse-checkout", "check-rules"] },
  { deny: true, args: ["config", "core.sparseCheckoutCone", "false"] },
  { deny: true, args: ["config", "--worktree", "--bool", "core.sparsecheckoutcone", "0"] },
  { deny: true, args: ["config", "--local", "core.sparsecheckout", "no"] },
  { deny: true, args: ["config", "--unset", "core.sparsecheckoutcone"] },
  { deny: true, args: ["config", "--unset-all", "core.sparsecheckout"] },
  { deny: true, args: ["config", "set", "--worktree", "core.sparseCheckoutCone", "off"] },
  { deny: true, args: ["-C", ".", "config", "unset", "core.sparseCheckout"] },
  { deny: true, args: ["-c", "color.ui=false", "config", "core.sparseCheckout", "1"] },
  { deny: true, args: ["sparse-checkout", "reapply"] },
  { deny: true, args: ["sparse-checkout", "disable"] },
  { deny: true, args: ["sparse-checkout", "add", "--", "/data"] },
];

it("keeps project limits on agent Git commands without installing a Unity guard in a non-engine tree", async () => {
  const root = mkdtempSync(join(tmpdir(), "amo sparse policy "));
  const cwd = join(root, "repo");
  const store = new Store(join(root, "studio.db"));
  try {
    mkdirSync(cwd);
    execFileSync("git", ["init", "-q"], { cwd, windowsHide: true });
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "baseline"], { cwd, windowsHide: true });
    execFileSync("git", ["sparse-checkout", "init", "--no-cone"], { cwd, windowsHide: true });
    const project = store.addWorkspace({ name: "fixture", path: cwd });
    rememberDirectWorktree(store, { checkout: cwd, directory: root, cwd, sparse: true, sparseState: { paths: [], policy: { maxFiles: 200 } } }, project, "task", "task");
    for (const command of ["git sparse-checkout set --stdin", "git config core.sparsecheckout false", "git config --get core.sparsecheckout; git sparse-checkout disable",
      "powershell.exe -NoProfile -Command \"git config core.sparseCheckoutCone false\"", "bash -lc 'git sparse-checkout reapply'",
      "& 'C:/Program Files/Git/cmd/git.exe' -C 'path with & spaces' config --worktree 'core.sparseCheckoutCone' 'false'"]) {
      expect(agentCommandProblem(store, cwd, command), command).toContain("task_worktree_add_paths");
    }
    for (const command of ["unity --version", "git status", "git grep 'git config core.sparsecheckout false'", "git grep 'text; git sparse-checkout disable'",
      "pwsh -Command 'git config --get core.sparseCheckout false'", "git config core.sparseCheckoutCone 2>$null"]) {
      expect(agentCommandProblem(store, cwd, command), command).toBeUndefined();
    }
    for (const { args, deny } of gitCases) {
      const preview = agentCommandProblem(store, cwd, ["git", ...args].join(" "));
      expect(!!preview, args.join(" ")).toBe(deny);
    }
    if (process.platform !== "win32") return;
    const env = { ...process.env };
    guardAgentShell(store, cwd, env);
    const dir = env.PATH!.split(";")[0]!;
    const wrapper = join(dir, "git.exe");
    expect(existsSync(join(dir, "unity.exe"))).toBe(false);
    for (const { args, deny } of gitCases) {
      const execute = (exe: string, options: NodeJS.ProcessEnv) => spawnSync(exe, args, { env: options, cwd, windowsHide: true, encoding: "utf8", input: "" });
      const result = execute(wrapper, env);
      if (deny) expect(result.status, args.join(" ")).toBe(64);
      else {
        const direct = execute("git", process.env);
        expect(result.status, args.join(" ")).toBe(direct.status);
        expect(result.stdout, args.join(" ")).toBe(direct.stdout);
      }
    }
    expect(spawnSync(wrapper, ["rev-parse", "HEAD"], { env, cwd, windowsHide: true }).status).toBe(0);
  } finally {
    store.close();
    await removeTempDir(root);
  }
}, 30_000);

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
