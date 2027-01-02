// Build from this checkout, without touching any dist or tsbuildinfo a running Studio uses.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkInternalPluginFiles } from "./internal-plugin-files.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = resolve(process.argv[2]);
if (dirname(out) !== join(root, "build")) throw new Error("重启构建目录无效。");
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const projects = read(join(root, "tsconfig.json")).references;
// An agent editing Studio can save more source files between tsc and Vite. Reject such a
// candidate before closing anything, so the next double-click builds one consistent version.
function inputs() {
  const files = ["tsconfig.base.json", "tsconfig.json", "package.json", "package-lock.json"].map((name) => join(root, name));
  for (const { path } of [...projects, { path: "packages/ui" }]) {
    const dir = join(root, path);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile() && /\.(json|html|ts)$/.test(entry.name)) files.push(join(dir, entry.name));
      if (entry.isDirectory() && (["src", "public"].includes(entry.name) || (["packages/app", "packages/host"].includes(path) && entry.name === "assets"))) {
        for (const file of readdirSync(join(dir, entry.name), { withFileTypes: true, recursive: true })) {
          if (file.isFile()) files.push(join(file.parentPath, file.name));
        }
      }
    }
  }
  return JSON.stringify(files.sort().map((file) => {
    const { mtimeMs, size } = statSync(file);
    return [file, mtimeMs, size];
  }));
}
const before = inputs();
const paths = {};
for (const { path } of projects) {
  const pkg = read(join(root, path, "package.json"));
  for (const [key, entry] of Object.entries(pkg.exports ?? {})) {
    if (entry.types) paths[pkg.name + key.slice(1)] = [join(out, path, entry.types)];
  }
}
// The child configs inherit the source files, excludes and compiler options. Resolve local
// dependencies against the same build, even if an older declaration still exists in the checkout.
for (const { path } of projects) {
  const original = join(root, path, "tsconfig.json");
  const dir = join(out, path);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({
    extends: original, references: read(original).references,
    compilerOptions: { paths, outDir: "./dist", tsBuildInfoFile: "./tsconfig.tsbuildinfo" },
  }));
}
writeFileSync(join(out, "tsconfig.json"), JSON.stringify({ files: [], references: projects }));
const tsc = spawnSync(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), "-b", out], { cwd: root, stdio: "inherit", windowsHide: true });
if (tsc.error) throw tsc.error;
if (tsc.status !== 0) process.exit(1);
checkInternalPluginFiles(join(out, "packages/host/dist"));

// The Host reads its distribution beside dist, including when an isolated stage is run before activation.
cpSync(join(root, "packages/host/package.json"), join(out, "packages/host/package.json"));
cpSync(join(root, "packages/host/assets"), join(out, "packages/host/assets"), { recursive: true });

// A staged Electron used by AMO_E2E_BUILD_DIR resolves icons relative to dist.
// Missing icons open a blocking native error dialog even in a hidden test window.
if (!existsSync(join(root, "packages/app/assets/icon.png"))) throw new Error("源码目录缺少 Studio 图标，已保留当前窗口。");
cpSync(join(root, "packages/app/assets"), join(out, "packages/app/assets"), { recursive: true });

process.chdir(join(root, "packages/ui"));
const { build } = await import("vite");
await build({
  resolve: { alias: { "@amo-studio/protocol": join(out, "packages/protocol/dist/index.js").replaceAll("\\", "/") } },
  build: { outDir: join(out, "packages/ui/dist") },
  logLevel: "warn",
});
if (inputs() !== before) throw new Error("构建期间源码有改动，已保留当前版本，请等文件保存完再双击重启。");
