// Refresh the offline diagram from the same dependency analysis used by the tests.
// Run from studio/ after tsc -b, so registration comes from the current assembled feature list.
import { readFileSync, readdirSync, existsSync, writeFileSync } from "node:fs";
import { posix } from "node:path";
import ts from "typescript";
import { actualGraph, cycles } from "../packages/host/src/features/feature-graph.test-support.ts";
import { dependencies } from "../packages/host/src/host-imports.test-support.ts";
import { FEATURES } from "../packages/host/dist/features/index.js";
import { noRoutes } from "../packages/host/dist/feature-registration.js";
import { businessServices } from "../packages/host/dist/restart-signature.js";

const base = "packages/host/src/";
const diagram = "docs/host-dependencies.html";
const read = path => readFileSync(path, "utf8");
const sum = object => Object.values(object).reduce((a, b) => a + b, 0);

function group(path) {
  const parts = path.split("/");
  if (parts[0] === "features") return parts[1] === "index.ts" ? "@features" : parts[1];
  if (parts[0] === "runtime" && parts.length > 2) return "@runtime/" + parts[1];
  return "@" + parts[0].replace(/\.ts$/, "");
}

// Retain every reference as a source location. A single graph edge can have several independent causes.
function references(file, raw) {
  const refs = [];
  const tree = ts.createSourceFile(file, raw, ts.ScriptTarget.Latest, true);
  function add(node, kind) {
    if (!node || !ts.isStringLiteralLike(node)) return;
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
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause, names = clause?.namedBindings;
      const type = clause?.isTypeOnly || !clause?.name && names && ts.isNamedImports(names) && names.elements.length && names.elements.every(x => x.isTypeOnly);
      add(node.moduleSpecifier, type ? "T" : "V");
    } else if (ts.isExportDeclaration(node)) {
      const names = node.exportClause;
      const type = node.isTypeOnly || names && ts.isNamedExports(names) && names.elements.length && names.elements.every(x => x.isTypeOnly);
      add(node.moduleSpecifier, type ? "T" : "V");
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) add(node.argument.literal, "T");
    else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) add(node.moduleReference.expression, node.isTypeOnly ? "T" : "V");
    else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || ts.isIdentifier(node.expression) && node.expression.text === "require")) add(node.arguments[0], "D");
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return refs;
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
  return { names, edges, cross, files, reg, replace, packages, ids, importsBy, fileKeys };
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
console.log("Host 源文件 " + sum(data.ids) + "，功能目录 " + data.names.length + "，登记入口 " + Object.keys(data.reg).length + "，直接依赖 " + n + "，跨层引用 " + data.cross.length);
if (updated !== source) {
  if (!process.argv.includes("--write")) throw new Error("依赖图快照已变化。执行 npm run diagram:host -- --write 后核对总图、布局和回调说明。");
  writeFileSync(diagram, updated, "utf8");
}
