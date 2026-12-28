import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Store } from "../../store/store.js";
import { HostError } from "../../core/shared.js";
import { sharedUnityDevelopmentTree, SHARED_UNITY_REASON, sparseCommandProblem, sparseUnityRoots, SPARSE_UNITY_REASON } from "./sparse-unity.js";
import { shellWorktree, type DirectWorktree } from "./registry.js";

const scopeReason = "这棵工作树使用项目检出规则。请用 task_worktree_preview 预览，再用 task_worktree_add_paths 追加文件，或在工作树详情操作。";

function usesPolicy(record: DirectWorktree | undefined) {
  return !!(record && record.sparse && (record.scopeGuard || record.sparseState?.policy));
}

// The shell preview and the Windows launcher share the same verbs. Git options precede
// the command, and config --get can take a second positional argument as a read filter.
const optionValues = ["-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix"];
const sparseWrites = ["set", "add", "init", "disable", "reapply"];
const configKeys = ["core.sparsecheckout", "core.sparsecheckoutcone"];
const configReads = ["get", "list", "--get", "--get-all", "--get-regexp", "--get-urlmatch", "--get-color", "--get-colorbool", "--list", "-l"];
const configWrites = ["set", "unset", "--unset", "--unset-all", "--add", "--replace-all"];

function changesSparseConfig(args: string[]) {
  const key = args.findIndex(a => configKeys.includes(a.split("=")[0]!));
  if (key < 0) return false;
  const options = args.slice(0, key);
  if (options.some(a => configReads.includes(a))) return false;
  return key + 1 < args.length || args[key]!.includes("=") || options.some(a => configWrites.includes(a));
}

function overridesSparseConfig(option: string, next?: string): boolean {
  let target: string | undefined;
  if (option === "-c" || option === "--config-env") target = next;
  else if (option.startsWith("-c") && option.length > 2) target = option.slice(2);
  else if (option.startsWith("--config-env=")) target = option.slice("--config-env=".length);
  return !!target && configKeys.includes(target.split("=")[0]!);
}

export function checkoutCommandProblem(store: Store, cwd?: string, command?: string | null): string | undefined {
  if (!command || !/sparse-checkout|core\.sparsecheckout/i.test(command)) return sparseCommandProblem(store, cwd, command);
  const record = shellWorktree(store, cwd);
  const scoped = usesPolicy(record);
  let unityRootsCache: string[] | undefined;
  const hasUnity = () => (unityRootsCache ??= sparseUnityRoots(record)).length > 0;
  // A quoted search string or directory may itself contain a shell separator.
  for (const part of command.match(/(?:"[^"]*"|'[^']*'|[^"';|&\r\n])+/g) ?? []) {
    const words = (part.toLowerCase().match(/"[^"]*"|'[^']*'|[^\s"']+/g) ?? []).map(word => word.replace(/^["']|["']$/g, ""));
    if (/(?:^|[\\/])(?:powershell|pwsh|cmd|bash|sh)(?:\.exe)?$/.test(words[0] ?? "")) {
      const flag = words.findIndex(word => /^(?:-command|-c|-lc|\/c)$/.test(word));
      const script = flag >= 0 && words[flag + 1];
      if (script && /\s/.test(script)) {
        const problem = checkoutCommandProblem(store, cwd, script);
        if (problem) return problem;
        continue;
      }
    }
    let i = words.findIndex(word => /(?:^|[\\/])git(?:\.exe)?$/.test(word));
    if (i >= 0) {
      for (i++; words[i]?.startsWith("-"); i++) {
        const opt = words[i]!;
        const next = optionValues.includes(opt) ? words[++i] : undefined;
        if (overridesSparseConfig(opt, next)) {
          if (scoped) return scopeReason;
          if (hasUnity()) return SPARSE_UNITY_REASON;
        }
      }
      const redirect = words.findIndex(word => /^\d*>/.test(word));
      if (words[i] === "config" && changesSparseConfig(words.slice(i + 1, redirect < 0 ? undefined : redirect))) {
        if (scoped) return scopeReason;
        if (hasUnity()) return SPARSE_UNITY_REASON;
      }
      if (words[i] !== "sparse-checkout") continue;
      if (scoped && sparseWrites.includes(words[i + 1] ?? "")) return scopeReason;
    }
    const problem = sparseCommandProblem(store, cwd, part);
    if (problem) return problem;
  }
}

const csStrings = (values: string[]) => "new[]{" + values.map(value => JSON.stringify(value)).join(",") + "}";

// Full-access model shells can run without an approval callback. Use a per-process PATH, never a user
// profile or a repo hook. A native console entry preserves pipes, binary Git output and quoted arguments
// without routing them through cmd.exe. The shared runner and the Host keep their original environment.
const shim = String.raw`using System;
using System.Diagnostics;
using System.IO;
using System.Linq;

class SparseCommand {
    static bool Broad(string input) {
        var path = input.Replace('\\','/').Trim('/').ToLowerInvariant();
        if (path == "" || path == "." || path == "--stdin" || path.IndexOfAny(new[]{'*','?','['}) >= 0) return true;
        while (path.StartsWith("./")) path = path.Substring(2);
        if (path.Length == 0 || path.Split('/').Contains("..")) return true;
        foreach (var asset in Environment.GetEnvironmentVariable("AMO_SPARSE_ASSETS").Split('|')) {
            if (asset == path || asset.StartsWith(path + "/", StringComparison.Ordinal)) return true;
        }
        return false;
    }
    static bool OverridesSparseConfig(string opt, string next) {
        var keys = ${csStrings(configKeys)};
        string target = null;
        if (opt == "-c" || opt == "--config-env") target = next;
        else if (opt.StartsWith("-c") && opt.Length > 2) target = opt.Substring(2);
        else if (opt.StartsWith("--config-env=")) target = opt.Substring("--config-env=".Length);
        return target != null && keys.Contains(target.Split('=')[0]);
    }
    static bool Deny(string tool, string[] args) {
        if (tool == "unity") return !args.Contains("--help") && !args.Contains("--version") &&
            !new[]{"help","version","list","status"}.Contains(args.FirstOrDefault());
        int index = 0;
        for (; index < args.Length && args[index].StartsWith("-"); index++) {
            var opt = args[index];
            string next = null;
            if (${csStrings(optionValues)}.Contains(opt))
                next = index + 1 < args.Length ? args[++index] : null;
            if (OverridesSparseConfig(opt, next)) return true;
        }
        if (index >= args.Length) return false;
        if (args[index] == "config") {
            var keys = ${csStrings(configKeys)};
            var options = args.Skip(index + 1).TakeWhile(a => !keys.Contains(a.Split('=')[0])).ToArray();
            int key = index + 1 + options.Length;
            if (key >= args.Length || options.Any(a => ${csStrings(configReads)}.Contains(a))) return false;
            return key + 1 < args.Length || args[key].Contains("=") || options.Any(a => ${csStrings(configWrites)}.Contains(a));
        }
        if (args[index] == "sparse-checkout" && index + 1 < args.Length) {
            var action = args[index + 1];
            if (Environment.GetEnvironmentVariable("AMO_SPARSE_SCOPED") == "1" && ${csStrings(sparseWrites)}.Contains(action)) return true;
            if (action == "disable" || action == "init") return true;
            if (action == "add" || action == "set") {
                var paths = args.Skip(index + 2).Where(a => a != "--" && a != "--no-cone" && a != "--no-sparse-index").ToArray();
                return paths.Length == 0 || paths.Any(a => a.StartsWith("--") || Broad(a));
            }
        }
        return false;
    }
    static int Main(string[] args) {
        var self = typeof(SparseCommand).Assembly.Location;
        var tool = Path.GetFileNameWithoutExtension(self).ToLowerInvariant();
        if (Deny(tool, args.Select(a => a.ToLowerInvariant()).ToArray())) {
            Console.Error.WriteLine(Environment.GetEnvironmentVariable("AMO_SPARSE_REASON"));
            return 64;
        }
        var path = Environment.GetEnvironmentVariable("PATH").Split(';')
            .Where(d => d.Length > 0 && !String.Equals(d.Trim('"').TrimEnd('\\'), Path.GetDirectoryName(self), StringComparison.OrdinalIgnoreCase)).ToArray();
        var exe = path.Select(d => Path.Combine(d.Trim('"'), tool + ".exe")).FirstOrDefault(p => Path.IsPathRooted(p) && File.Exists(p));
        if (exe == null) { Console.Error.WriteLine(tool + ".exe not found on PATH"); return 127; }
        var raw = Environment.CommandLine;
        int end = raw[0] == '"' ? raw.IndexOf('"', 1) + 1 : raw.IndexOfAny(new[]{' ', '\t'});
        var info = new ProcessStartInfo(exe, end > 0 ? raw.Substring(end).TrimStart() : "") { UseShellExecute = false };
        info.EnvironmentVariables["PATH"] = String.Join(";", path);
        using (var child = Process.Start(info)) { child.WaitForExit(); return child.ExitCode; }
    }
}`;

export function guardShellEnv(store: Store, cwd: string | undefined, env: NodeJS.ProcessEnv) {
  if (process.platform !== "win32" || !cwd || store.path === ":memory:") return;
  const record = shellWorktree(store, cwd);
  const roots = sparseUnityRoots(record);
  const scoped = usesPolicy(record);
  const shared = !roots.length && sharedUnityDevelopmentTree(store, record);
  if (!roots.length && !scoped && !shared) return;
  // Do not shadow Git for full shared Unity trees. Keep the launcher caches separate.
  const gitGuard = !!roots.length || scoped;
  const unityGuard = !!roots.length || shared;
  const tools = gitGuard ? unityGuard ? "unity" : "git" : "unity-only";
  const dir = resolve(dirname(store.path), "sparse-tools", createHash("sha256").update(shim + tools).digest("hex").slice(0, 16));
  const git = join(dir, "git.exe"), unity = join(dir, "unity.exe");
  if ((gitGuard && !existsSync(git)) || (unityGuard && !existsSync(unity))) {
    try {
      mkdirSync(dir, { recursive: true });
      const file = join(dir, "SparseCommand.cs");
      writeFileSync(file, shim);
      execFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
        ["/nologo", "/noconfig", "/r:System.Core.dll", "/r:System.dll", "/out:" + (gitGuard ? git : unity), file], { windowsHide: true, timeout: 15000, cwd: dir });
      if (gitGuard && unityGuard) copyFileSync(git, unity);
    } catch { throw new HostError("conflict", "无法准备工作树命令保护，请检查 Windows .NET Framework 和 AMO 数据目录权限。"); }
  }
  const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  env[key] = dir + ";" + (env[key] ?? process.env.PATH ?? "");
  if (gitGuard) {
    env.AMO_SPARSE_ASSETS = roots.map((r) => (r ? r + "/assets" : "assets").toLowerCase()).join("|");
    env.AMO_SPARSE_SCOPED = scoped ? "1" : "0";
  }
  env.AMO_SPARSE_REASON = [scoped && scopeReason, roots.length && SPARSE_UNITY_REASON, shared && SHARED_UNITY_REASON].filter(Boolean).join(" ");
}
