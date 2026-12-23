import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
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
