import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { ModelProfile } from "@amo-studio/protocol";
import { mockCodexProvider, removeTempDir, startMockModel } from "@amo-studio/testkit";
import { roleCardFor } from "../../features/guide/role.js";
import { CodexRuntime } from "../../host-runtimes.js";
import { startHostServer, type HostServer } from "../../http/server.js";
import { McpIdentities } from "../../mcp/identity.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { StaticCredentialReader } from "../credentials.js";
import { CodexServerManager } from "./server-manager.js";

// Compare what the real CLI offers on the wire. The scripted endpoint cannot measure a model's preferences.
it.each([
  { permission: "full-auto", mode: "full", sandbox: "danger-full-access", approvalPolicy: "never" },
  { permission: "workspace-write", mode: "standard", sandbox: "read-only", approvalPolicy: "on-request" },
  { permission: "read-only", mode: "read-only", sandbox: "read-only", approvalPolicy: "never" },
] as const)("keeps native collaboration tools only for full access and exposes AMO delegation ($mode)", async ({ permission, mode, sandbox, approvalPolicy }) => {
  const root = mkdtempSync(join(tmpdir(), "amo-studio-test-delegation-parity-"));
  const cwd = join(root, "project");
  mkdirSync(cwd);
  mkdirSync(join(root, "home"));
  const text = "核对库存、订单、配送和结算模块的超时配置，列出各自的秒数、来源文件及不一致之处。";
  for (const [name, timeout] of Object.entries({ inventory: 15, orders: 30, shipping: 45, billing: 30 })) {
    writeFileSync(join(cwd, name + ".ts"), `export const timeoutMs = ${timeout * 1000};\n`);
  }
  const mock = await startMockModel();
  const profiles: ModelProfile[] = [{ id: "mock", label: "Mock", runtime: "codex", provider: "amo-mock", model: "mock-model", credentialId: "mock" }];
  const store = new Store(":memory:");
  const identities = new McpIdentities(store);
  let http: HostServer | undefined;
  const manager = new CodexServerManager({
    dataDir: join(root, "data"), profiles, credentials: new StaticCredentialReader({ mock: "mock-key" }), cwd: root,
    env: { CODEX_HOME: join(root, "home") }, providers: { "amo-mock": mockCodexProvider(mock.baseUrl) },
    portRange: [47930, 47949], mcp: () => http ? { url: `${http.url}/mcp`, token: "test-mcp" } : null,
  });
  const runtime = new CodexRuntime({ store, servers: manager, profiles, identities,
    roleInstructions: draft => roleCardFor(service, { ...draft, kind: "main", runtime: "codex" }) });
  const service: HostService = new HostService(store, runtime, profiles, { commonDir: join(root, "common") });
  try {
    http = await startHostServer({ service, token: "test-host", mcpToken: "test-mcp", mcpIdentities: identities });
    const { client } = await manager.ensure("mock");
    const { thread } = await client.request("thread/start", { cwd, model: "mock-model", approvalPolicy, sandbox, config: { "mcp_servers.amo.enabled": false } });
    await client.request("turn/start", { threadId: thread.id, effort: "medium", summary: "auto", input: [{ type: "text", text, text_elements: [] }] });
    await expect.poll(() => mock.requests.length, { timeout: 15000 }).toBe(1);
    const workspace = service.projects.addWorkspace({ path: cwd });
    const task = store.createTask({ title: "核对配置", workspaceId: workspace.id });
    const session = await service.tasks.addSession(task.id, { profileId: "mock", text, options: { model: "mock-model", effort: "medium", permission } });
    await expect.poll(() => mock.requests.length, { timeout: 15000 }).toBe(2);
    await expect.poll(() => store.getSession(session.id)?.status, { timeout: 15000 }).toBe("idle");
    expect(store.listItems(session.id).find(item => item.type === "turn")?.request?.execution).toMatchObject({ mode, approval: approvalPolicy, verified: true });
    const [direct, amo] = mock.requests;
    expect(direct!.lastUserText).toContain(text);
    expect(amo!.lastUserText).toContain(text);
    expect(amo!.body.model).toBe(direct!.body.model);
    expect(amo!.body.reasoning).toEqual(direct!.body.reasoning);
    const nativeTools = (names: string[]) => names.filter(name => name.startsWith("collaboration.")).sort();
    expect(nativeTools(direct!.tools)).toContain("collaboration.spawn_agent");
    // Restricted threads disable native agents, but AMO can still enforce read-only delegation itself.
    expect(nativeTools(amo!.tools)).toEqual(mode === "full" ? nativeTools(direct!.tools) : []);
    for (const tool of ["session_routes", "session_start", "session_wait"]) {
      expect(direct!.tools.some(name => name.endsWith(tool))).toBe(false);
      expect(amo!.tools.some(name => name.endsWith(tool))).toBe(true);
    }
  } finally {
    await service.stopWorkflows();
    await manager.stopAll();
    await http?.close();
    store.close();
    await mock.close();
    removeTempDir(root);
  }
}, 60000);
