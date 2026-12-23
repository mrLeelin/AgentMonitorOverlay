import { readFileSync, readdirSync } from "node:fs";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { preProcessFile } from "typescript";
import { expect, it } from "vitest";

// feature-deps.test.ts checks feature behaviour. This also sees type dependencies, routes,
// MCP tools and forwarding modules, including callers outside features/. Remove entries as
// callers migrate. Keep the exceptions at file granularity so moving a dependency is visible.
const existing: Record<string, string[]> = {
  "features/config/routing-resolve": ["core/role"],
  "features/bots/data": [
    "runtime/runtime", "runtime/antigravity/antigravity-runtime", "runtime/claude/claude-runtime",
    "runtime/codex/codex-runtime", "runtime/deepseek/deepseek-runtime", "runtime/dsh/dsh-runtime", "runtime/pi/pi-runtime",
  ],
  "features/gitreview/session-changes": ["runtime/runtime"],
  "features/guide/role": ["runtime/codex/codex-runtime"],
  "features/sessions/handoff": ["runtime/codex/codex-runtime"],
  "features/worktrees/registry": ["runtime/codex/codex-runtime"],
  "features/worktrees/sparse-shell": ["runtime/agent-shell"],
  "features/worktrees/sparse-unity": ["runtime/agent-shell"],
  "features/gorilla/service": ["service"],
  "features/gorilla/mcp": ["features/index"],
  "features/gorilla/routes": ["features/index"],
  "features/teamtasks/service": ["service"],
  "features/teamtasks/mcp": ["features/index"],
  "features/teamtasks/routes": ["features/index"],
  "features/teamtasks/plane-bot-chat": ["features/bots/mcp"],
  "features/teamtasks/dispatch-facts": ["features/taskplans/service"],
  "features/teamtasks/plane-unity-layout": ["service"],
  "features/teamtasks/resource-queue": ["service", "features/tasks/service"],
  "features/teamtasks/unity-project": ["features/taskplans/worktrees", "features/worktrees/registry"],
  "features/teamtasks/unity-editor-slot": ["core/role", "features/guide/role", "features/orchestration/mcp"],
  "store/plane-bot": [
    "features/botleads/holder", "features/botleads/service", "features/bots/release-plan", "features/bots/service",
    "features/bots/team", "features/config/service", "features/gitreview/rehearsal", "features/guide/role",
    "features/orchestration/mcp", "features/orchestration/service", "features/relays/service", "features/sessions/inbox",
    "features/sessions/service", "features/taskplans/service", "features/taskplans/worktrees", "features/tasks/lead-patch-scope",
    "features/tasks/service", "features/tasks/task-git", "features/verification/resource-queue", "features/worktrees/registry",
    "mcp/tools", "runtime/codex/codex-runtime", "runtime/delivery-tools",
  ],
};

function dependencies(from: string, source: string): string[] {
  const targets = new Set<string>();
  for (const { fileName } of preProcessFile(source, true, true).importedFiles) {
    if (!fileName.startsWith(".")) continue;
    const to = posix.join(posix.dirname(from), fileName).replace(/\.[cm]?[jt]s$/, "");
    if (/^(core|runtime)\//.test(from) && to.startsWith("features/")) targets.add(to);
    if (/^features\/(teamtasks|gorilla)\//.test(from)) continue;
    if (/^(features\/(teamtasks|gorilla)\/|store\/plane-)/.test(to)) targets.add(to);
    if (to.startsWith("features/unity/") && !from.startsWith("features/unity/")) targets.add(to);
  }
  return [...targets];
}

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
