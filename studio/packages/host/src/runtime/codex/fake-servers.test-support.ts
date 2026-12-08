import { EventEmitter } from "node:events";
import type { ModelProfile } from "@amo-studio/protocol";
import { startFakeAppServer, type FakeAppServer } from "@amo-studio/testkit";
import type { CodexServers } from "./codex-runtime.js";
import { CodexRpcClient } from "./rpc-client.js";
import type { CodexServerHandle } from "./server-manager.js";

// Test support (not shipped): CodexServers backed by one fake app-server per profile, with the profile's provider as
// the server default, as the real CodexServerManager does.

export class FakeServers extends EventEmitter<{ ready: [CodexServerHandle] }> implements CodexServers {
  fakes = new Map<string, FakeAppServer>();
  handles = new Map<string, CodexServerHandle>();
  private starting = new Map<string, Promise<CodexServerHandle>>();

  constructor(
    private readonly profiles: readonly ModelProfile[],
    private readonly options: { mcp?: () => { url: string; token: string } | null } = {},
  ) {
    super();
  }

  ensure(profileId: string): Promise<CodexServerHandle> {
    const known = this.handles.get(profileId);
    if (known?.client.isOpen) return Promise.resolve(known);
    // Match the real server manager: simultaneous appointments must not spawn two servers for one profile.
    const active = this.starting.get(profileId);
    if (active) return active;
    const started = this.open(profileId).finally(() => this.starting.delete(profileId));
    this.starting.set(profileId, started);
    return started;
  }

  private async open(profileId: string): Promise<CodexServerHandle> {
    let fake = this.fakes.get(profileId);
    if (!fake) {
      const profile = this.profiles.find((p) => p.id === profileId)!;
      fake = await startFakeAppServer({ defaultProvider: profile.provider ?? "openai", ...(this.options.mcp ? { mcp: this.options.mcp } : {}) });
      this.fakes.set(profileId, fake);
    }
    const client = await CodexRpcClient.connect({ url: fake.url, token: fake.token });
    const handle: CodexServerHandle = { profileId, url: fake.url, port: fake.port, token: fake.token, client };
    this.handles.set(profileId, handle);
    this.emit("ready", handle);
    return handle;
  }

  async close(): Promise<void> {
    await Promise.allSettled(this.starting.values());
    for (const h of this.handles.values()) h.client.close();
    for (const f of this.fakes.values()) await f.close();
  }
}
