import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, unlink, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { acceptanceSource } from "./acceptance-source.js";

const exec = promisify(execFile);
const hash = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
export const kitVersion = "1.0.0";
export const kitId = kitVersion + "-" + hash(acceptanceSource.replaceAll("\r\n", "\n"));
export type Kit = { id: string; dll: string; digest: string };
const name = "Amo.Unity.Test.dll";
const pending = new Map<string, Promise<Kit>>();
export class KitError extends Error {}

export function kitMatches(root: string, digest?: string) {
  const path = join(root, "test-framework", kitId, name);
  try {
    const stat = lstatSync(path);
    return !!digest && stat.isFile() && stat.size <= 1024 * 1024 && stat.nlink === 1 && !relative(resolve(path), realpathSync(path)) &&
      hash(readFileSync(path)) === digest;
  } catch { return false; }
}

async function regular(path: string, max: number) {
  const file = await lstat(path);
  if (!file.isFile() || file.nlink !== 1 || !file.size || file.size > max || relative(resolve(path), await realpath(path)))
    throw new KitError("验收框架文件缺失、超限或指向其他位置。");
  return readFile(path);
}

export async function verifyKit(kit: Kit) {
  if (kit.id !== kitId || hash(await regular(kit.dll, 1024 * 1024)) !== kit.digest)
    throw new KitError("Unity 验收框架版本或内容已变化，请重新申请。");
}

async function locate(dir: string): Promise<Kit | undefined> {
  try {
    const names = await readdir(dir);
    if (names.length !== 2 || !names.includes(name) || !names.includes("manifest.json")) return;
    const info = JSON.parse((await regular(join(dir, "manifest.json"), 1024)).toString("utf8"));
    if (info.id !== kitId || !/^[a-f0-9]{64}$/.test(info.digest)) return;
    const kit = { id: kitId, dll: join(dir, name), digest: info.digest };
    await verifyKit(kit);
    return kit;
  } catch { return; }
}

async function install(root: string): Promise<Kit> {
  // The caller owns the AMO data root. Never use the checkout, a package path or a caller-supplied compiler.
  const base = join(root, "test-framework");
  await mkdir(base, { recursive: true });
  if (relative(base, await realpath(base))) throw new KitError("框架缓存不能经过目录链接。");
  const target = join(base, kitId);
  const existing = await locate(target);
  if (existing) return existing;
  const old = await lstat(target).catch((e: NodeJS.ErrnoException) => { if (e.code !== "ENOENT") throw e; });
  if (old) {
    if (!old.isDirectory()) throw new KitError("框架缓存目录被占用。");
    // Preserve unrecognized or damaged files. Never clean a directory based only on its name.
    await rename(target, join(base, "quarantine-" + randomUUID()));
  }
  const temp = await mkdtemp(join(base, ".building-"));
  try {
    const source = join(temp, "Session.cs");
    await writeFile(source, acceptanceSource, { flag: "wx" });
    const compiler = join(process.env.SystemRoot!, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
    await exec(compiler, ["/nologo", "/noconfig", "/target:library", "/optimize+", "/out:" + name, "Session.cs"],
      { cwd: temp, windowsHide: true, timeout: 30000 });
    await unlink(source);
    const digest = hash(await regular(join(temp, name), 1024 * 1024));
    await writeFile(join(temp, "manifest.json"), JSON.stringify({ id: kitId, digest }), { flag: "wx" });
    await rename(temp, target).catch(async error => { if (!await locate(target)) throw error; });
    const published = await locate(target);
    if (!published) throw new KitError("验收框架发布后校验失败。");
    return published;
  } finally { await rm(temp, { recursive: true, force: true }).catch(() => {}); }
}

export function prepareKit(root: string): Promise<Kit> {
  const key = resolve(root);
  let active = pending.get(key);
  if (!active) {
    active = install(key).catch((e: unknown) => {
      throw e instanceof KitError ? e : new KitError("无法在 AMO 数据目录准备测试框架，请检查 .NET Framework 编译器和缓存权限。");
    }).finally(() => pending.delete(key));
    pending.set(key, active);
  }
  return active;
}

export async function kitReceipt(dir: string, kit: Pick<Kit, "id" | "digest">, runId: string, commit: string, test: string, required: boolean) {
  const names = await readdir(dir);
  if (!required && !names.includes("kit.started") && !names.includes("kit.complete")) return false;
  const expected = ["1", runId, commit, test, kit.id, kit.digest].join("\n");
  for (const name of ["kit.started", "kit.complete"]) {
    const file = await regular(join(dir, name), 2048).catch(() => undefined);
    if (file?.toString("utf8") !== expected) throw new KitError("未确认本轮 Unity 加载并完成公共测试框架。请核对已有加载入口、方法、版本和回执，禁止向工程写入文件。");
  }
  return true;
}
