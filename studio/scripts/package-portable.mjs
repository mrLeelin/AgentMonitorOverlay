// Build a portable ZIP or a self-updating standalone directory for GitHub Releases.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { TOOLS, studio, toolVersion } from "./amo-tools.mjs";
import { checkPackage, dependencyTestFile } from "./check-package.mjs";
import { hostSelection, includeHostFile } from "./host-module-files.mjs";
import { reviewerHostFiles } from "./reviewer-host-files.mjs";
import { buildManifest } from "./release-manifest.mjs";
import { checkoutRepository } from "../packages/updates/src/github-releases.ts";

const args = process.argv.slice(2);
const moduleArgs = args.filter(arg => arg === "--host-modules" || arg.startsWith("--host-modules="));
if (moduleArgs.length > 1) throw new Error("--host-modules 只能传一次。");
const moduleArg = moduleArgs[0];
const hostModules = hostSelection(moduleArg === "--host-modules" ? args[args.indexOf(moduleArg) + 1] ?? "" : moduleArg?.slice("--host-modules=".length));
const standalone = args.includes("--standalone");
const outRoot = resolve(studio, args.find((a, i) => !a.startsWith("--") && !["--only", "--portable-version", "--host-modules"].includes(args[i - 1])) ?? (standalone ? join("release", "standalone") : "release"));
const zip = args.includes("--zip");
const only = args.includes("--only") ? args[args.indexOf("--only") + 1].split(",") : null;
// 设置 → 工具版本: stamp a one-off zip without changing the checkout's version or the release sequence.
const stamp = args.includes("--portable-version") ? args[args.indexOf("--portable-version") + 1] ?? "" : null;
if (stamp !== null && (standalone || !zip || only?.length !== 1 || !/^(0|[1-9]\d{0,4})(\.(0|[1-9]\d{0,4})){2}$/.test(stamp) || stamp.split(".").some((n) => Number(n) > 65535))) {
  throw new Error("--portable-version 只用于单个便携包，版本号格式为 X.Y.Z，每段不超过 65535");
}
if (standalone && zip) throw new Error("独立版发布时会自动生成 ZIP。");
/** The Electron the folders are built from (the manifest's `runtime`). */
const RUNTIME = JSON.parse(readFileSync(join(studio, "node_modules", "electron", "package.json"), "utf8")).version;
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));

/** The program each package runs as (launch.js), when it is one. */
const MAINS = { studio: "packages/app/dist/main.js", reviewer: "packages/reviewer/dist/main.js", notes: "packages/notes/dist/main.js" };
/**
 * Workspace packages reached by their path in resources/app/packages: the programs (MAINS), the Host process Studio starts
 * (packages/host/dist/bin.js, which finds its assets and the app folder from there) and the UI folder.
 */
const BY_PATH = new Set(["app", "host", "reviewer", "notes", "ui"]);

// What a packed program carries (2026-11-03, plans/done/package-slim.md; the user settled the scope, only what is safe):
// no type declarations and no source maps; in third-party packages also none of their docs, tests, examples and tool
// configs. Licences (LICENSE, NOTICE, COPYING) stay, each package's as it ships. Kept on purpose: .ts sources, the empty
// modules of generated types, @anthropic-ai/sdk, the fonts.
const LICENCE = /^(licen[cs]e|notice|copying)/i;
const NOT_RUN_DIR = /^(example|examples|docs|\.github)$/i;
const NOT_RUN_FILE = [
  /^(readme|changelog|history|authors|contributing)\b/i,
  /\.(md|markdown)$/i,
  /^\.(eslintrc|nycrc|editorconfig|prettierrc|prettierignore|nvmrc|npmignore|travis\.yml|runkit_example\.js)/,
  /^tsconfig.*\.json$/,
  /^eslint\.config\.[cm]?js$/,
];
/** Whether a file or folder goes into the program folder; `packageRoot`: a third-party package the path is in. */
function shipped(path, packageRoot) {
  const name = basename(path);
  if (/\.d\.[cm]?ts$|\.map$|\.tsbuildinfo$/.test(name)) return false;
  if (!packageRoot || LICENCE.test(name)) return true;
  const parts = relative(packageRoot, path).split(sep);
  if (parts.some((part) => NOT_RUN_DIR.test(part)) || dependencyTestFile(parts.join("/"))) return false;
  return !NOT_RUN_FILE.some((re) => re.test(name));
}

/** node_modules/@amo-studio/<name> of a package that lives in packages/: its package.json and one file per export. */
function forwardPackage(name, from, app, pkg) {
  const dir = join(app, "node_modules", "@amo-studio", name);
  const exportsOut = {};
  for (const [key, entry] of Object.entries(pkg.exports ?? { ".": { default: `./${pkg.main}` } })) {
    const target = typeof entry === "string" ? entry : entry.default ?? entry.import;
    const source = readFileSync(join(from, target), "utf8");
    // `export *` passes on every named export but not a default one.
    if (/^export default\b|^export \{[^}]*\bas default\b/m.test(source)) throw new Error(`@amo-studio/${name} 的 ${key} 有 export default，转发文件带不过去`);
    const file = key === "." ? "index.js" : `${key.slice(2).replaceAll("/", "-")}.js`;
    const to = relative(dir, join(app, "packages", name, target)).split(sep).join("/");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, file), `// Written by scripts/package-portable.mjs: @amo-studio/${name} lives in packages/${name}.\nexport * from "${to}";\n`);
    exportsOut[key] = `./${file}`;
  }
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: pkg.name, version: pkg.version, private: true, type: "module", exports: exportsOut }, null, 2));
}

/** How each tool of TOOLS is built: its packages, the programs its exe can run, its icon and its 使用说明. */
const BUILDS = {
  studio: {
    packages: TOOLS.studio.packages,
    programs: ["studio", "notes", "reviewer"],
    // Claude Code (about 280 MB) is Anthropic's, not ours to hand out: Claude sessions use the person's own install.
    skipDeps: /^@anthropic-ai\/claude-agent-sdk-/,
    icon: () => join(studio, "packages", "app", "assets", "icon.ico"),
    readme: [
      "AMO Studio（完整版：工作台 + AMO 便签 + Git Review / 查看器）",
      "",
      "双击 AMO Studio.exe。首次启动可选择数据目录。独立版自动沿用旧版数据目录，程序与数据分开保存。",
      "AMO 便签会随 Studio 启动，在托盘里；全局快捷键默认 Ctrl+Shift+F12。便签的设置和页面在 %APPDATA%\\AMO Notes，",
      "和独立版 AMO Notes 共用同一份。Git Review 和查看器在 Studio 里打开（任务页的 Review、文件链接）。",
      "",
      "模型：Codex 需要本机装好 codex（npm i -g @openai/codex）。Claude 订阅、智谱 GLM 和「Claude 方案」的第三方渠道",
      "需要本机装好 Claude Code（PowerShell 里运行 irm https://claude.ai/install.ps1 | iex），Studio 不自带。",
      "Claude 订阅令牌和各渠道的 Key 在 设置 → 模型 里填。",
    ],
  },
  reviewer: {
    packages: TOOLS.reviewer.packages,
    programs: ["reviewer"],
    // Its Host runs no models; the SDK's JavaScript is still loaded.
    skipDeps: /^@anthropic-ai\/claude-agent-sdk-/,
    icon: () => join(studio, "packages", "reviewer", "assets", "icon.ico"),
    readme: [
      "AMO Reviewer（独立版：Git Review 和查看器，不需要 AMO Studio）",
      "",
      "用法（命令行，任何工具或模型都能调用；已经开着时由开着的那个打开）：",
      "  \"AMO Reviewer.exe\" <文件夹>                                     这个文件夹未提交的改动",
      "  \"AMO Reviewer.exe\" <文件夹> --base main                         对比 main",
      "  \"AMO Reviewer.exe\" <文件夹> --commit HEAD~1                     某个提交",
      "  \"AMO Reviewer.exe\" <文件夹> --mode file --file src\\a.cs --line 24 [--end-line 36]   查看器打开文件并定位",
      "",
      "写好批注后点「复制注释」或「复制并关闭」，贴回给需要的人或模型。最后一个窗口关掉，程序就退出。",
      "数据（批注记录）在 %APPDATA%\\AMO Reviewer。",
    ],
  },
  notes: {
    packages: TOOLS.notes.packages,
    programs: ["notes"],
    icon: (target) => {
      const ico = join(target, "notes.ico");
      writeFileSync(ico, icoFromPngs(["16", "20", "24", "32", "48", "64", null].map((s) => join(studio, "packages", "notes", "assets", s ? `icon-${s}.png` : "icon.png"))));
      return ico;
    },
    readme: [
      "AMO 便签（独立版）",
      "",
      "双击 AMO Notes.exe，它会待在托盘里：左键托盘图标显示 / 隐藏，右键是菜单（设置、退出）。",
      "全局快捷键默认 Ctrl+Shift+F12，Ctrl+Enter 复制当前页并隐藏，Alt+1…9 换页。",
      "设置和页面在 %APPDATA%\\AMO Notes（工作文件夹可以在设置里换）；和 AMO Studio 带的便签共用同一份。",
    ],
  },
};

/** An .ico of PNG images (Windows Vista and later read PNG entries). */
function icoFromPngs(files) {
  const pngs = files.map((f) => readFileSync(f));
  const head = Buffer.alloc(6 + 16 * pngs.length);
  head.writeUInt16LE(0, 0);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(pngs.length, 4);
  let offset = head.length;
  pngs.forEach((png, i) => {
    const w = png.readUInt32BE(16);
    const h = png.readUInt32BE(20);
    const e = 6 + 16 * i;
    head.writeUInt8(w >= 256 ? 0 : w, e);
    head.writeUInt8(h >= 256 ? 0 : h, e + 1);
    head.writeUInt16LE(1, e + 4);
    head.writeUInt16LE(32, e + 6);
    head.writeUInt32LE(png.length, e + 8);
    head.writeUInt32LE(offset, e + 12);
    offset += png.length;
  });
  return Buffer.concat([head, ...pngs]);
}

function size(p) {
  const st = statSync(p);
  if (!st.isDirectory()) return st.size;
  let total = 0;
  for (const name of readdirSync(p)) total += size(join(p, name));
  return total;
}
const mb = (n) => `${(n / 1024 / 1024).toFixed(0)} MB`;
/** Takes away the folders `shipped` left empty (hono's dist/types…); true when `dir` itself is empty now. */
function removeEmptyDirs(dir) {
  let empty = true;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory() && removeEmptyDirs(join(dir, e.name))) rmSync(join(dir, e.name), { recursive: true });
    else empty = false;
  }
  return empty;
}
/** Files under `p` (included in the manifest). */
const fileCount = (p) => readdirSync(p, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).length;

async function build(id, buildRoot) {
  const spec = { ...TOOLS[id], ...BUILDS[id] };
  const version = stamp ?? toolVersion(id);
  const started = Date.now();
  const target = join(buildRoot, spec.name);
  const resources = join(target, "resources");
  const app = join(resources, "app");
  if (!stamp) rmSync(target, { recursive: true, force: true });
  mkdirSync(outRoot, { recursive: true });

  // 1. Electron runtime, renamed; its default app is dropped so resources/app is what runs.
  cpSync(join(studio, "node_modules", "electron", "dist"), target, { recursive: true });
  renameSync(join(target, "electron.exe"), join(target, `${spec.name}.exe`));
  rmSync(join(resources, "default_app.asar"), { force: true });
  // Chromium UI strings: the programs' own UI is Chinese; keep Chinese and English (saves about 45 MB).
  const KEEP_LOCALES = new Set(["en-US.pak", "zh-CN.pak", "zh-TW.pak"]);
  for (const name of readdirSync(join(target, "locales"))) if (!KEEP_LOCALES.has(name)) rmSync(join(target, "locales", name));

  // 2. The program's own packages (only what runs: package.json, dist, assets), each in one place (2026-11-03, plans/done/
  //    package-slim.md: until then the ones imported by name were copied twice). In development npm links
  //    node_modules/@amo-studio/<name> to packages/<name>; here a package reached by path stays in packages/, one only
  //    imported by name goes to node_modules/@amo-studio/, and one that is both (host, reviewer) gets in node_modules only
  //    a package.json and files passing its exports on to packages/ — what the link did.
  const reviewHost = id === "reviewer" ? reviewerHostFiles(join(studio, "packages", "host")) : null;
  const metadata = (name) => name === "host" && reviewHost ? reviewHost.pkg : readJson(join(studio, "packages", name, "package.json"));
  const ownDeps = (name) => name === "ui" ? [] : Object.keys(metadata(name).dependencies ?? {});
  for (const name of spec.packages) {
    const from = join(studio, "packages", name);
    if (!existsSync(join(from, "dist"))) throw new Error(`packages/${name}/dist is missing: run npm run build first`);
    const byPath = BY_PATH.has(name);
    const byName = spec.packages.some((other) => other !== name && ownDeps(other).includes(`@amo-studio/${name}`));
    const dest = byPath || !byName ? join(app, "packages", name) : join(app, "node_modules", "@amo-studio", name);
    cpSync(join(from, "dist"), join(dest, "dist"), { recursive: true, filter: (p) => {
      if (name === "host" && id === "studio" && !includeHostFile(relative(join(from, "dist"), p).split(sep).join("/"), hostModules)) return false;
      if (name === "host" && reviewHost && !reviewHost.files.has(resolve(p)) && !statSync(p).isDirectory()) return false;
      if (!shipped(p) || /\.(test|test-support)\.js$/.test(p)) return false;
      // A local incremental build may still contain JS for a source module that was removed.
      if (name !== "ui" && /\.[cm]?js$/.test(p)) {
        const src = join(from, "src", relative(join(from, "dist"), p)).replace(/\.([cm]?)js$/, ".$1ts");
        return existsSync(src) || existsSync(src + "x");
      }
      return true;
    } });
    if (name !== "ui") {
      // Match what the production dependency walk below actually ships, including the reduced Reviewer Host.
      const { devDependencies, ...manifest } = metadata(name);
      if (name === "host" && id === "studio") manifest.amoHostModules = hostModules;
      if (stamp && name === spec.pkg) manifest.version = version;
      writeFileSync(join(dest, "package.json"), JSON.stringify(manifest, null, 2));
    }
    // Window, tray and exe icons (each tool's own since 2026-10-28, scripts/make-icons.mjs); the Codex model catalogue (host).
    if (existsSync(join(from, "assets"))) cpSync(join(from, "assets"), join(dest, "assets"), { recursive: true });
    if (byPath && byName) forwardPackage(name, from, app, metadata(name));
  }
  if (id === "studio") {
    const skill = join(".agents", "skills", "unity-worktree-cow");
    cpSync(join(studio, "..", skill), join(app, skill), { recursive: true });
  }

  // 3. The launcher: this exe's own program, or the one --amo-app= names (only programs that are in this download).
  const mains = Object.fromEntries(spec.programs.map((p) => [p, MAINS[p]]));
  writeFileSync(
    join(app, "launch.js"),
    [
      "// Written by scripts/package-portable.mjs: which program this exe runs — its own, or the one --amo-app=<id> names.",
      `const MAINS = ${JSON.stringify(mains)};`,
      'const asked = process.argv.find((a) => a.startsWith("--amo-app="))?.slice("--amo-app=".length);',
      ...(standalone ? ['const { forwardEntry } = await import("@amo-studio/updates/electron");', 'const forwarded = await forwardEntry();'] : ['const forwarded = false;']),
      `if (!forwarded) await import(\`./\${MAINS[asked] ?? MAINS[${JSON.stringify(id)}]}\`);`,
      "",
    ].join("\n"),
  );
  const githubRepo = checkoutRepository(studio);
  const amoBuild = { tool: id, mode: standalone ? "standalone" : "portable", runtime: RUNTIME, ...(githubRepo ? { githubRepo } : {}) };
  writeFileSync(join(app, "package.json"), JSON.stringify({ name: spec.zip.toLowerCase(), productName: spec.name, version, type: "module", main: "launch.js", amoBuild }, null, 2));

  // Every independent program has a distinct icon and Windows file version.
  {
    const icon = spec.icon(target);
    execFileSync(join(studio, "node_modules", "rcedit", "bin", "rcedit-x64.exe"), [
      join(target, `${spec.name}.exe`),
      "--set-icon", icon,
      "--set-version-string", "ProductName", spec.name,
      "--set-version-string", "FileDescription", spec.description,
      "--set-version-string", "CompanyName", "AMO",
      "--set-version-string", "OriginalFilename", `${spec.name}.exe`,
      "--set-file-version", version,
      "--set-product-version", version,
    ], { windowsHide: true });
    if (icon.startsWith(target)) rmSync(icon);
  }
  writeFileSync(join(target, "使用说明.txt"), [...spec.readme, "", `版本 ${version}`, ""].join("\r\n"), "utf8");

  // 5. Production dependencies of the packages, with their dependency closure, copied from the installed tree. A package
  //    is copied with any nested node_modules npm put inside it, less what does not run (shipped, 2026-11-03).
  const copied = new Set();
  function copyDep(name, fromDir) {
    if (copied.has(name) || name.startsWith("@types/") || name.startsWith("@amo-studio/") || spec.skipDeps?.test(name)) return;
    // Resolve like Node: the requiring package's own node_modules first, then the top level.
    const nested = join(fromDir, "node_modules", name);
    const top = join(studio, "node_modules", name);
    const src = existsSync(nested) ? nested : existsSync(top) ? top : null;
    if (!src) return; // an optional dependency for another platform
    if (src === nested) return; // copied along with its parent
    copied.add(name);
    cpSync(src, join(app, "node_modules", name), { recursive: true, dereference: true, filter: (p) => shipped(p, src) });
    const pkg = readJson(join(src, "package.json"));
    for (const dep of [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.optionalDependencies ?? {})]) copyDep(dep, src);
  }
  for (const name of spec.packages.filter((n) => n !== "ui")) {
    for (const dep of ownDeps(name)) copyDep(dep, join(studio, "packages", name));
  }
  if (id === "studio" && args.includes("--with-android")) {
    // Only opt-in preview builds carry an APK. Never copy the adjacent signing key or temporary build directories.
    const companion = join(studio, "release", "direct", "companion");
    const out = join(app, "android-companion");
    mkdirSync(out, { recursive:true });
    for (const file of ["Studio.apk", "android.json"]) cpSync(join(companion, file), join(out, file));
  }
  removeEmptyDirs(app);

  if (standalone) {
    const { manifest } = await buildManifest(id, target, { version, notes: "" });
    writeFileSync(join(target, "amo-version.json"), JSON.stringify(manifest));
  }
  const result = {
    program: spec.name,
    ...(id === "studio" ? { hostModules } : {}),
    target,
    version,
    mode: amoBuild.mode,
    runtime: RUNTIME,
    seconds: Math.round((Date.now() - started) / 1000),
    dependencies: [...copied].sort(),
    size: { total: mb(size(target)), electron: mb(size(target) - size(app)), app: mb(size(app)) },
    files: { total: fileCount(target), app: fileCount(app) },
  };
  // 6. Every import written out in the folder finds its file (scripts/check-package.mjs), before anything is zipped.
  const { unexpected } = checkPackage(target);
  if (unexpected.length) throw new Error(`${spec.name}：这些 import 在打好的文件夹里找不到（scripts/check-package.mjs）：\n  ${unexpected.join("\n  ")}`);
  if (zip) {
    // Windows' own bsdtar writes zip archives (-a picks the format from the extension); nothing to install.
    const archive = join(outRoot, `${spec.zip}-${version}-portable.zip`);
    if (stamp && existsSync(archive)) throw new Error(`已有同名便携包：${archive}`);
    if (!stamp) rmSync(archive, { force: true });
    const tar = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
    execFileSync(tar, ["-a", "-c", "-f", archive, "-C", buildRoot, spec.name], { stdio: "inherit", windowsHide: true });
    result.archive = archive;
    result.zipSize = mb(statSync(archive).size);
    if (stamp) delete result.target;
  }
  console.log(JSON.stringify(result, null, 2));
}

const ids = only ?? Object.keys(BUILDS);
if (moduleArg && !ids.includes("studio")) throw new Error("--host-modules 只适用于 Studio。");
for (const id of ids) if (!TOOLS[id] || !BUILDS[id]) throw new Error(`unknown program ${id}: ${Object.keys(BUILDS).join(", ")}`);
if (stamp) {
  // The UI keeps every zip. Don't also leave a full copy of Electron for every build.
  mkdirSync(outRoot, { recursive: true });
  const staging = mkdtempSync(join(outRoot, ".building-"));
  try {
    await build(ids[0], staging);
  } finally {
    if (dirname(resolve(staging)) === outRoot && basename(staging).startsWith(".building-")) rmSync(staging, { recursive: true, force: true, maxRetries: 3 });
  }
} else {
  for (const id of ids) await build(id, outRoot);
}
