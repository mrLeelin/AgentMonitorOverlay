import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ModelProfile, Session } from "@amo-studio/protocol";
import { removeTempDir } from "@amo-studio/testkit";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { startHostServer, type HostServer } from "../../http/server.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";

const profiles: ModelProfile[] = [{ id: "mock", label: "模拟", runtime: "codex", provider: null, model: "mock" }];
const token = randomUUID();
const answer = { action: "answer", answers: [{ id: "q1", selected: ["夏天"] }] };
let dir: string, store: Store, servers: FakeServers, host: HostService, http: HostServer, workspaceId: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "amo-answer-dispatch-"));
  store = new Store(join(dir, "studio.db"));
  servers = new FakeServers(profiles);
  host = new HostService(store, new CodexRuntime({ store, servers, profiles }), profiles, { commonDir: join(dir, "common") });
  workspaceId = host.projects.addWorkspace({ path: dir, name: "原项目" }).id;
  http = await startHostServer({ service: host, token, allowedOrigins: [] });
});
afterEach(async () => {
  await http?.close();
  await host.stopWorkflows();
  await servers.close();
  store.close();
  await removeTempDir(dir);
});

async function post(sessionId: string, path: string, body: unknown = {}) {
  const response = await fetch(http.url + "/api/sessions/" + sessionId + "/" + path, {
    method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json", connection: "close" },
    body: JSON.stringify(body),
  });
  const data = await response.json() as { error?: { code: string; message: string } };
  return { status: response.status, code: data.error?.code, message: data.error?.message };
}

async function ask(session: Session) {
  await host.sessions.sendMessage(session.id, "[[ask-async]]");
  await vi.waitFor(() => {
    expect(store.getSession(session.id)?.status).toBe("awaiting-answer");
    expect(store.findItems(session.id, "turn").at(-1)).toMatchObject({ state: "completed" });
  });
  const q = store.findItems(session.id, "question")[0]!;
  return {
    question: () => store.getItem(q.id),
    answer: () => post(session.id, "questions/" + q.id + "/answer", answer),
    rows: () => store.findItems(session.id, "user", { "asyncAnswer.itemId": q.id }),
    sends: () => servers.fakes.get("mock")!.calls.filter(c => (c.method === "turn/start" || c.method === "turn/steer") && JSON.stringify(c.params).includes("夏天")),
  };
}

it("reports a local project permission refusal as unsent and retries the same row once after restoring the project", async () => {
  const other = join(dir, "other");
  mkdirSync(other);
  const destination = host.projects.addWorkspace({ path: other, name: "新项目" });
  const bot = host.bots.save({ name: "小禾", purpose: "复核", profileId: "mock", workspaceId, memory: "", enabled: true });
  const { taskId } = await host.bots.work.start(bot.id, { workspaceId, title: "配色复核", text: "核对首页", operationId: randomUUID() });
  await vi.waitFor(() => expect(store.listSessions({ taskId })[0]?.status).toBe("idle"));
  const s = store.listSessions({ taskId })[0]!;
  const prompt = await ask(s);
  await host.tasks.patchTask(taskId, { workspaceId: destination.id });
  const refusal = await prompt.answer();
  expect(refusal).toMatchObject({ status: 409, code: "conflict", message: expect.stringMatching(/权限.*未发送.*重新发送原消息/) });
  expect(prompt.sends()).toHaveLength(0);
  expect(prompt.question()).toMatchObject({ state: "pending" });
  const [row] = prompt.rows();
  expect(row).toMatchObject({ delivery: "unsent" });
  expect(row).not.toHaveProperty("asyncAnswer.clientId");
  const again = await prompt.answer();
  expect(again).toMatchObject({ status: 409, code: "conflict", message: expect.stringMatching(/未发送.*重新发送原消息/) });
  expect(again.message).not.toContain("未确认");
  expect(prompt.rows()).toHaveLength(1);
  await host.tasks.patchTask(taskId, { workspaceId });
  expect(await post(s.id, "items/" + row!.id + "/resend")).toMatchObject({ status: 200 });
  await vi.waitFor(() => expect(prompt.question()).toMatchObject({ state: "answered" }));
  expect(prompt.rows()).toMatchObject([{ id: row!.id, seq: row!.seq, asyncAnswer: { clientId: expect.any(String) }, raw: { itemId: expect.any(String) } }]);
  expect(prompt.sends()).toHaveLength(1);
}, 15000);

it("distinguishes a real RPC timeout from a conflicting retry and an expired send-now over HTTP", async () => {
  const task = store.createTask({ title: "消息回执", workspaceId, column: "doing" });
  const s = await host.tasks.addSession(task.id, { profileId: "mock" });
  const prompt = await ask(s);
  const client = (await servers.ensure("mock")).client;
  const timeout = client.defaultTimeoutMs;
  client.defaultTimeoutMs = 150;
  client.pauseOutput(true);
  try {
    expect(await prompt.answer()).toMatchObject({ status: 502, code: "runtime_error", message: expect.stringContaining("timed out") });
    expect(prompt.rows()).toMatchObject([{ delivery: "unsent", asyncAnswer: { clientId: expect.any(String) } }]);
    expect(await prompt.answer()).toMatchObject({ status: 409, message: expect.stringContaining("未确认送达") });
    expect(await post(s.id, "items/" + prompt.rows()[0]!.id + "/resend")).toMatchObject({
      status: 409, code: "conflict", message: expect.stringContaining("未重复发送"),
    });
  } finally {
    client.defaultTimeoutMs = timeout;
    client.pauseOutput(false);
  }
  await vi.waitFor(() => expect(prompt.question()).toMatchObject({ state: "answered" }));
  const expired = store.appendItem({ id: randomUUID(), sessionId: s.id, createdAt: new Date().toISOString(), type: "user", text: "过期", delivery: "expired" });
  expect(await post(s.id, "items/" + expired.id + "/send-now")).toMatchObject({ status: 409, code: "conflict" });
  expect(await post(s.id, "items/" + expired.id + "/resend")).toMatchObject({ status: 409 });
  expect(prompt.sends()).toHaveLength(1);
  expect(prompt.rows()).toHaveLength(1);
}, 15000);
