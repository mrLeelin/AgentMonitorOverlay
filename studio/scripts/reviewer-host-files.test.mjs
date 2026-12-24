import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { reviewerHostFiles } from "./reviewer-host-files.mjs";

let root;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "amo-reviewer-imports-"));
  mkdirSync(join(root, "dist"));
  writeFileSync(join(root, "package.json"), JSON.stringify({
    name: "fixture", type: "module", exports: { ".": { default: "./dist/studio.js" }, "./reviewer": { default: "./dist/local.js" } },
    dependencies: { "@scope/common": "1", ws: "2", unused: "3", "@anthropic-ai/claude-agent-sdk": "4", "@modelcontextprotocol/sdk": "5" },
  }));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("only follows the standalone entry, including a cycle, subpaths and deferred files", () => {
  writeFileSync(join(root, "dist", "studio.js"), 'import "unused";');
  writeFileSync(join(root, "dist", "local.js"), 'import "node:path"; export * from "./core.js"; import "./files.js";');
  writeFileSync(join(root, "dist", "core.js"), 'import "@scope/common/api"; import "./local.js"; const load = () => import("./files.js");');
  writeFileSync(join(root, "dist", "files.js"), 'import "ws";');
  const { files, pkg } = reviewerHostFiles(root);
  expect(files).toEqual(new Set(["local", "core", "files"].map(name => join(root, "dist", name + ".js"))));
  expect(pkg.dependencies).toEqual({ "@scope/common": "1", ws: "2" });
  expect(pkg.exports).toEqual({ "./reviewer": { default: "./dist/local.js" } });
});

it("includes local services under the shared feature roots", () => {
  const folder = join(root, "dist", "features", "viewpacks");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "service.js"), "export class ViewPacksFeature {}");
  mkdirSync(join(root, "dist", "features", "projects"));
  const routes = join(root, "dist", "features", "projects", "routes.js");
  writeFileSync(routes, "export function workspaceRegistrationRoute() {}");
  writeFileSync(join(root, "dist", "local.js"), 'import "./features/viewpacks/service.js"; import "./features/projects/routes.js";');
  const { files } = reviewerHostFiles(root);
  expect(files).toContain(join(folder, "service.js"));
  expect(files).toContain(routes);
});

it.each(['import("./" + name)', 'import "missing";', 'import "../other.js";', 'import "./missing.js";'])("rejects unresolved module input %s", source => {
  writeFileSync(join(root, "dist", "local.js"), source);
  expect(() => reviewerHostFiles(root)).toThrow();
});

it.each(["store/work-order", "store/plane-bot", "runtime/runtime", "mcp/tools", "modules/unity", "modules/teamPlatform", "builtin-loader", "module-distribution", "host-modules", "host-process",
  "host-router", "host-runtimes", "host-runtime-catalog", "feature-registration", "service", "features/index", "features/teamtasks/service",
  "plugins/runner", "plugins/manager", "plugins/packages/usage", "module-ports", "platform-host", "store/module-state",
  "features/taskfiles/task-git", "features/gitreview/service", "features/projects/service", "features/other/service"])("rejects a hidden Studio dependency through a shared module: %s", target => {
  writeFileSync(join(root, "dist", "local.js"), 'import "./shared.js";');
  writeFileSync(join(root, "dist", "shared.js"), `export * from "./${target}.js";`);
  expect(() => reviewerHostFiles(root)).toThrow("独立 Reviewer 引用了 Studio 执行模块 " + target);
});

it.each(["@anthropic-ai/claude-agent-sdk", "@modelcontextprotocol/sdk/client"])("rejects a declared Studio SDK: %s", spec => {
  writeFileSync(join(root, "dist", "local.js"), `import "${spec}";`);
  expect(() => reviewerHostFiles(root)).toThrow("独立 Reviewer 引用了模型或 MCP 依赖");
});
