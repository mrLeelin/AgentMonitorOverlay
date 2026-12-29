import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { removeTempDir, startFakeAppServer } from "@amo-studio/testkit";
import type { ModelProfile } from "@amo-studio/protocol";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";

it.each(["running", "paused", "resumed", "non-steerable"] as const)("keeps a tool reminder within its %s turn, with no user echo or extra dispatch", async mode => {
  const root = mkdtempSync(join(tmpdir(), "amo-tool-loop-"));
  const profiles: ModelProfile[] = [{ id: "test", runtime: "codex", label: "test", provider: null, model: "mock" }];
  const store = new Store(join(root, "studio.db")), servers = new FakeServers(profiles);
  const runtime = new CodexRuntime({ store, servers, profiles });
  const host = new HostService(store, runtime, profiles, { commonDir: join(root, "common") });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const fake = await startFakeAppServer({ script: async ctx => { await gate; await ctx.agentMessage("完成"); } });
    servers.fakes.set("test", fake);
    const workspace = store.addWorkspace({ name: "项目", path: root });
    const task = store.createTask({ workspaceId: workspace.id, title: "查询", column: "doing" });
    const s = await host.tasks.startSession({ taskId: task.id, topicId: null }, workspace, { profileId: "test", text: "查询" });
    await vi.waitFor(() => expect(runtime.steerable(s.id)).toBe(true));
    if (mode === "paused" || mode === "resumed") host.sessions.inbox.pause(s.id);
    if (mode === "non-steerable") vi.spyOn(runtime, "steerable").mockReturnValue(false);
    const interrupt = vi.spyOn(runtime, "interrupt");
    const calls = (method: string) => fake.calls.filter(c => c.method === method);
    for (let i = 0; i < 12; i++) {
      if (mode === "resumed" && i === 5) {
        expect(store.listItems(s.id).some(row => row.id.startsWith("i-turn-reminder-tools-"))).toBe(false);
        host.sessions.inbox.resume(s.id);
      }
      const item = store.appendItem({ sessionId: s.id, id: "tool-" + i, type: "tool", name: "shell", kind: "command", status: "failed",
        summary: "private-command", input: "private-input", detail: "private-error", exitCode: 2, createdAt: new Date().toISOString() });
      host.publish({ type: "item.appended", item });
      host.publish({ type: "item.updated", item });
    }
    const shouldSteer = mode === "running" || mode === "resumed";
    if (shouldSteer) await vi.waitFor(() => expect(calls("turn/steer")).toHaveLength(1));
    const notices = store.listItems(s.id).filter(i => i.id.startsWith("i-turn-reminder-tools-"));
    expect(notices).toHaveLength(mode === "paused" ? 0 : 1);
    expect(JSON.stringify([notices, calls("turn/steer")])).not.toContain("private-");
    expect(interrupt).not.toHaveBeenCalled();
    release();
    await vi.waitFor(() => expect(store.getSession(s.id)?.status).toBe("idle"), { timeout: 4000 });
    expect(calls("turn/steer")).toHaveLength(shouldSteer ? 1 : 0);
    expect(calls("turn/start")).toHaveLength(1);
    expect(store.listItems(s.id).filter(i => i.type === "user")).toHaveLength(1);
  } finally {
    release();
    await host.stopWorkflows();
    await servers.close();
    store.close();
    removeTempDir(root);
  }
}, 10000);
