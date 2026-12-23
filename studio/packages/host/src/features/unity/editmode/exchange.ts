import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { HostError } from "../../../core/shared.js";
import type { Planned } from "../../verification/samples.js";
import { compareSamples } from "../../verification/samples.js";
import { editorResourceId } from "../../verification/editor-usage.js";

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
export const planDigest = (plan: Planned[]) => sha(JSON.stringify(plan));
export function exchangeFolder(project: string) {
  const root = realpathSync.native(tmpdir());
  let path = root;
  for (const part of ["AMO-EditMode", editorResourceId(project)]) {
    path = join(path, part);
    if (!existsSync(path)) mkdirSync(path, { mode: 0o700 });
    if (!lstatSync(path).isDirectory() || relative(path, realpathSync.native(path))) throw new HostError("conflict", "测试交换目录不安全。");
  }
  return path;
}

function read(file: string) {
  if (!existsSync(file) || !lstatSync(file).isFile() || lstatSync(file).size > 512000) throw new HostError("conflict", "缺少本次完整的原始测试记录。");
  try { return JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")); }
  catch { throw new HostError("conflict", "测试记录格式无效。"); }
}

export function publishInputs(project: string, runId: string, method: string, plan: Planned[]) {
  const dir = exchangeFolder(project);
  const samples = JSON.stringify({ items: plan.map(({ input }, id) => ({ id, input })) });
  const descriptor = { runId, method, project: editorResourceId(project), expires: Date.now() + 600000, samples, digest: sha(samples) };
  const staged = join(dir, runId + ".tmp");
  writeFileSync(staged, JSON.stringify(descriptor), { flag: "wx", mode: 0o600 });
  renameSync(staged, join(dir, "active.json"));
}

export function compilePath(project: string, attemptId: string) {
  return join(exchangeFolder(project), attemptId + ".compile.json");
}

export function compileTime(project: string, attemptId: string) {
  const result = read(compilePath(project, attemptId));
  if (result?.attemptId !== attemptId || result.compiled !== true || !Number.isSafeInteger(result.compileMs) || result.compileMs < 0)
    throw new HostError("conflict", "没有本次编译的完成记录。");
  return result.compileMs as number;
}

export function evidencePath(project: string, runId: string) {
  return join(exchangeFolder(project), runId + ".cli.json");
}

export function revokeInputs(project: string, runId: string) {
  // Late cleanup from an interrupted owner must never remove the next holder's request.
  try {
    const dir = exchangeFolder(project), index = join(dir, "active.json");
    if (existsSync(index) && read(index)?.runId === runId) unlinkSync(index);
    for (const ext of [".claimed", ".tmp"]) {
      const path = join(dir, runId + ext);
      if (existsSync(path) && lstatSync(path).isFile()) unlinkSync(path);
    }
  } catch { /* Expiry and the single-use run id also prevent reusing stale results. */ }
}

export function commandTimes(project: string, runId: string, method: string, mustPass = true) {
  const cli = read(evidencePath(project, runId));
  if (cli?.runId !== runId || cli.method !== method || cli.total !== 1 ||
      !(cli.passed === 1 && cli.failed === 0 && cli.status === "Passed" || !mustPass && cli.failed === 1 && cli.passed === 0 && cli.status === "Failed") ||
      !Number.isFinite(cli.duration) || cli.duration < 0 || !Number.isSafeInteger(cli.wallMs) || cli.wallMs < 0) {
    throw new HostError("conflict", "执行结果与本轮不符，不能复用历史输出。");
  }
  return { commandMs: cli.wallMs as number, caseMs: Math.round(cli.duration * 1000) };
}

export function observedRun(project: string, runId: string, method: string, plan: Planned[]) {
  const dir = exchangeFolder(project);
  const claim = read(join(dir, runId + ".claimed"));
  const actual = read(join(dir, runId + ".observed.json"));
  const expected = JSON.stringify({ items: plan.map(({ input }, id) => ({ id, input })) });
  if (claim?.runId !== runId || claim.project !== editorResourceId(project) || claim.method !== method ||
      claim.digest !== sha(expected) || claim.samples !== expected || actual?.runId !== runId || actual.method !== method) {
    throw new HostError("conflict", "输入或用例与本轮不符，不能复用历史输出。");
  }
  return { samples: compareSamples(plan, actual.items), ...commandTimes(project, runId, method) };
}

// Insert as a nested helper in the chosen test class. No project path, business fixture, callback or executable input.
export const inputReader = String.raw`#if UNITY_EDITOR && UNITY_INCLUDE_TESTS
private static class AmoData
{
    [System.Serializable] private sealed class Request
    {
        public string runId, project, method, samples, digest;
        public long expires;
    }
    [System.Serializable] public sealed class Input { public int id; public string input; }
    [System.Serializable] private sealed class Inputs { public Input[] items; }
    [System.Serializable] private sealed class Actual { public int id; public string display; }
    [System.Serializable] private sealed class Report { public string runId, method; public Actual[] items; }

    private static string Hash(string text)
    {
        using (var hash = System.Security.Cryptography.SHA256.Create())
            return System.BitConverter.ToString(hash.ComputeHash(System.Text.Encoding.UTF8.GetBytes(text))).Replace("-", "").ToLowerInvariant();
    }

    // Match Host realpath even when the Editor opened a junction or a mapped path.
    [System.Runtime.InteropServices.DllImport("kernel32.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode, SetLastError=true)]
    private static extern Microsoft.Win32.SafeHandles.SafeFileHandle CreateFile(string path, uint access, uint share, System.IntPtr security, uint mode, uint flags, System.IntPtr template);
    [System.Runtime.InteropServices.DllImport("kernel32.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode, SetLastError=true)]
    private static extern uint GetFinalPathNameByHandle(Microsoft.Win32.SafeHandles.SafeFileHandle handle, System.Text.StringBuilder name, uint size, uint flags);
    private static string ProjectPath()
    {
        string path = System.IO.Directory.GetParent(UnityEngine.Application.dataPath).FullName;
        if (System.IO.Path.DirectorySeparatorChar != '\\') return path;
        using (var handle = CreateFile(path, 0, 7, System.IntPtr.Zero, 3, 0x02000000, System.IntPtr.Zero))
        {
            var name = new System.Text.StringBuilder(32768);
            uint size = handle.IsInvalid ? 0 : GetFinalPathNameByHandle(handle, name, (uint)name.Capacity, 0);
            if (size == 0 || size >= name.Capacity) throw new System.IO.IOException("Could not resolve the Editor project.");
            path = name.ToString();
            if (path.StartsWith(@"\\?\UNC\")) path = @"\\" + path.Substring(8);
            else if (path.StartsWith(@"\\?\")) path = path.Substring(4);
            return path.ToLowerInvariant();
        }
    }

    public static void Run(string method, System.Func<Input, string> observe)
    {
        var project = Hash(ProjectPath());
        var root = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "AMO-EditMode", project);
        var index = System.IO.Path.Combine(root, "active.json");
        var json = System.IO.File.ReadAllText(index);
        var request = UnityEngine.JsonUtility.FromJson<Request>(json);
        System.Guid runId;
        if (request.project != project || request.method != method || !System.Guid.TryParseExact(request.runId, "D", out runId) ||
            request.expires <= System.DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() || Hash(request.samples) != request.digest)
            throw new System.InvalidOperationException("Invalid or expired EditMode input.");
        var path = System.IO.Path.Combine(root, request.runId);
        System.IO.File.Move(index, path + ".claimed");
        if (System.IO.File.ReadAllText(path + ".claimed") != json) throw new System.InvalidOperationException("EditMode input changed.");
        var inputs = UnityEngine.JsonUtility.FromJson<Inputs>(request.samples);
        var report = new Report { runId = request.runId, method = method,
            items = System.Array.ConvertAll(inputs.items, item => new Actual { id = item.id, display = observe(item) }) };
        using (var writer = new System.IO.StreamWriter(new System.IO.FileStream(path + ".observed.json", System.IO.FileMode.CreateNew)))
            writer.Write(UnityEngine.JsonUtility.ToJson(report));
    }
}
#endif`;
