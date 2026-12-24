import { existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { studioCatalog } from "../packages/protocol/src/studio-modules.ts";
import { checkInternalPluginFiles, includedPlugin } from "./internal-plugin-files.mjs";

const { entries: builtinEntries, distribution: distributionModules, ids: moduleIds } = studioCatalog;

/** Only Studio's Host changes. Keep the UI, schema and old-record protection in every distribution. */
export function hostSelection(spec) {
  const names = spec === undefined ? moduleIds : spec === "none" ? [] : spec.split(",");
  if (names.some(id => !moduleIds.includes(id)) || new Set(names).size !== names.length) {
    throw new Error(`--host-modules 需要 none 或以下模块的逗号列表，每项只能出现一次。可选 ${moduleIds.join(", ")}`);
  }
  return Object.fromEntries(moduleIds.map(id => [id, names.includes(id)]));
}

export function includeHostFile(path, modules) {
  if (path.startsWith("plugins/packages/")) {
    const file = /^plugins\/packages\/([a-z][a-z0-9-]*)\.js$/.exec(path);
    return !!file && includedPlugin(file[1], modules);
  }
  // Only registered entry points belong here. Supporting files live under the module's feature directories.
  if (path.startsWith("modules/")) return moduleIds.some(id => modules[id] && "./" + path === builtinEntries[id].entry);
  for (const id of moduleIds) {
    if (modules[id]) continue;
    const { features } = builtinEntries[id];
    if (features.some(name => path === "features/" + name || path.startsWith("features/" + name + "/"))) return false;
  }
  return true;
}

// The native loader resolves a fixed table. The ordinary import scanner cannot see these edges.
export function checkHostModules(dir, pkg) {
  const dist = join(dir, "dist");
  if (!Object.hasOwn(pkg, "amoHostModules") && !existsSync(join(dist, "builtin-loader.js"))) return;
  const selection = distributionModules(pkg.amoHostModules);
  if (!selection) throw new Error("Studio 程序包缺少 Host 内置模块清单。");
  const folder = join(dist, "modules");
  if (existsSync(folder)) for (const file of readdirSync(folder)) {
    if (!includeHostFile("modules/" + file, selection)) throw new Error("Host 模块入口与清单不符 ./modules/" + file);
  }
  for (const id of moduleIds) {
    const { entry, features } = builtinEntries[id];
    const path = join(dist, entry);
    if (selection[id] ? !existsSync(path) || !statSync(path).isFile() : existsSync(path)) {
      throw new Error(`Host 模块入口与清单不符 ${entry}`);
    }
    for (const name of features) {
      const folder = join(dist, "features", name);
      if (selection[id] ? !existsSync(folder) || !readdirSync(folder).length : existsSync(folder)) {
        throw new Error(`Host 功能目录与清单不符 features/${name}`);
      }
    }
  }
  // A Studio manifest requires the Host and its plugin runtime even in a minimal distribution.
  const bin = lstatSync(join(dist, "bin.js"), { throwIfNoEntry: false });
  if (!bin?.isFile() || !bin.size) throw new Error("缺少 Studio Host 入口 dist/bin.js。");
  checkInternalPluginFiles(dist, selection);
}
