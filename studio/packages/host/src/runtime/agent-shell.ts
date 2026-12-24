import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { HostError } from "../core/shared.js";
import type { Store } from "../store/store.js";

const models = ["codex", "claude", "agy", "antigravity", "gemini", "dsh", "deepseek", "pi", "opencode"];
const reason = "禁止自行启动模型进程。请通过 AMO session_start 派工，点名模型直接填 model。无法启动时请报告原因。";
const executable = new RegExp("^(?:" + models.join("|") + ")(?:\\.(?:exe|cmd|bat|ps1|js|mjs|cjs))?$", "i");

// Check the executable position only. Searching or editing instructions that mention a CLI is legitimate.
export function modelCommandProblem(command?: string | null): string | undefined {
  if (!command) return;
  let expecting = true;
  const tokens = command.match(/"[^"]*"|'[^']*'|[;\r\n|&({]|[^\s;\r\n|&({"']+/g) ?? [];
  for (const [i, token] of tokens.entries()) {
    if (/^[;\r\n|&({]$/.test(token)) { expecting = true; continue; }
    if (!expecting) continue;
    const word = token.replace(/^["']|["']$/g, "");
    const name = word.split(/[\\/]/).pop()!.toLowerCase();
    if (executable.test(name) || /^@(?:openai\/codex|anthropic-ai\/claude-code|google\/gemini-cli)(?:@.*)?$/i.test(word)) return reason;
    if (/^(?:-command|-c|\/c|\/k)$/i.test(word) && /^["']/.test(tokens[i + 1] ?? "")) {
      if (modelCommandProblem(tokens[i + 1]!.slice(1, -1))) return reason;
    }
    if (/^(?:start-process|start|call|exec|env|command|nohup|npx|node|cmd|powershell|pwsh|bash|sh)(?:\.exe)?$/.test(name)) continue;
    if (/^(?:-filepath|-command|-file|-c|\/c|\/k|--yes|-y|-nop|-noprofile|-noninteractive|--|\$?\w+=.*|=)$/i.test(word)) continue;
    if (word.startsWith("$") && tokens[i + 1] === "=") continue;
    expecting = false;
  }
}

// Fully trusted ACP shells need not ask the Host for approval. Shadow CLI names only in the
// agent's PATH, after AMO has resolved its own launcher. Never change the Host or terminal PATH.
const message = "AMO: model processes are blocked. Use session_start with model, or report the failure.";
const source = 'class BlockModel { static int Main() { System.Console.Error.WriteLine("' + message + '"); return 64; } }';
const version = createHash("sha256").update(source).digest("hex").slice(0, 16);
let blocker: Buffer | undefined;

function prepare(dir: string) {
  mkdirSync(dir, { recursive: true });
  for (const name of models) {
    const path = join(dir, name);
    if (process.platform !== "win32") {
      if (!existsSync(path)) writeFileSync(path, "#!/bin/sh\necho '" + message + "' >&2\nexit 64\n", { mode: 0o755 });
      continue;
    }
    if (!existsSync(path + ".cmd")) writeFileSync(path + ".cmd", "@echo " + message + " 1>&2\r\n@exit /b 64\r\n");
    if (!existsSync(path + ".ps1")) writeFileSync(path + ".ps1", "[Console]::Error.WriteLine('" + message + "')\r\nexit 64\r\n");
    if (existsSync(path + ".exe")) continue;
    if (!blocker) {
      const file = join(dir, "BlockModel.cs");
      writeFileSync(file, source);
      execFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
        ["/nologo", "/noconfig", "/out:" + path + ".exe", file], { cwd: dir, windowsHide: true, timeout: 15000 });
      blocker = readFileSync(path + ".exe");
    } else writeFileSync(path + ".exe", blocker);
  }
}

export function guardModelEnv(store: Pick<Store, "path">, env: NodeJS.ProcessEnv) {
  if (store.path === ":memory:") return;
  const dir = resolve(dirname(store.path), "agent-tools", version);
  try { prepare(dir); }
  catch { throw new HostError("conflict", "无法准备模型命令保护，请检查 Windows .NET Framework 和 AMO 数据目录权限。"); }
  // Node uses the first key in lexical order on Windows. A second Path can silently drop a guard.
  const path = env.PATH ?? env.Path ?? process.env.PATH ?? process.env.Path ?? "";
  if (process.platform === "win32") {
    for (const key of Object.keys(env)) if (key !== "PATH" && key.toUpperCase() === "PATH") delete env[key];
  }
  env.PATH = dir + delimiter + path;
}
