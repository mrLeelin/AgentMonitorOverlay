import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, it, vi } from "vitest";
import { gorillaBoardSource, type ModelProfile } from "@amo-studio/protocol";
import { removeTempDir, startFakeAppServer } from "@amo-studio/testkit";
import { startHostServer, type HostServer } from "../../http/server.js";
import { McpIdentities, MCP_SESSION_HEADER } from "../../mcp/identity.js";
import { amoToolsFor } from "../../mcp/tools.js";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { GORILLA_BOARD_CREDENTIAL } from "../gorilla/board.js";
import { buildDeliveryReport } from "./delivery-report.js";

function initGitRepo(dir: string) {
  const run = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], { windowsHide: true, stdio: "ignore" });
  run("init", "-q");
  writeFileSync(join(dir, "README.md"), "fixture\n", "utf8");
  run("add", "README.md");
  run("commit", "-qm", "initial");
}

it("claims and submits a Gorilla ticket, and recovers, bounds, and confirms its question sends", async () => {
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
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const file = { id: "bf_fixture", name: "倍率按钮.jpg", mime: "image/jpeg", size: jpeg.length };
  const foreignFileId = "bf_othercard";
  let files: Array<typeof file> = [];
  let reportBytes = new Uint8Array();
  let droppedUpload = true;
  const remoteCalls: string[] = [];
  let role = "todo";
  let review: { status?: string; note: string } | undefined;
  let assignee = { id: "rb_other", name: "其他机器人", kind: "robot" };
  let submittedSummary = "";
  type FixtureComment = { id: string; author: { id: string; kind: string; name: string }; text: string; mentions: string[]; createdAt: string };
  const comments: FixtureComment[] = [];
  const firstRequester = { id: "us_requester", kind: "person", name: "策划同学" };
  let requester = firstRequester;
  let loseCommentReceipt = false;
  // Reads of the card that do not show its newest comment yet (Gorilla answering before the comment is visible).
  let hiddenReads = 0;
  let failCardRead = false;
  let postFailure: "network" | 403 | undefined;
  const attempts: Array<{ text: string; delivery: unknown }> = [];
  const commentTime = Date.now() - 60 * 60_000;
  const comment = (author: FixtureComment["author"], text: string, mentions: string[] = []) => {
    comments.push({ id: `cm_${comments.length + 1}`, author, text, mentions, createdAt: new Date(commentTime + comments.length * 1000).toISOString() });
  };
  const network = globalThis.fetch;
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.origin !== "https://workbench.dxx.cn") return network(input, init);
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${fixtureKey}`);
    const path = url.pathname.replace("/ai/api/board/agent/", "");
    remoteCalls.push(`${init?.method ?? "GET"} ${path}`);
    if (path === "me") return Response.json({ robot: { id: "rb_fixture", name: "AMO 机器人" } });
    if (path === "projects") return Response.json({ projects: [{ id: projectId, name: "猩球演练看板" }] });
    if (path === `files/${file.id}` || path === `files/${foreignFileId}`) return new Response(jpeg, { headers: { "content-type": "application/octet-stream" } });
    if (path === "files/bf_report") return new Response(reportBytes);
    if (path === `tasks/${itemId}/files`) {
      const blob = init?.body as Blob;
      reportBytes = new Uint8Array(await blob.arrayBuffer());
      files.push({ id: "bf_report", name: url.searchParams.get("name")!, mime: blob.type, size: blob.size });
      if (droppedUpload) { droppedUpload = false; throw new Error("lost report upload receipt"); }
      return Response.json({ id: "bf_report" });
    }
    if (path === `tasks/${itemId}/claim`) {
      expect(init?.method).toBe("POST");
      role = "doing";
      // Simulate lost HTTP response after Gorilla accepted the claim.
      throw new Error("fixture lost claim response");
    }
    if (path === `tasks/${itemId}/comments`) {
      expect(init?.method).toBe("POST");
      const body = JSON.parse(String(init?.body ?? "{}")) as { text: string; mentions?: string[] };
      const decision = store.listDecisions({ state: "open" }).find((entry) => body.text.endsWith(`（提问编号：${entry.id}）`));
      attempts.push({ text: body.text, delivery: decision?.planeDelivery });
      const failure = postFailure;
      postFailure = undefined;
      if (failure === "network") throw new Error("fixture lost comment request");
      if (failure === 403) return new Response(null, { status: 403 });
      comment({ id: "rb_fixture", kind: "robot", name: "AMO 机器人" }, body.text, body.mentions ?? []);
      // Gorilla posted the comment but its answer was lost on the way back.
      // Meanwhile the card gets a new requester, and the next two reads do not show the comment yet.
      if (loseCommentReceipt) { loseCommentReceipt = false; requester = { id: "us_next", kind: "person", name: "接手的策划" }; hiddenReads = 2; throw new Error("fixture lost comment response"); }
      return Response.json({ id: comments.at(-1)!.id });
    }
    if (path === `tasks/${itemId}/submit`) {
      expect(init?.method).toBe("POST");
      submittedSummary = JSON.parse(String(init?.body ?? "{}")).summary ?? "";
      role = "review";
      return Response.json({ id: "gorilla-review-1" });
    }
    if (path === `tasks/${itemId}`) {
      if (failCardRead) { failCardRead = false; return new Response(null, { status: 500 }); }
      return Response.json({
        project: { id: projectId, name: "猩球演练看板" },
        card: {
          id: itemId,
          projectId,
          key: "#12",
          title: "接入 Bot 工单",
          description: "从猩球卡片进入标准 Bot 工单。",
          review,
          role,
          assignee,
          creator: { name: "策划同学" },
          requester: { id: requester.id, name: requester.name },
        },
        comments: hiddenReads > 0 && hiddenReads-- ? comments.slice(0, -1) : comments,
        files,
      });
    }
    return new Response(null, { status: 404 });
  });
  try {
    execFileSync("cmd", ["/c", "mkdir", repoDir], { windowsHide: true });
    initGitRepo(repoDir);
    servers.fakes.set("local", await startFakeAppServer({ script: (ctx) => ctx.agentMessage("已查看。") }));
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

    // Historical tickets from the retired provider must not surface in the current Bot's queue.
    store.db.prepare(`INSERT INTO plane_bot_jobs
      (id, request_id, source, viewer_id, item_id, bot_id, workspace_id, prompt, item_data, manual_intake)
      VALUES ('retired-job', 'retired-request', 'https://retired.test/api/v1/amo-team-board/workspaces/demo/projects/demo',
        'retired-member', 'retired-item', ?, ?, '', '{"id":"retired-item","number":"OLD-1","title":"历史工单"}', 1)`).run(bot.id, workspace.id);
    expect(await host.teamTasks.planeBots.forBot(bot.id, true)).toEqual([]);
    expect(await host.teamTasks.planeBots.forBotJob(bot.id, "retired-job")).toBeNull();
    const oldRoute = await fetch(`${http.url}/api/team-board/plane/connect`, {
      method: "POST", headers: { authorization: "Bearer ui-test", "content-type": "application/json" }, body: "{}",
    });
    expect(oldRoute.status).toBe(404);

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

    // 4. Verify Bot job lookup, reference link, and team_task_get context
    const lookedUp = await host.teamTasks.planeBots.forItem(itemId, source);
    expect(lookedUp?.jobId).toBe(job.jobId);
    const botJobs = await host.teamTasks.planeBots.forBot(bot.id, true);
    expect(botJobs.some((entry) => entry.jobId === job.jobId)).toBe(true);
    const ref = host.teamTasks.board.reference(job.rootTaskId!);
    expect(ref).toMatchObject({ number: "#12", title: "接入 Bot 工单", url: `https://workbench.dxx.cn/ai/board/?project=${projectId}&card=${itemId}` });
    const ctx = await host.teamTasks.board.context(job.rootTaskId!, {});
    expect(ctx.item).toMatchObject({ id: itemId, number: "#12", title: "接入 Bot 工单" });

    // 4b. A question about the card itself @-mentions its reviewer; only the reviewer's reply answers it and resumes the lead.
    await host.botLeads.flush();
    const sessionId = host.botLeads.currentTerm(job.rootTaskId!)!.sessionId!;
    await vi.waitFor(() => expect(store.getSession(sessionId)?.status).toBe("idle"), { timeout: 10_000 });
    const original = amoToolsFor(host, { sessionId }).find((tool) => tool.name === "team_task_get")!;
    expect(JSON.parse((await original.run({})).content[0]!.text).item).toMatchObject({ files: [], filesTotal: 0 });
    // Reviewers can attach reference images after the Bot claimed the card.
    files = [file];
    const originalCard = JSON.parse((await original.run({})).content[0]!.text);
    expect(originalCard.item).toMatchObject({ files: [file], filesTotal: 1 });
    expect((await original.run({ section: "attachment", fileId: foreignFileId })).isError).toBe(true);
    expect(remoteCalls).not.toContain(`GET files/${foreignFileId}`);
    const result = await original.run({ section: "attachment", fileId: file.id });
    expect(result.isError).toBeUndefined();
    const { path: imagePath, mime, version } = JSON.parse(result.content[0]!.text);
    expect(version).toMatch(/^[a-f0-9]{64}$/);
    expect(mime).toBe("image/jpeg");
    expect(readFileSync(imagePath)).toEqual(jpeg);
    // Direct run() misses the SDK stripping unknown fields. Exercise both shapes seen in real tool calls through HTTP.
    const client = new Client({ name: "ticket-attachment", version: "1" });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(`${http.url}/mcp`), {
        requestInit: { headers: { authorization: "Bearer model-test", [MCP_SESSION_HEADER]: identities.tokenFor(sessionId) } },
      }));
      const read = (args: Record<string, unknown>) => client.callTool({ name: "team_task_get", arguments: { section: "attachment", ...args } });
      for (const args of [{ attachment: { fileId: file.id } }, { attachment: file.id }, { fileId: file.id, attachment: file.id }]) {
        const response = await read(args);
        expect(response.isError).toBeFalsy();
        const [body] = response.content as { text: string }[];
        expect(readFileSync(JSON.parse(body!.text).path)).toEqual(jpeg);
      }
      const downloads = () => remoteCalls.filter(call => call.startsWith("GET files/")).length;
      const before = downloads();
      for (const args of [{ fileId: file.id, attachment: { fileId: foreignFileId } }, { attachment: { fileId: file.id, taskId: "other" } },
        { attachment: foreignFileId }, { taskId: job.rootTaskId }, { section: "details", attachment: file.id }]) {
        expect((await read(args)).isError).toBe(true);
      }
      expect(downloads()).toBe(before);
    } finally {
      await client.close();
    }
    const ticketChat = await host.teamTasks.planeBots.forBotJob(bot.id, job.jobId!);
    expect(ticketChat?.botSessionId).toBeTruthy();
    const orders = amoToolsFor(host, { sessionId: ticketChat!.botSessionId! }).find((tool) => tool.name === "team_bot_orders")!;
    expect(JSON.parse((await orders.run({ details: true })).content[0]!.text).original.item.files).toEqual([file]);
    const chatResult = await orders.run({ fileId: file.id });
    expect(chatResult.isError).toBeUndefined();
    expect(JSON.parse(chatResult.content[0]!.text).version).toBe(version);
    const rows = store.db.prepare("SELECT session_id, ref FROM communication_events WHERE kind='attachment'").all();
    expect(rows).toHaveLength(5);
    expect(rows.every(r => r.ref === version)).toBe(true);
    expect(new Set(rows.map(r => r.session_id))).toEqual(new Set([sessionId, ticketChat!.botSessionId]));
    expect(readFileSync(JSON.parse(chatResult.content[0]!.text).path)).toEqual(jpeg);
    const decision = host.collab.requestDecisionFromSession(sessionId, "按钮用哪套配色？", ["蓝色", "金色"], undefined, "plane-requester");
    await host.teamTasks.planeQuestions.refresh();
    expect(store.getDecision(decision.id)?.planeDelivery).toMatchObject({ state: "posted", reviewerId: requester.id, reviewerName: requester.name, confirmed: true, sentAt: expect.any(String) });
    expect(comments).toMatchObject([{ author: { id: "rb_fixture" }, mentions: [requester.id], text: expect.stringMatching(/^机器人需要确认：按钮用哪套配色？\n\n1\. 蓝色\n2\. 金色\n\n@策划同学 /) }]);
    // A legacy confirmed post survives a failed read, and deletion never spends the resend budget.
    const oldPosted = store.getDecision(decision.id)!;
    store.putDecision({ ...oldPosted, planeDelivery: { state: "posted", reviewerId: requester.id, reviewerName: requester.name } });
    failCardRead = true;
    await host.teamTasks.planeQuestions.refresh();
    expect(store.getDecision(decision.id)?.planeDelivery).toMatchObject({ state: "failed", confirmed: true, error: expect.stringContaining("HTTP 500") });
    const removed = comments.pop()!;
    await host.teamTasks.planeQuestions.refresh();
    expect(store.getDecision(decision.id)?.planeDelivery).toMatchObject({ state: "failed", confirmed: true, error: "原单上找不到这条提问评论（可能被删了），请在 Studio 里直接回答。" });
    expect(attempts).toHaveLength(1);
    comments.push(removed);
    await host.teamTasks.planeQuestions.refresh();
    expect(store.getDecision(decision.id)?.planeDelivery).toMatchObject({ state: "posted", confirmed: true });
    comment({ id: "us_other", kind: "person", name: "路过的同事" }, "我觉得蓝色");
    await host.teamTasks.planeQuestions.refresh();
    expect(store.getDecision(decision.id)?.state).toBe("open");
    comment(requester, "金色");
    await host.teamTasks.planeQuestions.refresh();
    expect(store.getDecision(decision.id)).toMatchObject({ state: "answered", answer: "金色" });
    await vi.waitFor(() => expect(store.findItems(sessionId, "user", { answersDecisionId: decision.id })).toHaveLength(1), { timeout: 10_000 });
    expect(comments).toHaveLength(3);
    await vi.waitFor(() => expect(store.getSession(sessionId)?.status).toBe("idle"), { timeout: 10_000 });

    // 4c. The reviewer is recorded before posting. The receipt is lost, the card gets a new requester meanwhile and the next two
    // reads do not show the comment: within five minutes the robot only looks for it, then finds it, never posting it twice.
    loseCommentReceipt = true;
    const second = host.collab.requestDecisionFromSession(sessionId, "边框要不要描边？", [], undefined, "plane-requester");
    await host.teamTasks.planeQuestions.refresh();
    expect(store.getDecision(second.id)?.planeDelivery).toMatchObject({ state: "posted", reviewerId: firstRequester.id, reviewerName: firstRequester.name, sentAt: expect.any(String) });
    expect(store.getDecision(second.id)?.planeDelivery?.confirmed).toBeUndefined();
    expect(await host.teamTasks.planeBots.forItem(itemId, source)).toMatchObject({ state: "awaiting-user", awaitingRequester: true });
    expect(host.teamTasks.planeQuestions.canAutoDispatch(sessionId)).toBe(false);
    expect(comments).toHaveLength(4);
    const sentAt = store.getDecision(second.id)?.planeDelivery?.sentAt;
    failCardRead = true;
    await host.teamTasks.planeQuestions.refresh();
    expect(store.getDecision(second.id)?.planeDelivery).toMatchObject({ state: "posted", sentAt });
    for (const left of [1, 0]) {
      await host.teamTasks.planeQuestions.refresh();
      expect(hiddenReads).toBe(left);
      expect(store.getDecision(second.id)?.planeDelivery).toMatchObject({ state: "posted", sentAt });
    }
    // Even when the reply is rejected, seeing the question itself confirms that it was posted.
    comment(firstRequester, "相同时间戳的回复");
    comments.at(-1)!.createdAt = comments[3]!.createdAt;
    await host.teamTasks.planeQuestions.refresh();
    expect(store.getDecision(second.id)?.planeDelivery).toMatchObject({ state: "failed", confirmed: true, error: expect.stringContaining("评论顺序和时间不一致") });
    comments.pop();
    hiddenReads = 1;
    await host.teamTasks.planeQuestions.refresh();
    expect(store.getDecision(second.id)?.planeDelivery).toMatchObject({ state: "failed", confirmed: true, error: expect.stringContaining("原单上找不到") });
    await host.teamTasks.planeQuestions.refresh();
    expect(store.getDecision(second.id)?.planeDelivery).toMatchObject({ state: "posted", reviewerId: firstRequester.id, reviewerName: firstRequester.name, confirmed: true, sentAt });
    expect(comments).toHaveLength(4);
    expect(comments[3]).toMatchObject({ mentions: [firstRequester.id], text: expect.stringContaining(`@${firstRequester.name} `) });
    expect(requester.id).toBe("us_next");
    comment(requester, "不用描边");
    await host.teamTasks.planeQuestions.refresh();
    expect(store.getDecision(second.id)).toMatchObject({ state: "open", planeDelivery: { state: "posted", reviewerId: firstRequester.id } });
    expect(comments).toHaveLength(5);
    comment(firstRequester, "要描边");
    await host.teamTasks.planeQuestions.refresh();
    expect(store.getDecision(second.id)).toMatchObject({ state: "answered", answer: "要描边" });
    await vi.waitFor(() => expect(store.getSession(sessionId)?.status).toBe("idle"), { timeout: 10_000 });

    // 4d. Replay only the persisted pre-POST state, as after a restart with no receipt and no visible comment.
    const third = host.collab.requestDecisionFromSession(sessionId, "角标放左还是右？", [], undefined, "plane-requester");
    const interruptedSentAt = new Date().toISOString();
    store.putDecision({ ...third, planeDelivery: { state: "posted", reviewerId: requester.id, reviewerName: requester.name, sentAt: interruptedSentAt } });
    await host.teamTasks.planeQuestions.refresh();
    expect(store.getDecision(third.id)?.planeDelivery).toMatchObject({ state: "posted", sentAt: interruptedSentAt });
    expect(attempts).toHaveLength(2);
    expect(comments).toHaveLength(6);
    const expireAttempt = (id: string) => {
      const stored = store.getDecision(id)!;
      store.putDecision({ ...stored, planeDelivery: { ...stored.planeDelivery!, sentAt: new Date(Date.now() - 6 * 60_000).toISOString() } });
    };
    expireAttempt(third.id);
    await host.teamTasks.planeQuestions.refresh();
    expect(comments).toHaveLength(7);
    expect(comments[6]).toMatchObject({ mentions: [requester.id], text: expect.stringContaining("角标放左还是右？") });
    expect(store.getDecision(third.id)?.planeDelivery).toMatchObject({ state: "posted", confirmed: true, reposted: true });
    host.orchestration.answerDecisionByUser(third.id, "右");
    await vi.waitFor(() => expect(store.getSession(sessionId)?.status).toBe("idle"), { timeout: 10_000 });

    // 4e. Both a dropped request and a definite HTTP rejection spend the same two-attempt budget.
    for (const [failure, question] of [["network", "头像用哪套资源？"], [403, "按钮文案要改吗？"]] as const) {
      const count = attempts.length;
      postFailure = failure;
      const stuck = host.collab.requestDecisionFromSession(sessionId, question, [], undefined, "plane-requester");
      await host.teamTasks.planeQuestions.refresh();
      expect(attempts).toHaveLength(count + 1);
      expect(store.getDecision(stuck.id)?.planeDelivery).toMatchObject({ state: "posted", sentAt: expect.any(String) });
      await host.teamTasks.planeQuestions.refresh();
      expect(attempts).toHaveLength(count + 1);
      postFailure = failure;
      expireAttempt(stuck.id);
      await host.teamTasks.planeQuestions.refresh();
      expect(attempts).toHaveLength(count + 2);
      expect(store.getDecision(stuck.id)?.planeDelivery).toMatchObject({ state: "posted", sentAt: expect.any(String), reposted: true });
      expireAttempt(stuck.id);
      await host.teamTasks.planeQuestions.refresh();
      await host.teamTasks.planeQuestions.refresh();
      expect(attempts).toHaveLength(count + 2);
      expect(store.getDecision(stuck.id)?.planeDelivery).toMatchObject({ state: "failed", reposted: true, error: "提问评论两次都没出现在原单上，请到原单核对后在 Studio 里直接回答。" });
      expect(attempts.slice(count).map(({ delivery }) => delivery)).toMatchObject([
        { state: "posted", sentAt: expect.any(String) },
        { state: "posted", sentAt: expect.any(String), reposted: true },
      ]);
      host.orchestration.answerDecisionByUser(stuck.id, "Studio 人工答复");
      await vi.waitFor(() => expect(store.getSession(sessionId)?.status).toBe("idle"), { timeout: 10_000 });
    }

    // 5. Verify delivery writeback & done feedback
    const { identity, body } = await buildDeliveryReport("<!doctype html><p>报告</p>", "res-1");
    const beforeSend = vi.fn(), beforeSubmit = vi.fn();
    const submission = { taskId: job.rootTaskId!, source, viewerId: "rb_fixture", itemId, resultId: "res-1", summary: "交付摘要内容",
      current: () => true, reconcile: false, beforeSubmit, report: { identity, upload: { body, beforeSend } } };
    await expect(host.teamTasks.board.finishPlaneBotItem(submission)).rejects.toThrow();
    expect(beforeSend).toHaveBeenCalledOnce();
    expect(beforeSubmit).not.toHaveBeenCalled();
    const entry = files.pop()!;
    expect(entry).toMatchObject({ name: identity.name, mime: "text/html", size: body.size });
    const retry = { ...submission, report: { identity } };
    await expect(host.teamTasks.board.finishPlaneBotItem(retry)).rejects.toThrow(/不重复上传/);
    files.push(entry);
    reportBytes[0] = 0;
    await expect(host.teamTasks.board.finishPlaneBotItem(retry)).rejects.toThrow(/内容与本版不一致/);
    expect(beforeSubmit).not.toHaveBeenCalled();
    reportBytes = new Uint8Array(await body.arrayBuffer());
    expect(await host.teamTasks.board.finishPlaneBotItem(retry)).toBe("gorilla-review-1");
    expect(submittedSummary).toContain(identity.name);
    expect(beforeSubmit).toHaveBeenCalledOnce();
    expect(await host.teamTasks.board.finishPlaneBotItem({ ...retry, reconcile: true })).toBe("gorilla-submit:res-1");
    expect(beforeSubmit).toHaveBeenCalledOnce();
    // An ordinary second report must be checked after a successful POST too.
    role = "doing";
    files = [file];
    const fresh = await buildDeliveryReport("<!doctype html><p>第二版</p>", "res-2");
    const next = { ...submission, resultId: "res-2", report: { identity: fresh.identity, upload: { body: fresh.body, beforeSend } } };
    assignee.id = "rb_other";
    await expect(host.teamTasks.board.finishPlaneBotItem(next)).rejects.toThrow(/负责人/);
    expect(beforeSend).toHaveBeenCalledOnce();
    assignee.id = "rb_fixture";
    expect(await host.teamTasks.board.finishPlaneBotItem(next)).toBe("gorilla-review-1");
    expect(submittedSummary).toContain(fresh.identity.name);
    expect(beforeSubmit).toHaveBeenCalledTimes(2);
    role = "doing";
    const receipt = await host.teamTasks.board.finishPlaneBotItem({ taskId: job.rootTaskId!, source, viewerId: "rb_fixture", itemId,
      resultId: "res-1", summary: "交付摘要内容", current: () => true, reconcile: false, beforeSubmit: vi.fn() });
    expect(receipt).toBe("gorilla-review-1");
    expect(submittedSummary).toBe("交付摘要内容");
    expect(role).toBe("review");
    review = { status: "rejected", note: " 补充验证 " };
    expect(await host.teamTasks.board.readPlaneBotFeedback(source, itemId, "rb_fixture", "res-1")).toEqual({ status: "waiting" });
    for (role of ["todo", "doing"]) {
      expect(await host.teamTasks.board.readPlaneBotFeedback(source, itemId, "rb_fixture", "res-1")).toMatchObject({ status: "returned", note: "补充验证" });
    }
    review = { status: "approved", note: "通过" };
    expect(await host.teamTasks.board.readPlaneBotFeedback(source, itemId, "rb_fixture", "res-1")).toEqual({ status: "waiting" });
    review = undefined;
    const rootTaskId = job.rootTaskId!;
    const now = new Date().toISOString();
    const { approved_plan_hash } = store.db.prepare("SELECT approved_plan_hash FROM plane_bot_jobs WHERE id = ?").get(job.jobId!)!;
    store.updateTask(rootTaskId, { column: "done" });
    store.setKv(`task-results:${rootTaskId}`, JSON.stringify([{
      id: "res-1", taskId: rootTaskId, sessionId, managerTaskId: null, state: "accepted", reviewedBy: "user", planePlanHash: approved_plan_hash,
      summary: "交付摘要内容", verification: "测试通过", createdAt: now, updatedAt: now,
    }]));
    store.db.prepare("UPDATE plane_bot_jobs SET sent_result_id = 'res-1', comment_id = ? WHERE id = ?").run(receipt, job.jobId!);
    store.db.prepare("INSERT INTO plane_bot_writebacks (job_id, result_id, started_at, comment_id) VALUES (?, 'res-1', ?, ?)")
      .run(job.jobId!, now, receipt);
    vi.spyOn(host.orchestration, "currentUserAcceptance").mockImplementation((taskId, resultId) => taskId === rootTaskId && resultId === "res-1");
    role = "done";
    const attention = `${http.url}/api/team-board/bot-attention`;
    const refresh = async () => {
      const response = await fetch(attention, { headers: { authorization: "Bearer ui-test" } });
      const body = await response.json();
      expect(response.status, JSON.stringify(body)).toBe(200);
      return body;
    };
    await refresh();
    await vi.waitFor(async () => {
      const jobs = await refresh();
      expect(jobs).toContainEqual(expect.objectContaining({ id: job.jobId, state: "sent", requesterReview: "confirmed", archiveReason: "requester-confirmed" }));
    });
    expect(store.db.prepare("SELECT requester_comment_id FROM plane_bot_writebacks WHERE job_id = ?").get(job.jobId!))
      .toEqual({ requester_comment_id: "gorilla-done:res-1" });
    expect(attempts).toHaveLength(7);
    expect(remoteCalls.filter((call) => call.startsWith("POST"))).toEqual([`POST tasks/${itemId}/claim`, ...Array(7).fill(`POST tasks/${itemId}/comments`),
      `POST tasks/${itemId}/files`, `POST tasks/${itemId}/submit`, `POST tasks/${itemId}/files`, `POST tasks/${itemId}/submit`, `POST tasks/${itemId}/submit`]);
  } finally {
    host.teamTasks.planeBots.stopRecoveryRetries();
    await host.retention.stop();
    host.removeAllListeners("event");
    await host.botLeads.flush();
    vi.spyOn(host.botLeads, "flush").mockResolvedValue();
    await http?.close();
    await servers.close();
    await host.internalPlugins.stop();
    fetchSpy.mockRestore();
    store.close();
    removeTempDir(root);
  }
}, 30_000); // 接单、提问、验收人回复后继续，整套并发跑时会超过默认的 5 秒。

it("lists bidirectional Gorilla card bindings and local task references", async () => {
  const root = mkdtempSync(join(tmpdir(), "amo-studio-test-gorilla-links-"));
  const repoDir = join(root, "repo");
  const store = new Store(join(root, "studio.db"));
  const profiles: ModelProfile[] = [{ id: "local", label: "测试模型", runtime: "codex", provider: null, model: "mock" }];
  const identities = new McpIdentities(store);
  const servers = new FakeServers(profiles, { mcp: () => null });
  const runtime = new CodexRuntime({ store, servers, profiles, identities });
  const host = new HostService(store, runtime, profiles, {
    commonDir: join(root, "common"),
    credentials: { read: () => null, write: () => undefined },
  });
  try {
    execFileSync("cmd", ["/c", "mkdir", repoDir], { windowsHide: true });
    initGitRepo(repoDir);
    host.config.updateSettings({ teamTasksEnabled: true });
    const workspace = store.addWorkspace({ name: "GorillaRepo", path: repoDir });
    const topic = store.createTopic({ title: "团队任务优化", workspaceIds: [workspace.id] });
    const projectId = "pj_links001";
    const itemId = "cd_links001";

    const first = host.teamTasks.board.createTodo(itemId, {
      projectId, key: "#42", title: "双向跳转测试", description: "原单正文", workspaceId: workspace.id,
    });
    const second = host.teamTasks.board.createTodo(itemId, {
      projectId, key: "#42", title: "双向跳转测试", description: "原单正文", topicId: topic.id, workspaceId: workspace.id,
    });
    expect(first.existing).toBe(false);
    expect(second.existing).toBe(false);

    // Archive the first task so we verify active bindings sort before archived ones.
    store.updateTask(first.taskId, { archivedAt: new Date().toISOString() });

    const allLinks = host.teamTasks.board.gorillaLinks();
    expect(allLinks[itemId]).toHaveLength(2);
    expect(allLinks[itemId]![0]).toMatchObject({
      taskId: second.taskId,
      projectId,
      itemId,
      kind: "todo",
      scopeKind: "topic",
      scopeName: "团队任务优化",
      archivedAt: null,
    });
    expect(allLinks[itemId]![1]).toMatchObject({
      taskId: first.taskId,
      scopeKind: "workspace",
      scopeName: "GorillaRepo",
    });
    expect(allLinks[itemId]![1]!.archivedAt).toBeTruthy();

    expect(host.teamTasks.board.gorillaLinks({ projectId, itemId })[itemId]).toHaveLength(2);
    expect(host.teamTasks.board.gorillaLinks({ projectId: "pj_other01" })).toEqual({});

    const refs = host.teamTasks.board.localReferences();
    expect(refs[second.taskId]).toEqual({
      projectId,
      projectName: "",
      itemId,
      key: "#42",
      title: "双向跳转测试",
    });

    host.teamTasks.board.detach(second.taskId);
    expect(host.teamTasks.board.localReferences()[second.taskId]).toBeUndefined();
    expect(host.teamTasks.board.gorillaLinks({ itemId })[itemId]).toHaveLength(1);
  } finally {
    host.teamTasks.planeBots.stopRecoveryRetries();
    await host.retention.stop();
    host.removeAllListeners("event");
    await host.botLeads.flush();
    await servers.close();
    await host.internalPlugins.stop();
    store.close();
    removeTempDir(root);
  }
});
