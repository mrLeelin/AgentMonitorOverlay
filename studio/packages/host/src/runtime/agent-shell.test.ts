import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import { expect, it } from "vitest";
import { guardModelEnv, modelCommandProblem } from "./agent-shell.js";
import { fileTools } from "./deepseek/tools.js";
import { agentCommandProblem, guardAgentShell } from "../host-runtimes.js";
import { Store } from "../store/store.js";

it("recognizes model invocations without blocking ordinary source inspection", () => {
  for (const command of [
    "$prompt = Get-Content prompt.txt; $prompt | codex exec --ephemeral -s read-only -",
    "Start-Process -FilePath 'C:\\Program Files\\Codex\\codex.exe' -ArgumentList exec",
    "& 'C:/tools/claude.cmd' -p check", "npx -y @openai/codex exec", "node ./bin/codex.js exec",
    "echo ok && GEMINI -p test", "Start-Job { agy -p check }", "dsh", "pi -p review",
    'pwsh -Command "codex exec review"', "bash -c 'claude -p review'",
  ]) expect(modelCommandProblem(command), command).toContain("session_start");
  for (const command of ["git grep 'codex exec'", "rg 'claude|codex' packages", "Get-Command codex", "npm run test", "Get-Content ./codex.ts", "node scripts/nav.mjs --query codex"]) {
    expect(modelCommandProblem(command), command).toBeUndefined();
  }
});

it("blocks direct API shell launches before evaluating any shell input", async () => {
  const store = new Store(":memory:");
  try {
    const shell = fileTools(".", false, store, { agentCommandProblem, guardAgentShell }).find(t => t.name === "shell")!;
    await expect(shell.run({ command: "Start-Process codex -ArgumentList exec" }, new AbortController().signal)).rejects.toThrow("session_start");
    const guarded = fileTools(".", false, store, { agentCommandProblem, guardAgentShell: (owner, cwd, env) => {
      expect(owner).toBe(store);
      expect(cwd).toBe(".");
      expect(env).not.toBe(process.env);
      throw new Error("test guard");
    } }).find(t => t.name === "shell")!;
    await expect(guarded.run({ command: "echo ok" }, new AbortController().signal)).rejects.toThrow("test guard");
  } finally { store.close(); }
});

it("blocks the original pipeline in a shell with no approval callback, leaving Host PATH untouched", async () => {
  const root = mkdtempSync(join(tmpdir(), "amo shell "));
  const hostPath = process.env.PATH;
  try {
    // Only the generated blockers are on PATH. No model can be reached even if the assertion fails.
    const env = { ...process.env, Path: root, PATH: "" };
    guardModelEnv({ path: join(root, "studio.db") }, env);
    if (process.platform === "win32") expect(env.Path).toBeUndefined();
    expect(env.PATH.split(delimiter)[0]).toContain("agent-tools");
    expect(process.env.PATH).toBe(hostPath);
    const win = process.platform === "win32";
    const shell = win ? join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe") : "/bin/sh";
    const run = (cmd: string) => spawnSync(shell, win ? ["-NoProfile", "-NonInteractive", "-Command", cmd + "; exit $LASTEXITCODE"] : ["-c", cmd],
      { env, cwd: root, windowsHide: true, encoding: "utf8", timeout: 10000 });
    for (const command of ["echo review | codex exec --ephemeral -s read-only -", "claude -p review", ...(win ? ["codex.cmd exec", "codex.exe exec"] : [])]) {
      const result = run(command);
      expect(result.status, command + result.stderr).toBe(64);
      expect(result.stderr).toContain("session_start");
    }
  } finally { await removeTempDir(root); }
});
