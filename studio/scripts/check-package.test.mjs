import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { hostSelection, includeHostFile } from "./host-module-files.mjs";
import { checkPackage } from "./check-package.mjs";

let root;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "amo-package-contents-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

function add(path, content = "") {
  const file = join(root, "resources", "app", path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

it.each([
  "node_modules/@amo-studio/protocol/dist/examples.js",
  "packages/protocol/dist/examples.js",
  "packages/testkit/dist/protocol-examples.js",
  "node_modules/@amo-studio/testkit/package.json",
  "packages/host/dist/runtime/fake-servers.test-support.js",
  "node_modules/@amo-studio/host/dist/service.test.js",
  "node_modules/@stablelib/base64/lib/base64.test.js",
  "node_modules/@stablelib/base64/base64.bench.ts",
  "node_modules/safer-buffer/tests.js",
  "node_modules/json-schema-traverse/spec/fixtures/schema.js",
  "node_modules/zod/src/v3/benchmarks/union.ts",
])("rejects test artifacts even when nothing imports them: %s", file => {
  add(file);
  expect(() => checkPackage(root)).toThrow(file);
});

it.each(["packages/host", "node_modules/@amo-studio/host"])("rejects testkit references in the shipped %s manifest", dir => {
  for (const key of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    add(dir + "/package.json", JSON.stringify({ [key]: { "@amo-studio/testkit": "0.0.0" } }));
    expect(() => checkPackage(root)).toThrow(dir + "/package.json");
  }
  add(dir + "/package.json", JSON.stringify({ dependencies: { "@amo-studio/protocol": "0.0.0" } }));
  add("node_modules/other/package.json", JSON.stringify({ devDependencies: { "@amo-studio/testkit": "0.0.0" } }));
  expect(checkPackage(root).unexpected).toEqual([]);
});

it("keeps runtime modules with similar names and still reports missing imports", () => {
  add("node_modules/example/dist/examples.js");
  add("node_modules/@modelcontextprotocol/sdk/dist/esm/spec.types.js");
  add("packages/app/dist/main.js", 'import "./missing.js";');
  expect(checkPackage(root).unexpected).toEqual([expect.stringContaining("./missing.js")]);
});

it("selects only supported modules and keeps the default distribution complete", () => {
  expect(hostSelection()).toEqual({ unity: true, teamPlatform: true });
  expect(hostSelection("teamPlatform,unity")).toEqual(hostSelection());
  for (const value of ["", "none,unity", "unity,unity", "external", "constructor", "../features/unity"]) {
    expect(() => hostSelection(value)).toThrow(/--host-modules/);
  }
});

it.each(["none", "unity", "teamPlatform", "unity,teamPlatform"])("checks the Studio Host distribution %s", spec => {
  const selection = hostSelection(spec);
  const dir = "packages/host/";
  add(dir + "package.json", JSON.stringify({ amoHostModules: selection }));
  add(dir + "dist/builtin-loader.js");
  const files = {
    "bin.js": true,
    "modules/unity.js": selection.unity,
    "modules/teamPlatform.js": selection.teamPlatform,
    "plugins/packages/usage.js": true,
    "plugins/packages/automation.js": true,
    "plugins/packages/desktop.js": true,
    "plugins/packages/memory.js": true,
    "plugins/packages/remote.js": true,
    "plugins/packages/robot-office.js": true,
    "plugins/packages/refs-drive.js": true,
    "plugins/packages/unity.js": selection.unity,
    "plugins/packages/gorilla.js": selection.teamPlatform,
    "plugins/packages/chat.js": selection.teamPlatform,
    "plugins/packages/orders.js": selection.teamPlatform,
    "features/teamtasks/service.js": selection.teamPlatform,
    "features/gorilla/service.js": selection.teamPlatform,
    "features/unity/task-review.js": selection.unity,
    "features/unity/routes.js": selection.unity,
    "features/unity/background.js": selection.unity,
    "features/unity/resident-unity.js": selection.unity,
    "features/unityproject/unity-layout.js": true,
    "features/verification/resource-queue.js": true,
    "store/team-schema.js": true,
  };
  for (const [file, included] of Object.entries(files)) {
    expect(includeHostFile(file, selection)).toBe(included);
    if (included) add(dir + "dist/" + file, "export {}");
  }
  for (const file of ["catalog", "manager", "process", "runner"]) add(dir + "dist/plugins/" + file + ".js", "export {}");
  for (const file of ["runner", "manager", "sandbox", "package", "records"]) add(dir + "dist/plugins/external/" + file + ".js", "export {}");
  expect(checkPackage(root).unexpected).toEqual([]);
  const entry = dir + "dist/modules/unity.js";
  if (selection.unity) rmSync(join(root, "resources/app", entry));
  else add(entry);
  expect(() => checkPackage(root)).toThrow(/modules\/unity/);
});

it("rejects absent, malformed or stale Host selections and implementation residue", () => {
  const dir = "packages/host/";
  add(dir + "dist/builtin-loader.js");
  for (const invalid of [undefined, null, [], { unity: false }, { teamPlatform: false, unity: "yes" }, { ...hostSelection(), extra: true }]) {
    add(dir + "package.json", JSON.stringify({ amoHostModules: invalid }));
    expect(() => checkPackage(root)).toThrow(/清单/);
  }
  add(dir + "package.json", JSON.stringify({ amoHostModules: hostSelection("none") }));
  add(dir + "dist/features/gorilla/unused.js");
  expect(() => checkPackage(root)).toThrow(/features\/gorilla/);
});

it("never copies or accepts a module missing from the compiled-in registry", () => {
  const dir = "packages/host/";
  const path = "modules/unknown.js";
  expect(includeHostFile(path, hostSelection())).toBe(false);
  add(dir + "package.json", JSON.stringify({ amoHostModules: hostSelection("none") }));
  add(dir + "dist/" + path);
  expect(() => checkPackage(root)).toThrow(/modules\/unknown/);
});

it("rejects a Studio manifest without a Host entry even when the entire plugin directory is missing", () => {
  const dir = "packages/host/";
  add(dir + "package.json", JSON.stringify({ amoHostModules: hostSelection("none") }));
  add(dir + "dist/builtin-loader.js", "export {}");
  expect(() => checkPackage(root)).toThrow(/bin\.js/);
  add(dir + "dist/bin.js", "export {}");
  expect(() => checkPackage(root)).toThrow(/plugins\/manager\.js/);
});

it("requires the process runner and exactly the local plugin payloads before packaging", () => {
  const dir = "packages/host/";
  add(dir + "package.json", JSON.stringify({ amoHostModules: hostSelection("none") }));
  for (const file of ["bin", "plugins/catalog", "plugins/manager", "plugins/process"]) add(dir + "dist/" + file + ".js", "export {}");
  expect(() => checkPackage(root)).toThrow(/runner\.js/);
  add(dir + "dist/plugins/runner.js", "export {}");
  for (const name of ["automation", "desktop", "memory", "refs-drive", "remote", "robot-office"]) {
    expect(() => checkPackage(root)).toThrow("packages/" + name + ".js");
    add(dir + "dist/plugins/packages/" + name + ".js", "export {}");
  }
  expect(() => checkPackage(root)).toThrow(/packages\/usage\.js/);
  add(dir + "dist/plugins/packages/usage.js", "export {}");
  expect(() => checkPackage(root)).toThrow(/external\/runner\.js/);
  for (const file of ["runner", "manager", "sandbox", "package", "records"]) add(dir + "dist/plugins/external/" + file + ".js", "export {}");
  expect(checkPackage(root).unexpected).toEqual([]);
  add(dir + "dist/plugins/packages/unknown.js", "export {}");
  expect(() => checkPackage(root)).toThrow(/未登记/);
});
