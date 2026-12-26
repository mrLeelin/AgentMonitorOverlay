import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { removeTempDir, startFakeAppServer } from "@amo-studio/testkit";
import type { ModelProfile } from "@amo-studio/protocol";
import { CodexRuntime } from "../../host-runtimes.js";
import { amoToolsFor } from "../../mcp/tools.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";

it.each(["local", "bot"] as const)("reports repeated unusable search results to the %s manager once without a takeover or a return", async route => {
  const root = mkdtempSync(join(tmpdir(), "amo-studio-test-local-watch-"));
  const profiles: ModelProfile[] = [{ id: "test", runtime: "codex", label: "test", provider: null, model: "mock" }];
  const store = new Store(join(root, "studio.db")), servers = new FakeServers(profiles);
  const runtime = new CodexRuntime({ store, servers, profiles });
  const host = new HostService(store, runtime, profiles, { commonDir: join(root, "common") });
  const workspaceId = store.addWorkspace({ name: "项目", path: root }).id;
  const wait = (fn: () => boolean) => vi.waitFor(() => expect(fn()).toBe(true), { timeout: 6000, interval: 15 });
  let release!: () => void, owner: string | undefined, blocked = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    servers.fakes.set("test", await startFakeAppServer({ script: async ctx => {
      owner ??= ctx.thread.id;
      if (owner !== ctx.thread.id) { blocked = true; await gate; }
      await ctx.agentMessage("已收到");
    } }));
    const bot = route === "bot" && host.bots.save({ name: "复核主管", purpose: "按要求验收", profileId: "test", memory: "", enabled: true, workspaceId });
    const manager = bot ? host.botLeads.appoint({ operationId: "watch", intent: "create", source: { kind: "manual" }, title: "复核", firstMessage: "核对", topic: { topicTitle: "复核" }, workspaceId, botId: bot.id }).taskId
      : (await host.tasks.createTask({ title: "复核", workspaceId, topicId: host.topics.createTopic({ title: "复核" }).id,
        lead: true, leadMode: "local", leadWorktree: false, firstSession: { profileId: "test", text: "核对" } }, undefined, undefined, true)).task.id;
    await wait(() => !!owner && store.listSessions({ taskId: manager })[0]?.status === "idle");
    const lead = store.listSessions({ taskId: manager })[0]!;
    const tool = (name: string) => amoToolsFor(host, { sessionId: lead.id }).find(t => t.name === name)!;
    const plan = await tool("task_plan_propose").run({ summary: "核对", operationKey: "plan-1", tasks: [{ title: "核对建议", firstMessage: "只读核对", permission: "read-only" }] });
    expect(plan.isError, plan.content[0]?.text).not.toBe(true);
    const taskId = JSON.parse(plan.content[0]!.text).created[0].taskId;
    await wait(() => blocked && store.listSessions({ taskId })[0]?.status === "running");
    const sessionId = store.listSessions({ taskId })[0]!.id;
    const notices = () => store.findItems(lead.id, "user").filter(i => i.type === "user" && i.text.includes("【下级任务执行复核】"));
    expect(host.orchestration.workerWatch.status(sessionId)).toMatchObject({ readOnly: true, stage: "observe" });
    // Non-steerable runtimes go straight to the manager. Preserve this original turn.
    vi.spyOn(runtime, "steerable").mockReturnValue(false);
    const interrupt = vi.spyOn(runtime, "interrupt");
    for (let n = 0; n < 12; n++) {
      const item = store.appendItem({ sessionId, id: "grep-" + n, type: "tool", name: "grep", kind: "search", status: "completed",
        summary: "查建议 " + n, input: JSON.stringify({ path: store.path, pattern: "private-pattern-" + n }),
        detail: n % 2 ? "No matches found" : "4424:[Omitted long matching line]", createdAt: new Date().toISOString() });
      host.publish({ type: "item.appended", item });
      host.publish({ type: "item.updated", item });
      if (n < 2) expect(notices()).toHaveLength(0);
    }
    await wait(() => notices().length > 0 && store.getSession(lead.id)?.status === "idle");
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).toMatchObject({ text: expect.stringContaining("bot_suggestion_status") });
    expect(JSON.stringify(notices())).not.toContain("private-pattern");
    expect(store.getSession(sessionId)?.status).toBe("running");
    expect(host.orchestration.results(taskId)).toHaveLength(0);
    expect((await tool("task_worker_review").run({ taskId, action: "inspect" })).isError).toBe(true);
    expect(interrupt).not.toHaveBeenCalled();
    release();
    await wait(() => store.getSession(sessionId)?.status === "idle");
    expect(host.orchestration.workerWatch.status(sessionId)).toBeUndefined();
  } finally {
    release();
    await host.stopWorkflows();
    await servers.close();
    store.close();
    removeTempDir(root);
  }
}, 25_000);
