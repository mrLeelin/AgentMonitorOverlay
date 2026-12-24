import { readdirSync, readFileSync } from "node:fs";
import * as ts from "typescript";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Shared by the dependency tests and the offline Host diagram. Never packed with Studio.
const SRC = resolve(fileURLToPath(import.meta.url), "..", "..");
const FEATURES = join(SRC, "features");

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return sources(p);
    return e.name.endsWith(".ts") && !e.name.endsWith(".test.ts") && !e.name.endsWith(".test-support.ts") ? [p] : [];
  });
}

const rel = (file: string) => relative(FEATURES, file).replaceAll("\\", "/");
const folderOf = (file: string): string | null => {
  const parts = rel(file).split("/");
  return parts.length > 1 && !parts[0]!.startsWith("..") ? parts[0]! : null;
};
/** The API files: they are handed the whole Host (8b types them), so they are not a feature's dependencies. */
const isApi = (file: string) => /\/(routes|mcp)\.ts$/.test(rel(file)) || !folderOf(file);

const files = sources(FEATURES);
const text = new Map(files.map((f) => [f, readFileSync(f, "utf8")]));

/** Both permanent fields and replaceable service getters declare the feature class. */
function featureFolders(): Map<string, string> {
  const classFolder = new Map<string, string>();
  for (const f of files) for (const m of text.get(f)!.matchAll(/export class (\w+Feature) extends \w+\b/g)) classFolder.set(m[1]!, folderOf(f)!);
  const out = new Map<string, string>();
  for (const m of readFileSync(join(SRC, "service.ts"), "utf8").matchAll(/(?:readonly|get) (\w+)(?:\(\))?: (\w+Feature)\b/g)) {
    const folder = classFolder.get(m[2]!);
    if (folder) out.set(m[1]!, folder);
  }
  return out;
}

/** Resolve the project's own symbols without loading SDKs or the whole workspace. The ES5 lib supplies Pick and Omit. */
function featureProgram(paths: string[], examples = new Map<string, string>()) {
  const options: ts.CompilerOptions = {
    module: ts.ModuleKind.NodeNext, target: ts.ScriptTarget.Latest, noResolve: true, types: [], lib: ["lib.es5.d.ts"],
  };
  const host = ts.createCompilerHost(options);
  const { readFile, fileExists } = host;
  host.readFile = path => examples.get(resolve(path)) ?? readFile(path);
  host.fileExists = path => examples.has(resolve(path)) || fileExists(path);
  const program = ts.createProgram([...paths, ...examples.keys()], options, host);
  const checker = program.getTypeChecker();
  return (path: string) => inspectSource(program.getSourceFile(path)!, checker);
}

function targetSymbol(checker: ts.TypeChecker, name: ts.Node) {
  const symbol = checker.getSymbolAtLocation(name);
  return symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
}

function inspectSource(tree: ts.SourceFile, checker: ts.TypeChecker) {
  const imports = new Set<string>();
  const declared = new Set<string>();
  const borrowed = new Set<string>();
  let touchesFeature = false;
  let importsHost = false;

  function addNames(type: ts.Type, names: Set<string>) {
    for (const t of type.isUnion() ? type.types : [type]) {
      if (t.isStringLiteral()) names.add(t.value);
      else if (!(t.flags & ts.TypeFlags.Never)) {
        throw new Error(`${tree.fileName}：无法确定功能依赖 ${checker.typeToString(t)}，请使用明确的功能名。`);
      }
    }
  }

  function add(node: ts.Node | undefined) {
    if (node && ts.isStringLiteralLike(node) && node.text.startsWith(".")) imports.add(node.text);
  }

  // A re-export may expose a renamed ToolContext, a concrete FeatureHost or an interface extending one.
  // Inspect the resolved grants, not the spelling at the use site.
  const seen = new Set<ts.Type>();
  function collect(type: ts.Type) {
    if (seen.has(type)) return;
    seen.add(type);
    if (type.symbol?.name === "HostService" || type.symbol?.name === "FeatureServices" || type.symbol?.name === "ToolContext") importsHost = true;
    if (type.isUnionOrIntersection()) type.types.forEach(collect);
    if (type.isClassOrInterface() && type.symbol?.flags & ts.SymbolFlags.Interface) {
      for (const base of type.getBaseTypes() ?? []) collect(base);
    }
    const args = type.aliasTypeArguments;
    if (type.aliasSymbol?.name === "Pick" && (args?.[0]?.symbol?.name === "HostService" || args?.[0]?.symbol?.name === "FeatureServices") && args[1]) {
      touchesFeature = true;
      addNames(args[1], borrowed);
    }
  }

  function visit(node: ts.Node) {
    if (ts.isIndexedAccessTypeNode(node)) collect(checker.getTypeAtLocation(node));
    if (ts.isExpressionWithTypeArguments(node) || ts.isTypeReferenceNode(node) || ts.isImportTypeNode(node)) {
      const name = ts.isImportTypeNode(node) ? node.qualifier : ts.isTypeReferenceNode(node) ? node.typeName : node.expression;
      const symbol = name && targetSymbol(checker, name);
      const base = symbol?.name;
      if (base === "HostService" || base === "FeatureServices" || base === "ToolContext") importsHost = true;
      if (base === "Feature" || base === "FeatureHost" || base === "WorkspaceFeature" || base === "PlatformHost" || base === "PlatformFeature") {
        touchesFeature = true;
        const first = node.typeArguments?.[0];
        if (first && base !== "WorkspaceFeature") addNames(checker.getTypeAtLocation(first), declared);
      } else if (symbol && symbol.flags & (ts.SymbolFlags.TypeAlias | ts.SymbolFlags.Interface)) {
        collect(checker.getTypeAtLocation(node));
      }
    }
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      const names = clause?.namedBindings;
      if (names && ts.isNamedImports(names) && names.elements.some(s => ["HostService", "FeatureServices"].includes(targetSymbol(checker, s.name)?.name ?? ""))) importsHost = true;
      // verbatimModuleSyntax emits import {} / export {} for inline type specifiers. Both load the target.
      if (!clause?.isTypeOnly) add(node.moduleSpecifier);
    } else if (ts.isExportDeclaration(node)) {
      if (!node.isTypeOnly) add(node.moduleSpecifier);
    } else if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference)) {
      add(node.moduleReference.expression);
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || ts.isIdentifier(node.expression) && node.expression.text === "require")) {
      add(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return { imports: [...imports], declared, dependencies: new Set([...declared, ...borrowed]), touchesFeature, importsHost };
}

const inspect = featureProgram(sources(SRC));
const facts = new Map(files.map(file => [file, inspect(file)]));
const imports = new Map(files.map(file => [file, facts.get(file)!.imports.map(spec =>
  resolve(dirname(file), spec.replace(/\.js$/, ".ts"))).filter(target => text.has(target))]));

/** Follow importers from the services. A pair of re-exports can form a loop yet still reach a service. */
function reachingFeatures(edges: Map<string, string[]>, roots: string[]): Set<string> {
  const users = new Map<string, string[]>();
  for (const [from, targets] of edges) for (const to of targets) {
    const list = users.get(to) ?? [];
    list.push(from);
    users.set(to, list);
  }
  const reached = new Set(roots);
  for (const file of reached) for (const user of users.get(file) ?? []) reached.add(user);
  return reached;
}

const linked = reachingFeatures(imports, files.filter(f => facts.get(f)!.touchesFeature));

/** folder → used folder → where it is said. */
function actualGraph(): Map<string, Map<string, string[]>> {
  const folders = featureFolders();
  const graph = new Map<string, Map<string, string[]>>();
  const add = (from: string, to: string, where: string) => {
    if (from === to) return;
    const edges = graph.get(from) ?? new Map<string, string[]>();
    edges.set(to, [...(edges.get(to) ?? []), where]);
    graph.set(from, edges);
  };
  for (const file of files.filter((f) => !isApi(f))) {
    const from = folderOf(file)!;
    for (const name of facts.get(file)!.dependencies) {
      const to = folders.get(name);
      if (!to) throw new Error(`${rel(file)} 声明了 "${name}"，但 HostService（src/service.ts）没有叫这个名字的 feature`);
      add(from, to, `${rel(file)} 的 Feature<…"${name}"…>`);
    }
    for (const target of imports.get(file)!) {
      const to = folderOf(target);
      if (to && linked.has(target)) add(from, to, `${rel(file)} import 了 ${rel(target)}`);
    }
  }
  return graph;
}

/** Merge service permissions with every directory import, including API code, type references and helpers. */
export function combinedGraph(services: ReturnType<typeof actualGraph>, references: Iterable<readonly [string, string, ...unknown[]]>) {
  const graph = new Map([...services].map(([from, targets]) => [from, new Set(targets.keys())]));
  for (const [from, to] of references) {
    if (from === to || from.startsWith("@") || to.startsWith("@")) continue;
    const targets = graph.get(from) ?? new Set<string>();
    targets.add(to);
    graph.set(from, targets);
  }
  return graph;
}

/** Strongly connected groups of two or more (Tarjan). */
function cycles(graph: Map<string, Set<string>>): string[][] {
  let index = 0;
  const idx = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const on = new Set<string>();
  const out: string[][] = [];
  const visit = (v: string) => {
    idx.set(v, index);
    low.set(v, index++);
    stack.push(v);
    on.add(v);
    for (const w of graph.get(v) ?? []) {
      if (!idx.has(w)) {
        visit(w);
        low.set(v, Math.min(low.get(v)!, low.get(w)!));
      } else if (on.has(w)) low.set(v, Math.min(low.get(v)!, idx.get(w)!));
    }
    if (low.get(v) === idx.get(v)) {
      const group: string[] = [];
      let w: string;
      do {
        w = stack.pop()!;
        on.delete(w);
        group.push(w);
      } while (w !== v);
      if (group.length > 1) out.push(group.sort());
    }
  };
  for (const v of graph.keys()) if (!idx.has(v)) visit(v);
  return out;
}

export { SRC, FEATURES, sources, files, text, facts, rel, folderOf, isApi, featureProgram, reachingFeatures, actualGraph, cycles };
