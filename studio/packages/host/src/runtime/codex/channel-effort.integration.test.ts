import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { ModelProfile } from "@amo-studio/protocol";
import { mockCodexProvider, removeTempDir, startMockModel } from "@amo-studio/testkit";
import { Store } from "../../store/store.js";
import { StaticCredentialReader } from "../credentials.js";
import { CodexRuntime } from "../../host-runtimes.js";
import { CodexServerManager } from "./server-manager.js";

// Inspect the HTTP body, not just turn/start: Codex can normalize both settings after accepting the RPC.
it("sends the selected effort and Fast tier to a local third-party Responses endpoint", async () => {
  const root = mkdtempSync(join(tmpdir(), "amo-codex-effort-"));
  const home = join(root, "codex-home");
  mkdirSync(home);
  const mock = await startMockModel();
  const { catalog: _catalog, ...provider } = mockCodexProvider(mock.baseUrl);
  const model = "mock-model";
  const codexOverrides = [{ model, efforts: ["low", "xhigh"], defaultEffort: "low", fast: true }];
  const profiles: ModelProfile[] = [{ id: "relay", label: "Local", runtime: "codex", provider: "relay", model, credentialId: "mock", codexOverrides }];
  const store = new Store(":memory:");
  const manager = new CodexServerManager({
    dataDir: join(root, "data"), profiles, credentials: new StaticCredentialReader({ mock: "mock-key" }), cwd: root,
    env: { CODEX_HOME: home, OPENAI_API_KEY: "", HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1,localhost" },
    portRange: [47940, 47949], providers: { relay: provider },
  });
  try {
    const runtime = new CodexRuntime({ store, servers: manager, profiles, sandbox: "read-only" });
    const workspace = store.addWorkspace({ path: root, name: "local" });
    const taskId = store.createTask({ title: "test", workspaceId: workspace.id }).id;
    const session = await runtime.startSession({ taskId, topicId: null, profileId: "relay", workspace, text: "wire-check", options: { model, effort: "xhigh", fast: true } });
    const request = (text: string) => mock.requests.find(r => r.lastUserText.includes(text))?.body;
    await expect.poll(() => !!request("wire-check"), { timeout: 10000 }).toBe(true);
    await expect.poll(() => store.getSession(session.id)?.status, { timeout: 20000 }).toBe("idle");
    const body = request("wire-check");
    expect({ model: body?.model, reasoning: body?.reasoning, tier: body?.service_tier }).toMatchObject({ model, reasoning: { effort: "xhigh" }, tier: "priority" });
    await runtime.setOptions(session.id, { model, effort: "low", fast: false });
    await runtime.sendMessage(session.id, "standard-check");
    await expect.poll(() => !!request("standard-check"), { timeout: 10000 }).toBe(true);
    const standard = request("standard-check");
    expect(standard?.reasoning).toMatchObject({ effort: "low" });
    expect([undefined, "default"]).toContain(standard?.service_tier);
  } finally {
    await manager.stopAll();
    store.close();
    await mock.close();
    removeTempDir(root);
  }
}, 35000);
