import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelProfile } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { expect, it, vi } from "vitest";
import { CodexRuntime } from "../../runtime/codex/codex-runtime.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { hash } from "./chat-policy.js";

it("pairs offline, checks the owner, replies to the original message and deduplicates Hub redelivery", async () => {
  const root = mkdtempSync(join(tmpdir(), "amo-gorilla-chat-"));
  const store = new Store(join(root, "studio.db"));
  const profiles: ModelProfile[] = [{ id: "mock", label: "Mock", runtime: "codex", provider: null, model: null }];
  const servers = new FakeServers(profiles);
  const runtime = new CodexRuntime({ store, servers, profiles });
  const credentials = new Map<string, string>([["gorilla-team-board", "existing-board-key"]]);
  const host = new HostService(store, runtime, profiles, { commonDir: join(root, "common"), credentials: {
    read: (id: string) => credentials.get(id) ?? null, write: (id: string, value: string) => { credentials.set(id, value); }, remove: (id: string) => { credentials.delete(id); },
  } });
  const model = vi.spyOn(runtime, "replyOnly").mockResolvedValue("可以收到消息。");
  const bot = host.bots.save({ name: "回复 Bot", profileId: "mock", purpose: "unshared purpose", memory: "private bot memory", enabled: true, workspaceId: null });
  const local = await host.bots.home(bot.id, false);
  store.appendItem({ id: "owner-visible-context", sessionId: local.id, type: "user", createdAt: local.createdAt, fromPerson: true, text: "仅限主人私聊使用的当前会话上下文" });
  const agent = { id: "ag_fixture", name: "AmoStudio", owner: { id: "owner" } };
  const makeEvent = (id: string, author: string, text: string, conversationId = "dm-1") => ({
    id, agent_id: agent.id, type: "message.created", conversation: { id: conversationId, kind: "dm" },
    message: { id: `message-${id}`, text, author: { id: author, kind: "human" } }, wake: { reason: "dm", hops: 0 },
  });
  const valid = makeEvent("owner-1", "owner", "在线吗");
  const events = [makeEvent("other", "other", "不得进模型"), valid, valid, makeEvent("owner-2", "owner", "第二个私聊", "dm-2")];
  const acknowledgements: string[] = [];
  const messages: Array<{ path: string; body: { text: string; reply_to: string } }> = [];
  const network = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    expect(url.origin).toBe("https://messages.dxx.cn");
    expect(url.pathname).toContain("/api/v1/agent-hub/agent/v1/");
    const path = url.pathname.split("/agent/v1")[1]!;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (path === "/pair") {
      expect(body).toEqual({ code: "DEMO-0202" });
      return Response.json({ agent, token: "fixture-chat-token" });
    }
    expect(new Headers(init?.headers).get("x-agent-token")).toBe("fixture-chat-token");
    if (path === "/me") return Response.json({ agent });
    if (path === "/events") return Response.json({ events: events.splice(0, 1) });
    if (path === "/events/extend") return Response.json({ ok: true });
    if (path === "/events/ack") {
      expect(body.done).toBe(true);
      acknowledgements.push(...body.ids);
      return Response.json({ ok: true });
    }
    messages.push({ path, body });
    return Response.json({ message_ids: ["hub-reply"] });
  });
  try {
    expect((await host.gorilla.pair("demo-0202")).state).toBe("setup");
    expect(network).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(host.gorilla.status())).not.toContain("fixture-chat-token");
    await host.gorilla.policy({ botId: bot.id, description: "测试答疑", capabilities: ["答疑"], audience: "owner", level: "answer", rules: "只回答公开信息" });
    expect(network).toHaveBeenCalledTimes(2);
    expect(host.gorilla.binding(local.id).ownerSession?.id).toBe(local.id);
    expect(host.gorilla.reception(true).state).toBe("connecting");
    await vi.waitFor(() => expect(host.gorilla.status().recent).toHaveLength(2));
    expect(acknowledgements).toEqual(["other", "owner-1"]);
    expect(messages.map((message) => [message.path, message.body.reply_to])).toEqual([
      ["/conversations/dm-1/messages", "message-owner-1"], ["/conversations/dm-2/messages", "message-owner-2"],
    ]);
    expect(model).toHaveBeenCalledTimes(2);
    expect(model.mock.calls[1]?.[0].text).not.toContain("在线吗");
    expect(model.mock.calls[0]?.[0].text).toContain("仅限主人私聊使用的当前会话上下文");
    expect(JSON.stringify(model.mock.calls)).not.toContain("private bot memory");
    expect(store.findItems(local.id, "notice").filter((entry) => entry.id.startsWith("gorilla-reply-"))).toHaveLength(2);
    host.gorilla.reception(false);
    expect(host.gorilla.status().state).toBe("paused");
    expect(credentials.get("gorilla-team-board")).toBe("existing-board-key");

    const project = store.addWorkspace({ name: "可改项目", path: join(root, "allowed") });
    const task = store.createTask({ title: "发布准备", workspaceId: project.id });
    const other = store.addWorkspace({ name: "未授权项目", path: join(root, "other") });
    const forbidden = store.createTask({ title: "发布准备", workspaceId: other.id });
    const legacy = { botId: bot.id, description: "测试答疑", capabilities: ["追加备注"], audience: "owner", level: "change", queryWorkspaceId: project.id, rules: "仅限授权项目", confirmChanges: true };
    store.setKv("gorilla.chat.config", JSON.stringify({ ...JSON.parse(store.getKv("gorilla.chat.config")!.value), policy: legacy }));
    store.setKv(`gorilla.chat.receipt:${hash(agent.id)}:${hash("legacy-request")}`, JSON.stringify({ id: "legacy-request", robotId: agent.id,
      policyKey: hash(JSON.stringify(legacy)), conversationId: "dm-legacy", messageId: "legacy-message", conversation: "私聊", question: "旧备注请求",
      reply: "", at: new Date().toISOString(), sent: false, action: { taskId: task.id, title: task.title, note: "旧备注", state: "pending" },
    }));
    expect(host.gorilla.status().requests).toMatchObject([{ id: "legacy-request", operation: "note-add", workspace: project.name }]);
    host.gorilla.decide("legacy-request", false);
    const note = makeEvent("note-1", "owner", "给任务「发布准备」加备注：测试已通过");
    events.push(note, note);
    host.gorilla.reception(true);
    await vi.waitFor(() => expect(host.gorilla.status().requests).toEqual([{ id: "note-1", conversation: "私聊", workspace: "可改项目", actor: "owner", operation: "note-add", target: "发布准备", change: "测试已通过" }]));
    expect(store.listTaskNotes(task.id)).toHaveLength(0);
    host.gorilla.decide("note-1", true);
    expect(() => host.gorilla.decide("note-1", true)).toThrow("请求已经处理");
    expect(store.listTaskNotes(task.id).map((item) => item.text)).toEqual(["猩球办公 · 私聊\n测试已通过"]);
    expect(store.listTaskNotes(forbidden.id)).toHaveLength(0);
    await vi.waitFor(() => expect(messages.some((message) => message.body.reply_to === "message-note-1" && message.body.text.includes("已给任务"))).toBe(true));
    expect(host.gorilla.status().policy?.projects).toEqual([{ workspaceId: project.id, read: ["task-read"], write: { "note-add": "confirm" } }]);

    const secondTask = store.createTask({ title: "第二项目状态不可读", workspaceId: other.id });
    const secondTopic = store.createTopic({ title: "可以查看的专题", workspaceIds: [other.id] });
    store.createTopic({ title: "跨项目专题不可读", workspaceIds: [project.id, other.id] });
    const grants = {
      botId: bot.id, description: "按项目授权", capabilities: ["查任务", "创建专题"], audience: "owner" as const, rules: "仅限授权项目",
      projects: [
        { workspaceId: project.id, read: ["task-read"], write: { "topic-create": "confirm", "task-move": "allow", "task-edit": "confirm", "task-create": "allow" } },
        { workspaceId: other.id, read: ["topic-read"], write: {} },
      ],
    };
    await host.gorilla.policy(grants);
    model.mockImplementation(async ({ instructions, text }) => {
      if (!instructions.startsWith("从一条原始请求")) return "查询演示。";
      if (text.includes("建专题") || text.includes("创建专题")) return JSON.stringify({ kind: "topic-create", title: text.includes("需撤销") ? "需撤销" : "交接专题",
        project: text.includes("可改项目") ? "可改项目" : null, ...(text.includes("准备验收") ? { description: "准备验收" } : {}) });
      if (text.includes("新建任务")) return JSON.stringify({ kind: "task-create", title: text.includes("群内任务") ? "群内任务" : "新任务", project: "可改项目" });
      if (text.includes("修改任务")) return JSON.stringify({ kind: "task-edit", title: "发布准备", field: "description", value: "最新说明", project: "可改项目" });
      return JSON.stringify({ kind: "task-move", title: "发布准备", column: "doing", project: text.includes("未授权项目") ? "未授权项目" : "可改项目" });
    });
    events.push(
      makeEvent("ambiguous", "owner", "帮我创建专题「交接专题」"),
      makeEvent("wrong-project", "owner", "把未授权项目的发布准备改成进行中"),
      makeEvent("move", "owner", "把可改项目的发布准备改成进行中"),
      makeEvent("create-task", "owner", "在可改项目新建任务「新任务」"),
      makeEvent("read-multi", "owner", "请查询可改项目与未授权项目各自有哪些任务和专题"),
      makeEvent("topic", "owner", "帮我在可改项目建专题「交接专题」，说明为「准备验收」"),
      makeEvent("edit", "owner", "在可改项目修改任务发布准备的说明为最新说明"),
      makeEvent("revoked-topic", "owner", "帮我在可改项目建专题「需撤销」"),
    );
    await vi.waitFor(() => expect(host.gorilla.status().requests).toHaveLength(3), { timeout: 3000 });
    expect(messages.find(({ body }) => body.reply_to === "message-ambiguous")?.body.text).toContain("请明确指定");
    expect(messages.find(({ body }) => body.reply_to === "message-wrong-project")?.body.text).toContain("当前权限不允许");
    expect(store.getTask(task.id)?.column).toBe("doing");
    expect(store.getTask(forbidden.id)?.column).toBe("todo");
    expect(store.listTasks().find((entry) => entry.title === "新任务")?.workspaceId).toBe(project.id);
    const readInput = model.mock.calls.map(([input]) => input).find(({ text }) => text.includes("请查询可改项目与未授权项目"));
    expect(readInput?.text).toContain(secondTopic.title);
    expect(readInput?.text).not.toContain(secondTask.title);
    expect(readInput?.text).not.toContain("跨项目专题不可读");
    expect(host.gorilla.status().requests.find((entry) => entry.id === "topic")).toMatchObject({ workspace: "可改项目", target: "交接专题", change: "说明：准备验收" });
    host.gorilla.decide("topic", true);
    expect(store.listTopics().find((topic) => topic.title === "交接专题")).toMatchObject({ workspaceIds: [project.id], description: "准备验收" });
    expect(() => host.gorilla.decide("topic", true)).toThrow("请求已经处理");

    const old = host.gorilla.status().policy!;
    const revoked = { ...grants, expectedPolicy: old, projects: [{ ...grants.projects[0], write: { "task-edit": "confirm" } }, grants.projects[1]] };
    await host.gorilla.policy(revoked);
    await expect(host.gorilla.policy({ ...grants, expectedPolicy: old })).rejects.toThrow("权限已在其他窗口修改");
    expect(host.gorilla.status().requests.map((request) => request.id)).toEqual(["edit"]);
    expect(() => host.gorilla.decide("revoked-topic", true)).toThrow("请求已经处理或权限已变更");
    host.gorilla.decide("edit", true);
    expect(store.getTask(task.id)?.description).toBe("最新说明");
    expect(store.listTopics().some((topic) => topic.title === "需撤销")).toBe(false);

    await host.gorilla.policy({ ...grants, audience: "everyone" });
    const mention = makeEvent("group-create", "coworker", "@AmoStudio 在可改项目新建任务「群内任务」", "work-group");
    events.push({ ...mention, conversation: { ...mention.conversation, kind: "group" }, wake: { reason: "mention", hops: 0 } });
    await vi.waitFor(() => expect(store.listTasks().find((entry) => entry.title === "群内任务")?.workspaceId).toBe(project.id));
    expect(store.findItems(local.id, "notice").some((item) => item.type === "notice" && item.message.includes("群内任务"))).toBe(false);
  } finally {
    host.gorilla.stop();
    network.mockRestore();
    await servers.close();
    store.close();
    await removeTempDir(root);
  }
});
