import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { removeTempDir } from "@amo-studio/testkit";
import type { UnityRecipe } from "../../plugins/unity.js";
import { parseUnityPlan, unityCriteria } from "../../core/unity-test-plan.js";
import type { UnityReviewRun } from "./shared-review.js";
import { evidenceIntact, requestStamp, reuseIdentity, testPlan, UnityReuseCache } from "./shared-reuse.js";
import { UnityVerification } from "./task-review.js";
import { Store } from "../../store/store.js";

const main = "Fixture.Main", extra = "Fixture.Extra";
const recipe: UnityRecipe = { kind: "sequence", args: ["-batchmode", "-testFilter", "$test"], waitForCompletion: false };
const reuse = { sampleVersion: "inventory-1", environment: "offline" };
const request = { resultId: "source", commit: "a", editor: "editor", method: "UnityTests.PlayMode." + main, additionalTests: [extra],
  reuse, criteria: [{ criterion: "coins", entry: "Home.Bind" }, { criterion: "close" }] };

it("matches ordered requirements across personal and team requests without transient submission IDs", () => {
  const criteria = unityCriteria([
    { criterion: "coins", status: "unverified", detail: "pending",
      testEvidence: { binding: { entry: "Home.Bind", samples: [] }, isolation: "isolated", diffReview: "checked" } },
    { criterion: "close", status: "unverified", detail: "pending" },
  ]);
  const original = testPlan(request, true, "visual", 2);
  expect(original.sharing).toBeTruthy();
  expect(testPlan({ ...request, criteria }, true, undefined, 2)).toEqual(original);
  expect(testPlan({ ...request, criteria: [{ criterion: "close", videoStep: "fresh" }] }, true, "visual", 1).sharing).toBeUndefined();
  for (const changed of [{ criteria: [...criteria].reverse() }, { criteria: [{ ...criteria[0]!, entry: "Other.Bind" }, criteria[1]!] },
    { criteria: [criteria[0]!, { ...criteria[1]!, videoStep: "open dialog" }] },
    { reuse: { ...reuse, environment: "new" } }, { reuse: { ...reuse, sampleVersion: "v2" } }]) {
    expect(testPlan({ ...request, ...changed }, true, "visual", 2).sharing).not.toBe(original.sharing);
  }
  expect(testPlan({ ...request, criteria: undefined }, true, "test").sharing).toBeTruthy();
  expect(() => testPlan(request, true, "test")).toThrow();
  expect(() => testPlan(request, true, "compile")).toThrow();
  expect(() => testPlan(request, false, undefined, 2)).toThrow();
  expect(() => testPlan(request, true, "visual", 1)).toThrow();
  expect(() => testPlan({ ...request, criteria: undefined }, true, "visual", 2)).toThrow();
  expect(testPlan({ ...request, reuse: undefined, criteria: undefined }, true, undefined, 2)).toEqual({ additionalTests: [extra] });
});

it.each([[main], [extra, extra], ["UnityTests.PlayMode." + extra], ["Foo.*"], ["Foo.A;Foo.B"], ["One"], [], Array(32).fill(extra)])
  ("does not accept an ambiguous batch (%s)", (...names) => {
    expect(() => parseUnityPlan(main, names, reuse)).toThrow();
  });

let dir: string, source: string, target: string, editor: string;
let run: UnityReviewRun;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "amo-reuse-")));
  source = join(dir, "source"); target = join(dir, "copy"); editor = join(dir, "Unity.exe");
  mkdirSync(source);
  mkdirSync(join(dir, "Packages"));
  for (const name of ["manifest.json", "packages-lock.json"]) writeFileSync(join(dir, "Packages", name), '{"dependencies":{}}');
  writeFileSync(editor, "fixture");
  const xml = '<test-run result="Passed" total="2" passed="2"><test-suite result="Passed"><properties><property name="platform" value="PlayMode"/></properties>' +
    '<test-case name="Main" fullname="Fixture.Main" result="Passed"/><test-case name="Extra" fullname="Fixture.Extra" result="Passed"/></test-suite></test-run>';
  const log = 'AMO_UNITY_RUN_READY\nAMO_UNITY_CHECK {"index":1,"passed":true,"observed":"1"}\nAMO_UNITY_CHECK {"index":2,"passed":true,"observed":"closed"}\nAMO_UNITY_RUN_COMPLETE\n';
  writeFileSync(join(source, "tests.xml"), xml.replace('result="Passed"/>', 'result="Passed"><output><![CDATA[' + log + ']]></output></test-case>'));
  writeFileSync(join(source, "editor.log"), log);
  writeFileSync(join(source, "frame-index.tsv"), "index\tunityFrame\tseconds\n0\t44\t0\n1\t48\t0.066667\n");
  writeFileSync(join(source, "runtime.mp4"), "video fixture");
  run = { ...testPlan(request, true, undefined, 2), key: "checkout", path: dir, workspaceId: "workspace", jobId: "job1", taskId: "source", resultId: "result",
    id: "source-run", item: "test", editor, method: request.method, buildTarget: "android", commit: "a", tree: "tree", expectedChecks: 2,
    seconds: 20, automated: true, state: "ready", video: true, identity: "scope" };
});
afterEach(() => removeTempDir(dir));

it("rejects stale ownership and requires a still approved source report for the reverse direction", async () => {
  const store = new Store(":memory:"), verification = new UnityVerification(store);
  try {
    const workspace = store.addWorkspace({ name: "fixture", path: dir });
    const task = store.createTask({ title: "fixture", workspaceId: workspace.id });
    const session = store.createSession({ taskId: task.id, workspaceId: workspace.id, topicId: null, parentId: null,
      kind: "main", runtime: "codex", profileId: "test", title: "local", status: "idle", runtimeRef: null, writer: "workbench" });
    const local = { ...run, taskId: task.id, workspaceId: workspace.id, executionSessionId: session.id, jobId: "local-task:" + task.id + ":" + workspace.id };
    const allow = (source: UnityReviewRun) => verification.reviews["shareable"](source);
    expect(allow(local)).toBe(true);
    expect(allow({ ...local, workspaceId: "other" })).toBe(false);
    expect(allow({ ...local, executionSessionId: "missing" })).toBe(false);
    expect(allow({ ...local, jobId: "unrelated" })).toBe(false);
    const order = { ...run, taskId: task.id, workspaceId: workspace.id };
    let passed = false;
    expect(allow(order)).toBe(false);
    verification.forOrders().connect({ current: () => true, changed() {}, enabled: () => true, shareable: r => passed && r.id === order.id });
    expect(allow(order)).toBe(false);
    passed = true;
    expect(allow(order)).toBe(true);
    expect(allow({ ...order, id: "unreviewed" })).toBe(false);
    passed = false;
    expect(allow(order)).toBe(false);
  } finally {
    await verification.reviews.stop();
    store.close();
  }
});

it("seals every ordered PNG and its manifest for the same order without enabling general sharing", () => {
  run.image = "png";
  delete run.video;
  run.visualAudit = { frames: 2, changes: "AA==", warnings: [], screenshots: ["open", "close"].map(label => ({ label, sha256: label })) };
  writeFileSync(join(source, "screenshots.json"), '["open","close"]');
  writeFileSync(join(source, "runtime.png"), "first");
  writeFileSync(join(source, "runtime-0001.png"), "second");
  const stamp = requestStamp(run, source, true);
  expect(stamp).toBeTruthy();
  expect(requestStamp(run, source)).toBeUndefined();
  writeFileSync(join(source, "runtime-0001.png"), "changed");
  expect(requestStamp(run, source, true)).not.toBe(stamp);
  rmSync(join(source, "screenshots.json"));
  expect(requestStamp(run, source, true)).toBeUndefined();
});

it("invalidates an idempotent same-task result on Editor replacement or evidence loss", () => {
  const stamp = requestStamp(run, source);
  expect(stamp).toBeTruthy();
  writeFileSync(editor, "replaced Editor");
  expect(requestStamp(run, source)).not.toBe(stamp);
  rmSync(join(source, "tests.xml"));
  expect(requestStamp(run, source)).toBeUndefined();
});

it("excludes unknown targets, a different Editor, recipe, workspace, tree, method or batch, and external dependencies", async () => {
  const batch = { ...run, additionalTests: ["Fixture.Second", "Fixture.First"] };
  const reversed = { ...batch, additionalTests: [...batch.additionalTests].reverse() };
  expect(await reuseIdentity(reversed, dir, recipe)).toBe(await reuseIdentity(batch, dir, recipe));
  expect(batch.additionalTests[0]).toBe("Fixture.Second");
  const key = await reuseIdentity(run, dir, recipe);
  expect(await reuseIdentity({ ...run, noGraphics: true }, dir, recipe)).not.toBe(key);
  expect(key).toBeTruthy();
  const framework = { version: "1.0.0", id: "a", required: true, loaded: false };
  const pinned = { ...run, framework, kitDigest: "digest-a" };
  const version = await reuseIdentity(pinned, dir, recipe);
  expect(version).not.toBe(key);
  expect(await reuseIdentity({ ...pinned, kitDigest: "digest-b" }, dir, recipe)).not.toBe(version);
  expect(await reuseIdentity({ ...pinned, framework: { ...framework, id: "b" } }, dir, recipe)).not.toBe(version);
  expect(await reuseIdentity({ ...pinned, framework: { ...framework, required: false } }, dir, recipe)).not.toBe(version);
  for (const change of [{ editor: "missing" }, { buildTarget: undefined }, { workspaceId: undefined }, { sharing: undefined }, { automated: undefined },
    { tree: "other" }, { workspaceId: "different" }, { method: "other" }, { additionalTests: undefined }, { expectedChecks: 1 }, { seconds: 21 }])
    expect(await reuseIdentity({ ...run, ...change }, dir, recipe)).not.toBe(key);
  expect(await reuseIdentity(run, dir, { ...recipe, kind: "test" })).not.toBe(key);
  writeFileSync(editor, "Editor update");
  expect(await reuseIdentity(run, dir, recipe)).not.toBe(key);
  writeFileSync(join(dir, "Packages", "manifest.json"), '{"dependencies":{"external":"file:../../elsewhere"}}');
  expect(await reuseIdentity(run, dir, recipe)).toBeUndefined();
  rmSync(join(dir, "Packages", "packages-lock.json"));
  expect(await reuseIdentity(run, dir, recipe)).toBeUndefined();
});

it.each(["editor.log", "frame-index.tsv", "tests.xml", "runtime.mp4"])("refuses missing or replaced %s even after a pass", async file => {
  const cache = new UnityReuseCache();
  await cache.remember(run, source);
  const other = { ...run, taskId: "target" };
  writeFileSync(join(source, file), "replacement");
  expect(await cache.restore(other, run, source, target)).toBeUndefined();
  rmSync(join(source, file));
  expect(await cache.restore(other, run, source, target)).toBeUndefined();
});

it("requires original evidence in this Host and never chains, revives failures or follows stale inputs", async () => {
  const cache = new UnityReuseCache(), other = { ...run, taskId: "target" };
  await cache.remember(run, source);
  for (const input of [{ ...run, state: "failed" as const }, { ...run, expired: true as const }, { ...run, reusedFrom: { runId: "old", commit: "a" } }])
    expect(await cache.restore(other, input, source, target)).toBeUndefined();
  expect(await cache.restore(run, run, source, target)).toBeUndefined();
  expect(await cache.restore({ ...other, identity: "other" }, run, source, target)).toBeUndefined();
  expect(await new UnityReuseCache().restore(other, run, source, target)).toBeUndefined();
});

it.skipIf(process.platform !== "win32").each(["tests.xml", "frame-index.tsv", "editor.log", "ok"])("revalidates sealed evidence, including mismatched %s", async which => {
  const cache = new UnityReuseCache(), other = { ...run, taskId: "target" };
  if (which !== "ok") writeFileSync(join(source, which), "invalid");
  await cache.remember(run, source);
  const files = await cache.restore(other, run, source, target);
  expect(evidenceIntact(target, files)).toBe(which === "ok");
  if (which === "ok") {
    writeFileSync(join(target, "tests.xml"), "changed");
    expect(evidenceIntact(target, files)).toBe(false);
  }
});
