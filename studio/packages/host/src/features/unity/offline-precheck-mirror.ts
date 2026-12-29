import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, opendir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import { editorInstance } from "../unityproject/unity-project.js";
import { gitDirectory, PrecheckLimit, type PrecheckTarget } from "./offline-precheck-git.js";

const digest = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const replica = (target: PrecheckTarget) => join(target.cacheRoot, "assemblies-stable");
const maxManifest = 16 * 1024 * 1024;
const maxDll = 96 * 1024 * 1024;
const dllName = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,178}\.dll$/i;
const symbol = /^[A-Za-z_][A-Za-z_0-9]*$/;
const safeFile = (path: string) => !isAbsolute(path) && !/[:\0\r\n"\\]/.test(path) && path.split("/").every(p => p && p !== "." && p !== "..");
const source = (path: string) => safeFile(path) && /^(Assets|Packages)\/.+\.cs$/i.test(path);
const sdkFile = (path: string) => safeFile(path) && /^Data\/.+\.dll$/i.test(path);
const recipe = z.object({
  defines: z.array(z.string().regex(symbol)), sources: z.array(z.string().refine(source)),
  sdk: z.array(z.string().refine(sdkFile)), references: z.array(z.string().regex(dllName)),
  language: z.string().regex(/^\d+(\.\d+)?$/).optional(), unsafe: z.boolean(), incomplete: z.boolean(),
});
const manifest = z.object({
  schema: z.literal(1), environment: z.string(), commit: z.string(),
  assemblies: z.array(z.object({ name: z.string().regex(dllName), digest: z.string().regex(/^[a-f0-9]{64}$/), recipe: recipe.optional() })),
});
export type StableAssembly = z.infer<typeof manifest>["assemblies"][number];
const pointer = z.object({ id: z.string().uuid(), digest: z.string().regex(/^[a-f0-9]{64}$/) });

export async function physicalFile(path: string, limit: number) {
  const file = await lstat(path);
  if (!file.isFile() || !file.size || file.size > limit || relative(path, await realpath(path))) throw new PrecheckLimit("离线依赖文件位置或大小异常。");
  return file;
}

async function directory(path: string) {
  if (!(await lstat(path)).isDirectory() || relative(path, await realpath(path))) throw new PrecheckLimit("离线镜像目录指向其他位置。");
}

async function environment(target: PrecheckTarget) {
  if (!target.buildTarget || !target.editor || !isAbsolute(target.editor) || basename(target.editor).toLowerCase() !== "unity.exe")
    throw new PrecheckLimit("尚未确认 Unity 版本和目标平台。");
  const stat = await physicalFile(target.editor, Number.MAX_SAFE_INTEGER);
  return digest(JSON.stringify([resolve(target.root), gitDirectory(target.directory), target.buildTarget, target.editor, stat.size, stat.mtimeMs]));
}

// Bee response files are untrusted. Extract a small data-only subset, never replay arbitrary flags,
// analyzers, response files, paths or compiler commands from the project's Library.
function parseRecipe(text: string, project: string, editor: string, name: string): StableAssembly["recipe"] {
  const value: z.infer<typeof recipe> = { sources: [], sdk: [], references: [], defines: [], unsafe: false, incomplete: false };
  for (const line of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const option = /^[-/](\w+):(.*)$/.exec(line.trim());
    const key = option?.[1]?.toLowerCase();
    const arg = (option?.[2] ?? line.trim()).replace(/^"(.+)"$/, "$1").replaceAll("\\", "/");
    if (key === "out" && basename(arg) !== name) return;
    if (key === "define" || key === "d") value.defines.push(...arg.split(/[;,]/).filter(Boolean));
    else if (key === "langversion") value.language = arg;
    else if (key === "r" || key === "reference") {
      const sdk = relative(dirname(editor), resolve(project, arg)).replaceAll("\\", "/");
      if (sdkFile(sdk)) value.sdk.push(sdk);
      else if (/^Library\/(?:Bee\/artifacts|ScriptAssemblies)\//i.test(arg) && safeFile(arg))
        value.references.push(basename(arg).replace(/\.ref\.dll$/i, ".dll"));
      else value.incomplete = true;
    } else if (key === "analyzer" || key === "a" || arg.startsWith("@")) value.incomplete = true;
    else if (/^[-/]unsafe\+?$/.test(arg)) value.unsafe = true;
    else if (!key && /\.cs$/i.test(arg)) value.sources.push(arg);
  }
  if (!value.sources.length || !value.sdk.length || !value.defines.length) return;
  const checked = recipe.safeParse(value);
  return checked.success ? checked.data : undefined;
}

async function recipes(project: string, editor: string, names: Set<string>) {
  const base = join(project, "Library", "Bee", "artifacts");
  const found = new Map<string, StableAssembly["recipe"]>();
  const dirs = [base];
  let budget = maxManifest, items = 8192;
  for (const dir of dirs) {
    try {
      await directory(dir);
      for await (const item of await opendir(dir)) {
        if (--items < 0) return new Map<string, StableAssembly["recipe"]>();
        if (dir === base && item.isDirectory() && item.name.endsWith(".dag")) dirs.push(join(dir, item.name));
        if (!item.isFile() || !item.name.endsWith(".rsp")) continue;
        const name = item.name.slice(0, -4) + ".dll";
        if (!names.has(name)) continue;
        // Multiple DAGs can target different defines. Never guess which configuration ran.
        if (found.has(name)) { found.set(name, undefined); continue; }
        const path = join(dir, item.name);
        budget -= (await physicalFile(path, Math.min(budget, 2 * 1024 * 1024))).size;
        found.set(name, parseRecipe(await readFile(path, "utf8"), project, editor, name));
      }
    } catch { return new Map<string, StableAssembly["recipe"]>(); }
  }
  return found;
}

const readers = new Map<string, number>();
const retired = new Map<string, string>();
async function retire(path: string, expected?: string) {
  if (expected && readers.has(path)) { retired.set(path, expected); return; }
  retired.delete(path);
  try {
    await directory(path);
    const files = new Set(["manifest.json"]);
    if (expected) {
      const file = join(path, "manifest.json");
      await physicalFile(file, maxManifest);
      const bytes = await readFile(file);
      if (digest(bytes) !== expected) return;
      for (const item of manifest.parse(JSON.parse(bytes.toString("utf8"))).assemblies) files.add(item.name);
    }
    // Leave any unexpected folder or recovery copy for manual inspection.
    for await (const file of await opendir(path)) if (!file.isFile() || !files.has(file.name) && (expected || !dllName.test(file.name))) return;
    await rm(path, { recursive: true });
  } catch { /* A retained immutable generation is safe to leave behind. */ }
}

async function current(root: string) {
  const path = join(root, "current.json");
  await physicalFile(path, 512);
  return pointer.parse(JSON.parse(await readFile(path, "utf8")));
}

export async function stableMirror(target: PrecheckTarget) {
  const expected = await environment(target);
  const root = replica(target);
  const head = await current(root).catch(() => { throw new PrecheckLimit("没有可核实的稳定程序集镜像。"); });
  const dir = join(root, head.id);
  readers.set(dir, (readers.get(dir) ?? 0) + 1);
  const release = () => {
    const count = (readers.get(dir) ?? 1) - 1;
    if (count) readers.set(dir, count);
    else {
      readers.delete(dir);
      const pending = retired.get(dir);
      if (pending) void retire(dir, pending);
    }
  };
  try {
    const file = join(dir, "manifest.json");
    await physicalFile(file, maxManifest);
    const bytes = await readFile(file);
    if (digest(bytes) !== head.digest) throw new PrecheckLimit("程序集镜像清单已变化。");
    const data = manifest.parse(JSON.parse(bytes.toString("utf8")));
    if (data.environment !== expected || data.commit !== target.base && data.commit !== target.commit)
      throw new PrecheckLimit("稳定程序集镜像与当前版本、基线或平台不匹配。");
    return {
      assemblies: data.assemblies, release,
      async reference(item: StableAssembly) {
        const path = join(dir, item.name);
        await physicalFile(path, maxDll);
        if (digest(await readFile(path)) !== item.digest) throw new PrecheckLimit("稳定镜像中的程序集内容已变化。");
        return path;
      },
    };
  } catch (error) { release(); throw error; }
}

/** The caller still owns the checkout and has verified a successful Unity exit. No live Editor data is read by preflight. */
export async function publishStableAssemblies(target: PrecheckTarget, project: string): Promise<void> {
  if (!target.buildTarget || !target.editor) return;
  const expected = join(target.checkout ?? join(target.cacheRoot, "worktree"), gitDirectory(target.directory));
  if (relative(expected, project)) throw new PrecheckLimit("程序集镜像只能由已登记的隔离工程发布。");
  async function requireIdle() {
    const lock = await lstat(join(project, "Temp", "UnityLockfile")).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (lock || editorInstance(project) !== undefined) throw new PrecheckLimit("隔离 Editor 尚未退出，暂不更新程序集镜像。");
  }
  const identity = await environment(target);
  const from = join(project, "Library", "ScriptAssemblies");
  await directory(from);
  await requireIdle();
  const root = replica(target);
  await mkdir(root).catch((e: NodeJS.ErrnoException) => { if (e.code !== "EEXIST") throw e; });
  await directory(root);
  const id = randomUUID(), dir = join(root, id), next = join(root, id + ".tmp");
  await mkdir(dir);
  let published = false;
  try {
    let budget = 256 * 1024 * 1024, remaining = 8192;
    const assemblies: StableAssembly[] = [];
    for await (const file of await opendir(from)) {
      if (--remaining < 0) throw new PrecheckLimit("程序集目录文件过多。");
      if (!file.isFile() || !dllName.test(file.name)) continue;
      if (assemblies.length >= 1024) throw new PrecheckLimit("程序集镜像超过数量限制。");
      const path = join(from, file.name);
      const before = await physicalFile(path, Math.min(budget, maxDll));
      const bytes = await readFile(path);
      const after = await physicalFile(path, maxDll);
      if (before.mtimeMs !== after.mtimeMs || before.ino !== after.ino || before.size !== bytes.length || after.size !== bytes.length)
        throw new PrecheckLimit("程序集仍在更新，未切换稳定镜像。");
      budget -= bytes.length;
      await writeFile(join(dir, file.name), bytes, { flag: "wx" });
      assemblies.push({ name: file.name, digest: digest(bytes) });
    }
    if (!assemblies.length) return;
    const settings = await recipes(project, target.editor, new Set(assemblies.map(a => a.name)));
    for (const item of assemblies) item.recipe = settings.get(item.name);
    const data = JSON.stringify({ schema: 1, environment: identity, commit: target.commit, assemblies });
    if (Buffer.byteLength(data) > maxManifest) throw new PrecheckLimit("程序集镜像清单超出上限。");
    await writeFile(join(dir, "manifest.json"), data, { flag: "wx" });
    const previous = await current(root).catch(() => undefined);
    await writeFile(next, JSON.stringify({ id, digest: digest(data) }), { flag: "wx" });
    await requireIdle();
    await rename(next, join(root, "current.json"));
    published = true;
    if (previous) await retire(join(root, previous.id), previous.digest);
  } finally {
    if (!published) {
      await rm(next, { force: true }).catch(() => {});
      await retire(dir);
    }
  }
}
