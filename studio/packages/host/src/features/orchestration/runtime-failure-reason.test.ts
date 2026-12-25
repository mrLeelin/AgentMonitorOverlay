import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as sdk from "@anthropic-ai/claude-agent-sdk";
import { MOCK_CLAUDE_MODEL, mockClaudeProvider, removeTempDir, startMockAnthropic, type ClaudeMockScript } from "@amo-studio/testkit";
import type { ModelProfile, Task } from "@amo-studio/protocol";
import { startHost, type RunningHost } from "../../host-process.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { StaticCredentialReader } from "../../runtime/credentials.js";
import { deepSeekClient } from "../../runtime/deepseek/api.js";
import * as transcripts from "../../runtime/claude/transcripts.js";
import { setTaskExecutionPermission } from "../../store/task-execution-permission.js";
import { bindLeadFixture } from "../botleads/lead.test-support.js";
import { roleCard } from "../guide/role.js";

vi.mock("@anthropic-ai/claude-agent-sdk", { spy: true });
vi.mock("../../runtime/claude/transcripts.js", { spy: true });

const profiles: ModelProfile[] = [
  { id: "claude-mock", label: "Claude mock", runtime: "claude", provider: "mock", model: MOCK_CLAUDE_MODEL, credentialId: "mock" },
  { id: "deepseek-mock", label: "DeepSeek mock", runtime: "deepseek", provider: null, model: "deepseek-flash" },
];
const key = "secret-mock-key";
let root: string;
let host: RunningHost;
let model: Awaited<ReturnType<typeof startMockAnthropic>>;
let script: ClaudeMockScript;

// The isolated SDK peer records the prompt after consuming real query input and replies with SDK stream/result events.
// DeepSeek uses the real HTTP client against the loopback server below.
function isolatedClaude(answer: (text: string, options: sdk.Options, context: string) => "success" | "failed" | "exit" | "eof" | "wait") {
  const mcp = vi.mocked(sdk.createSdkMcpServer);
  const catalog = () => mcp.mock.calls.at(-1)?.[0].tools?.map(({ name }) => ({ name })) ?? [];
  vi.mocked(sdk.query).mockImplementation(({ prompt, options = {} }) => {
    if (typeof prompt === "string") throw new Error("expected streaming SDK input");
    let stop!: () => void;
    const stopped = new Promise<void>((resolve) => { stop = resolve; });
    async function* events() {
      for await (const input of prompt as AsyncIterable<sdk.SDKUserMessage>) {
        const content = input.message.content;
        const texts = typeof content === "string" ? [content] : content.flatMap((block) => block.type === "text" ? [block.text] : []);
        const text = texts.find((part) => !part.startsWith("<system-reminder>")) ?? "";
        const context = texts.find((part) => part.startsWith("<system-reminder>")) ?? "";
        const outcome = answer(text, options, context);
        if (outcome === "exit") throw new Error(`child exited\n${key} exit trace`);
        if (outcome === "eof") return;
        if (outcome === "wait") await stopped;
        if (outcome === "success") yield { type: "stream_event", event: { type: "message_start" }, parent_tool_use_id: null, user_message_uuid: input.uuid };
        if (text === "/compact") yield { type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual", pre_tokens: 100, post_tokens: 10 } };
        yield outcome === "success"
          ? { type: "result", subtype: "success", is_error: false, result: "isolated model receipt" }
          : { type: "result", subtype: "error_during_execution", is_error: true, errors: [`isolated service diagnostic ${key} ${"reason ".repeat(1050)}TRACE-END`] };
      }
    }
    return Object.assign(events(), {
      setPermissionMode: async () => undefined,
      interrupt: async () => stop(),
      close: stop,
      mcpServerStatus: async () => [{ name: "amo", status: "connected", source: "sdk", tools: catalog() }],
    }) as unknown as sdk.Query;
  });
}

async function boot() {
  return startHost({
    dataDir: join(root, "data"), port: 0, profiles, servers: new FakeServers([]),
    credentials: new StaticCredentialReader({ mock: key, "deepseek-v4": key }),
    claudeProviders: { mock: mockClaudeProvider(model.baseUrl) },
    deepseekClient: (secret) => deepSeekClient(secret, model.baseUrl),
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-runtime-receipts-"));
  mkdirSync(join(root, "project"));
  writeFileSync(join(root, "project", "AGENTS.md"), "PROJECT-LOCAL-CONSTRAINT");
  script = (req) => ({ kind: "text", text: `receipt: ${req.lastUserText}` });
  model = await startMockAnthropic({ script: (req) => script(req) });
  host = await boot();
});

afterEach(async () => {
  await host?.shutdown();
  await model?.close();
  if (root) removeTempDir(root);
  vi.restoreAllMocks();
});

function fixtures() {
  const { store } = host.service;
  const workspace = store.addWorkspace({ path: join(root, "project"), name: "isolation" });
  const topicId = host.service.topics.createTopic({ title: "隔离管理专题" }).id;
  const top = store.createTask({ title: "总主控", workspaceId: workspace.id, topicId, lead: true });
  const child = (title: string, lead = false, managerTaskId = top.id) => store.createTask({ title, workspaceId: workspace.id, topicId, lead, managerTaskId });
  return { store, workspace, top, child };
}

function leadSession(task: Task) {
  return bindLeadFixture(host.service, host.service.store.createSession({
    taskId: task.id, topicId: null, parentId: null, kind: "main", runtime: "claude",
    profileId: "claude-mock", workspaceId: task.workspaceId, title: task.title, status: "idle",
    writer: "workbench", runtimeRef: randomUUID(),
  }));
}

it("sends the full managed lead card in Claude model input at launch, resume, fork and compaction", async () => {
  const { store, workspace, child } = fixtures();
  const lead = child("受管主控", true);
  for (let i = 0; i < 8; i++) child(`直属任务 ${i} ${"项目说明".repeat(30)}`, false, lead.id);
  store.updateTask(lead.id, { description: `长卡任务正文 ${"管理约束".repeat(200)}` });
  const session = leadSession(lead);
  const stamp = (id: string) => host.service.store.getKv(`role-stamp:${id}`)?.value;
  const idle = (id: string) => vi.waitFor(() => expect(host.service.store.getSession(id)?.status).toBe("idle"), { timeout: 45_000 });
  // A worker's reply can wake its lead between two requests. Check the actual user turn, even when its card is missing.
  const requestHasCard = (id: string, text: string) => {
    const card = roleCard(host.service, id);
    const receipt = receipts.find((item) => item.text === text);
    const system = receipt?.options.systemPrompt;
    expect(receipt?.context).toContain(card);
    expect(receipt?.context).toContain("【AMO 当前角色卡】");
    expect(system).toMatchObject({ type: "preset", preset: "claude_code", append: expect.stringContaining("PROJECT-LOCAL-CONSTRAINT") });
    // Managed work must receive a read-only catalog without the CLI's plan-writing instructions.
    expect(receipt?.options).toMatchObject({ permissionMode: "default", allowDangerouslySkipPermissions: false, strictMcpConfig: true,
      tools: expect.arrayContaining(["Read", "Glob", "Grep"]), allowedTools: expect.arrayContaining(["mcp__amo__amo_whoami"]) });
    for (const tool of ["Bash", "Write", "Edit", "Agent", "ExitPlanMode"]) expect(receipt?.options.tools).not.toContain(tool);
    return receipt!;
  };
  expect(stamp(session.id)).toBeUndefined();
  const receipts: Array<{ text: string; options: sdk.Options; context: string; beforeResponse?: string }> = [];
  isolatedClaude((text, options, context) => {
    receipts.push({ text, options, context, beforeResponse: stamp(session.id) });
    return "success";
  });
  await host.service.runtime.sendMessage(session.id, "long card opening");
  await idle(session.id);
  expect(roleCard(host.service, session.id).length).toBeGreaterThan(2500);
  const opening = requestHasCard(session.id, "long card opening");
  expect(opening.beforeResponse).toBeUndefined();
  expect(JSON.parse(stamp(session.id)!)).toMatchObject({ role: "lead", description: store.getTask(lead.id)?.description });
  expect(vi.mocked(sdk.createSdkMcpServer).mock.calls[0]?.[0]).toMatchObject({ alwaysLoad: true });

  const description = "恢复时读取这一版管理约束";
  store.updateTask(lead.id, { description });
  await host.shutdown();
  host = await boot();
  vi.mocked(transcripts.hasTranscript).mockReturnValue(true);
  await host.service.runtime.sendMessage(session.id, "long card resume");
  await idle(session.id);
  const resume = requestHasCard(session.id, "long card resume");
  expect(resume.options.resume).toBe(session.runtimeRef);
  expect(JSON.parse(stamp(session.id)!)).toMatchObject({ role: "lead", description });

  const worker = host.service.store.createTask({ title: "受管执行", description, workspaceId: workspace.id, topicId: lead.topicId, managerTaskId: lead.id });
  setTaskExecutionPermission(host.service.store, worker.id, "read-only");
  vi.mocked(transcripts.hasTranscript).mockReturnValue(false);
  const workerSession = await host.service.runtime.startSession({ taskId: worker.id, topicId: null, workspace, profileId: "claude-mock", text: "worker opening" });
  await idle(workerSession.id);
  const workerTools = vi.mocked(sdk.createSdkMcpServer).mock.lastCall?.[0].tools?.map(({ name }) => name);
  expect(workerTools).toEqual(expect.arrayContaining(["task_get", "task_submit_result"]));
  vi.mocked(transcripts.hasTranscript).mockReturnValue(true);
  vi.mocked(sdk.forkSession).mockResolvedValue({ sessionId: randomUUID() });
  const branch = await host.service.runtime.fork(workerSession.id);
  expect(stamp(branch.id)).toBeUndefined();
  await host.service.runtime.sendMessage(branch.id, "long card fork");
  await idle(branch.id);
  requestHasCard(branch.id, "long card fork");
  expect(JSON.parse(stamp(branch.id)!)).toMatchObject({ role: "fork", description });

  await host.service.runtime.runCommand!(branch.id, "compact", "");
  await idle(branch.id);
  expect(receipts).toContainEqual(expect.objectContaining({ text: "/compact", context: "" }));
  expect(host.service.store.listItems(branch.id)).toContainEqual(expect.objectContaining({ type: "compaction", state: "completed", trigger: "manual" }));
  await host.service.runtime.sendMessage(branch.id, "after compaction");
  await idle(branch.id);
  requestHasCard(branch.id, "after compaction");
}, 120_000);

it("acknowledges Claude composer and inbox cards only after a main-model response", async () => {
  const { store, child } = fixtures();
  const lead = child("受管主控", true);
  const session = leadSession(lead);
  const stamp = () => store.getKv(`role-stamp:${session.id}`)?.value;
  const done = (status: string) => vi.waitFor(() => expect(store.getSession(session.id)?.status).toBe(status));
  const seen: Array<{ context: string; stamp: string | undefined }> = [];
  isolatedClaude((text, _options, context) => {
    seen.push({ context, stamp: stamp() });
    if (text === "accepted retry") store.updateTask(lead.id, { column: "doing" });
    return text.includes("rejected") ? "failed" : "success";
  });

  await host.service.sessions.sendMessage(session.id, "rejected opening");
  await done("error");
  expect(seen[0]?.context).toContain("【AMO 当前角色卡】");
  expect(seen[0]?.stamp).toBeUndefined();
  expect(stamp()).toBeUndefined();
  store.updateTask(lead.id, { column: "todo" });
  await host.service.sessions.sendMessage(session.id, "accepted retry");
  await done("idle");
  const initial = stamp();
  expect(JSON.parse(initial!)).toMatchObject({ role: "lead" });
  expect(store.getTask(lead.id)?.column).toBe("doing");

  store.updateTask(lead.id, { description: "update delivered by the inbox" });
  await host.service.sessions.inbox.put(session.id, "rejected inbox");
  await done("error");
  expect(stamp()).toBe(initial);
  await host.service.sessions.inbox.put(session.id, "accepted retry from inbox");
  await done("idle");
  expect(seen.at(-1)).toMatchObject({ stamp: initial, context: expect.stringContaining("update delivered by the inbox") });
  expect(JSON.parse(stamp()!)).toMatchObject({ description: "update delivered by the inbox" });
});

it.each([
  { profileId: "claude-mock", status: 400, type: "invalid_request_error", prefix: "isolated service diagnostic" },
  { profileId: "deepseek-mock", status: 529, type: "overloaded_error", prefix: "DeepSeek 服务过载（HTTP 529）" },
])("reports $profileId failure to the manager with the redacted full cause", async ({ profileId, status, type, prefix }) => {
  const { store, workspace, top, child } = fixtures();
  const manager = leadSession(top);
  const send = vi.spyOn(host.service.sessions.inbox, "put").mockResolvedValue({ delivered: true, waiting: 0 });
  const worker = child("受管执行");
  setTaskExecutionPermission(store, worker.id, "read-only");
  const prompt = "isolated failing request";
  isolatedClaude(() => "failed");
  script = (req) => req.lastUserText.includes(prompt)
    ? { kind: "error", status, type, message: `isolated service diagnostic ${key} ${"reason ".repeat(1050)}TRACE-END` }
    : { kind: "text", text: "metadata" };
  const session = await host.service.runtime.startSession({ taskId: worker.id, topicId: null, workspace, profileId, text: prompt });
  await vi.waitFor(() => expect(store.getSession(session.id)?.status).toBe("error"), { timeout: 45_000 });
  const turn = store.findItems(session.id, "turn", {}, { newest: true, limit: 1 })[0]!;
  expect(turn).toMatchObject({ state: "failed", error: expect.stringContaining(prefix) });
  expect(store.getKv(`role-stamp:${session.id}`)).toBeUndefined();
  expect(JSON.stringify(turn)).not.toContain(key);
  await vi.waitFor(() => expect(send).toHaveBeenCalledWith(manager.id, expect.stringContaining(prefix), undefined, `i-${turn.id}-manager`, expect.objectContaining({ purpose: "notification" })));
  const first = host.service.orchestration.readReply(manager.id, turn.id);
  expect(first.text).toContain("[Key]");
  expect(first.text).not.toContain(key);
  expect(first.nextOffset).not.toBeNull();
  expect(host.service.orchestration.readReply(manager.id, turn.id, first.nextOffset!).text).toContain("TRACE-END");
  expect(host.service.orchestration.workflow(worker.id).results).toEqual([]);
  if (profileId === "deepseek-mock") expect(model.requests.filter((req) => req.lastUserText.includes(prompt))).toHaveLength(1);
}, 60_000);

it.each([
  { outcome: "exit", state: "failed", reason: "child exited\n[Key] exit trace" },
  { outcome: "eof", state: "failed", reason: "模型响应结束时未收到轮次结果" },
  { outcome: "wait", state: "interrupted", reason: "运行中断" },
] as const)("reports a Claude $outcome as $state", async ({ outcome, state, reason }) => {
  const { store, workspace, top, child } = fixtures();
  const manager = leadSession(top);
  const send = vi.spyOn(host.service.sessions.inbox, "put").mockResolvedValue({ delivered: true, waiting: 0 });
  const worker = child("受管执行");
  isolatedClaude(() => outcome);
  const session = await host.service.runtime.startSession({ taskId: worker.id, topicId: null, workspace, profileId: "claude-mock", text: "running turn" });
  if (outcome === "wait") await host.service.runtime.interrupt(session.id);
  await vi.waitFor(() => {
    const turn = store.findItems(session.id, "turn", {}, { newest: true, limit: 1 })[0]!;
    expect(turn).toMatchObject({ state });
    if (state === "interrupted") expect(turn).not.toHaveProperty("error");
    else expect(host.service.orchestration.readReply(manager.id, turn.id).text).toContain(reason);
    const notice = send.mock.calls.find((args) => args[0] === manager.id && args[3] === `i-${turn.id}-manager`)?.[1];
    expect(notice).toContain(state);
    expect(notice).toContain(reason.replaceAll("\n", "\\n"));
    expect(notice).not.toContain(key);
  });
});
