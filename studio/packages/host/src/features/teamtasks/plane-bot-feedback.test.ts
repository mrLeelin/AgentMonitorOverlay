import { expect, it, onTestFinished, vi } from "vitest";
import type { FeatureHost } from "../../core/feature.js";
import { InternalPluginManager } from "../../plugins/manager.js";
import { bindPluginManager } from "../../plugins/ports.js";
import { Store } from "../../store/store.js";
import type { TeamBoardHost } from "./board.js";
import { PlaneBotFeedback } from "./plane-bot-feedback.js";

const source = "https://workbench.dxx.cn/ai/board/projects/pj_fixture";

function fixture() {
  const store = new Store(":memory:");
  const manager = new InternalPluginManager({ store, changed() {}, refresh() {}, subscribe: () => () => {} });
  const unbind = bindPluginManager(store, manager);
  let feedback: PlaneBotFeedback | undefined;
  onTestFinished(async () => {
    await feedback?.pause();
    unbind();
    try { await manager.stop(); }
    finally { store.close(); }
  });
  const ws = store.addWorkspace({ name: "demo", path: "C:/fixture" });
  const task = store.createTask({ workspaceId: ws.id, title: "D-1", column: "done" });
  store.db.prepare(`INSERT INTO plane_bot_jobs
    (id,request_id,source,viewer_id,item_id,bot_id,workspace_id,prompt,item_data,root_task_id,sent_result_id,manual_intake)
    VALUES ('job','req',?,'person','item','bot',?,'','{}',?,'r1',1)`).run(source, ws.id, task.id);
  store.db.prepare("INSERT INTO plane_bot_writebacks (job_id,result_id,started_at,comment_id) VALUES ('job','r1','start','receipt')").run();
  let stage: "accepted" | "returned" | "submitted" = "accepted";
  const host = {
    store, transaction: <T>(fn: () => T) => store.transaction(fn), requireTeamTasks: () => {}, teamTasksEnabled: () => true,
    publish: vi.fn(), botLeads: { currentTerm: () => ({ termId: "term", generation: 1, botId: "bot" }), appoint: vi.fn() },
    orchestration: { currentPlaneAcceptance: () => stage === "accepted", results: () => [{ id: "r1", state: stage }],
      reviewByUser: vi.fn() },
    tasks: { updateTask: () => { stage = "returned"; store.updateTask(task.id, { column: "doing" }); } },
  };
  const read = vi.fn<TeamBoardHost["readPlaneBotFeedback"]>().mockResolvedValue({ status: "waiting" });
  const start = vi.fn(async () => ({ number: "D-1", comments: [{ id: "old", author: "李四", text: "旧反馈" },
    { id: "receipt", author: "本人", text: "本轮交付" }, { id: "new", author: "李四", text: "点击按钮没反应" },
    { id: "system", author: "本人", text: "接单回执", isBotWorkflow: true }] }));
  const board = { planeBotTarget: () => ({ source, viewerId: "person" }), readPlaneBotFeedback: read, startPlaneBotItem: start };
  const service = new PlaneBotFeedback(host as unknown as FeatureHost<"orchestration" | "botLeads" | "tasks">, board as unknown as TeamBoardHost);
  feedback = service;
  return { store, task, host, read, start, service, setStage: (s: typeof stage) => { stage = s; } };
}

it("routes a human's engineering review directly back to the same root", async () => {
  const { service, host, setStage, read, start, task } = fixture();
  setStage("submitted");
  await service.submit("bot", "job", "r1", "重进界面后仍然错位");
  expect(host.orchestration.reviewByUser).toHaveBeenCalledWith(task.id, "r1", false, "重进界面后仍然错位");
  expect(read).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
});

it("reopens once on demand, with current comments and a stable operation on the original lead", async () => {
  const { service, start, host, task } = fixture();
  await Promise.all([service.submit("bot", "job", "r1", "看李四的评论"), service.submit("bot", "job", "r1", "看李四的评论")]);
  await service.submit("bot", "job", "r1", "看李四的评论");
  expect(start).toHaveBeenCalledTimes(1);
  expect(start).toHaveBeenCalledWith(source, "item", "person");
  expect(host.botLeads.appoint).toHaveBeenCalledOnce();
  expect(host.botLeads.appoint).toHaveBeenCalledWith(expect.objectContaining({
    taskId: task.id, purpose: "reopen", expectedTerm: { termId: "term", generation: 1 }, text: expect.stringContaining("李四：点击按钮没反应"),
  }));
  expect(JSON.stringify(host.botLeads.appoint.mock.calls)).not.toContain("旧反馈");
  expect(JSON.stringify(host.botLeads.appoint.mock.calls)).not.toContain("接单回执");
});

it("reopens a board rejection once on the original lead without treating comments as instructions", async () => {
  const { service, read, host, store, task } = fixture();
  read.mockResolvedValue({ status: "returned", note: "请补充 scripts", at: undefined });
  await Promise.all([service.check(), service.check()]);
  service.resumePlugin();
  await service.check();
  expect(host.botLeads.appoint).toHaveBeenCalledOnce();
  expect(host.botLeads.appoint).toHaveBeenCalledWith(expect.objectContaining({
    operationId: "plane-feedback:job:r1", taskId: task.id, purpose: "reopen", text: expect.stringContaining("请补充 scripts"),
  }));
  expect(JSON.stringify(host.botLeads.appoint.mock.calls)).not.toContain("点击按钮没反应");
  expect(store.getTask(task.id)?.column).toBe("doing");
  expect(store.db.prepare("SELECT * FROM plane_bot_run_queue").all()).toHaveLength(0);
});

it("rechecks a queued board rejection before claiming the card", async () => {
  const { service, read, start, store, host } = fixture();
  service.canResumeRework = () => false;
  read.mockResolvedValue({ status: "returned", note: "补充说明", at: undefined });
  await service.check();
  expect(store.db.prepare("SELECT result_id FROM plane_bot_run_queue").get()).toMatchObject({ result_id: "r1" });
  read.mockResolvedValue({ status: "waiting" });
  service.canResumeRework = () => true;
  await service.resume("bot", "job", "r1");
  expect(start).not.toHaveBeenCalled();
  expect(host.botLeads.appoint).not.toHaveBeenCalled();
  expect(store.db.prepare("SELECT * FROM plane_bot_run_queue").all()).toHaveLength(0);
});

it("ignores a card snapshot older than this delivery", async () => {
  const { service, read, start, store } = fixture();
  store.db.prepare("UPDATE plane_bot_writebacks SET started_at = ?").run(new Date().toISOString());
  read.mockResolvedValue({ status: "returned", note: "旧意见", at: 1 });
  await service.check();
  expect(start).not.toHaveBeenCalled();
});

it("records requester confirmation for this result without dispatching", async () => {
  const { store, read, start, service, host } = fixture();
  read.mockResolvedValue({ status: "confirmed", commentId: "creator-id" });
  service.refresh();
  await vi.waitFor(() => expect(store.db.prepare("SELECT requester_comment_id FROM plane_bot_writebacks").get()).toEqual({ requester_comment_id: "creator-id" }));
  expect(host.publish).toHaveBeenCalledWith(expect.objectContaining({ type: "plane.bot.changed", itemId: "item" }));
  await expect(service.submit("bot", "job", "r1", "看最新评论")).rejects.toThrow();
  expect(start).not.toHaveBeenCalled();
  expect(host.botLeads.appoint).not.toHaveBeenCalled();
});

it("restores a previously requested rework after the Plane reply was lost", async () => {
  const { store, start, host, service } = fixture();
  start.mockRejectedValueOnce(new Error("lost response"));
  await expect(service.submit("bot", "job", "r1", "看最新评论")).rejects.toThrow("lost response");
  expect(store.db.prepare("SELECT rework_text FROM plane_bot_writebacks").get()).toEqual({ rework_text: "看最新评论" });
  service.refresh();
  await vi.waitFor(() => expect(host.botLeads.appoint).toHaveBeenCalledOnce());
  expect(start).toHaveBeenCalledTimes(2);
});

it("ignores a delayed creator response after the local root has started a new round", async () => {
  const { store, read, host, service, setStage } = fixture();
  let answer!: () => void;
  read.mockImplementationOnce(() => new Promise((resolve) => { answer = () => resolve({ status: "confirmed", commentId: "old" }); }));
  service.refresh();
  setStage("returned");
  answer();
  await new Promise((resolve) => setImmediate(resolve));
  expect(store.db.prepare("SELECT requester_comment_id FROM plane_bot_writebacks").get()).toEqual({ requester_comment_id: null });
  expect(host.publish).not.toHaveBeenCalled();
});
