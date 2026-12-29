import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { testDeclarations, withoutComments } from "../../core/unity-declaration.js";
import { gitConfig, gitEnv } from "../repository/review-repository.js";
import { KitError } from "./acceptance-kit.js";
import { checkBackgroundSource, packagingMethods } from "./packaging.js";
import type { FrozenEditModeSource } from "./external-editmode.js";
import { FrozenInputs } from "./offline-precheck-git.js";
import { checkJsonDependency } from "./standalone-dependencies.js";

const exec = promisify(execFile);

// Probe only the frozen tree. The workspace, Library and the last run can all be on different revisions.
export async function preflightFrozenTest(root: string, commit: string, directory: string, method: string, file?: string, required = false, extra: string[] = [],
  standalone?: string | { source: FrozenEditModeSource; head: string; missingJson: () => boolean }) {
  const dependencies = typeof standalone === "string" ? undefined : standalone;
  const assembly = typeof standalone === "string" ? standalone : dependencies?.source.assembly;
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) throw new Error("缺少冻结提交。");
  const prefix = directory ? directory.replaceAll("\\", "/") + "/" : "";
  const run = async (...args: string[]) => (await exec("git", [...gitConfig, ...args], {
    cwd: root, encoding: "utf8", timeout: 30000, maxBuffer: 4 * 1024 * 1024, env: gitEnv(), windowsHide: true,
  })).stdout;
  const sources = new Map<string, string>();
  async function read(path: string) {
    if (!sources.has(path)) {
      const text = await run("cat-file", "blob", commit + ":" + path).catch((error) => {
        if (error.code === 128 && /does not exist|exists on disk, but not/i.test(error.stderr))
          throw new Error("冻结版本缺少文件 " + path + "。请核对路径和测试依赖。未申报的新文件及被 Git 忽略的本机文件不会进入隔离树。");
        throw new KitError("无法读取冻结文件 " + path + "，请核对 Git 和文件大小。");
      });
      sources.set(path, text);
    }
    return sources.get(path)!;
  }
  async function matching(words: string[]) {
    try {
      const paths = await run("grep", "-l", "-z", "-I", "-F", "-w", "--threads=1", ...words.flatMap(w => ["-e", w]), commit,
        "--", ":(glob)" + prefix + "Assets/**/*.cs", ":(glob)" + prefix + "Packages/**/*.cs");
      return paths.split("\0").filter(Boolean).map(name => name.slice(commit.length + 1));
    } catch (error) {
      if ((error as { code?: number }).code === 1) return [];
      throw new KitError("无法核对冻结提交的测试源码，已保留候选。");
    }
  }
  if (required) {
    let found = false;
    for (const path of await matching(["AMO_UNITY_KIT_DLL"])) {
      if (/\bAMO_UNITY_KIT_DLL\b/.test(withoutComments(await read(path), true))) { found = true; break; }
    }
    if (!found) throw new KitError("冻结版本未发现现成的 AMO_UNITY_KIT_DLL 加载入口，公共框架未验证。已跳过启动，禁止向 Unity 工程添加文件。");
  }
  if (!file && assembly) throw new Error("缺少独立测试程序集对应的冻结源码。");
  if (!file) {
    // A missing file hint does not exempt a test. Restrict the search to
    // possible entry files, not unrelated build tools elsewhere in Assets.
    const names = new Set([method, ...extra]);
    const classes = [...new Set([...names].map(name => name.split(".").at(-2)).filter(name => name && /^\w+$/.test(name)))];
    if (!classes.length) return;
    let matches: string;
    try {
      matches = await run("grep", "-l", "-z", "-I", "-E", "-w", "--threads=1", "--all-match",
        "-e", classes.join("|"), "-e", packagingMethods.join("|"), commit,
        "--", ":(glob)" + prefix + "Assets/**/*.cs", ":(glob)" + prefix + "Packages/**/*.cs");
    } catch (error) {
      if ((error as { code?: number }).code === 1) return;
      throw new KitError("无法核对冻结入口是否包含打包操作，请指定测试源码。");
    }
    for (const match of matches.split("\0").filter(Boolean)) {
      const entry = match.slice(commit.length + 1);
      const source = await read(entry);
      if ([...testDeclarations(source)].some(name => names.has(name))) checkBackgroundSource(source, entry);
      sources.delete(entry);
    }
    return;
  }
  const path = file.replaceAll("\\", "/");
  if (!path.startsWith(prefix) || !/^(Assets|Packages)\/.+\.cs$/i.test(path.slice(prefix.length)) ||
      path.split("/").some(s => !s || s === "." || s === ".." || s.includes(":"))) throw new Error("验收用例不在本轮 Unity 工程内。");
  const source = await read(path);
  const primary = testDeclarations(source);
  if (!primary.has(method)) throw new Error("冻结版本缺少指定的命名空间、类或方法声明 " + method);
  checkBackgroundSource(source, path);
  const missing = new Set(extra.filter(name => !primary.has(name)));
  if (assembly && missing.size) throw new Error("独立测试的附加用例必须声明在同一份测试源码中：" + [...missing].join("、"));
  const entries = new Set([path]);
  if (missing.size) {
    // One index-independent search across the frozen tree for all remaining classes.
    const names = new Set([...missing].map(name => name.split(".").at(-2)!));
    let candidates = await matching([...names]);
    if (candidates.length > 32) {
      const methods = new Set([...missing].map(name => name.split(".").at(-1)!));
      const paths = new Set(await matching([...methods]));
      candidates = candidates.filter(p => paths.has(p));
    }
    for (const other of candidates) {
      if (other === path) continue;
      const body = await read(other);
      for (const name of testDeclarations(body)) if (missing.delete(name)) entries.add(other);
      if (entries.has(other)) checkBackgroundSource(body, other);
      sources.delete(other);
      if (!missing.size) break;
    }
    if (missing.size) throw new Error("冻结版本缺少附加用例 " + [...missing].join("、"));
  }
  // Only inspect directories on the declaration paths. An asmref, generated
  // assembly or platform-dependent definition still needs actual discovery.
  const dirs = new Set<string>();
  for (const entry of entries) {
    for (let i = entry.indexOf("/", prefix.length); i >= 0; i = entry.indexOf("/", i + 1)) dirs.add(entry.slice(0, i + 1));
  }
  const files = await run("ls-tree", "--name-only", "-z", commit, "--", ...dirs).catch(() => { throw new KitError("无法核对冻结程序集目录。"); });
  const definitions = files.split("\0").filter(name => /\.asm(def|ref)$/i.test(name));
  for (const entry of entries) {
    const matches = definitions.filter(name => entry.startsWith(name.slice(0, name.lastIndexOf("/") + 1)));
    const nearest = matches.sort((a, b) => b.lastIndexOf("/") - a.lastIndexOf("/"))[0];
    if (!nearest && assembly) throw new Error("冻结版本缺少独立测试程序集 " + assembly);
    if (!nearest) continue;
    if (matches[1]?.lastIndexOf("/") === nearest.lastIndexOf("/")) throw new Error("同一目录有多个程序集定义或引用 " + nearest);
    const raw = await read(nearest);
    let references: unknown;
    try {
      const definition = JSON.parse(raw.replace(/^\uFEFF/, ""));
      references = definition.references;
      const name = nearest.toLowerCase().endsWith(".asmref") ? definition.reference : definition.name;
      if (typeof name !== "string" || !name.trim()) throw new Error();
      if (assembly && (name !== assembly || !nearest.endsWith(".asmdef"))) throw new Error();
    } catch {
      throw new Error("冻结版本的程序集定义或引用无效 " + nearest);
    }
    if (dependencies) {
      if (path !== dependencies.source.projectedFile || JSON.stringify(references) !== JSON.stringify(dependencies.source.assemblyReferences ?? []))
        throw new Error("冻结独立测试的程序集引用与申报不一致。");
      const input = new FrozenInputs({ root, directory, commit, base: dependencies.head, cacheRoot: "" });
      return checkJsonDependency(input, dependencies.source, source, dependencies.missingJson);
    }
  }
}
