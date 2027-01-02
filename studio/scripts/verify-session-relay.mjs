// Windows smoke: real Electron Node, native codex app-server and isolated local model.
// Exercise the production candidate, reservation, database and process transfer twice.
import assert from "node:assert/strict";
import { fork, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { closeSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { defaultScript, startMockModel, startMockAnthropic, MOCK_MODEL_CATALOG, removeTempDir } from "@amo-studio/testkit";
import { createStage } from "./restart-files.mjs";
import { prepareRuntime, restoreRelayEndpoint, retireWhenIdle } from "./runtime-handover.mjs";

const studio = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const build = process.env.AMO_E2E_BUILD_DIR ?? studio;
const electron = join(studio, "node_modules/electron/dist/electron.exe");
const { restartSignature, businessBuild } = await import(pathToFileURL(join(build, "packages/host/dist/restart-signature.js")).href);
const builds = join(studio, "build");
mkdirSync(builds, { recursive: true });
const root = mkdtempSync(join(builds, "relay-smoke-"));
const data = join(root, "data");
const home = join(root, "codex-home");
const path = join(root, "workspace");
const log = join(data, "host.log");
let inGap = false;
let issuedToolInGap = false;
const mock = await startMockModel({ script(req) {
  if (req.afterToolOutput && req.lastUserText.includes("once.txt") && req.toolOutputsSinceUser === 1) {
    issuedToolInGap = inGap;
    return defaultScript({ ...req, afterToolOutput: false, lastUserText: "[[mcp: amo_whoami]]" });
  }
  return defaultScript(req);
} });
const claude = process.argv.includes("--claude") ? await startMockAnthropic() : null;
const desktop = process.argv.includes("--desktop");
const env = { ...process.env, ELECTRON_RUN_AS_NODE: "1", AMO_STUDIO_VERSION: "dev", AMO_STUDIO_TEST: "1", AMO_STUDIO_DATA_DIR: data,
  AMO_STUDIO_UI_DIR: join(root, "packages/ui/dist"),
  AMO_STUDIO_PORT: "0", AMO_STUDIO_TEST_PROVIDER_URL: mock.baseUrl, AMO_STUDIO_TEST_CATALOG: MOCK_MODEL_CATALOG,
  AMO_STUDIO_TEST_CODEX_HOME: home, AMO_HOME: join(root, "amo-home"), AMO_LOCAL_HOME: join(root, "amo-local"), GIT_CEILING_DIRECTORIES: root,
  ...(claude ? { AMO_STUDIO_TEST_CLAUDE_URL: claude.baseUrl } : {}) };
const read = (name) => JSON.parse(readFileSync(join(data, name), "utf8"));
const info = () => read("host.json");
const provider = () => read("codex/codex-servers.json")["codex-mock"].pid;
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(label, predicate, ms = 20000) {
  const deadline = Date.now() + ms;
  do {
    const result = await predicate();
    if (result) return result;
    await delay(80);
  } while (Date.now() < deadline);
  throw new Error("Timeout: " + label);
}
async function send(route, body, key = "host-token") {
  const token = readFileSync(join(data, key), "utf8").trim();
  return fetch(info().url + "/api/" + route, {
    method: body ? "POST" : "GET", headers: { authorization: "Bearer " + token, "content-type": "application/json", connection: "close" },
    body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(30000),
  });
}
async function api(route, body) {
  const res = await send(route, body);
  const result = await res.json();
  assert.ok(res.ok, route + ": " + result.error?.message);
  return result;
}

const packages = ["host", "protocol", "locate", "reviewer", "updates", "traymenu"];
function compileFixture(dest) {
  cpSync(join(build, "packages/host/assets"), join(dest, "packages/host/assets"), { recursive: true });
  for (const name of packages) {
    const dir = "packages/" + name;
    cpSync(join(build, dir, "dist"), join(dest, dir, "dist"), { recursive: true, filter: (file) => !file.endsWith(".map") });
    copyFileSync(join(studio, dir, "package.json"), join(dest, dir, "package.json"));
  }
}

let candidate;
let relayPid;
let serverPid;
let shell;

// Exercise startup without any real account or model. The fault injection and
// protocol change below exist only in this disposable compiled fixture.
async function verifyGuards() {
  const guard = join(root, "guard");
  mkdirSync(guard);
  for (const [file, value] of [["host.lock", String(process.pid)], ["host-token", "test-owner"], ["mcp-token", "test-mcp"]]) {
    writeFileSync(join(guard, file), value);
  }
  const options = { cwd: guard, profiles: [], credentials: { read: () => null } };
  const dir = join(root, "packages/host/dist/relay");
  const { SessionRelay } = await import(pathToFileURL(join(build, "packages/host/dist/relay/client.js")).href);
  const wire = join(dir, "wire.js");
  const source = readFileSync(wire, "utf8");
  const start = async (inject) => {
    const boot = join(dir, "test-boot.mjs");
    writeFileSync(boot, inject ? `
      process.once("disconnect", () => {
        setImmediate(() => { throw new Error("private-fault-message"); });
        setTimeout(() => Promise.reject(new Error("private-fault-message")), 20);
      });
      await import("./daemon.js");
    ` : 'await import("./daemon.js");');
    const child = fork(boot, [], { windowsHide: true, execArgv: [], stdio: ["ignore", "ignore", "pipe", "ipc"],
      env: { ...env, AMO_STUDIO_DATA_DIR: guard } });
    let messages = "";
    child.stderr.on("data", chunk => { messages += chunk; });
    const [endpoint] = await once(child, "message", { signal: AbortSignal.timeout(10000) });
    unlinkSync(boot);
    if (inject) {
      await until("fault handlers", () => messages.includes("uncaught exception") && messages.includes("unhandled rejection"));
      assert.ok(!messages.includes("private-fault-message"));
    }
    return endpoint;
  };
  const port = Number(new URL(mock.baseUrl).port);
  const original = await start(true);
  const first = await SessionRelay.open(options, "test-owner");
  try {
    assert.equal(first.endpoint.pid, original.pid);
    let finished = false;
    const early = first.ensure("missing").catch(err => { finished = true; return err; });
    await delay(100);
    assert.equal(finished, false);
    await first.serve(port);
    assert.match((await early).message, /渠道已经没有了/);
    assert.equal(await first.park(() => ({}), () => true), false);
  } finally { await first.stopAll(); }
  await until("faulted test daemon exits", () => !alive(original.pid));
  try {
    writeFileSync(wire, source.replace(/export const RELAY_VERSION = \d+;/, "export const RELAY_VERSION = 991;"));
    const old = await start(false);
    assert.equal(old.version, 991);
    const next = await SessionRelay.open(options, "test-owner");
    try {
      assert.notEqual(next.endpoint.pid, old.pid);
      await next.serve(port);
      await until("idle old protocol retires", () => !alive(old.pid));
    } finally { await next.stopAll(); }
  } finally { writeFileSync(wire, source); }
  console.log("Daemon survived both injected faults, queued early workflow and replaced an idle incompatible server.");
}

async function openWindow() {
  if (!desktop) return;
  const options = { ...env, AMO_STUDIO_KEEPALIVE_MS: "400", AMO_STUDIO_EXPECT_HOST: String(info().pid) };
  delete options.ELECTRON_RUN_AS_NODE;
  shell = spawn(electron, [join(build, "packages/app/dist/main.js")], { cwd: root, env: options, stdio: "ignore", windowsHide: true });
  await until("Electron workbench snapshot and event subscription", () => {
    assert.equal(shell.exitCode, null);
    if (!existsSync(join(data, "shell.json"))) return false;
    const window = read("shell.json");
    return window.ready && window.pid === shell.pid && window.hostPid === info().pid;
  });
  console.log("Electron ready", shell.pid, "attached to desktop Host", info().pid);
}

async function launch(port, show = desktop) {
  const fd = openSync(log, "a");
  const child = spawn(electron, [join(root, "packages/host/dist/bin.js")], {
    cwd: root, env: { ...env, AMO_STUDIO_PORT: String(port) }, stdio: ["ignore", fd, fd], windowsHide: true,
  });
  closeSync(fd);
  await until("startup", () => { assert.equal(child.exitCode, null); return existsSync(join(data, "host.json")) && info().runtimePid === child.pid; });
  if (show) await openWindow();
  return child;
}

async function prepare() {
  const before = info();
  const stage = createStage(root);
  compileFixture(stage);
  // Change a resident module so the fingerprints really differ across the install.
  const suffix = "\n// smoke generation " + basename(stage) + "\n";
  const mod = "packages/host/dist/host-process.js";
  const code = readFileSync(join(stage, mod), "utf8") + suffix;
  writeFileSync(join(stage, mod), code);
  const signature = restartSignature(stage);
  assert.notEqual(signature, before.restartSignature);
  const business = businessBuild(join(stage, "packages/host/dist")).signature;
  candidate = await prepareRuntime({ root, stage, electron, env, port: before.port, signature, business });
  assert.equal(candidate.relay, before.relay);
  return async (gap, rejectCandidate = false, contend = false) => {
    const request = { expectedPid: before.pid, expectedRuntimePid: before.runtimePid, successorPid: candidate.pid, relay: candidate.relay };
    assert.equal((await send("shutdown", request, "mcp-token")).status, 401);
    assert.equal((await send("shutdown", { ...request, successorPid: process.pid })).status, 409);
    assert.equal((await send("shutdown", { ...request, relay: candidate.relay + 1 })).status, 409);
    assert.equal((await send("shutdown", { expectedPid: before.pid })).status, 409);
    const deadline = Date.now() + 12000;
    await retireWhenIdle({
      probe: () => api("health"), progress() {}, delayMs: 150,
      check() { candidate.check(); assert.ok(Date.now() < deadline, "live handover did not become available"); },
      shutdown() { throw new Error("waited for idle instead of handing over"); },
      transfer: () => candidate.transfer(before),
    });
    assert.equal(candidate.keptPid, before.relayPid, "the original Runtime must confirm a live checkpoint");
    await until("old Runtime exits", () => !alive(before.runtimePid));
    assert.ok(!existsSync(join(data, "host.lock")));
    const verifyGap = async () => {
      inGap = true;
      try {
        if (shell) await until("old Electron exits", () => shell.exitCode !== null);
        await delay(gap);
      } finally { inGap = false; }
      assert.ok(alive(relayPid) && alive(serverPid));
      await candidate.verifyFinal();
    };
    if (rejectCandidate) {
      await verifyGap();
      // A failed candidate must actually exit before rollback can start. The
      // coordinator must recover even when the discovery file was lost.
      if (rejectCandidate === "missing") renameSync(join(data, "session-relay.json"), join(data, "lost-endpoint.json"));
      else candidate.keptPid = process.pid;
      await assert.rejects(candidate.activate(), rejectCandidate === "missing" ? /托管记录已丢失/ : /托管进程已更换/);
      assert.ok(!alive(candidate.pid));
      const endpoint = candidate.originalRelay;
      candidate.dispose();
      candidate = undefined;
      assert.ok(!existsSync(join(data, "host.lock")));
      restoreRelayEndpoint(data, endpoint);
      await launch(before.port);
      assert.equal(info().restartSignature, before.restartSignature);
      assert.equal(info().relayPid, relayPid);
      assert.equal(provider(), serverPid);
      console.log("Candidate rejected (" + rejectCandidate + "); original build reattached.");
      return;
    }
    // Other isolated Hosts share the spare port range. Reserve the port as soon as the old Runtime exits,
    // before the long offline gap, and still hold it for two seconds into activation.
    const listener = contend ? createServer(socket => socket.destroy()) : null;
    let release;
    try {
      if (listener) {
        listener.listen(before.port, "127.0.0.1");
        await once(listener, "listening");
      }
      await verifyGap();
      writeFileSync(join(root, mod), code);
      if (listener) release = setTimeout(() => listener.close(), 2000);
      await candidate.activate();
    } finally {
      clearTimeout(release);
      if (listener?.listening) listener.close();
    }
    if (listener) console.log("Recovered the original address after temporary port contention.");
    const after = info();
    assert.equal(after.runtimePid, candidate.pid);
    assert.notEqual(after.pid, before.pid);
    assert.equal(after.url, before.url);
    assert.equal(after.restartSignature, signature);
    assert.equal(after.relayPid, relayPid);
    assert.equal(provider(), serverPid);
    await openWindow();
    console.log("Runtime", before.runtimePid, "->", after.runtimePid, "relay", relayPid, "Codex", serverPid, "offline ms >=", gap);
    candidate.dispose();
    candidate = undefined;
  };
}

try {
  for (const dir of [data, home, path, join(root, "scripts")]) mkdirSync(dir, { recursive: true });
  compileFixture(root);
  if (process.argv.includes("--guards")) await verifyGuards();
  if (desktop) {
    assert.ok(existsSync(join(build, "packages/app/assets/icon.png")), "missing icon for staged Electron");
    cpSync(join(build, "packages/ui/dist"), env.AMO_STUDIO_UI_DIR, { recursive: true });
  }
  copyFileSync(join(studio, "scripts/standby-runtime.mjs"), join(root, "scripts/standby-runtime.mjs"));
  writeFileSync(join(data, "restart.lock"), JSON.stringify({ pid: process.pid }));
  writeFileSync(join(home, "config.toml"), "[features]\nplugins = false\n");
  const first = await launch(0);
  relayPid = info().relayPid;
  assert.ok(relayPid && relayPid !== first.pid);
  const ws = await api("workspaces", { path });
  const topic = await api("topics", { title: "relay-test" });
  const start = async (title, text) => (await api("tasks", { title, workspaceId: ws.id, topicId: topic.id, firstSession: { profileId: "codex-mock", text } })).session.id;
  const items = (id) => api("sessions/" + id + "/items");
  const pending = (id) => until("approval", async () => (await items(id)).find(i => i.type === "approval" && i.state === "pending"));
  const approve = (id, receipt) => api("approvals/" + receipt.approvalId, { sessionId: id, decision: "accept" });
  const cmd = await start("shell", '[[shell: cmd /c "echo once>>once.txt & ping -n 8 127.0.0.1 >nul & echo relay-ok"]]');
  const approval = await pending(cmd);
  serverPid = provider();
  const writing = await start("mcp", '[[mcp: canvas_group_create {"title":"relay-group"}]]');
  const tool = await pending(writing);
  if (process.argv.includes("--rollback")) {
    for (const failure of ["identity", "missing"]) {
      const rollback = await prepare();
      await rollback(100, failure);
      assert.deepEqual(await pending(cmd), approval);
      assert.deepEqual(await pending(writing), tool);
    }
  }
  const swap = await prepare();
  if (claude) {
    const id = (await api("tasks", { title: "Claude guard", workspaceId: ws.id, firstSession: { profileId: "claude-mock", text: "[[shell: mkdir relay-claude]]" } })).session.id;
    const card = await pending(id);
    const before = info();
    assert.equal((await send("shutdown", { expectedPid: before.pid, expectedRuntimePid: before.runtimePid, successorPid: candidate.pid, relay: candidate.relay })).status, 409);
    assert.deepEqual(await pending(id), card);
    await approve(id, card);
    await until("Claude done", async () => (await items(id)).some(i => i.type === "turn" && i.state === "completed"));
    assert.ok(existsSync(join(path, "relay-claude")));
    console.log("Untransferable Claude approval protected and answered before transfer.");
  }
  const stream = await start("stream", "[[slow]]");
  await until("stream opened", async () => (await items(stream)).some(i => i.type === "agent" && i.streaming));
  await swap(7400);
  const rows = await items(stream);
  assert.deepEqual(rows.filter(i => i.type === "agent").map(i => i.markdown), ["slow ".repeat(40).trim()]);
  assert.deepEqual(rows.filter(i => i.type === "turn").map(i => i.state), ["completed"]);
  assert.deepEqual(await pending(cmd), approval);
  assert.deepEqual(await pending(writing), tool);
  console.log("Recovered all 199 characters, one turn, original command and MCP approvals.");
  const again = await prepare();
  await approve(writing, tool);
  const groups = async () => (await api("topics/" + topic.id + "/canvas")).groups.filter(g => g.title === "relay-group").length;
  await until("MCP write", async () => await groups() === 1);
  await approve(cmd, approval);
  const marker = join(path, "once.txt");
  await until("command started", () => existsSync(marker));
  await again(8500, false, process.argv.includes("--contend"));
  assert.ok(issuedToolInGap, "the MCP request must start while no Runtime has the database");
  await until("command complete", async () => (await items(cmd)).some(i => i.type === "agent" && i.markdown.startsWith("MOCK-MCP:")));
  assert.equal(readFileSync(marker, "utf8").trim(), "once");
  assert.equal(await groups(), 1);
  const result = await items(cmd);
  assert.deepEqual(result.filter(i => i.type === "approval").map(i => i.state), ["accepted"]);
  assert.deepEqual(result.filter(i => i.type === "tool").map(i => i.status), ["completed", "completed"]);
  assert.equal((await send("approvals/" + approval.approvalId, { sessionId: cmd, decision: "accept" })).status, 409);
  await api("sessions/" + cmd + "/messages", { text: "[[mcp: amo_whoami]]" });
  await until("MCP after restart", async () => (await items(cmd)).filter(i => i.type === "agent" && i.markdown.startsWith("MOCK-MCP:")).length === 2);
  console.log("One command, one MCP write, duplicate approval rejected, follow-up MCP succeeded.");
} catch (err) {
  if (existsSync(log)) console.error(readFileSync(log, "utf8").slice(-1600));
  throw err;
} finally {
  candidate?.dispose();
  if (relayPid && alive(relayPid) && !existsSync(join(data, "host.lock")) && !existsSync(join(data, "host.json")) &&
      existsSync(join(data, "session-relay.json")) && read("session-relay.json").pid === relayPid) {
    // An activation failure may leave only the isolated daemon. Reattach to shut
    // down that test's children, never kill an arbitrary process by stale PID.
    await launch(0, false).catch(() => {});
  }
  if (existsSync(join(data, "host.json"))) {
    await api("shutdown", { expectedPid: info().pid, interrupt: true }).catch(() => {});
    await until("cleanup", () => !existsSync(join(data, "host.lock"))).catch(() => {});
  }
  await mock.close();
  await claude?.close();
  if (shell && shell.exitCode === null) await until("Electron exit", () => shell.exitCode !== null, 5000).catch(() => shell.kill());
  if (relayPid && alive(relayPid)) await until("daemon exit", () => !alive(relayPid), 3000).catch(() => {});
  if (!existsSync(join(data, "host.lock")) && (!relayPid || !alive(relayPid)) && dirname(root) === builds && /^relay-smoke-\w{6}$/.test(basename(root))) removeTempDir(root);
  else console.error("Inspect isolated test data:", root);
}
