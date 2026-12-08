import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { gorillaBoardSource, type ModelProfile } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { startHostServer, type HostServer } from "../../http/server.js";
import { McpIdentities } from "../../mcp/identity.js";
import { CodexRuntime } from "../../runtime/codex/codex-runtime.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { GORILLA_BOARD_CREDENTIAL } from "./gorilla-board.js";

function initGitRepo(dir: string) {
  const run = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], { windowsHide: true, stdio: "ignore" });
  run("init", "-q");
  writeFileSync(join(dir, "README.md"), "fixture\n", "utf8");
  run("add", "README.md");
  run("commit", "-qm", "initial");
}

it("connects a single Gorilla robot key, validates intake, claims into a Bot ticket, reads context, and submits review", async () => {
  const root = mkdtempSync(join(tmpdir(), "amo-studio-test-gorilla-bot-"));
  const repoDir = join(root, "repo");
  const store = new Store(join(root, "studio.db"));
  const profiles: ModelProfile[] = [{ id: "local", label: "测试模型", runtime: "codex", provider: null, model: "mock" }];
  let http: HostServer | undefined;
  const identities = new McpIdentities(store);
  const servers = new FakeServers(profiles, { mcp: () => http ? { url: `${http.url}/mcp`, token: "model-test" } : null });
  const runtime = new CodexRuntime({ store, servers, profiles, identities });
  let storedKey: string | null = null;
  const credentials = {
    read: (id: string) => (id === GORILLA_BOARD_CREDENTIAL ? storedKey : null),
    write: (id: string, value: string) => { if (id === GORILLA_BOARD_CREDENTIAL) storedKey = value; },
  };
  const host = new HostService(store, runtime, profiles, { commonDir: join(root, "common"), credentials });
  const fixtureKey = "gbk_test_gorilla_bot_01234567890123456";
  const projectId = "pj_botfixture", itemId = "cd_botfixture";
  const remoteCalls: string[] = [];
  let role = "todo";
  let assignee = { id: "rb_other", name: "其他机器人", kind: "robot" };
  let submittedSummary = "";
  const network = globalThis.fetch;
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.origin !== "https://workbench.dxx.cn") return network(input, init);
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${fixtureKey}`);
    const path = url.pathname.replace("/ai/api/board/agent/", "");
    remoteCalls.push(`${init?.method ?? "GET"} ${path}`);
    if (path === "me") return Response.json({ robot: { id: "rb_fixture", name: "AMO 机器人" } });
    if (path === "projects") return Response.json({ projects: [{ id: projectId, name: "猩球演练看板" }] });
    if (path === `tasks/${itemId}/claim`) {
      expect(init?.method).toBe("POST");
      role = "doing";
      // Simulate lost HTTP response after Gorilla accepted the claim.
      throw new Error("fixture lost claim response");
    }
    if (path === `tasks/${itemId}/submit`) {
      expect(init?.method).toBe("POST");
      submittedSummary = JSON.parse(String(init?.body ?? "{}")).summary ?? "";
      role = "review";
      return Response.json({ id: "gorilla-review-1" });
    }
    if (path === `tasks/${itemId}`) {
      return Response.json({
        project: { id: projectId, name: "猩球演练看板" },
        card: {
          id: itemId,
          projectId,
          key: "#12",
          title: "接入 Bot 工单",
          description: "从猩球卡片进入标准 Bot 工单。",
          role,
          assignee,
          creator: { name: "策划同学" },
        },
        comments: [],
      });
    }
    return new Response(null, { status: 404 });
  });
  try {
    execFileSync("cmd", ["/c", "mkdir", repoDir], { windowsHide: true });
    initGitRepo(repoDir);
    http = await startHostServer({ service: host, token: "ui-test", mcpToken: "model-test", mcpIdentities: identities, port: 0 });
    host.config.updateSettings({ teamTasksEnabled: true });
    const workspace = store.addWorkspace({ name: "GorillaRepo", path: repoDir });
    const bot = host.bots.save({ name: "本地带队 Bot", purpose: "验证猩球工单", memory: "", workspaceId: workspace.id, profileId: "local", enabled: true });

    // 1. Connect single key (auto-saved & cached)
    const connected = await host.teamTasks.gorilla.connect(fixtureKey);
    expect(connected).toEqual({
      robot: { id: "rb_fixture", name: "AMO 机器人" },
      projects: [{ id: projectId, name: "猩球演练看板" }],
      error: "",
    });
    expect(storedKey).toBe(fixtureKey);
    expect(host.teamTasks.gorilla.cachedIdentity()).toEqual({ id: "rb_fixture", name: "AMO 机器人" });

    // 2. Validate intake before assigning card
    await expect(host.teamTasks.planeBots.validateGorillaIntake(itemId, {
      projectId, robotId: "rb_wrong", botId: bot.id, workspaceId: workspace.id, useWorktree: false,
    })).rejects.toThrow(/已变更/);
    const check = await host.teamTasks.planeBots.validateGorillaIntake(itemId, {
      projectId, robotId: "rb_fixture", botId: bot.id, workspaceId: workspace.id, useWorktree: false,
    });
    expect(check).toEqual({ ok: true, needsAssign: true, existing: false });

    // 3. Assign card in Gorilla, then intake into PlaneBotJobs
    assignee = { id: "rb_fixture", name: "AMO 机器人", kind: "robot" };
    const source = gorillaBoardSource(projectId);
    const job = await host.teamTasks.planeBots.intake(itemId, {
      source, viewerId: "rb_fixture", botId: bot.id, workspaceId: workspace.id, useWorktree: false,
    });
    expect(job.rootTaskId).toBeTruthy();
    expect(job.manualIntake).toBe(true);
    expect(job.useWorktree).toBe(false);
    expect(job.itemId).toBe(itemId);
    expect(job.item).toMatchObject({ number: "#12", title: "接入 Bot 工单" });
    expect(role).toBe("doing");

    // 4. Verify Bot job lookup, reference link, and plane_task_get context
    const lookedUp = await host.teamTasks.planeBots.forItem(itemId, source);
    expect(lookedUp?.jobId).toBe(job.jobId);
    const botJobs = await host.teamTasks.planeBots.forBot(bot.id, true);
    expect(botJobs.some((entry) => entry.jobId === job.jobId)).toBe(true);
    const ref = host.teamTasks.board.reference(job.rootTaskId!);
    expect(ref).toMatchObject({ number: "#12", title: "接入 Bot 工单", url: `https://workbench.dxx.cn/ai/board/?project=${projectId}&card=${itemId}` });
    const ctx = await host.teamTasks.board.context(job.rootTaskId!, {});
    expect(ctx.item).toMatchObject({ id: itemId, number: "#12", title: "接入 Bot 工单" });

    // 5. Verify delivery writeback & done feedback
    const receipt = await host.teamTasks.board.finishPlaneBotItem(job.rootTaskId!, source, "rb_fixture", itemId, "res-1", "交付摘要内容", () => true, false);
    expect(receipt).toBe("gorilla-review-1");
    expect(submittedSummary).toBe("交付摘要内容");
    expect(role).toBe("review");
    expect(await host.teamTasks.board.readPlaneBotFeedback(source, itemId, "rb_fixture", "res-1")).toEqual({ status: "waiting" });
    role = "done";
    expect(await host.teamTasks.board.readPlaneBotFeedback(source, itemId, "rb_fixture", "res-1")).toEqual({ status: "confirmed", commentId: "gorilla-done:res-1" });
    expect(remoteCalls.filter((call) => call.startsWith("POST"))).toEqual([`POST tasks/${itemId}/claim`, `POST tasks/${itemId}/submit`]);
  } finally {
    host.teamTasks.planeBots.stopRecoveryRetries();
    await host.teamTasks.planeBots.stopWorktreeReclamation();
    host.removeAllListeners("event");
    await host.botLeads.flush();
    vi.spyOn(host.botLeads, "flush").mockResolvedValue();
    await http?.close();
    await servers.close();
    fetchSpy.mockRestore();
    store.close();
    removeTempDir(root);
  }
});
