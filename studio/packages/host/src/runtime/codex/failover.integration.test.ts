import { mkdirSync, mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { expect, it } from "vitest";
import type { ModelProfile } from "@amo-studio/protocol";
import { mockCodexProvider, removeTempDir, startMockModel } from "@amo-studio/testkit";
import { writeModelPrefs } from "../../core/model-prefs.js";
import { Store } from "../../store/store.js";
import { StaticCredentialReader } from "../credentials.js";
import { CodexRuntime } from "../../host-runtimes.js";
import { CodexServerManager } from "./server-manager.js";

it("hands a real Codex app-server turn off to a second local provider on HTTP 401", async () => {
  const root = mkdtempSync(join(tmpdir(), "amo-failover-"));
  const home = join(root, "codex-home");
  mkdirSync(home);
  const denied = createServer((req, res) => {
    req.resume();
    res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "invalid API key" } }));
  });
  denied.listen(0, "127.0.0.1");
  await once(denied, "listening");
  const address = denied.address();
  if (!address || typeof address === "string") throw new Error("missing local address");
  const backup = await startMockModel();
  const profiles: ModelProfile[] = ["primary", "backup"].map(id => ({ id, label: id, runtime: "codex", provider: id, model: "mock-model", credentialId: "mock" }));
  const store = new Store(":memory:");
  const manager = new CodexServerManager({
    dataDir: join(root, "data"), profiles, credentials: new StaticCredentialReader({ mock: "mock-key" }), cwd: root,
    env: { CODEX_HOME: home }, portRange: [47940, 47949],
    providers: { primary: mockCodexProvider(`http://127.0.0.1:${address.port}/v1`), backup: mockCodexProvider(backup.baseUrl) },
  });
  try {
    const runtime = new CodexRuntime({ store, servers: manager, profiles, sandbox: "read-only" });
    const workspace = store.addWorkspace({ path: root, name: "local" });
    const taskId = store.createTask({ title: "test", workspaceId: workspace.id }).id;
    writeModelPrefs(store, profiles, { primary: { failover: true, fallbackProfiles: ["backup"] } });
    const s = await runtime.startSession({ taskId, topicId: null, profileId: "primary", workspace, text: "hello" });
    await expect.poll(() => {
      const current = store.getSession(s.id)!;
      return [current.profileId, current.status];
    }, { timeout: 25000 }).toEqual(["backup", "idle"]);
    expect(store.listItems(s.id).filter(i => i.type === "user")).toHaveLength(1);
    expect(store.listItems(s.id).some(i => i.type === "agent")).toBe(true);
  } finally {
    await manager.stopAll();
    store.close();
    denied.close();
    await backup.close();
    removeTempDir(root);
  }
}, 45000);
