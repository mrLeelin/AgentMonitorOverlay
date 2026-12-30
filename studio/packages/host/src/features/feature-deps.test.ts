import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createSourceFile, forEachChild, ScriptTarget, type Node } from "typescript";
import { moduleReference } from "../host-imports.test-support.js";
import { describe, expect, it } from "vitest";
import { SRC, FEATURES, sources, files, text, facts, rel, folderOf, isApi, featureProgram, reachingFeatures, actualGraph, combinedGraph, cycles } from "./feature-graph.test-support.js";

// Which features use which (plans/host-structure.md 8c, 2026-11-06). A feature names the others it uses in its class,
// `class DutyFeature extends Feature<"sessions" | "tasks">`, and only those are on its `this.f` (core/feature.ts); a
// module of its folder that needs the Host takes `FeatureHost<…>` the same way (guide/role.ts, remote's parts). Read
// from the sources here, with the value imports of another feature's files, as a graph by folder (features/<name>):
//   - an edge not in GRAPH below fails, and so does one in GRAPH that is gone (take it out);
//   - every cycle between features fails, including one made entirely of declared edges.
// Not counted: routes.ts and mcp.ts (the API, handed the whole Host), tests, `import type`, and imports of a file that
// reaches no feature itself (repository/git.ts: plain helpers that happen to live in a folder).

const HOW = "（依赖图：src/features/feature-deps.test.ts；为什么、怎么拆：plans/host-structure.md 的 8c）";

/** features/<folder> → the folders it uses. Sorted; GRAPH lists every folder that uses another. */
const GRAPH: Record<string, string[]> = {
  canvasreview: ["canvas", "sessions", "tasks"],
  cli: ["gitreview"],
  collab: ["sessions"],
  config: ["channels", "claudeaccounts", "scratchpad"],
  datamgmt: ["attachments", "projects"],
  devices: ["attachments", "bots", "canvas", "config", "orchestration", "sessions", "tasks", "topics"],
  duty: ["sessions", "tasks"],
  bots: ["attachments", "canvas", "datamgmt", "duty", "gitreview", "orchestration", "sessions", "sharedcontext", "taskplans", "tasks", "topics"],
  botleads: ["attachments", "bots", "canvas", "orchestration", "sessions", "taskplans", "tasks", "topics"],
  gitreview: ["attachments", "orchestration", "sessions"],
  gorilla: ["botleads", "bots", "datamgmt", "sessions", "tasks", "topics"],
  guide: ["botleads", "config"],
  taskfiles: ["botleads", "bots", "orchestration", "sessions", "taskplans", "tasks", "worktrees"],
  marks: ["openin"],
  orchestration: ["attachments", "collab", "sessions", "sharedcontext", "tasks"],
  planning: ["canvas", "tasks"],
  projects: ["tasks"],
  relays: ["collab", "sessions", "sharedcontext", "taskplans", "tasks"],
  responsibility: ["botleads", "bots", "config", "orchestration", "sessions", "tasks"],
  review: ["sessions"],
  scratchpad: ["attachments"],
  sessions: ["attachments", "config", "sharedcontext", "tasks"],
  taskplans: ["canvas", "collab", "config", "orchestration", "sessions", "sharedcontext", "tasks", "topics"],
  tasks: ["attachments", "canvas", "config", "mcp"],
  teamtasks: ["attachments", "botleads", "bots", "gorilla", "orchestration", "sessions", "tasks", "topicdocs", "topics"],
  unity: ["verification"],
  verification: ["orchestration", "sessions"],
  topicmemory: ["config"],
  topics: ["tasks"],
  worktrees: ["bots", "taskplans", "tasks"],
};

describe("feature dependencies", () => {
  const graph = actualGraph();
  const plain = new Map([...graph].map(([k, v]) => [k, new Set(v.keys())]));

  it("matches GRAPH: a new dependency is declared on purpose", () => {
    const added: string[] = [];
    for (const [from, edges] of graph) {
      for (const [to, where] of edges) {
        if (!GRAPH[from]?.includes(to)) added.push(`features/${from} 新用到了 features/${to}（${where.join("；")}）`);
      }
    }
    const gone = Object.entries(GRAPH).flatMap(([from, tos]) => tos.filter((to) => !plain.get(from)?.has(to)).map((to) => `${from} → ${to}`));
    expect(
      added,
      `有新的 feature 依赖。确认该有，就把它加进 GRAPH；如果它让两个 feature 互相用到（下一条测试会说），先想办法不要它：把公共的判断挪进 core/（像 core/role.ts、core/shared.ts 的 sessionMoving），或者在 src/service.ts 里用回调接起来（像 this.tasks.latestDelivery）${HOW}`,
    ).toEqual([]);
    expect(gone, `这些依赖已经没了，把它们从 GRAPH 里删掉${HOW}`).toEqual([]);
  });

  it("has no cycles between features", () => {
    const groups = cycles(plain);
    const edges = groups.flatMap(group => group.flatMap(from =>
      [...graph.get(from)!].filter(([to]) => group.includes(to)).map(([to, where]) => `${from} → ${to}（${where.join("；")}）`)));
    expect(edges, `功能模块形成循环依赖。共用判断下沉到 core/，跨模块操作在 Host 装配处连接${HOW}`).toEqual([]);
  });

  it("also keeps whole directories acyclic including helpers, API entries, types and literal dynamic imports", () => {
    const reasons: [string, string, string][] = [];
    for (const file of files) {
      const from = folderOf(file);
      if (!from) continue;
      const tree = createSourceFile(file, text.get(file)!, ScriptTarget.Latest);
      const visit = (node: Node) => {
        const spec = moduleReference(node)?.specifier.text;
        if (spec?.startsWith(".")) {
          const to = folderOf(resolve(dirname(file), spec));
          if (to && to !== from) {
            reasons.push([from, to, rel(file) + " → " + spec]);
          }
        }
        forEachChild(node, visit);
      };
      visit(tree);
    }
    const loops = cycles(combinedGraph(graph, reasons));
    for (const [from, targets] of graph) for (const [to, evidence] of targets) reasons.push([from, to, from + " → " + to + " / " + evidence.join(", ")]);
    expect(reasons.filter(([from, to]) => loops.some(g => g.includes(from) && g.includes(to))).map(row => row[2]),
      "目录出现循环。请将共同使用的代码放到不依赖调用方的模块。" + HOW).toEqual([]);
  });

  it("rejects a service call returning through a helper even though neither graph alone contains a cycle", () => {
    const services = new Map([["bots", new Map([["sessions", ["Feature"]]])]]);
    const helper = [["sessions", "bots", "data.ts"]] as const;
    expect(cycles(combinedGraph(services, []))).toEqual([]);
    expect(cycles(combinedGraph(new Map(), helper))).toEqual([]);
    expect(cycles(combinedGraph(services, helper))).toEqual([["bots", "sessions"]]);
  });

  it("checks side effects, mixed imports, re-exports and literal dynamic imports", () => {
    const testFile = join(FEATURES, "tasks", "imports.fixture.ts");
    const inspectImports = featureProgram([], new Map([[testFile, [
      "import './start.js';",
      "import type { A } from './types.js';",
      "export type { A } from './erased.js';",
      "import { type B } from './interfaces.js';",
      "export { type C } from './models.js';",
      "import D, { type E } from './default.js';",
      "export { type T, run } from './worker.js';",
      "export * from './all.js';",
      "const load = () => import('./late.js');",
      "type Hidden = import('./shape.js').Shape;",
      "const helper = require('./helper.js');",
      "// import './example.js';",
      "const sample = \"import('./example.js')\";",
    ].join("\n")]]));
    expect(inspectImports(testFile).imports).toEqual(["./start.js", "./interfaces.js", "./models.js", "./default.js", "./worker.js", "./all.js", "./late.js", "./helper.js"]);
  });

  it("resolves renamed, forwarded, inline and borrowed host types in the caller's own folder", () => {
    const example = join(FEATURES, "tasks", "caller.fixture.ts");
    const inspectExample = featureProgram([join(SRC, "core/feature.ts"), join(SRC, "service.ts")], new Map([
      [join(SRC, "core/aliases.fixture.ts"), [
        'import type { FeatureHost, FeatureName } from "./feature.js";',
        'export interface Inherited extends FeatureHost<"worktrees"> {}',
        'export type Preselected = FeatureHost<"collab">;',
        'export type Mixed<T extends FeatureName> = FeatureHost<T | "bots">;',
      ].join("\n")],
      [join(FEATURES, "tasks", "bridge.fixture.ts"), [
        'export type { FeatureHost as Access } from "../../core/feature.js";',
        'export type { Mixed, Preselected, Inherited } from "../../core/aliases.fixture.js";',
      ].join("\n")],
      [example, [
        'import { Feature as Base } from "../../core/feature.js";',
        'import type { Access, Mixed, Preselected, Inherited } from "./bridge.fixture.js";',
        'class Custom extends Base<"review"> {}',
        'type Inline = import("../../core/feature.js").FeatureHost<"attachments">;',
        'type Whole = import("../../service.js").HostService;',
        'function run(a: Access<"sessions">, b: Mixed<"canvases">, c: Preselected, d: Inherited) {}',
        '// FeatureHost<"duty">',
        'const hint = \'Feature<"topics">\';',
      ].join("\n")],
    ]));
    const scan = inspectExample(example);
    expect(scan.importsHost).toBe(true);
    expect(scan.imports).toEqual(["../../core/feature.js"]);
    expect([...scan.declared].sort()).toEqual(["attachments", "review", "sessions"]);
    expect([...scan.dependencies].sort()).toEqual(["attachments", "bots", "canvases", "collab", "review", "sessions", "worktrees"]);
    expect(cycles(new Map([["sessions", new Set(["tasks"])], ["tasks", scan.dependencies]]))).toEqual([["sessions", "tasks"]]);
  });

  it("rejects borrowing the entire service catalog even through a renamed import", () => {
    const example = join(FEATURES, "tasks", "catalog.fixture.ts");
    const scan = featureProgram([join(SRC, "core/feature.ts"), join(SRC, "service.ts")], new Map([
      [example, 'import type { FeatureServices as All } from "../../core/feature.js"; type Context = All;'],
    ]));
    expect(scan(example).importsHost).toBe(true);
  });

  it("rejects a whole Host obtained from the MCP context, including an indexed alias", () => {
    const kit = join(SRC, "mcp", "context.fixture.ts");
    const handler = join(FEATURES, "tasks", "handler.fixture.ts");
    const whole = join(FEATURES, "tasks", "whole.fixture.ts");
    const alias = join(FEATURES, "tasks", "alias.fixture.ts");
    const inspectFixture = featureProgram([], new Map([
      [kit, 'class HostService {} export interface ToolContext { service: HostService } export type Ctx = ToolContext;'],
      [alias, 'import type { Ctx } from "../../mcp/context.fixture.js"; function handle(ctx: Ctx) { return ctx.service; }'],
      [handler, 'import type { ToolContext as C } from "../../mcp/context.fixture.js"; type Service = C["service"];'],
      [whole, 'import type { ToolContext as C } from "../../mcp/context.fixture.js"; function run(ctx: C) {}'],
    ]));
    expect(inspectFixture(handler).importsHost).toBe(true);
    expect(inspectFixture(alias).importsHost).toBe(true);
    expect(inspectFixture(whole).importsHost).toBe(true);
  });

  it("finds indirect cycles and distinguishes a plain helper loop from a loop reaching a feature", () => {
    const graph = new Map([["a", ["b", "service"]], ["b", ["a"]], ["x", ["y"]], ["y", ["x"]]]);
    expect([...reachingFeatures(graph, ["service"])].sort()).toEqual(["a", "b", "service"]);
    const base = new Map([["review", new Set(["sessions"])], ["sessions", new Set(["tasks"])]]);
    expect(cycles(base)).toEqual([]);
    base.set("tasks", new Set(["review"]));
    expect(cycles(base)).toEqual([["review", "sessions", "tasks"]]);
  });

  it("declares only features it uses", () => {
    const unused: string[] = [];
    for (const file of files.filter(f => !isApi(f) && facts.get(f)!.declared.size)) {
      const folderText = files.filter((f) => folderOf(f) === folderOf(file) && !isApi(f)).map((f) => text.get(f)!).join("\n");
      for (const name of facts.get(file)!.declared) if (!new RegExp(`\\.${name}\\b`).test(folderText)) unused.push(`${rel(file)}："${name}"`);
    }
    expect(unused, `声明了却没用到的 feature：从 Feature<…> 里删掉${HOW}`).toEqual([]);
  });

  it("reaches the Host only through Feature<…> / FeatureHost<…> outside the API files", () => {
    const whole = files.filter(f => !isApi(f) && facts.get(f)!.importsHost).map(rel);
    expect(whole, `这些文件拿了整个 HostService，它们用到哪些 feature 就看不出来了：改成 FeatureHost<"用到的"…>（core/feature.ts）${HOW}`).toEqual([]);
  });
});
it("keeps shared verification, role selection and snapshots independent of the EditMode implementation", () => {
  for (const file of [join(SRC, "core/role.ts"), join(FEATURES, "guide/role.ts"), join(FEATURES, "taskplans/worktrees.ts"),
    ...sources(join(FEATURES, "verification"))]) {
    expect(readFileSync(file, "utf8"), file).not.toMatch(/from ".*(?:unity\/editmode|teamtasks\/unity-)/);
  }
});
