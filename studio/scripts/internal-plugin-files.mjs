import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { internalPluginModules } from "../packages/protocol/src/internal-plugins.ts";

export function includedPlugin(id, modules) {
  const owner = internalPluginModules[id];
  return !modules || !owner || modules[owner] === true;
}

// The runner and its payloads are resolved at runtime and invisible to the ordinary JS import scanner.
// The catalog test checks the same source directory against the reviewed API registrations.
export function checkInternalPluginFiles(hostDist, modules) {
  const entry = join(hostDist, "plugins");
  const packages = readdirSync(new URL("../packages/host/src/plugins/packages/", import.meta.url))
    .filter(name => /^[a-z][a-z0-9-]*\.ts$/.test(name) && includedPlugin(name.slice(0, -3), modules))
    .map(name => name.replace(/\.ts$/, ".js")).sort();
  for (const relative of ["manager.js", "process.js", "catalog.js", "runner.js", ...packages.map(name => "packages/" + name)]) {
    const file = join(entry, relative);
    if (!existsSync(file) || !lstatSync(file).isFile() || !lstatSync(file).size) throw new Error("缺少内部插件构建产物 plugins/" + relative);
  }
  const actual = readdirSync(join(entry, "packages")).filter(name => name.endsWith(".js")).sort();
  if (actual.join() !== packages.join()) throw new Error("程序包内有未登记的内部插件");
  // The Wasm runner is a fork target and would be invisible to the JS import walk.
  for (const name of ["runner", "sandbox", "manager", "package", "records"]) {
    const file = join(entry, "external", name + ".js");
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info?.isFile() || !info.size) throw new Error("缺少外部插件运行组件 plugins/external/" + name + ".js");
  }
}
