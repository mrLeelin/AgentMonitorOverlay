import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { ModelProfile } from "@amo-studio/protocol";
import { mockCodexProvider, removeTempDir, startMockModel } from "@amo-studio/testkit";
import { CodexRuntime } from "../../host-runtimes.js";
import { verificationGuides } from "../../core/verification-guides.js";
import { startHostServer, type HostServer } from "../../http/server.js";
import { McpIdentities } from "../../mcp/identity.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { StaticCredentialReader } from "../credentials.js";
import { CodexServerManager } from "./server-manager.js";

// Exercise the real app-server's cached catalog. Neither case opens an Editor or starts a Unity run.
it("waits for session binding and restores a retained anonymous Unity catalog on the same idle thread", async () => {
  const root = mkdtempSync(join(tmpdir(), "amo-studio-test-verified-tools-"));
  const cwd = join(root, "workspace");
  for (const dir of ["game/ProjectSettings", "game/Packages", "server"]) mkdirSync(join(cwd, dir), { recursive: true });
  writeFileSync(join(cwd, "game/ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: 2022.3.1f1");
  writeFileSync(join(cwd, "game/Packages/manifest.json"), "{}");
  mkdirSync(join(root, "home"));
  const mock = await startMockModel();
  const store = new Store(":memory:");
  const identities = new McpIdentities(store);
  const profiles: ModelProfile[] = [{ id: "mock", label: "Mock", runtime: "codex", provider: "amo-mock", model: "mock-model", credentialId: "mock" }];
  let http: HostServer | undefined;
  const manager = new CodexServerManager({
    dataDir: join(root, "data"), profiles, credentials: new StaticCredentialReader({ mock: "mock-key" }), cwd: root,
    env: { CODEX_HOME: join(root, "home") }, providers: { "amo-mock": mockCodexProvider(mock.baseUrl) },
    portRange: [47930, 47949], mcp: () => http ? { url: http.url + "/mcp", token: "test-mcp" } : null,
  });
  const runtime = new CodexRuntime({ store, servers: manager, profiles, identities });
  const service = new HostService(store, runtime, profiles, { commonDir: join(root, "common") });
  try {
    http = await startHostServer({ service, token: "test-host", mcpToken: "test-mcp", mcpIdentities: identities });
    const workspace = service.projects.addWorkspace({ path: cwd });
    const task = store.createTask({ title: "核对引导动画", workspaceId: workspace.id, column: "doing" });
    const { client } = await manager.ensure("mock");
    const catalog = async (threadId: string) => {
      const status = await client.request("mcpServerStatus/list", { threadId, serverName: "amo", detail: "toolsAndAuthOnly" });
      return Object.keys(status.data.find(s => s.name === "amo")?.tools ?? {});
    };
    const input = { workspace, taskId: task.id, topicId: null, profileId: "mock", options: { permission: "full-auto" as const }, text: "检查" };
    const finished = (id: string, count: number) => expect.poll(() =>
      store.getSession(id)?.status === "idle" && store.listItems(id).filter(item => item.type === "agent" && !item.streaming).length >= count,
    { timeout: 15000 }).toBe(true);
    const ready = vi.spyOn(identities, "catalogReady");
    const request = client.request.bind(client);
    const slowStart = vi.spyOn(client, "request").mockImplementation((async (method: string, params: never) => {
      const result = await request(method as never, params);
      if (method === "thread/start") await expect.poll(() => ready.mock.calls.length, { timeout: 4000 }).toBeGreaterThan(0);
      return result;
    }) as typeof client.request);
    const fresh = await runtime.startSession(input);
    slowStart.mockRestore();
    expect(ready.mock.results.some(item => item.value instanceof Promise)).toBe(true);
    await finished(fresh.id, 1);
    expect(await catalog(fresh.runtimeRef!)).toContain("unity_editor_slot");

    // Simulate a thread kept alive by an older runtime that served tools/list before bind.
    const anonymous = vi.spyOn(identities, "sessionFor").mockReturnValue(null);
    const retained = await runtime.startSession(input);
    await finished(retained.id, 1);
    expect(await catalog(retained.runtimeRef!)).not.toContain("unity_editor_slot");
    anonymous.mockRestore();
    expect(verificationGuides(store, retained.id).map(([, guide]) => guide.tool)).toContain("unity_editor_slot");
    expect(await catalog(retained.runtimeRef!)).toContain("amo_whoami");
    expect(store.findItems(retained.id, "turn", {}, { limit: 1 })).toHaveLength(1);
    const calls = vi.spyOn(client, "request");
    await runtime.sendMessage(retained.id, "查看状态", [], { purpose: "inquiry" });
    await finished(retained.id, 2);
    expect(calls.mock.calls.some(([m]) => m === "thread/unsubscribe")).toBe(false);
    await runtime.sendMessage(retained.id, "继续验收");
    await finished(retained.id, 3);
    expect(calls.mock.calls.filter(([m]) => m === "thread/unsubscribe").map(([, p]) => p)).toEqual([{ threadId: retained.runtimeRef }]);
    expect(store.getSession(retained.id)?.runtimeRef).toBe(retained.runtimeRef);
    expect(await catalog(retained.runtimeRef!)).toEqual(expect.arrayContaining(["unity_editor_slot", "team_unity_verification"]));
    expect(mock.requests).toHaveLength(4);
  } finally {
    vi.restoreAllMocks();
    await service.stopWorkflows();
    await manager.stopAll();
    await http?.close();
    store.close();
    await mock.close();
    removeTempDir(root);
  }
}, 60000);
