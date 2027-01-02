import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ModelProfile, Session, TaskResult, Workspace } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { amoToolsFor } from "../../mcp/tools.js";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { startLeadFixture } from "../botleads/lead.test-support.js";
import { turnNotice } from "./service.js";

// What reaches a 主控 from its children, and what no longer wakes it (2026-11-17, the Free 主控: 13 mails it never saw,
// a turn only to say 已知悉 after its own 传话, a status that repeated a question it had not answered yet).

const profiles: ModelProfile[] = [{ id: "test", label: "测试", runtime: "codex", provider: null, model: "test-model" }];
let folder: string, store: Store, servers: FakeServers, service: HostService, workspace: Workspace, manager: Session, worker: Session;
beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), "amo-studio-test-manager-wakes-"));
  store = new Store(join(folder, "studio.db"));
  servers = new FakeServers(profiles);
  service = new HostService(store, new CodexRuntime({ store, servers, profiles }), profiles, { commonDir: join(folder, "common") });
  workspace = store.addWorkspace({ name: "项目", path: folder });
  const top = store.createTask({ title: "主控", workspaceId: workspace.id, lead: true });
  const child = store.createTask({ title: "执行", workspaceId: workspace.id, managerTaskId: top.id });
  manager = await startLeadFixture(service, top, "test");
  worker = await service.tasks.addSession(child.id, { profileId: "test", options: { permission: "workspace-write" } });
});
afterEach(async () => { vi.restoreAllMocks(); await servers.close(); store.close(); removeTempDir(folder); });

const tool = (s: Session, name: string) => amoToolsFor(service, { sessionId: s.id }).find((t) => t.name === name)!;
const notices = (suffix: string, view: "full" | "pending" = "full") => service.orchestration.workflow(manager.taskId!, view).deliveryNotices!.filter((n) => n.id.endsWith(suffix));
const idle = (s: Session) => vi.waitFor(() => expect(store.getSession(s.id)?.status).toBe("idle"), { timeout: 4000 });

function command(exitCode: number) {
  service.publish({ type: "item.updated", item: { type: "tool", id: "command", seq: 1, sessionId: worker.id, createdAt: new Date(Date.now() + 1000).toISOString(), name: "shell", kind: "command", summary: "pwd", status: exitCode ? "failed" : "completed", exitCode } });
}
const reminders = () => store.findItems(manager.id, "user", {}).filter(i => i.type === "user" && i.text.includes("【执行环境复查】"));

function pendingUnity() {
  const now = new Date().toISOString();
  const result: TaskResult = { taskId: worker.taskId!, sessionId: worker.id, managerTaskId: manager.taskId, id: "test-leaf",
    state: "submitted", createdAt: now, updatedAt: now, summary: "原卡已提交", verification: "等待实测",
    earlyUnity: { jobId: "job", candidateId: "candidate", termId: "term", generation: 1, method: "Probe.Check", file: "Probe.cs", state: "pending" } };
  store.updateTask(result.taskId, { column: "review" });
  store.setKv("task-results:" + result.taskId, JSON.stringify([result]));
  return result;
}

it("replaces a held early Unity block with one current review request after retry", async () => {
  const allowed = service.sessions.inbox.canAutoDispatch;
  const gate = vi.spyOn(service.sessions.inbox, "canAutoDispatch").mockImplementation(id => id !== manager.id && allowed(id));
  const input = pendingUnity();
  const blocked = service.orchestration.updateOrderUnity(input, { ...input.earlyUnity!, state: "blocked", retryable: true, message: "编辑器不可用" })!;
  const held = () => service.sessions.inbox.held(manager.id);
  await vi.waitFor(() => expect(held()).toHaveLength(1));
  const old = held()[0]!;
  expect.soft(old).toMatchObject({ text: expect.stringContaining("提前验收受阻") });
  expect.soft(old).toMatchObject({ text: expect.stringContaining("编辑器不可用") });
  const retry = service.orchestration.updateOrderUnity(blocked, { ...input.earlyUnity!, state: "pending" })!;
  expect.soft(store.getItem(old.id)).toMatchObject({ delivery: "expired" });
  expect.soft(() => service.orchestration.validateMessage(old)).toThrow();
  const pass = { ...retry.earlyUnity!, state: "passed" as const, runId: "new-run", message: "本轮实测通过，仅调用一次 action=report，同版自动汇总。" };
  expect(service.orchestration.updateOrderUnity(retry, pass)).toBeTruthy();
  expect(service.orchestration.updateOrderUnity(retry, pass)).toBeUndefined();
  await vi.waitFor(() => expect(held().map(i => i.id)).toEqual(["i-test-leaf-submit"]));
  expect(held()[0]).toMatchObject({ text: expect.stringContaining("仅调用一次 action=report"), reportSources: [{ taskId: worker.taskId, sessionId: worker.id }] });
  expect(held()[0]).toMatchObject({ text: expect.not.stringMatching(/2 个任务|编辑器不可用/) });
  service.orchestration.prepareInbox();
  gate.mockRestore();
  await service.sessions.inbox.flush(manager.id);
  await idle(manager);
  const received = store.findItems(manager.id, "user").filter(i => i.type === "user" && !i.delivery && i.text.includes(input.id));
  expect(received).toHaveLength(1);
  expect(received[0]).toMatchObject({ text: expect.stringContaining("同版自动汇总") });
});

it("retires the in-flight block even if the same candidate is blocked again in the same millisecond", async () => {
  vi.spyOn(service.sessions.inbox, "canAutoDispatch").mockReturnValue(false);
  const input = pendingUnity();
  const inbox = service.sessions.inbox, put = inbox.put.bind(inbox);
  let release!: () => void;
  const inFlight = new Promise<void>(resolve => { release = resolve; });
  const spy = vi.spyOn(inbox, "put").mockImplementationOnce(async (...args) => {
    const result = await put(...args);
    await inFlight;
    return result;
  });
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const first = service.orchestration.updateOrderUnity(input, { ...input.earlyUnity!, state: "blocked", message: "首次环境受阻" })!;
    await vi.waitFor(() => expect(inbox.held(manager.id)).toHaveLength(1));
    const old = inbox.held(manager.id)[0]!;
    vi.setSystemTime(Date.parse(first.updatedAt));
    const pending = service.orchestration.updateOrderUnity(first, input.earlyUnity!)!;
    const second = service.orchestration.updateOrderUnity(pending, { ...input.earlyUnity!, state: "blocked", message: "仍然受阻" })!;
    expect(second.updatedAt).toBe(first.updatedAt);
    await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(2));
    expect(store.getItem(old.id)).toMatchObject({ delivery: "expired" });
    expect(inbox.held(manager.id)).toMatchObject([{ text: expect.stringContaining("仍然受阻") }]);
    expect(inbox.held(manager.id)[0]).toMatchObject({ text: expect.not.stringMatching(/2 个任务|首次环境受阻/) });
    expect(service.orchestration.workflow(manager.taskId!, "pending").deliveryNotices).toHaveLength(1);
  } finally { vi.useRealTimers(); release(); }
});

it("delivers the actual early Unity failure directly to the original worker", async () => {
  // Hold at the receiving end so a new worker reply cannot be mistaken for the failure notice.
  service.sessions.inbox.pause(worker.id);
  const input = pendingUnity();
  service.orchestration.updateOrderUnity(input, { ...input.earlyUnity!, state: "failed", message: "缺少目录配套文件" });
  await vi.waitFor(() => expect(store.getItem("i-test-leaf-return")).toBeTruthy());
  const notice = store.getItem("i-test-leaf-return");
  expect(notice).toMatchObject({ sessionId: worker.id, delivery: "held", text: expect.stringContaining("提前验收失败") });
  expect(notice).toMatchObject({ text: expect.stringContaining("缺少目录配套文件") });
  expect(store.findItems(manager.id, "user").filter(i => i.type === "user" && i.text.includes(input.id))).toHaveLength(0);
  expect(service.orchestration.workflow(manager.taskId!, "pending").deliveryNotices).toMatchObject([{ taskId: worker.taskId, state: "waiting" }]);
});

it("keeps short interruptions actionable and gives long reports a working reference", () => {
  const task = { id: worker.taskId!, title: "核对任务".repeat(40) };
  const short = turnNotice(task, "interrupted", "运行中断", "turn-1");
  expect(short.length).toBeLessThanOrEqual(150);
  expect(JSON.parse(short.split("\n")[1]!)).toMatchObject({ taskId: task.id, state: "interrupted", error: "运行中断" });
  expect(short).not.toContain("turn-1");
  const body = "检查结果".repeat(400) + "末尾记录";
  const source = store.appendItem({ id: "worker-long-report", sessionId: worker.id, type: "agent", streaming: false, markdown: body, createdAt: new Date().toISOString() });
  const notice = turnNotice(task, "completed", body, source.id);
  expect(notice).toContain(`task_read_reply({itemId:"${source.id}"})`);
  expect(notice).toContain("末尾记录");
  expect(notice).not.toContain(body);
  expect(notice.length).toBeLessThan(500);
  expect(turnNotice(task, "completed", body + "。仍有一项未验证。", source.id)).toContain("仍有一项未验证。");
  expect(service.orchestration.readReply(manager.id, source.id, body.length - 4).text).toBe("末尾记录");
});

it("only counts a complete, delivered short submission as evidence in the receiving lead's context", async () => {
  // A real pause would suspend this Bot's management rights as well as holding the message.
  const automatic = service.sessions.inbox.canAutoDispatch;
  vi.spyOn(service.sessions.inbox, "canAutoDispatch").mockImplementation(id => id !== manager.id && automatic(id));
  const result = service.orchestration.submit(worker.id, "完成", "核对通过", { acceptanceChecks: [{ criterion: "确认", status: "verified", detail: "短证据原文" }] });
  const review = () => tool(manager, "task_review_result").run({ resultId: result.id, accept: true, review: "已核实" });
  await vi.waitFor(() => expect(service.sessions.inbox.held(manager.id)).toHaveLength(1));
  expect((await review()).content[0]?.text).toContain("尚未读齐");
  await service.sessions.inbox.sendNow(manager.id, "i-" + result.id + "-submit");
  await vi.waitFor(() => expect(notices("-submit")).toMatchObject([{ state: "delivered" }]), { timeout: 4000 });
  await idle(manager);
  expect(store.getItem("i-" + result.id + "-submit")).toMatchObject({ text: expect.stringContaining("短证据原文") });
  const accepted = await review();
  expect(accepted.isError, accepted.content[0]?.text).not.toBe(true);
  expect(service.orchestration.results(worker.taskId!).at(-1)?.state).toBe("accepted");
}, 15_000);

it("wakes once on a fresh successful command after a process startup block", async () => {
  const args = { taskId: worker.taskId, reason: "进程无法启动" };
  for (let i = 0; i < 2; i++) expect((await tool(manager, "task_command_recovery").run(args)).isError).not.toBe(true);
  command(1);
  expect(reminders()).toHaveLength(0);
  command(0);
  command(0);
  await vi.waitFor(() => expect(reminders()).toHaveLength(1));
  await idle(manager);
  expect(service.orchestration.results(worker.taskId!)).toHaveLength(0);
}, 15000);

it("drops a recovery watch after a new human instruction", async () => {
  service.orchestration.commandRecovery(manager.id, worker.taskId!, "启动失败");
  await service.sessions.sendMessage(manager.id, "暂停", [], [], { fromPerson: true });
  expect(store.getKv("orchestration.commandRecovery")?.value).toBe("[]");
  command(0);
  expect(reminders()).toHaveLength(0);
});

/** The child delivered and its manager accepted. */
function accepted(): void {
  const result = service.orchestration.submit(worker.id, "完成", "检查通过", { acceptanceChecks: [{ criterion: "完成", status: "verified", detail: "检查通过" }] });
  service.orchestration.review(manager.id, result.id, true, "验收通过");
}

it("keeps routine mail readable without starting a turn even when the text mentions a blocker", async () => {
  const reply = await tool(worker, "mailbox_send").run({ toTaskId: manager.taskId, text: "昨日阻塞已解除" });
  expect(reply.content[0]?.text).toContain("已留言，未启动");
  expect(service.sessions.inbox.held(manager.id)).toEqual([]);
  expect(store.findItems(manager.id, "user", { "communication.kind": "mail" })).toEqual([]);
  expect((await tool(manager, "mailbox_read").run({})).content[0]?.text).toContain("昨日阻塞已解除");
});

it("records a milestone without a wake, then sends a repeated blocker only once per turn", async () => {
  const result = await tool(worker, "mailbox_send").run({ toTaskId: manager.taskId, purpose: "milestone", text: "预览已就绪" });
  expect(result.content[0]?.text).toContain("已留言，未启动");
  expect(service.collab.readMailFromSession(manager.id).map(m => m.text)).toContain("预览已就绪");
  const now = new Date().toISOString();
  store.appendItem({ id: "blocked-turn", sessionId: worker.id, type: "turn", turnId: "blocked-turn", state: "running", startedAt: now, createdAt: now });
  const gate = vi.spyOn(service.sessions.inbox, "canAutoDispatch").mockReturnValue(false);
  for (const text of ["文件锁定", "文件锁定", "文件损坏"]) service.collab.sendMail(worker.id, { kind: "task", taskId: manager.taskId }, text, "blocker");
  await vi.waitFor(() => expect(service.sessions.inbox.held(manager.id)).toHaveLength(2));
  expect(store.findItems(manager.id, "user", { "communication.kind": "mail" })).toHaveLength(2);
  gate.mockRestore();
});

it("retries a failed blocker on a fresh report without creating a second inbox row", async () => {
  const now = new Date().toISOString();
  store.appendItem({ id: "retry-turn", sessionId: worker.id, type: "turn", turnId: "retry-turn", state: "running", startedAt: now, createdAt: now });
  const send = () => service.collab.sendMail(worker.id, { kind: "task", taskId: manager.taskId }, "权限未恢复", "blocker");
  const dispatch = vi.spyOn(service.runtime, "resend").mockRejectedValueOnce(new Error("临时失败"));
  const first = send();
  const rows = () => store.findItems(manager.id, "user", { "communication.kind": "mail" });
  await vi.waitFor(() => expect(rows()).toMatchObject([{ delivery: "unsent" }]));
  expect(store.getMail(first.id)?.state).toBe("unread");
  const second = send();
  await vi.waitFor(() => expect(store.getMail(second.id)?.state).toBe("forwarded"));
  expect(dispatch).toHaveBeenCalledTimes(2);
  expect(rows()).toHaveLength(1);
  await idle(manager);
});

it("expires a queued blocker when the worker changes managers", async () => {
  const gate = vi.spyOn(service.sessions.inbox, "canAutoDispatch").mockReturnValue(false);
  service.collab.sendMail(worker.id, { kind: "task", taskId: manager.taskId }, "需要协调", "blocker");
  await vi.waitFor(() => expect(service.sessions.inbox.held(manager.id)).toHaveLength(1));
  const [item] = service.sessions.inbox.held(manager.id);
  store.updateTask(worker.taskId!, { managerTaskId: null });
  gate.mockRestore();
  expect(() => service.sessions.inbox.checkSource(item!)).toThrow(/直属主控已变化/);
  expect(store.getItem(item!.id)).toMatchObject({ delivery: "expired" });
});

it("a child's explicit blocker to its direct manager goes into the manager's conversation as a notification", async () => {
  const reply = await tool(worker, "mailbox_send").run({ toTaskId: manager.taskId, purpose: "blocker", text: "并发编辑阻塞：同一个 Handler 被另一个任务改了" });
  expect(reply.isError).not.toBe(true);
  expect(JSON.parse((reply.content[0] as { text: string }).text)).toMatchObject({ note: expect.stringContaining("直属主控") });
  await vi.waitFor(() => expect(store.listItems(manager.id).find((i) => i.type === "user" && i.text.includes("并发编辑阻塞"))).toMatchObject({ messagePurpose: "notification" }));
  await vi.waitFor(() => expect(service.collab.mail({ taskId: manager.taskId! })).toEqual([expect.objectContaining({ state: "forwarded" })]));
  await idle(manager);
}, 15_000);

it.each(["same", "changed", "different turn", "held", "held role", "held manual", "interrupted", "inquiry"] as const)("matches a worker preview to its exact final reply only: %s", async path => {
  const body = "完成目录核对，等待下一项。";
  const now = new Date().toISOString();
  const start = (id: string) => store.appendItem({ id, sessionId: worker.id, type: "turn", turnId: id, state: "running",
    messagePurpose: path === "inquiry" ? "inquiry" : "work", startedAt: now, createdAt: now } as const);
  let turn = start("preview-turn");
  const delayed = path.startsWith("held");
  const gate = vi.spyOn(service.sessions.inbox, "canAutoDispatch").mockReturnValue(!delayed);
  const mail = service.collab.sendMail(worker.id, { kind: "task", taskId: manager.taskId }, body, "blocker");
  await vi.waitFor(() => expect(store.getMail(mail.id)).toMatchObject({ state: "forwarded", receivedBy: manager.id }));
  if (!delayed) await idle(manager);
  const preview = store.findItems(manager.id, "user", { "communication.kind": "mail" });
  expect(preview).toHaveLength(1);
  if (path === "different turn" && turn.type === "turn") {
    store.replaceItem({ ...turn, state: "completed", endedAt: now });
    turn = start("next-turn");
  }
  const markdown = path === "changed" ? body + "另有一项未验证。" : body;
  const change = "新的范围需要再次确认。";
  if (path === "held role") {
    const normal = service.sessions.roleUpdate.bind(service.sessions);
    const role = vi.spyOn(service.sessions, "roleUpdate").mockImplementation(id =>
      id === manager.id ? { lines: [change], told: () => role.mockRestore() } : normal(id));
  }
  store.appendItem({ id: "preview-response", sessionId: worker.id, type: "agent", streaming: false, markdown, createdAt: now });
  if (turn.type !== "turn") throw new Error("missing worker turn");
  store.replaceItem({ ...turn, state: path === "interrupted" ? "interrupted" : "completed", endedAt: now });
  if (delayed) {
    // A pre-upgrade notification may still be queued with its original preview reference.
    store.setKv("orchestration.outbox", JSON.stringify([{ id: "i-" + turn.id + "-manager", sourceTaskId: worker.taskId,
      targetTaskId: manager.taskId, rootTaskId: manager.taskId, direction: "up", turnId: turn.id, previewId: preview[0]!.id, text: body }]));
  }
  service.publish({ type: "session.upserted", session: store.updateSession(worker.id, { status: "idle" }) });
  if (delayed) {
    await vi.waitFor(() => expect(service.sessions.inbox.held(manager.id)).toHaveLength(2));
    if (path === "held manual") {
      const paused = vi.spyOn(service.runtime, "resend").mockResolvedValueOnce({ mode: "queue" });
      await service.sessions.inbox.sendNow(manager.id, service.sessions.inbox.held(manager.id)[1]!.id);
      paused.mockRestore();
    }
    gate.mockRestore();
    await service.sessions.inbox.flush(manager.id);
  }
  await idle(manager);
  const duplicate = ["same", "changed", "different turn", "held"].includes(path);
  const inputs = () => store.findItems(manager.id, "user").filter(i => i.type === "user" && !i.delivery && i.communication?.kind === "report");
  if (!duplicate) await vi.waitFor(() => expect(inputs()).toHaveLength(1));
  expect(inputs()).toHaveLength(duplicate ? 0 : 1);
  expect(service.sessions.inbox.held(manager.id)).toHaveLength(0);
  expect(store.getItem(preview[0]!.id)).toMatchObject({ text: expect.stringContaining(body), communication: { sender: worker.id } });
  if (path === "same") expect(notices("-manager")).toEqual([]);
  if (path === "held role") expect(inputs()[0]).toMatchObject({ text: expect.stringContaining(change) });
  if (path === "held manual") expect(inputs()[0]).toMatchObject({ progressDelivery: "manual" });
  if (path === "changed") expect(service.orchestration.readReply(manager.id, "preview-response").text).toContain("另有一项未验证");
}, 15_000);

it("mail to a task that does not manage the sender still waits for the person", async () => {
  const peer = store.createTask({ title: "平级", workspaceId: workspace.id });
  const reply = await tool(worker, "mailbox_send").run({ toTaskId: peer.id, text: "顺便说一下" });
  expect(JSON.parse((reply.content[0] as { text: string }).text)).toMatchObject({ note: expect.stringContaining("已留言，未启动") });
  expect(service.collab.mail({ taskId: peer.id })).toEqual([expect.objectContaining({ state: "unread" })]);
});

it("keeps long mail out of automatic and mailbox inputs and reopens it only for its actual reader", async () => {
  const text = "必须保留原版。\n" + "日志".repeat(3100) + "请核对尾部";
  const mail = service.collab.sendMail(worker.id, { kind: "task", taskId: manager.taskId }, text, "blocker");
  await vi.waitFor(() => expect(store.getMail(mail.id)).toMatchObject({ state: "forwarded", receivedBy: manager.id }));
  const notice = store.findItems(manager.id, "user").find(i => i.type === "user" && i.text.includes(mail.id));
  expect(notice).toMatchObject({ text: expect.stringContaining("必须保留原版"), messagePurpose: "notification" });
  expect(notice?.type === "user" && notice.text).toContain("请核对尾部");
  expect(notice?.type === "user" && notice.text).not.toContain(text);
  expect(service.orchestration.readReply(manager.id, mail.id, text.length - 5).text).toBe("请核对尾部");
  expect(() => service.orchestration.readReply(worker.id, mail.id)).toThrow("协作留言");
  const other = await service.tasks.addSession(worker.taskId!, { profileId: "test" });
  const addressed = service.collab.sendMail(manager.id, { kind: "task", taskId: worker.taskId }, text);
  expect(() => service.orchestration.readReply(worker.id, addressed.id)).toThrow("协作留言");
  const inbox = await tool(worker, "mailbox_read").run({});
  expect(inbox.content[0]?.text).toContain(addressed.id);
  expect(inbox.content[0]?.text).toContain("请核对尾部");
  expect(inbox.content[0]?.text).not.toContain("日志".repeat(301));
  expect(() => service.orchestration.readReply(other.id, addressed.id)).toThrow("协作留言");
  expect(service.orchestration.readReply(worker.id, addressed.id, 0, 3)).toEqual({ text: "必须保", length: text.length, nextOffset: 3 });
  service.collab.sendMail(null, { kind: "session", sessionId: worker.id }, text);
  expect((await tool(worker, "mailbox_read").run({})).content[0]?.text).toContain("请核对尾部");
  await idle(manager);
});

it("passes only a direct report reference to another managed task and checks both ends on every page", async () => {
  const child = store.createTask({ title: "复核", workspaceId: workspace.id, topicId: service.requireTask(manager.taskId!).topicId, managerTaskId: manager.taskId });
  const receiver = await service.tasks.addSession(child.id, { profileId: "test" });
  const source = store.appendItem({ id: "worker-reply", sessionId: worker.id, type: "agent", streaming: false,
    markdown: "证据".repeat(3500) + "末尾校验", createdAt: new Date().toISOString() });
  const relay = tool(manager, "task_message");
  const args = { taskId: child.id, text: "只读核对，禁止写入\n## 日志\n" + "消息材料".repeat(600), purpose: "inquiry", replyItemId: source.id };
  expect((await relay.run({ ...args, replyItemId: "unknown" })).isError).toBe(true);
  service.sessions.inbox.pause(receiver.id);
  const dispatched = await relay.run(args);
  expect(dispatched.isError, dispatched.content[0]?.text).not.toBe(true);
  await vi.waitFor(() => expect(service.sessions.inbox.held(receiver.id)).toHaveLength(1));
  const [item] = service.sessions.inbox.held(receiver.id);
  expect(item).toMatchObject({ text: expect.stringContaining("只读核对，禁止写入"), messagePurpose: "inquiry" });
  expect(item?.type === "user" && item.text).toContain(`task_read_reply({itemId:"${item!.id}",part:"reply"})`);
  expect(item?.type === "user" && item.text).not.toContain("末尾校验");
  expect(() => service.orchestration.readReply(receiver.id, item!.id, 0, 6000, true)).toThrow("尚未送达");
  await service.sessions.inbox.sendNow(receiver.id, item!.id);
  await idle(receiver);
  expect(service.orchestration.readReply(receiver.id, item!.id).text).toContain(args.text);
  const page = await tool(receiver, "task_read_reply").run({ itemId: item!.id, part: "reply", offset: 7000, limit: 2 });
  expect(JSON.parse(page.content[0]!.text)).toMatchObject({ text: "末尾", nextOffset: 7002 });
  expect(() => service.orchestration.readReply(worker.id, item!.id, 0, 6000, true)).toThrow("本会话");
  expect((await relay.run({ ...args, replyItemId: item!.id })).isError).toBe(true);
  store.updateTask(worker.taskId!, { managerTaskId: null });
  expect(() => service.orchestration.readReply(receiver.id, item!.id, 0, 6000, true)).toThrow("直属任务");
  await idle(manager);
}, 15_000);

it("the manager's own work 传话 to an accepted child does not tell the manager it restarted", async () => {
  accepted();
  expect((await tool(manager, "task_message").run({ taskId: worker.taskId, text: "[[slow]] 再补一处", purpose: "work" })).isError).not.toBe(true);
  await vi.waitFor(() => expect(service.orchestration.results(worker.taskId!).at(-1)?.state).toBe("returned"));
  expect(notices("-reopened")).toEqual([]);
  await service.sessions.interrupt(worker.id);
}, 15_000);

it("a child restarted by someone else still tells its manager", async () => {
  accepted();
  await service.sessions.sendMessage(worker.id, "[[slow]] 人直接让它再改");
  await vi.waitFor(() => expect(service.orchestration.results(worker.taskId!).at(-1)?.state).toBe("returned"));
  expect(notices("-reopened")).toHaveLength(1);
  await service.sessions.interrupt(worker.id);
}, 15_000);

it("a child's routine reply does not wake the manager again after a decision", async () => {
  const decision = service.collab.requestDecisionFromSession(worker.id, "按哪种方案做？", ["A", "B"]);
  // Asked in an earlier turn, as in the Free 主控's case: turn boundaries have whole-second precision.
  await new Promise((resolve) => setTimeout(resolve, 1100));
  await service.sessions.sendMessage(worker.id, "先做不依赖答案的部分");
  await idle(worker);
  expect(notices("-manager")).toEqual([]);
  service.collab.answerDecision(decision.id, "A");
  await vi.waitFor(() => expect(store.listItems(worker.id).some(row => row.type === "user" && row.answersDecisionId === decision.id && !row.delivery)).toBe(true));
  await idle(worker);
  expect(notices("-manager")).toEqual([]);
}, 15_000);

it("the pending view keeps only notices still on their way or failed", async () => {
  service.orchestration.submit(worker.id, "完成", "检查通过", { acceptanceChecks: [{ criterion: "完成", status: "verified", detail: "检查通过" }] });
  await vi.waitFor(() => expect(notices("-submit")).toEqual([expect.objectContaining({ state: "delivered" })]), { timeout: 4000 });
  service.sessions.inbox.pause(manager.id);
  service.collab.requestDecisionFromSession(worker.id, "按哪种方案做？", ["A", "B"]);
  await vi.waitFor(() => expect(service.orchestration.workflow(manager.taskId!, "pending").deliveryNotices).toEqual([expect.objectContaining({ state: "waiting" })]));
  expect(service.orchestration.workflow(manager.taskId!).deliveryNotices!.map((n) => n.state).sort()).toEqual(["delivered", "waiting"]);
}, 15_000);
