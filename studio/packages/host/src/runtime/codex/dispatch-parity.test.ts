import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelProfile } from "@amo-studio/protocol";
import { removeTempDir, startFakeAppServer, type TurnContext } from "@amo-studio/testkit";
import { expect, it, vi } from "vitest";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "./fake-servers.test-support.js";
import type { ParamsOf } from "./rpc-client.js";

const profileId = "codex-default";
const profiles: ModelProfile[] = [{ id: profileId, label: "模拟 Codex", runtime: "codex", provider: null, model: null }];
const text = "判断 17 加 19 的结果是否为 36，只回复结论。";
const toolMs = 2500;
const betweenDeltas = 400;

function usage(ctx: TurnContext, outputTokens: number, prior = 0) {
  const last = { inputTokens: 20, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens, reasoningOutputTokens: 0, totalTokens: 20 + outputTokens };
  const total = { ...last, inputTokens: prior ? 40 : 20, outputTokens: prior + outputTokens, totalTokens: (prior ? 40 : 20) + prior + outputTokens };
  ctx.notify("thread/tokenUsage/updated", { tokenUsage: { last, total, modelContextWindow: 1000 } });
}

// 通过本地 app-server 的真实 RPC 传输。只控制接收通知的单调时钟，不让 CI 调度延迟决定对照结果。
it.each([
  { fast: true, withTool: false, routed: false },
  { fast: true, withTool: true, routed: false },
  { fast: false, withTool: false, routed: false },
  { fast: false, withTool: true, routed: false },
  { fast: true, withTool: true, routed: true },
])("keeps manual, Bot commission and lead dispatch on the same model and decode basis (Fast=$fast, tool=$withTool, group=$routed)", async ({ fast, withTool, routed }) => {
  const options = { model: "fake-model", effort: "low", fast };
  const root = mkdtempSync(join(tmpdir(), "amo-studio-test-dispatch-parity-"));
  const store = new Store(join(root, "studio.db"));
  const servers = new FakeServers(profiles);
  const host = new HostService(store, new CodexRuntime({ store, servers, profiles }), profiles, { commonDir: join(root, "common") });
  try {
    const fake = await startFakeAppServer({ speedTiers: true, script: async ctx => {
      if (withTool) {
        await ctx.agentMessage("计算中。", { chunks: 2 });
        const cmd = { type: "commandExecution", id: "tool-" + ctx.turn.id, command: "mock-sum", commandActions: [], cwd: ctx.thread.cwd };
        ctx.notify("item/started", { item: { ...cmd, status: "inProgress", durationMs: null, exitCode: null, aggregatedOutput: null } });
        // 前一次用量迟到，已跨过工具边界。仍进总量，但不能把它与下次有效文本的时长相除。
        usage(ctx, 7);
        ctx.notify("item/completed", { item: { ...cmd, status: "completed", aggregatedOutput: "36", exitCode: 0, durationMs: toolMs } });
      }
      await ctx.agentMessage("计算正确。", { chunks: 2 });
      usage(ctx, 11, withTool ? 7 : 0);
    } });
    servers.fakes.set(profileId, fake);
    const { client } = await servers.ensure(profileId);
    let now = performance.now();
    vi.spyOn(performance, "now").mockImplementation(() => now);
    client.prependListener("notification", n => {
      if (n.method === "item/agentMessage/delta") now += betweenDeltas;
      if (n.method === "item/completed" && n.params.item.type === "commandExecution") now += toolMs;
    });

    const workspaceId = host.projects.addWorkspace({ path: root, name: "对照项目" }).id;
    const bot = host.bots.save({ name: "协作助手", purpose: "核算", memory: "", enabled: true, workspaceId, profileId, ...options });
    const manual = await host.tasks.createTask({ title: "手开", workspaceId, firstSession: { profileId, options, text } });
    const direct = await host.bots.work.start(bot.id, { workspaceId, title: "直接交办", operationId: "commission", text });
    expect(store.getTask(direct.taskId)).toMatchObject({ commissionedWork: true, holderBot: { id: bot.id } });
    if (routed) host.config.updateSettings({ routingConfig: {
      behaviors: [{ id: "beh-code", key: "code", name: "开发", description: "" }],
      groups: [{ id: "parity", name: "对照组", lanes: [{ id: "lane", profileId, ...options, behaviorIds: ["beh-code"], isFallback: true }] }],
      defaultGroupId: "parity",
    } });
    const lead = await host.tasks.createTask({ title: "本地主控", lead: true, leadMode: "local", topicId: host.topics.createTopic({ title: "对照" }).id,
      workspaceId, firstSession: { profileId, options } });
    const plan = await host.taskPlans.propose(lead.session!.id, { summary: "核算", operationKey: "dispatch",
      tasks: [{ key: "worker", title: "主控派卡", firstMessage: text, permission: "workspace-write", ...(routed ? { route: "code" } : {}) }] });
    const workerId = plan.created![0]!.taskId;
    expect(store.getTask(workerId)?.managerTaskId).toBe(lead.task.id);
    if (routed) expect(store.getKv("task.dispatch-route:" + workerId)?.value).toBe("beh-code");
    const taskIds = [manual.task.id, direct.taskId, workerId];
    expect(new Set(taskIds).size).toBe(3);
    const sessionFor = (taskId: string) => store.listSessions({ taskId })[0]!;
    await vi.waitFor(() => {
      for (const taskId of taskIds) {
        const s = sessionFor(taskId);
        expect(s?.status).toBe("idle");
        expect(store.findItems(s.id, "turn", { state: "completed" })).toHaveLength(1);
      }
    }, { timeout: 5000 });
    const samples = taskIds.map(taskId => {
      const s = sessionFor(taskId);
      expect(s.profileId).toBe(profileId);
      const calls = fake.calls.filter(c => c.method === "turn/start" && (c.params as ParamsOf<"turn/start">).threadId === s.runtimeRef);
      expect(calls).toHaveLength(1);
      const request = calls[0]!.params as ParamsOf<"turn/start">;
      expect(JSON.stringify(request.input)).toContain(text);
      expect(request).toMatchObject({ model: options.model, effort: options.effort, serviceTier: fast ? "priority" : "default" });
      const turn = store.findItems(s.id, "turn", { state: "completed" })[0];
      if (turn?.type !== "turn") throw new Error("没有完成的 Codex 回合");
      expect(turn.request).toMatchObject({ profileId, model: options.model, effort: options.effort, serviceTier: fast ? "priority" : "default" });
      expect(turn.usage?.output).toBe(withTool ? 18 : 11);
      // 只有最后两次 delta 之间的一个间隔有配对用量，不含等待首字、命令耗时和无法归属的输出。
      expect(turn.decode).toEqual({ basis: "stream", tokens: 11, ms: betweenDeltas });
      expect(turn.timing?.toolMs).toBe(withTool ? toolMs : 0);
      expect(turn.timing?.decodeMs).toBe(turn.decode!.ms);
      expect(!!turn.timing?.incomplete).toBe(withTool);
      return turn.decode;
    });
    expect(samples[1]).toEqual(samples[0]);
    expect(samples[2]).toEqual(samples[0]);
  } finally {
    vi.restoreAllMocks();
    host.duty.stop();
    host.taskPlans.stop();
    await host.taskPlans.startReady();
    await servers.close();
    store.close();
    await removeTempDir(root);
  }
});
