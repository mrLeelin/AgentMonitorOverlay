import { execFileSync } from "node:child_process";
import { codexAgentShell } from "../../host-runtimes.js";
import { rememberDirectWorktree } from "../../features/checkout/registry.js";
import { Store } from "../../store/store.js";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ModelProfile } from "@amo-studio/protocol";
import { mockCodexProvider, removeTempDir, startMockModel, type MockModelServer } from "@amo-studio/testkit";
import { StaticCredentialReader } from "../credentials.js";
import { CodexServerManager, type CodexServerHandle } from "./server-manager.js";
import { nodeRunner, resolveCodexCommand, type CodexCommand } from "./command.js";

// Integration: real `codex app-server` (npm package) against the local mock model. No model budget is spent.
//
// Without its plugins (2026-11-03): an app-server starts `git fetch https://github.com/openai/plugins.git` in the
// background (Codex 0.165, the plugin marketplace sync), and that git inherits the listening socket. When it is started
// just as the test kills the server, `taskkill /T` misses it and it keeps the port for as long as GitHub takes, so the
// restart moved to another port and the next tests failed — not a slow port release, as was thought. Tests reach no
// GitHub either.
const CODEX = (() => {
  const cmd = resolveCodexCommand();
  return { ...cmd, prefixArgs: [...cmd.prefixArgs, "-c", "features.plugins=false"] };
})();

const PROFILE: ModelProfile = { id: "codex-mock", label: "Mock", runtime: "codex", provider: "amo-mock", model: "mock-model", credentialId: "mock" };
const root = mkdtempSync(join(tmpdir(), "amo-studio-test-servers-"));
mkdirSync(join(root, "codex-home"), { recursive: true });
let mock: MockModelServer;
const managers: CodexServerManager[] = [];

function manager(dataDir = join(root, "data"), codexCommand = CODEX) {
  const m = new CodexServerManager({
    dataDir,
    profiles: [PROFILE],
    credentials: new StaticCredentialReader({ mock: "mock-key" }),
    cwd: root,
    env: { CODEX_HOME: join(root, "codex-home") },
    providers: { "amo-mock": mockCodexProvider(mock.baseUrl) },
    portRange: [47940, 47949],
    codexCommand,
    backoffMs: { first: 200, max: 1000 },
  });
  managers.push(m);
  const n = managers.length;
  m.on("log", (l: string) => console.log(`[m${n} ${Date.now() % 100000}] ${l}`));
  m.on("down", (d: unknown) => console.log(`[m${n} ${Date.now() % 100000}] down ${JSON.stringify(d).slice(0, 400)}`));
  m.on("ready", (h: { port: number }) => console.log(`[m${n} ${Date.now() % 100000}] ready ${h.port}`));
  return m;
}

async function runTurn(handle: CodexServerHandle, threadId: string, text: string) {
  const done = new Promise<{ status: string }>((resolve) => {
    handle.client.on("notification", (n) => {
      if (n.method === "turn/completed" && n.params.threadId === threadId) resolve(n.params.turn);
    });
  });
  await handle.client.request("turn/start", { threadId, input: [{ type: "text", text, text_elements: [] }] } as never);
  return done;
}

const nextEvent = <T>(m: CodexServerManager, name: "ready" | "down") => new Promise<T>((resolve) => m.once(name, resolve as never));

beforeAll(async () => {
  mock = await startMockModel();
});

// Each stop waits up to 5 s for the process and 5 s for the port: more than vitest's 10 s for a hook.
afterAll(async () => {
  for (const m of managers) await m.stopAll();
  await mock.close();
  removeTempDir(root);
}, 60_000);

it.skipIf(process.platform !== "win32")("protects a full-access Codex shell in a sparse Unity session", async () => {
  const cwd = join(root, "guarded");
  const store = new Store(join(root, "guard.db"));
  const local = manager(join(root, "guard-server"));
  try {
    mkdirSync(join(cwd, "Game", "ProjectSettings"), { recursive: true });
    writeFileSync(join(cwd, "Game", "ProjectSettings", "ProjectVersion.txt"), "fixture");
    const git = (...args: string[]) => execFileSync("git", args, { cwd, windowsHide: true, encoding: "utf8" });
    git("init", "-q");
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "baseline");
    git("sparse-checkout", "set", "--no-cone", "--", "/AGENTS.md");
    const project = store.addWorkspace({ name: "fixture", path: cwd });
    rememberDirectWorktree(store, { checkout: cwd, directory: root, cwd, sparse: true }, project, "task", "task");
    const server = await local.ensure(PROFILE.id);
    const config = codexAgentShell(store, cwd);
    const { thread } = await server.client.request("thread/start", { cwd, approvalPolicy: "never", sandbox: "danger-full-access", config } as never);
    expect((await runTurn(server, thread.id, "[[shell: git sparse-checkout add -- '/Game/']]")).status).toBe("completed");
    expect(mock.requests.at(-1)?.lastTool?.output).toMatch(/64|稀疏开发树/);
    expect(git("sparse-checkout", "list").trim()).toBe("/AGENTS.md");
    expect((await runTurn(server, thread.id, "[[shell: git rev-parse HEAD]]")).status).toBe("completed");
    expect(mock.requests.at(-1)?.lastTool?.output).toContain(git("rev-parse", "HEAD").trim());
  } finally {
    store.close();
    await local.stopAll();
  }
}, 60000);

describe("CodexServerManager", () => {
  let first: CodexServerManager;
  let handle: CodexServerHandle;
  let threadId: string;

  it("starts a server for a profile and reuses it", async () => {
    first = manager();
    handle = await first.ensure(PROFILE.id);
    expect(handle.port).toBeGreaterThanOrEqual(47940);
    expect(await first.ensure(PROFILE.id)).toBe(handle);

    const started = await handle.client.request("thread/start", { cwd: root, approvalPolicy: "never", sandbox: "read-only" } as never);
    expect(started.modelProvider).toBe("amo-mock");
    threadId = started.thread.id;
    expect((await runTurn(handle, threadId, "hello")).status).toBe("completed");
  }, 60_000);

  it("restarts a crashed server on the same port and token, and the thread resumes", async () => {
    const down = nextEvent(first, "down");
    const ready = nextEvent<CodexServerHandle>(first, "ready");
    first.killForTest(PROFILE.id);
    await down;
    const again = await ready;
    expect(again.port).toBe(handle.port);
    expect(again.token).toBe(handle.token);
    const resumed = await again.client.request("thread/resume", { threadId } as never);
    expect(resumed.modelProvider).toBe("amo-mock");
    expect((await runTurn(again, threadId, "after restart")).status).toBe("completed");
    handle = again;
  }, 60_000);

  it("lets a new Host adopt the running server instead of spawning another", async () => {
    const second = manager();
    const adopted = await second.ensure(PROFILE.id);
    expect(adopted.port).toBe(handle.port);
    const read = await adopted.client.request("thread/read", { threadId } as never);
    expect(read.thread.id).toBe(threadId);
    // Detaching closes the connection without treating it as a crash or killing the server.
    second.detachAll();
    expect(first.handle(PROFILE.id)?.client.isOpen).toBe(true);
  }, 60_000);

  it("stops the server and frees the port", async () => {
    await first.stopAll();
    expect(first.handle(PROFILE.id)).toBeNull();
    const probe = manager();
    // The adopted connection is gone, so a fresh ensure must spawn again on the saved port.
    const fresh = await probe.ensure(PROFILE.id);
    expect(fresh.port).toBe(handle.port);
    await probe.stopAll();
  }, 60_000);

  it("cancels a hung connection before the workflow drain and refuses another launch during exit", async () => {
    const dir = join(root, "startup-cancel");
    mkdirSync(dir);
    const script = join(dir, "waiting.js"), marker = join(dir, "launched.txt");
    writeFileSync(script, `require("node:fs").appendFileSync(${JSON.stringify(marker)}, "start"); setInterval(() => {}, 1000);`);
    const m = manager(dir, nodeRunner(script, "env"));
    const first = m.ensure(PROFILE.id);
    const observed = first.catch(error => error);
    try {
      await vi.waitFor(() => expect(readFileSync(marker, "utf8")).toBe("start"), { timeout: 5000 });
      m.cancelStarts();
      expect(await observed).toMatchObject({ name: "AbortError" });
      await expect(m.ensure(PROFILE.id)).rejects.toThrow("工作台正在关闭");
      expect(readFileSync(marker, "utf8")).toBe("start");
    } finally { await m.stopAll(); }
    expect(m.hasServerResources()).toBe(false);
  }, 15_000);

  it("coalesces callers during a readiness timeout and replaces the timed-out process on retry", async () => {
    const dir = join(root, "startup-timeout");
    mkdirSync(dir);
    const script = join(dir, "waiting.js");
    const launches = join(dir, "launches.txt");
    writeFileSync(script, `const fs = require('node:fs');\nfs.appendFileSync(${JSON.stringify(launches)}, JSON.stringify({ pid: process.pid, registered: !!process.env.CODEX_WINDOWS_REGISTERED_CORE, family: !!process.env.CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY }) + '\\n');\nsetInterval(() => {}, 1000);\n`);
    const command: CodexCommand = nodeRunner(script, "env");
    const m = manager(dir, command);
    const ready = vi.fn();
    const down = vi.fn();
    m.on("ready", ready).on("down", down);
    const setTimer = globalThis.setTimeout;
    const deadline = vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, ms, ...args) => setTimer(callback, ms === 30_000 ? 1200 : ms, ...args));
    vi.stubEnv("CODEX_WINDOWS_REGISTERED_CORE", "1");
    vi.stubEnv("CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY", "FixtureFamily");
    try {
      const first = m.ensure(PROFILE.id);
      expect(m.ensure(PROFILE.id)).toBe(first);
      await expect(first).rejects.toThrow("did not become ready");
      const launched = readFileSync(launches, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      expect(launched).toEqual([{ pid: expect.any(Number), registered: false, family: false }]);
      expect(JSON.parse(readFileSync(join(dir, "codex-servers.json"), "utf8"))[PROFILE.id].pid).toBeNull();
      expect(ready).not.toHaveBeenCalled();
      expect(down).not.toHaveBeenCalled();
    } finally {
      deadline.mockRestore();
      vi.unstubAllEnvs();
    }
    Object.assign(command, CODEX);
    const again = await m.ensure(PROFILE.id);
    expect(again.client.isOpen).toBe(true);
    expect(ready).toHaveBeenCalledExactlyOnceWith(again);
  }, 20_000);
});
