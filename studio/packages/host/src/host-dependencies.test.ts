import { readFileSync, readdirSync } from "node:fs";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { createSourceFile, forEachChild, ScriptTarget, type Node } from "typescript";
import { studioCatalog } from "@amo-studio/protocol";
import { dependencies, moduleReference } from "./host-imports.test-support.js";
import { expect, expectTypeOf, it } from "vitest";
import type { FeatureServices, FeatureHost, HostCore } from "./core/feature.js";

const { ids: moduleIds, entries: builtinEntries } = studioCatalog;

it("matches the module entry directory to the catalog without stray production files", () => {
  const files = readdirSync(new URL("./modules/", import.meta.url)).filter(name => !/\.test(-support)?\.ts$/.test(name));
  expect(files.sort()).toEqual(moduleIds.map(id => id + ".ts").sort());
});

it("keeps service instances and lifecycle controls out of the common feature contract", () => {
  type Hidden = keyof FeatureServices | "unity" | "editorSlots" | "startWorkflows" | "stopWorkflows" | "registerResourceQueue";
  expectTypeOf<Extract<keyof HostCore, Hidden>>().toBeNever();
  expectTypeOf<Extract<keyof FeatureHost<"tasks">, Hidden>>().toEqualTypeOf<"tasks">();
});

// feature-deps.test.ts checks feature behaviour. This also sees type dependencies, routes,
// MCP tools and forwarding modules, including callers outside features/. Remove entries as
// callers migrate. Keep the exceptions at file granularity so moving a dependency is visible.
const existing: Record<string, string[]> = {
  "features/gorilla/service": ["modules/teamPlatform"],
  "features/gorilla/mcp": ["modules/teamPlatform"],
  "features/gorilla/routes": ["modules/teamPlatform"],
  "features/teamtasks/service": ["modules/teamPlatform"],
  "features/teamtasks/mcp": ["modules/teamPlatform"],
  "features/teamtasks/routes": ["modules/teamPlatform"],
  "features/teamtasks/plane-bot-chat": ["modules/teamPlatform"],
  "features/unity/mcp": ["modules/unity"],
  "features/unity/acceptance-settings": ["modules/unity"],
  "features/unity/plugin-storage": ["modules/unity"],
  "features/unity/routes": ["modules/unity"],
  "features/unity/task-review": ["modules/unity"],
  "features/unity/editmode/unity-editor-slot": ["modules/unity"],
  "features/unity/project": ["modules/unity"],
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
function runtimeImports(file: string, source: string, includeTypes = false) {
  const deps = new Set<string>();
  function visit(node: Node) {
    const ref = moduleReference(node);
    if (ref && (includeTypes || ref.kind !== "T") && ref.specifier.text.startsWith(".")) {
      deps.add(posix.join(posix.dirname(file), ref.specifier.text).replace(/\.[cm]?[jt]s$/, ""));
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

it("follows side effects retained by verbatimModuleSyntax, re-exports and literal imports", () => {
  expect([...runtimeImports("mcp/bridge", [
    'import type { A } from "../service.js";',
    'export type { A } from "../features/erased.js";',
    'import { type B } from "../features/loaded.js";',
    'export { type E } from "../features/forwarded.js";',
    'export { type C, call } from "../features/one.js";',
    'import "../features/two.js";',
    'const read = () => import("../features/three.js");',
    'const other = require("../features/four.js");',
  ].join("\n"))]).toEqual(["features/loaded", "features/forwarded", "features/one", "features/two", "features/three", "features/four"]);
});

it("keeps the optional entry points and implementations loadable independently", () => {
  const owner = (path: string) => moduleIds.find(id => {
    const { entry, features } = builtinEntries[id];
    return path === entry.slice(2, -3) || features.some(name => path.startsWith("features/" + name + "/"));
  });
  // Type contracts are shared. Only the Host composition root may name optional entry types directly.
  const invalid = (from: string, source: string) => [...runtimeImports(from, source, from !== "host-modules" && from !== "builtin-loader")]
    .filter(to => owner(to) && owner(to) !== owner(from)).map(to => from + " → " + to);
  expect(invalid("modules/teamPlatform", [
    'import type { OrderVerification } from "../features/verification/order-contract.js";',
    'type Concrete = import("../features/unity/shared-review.js").SharedUnityReviews;',
    'export { type A } from "../features/unity/candidate.js";',
    'const load = () => import("./unity.js");',
    'import "../features/gorilla/service.js";',
  ].join("\n"))).toEqual(["modules/teamPlatform → features/unity/shared-review", "modules/teamPlatform → features/unity/candidate", "modules/teamPlatform → modules/unity"]);
  expect(invalid("features/teamtasks/mcp", 'import type { Engine } from "../unity/task-review.js";')).toEqual(["features/teamtasks/mcp → features/unity/task-review"]);
  expect(invalid("service", 'import "./modules/teamPlatform.js";')).toEqual(["service → modules/teamPlatform"]);
  const root = fileURLToPath(new URL(".", import.meta.url));
  const violations = [];
  for (const path of readdirSync(root, { recursive: true, encoding: "utf8" })) {
    if (!/\.[cm]?ts$/.test(path) || /\.test(-support)?\.[cm]?ts$/.test(path)) continue;
    const from = path.replaceAll("\\", "/").replace(/\.[cm]?ts$/, "");
    violations.push(...invalid(from, readFileSync(join(root, path), "utf8")));
  }
  expect(violations).toEqual([]);
});
