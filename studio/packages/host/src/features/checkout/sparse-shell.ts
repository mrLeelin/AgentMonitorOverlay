import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Store } from "../../store/store.js";
import { HostError } from "../../core/shared.js";
import { sparseUnityRoots, SPARSE_UNITY_REASON } from "./sparse-unity.js";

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
    static bool Deny(string tool, string[] args) {
        if (tool == "unity") return !args.Contains("--help") && !args.Contains("--version") &&
            !new[]{"help","version","list","status"}.Contains(args.FirstOrDefault());
        int index = Array.IndexOf(args, "sparse-checkout");
        if (index >= 0 && index + 1 < args.Length) {
            var action = args[index + 1];
            if (action == "disable" || action == "init") return true;
            if (action == "add" || action == "set") {
                var paths = args.Skip(index + 2).Where(a => a != "--" && a != "--no-cone" && a != "--no-sparse-index").ToArray();
                return paths.Length == 0 || paths.Any(a => a.StartsWith("--") || Broad(a));
            }
        }
        return args.Contains("config") && args.Any(a => a == "core.sparsecheckout" || a.StartsWith("core.sparsecheckout="))
            && args.Any(a => a == "false" || a == "0" || a == "off" || a == "--unset" || a.EndsWith("=false"));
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
  const roots = sparseUnityRoots(store, cwd);
  if (!roots.length) return;
  const dir = resolve(dirname(store.path), "sparse-tools", createHash("sha256").update(shim).digest("hex").slice(0, 16));
  const git = join(dir, "git.exe"), unity = join(dir, "unity.exe");
  if (!existsSync(git) || !existsSync(unity)) {
    try {
      mkdirSync(dir, { recursive: true });
      const file = join(dir, "SparseCommand.cs");
      writeFileSync(file, shim);
      execFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
        ["/nologo", "/noconfig", "/r:System.Core.dll", "/r:System.dll", "/out:" + git, file], { windowsHide: true, timeout: 15000, cwd: dir });
      copyFileSync(git, unity);
    } catch { throw new HostError("conflict", "无法准备稀疏树命令保护，请检查 Windows .NET Framework 和 AMO 数据目录权限。"); }
  }
  const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  env[key] = dir + ";" + (env[key] ?? process.env.PATH ?? "");
  env.AMO_SPARSE_ASSETS = roots.map((r) => (r ? r + "/assets" : "assets").toLowerCase()).join("|");
  env.AMO_SPARSE_REASON = SPARSE_UNITY_REASON;
}
