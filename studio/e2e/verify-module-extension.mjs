// Run after npm run build. This process alone sees the extra declarations and implementations.
// No edits to src/dist, no replacement Host, no test provider in a Studio build.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import ts from "typescript";

const studio = fileURLToPath(new URL("../", import.meta.url));
const path = name => resolve(studio, "packages", name);
const read = file => readFileSync(file, "utf8");
const fixture = name => read(new URL("./fixtures/module-extension/" + name + ".txt", import.meta.url));
function insert(file, marker, extra) {
  const src = read(path(file));
  assert.equal(src.split(marker).length, 2, "入口发生变化 " + file);
  return src.replace(marker, extra);
}

const catalog = "protocol/src/studio-modules.ts";
const ui = "ui/src/modules/index.ts";
const moduleEntry = "host/src/modules/counter.ts";
const feature = "host/src/features/counter/entry.ts";
const view = "ui/src/modules/counter.tsx";
const files = new Map([
  [path(catalog), insert(catalog, "export const studioCatalog = defineStudioModules({", `export const studioCatalog = defineStudioModules({
  counter: { enabled: false, features: ["counter"], dataVersion: 2 },`) + `
declare module "./api.js" {
  interface HostRoutes {
    "GET /api/counter": { req: void; res: { count: number } };
    "PUT /api/counter": { req: { count: number }; res: { count: number } };
  }
}`],
  [path(moduleEntry), fixture("counter.ts")],
  [path(feature), fixture("entry.ts")],
  [path(ui), 'import { counter } from "./counter.js";\n' + insert(ui, "{ teamPlatform } satisfies", "{ teamPlatform, counter } satisfies")],
  [path(view), fixture("counter-ui.tsx")],
]);

// Check the actual production roots, including HostOptions, the merged Builtins type and UI view discriminants.
function checkTypes(pkg, additions) {
  const config = path(pkg + "/tsconfig.json");
  const parsed = ts.getParsedCommandLineOfConfigFile(config, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic(d) { throw Error(String(d.messageText)); } });
  const options = { ...parsed.options, noEmit: true, composite: false, rootDir: studio, paths: {
    "@amo-studio/protocol": [path("protocol/src/index.ts")],
  } };
  const host = ts.createCompilerHost(options);
  const { fileExists, readFile, directoryExists } = host;
  host.readFile = name => files.get(resolve(name)) ?? readFile(name);
  host.fileExists = name => files.has(resolve(name)) || fileExists(name);
  host.directoryExists = name => resolve(name) === dirname(path(feature)) || directoryExists(name);
  const roots = parsed.fileNames.filter(name => !/\.test(-support)?\.tsx?$/.test(name));
  const program = ts.createProgram([...roots, ...additions.map(path)], options, host);
  assert.ok(program.getSourceFile(path(catalog))?.text.includes('features: ["counter"]'));
  const errors = [...parsed.errors, ...ts.getPreEmitDiagnostics(program)];
  if (errors.length) throw Error(ts.formatDiagnostics(errors.slice(0, 20), host));
  console.log(pkg, "typechecked with counter");
}
checkTypes("host", [moduleEntry, feature]);
checkTypes("ui", [view]);

const virtual = new Map();
function compile(file) {
  const src = files.get(file) ?? read(file);
  return ts.transpileModule(src, { fileName: file, compilerOptions: {
    target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX, verbatimModuleSyntax: true,
  } }).outputText;
}
for (const file of files.keys()) {
  const target = file.replace(sep + "src" + sep, sep + "dist" + sep).replace(/\.tsx?$/, ".js");
  virtual.set(pathToFileURL(target).href, compile(file));
}
virtual.set(pathToFileURL(path(catalog)).href, compile(path(catalog)));
const url = name => pathToFileURL(path(name)).href;
const uiRoot = url("ui/dist") + "/";
const loaded = new Set();
const hooks = registerHooks({
  resolve(specifier, ctx, next) {
    if (ctx.parentURL && specifier.startsWith(".")) {
      const href = new URL(specifier, ctx.parentURL).href;
      if (href.startsWith(uiRoot) && href.endsWith(".js") && !virtual.has(href)) {
        const source = path("ui/src/" + href.slice(uiRoot.length, -3));
        const file = [source + ".ts", source + ".tsx"].find(existsSync);
        if (file) virtual.set(href, compile(file));
      }
      if (virtual.has(href)) return { url: href, shortCircuit: true };
    }
    return next(specifier, ctx);
  },
  load(href, ctx, next) {
    if (!virtual.has(href)) return next(href, ctx);
    loaded.add(href);
    return { format: "module", source: virtual.get(href), shortCircuit: true };
  },
});
const root = mkdtempSync(join(tmpdir(), "amo-extension-"));
const dataDir = join(root, "data");
let running;
try {
  const { startHost, StaticCredentialReader, hostPaths } = await import("../packages/host/dist/index.js");
  const { amoToolsFor } = await import("../packages/host/dist/mcp/tools.js");
  const { installedFeatures } = await import("../packages/host/dist/features/index.js");
  const { moduleEntries } = await import("../packages/ui/dist/modules/index.js");
  const { visibleViews } = await import("../packages/ui/dist/shell/views.js");
  const { settingsPages } = await import("../packages/ui/dist/settings/catalog.js");
  const { hostSelection, includeHostFile } = await import("../scripts/host-module-files.mjs");
  for (const spec of ["none", "counter", undefined]) {
    const selection = hostSelection(spec);
    const enabled = spec !== "none";
    assert.equal(selection.counter, enabled);
    assert.equal(includeHostFile("modules/counter.js", selection), enabled);
    assert.equal(includeHostFile("features/counter/entry.js", selection), enabled);
    assert.equal(includeHostFile("features/counterpart/entry.js", selection), true);
  }
  const entryUrl = url("host/dist/modules/counter.js");
  const paths = hostPaths(dataDir);
  const start = choices => startHost({
    ...choices, dataDir, port: 0, profiles: [], credentials: new StaticCredentialReader({}),
    servers: Object.assign(new EventEmitter(), { ensure() { assert.fail("no models"); } }),
    localClaudeHome: join(root, "claude"), claudeAccountsDir: join(root, "accounts"), claudeConfigFile: join(root, "claude.json"),
    codexEnv: { CODEX_HOME: join(root, "codex") },
  });
  async function request(path, status, body) {
    const response = await fetch(running.info.url + path, {
      method: body ? "PUT" : "GET", body: body && JSON.stringify(body),
      headers: { Authorization: "Bearer " + running.token, connection: "close", "content-type": "application/json" },
    });
    assert.equal(response.status, status, path);
    return response.json();
  }
  const stateKey = "module.state:counter";
  let saved;
  for (const [index, choices] of [
    {}, { unity: false, teamPlatform: false, counter: true }, { counter: false }, { counter: true },
  ].entries()) {
    const enabled = !!choices.counter;
    running = await start(choices);
    const { service } = running;
    const settings = await request("/api/settings", 200);
    assert.equal(settings.modules.counter, enabled);
    assert.equal(loaded.has(entryUrl), index > 0);
    assert.equal(installedFeatures(service).filter(f => f.name === "counter").length, Number(enabled));
    const pages = settingsPages(["计数验收"], settings);
    const views = visibleViews(moduleEntries.views, settings).filter(v => v.kind === "counter");
    assert.equal(pages.length, Number(enabled));
    assert.equal(views.length, Number(enabled));
    const tools = amoToolsFor(service, null).filter(t => t.name === "counter_read");
    assert.equal(tools.length, Number(enabled));
    assert.equal(amoToolsFor(service, null, true).some(t => t.name === "counter_read"), false);
    if (!enabled) {
      await request("/api/counter", 404);
      assert.deepEqual(service.store.getKv(stateKey), saved);
      if (!index) service.store.setKv(stateKey, JSON.stringify({ version: 1, value: "9" }));
    } else {
      assert.deepEqual(await request("/api/counter", 200), { count: index === 1 ? 9 : 41 });
      assert.equal(renderToStaticMarkup(createElement(pages[0].render, { settings })), "<label>计数已启用</label>");
      for (const count of [17, 41]) {
        assert.deepEqual(await request("/api/counter", 200, { count }), { count });
        const result = JSON.parse((await tools[0].run({})).content[0].text);
        assert.deepEqual(result, { count });
        assert.equal(renderToStaticMarkup(views[0].render({ kind: "counter", ...result })), "<output>" + count + "</output>");
      }
      await request("/api/counter", 400, { count: "bad" });
      saved = service.store.getKv(stateKey);
      assert.deepEqual(JSON.parse(saved.value), { version: 2, value: '{"count":41}' });
    }
    await running.shutdown();
    running = undefined;
    assert.ok(!existsSync(paths.lock) && !existsSync(paths.info));
    console.log("round", index, settings.modules, "views/pages/tools", views.length, pages.length, tools.length);
  }
  const { events } = await import("../packages/host/dist/modules/counter.js");
  // Exercise the real startup unwind path. A build without the module must still be able to reopen the database.
  for (const [value, reason] of [[JSON.stringify({ version: 3, value: "future" }), /更高版本/], ["broken", /无法读取/]]) {
    running = await start({ counter: false });
    const stored = running.service.store.setKv(stateKey, value);
    await running.shutdown();
    running = undefined;
    await assert.rejects(async () => { running = await start({ counter: true }); }, reason);
    assert.ok(!existsSync(paths.lock) && !existsSync(paths.info));
    running = await start({ counter: false });
    assert.deepEqual(running.service.store.getKv(stateKey), stored);
    await request("/api/counter", 404);
    await running.shutdown();
    running = undefined;
    console.log("rejected, released and reopened with module disabled", String(reason));
  }
  assert.deepEqual(events, Array(2).fill(["create", "register", "start", "resume", "stop"]).flat());
  console.log("lifecycle", events);
} finally {
  try { await running?.shutdown(); } finally {
    hooks.deregister();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}
