import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect, vi } from "vitest";
import type { ModelProfile } from "@amo-studio/protocol";
import { removeTempDir, startFakeAppServer } from "@amo-studio/testkit";
import { amoToolsFor } from "../../mcp/tools.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { roleCardFor } from "../guide/role.js";

// Compare the same provider and work item over the ordinary and managed paths. Measure at the fake server,
// not at the early MCP receipt. Keep wall clock measurements diagnostic so loaded machines can run this test.
const profiles: ModelProfile[] = [{ id: "test", runtime: "codex", label: "本地测试", provider: null, model: "mock" }];
const rounds = Math.min(50, Math.max(1, Math.floor(Number(process.env.AMO_LEAD_BENCHMARK)) || 1));
const work = "检查说明文件";
const delivery = { summary: "已核对", verification: "按清单逐项检查", acceptanceChecks: [{ criterion: "说明完整", status: "verified", detail: "所有字段均存在" }] };

it.each(["peer", "local", "promoted", "bot"] as const)("delivers %s work and its reply once and keeps formal acceptance separate", async route => {
  const dir = mkdtempSync(join(tmpdir(), "amo-studio-test-roundtrip-"));
  const store = new Store(join(dir, "studio.db"));
  const servers = new FakeServers(profiles);
  const runtime = new CodexRuntime({ store, servers, profiles, roleInstructions: draft => roleCardFor(host, { ...draft, kind: "main", runtime: "codex" }) });
  const host: HostService = new HostService(store, runtime, profiles, { commonDir: join(dir, "common") });
  const workspace = store.addWorkspace({ name: "项目", path: dir }), workspaceId = workspace.id;
  const starts: number[] = [], deliveries: number[] = [], reviews: number[] = [], submissions: number[] = [];
  if (rounds > 1) {
    store.transaction(() => {
      for (let i = 0; i < 110; i++) store.createTask({ workspaceId, title: "已有任务" + i });
      const at = new Date().toISOString();
      store.setKv("orchestration.outbox", JSON.stringify(Array.from({ length: 1000 }, (_, i) => ({
        id: "old-" + i, direction: "up", sourceTaskId: "old-card", targetTaskId: "old-lead", text: "旧记录".repeat(600), sent: true, retiredAt: at,
      }))));
    });
  }
  let gate: Promise<void> | undefined, release: (() => void) | undefined;
  const turns: { at: number; thread: string; work: boolean }[] = [];
  const wait = (fn: () => boolean) => vi.waitFor(() => expect(fn()).toBe(true), { timeout: 4000, interval: 10 });
  const call = async (sessionId: string, name: string, input: Record<string, unknown>) => {
    const tool = amoToolsFor(host, { sessionId }).find(t => t.name === name)!;
    const response = await tool.run(input);
    expect(response.isError, name + " " + response.content[0]?.text).not.toBe(true);
    return JSON.parse(response.content[0]!.text);
  };
  try {
    servers.fakes.set("test", await startFakeAppServer({ script: async ctx => {
      const worker = turns.length > 0 && ctx.thread.id !== turns[0]!.thread;
      turns.push({ at: performance.now(), thread: ctx.thread.id, work: worker });
      if (worker) await gate;
      await ctx.agentMessage(worker ? "核对完毕" : "已收到");
    } }));
    const topicId = host.topics.createTopic({ title: "验收" }).id;
    const bot = route === "bot" && host.bots.save({ name: "核对员", purpose: "核对说明", memory: "", workspaceId, profileId: "test", enabled: true });
    const promotionRequest = "请把当前任务升级为主控";
    const root = bot ? host.botLeads.appoint({ operationId: "lead", intent: "create", source: { kind: "manual" },
      title: "机器人主控", firstMessage: "开始分工", topic: { topicTitle: "核对工作" }, workspaceId, botId: bot.id }).taskId
      : (await host.tasks.createTask({ title: "核对工作", workspaceId, topicId, firstSession: { profileId: "test", text: route === "promoted" ? promotionRequest : "开始分工" },
        ...(route === "local" ? { lead: true, leadMode: "local" as const, leadWorktree: false } : {}) }, undefined, undefined, true)).task.id;
    await wait(() => turns.length === 1 && store.listSessions({ taskId: root })[0]?.status === "idle");
    const lead = store.listSessions({ taskId: root })[0]!;
    if (route === "promoted") {
      expect(store.getTask(root)?.lead).toBeFalsy();
      await call(lead.id, "task_set_lead", { summary: "接续原任务核对说明", evidence: promotionRequest });
      await wait(() => turns.length === 2 && store.getSession(lead.id)?.status === "idle");
      expect(store.getTask(root)).toMatchObject({ lead: true, leadMode: "local" });
      expect(store.listSessions({ taskId: root })).toMatchObject([{ id: lead.id, runtimeRef: lead.runtimeRef, options: { permission: "read-only" } }]);
      expect(turns[1]!.thread).toBe(lead.runtimeRef);
    }
    for (let i = 0; i < rounds; i++) {
      const before = turns.length;
      gate = new Promise<void>(resolve => { release = resolve; });
      const start = performance.now();
      let sessionId: string;
      if (route === "peer") sessionId = (await call(lead.id, "session_start", { text: work, permission: "read-only", report: true })).sessionId;
      else {
        const plan = await call(lead.id, "task_plan_propose", { summary: "核对", operationKey: "plan-" + i, tasks: [{ title: "核对说明" + i, firstMessage: work, permission: "read-only" }] });
        const taskId = plan.created[0].taskId;
        await wait(() => store.listSessions({ taskId })[0]?.status === "running");
        sessionId = store.listSessions({ taskId })[0]!.id;
      }
      await wait(() => !!turns[before]?.work && store.getSession(sessionId)?.status === "running");
      expect(turns[before]!.thread).toBe(store.getSession(sessionId)?.runtimeRef);
      starts.push(turns[before]!.at - start);
      const submitting = performance.now();
      const result = route === "peer" ? undefined : await call(sessionId, "task_submit_result", delivery);
      if (result) submissions.push(performance.now() - submitting);
      expect(turns).toHaveLength(before + 1);
      const completed = performance.now();
      release!();
      await wait(() => turns.length > before + 1 && store.getSession(lead.id)?.status === "idle");
      expect(turns[before + 1]!.thread).toBe(lead.runtimeRef);
      deliveries.push(turns[before + 1]!.at - completed);
      if (result) {
        const reviewing = performance.now();
        const evidence = await call(lead.id, "task_read_result", { taskId: result.taskId, resultId: result.id, section: "evidence" });
        expect(JSON.parse(evidence.text).acceptanceChecks).toEqual(delivery.acceptanceChecks);
        const receipt = await call(lead.id, "task_review_result", { resultId: result.id, accept: true, review: "已核实" });
        expect(receipt.followUp.readyForSummary).toBe(true);
        reviews.push(performance.now() - reviewing);
      }
      expect(turns).toHaveLength(before + 2);
    }
    if (route !== "peer") {
      const result = await call(lead.id, "task_submit_result", delivery);
      expect(result.state).toBe("submitted");
      expect(store.getTask(root)?.column).toBe("review");
      expect((await host.orchestration.reviewByUserAsync(root, result.id, true, "人工核对通过")).state).toBe("accepted");
      expect(store.getTask(root)?.column).toBe("done");
    }
    if (rounds > 1) console.log("lead-roundtrip", JSON.stringify({ route, starts, deliveries, submissions, reviews }));
  } finally {
    release?.();
    await host.stopWorkflows();
    await servers.close();
    store.close();
    removeTempDir(dir);
  }
}, 15_000 + rounds * 5000);
