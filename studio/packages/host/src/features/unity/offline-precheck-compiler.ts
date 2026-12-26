import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { constants, setPriority, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { OfflinePrecheck } from "./offline-precheck.js";
import { FrozenInputs, PrecheckLimit } from "./offline-precheck-git.js";
import { physicalFile, stableMirror, type StableAssembly } from "./offline-precheck-mirror.js";

const exec = promisify(execFile);

// Never run a compiler chosen by a checkout, project, request, or the Editor hint passed to the tool.
async function roslyn() {
  if (process.platform !== "win32" || !process.env.ProgramFiles) throw new PrecheckLimit("未找到系统安装的 .NET SDK。");
  const base = join(process.env.ProgramFiles, "dotnet"), dotnet = join(base, "dotnet.exe");
  await physicalFile(dotnet, 8 * 1024 * 1024);
  const versions = (await readdir(join(base, "sdk"))).filter(v => /^\d+\.\d+\.\d+$/.test(v)).sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
  for (const version of versions) {
    const compiler = join(base, "sdk", version, "Roslyn", "bincore", "csc.dll");
    if (await physicalFile(compiler, 16 * 1024 * 1024).catch(() => undefined)) return { dotnet, compiler };
  }
  throw new PrecheckLimit("未找到系统安装的 Roslyn。");
}

const quote = (path: string) => {
  if (/["\r\n\0]/.test(path)) throw new PrecheckLimit("预编译路径无法可靠表示。");
  return '"' + path + '"';
};

async function compile(input: FrozenInputs, mirror: Awaited<ReturnType<typeof stableMirror>>, output: string, changed: Set<StableAssembly>,
  result: OfflinePrecheck) {
  const { dotnet, compiler } = await roslyn();
  const assemblies = new Map(mirror.assemblies.map(a => [a.name, a]));
  const visiting = new Set<StableAssembly>(), built = new Map<StableAssembly, string>();
  const deadline = Date.now() + 20_000;
  let ordinal = 0;
  async function build(item: StableAssembly): Promise<string> {
    const ready = built.get(item);
    if (ready) return ready;
    const plan = item.recipe;
    if (!plan || visiting.has(item)) throw new PrecheckLimit("无法确认程序集的依赖顺序或编译配置。");
    if (plan.sources.length > 256 || plan.references.length + plan.sdk.length > 512 || Date.now() >= deadline)
      throw new PrecheckLimit("待编译的源码、依赖数量或耗时超出离线检查范围。");
    visiting.add(item);
    const references = new Set<string>();
    for (const file of plan.sdk) {
      const path = join(dirname(input.target.editor!), file);
      await physicalFile(path, 128 * 1024 * 1024);
      references.add(path);
    }
    for (const name of plan.references) {
      const dependency = assemblies.get(name);
      if (!dependency) throw new PrecheckLimit(`稳定镜像缺少程序集 ${name}。`);
      // Do not use the old DLL when the same frozen change also edits this dependency.
      references.add(changed.has(dependency) ? await build(dependency) : await mirror.reference(dependency));
    }
    const names = plan.sources.map(path => input.prefix + path);
    const entries = await input.entries(names);
    if (entries.size !== names.length || names.some(name => !entries.has(name))) throw new PrecheckLimit("程序集源码集合发生变化，需由 Unity 重新发现。");
    const sources = await input.blobs(entries, 8 * 1024 * 1024);
    const folder = join(output, String(++ordinal)), path = join(folder, item.name);
    await mkdir(folder);
    const args = ["-nologo", "-nostdlib+", "-target:library", "-deterministic", "-parallel-", "-warn:0", "-utf8output",
      "-preferreduilang:en-US", "-out:" + quote(path), ...(plan.language ? ["-langversion:" + plan.language] : []),
      ...(plan.unsafe ? ["-unsafe+"] : []), ...plan.defines.map(d => "-define:" + d), ...[...references].map(ref => "-r:" + quote(ref))];
    const paths: string[] = [];
    for (const [original, text] of sources) {
      if (text.includes("\0") || text.startsWith("version https://git-lfs.")) throw new PrecheckLimit("存在未还原的源码文件。");
      const file = join(folder, paths.length + ".cs");
      paths.push(original);
      await writeFile(file, text, { flag: "wx" });
      args.push(quote(file));
    }
    const rsp = join(folder, "compile.rsp");
    await writeFile(rsp, args.join("\n"), { flag: "wx" });
    const timeout = Math.min(deadline - Date.now(), 10_000);
    if (timeout < 1) throw new PrecheckLimit("本轮离线编译已超时。");
    const running = exec(dotnet, [compiler, "-noconfig", "@" + rsp], {
      cwd: folder, windowsHide: true, timeout, maxBuffer: 128 * 1024, encoding: "utf8",
      env: { SystemRoot: process.env.SystemRoot, TEMP: folder, TMP: folder, DOTNET_MULTILEVEL_LOOKUP: "0", DOTNET_CLI_TELEMETRY_OPTOUT: "1" },
    });
    try { if (running.child.pid) setPriority(running.child.pid, constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* already exited */ }
    try { await running; }
    catch (error) {
      const errors = String((error as { stdout?: string }).stdout ?? "").split(/\r?\n/).filter(line => /\berror CS\d+:/.test(line));
      for (const line of errors.slice(0, 4)) result.diagnostics.push(line.replace(/^(?:.*[\\/])?(\d+)\.cs(?=\()/, (_, i) => paths[Number(i)] ?? item.name));
      throw new PrecheckLimit(`Roslyn 未能编译 ${item.name}，仅供排错，仍须由 Unity 复核。`);
    }
    if (plan.incomplete) result.diagnostics.push(`${item.name} 省略了外部引用或分析器，未验证完整配置。`);
    built.set(item, path);
    result.assemblies.push(item.name);
    visiting.delete(item);
    return path;
  }
  for (const item of changed) await build(item);
}

export async function checkAssemblies(input: FrozenInputs, files: string[], result: OfflinePrecheck) {
  const changed = files.filter(p => /\.cs$/i.test(p));
  if (!changed.length || files.some(p => !p.startsWith(input.prefix + "Assets/") || /\.(?:asmdef|asmref|dll|rsp)(?:\.meta)?$/i.test(p)))
    throw new PrecheckLimit("编译配置、程序集或包可能变化，需由 Unity 重新解析依赖。");
  const mirror = await stableMirror(input.target);
  let output: string | undefined;
  try {
    const assemblies = new Set<StableAssembly>();
    for (const file of changed) {
      const owners = mirror.assemblies.filter(a => a.recipe?.sources.includes(file.slice(input.prefix.length)));
      if (owners.length !== 1) throw new PrecheckLimit("缺少唯一的程序集编译配置：" + file);
      assemblies.add(owners[0]!);
    }
    // A public API can break a consumer whose own source is unchanged.
    for (const item of assemblies) {
      for (const other of mirror.assemblies) if (other.recipe?.references.includes(item.name)) assemblies.add(other);
      if (assemblies.size > 8) throw new PrecheckLimit("本次涉及超过 8 个程序集，已交由 Unity 验证。");
    }
    output = await mkdtemp(join(tmpdir(), "amo-unity-precheck-"));
    await compile(input, mirror, output, assemblies, result);
  } finally {
    mirror.release();
    if (output) await rm(output, { recursive: true, force: true });
  }
}
