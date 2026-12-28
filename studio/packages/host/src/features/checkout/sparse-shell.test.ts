import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { removeTempDir } from "@amo-studio/testkit";
import { Store } from "../../store/store.js";
import { registerPlaneSharedTree, registerPlaneSharedUnity } from "../../store/plane-bot.js";
import { bindUnityTestPlugin } from "../unity/plugin.test-support.js";
import { recordedWorktreeAt, rememberDirectWorktree } from "./registry.js";
import { guardSparsePaths, SHARED_UNITY_REASON, sparseCommandProblem, unityRoots } from "./sparse-unity.js";
import { guardShellEnv } from "./sparse-shell.js";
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
  { deny: true, args: ["-c", "core.sparseCheckout=false", "read-tree", "-mu", "HEAD"] },
  { deny: true, args: ["-c", "core.sparseCheckoutCone=true", "status"] },
  { deny: true, args: ["-ccore.sparseCheckout=false", "checkout", "--", "."] },
  { deny: true, args: ["--config-env=core.sparseCheckout=AMO_SPARSE_ENV", "status"] },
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
    const child = join(cwd, "src");
    mkdirSync(child);
    expect(agentCommandProblem(store, child, "git sparse-checkout disable")).toContain("task_worktree_add_paths");
    expect(recordedWorktreeAt(store, child)).toBeUndefined();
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

it("protects the approved full Unity development tree even with the plugin disabled, without imposing sparse Git rules", async () => {
  const root = mkdtempSync(join(tmpdir(), "amo-order-"));
  const store = new Store(join(root, "studio.db"));
  const plugin = bindUnityTestPlugin(store);
  try {
    const repo = join(root, "project"), directory = join(root, "order"), checkout = join(directory, "worktree");
    const cwd = join(checkout, "Game");
    mkdirSync(join(repo, "Game", "ProjectSettings"), { recursive: true });
    writeFileSync(join(repo, "Game", "ProjectSettings", "ProjectVersion.txt"), "m_EditorVersion: 6000.3.6f1\n");
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=AMO test", "-c", "user.email=amo@example.test", "-c", "commit.gpgsign=false", ...args],
      { cwd: repo, windowsHide: true, encoding: "utf8" }).trim();
    git("init", "-q");
    git("add", ".");
    git("commit", "-qm", "baseline");
    const head = git("rev-parse", "HEAD");
    git("worktree", "add", "-q", "--detach", checkout, head);
    const project = store.addWorkspace({ name: "Game", path: join(repo, "Game") });
    const task = store.createTask({ title: "共享开发树", workspaceId: project.id, lead: true });
    const now = new Date().toISOString();
    store.db.prepare(`INSERT INTO plane_bot_jobs (id, request_id, source, viewer_id, item_id, bot_id, workspace_id, prompt, item_data,
      root_task_id, approved_plan_hash, approved_at, use_worktree, checkout_mode)
      VALUES ('job', 'request', 'fixture', 'user', 'item', 'bot', ?, '', '{}', ?, 'v1', ?, 1, 'full')`).run(project.id, task.id, now);
    store.db.prepare(`INSERT INTO plane_bot_approvals (job_id, plan_hash, operation_id, plan, base_commit, workspace_id, project_path, target, approved_at)
      VALUES ('job', 'v1', 'approve', '{}', ?, ?, ?, '{}', ?)`).run(head, project.id, project.path, now);
    registerPlaneSharedTree(store, task.id);
    const tree = { directory, checkout, cwd };
    const launch = "Unity.exe -batchmode -projectPath .";
    rememberDirectWorktree(store, tree, project, task.id, "plane");
    expect(agentCommandProblem(store, cwd, launch)).toBeUndefined();
    registerPlaneSharedUnity(store, task.id);
    expect(agentCommandProblem(store, cwd, launch)).toBe(SHARED_UNITY_REASON);
    await plugin.manager.change("unity", { action: "disable" });
    expect(plugin.manager.enabled("unity")).toBe(false);
    for (const command of [launch, "unity open .", "& 'C:/Program Files/Unity/Editor/Unity.exe' -projectPath .",
      'cmd /c "C:/Program Files/Unity/Editor/Unity.exe" -batchmode -projectPath .',
      "Start-Process -FilePath 'C:/Program Files/Unity/Editor/Unity.exe' -ArgumentList '-batchmode'", 'pwsh -Command "unity open ."']) {
      expect(agentCommandProblem(store, cwd, command), command).toBe(SHARED_UNITY_REASON);
    }
    for (const command of ["git sparse-checkout disable", "git config core.sparseCheckout false", "git grep 'Unity.exe -batchmode'",
      "unity --version", "unity status", "unity --help", "Write-Output 'unity open .'"]) {
      expect(agentCommandProblem(store, cwd, command), command).toBeUndefined();
    }
    expect(agentCommandProblem(store, project.path, launch)).toBeUndefined();
    // The physical checkout can be on another volume. Its AMO registration keeps the
    // user's logical path for the assigned subproject; sibling applications stay separate.
    const alias = join(root, "logical"), other = join(checkout, "GameTools"), nested = join(cwd, "Assets", "UI");
    mkdirSync(nested, { recursive: true });
    mkdirSync(other);
    symlinkSync(directory, alias, process.platform === "win32" ? "junction" : "dir");
    symlinkSync(other, join(cwd, "outside"), process.platform === "win32" ? "junction" : "dir");
    const logical = join(alias, "worktree", "Game");
    rememberDirectWorktree(store, { ...tree, directory: alias, cwd: logical, storage: { directory, volumeId: "fixture" } }, project, task.id, "plane");
    for (const location of [logical, cwd, nested, join(logical, "Assets", "UI"), join(logical, "not-created-yet")]) {
      expect(agentCommandProblem(store, location, launch), location).toBe(SHARED_UNITY_REASON);
    }
    for (const location of [checkout, other, join(alias, "worktree", "GameTools"), join(logical, "outside")]) {
      expect(agentCommandProblem(store, location, launch), location).toBeUndefined();
    }
    if (process.platform === "win32") {
      // No real Editor is on this test PATH, even if a guard regression allowed an invocation.
      const env: NodeJS.ProcessEnv = { ...process.env, PATH: join(root, "no-editor") };
      guardShellEnv(store, join(logical, "Assets", "UI"), env);
      const dir = env.PATH!.split(";")[0]!;
      expect(existsSync(join(dir, "git.exe"))).toBe(false);
      expect(env.AMO_SPARSE_SCOPED).toBeUndefined();
      const wrapper = join(dir, "unity.exe");
      expect(existsSync(wrapper)).toBe(true);
      expect(spawnSync(wrapper, ["-batchmode", "-projectPath", "."], { env, cwd, windowsHide: true }).status).toBe(64);
      expect(spawnSync(wrapper, ["--version"], { env, cwd, windowsHide: true }).status).toBe(127);
    }
    rememberDirectWorktree(store, tree, project, task.id, "lead");
    expect(agentCommandProblem(store, cwd, launch)).toBeUndefined();
    rememberDirectWorktree(store, tree, project, task.id, "task");
    expect(agentCommandProblem(store, cwd, launch)).toBeUndefined();
    rememberDirectWorktree(store, tree, { ...project, id: "another" }, task.id, "plane");
    expect(agentCommandProblem(store, cwd, launch)).toBeUndefined();
    const plain = {};
    guardShellEnv(store, cwd, plain);
    expect(plain).toEqual({});
  } finally {
    await plugin.stop();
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
    expect(sparseCommandProblem(store, join(cwd, "Game", "ProjectSettings"), "Unity.exe -batchmode -projectPath ..")).toContain("共享 Unity");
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
