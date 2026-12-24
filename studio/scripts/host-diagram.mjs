// Refresh the offline diagram from the same dependency analysis used by the tests.
// Run from studio/ after tsc -b, so registration comes from the current assembled feature list.
import { readFileSync, readdirSync, existsSync, writeFileSync } from "node:fs";
import { posix } from "node:path";
import ts from "typescript";
import { actualGraph, combinedGraph, cycles } from "../packages/host/src/features/feature-graph.test-support.ts";
import { dependencies, moduleReference } from "../packages/host/src/host-imports.test-support.ts";
import { studioCatalog } from "../packages/protocol/dist/studio-modules.js";
import { FEATURES, installedFeatures } from "../packages/host/dist/features/index.js";
import { noRoutes } from "../packages/host/dist/feature-registration.js";
import { businessServices } from "../packages/host/dist/restart-signature.js";

const { entries: builtinEntries } = studioCatalog;

const base = "packages/host/src/";
const diagram = "docs/host-dependencies.html";
const read = path => readFileSync(path, "utf8");
const sum = object => Object.values(object).reduce((a, b) => a + b, 0);

function group(path) {
  const parts = path.split("/");
  if (parts[0] === "features") return parts[1] === "index.ts" ? "@features" : parts[1];
  if (parts[0] === "modules") return "@modules/" + parts[1].replace(/\.ts$/, "");
  if (parts[0] === "runtime" && parts.length > 2) return "@runtime/" + parts[1];
  return "@" + parts[0].replace(/\.ts$/, "");
}

// Retain every reference as a source location. A single graph edge can have several independent causes.
function references(file, raw) {
  const refs = [];
  const tree = ts.createSourceFile(file, raw, ts.ScriptTarget.Latest, true);
  function add(node, kind) {
    const spec = node.text;
    let target, sink;
    if (spec.startsWith(".")) {
      target = posix.join(posix.dirname(file), spec).replace(/\.([cm]?)js$/, ".$1ts");
      if (!existsSync(base + target)) throw new Error(file + " 找不到 " + target);
      sink = group(target);
    } else if (spec.startsWith("@amo-studio/")) {
      target = spec;
      sink = "@" + spec.split("/")[1];
    } else return;
    if (sink === group(file)) return;
    const line = tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1;
    refs.push([group(file), sink, kind, file, line, target]);
  }
  function visit(node) {
    const ref = moduleReference(node);
    if (ref) add(ref.specifier, ref.kind);
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return refs;
}

// A service may have no dependency on a peer while their helpers still need one another when packaged by folder.
function directoryImports(names, importsBy) {
  const folders = new Map(names.map(from => [from, new Set(names.filter(to =>
    importsBy[from]?.[to]?.some(([kind]) => kind === "V")
  ))]));
  const pairs = [];
  let count = 0;
  for (const [from, targets] of folders) {
    count += targets.size;
    for (const to of targets) if (from < to && folders.get(to).has(from)) pairs.push([from, to]);
  }
  return { count, groups: cycles(folders), pairs };
}

function snapshot() {
  const graph = actualGraph();
  const loops = cycles(new Map([...graph].map(([from, targets]) => [from, new Set(targets.keys())])));
  if (loops.length) throw new Error("功能依赖成环 " + JSON.stringify(loops));
  const edges = Object.fromEntries([...graph].map(([from, targets]) => [from, Object.fromEntries(targets)]));
  const files = {}, ids = {}, refs = [], cross = [];
  const sources = readdirSync(base, { recursive: true, encoding: "utf8" }).map(path => path.replaceAll("\\", "/")).sort();
  for (const file of sources) {
    if (!/\.[cm]?ts$/.test(file) || /\.test(-support)?\.[cm]?ts$/.test(file)) continue;
    const key = group(file);
    ids[key] = (ids[key] ?? 0) + 1;
    if (!key.startsWith("@")) files[key] = ids[key];
    const raw = read(base + file);
    const imports = references(file, raw);
    refs.push(...imports);
    const from = file.replace(/\.[cm]?ts$/, "");
    for (const to of dependencies(from, raw)) {
      const ref = imports.find(row => row[5] === to + ".ts");
      const line = ref?.[4] ?? raw.split(/\r?\n/).findIndex(s => s.includes(posix.relative(posix.dirname(file), to) + ".js")) + 1;
      if (!line) throw new Error("找不到跨层引用 " + from + " → " + to);
      cross.push([from, to, line]);
    }
  }
  const names = Object.keys(files).sort();
  const fileKeys = [...new Set(refs.flatMap(row => [row[3], row[5]]))].sort();
  const importsBy = {};
  for (const [from, to, kind, file, line, target] of refs) {
    ((importsBy[from] ??= {})[to] ??= []).push([kind, fileKeys.indexOf(file), line, fileKeys.indexOf(target)]);
  }
  const reg = {};
  for (const entry of FEATURES) {
    if (!names.includes(entry.name)) throw new Error("找不到登记入口 " + entry.name);
    // A tools-only feature has an explicit empty route factory. Never construct services to inspect it.
    reg[entry.name] = { module: entry.requires ?? "", routes: entry.routes !== noRoutes, tools: !!entry.tools };
  }
  const packages = {};
  const internal = deps => Object.keys(deps ?? {}).filter(s => s.startsWith("@amo-studio/")).map(s => s.split("/")[1]);
  for (const id of readdirSync("packages").sort()) {
    const path = "packages/" + id + "/package.json";
    if (!existsSync(path)) continue;
    const pkg = JSON.parse(read(path));
    packages[id] = [pkg.name, internal(pkg.dependencies), internal(pkg.devDependencies)];
  }
  const replace = businessServices.map(name => name.toLowerCase());
  const order = Object.keys(studioCatalog.select());
  const builtins = Object.entries(builtinEntries).map(([id, { entry, features, label, enabled }]) => {
    const registered = Object.keys(reg).filter(name => reg[name].module === id);
    if (features.join() !== registered.join()) throw new Error("模块入口与打包清单不符 " + id);
    return { id, label: label ?? id, enabled, order: order.indexOf(id), file: entry.slice(2).replace(/\.js$/, ".ts"), features };
  });
  const selections = [{}];
  for (const { id } of builtins) selections.splice(0, selections.length, ...selections.flatMap(selected =>
    [false, true].map(enabled => ({ ...selected, [id]: enabled }))));
  const assemblies = selections.map(modules => ({ modules, features: installedFeatures({ modules }).map(f => f.name) }));
  const combined = combinedGraph(graph, refs);
  const combinedLoops = cycles(combined);
  if (combinedLoops.length) throw new Error("服务与目录依赖合并后成环 " + JSON.stringify(combinedLoops));
  const folders = { ...directoryImports(names, importsBy), combined: [...combined.values()].reduce((n, targets) => n + targets.size, 0) };
  if (folders.groups.length) throw new Error("功能目录成环 " + JSON.stringify(folders.groups));
  return { names, edges, cross, files, reg, replace, packages, ids, importsBy, fileKeys, folders, builtins, assemblies };
}

const data = snapshot();
const source = read(diagram);
const layout = JSON.parse(source.match(/^const coords=(\{.*\});$/m)?.[1] ?? "{}");
const names = Object.keys(layout).sort();
if (JSON.stringify(names) !== JSON.stringify(data.names)) throw new Error("功能目录发生变化，请先在全景图中更新 coords 和模块名称。");
for (const [from, targets] of Object.entries(data.edges)) {
  for (const to of Object.keys(targets)) {
    if (layout[from][1] >= layout[to][1]) throw new Error("请调整全景图的依赖方向 " + from + " → " + to);
  }
}
const pattern = /(<script id="snapshot" type="application\/json">)[^\n]*?(<\/script>)/g;
if ([...source.matchAll(pattern)].length !== 1) throw new Error("找不到唯一的依赖图数据。");
const updated = source.replace(pattern, (_, start, end) => start + JSON.stringify(data).replaceAll("<", "\\u003c") + end);
const n = Object.entries(data.edges).reduce((count, [, tos]) => count + Object.keys(tos).length, 0);
console.log("Host 源文件 " + sum(data.ids) + "，功能目录 " + data.names.length + "，登记入口 " + Object.keys(data.reg).length + "，功能服务直接依赖 " + n + "，服务无环，跨层引用 " + data.cross.length);
const { count, groups, pairs } = data.folders;
console.log("功能目录间静态导入 " + count + " 条，含辅助文件和 API 入口。相互依赖的目录组 " + groups.length + " 个。");
console.log("合并服务声明、值导入和类型引用并去重 " + data.folders.combined + " 条，无循环。");
for (const group of groups) console.log("同一组内可相互到达的目录有 " + group.join("、"));
if (pairs.length) console.log("存在直接双向导入的目录有 " + pairs.map(pair => pair.join(" ↔ ")).join("，"));
if (updated !== source) {
  if (!process.argv.includes("--write")) throw new Error("依赖图快照已变化。执行 npm run diagram:host -- --write 后核对总图、布局和回调说明。");
  writeFileSync(diagram, updated, "utf8");
}
