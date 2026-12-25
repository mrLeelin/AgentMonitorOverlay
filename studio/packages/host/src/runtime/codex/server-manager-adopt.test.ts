import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelProfile } from "@amo-studio/protocol";
import { removeTempDir, startFakeAppServer, type FakeAppServer } from "@amo-studio/testkit";
import { StaticCredentialReader } from "../credentials.js";
import { CodexServerManager } from "./server-manager.js";

const PROFILE: ModelProfile = { id: "codex-mock", label: "Mock", runtime: "codex", provider: null, model: "mock-model" };

let root = "";
const fakes: FakeAppServer[] = [];
const managers: CodexServerManager[] = [];

afterEach(async () => {
  for (const m of managers.splice(0)) m.detachAll();
  for (const f of fakes.splice(0)) await f.close();
  if (root) {
    removeTempDir(root);
    root = "";
  }
});

describe("CodexServerManager adoption MCP check", () => {
  it("can release an unused channel before the relay receives its first catalog", async () => {
    root = mkdtempSync(join(tmpdir(), "amo-studio-test-relay-idle-"));
    const dataDir = join(root, "data");
    const manager = new CodexServerManager({ dataDir, profiles: [], credentials: new StaticCredentialReader({}), cwd: root });
    managers.push(manager);
    await manager.stop(PROFILE.id);
    expect(existsSync(join(dataDir, "codex-servers.json"))).toBe(false);
    writeFileSync(join(dataDir, "codex-servers.json"), JSON.stringify({ [PROFILE.id]: { port: 47999, pid: null } }));
    await manager.stop(PROFILE.id);
    expect(manager.hasServerResources()).toBe(false);
    expect(readdirSync(join(dataDir, "codex-tokens"))).toEqual([]);
    expect(() => manager.ensure(PROFILE.id)).toThrow("模型渠道已经没有了");
  });

  it("refuses to adopt an idle app-server missing the expected AMO MCP URL and spawns fresh instead", async () => {
    root = mkdtempSync(join(tmpdir(), "amo-studio-test-adopt-mcp-"));
    const dataDir = join(root, "data");
    mkdirSync(join(dataDir, "codex-tokens"), { recursive: true });
    // Fake app-server returns empty mcp_servers from config/read and has 0 loaded threads.
    const stale = await startFakeAppServer({ token: "adopt-token" });
    fakes.push(stale);
    writeFileSync(join(dataDir, "codex-tokens", `${PROFILE.id}.token`), "adopt-token", "utf8");
    writeFileSync(join(dataDir, "codex-servers.json"), JSON.stringify({ [PROFILE.id]: { port: stale.port, pid: null } }), "utf8");

    const logs: string[] = [];
    const manager = new CodexServerManager({
      dataDir,
      profiles: [PROFILE],
      credentials: new StaticCredentialReader({}),
      cwd: root,
      mcp: () => ({ url: "http://127.0.0.1:47900/mcp", token: "mcp-secret" }),
      // Point spawn at a missing executable so we verify it rejected adoption and moved on to spawnServer.
      codexCommand: { command: join(root, "no-such-codex.exe"), prefixArgs: [], env: {}, source: "env" },
    });
    managers.push(manager);
    manager.on("log", (line) => logs.push(line));

    await expect(manager.ensure(PROFILE.id)).rejects.toThrow(/无法启动 Codex 程序/);
    expect(logs.some((line) => line.includes("restarting idle server"))).toBe(true);
  });

  it("keeps adopting an app-server with mismatched AMO MCP when threads are already loaded", async () => {
    root = mkdtempSync(join(tmpdir(), "amo-studio-test-adopt-busy-"));
    const dataDir = join(root, "data");
    mkdirSync(join(dataDir, "codex-tokens"), { recursive: true });
    const busy = await startFakeAppServer({ token: "busy-token" });
    fakes.push(busy);
    // Start a thread on the fake server so thread/loaded/list returns a non-empty list.
    const seed = new CodexServerManager({ dataDir, profiles: [PROFILE], credentials: new StaticCredentialReader({}), cwd: root });
    managers.push(seed);
    writeFileSync(join(dataDir, "codex-tokens", `${PROFILE.id}.token`), "busy-token", "utf8");
    writeFileSync(join(dataDir, "codex-servers.json"), JSON.stringify({ [PROFILE.id]: { port: busy.port, pid: null } }), "utf8");
    const seeded = await seed.ensure(PROFILE.id);
    await seeded.client.request("thread/start", { cwd: root } as never);
    seed.detachAll();

    const logs: string[] = [];
    const manager = new CodexServerManager({
      dataDir,
      profiles: [PROFILE],
      credentials: new StaticCredentialReader({}),
      cwd: root,
      mcp: () => ({ url: "http://127.0.0.1:47900/mcp", token: "mcp-secret" }),
    });
    managers.push(manager);
    manager.on("log", (line) => logs.push(line));

    const adopted = await manager.ensure(PROFILE.id);
    expect(adopted.port).toBe(busy.port);
    expect(logs.some((line) => line.includes("with active threads; keeping alive"))).toBe(true);
  });
});
