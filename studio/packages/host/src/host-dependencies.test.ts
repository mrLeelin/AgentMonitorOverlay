import { readFileSync, readdirSync } from "node:fs";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { createSourceFile, forEachChild, isCallExpression, isExportDeclaration, isExternalModuleReference, isIdentifier, isImportDeclaration, isImportEqualsDeclaration, isNamedExports, isNamedImports, SyntaxKind, isStringLiteralLike, ScriptTarget, type Node } from "typescript";
import { dependencies } from "./host-imports.test-support.js";
import { expect, expectTypeOf, it } from "vitest";
import type { FeatureServices, FeatureHost, HostCore } from "./core/feature.js";

it("keeps service instances and lifecycle controls out of the common feature contract", () => {
  type Hidden = keyof FeatureServices | "unity" | "editorSlots" | "startWorkflows" | "stopWorkflows" | "registerResourceQueue";
  expectTypeOf<Extract<keyof HostCore, Hidden>>().toBeNever();
  expectTypeOf<Extract<keyof FeatureHost<"tasks">, Hidden>>().toEqualTypeOf<"tasks">();
});

// feature-deps.test.ts checks feature behaviour. This also sees type dependencies, routes,
// MCP tools and forwarding modules, including callers outside features/. Remove entries as
// callers migrate. Keep the exceptions at file granularity so moving a dependency is visible.
const existing: Record<string, string[]> = {
  "features/gorilla/service": ["host-modules"],
  "features/gorilla/mcp": ["host-modules"],
  "features/gorilla/routes": ["host-modules"],
  "features/teamtasks/service": ["host-modules"],
  "features/teamtasks/mcp": ["host-modules"],
  "features/teamtasks/routes": ["host-modules"],
  "features/teamtasks/plane-bot-chat": ["host-modules"],
  "features/unity/order-contract": ["features/teamtasks/mcp", "features/teamtasks/plane-bot-jobs", "features/teamtasks/service"],
  "features/unity/layout": ["host-modules", "features/teamtasks/plane-bot-jobs", "features/teamtasks/plane-original-review"],
  "features/unity/mcp": ["host-modules"],
  "features/unity/task-review": ["host-modules"],
  "features/unity/editmode/unity-editor-slot": ["host-modules"],
  "features/unity/delivery": ["host-modules"],
  "features/unity/project": ["host-modules", "features/worktrees/occupancy", "features/worktrees/sparse-unity", "features/sessions/unity-worktree", "features/teamtasks/plane-original-review-git"],
  "store/plane-bot": ["store/work-order"],
};

it("keeps work order SQL in storage and platform modules", () => {
  const source = [
    '// SELECT * FROM plane_old_example',
    'db.prepare("SELECT 1 FROM plane_bot_jobs WHERE bot_id = ?")',
    'db.prepare(`SELECT ${fields} FROM [plane_bot_approvals] WHERE job_id = ?`)',
    'db.prepare("update plane_bot_jobs set bot_id = ?")',
  ].join("\n");
  expect(dependencies("features/bots/service", source)).toEqual(["SQL plane_bot_jobs", "SQL plane_bot_approvals"]);
  for (const from of ["store/work-order", "features/teamtasks/plane-bot-jobs", "features/gorilla/board"]) {
    expect(dependencies(from, source)).toEqual([]);
  }
});

it("checks type imports, re-exports and literal dynamic imports without counting comments or metadata", () => {
  expect(dependencies("features/verification/check", [
    'import type { A } from "../teamtasks/a.js";',
    'type B = import("../gorilla/b.js").B;',
    'export * from "../../store/plane-bot.js";',
    'const c = import("../unity/c.js");',
    'const meta = { owner: "../../store/plane-other.ts" };',
    '// import "../teamtasks/old.js";',
  ].join("\n"))).toEqual(["features/teamtasks/a", "features/gorilla/b", "store/plane-bot", "features/unity/c"]);
});

it("counts platform callers of Unity without treating their own storage as an external dependency", () => {
  expect(dependencies("features/teamtasks/jobs", [
    'import type { OrderVerification } from "../unity/order-contract.js";',
    'import { UnityVerification } from "../unity/task-review.js";',
    'import { Job } from "../../store/plane-bot.js";',
  ].join("\n"))).toEqual(["features/unity/order-contract", "features/unity/task-review"]);
});

it("prevents new Host dependencies on feature implementations and work order storage", () => {
  const root = fileURLToPath(new URL(".", import.meta.url));
  const actual = new Set<string>();
  for (const path of readdirSync(root, { recursive: true, encoding: "utf8" })) {
    if (!/\.[cm]?ts$/.test(path) || /\.test(-support)?\.[cm]?ts$/.test(path)) continue;
    const from = path.replaceAll("\\", "/").replace(/\.[cm]?ts$/, "");
    for (const to of dependencies(from, readFileSync(join(root, path), "utf8"))) actual.add(from + " → " + to);
  }
  const expected = new Set(Object.entries(existing).flatMap(([to, callers]) => callers.map(from => from + " → " + to)));
  expect([...actual].filter(edge => !expected.has(edge)).sort(), "新增依赖请先核对模块职责，见 plans/host-structure.md").toEqual([]);
  expect([...expected].filter(edge => !actual.has(edge)).sort(), "已移除的依赖请同步从 existing 删除").toEqual([]);
});

/** The runtime imports protocol helpers from MCP. Those must not pull in the tool catalog, even indirectly. */
function runtimeImports(file: string, source: string) {
  const deps = new Set<string>();
  function add(node: Node | undefined) {
    if (node && isStringLiteralLike(node) && node.text.startsWith(".")) {
      deps.add(posix.join(posix.dirname(file), node.text).replace(/\.[cm]?[jt]s$/, ""));
    }
  }
  function visit(node: Node) {
    if (isImportDeclaration(node)) {
      const clause = node.importClause, bindings = clause?.namedBindings;
      if (!clause?.isTypeOnly && (!bindings || clause?.name || !isNamedImports(bindings) || !bindings.elements.length || bindings.elements.some(e => !e.isTypeOnly))) add(node.moduleSpecifier);
    } else if (isExportDeclaration(node)) {
      const bindings = node.exportClause;
      if (!node.isTypeOnly && (!bindings || !isNamedExports(bindings) || !bindings.elements.length || bindings.elements.some(e => !e.isTypeOnly))) add(node.moduleSpecifier);
    } else if (isImportEqualsDeclaration(node) && !node.isTypeOnly && isExternalModuleReference(node.moduleReference)) {
      add(node.moduleReference.expression);
    } else if (isCallExpression(node) && (node.expression.kind === SyntaxKind.ImportKeyword || isIdentifier(node.expression) && node.expression.text === "require")) {
      add(node.arguments[0]);
    }
    forEachChild(node, visit);
  }
  visit(createSourceFile(file + ".ts", source, ScriptTarget.Latest));
  return deps;
}

it("keeps core, runtime and storage independent of feature code through transitive imports", () => {
  const root = fileURLToPath(new URL(".", import.meta.url));
  const sources = new Map<string, string>();
  const queue = new Map<string, string[]>();
  for (const path of readdirSync(root, { recursive: true, encoding: "utf8" })) {
    if (!/\.[cm]?ts$/.test(path) || /\.test(-support)?\.[cm]?ts$/.test(path)) continue;
    const from = path.replaceAll("\\", "/").replace(/\.[cm]?ts$/, "");
    sources.set(from, join(root, path));
    if (/^(core|runtime|store|guidance)\//.test(from)) queue.set(from, [from]);
  }
  const imports: string[] = [];
  for (const [from, chain] of queue) {
    for (const target of runtimeImports(from, readFileSync(sources.get(from)!, "utf8"))) {
      const to = sources.has(target) ? target : target + "/index";
      if (queue.has(to)) continue;
      if (to.startsWith("features/") || !sources.has(to)) imports.push([...chain, to].join(" → "));
      else queue.set(to, [...chain, to]);
    }
  }
  expect(imports).toEqual([]);
});

it("follows both re-exports and literal imports without treating type declarations as executable", () => {
  expect([...runtimeImports("mcp/bridge", [
    'import type { A } from "../service.js";',
    'import { type B } from "../features/unused.js";',
    'export { type C, call } from "../features/one.js";',
    'import "../features/two.js";',
    'const read = () => import("../features/three.js");',
    'const other = require("../features/four.js");',
  ].join("\n"))]).toEqual(["features/one", "features/two", "features/three", "features/four"]);
});
