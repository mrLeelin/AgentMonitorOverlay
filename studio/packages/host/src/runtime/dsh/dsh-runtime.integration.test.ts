import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CredentialStatus, DshStatus, ModelProfile, ProfileChoices, Session, SessionItem, StateSnapshot, Task, Workspace } from "@amo-studio/protocol";
import { fakeAcpAgent, removeTempDir, startMockAnthropic, TINY_PNG_BASE64 } from "@amo-studio/testkit";
import { startHost, type RunningHost } from "../../host-process.js";
import { bindLeadFixture, startLeadFixture } from "../../features/botleads/lead.test-support.js";
import { amoToolsFor } from "../../mcp/tools.js";
import { registerPlaneSharedUnity } from "../../store/plane-bot.js";
import { SHARED_WORKTREE_INSTRUCTIONS } from "../../features/checkout/registry.js";
import { AcpConnection } from "../acp/connection.js";
import { missingWorkGuidance, subagentGuidance } from "../../core/plan-guidance.js";
import { FakeServers } from "../codex/fake-servers.test-support.js";
import { StaticCredentialReader } from "../credentials.js";
import type { FolderAccess } from "./folder-access.js";

// DSH sessions (stage 17) through a whole Host, with the scripted ACP agent standing in for `dsh --profile acp`.

const fetch = (url: string, init: RequestInit = {}) => globalThis.fetch(url, { ...init, headers: { connection: "close", ...(init.headers as Record<string, string> | undefined) } });

const PROFILES: ModelProfile[] = [
  { id: "p-ds", label: "DS", runtime: "codex", provider: "amo-ds", model: "ds-model" },
  { id: "dsh-deepseek", label: "DeepSeek", runtime: "dsh", provider: "deepseek-official", model: null, credentialId: "deepseek-v4" },
];

let root: string;
let dataDir: string;
const running: RunningHost[] = [];

async function boot(extra: Partial<Parameters<typeof startHost>[0]> = {}): Promise<RunningHost> {
  const servers = new FakeServers(PROFILES.filter((p) => p.runtime === "codex"));
  const host = await startHost({
    dataDir,
    port: 0,
    profiles: PROFILES,
    servers: Object.assign(servers, { stopAll: () => servers.close() }),
    credentials: new StaticCredentialReader({ "deepseek-v4": "sk-test" }),
    dshAgent: fakeAcpAgent(),
    ...extra,
  });
  running.push(host);
  return host;
}

async function call<T>(host: RunningHost, method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${host.info.url}${path}`, {
    method,
    headers: { authorization: `Bearer ${host.token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = (await res.json()) as T;
  if (res.status !== 200) throw new Error(`${method} ${path} -> ${res.status} ${JSON.stringify(data)}`);
  return data;
}

async function until<T>(fn: () => Promise<T> | T, ok: (v: T) => boolean, ms = 15_000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() - t0 > ms) throw new Error(`timed out; last: ${JSON.stringify(v).slice(0, 800)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const items = (host: RunningHost, id: string) => call<SessionItem[]>(host, "GET", `/api/sessions/${id}/items`);
const status = async (host: RunningHost, id: string) => (await call<StateSnapshot>(host, "GET", "/api/state")).sessions.find((s) => s.id === id)?.status;
// Every chat gets the shared-worktree note at launch (237e47b, 2026-12-08). DSH has no system prompt, so the note leads
// each prompt and the fake agent echoes it; the tests below compare what the person wrote.
const LAUNCH_NOTE = `${SHARED_WORKTREE_INSTRUCTIONS}\n\n${missingWorkGuidance("dsh", "smart", undefined, subagentGuidance("proactive"))}\n\n`;
const rawReplies = (list: SessionItem[]) => list.filter((i) => i.type === "agent").map((i) => (i.type === "agent" ? i.markdown : ""));
const replies = (list: SessionItem[]) => rawReplies(list).map((reply) => reply.replace(`MOCK-DSH: ${LAUNCH_NOTE}`, "MOCK-DSH: "));
const idle = (host: RunningHost, id: string) => until(() => status(host, id), (s) => s === "idle");
const userRow = (list: SessionItem[], text: string) => list.find((i): i is Extract<SessionItem, { type: "user" }> => i.type === "user" && i.text === text);

async function start(host: RunningHost, text: string, permission?: "workspace-write"): Promise<Session> {
  const ws = await call<Workspace>(host, "POST", "/api/workspaces", { path: join(root, "ws") });
  // The native DSH sandbox is distinct from the task-wide approval setting, which falls back to read-only.
  const { session } = await call<{ task: Task; session: Session }>(host, "POST", "/api/tasks", { title: "DSH 任务", workspaceId: ws.id, firstSession: { profileId: "dsh-deepseek", text, options: { permission } } });
  return session;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "amo-studio-test-dsh-"));
  dataDir = join(root, "data");
  mkdirSync(join(root, "ws"));
});

/** The person's own DSH home (where the desktop app keeps its sign-in); some tests point it at their own. */
const DSH_HOME = process.env.DSH_HOME;

afterEach(async () => {
  vi.restoreAllMocks();
  for (const h of running.splice(0)) await h.shutdown();
  if (DSH_HOME === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = DSH_HOME;
  removeTempDir(root);
});

describe("DSH runtime", () => {
  it("dispatches DeepSeek Flash in a shared Unity execution tree and resumes there after restart", async () => {
    const host = await boot();
    const { service } = host, { store } = service;
    const ws = store.addWorkspace({ name: "共享执行树测试", path: join(root, "ws") });
    const git = (...args: string[]) => execFileSync("git", ["-C", ws.path, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { encoding: "utf8", windowsHide: true }).trim();
    git("init", "-q");
    writeFileSync(join(ws.path, "marker.txt"), "approved checkout");
    git("add", "marker.txt");
    git("commit", "-qm", "fixture");
    const base = git("rev-parse", "HEAD"), at = new Date().toISOString();
    const rootTask = store.createTask({ title: "Unity 派工", workspaceId: ws.id, lead: true });
    const lead = bindLeadFixture(service, store.createSession({ taskId: rootTask.id, topicId: null, parentId: null,
      kind: "main", runtime: "codex", profileId: "p-ds", workspaceId: ws.id, title: "主控", status: "idle", writer: "workbench", runtimeRef: null }));
    store.db.prepare(`INSERT INTO plane_bot_jobs
      (id, request_id, source, viewer_id, item_id, bot_id, workspace_id, prompt, item_data, root_task_id, approved_plan_hash, approved_at)
      VALUES ('dsh-job', 'dsh-request', 'fixture', 'fixture', 'fixture', 'fixture', ?, '', '{}', ?, 'dsh-plan', ?)`)
      .run(ws.id, rootTask.id, at);
    store.db.prepare(`INSERT INTO plane_bot_approvals
      (job_id, plan_hash, operation_id, plan, base_commit, workspace_id, project_path, target, approved_at)
      VALUES ('dsh-job', 'dsh-plan', 'approve-dsh', '{}', ?, ?, ?, '{}', ?)`)
      .run(base, ws.id, ws.path, at);
    registerPlaneSharedUnity(store, rootTask.id);
    service.config.updateSettings({ routingConfig: {
      behaviors: [{ id: "code", key: "code", name: "常规开发", description: "处理明确的小改动" }],
      groups: [{ id: "saving", name: "省额度", lanes: [
        { id: "daily", profileId: "dsh-deepseek", model: "deepseek-official/deepseek-flash", effort: "off", behaviorIds: ["code"] },
        { id: "heavy", profileId: "p-ds", model: "fake-model", effort: "high", behaviorIds: [], isFallback: true },
      ] }],
      defaultGroupId: "saving",
    } });

    const catalog = amoToolsFor(service, { sessionId: lead.id }).find((tool) => tool.name === "task_plan_models")!;
    const listed = await catalog.run({ profile: "dsh-deepseek" });
    expect(listed.isError).toBeUndefined();
    const proposal = await service.taskPlans.propose(lead.id, { summary: "常规开发使用 DeepSeek Flash", tasks: [
      { route: "code", permission: "workspace-write", title: "常规开发", firstMessage: "[[env]]", execution: { kind: "worktree", baseCommit: base, sparsePaths: ["marker.txt"] } },
    ] });
    const taskId = proposal.created![0]!.taskId;
    const getWorker = () => store.listSessions({ taskId })[0];
    const worker = (await until(getWorker, (s) => !!s))!;
    const cwd = service.taskPlans.worktrees.view(taskId).worktree?.cwd;
    expect(cwd).toBeTruthy();
    expect(cwd).not.toBe(ws.path);
    expect(worker).toMatchObject({ runtime: "dsh", profileId: "dsh-deepseek", cwd,
      options: { model: "deepseek-official/deepseek-flash", effort: "off" } });
    const expectedReply = 'ENV permission=workspace-write key=yes home=yes model=["deepseek-official","deepseek-flash"] effort=off';
    await until(() => items(host, worker.id), (list) => replies(list).includes(expectedReply));
    await expect(service.tasks.startSession({ taskId, topicId: null }, ws, { profileId: "dsh-deepseek" }, ws.path)).rejects.toThrow("请使用任务已分配的独立工作树");
    writeFileSync(join(ws.path, "marker.txt"), "original project");

    await host.shutdown();
    running.splice(running.indexOf(host), 1);
    const again = await boot();
    expect(again.service.store.getSession(worker.id)).toMatchObject({ cwd, runtime: "dsh" });
    await call(again, "POST", `/api/sessions/${worker.id}/messages`, { text: "续跑 [[env]]" });
    await until(() => items(again, worker.id), (list) => replies(list).filter((reply) => reply === expectedReply).length === 2);
    await call(again, "POST", `/api/sessions/${worker.id}/messages`, { text: "[[worktree-marker]]" });
    await until(() => items(again, worker.id), (list) => replies(list).includes("approved checkout / approved checkout"));
  }, 20_000);

  it("delivers the Bot lead's role card with its first work input without a role lookup", async () => {
    const { service } = await boot();
    const ws = service.store.addWorkspace({ name: "派工项目", path: join(root, "ws") });
    const lead = service.bots.save({ name: "DSH 主控 Bot", purpose: "拆分任务", memory: "", workspaceId: ws.id, profileId: "dsh-deepseek", enabled: true });
    const middle = service.bots.save({ name: "可用中控 Bot", purpose: "整理迁移工作", memory: "", workspaceId: ws.id, profileId: "p-ds", enabled: true });
    const received = vi.fn<(sessionId: string, text: string) => void>();
    service.runtime.on("message-delivered", received);
    const receipt = service.botLeads.appoint({ operationId: "dsh-lead-opening", source: { kind: "manual" }, intent: "create", botId: lead.id,
      workspaceId: ws.id, title: "迁移资源", topic: { topicTitle: "迁移资源和验收" }, description: "核对范围\n保留尾部验收要求", firstMessage: "按已知范围派工" });
    const term = await until(() => service.botLeads.currentTerm(receipt.taskId), (term) => !!term?.sessionId);
    const opening = await until(() => received.mock.calls.find(([id]) => id === term!.sessionId)?.[1], (text) => !!text);
    expect(opening).toContain("\n> 核对范围\n> 保留尾部验收要求\n");
    expect(opening).toContain("本机模型渠道：DS、DeepSeek");
    expect(opening).toContain("task_lead_bots");
    expect(opening).not.toContain(middle.id);
    const roster = amoToolsFor(service, { sessionId: term!.sessionId! }).find(tool => tool.name === "task_lead_bots")!;
    expect(JSON.parse((await roster.run({})).content[0]!.text)).toContainEqual({ id: middle.id, name: middle.name, purpose: middle.purpose });
    expect(opening).toContain("搜索要调用的工具名");
  });

  it("fails writable DSH inquiries closed with a retryable inbox reason and preserves accepted work", async () => {
    const host = await boot();
    const s = await start(host, "历史可写会话");
    await idle(host, s.id);
    const store = host.service.store;
    const top = store.createTask({ title: "主控", workspaceId: s.workspaceId, lead: true });
    const lead = await startLeadFixture(host.service, top, "p-ds");
    host.service.tasks.updateTask(s.taskId!, { managerTaskId: top.id, topicId: store.getTask(top.id)!.topicId });
    const result = host.service.orchestration.submit(s.id, "完成", "验证通过", { acceptanceChecks: [{ criterion: "完成", status: "verified", detail: "验证通过" }] });
    host.service.orchestration.review(lead.id, result.id, true, "通过");
    await host.service.sessions.inbox.put(s.id, "只读询问", lead.id, "i-dsh-inquiry", { purpose: "inquiry" });
    const row = store.getItem("i-dsh-inquiry");
    expect(row).toMatchObject({ delivery: "unsent", deliveryReason: expect.stringContaining("无法保证本轮只读询问") });
    expect(store.getTask(s.taskId!)?.column).toBe("done");
    expect(host.service.orchestration.results(s.taskId!).at(-1)?.state).toBe("accepted");
    await expect(host.service.sessions.resend(s.id, "i-dsh-inquiry")).rejects.toThrow(/无法保证本轮只读询问/);
    // Selecting stricter options is not proof of the sandbox saved by DSH.
    await expect(host.service.sessions.updateSessionOptions(s.id, { permission: "read-only" })).rejects.toThrow(/无法可靠收紧/);
    await expect(host.service.sessions.resend(s.id, "i-dsh-inquiry")).rejects.toThrow(/无法保证本轮只读询问/);
  });

  it("answers inquiries in a DSH session proven read-only at creation", async () => {
    const host = await boot();
    const ws = await call<Workspace>(host, "POST", "/api/workspaces", { path: join(root, "ws") });
    const { session: s } = await call<{ session: Session }>(host, "POST", "/api/tasks", { title: "只读执行", workspaceId: ws.id, firstSession: { profileId: "dsh-deepseek", options: { permission: "read-only" } } });
    await host.service.sessions.inbox.put(s.id, "[[ask: New-Item forbidden.txt]]", undefined, "i-dsh-read-inquiry", { purpose: "inquiry" });
    await idle(host, s.id);
    await until(() => items(host, s.id), (list) => replies(list).some((r) => r === "REJECTED New-Item forbidden.txt"));
    expect(host.service.store.listItems(s.id).find((i) => i.type === "turn")).toHaveProperty("messagePurpose", "inquiry");
  });

  it("reports transport delivery for the context after sending an ACP prompt", async () => {
    const host = await boot();
    const received = vi.fn();
    host.service.runtime.on("message-delivered", received);
    const s = await start(host, "");
    const top = host.service.store.createTask({ title: "主控", workspaceId: s.workspaceId, lead: true });
    const lead = await startLeadFixture(host.service, top, "p-ds");
    host.service.tasks.updateTask(s.taskId!, { managerTaskId: top.id, topicId: host.service.store.getTask(top.id)!.topicId });
    const draft = host.service.sharedContext.save(lead.id, { rootTaskId: top.id, baseRevision: 0, title: "共同需求", body: "共同需求正文", changeNote: "初版", sources: [{ kind: "user_requirement", source: "用户" }] });
    host.service.sharedContext.publishVersion(lead.id, draft.id, draft.revision);
    const [binding] = host.service.sharedContext.apply(lead.id, { contextId: draft.id, version: 1, taskIds: [s.taskId!] });
    const reference = `[AMO_SHARED_CONTEXT:${binding!.id}]`;
    const delivered = () => received.mock.calls.filter(([id, body]) => id === s.id && body.includes(reference));
    await until(delivered, (calls) => calls.length > 0);
    await idle(host, s.id);
    expect(delivered()).toHaveLength(1);
    const [, body] = delivered()[0]!;
    expect(body).toContain(JSON.stringify({ contextId: draft.id, version: 1 }));
    expect(body).toContain("context_get");
    expect(rawReplies(await items(host, s.id))).toContain(`MOCK-DSH: ${body}`);
  });

  it("rechecks queued DSH inquiry intent at the actual prompt after send-now interrupts writable work", async () => {
    const host = await boot();
    const s = await start(host, "[[slow]] 工作尚未结束");
    await until(() => status(host, s.id), (value) => value === "running");
    await host.service.sessions.inbox.put(s.id, "排队的单独询问", undefined, "i-dsh-queued-inquiry", { purpose: "inquiry" });
    await expect(host.service.sessions.inbox.sendNow(s.id, "i-dsh-queued-inquiry")).rejects.toThrow(/无法保证本轮只读询问/);
    await until(() => host.service.store.getItem("i-dsh-queued-inquiry"), (row) => row?.type === "user" && row.delivery === "unsent");
    expect(host.service.store.getItem("i-dsh-queued-inquiry")).toMatchObject({ deliveryReason: expect.stringContaining("无法保证本轮只读询问") });
    expect(replies(await items(host, s.id)).some((text) => text.includes("排队的单独询问"))).toBe(false);
  });

  it.each([["work", "inquiry"], ["inquiry", "work"]] as const)("keeps queued DSH %s/%s in independent batches and delivers valid work despite inquiry refusal", async (first, second) => {
    const host = await boot();
    const s = await start(host, "[[slow]] 先等一下");
    await until(() => status(host, s.id), (value) => value === "running");
    await host.service.sessions.inbox.put(s.id, "排队工作", undefined, "i-dsh-mixed-work", { purpose: "work" });
    await host.service.sessions.inbox.put(s.id, "排队询问", undefined, "i-dsh-mixed-inquiry", { purpose: "inquiry" });
    await Promise.allSettled([host.service.sessions.inbox.sendNow(s.id, `i-dsh-mixed-${first}`), host.service.sessions.inbox.sendNow(s.id, `i-dsh-mixed-${second}`)]);
    await until(() => items(host, s.id), (list) => replies(list).some((text) => text.includes("排队工作")) && list.some((row) => row.id === "i-dsh-mixed-inquiry" && row.type === "user" && row.delivery === "unsent"));
    expect(replies(await items(host, s.id)).some((text) => text.includes("排队询问"))).toBe(false);
    const turns = (await items(host, s.id)).filter((item) => item.type === "turn");
    expect(turns.at(-1)).toHaveProperty("messagePurpose", "work");
  });

  it("delivers queued DSH notifications independently when a writable session refuses a neighboring inquiry", async () => {
    const host = await boot();
    const s = await start(host, "[[slow]] 工作尚未结束");
    await until(() => status(host, s.id), (value) => value === "running");
    await host.service.sessions.inbox.put(s.id, "合法自动通知", undefined, "i-dsh-valid-notification", { purpose: "notification" });
    await host.service.sessions.inbox.put(s.id, "拒绝独立询问", undefined, "i-dsh-invalid-inquiry", { purpose: "inquiry" });
    await host.service.sessions.inbox.sendNow(s.id, "i-dsh-valid-notification");
    await until(() => items(host, s.id), (list) => replies(list).some((text) => text.includes("合法自动通知")) && list.some((row) => row.id === "i-dsh-invalid-inquiry" && row.type === "user" && row.delivery === "unsent"));
    expect(replies(await items(host, s.id)).some((text) => text.includes("拒绝独立询问"))).toBe(false);
  });

  it("starts the first read-only DSH thread after a channel change, and keeps it read-only on resume", async () => {
    const host = await boot();
    const ws = await call<Workspace>(host, "POST", "/api/workspaces", { path: join(root, "ws") });
    await call(host, "PUT", "/api/execution-policy", { expected: { ownerBased: true, defaultMode: "full", projects: [] }, value: { ownerBased: true, defaultMode: "read-only", projects: [] } });
    const { session: s } = await call<{ session: Session }>(host, "POST", "/api/tasks", { title: "切换渠道", workspaceId: ws.id, firstSession: { profileId: "p-ds", text: "原会话" } });
    await idle(host, s.id);
    const target = await host.service.sessions.switchProfile(s.id, { profileId: "dsh-deepseek" });
    expect(target.runtimeRef).toBeNull();
    expect(target.options).toMatchObject({ permission: "read-only", executionMode: "read-only" });
    await host.service.sessions.sendMessage(s.id, "[[env]]", [], [], { fromPerson: true, desktopInput: true, purpose: "inquiry" });
    await idle(host, s.id);
    const started = host.service.store.getSession(s.id)!;
    expect(started.runtimeRef).toBeTruthy();
    expect(host.service.store.getKv("dsh-lead-readonly:" + s.id)?.value).toBe(started.runtimeRef);
    expect(host.service.store.getKv("dsh-session-readonly:" + s.id)?.value).toBe(started.runtimeRef);
    expect(replies(await items(host, s.id)).at(-1)).toMatch(/^ENV permission=read-only /);
    await host.shutdown();
    running.splice(running.indexOf(host), 1);
    const again = await boot();
    await call(again, "POST", "/api/sessions/" + s.id + "/messages", { text: "[[ask: example]]" });
    await idle(again, s.id);
    expect(replies(await items(again, s.id)).at(-1)).toBe("REJECTED example");
  }, 30_000);

  it("keeps a lead read-only, denies escalation and cannot unlock it through session options", async () => {
    const host = await boot();
    const ws = await call<Workspace>(host, "POST", "/api/workspaces", { path: join(root, "ws") });
    // 2026-11-28: a 主控 starts with its Bot term, whose DSH session is read-only from creation.
    const top = host.service.store.createTask({ title: "只读主控", workspaceId: ws.id, lead: true });
    const s = await startLeadFixture(host.service, top, "dsh-deepseek", "[[env]]");
    await idle(host, s.id);
    expect(s.options.permission).toBe("read-only");
    expect(replies(await items(host, s.id))[0]).toMatch(/^ENV permission=read-only /);
    // Session options of an appointed 主控 do not change at all: the term's read-only permission stays.
    await expect(call<Session>(host, "PATCH", `/api/sessions/${s.id}/options`, { permission: "full-access" })).rejects.toThrow(/主控只负责管理与验收，保留只读权限/);
    expect(host.service.store.getSession(s.id)?.options.permission).toBe("read-only");
    await call(host, "POST", `/api/sessions/${s.id}/messages`, { text: "[[ask: New-Item forbidden.txt]]" });
    await until(() => items(host, s.id), (l) => replies(l).length === 2);
    expect(replies(await items(host, s.id))[1]).toBe("REJECTED New-Item forbidden.txt");
    expect((await items(host, s.id)).some((i) => i.type === "approval" && i.state === "pending")).toBe(false);
    await idle(host, s.id);
    // A Host restart must preserve the proof that this DSH runtimeRef was created under the restriction.
    await host.shutdown();
    running.splice(running.indexOf(host), 1);
    const again = await boot();
    await call(again, "POST", `/api/sessions/${s.id}/messages`, { text: "[[env]]" });
    await until(() => items(again, s.id), (l) => replies(l).length === 3);
    expect(replies(await items(again, s.id))[2]).toMatch(/^ENV permission=read-only /);
  });

  // 2026-11-28: the bare 主控 mark asks for a Bot (plans/bot-topic-leads.md), running or idle; waiting for the turn
  // moved into the appointment's handoff (the test below).
  it("asks for a Bot instead of marking a DSH task 主控 and refuses continuing an old writable DSH session as lead", async () => {
    const host = await boot();
    const s = await start(host, "[[ask: New-Item old.txt]]", "workspace-write");
    await until(() => status(host, s.id), (v) => v === "awaiting-approval");
    await expect(call(host, "PATCH", `/api/tasks/${s.taskId}`, { lead: true })).rejects.toThrow(/主控需要任命机器人/);
    expect(host.service.store.getTask(s.taskId!)?.lead).toBeFalsy();
    const approval = (await items(host, s.id)).find((i) => i.type === "approval");
    await call(host, "POST", `/api/approvals/${approval?.type === "approval" ? approval.approvalId : ""}`, { sessionId: s.id, decision: "decline" });
    await idle(host, s.id);
    await expect(call(host, "PATCH", `/api/tasks/${s.taskId}`, { lead: true })).rejects.toThrow(/主控需要任命机器人/);
    expect(host.service.store.getTask(s.taskId!)?.lead).toBeFalsy();
    // Existing data from before this restriction must also fail closed, even when the role was changed out of band.
    host.service.store.updateTask(s.taskId!, { lead: true });
    await expect(call(host, "POST", `/api/sessions/${s.id}/messages`, { text: "不能继续旧权限" })).rejects.toThrow(/主控需要任命机器人/);
    await expect(host.service.sessions.startPeer(s.id, { text: "绕过主控", permission: "write" })).rejects.toThrow(/主控的本地文件只读/);
  });

  it("hands an idle DSH task to a Bot lead only after its background command ends", async () => {
    const host = await boot();
    const s = await start(host, "你好");
    await idle(host, s.id);
    const now = new Date().toISOString();
    host.service.store.appendItem({ id: "bg-item", createdAt: now, sessionId: s.id, type: "background", taskId: "bg-write", command: "long-running write", state: "running", startedAt: now });
    await expect(call(host, "PATCH", `/api/tasks/${s.taskId}`, { lead: true })).rejects.toThrow(/主控需要任命机器人/);
    const bot = host.service.bots.save({ name: "带队", purpose: "带队", memory: "", workspaceId: s.workspaceId, profileId: "p-ds", enabled: true });
    const receipt = host.service.botLeads.appoint({ operationId: "dsh-background-upgrade", botId: bot.id, taskId: s.taskId!, expectedTerm: null, summary: "接手 DSH 任务", topicTitle: "DSH 任务 · 带队", intent: "upgrade", source: { kind: "manual" } });
    expect(receipt).toMatchObject({ action: "upgrade", state: { kind: "pending-upgrade", blockers: expect.arrayContaining([{ kind: "background-command", sessionId: s.id }]) } });
    await host.service.botLeads.flush();
    expect(host.service.store.getTask(s.taskId!)?.lead).toBeFalsy();
    expect(host.service.store.getSession(s.id)?.writer).toBe("workbench");
  });

  it("shows a subagent DSH starts itself as a child session filled from its log, while it runs (2026-11-06)", async () => {
    const host = await boot();
    const s = await start(host, "[[subagent: 1500]]");
    const sessions = async () => (await call<StateSnapshot>(host, "GET", "/api/state")).sessions;
    const child = await until(async () => (await sessions()).find((x) => x.parentId === s.id), (c) => !!c);
    expect(child).toMatchObject({ kind: "sub", runtime: "dsh", title: "数文件" });
    // While it runs: its command shows in its own session, before the parent's turn is over.
    const running = await until(() => items(host, child!.id), (l) => l.some((i) => i.type === "tool" && i.input === "Get-ChildItem src"));
    expect(await status(host, s.id)).toBe("running");
    expect((await sessions()).find((x) => x.id === child!.id)?.status).toBe("running");
    expect(running.find((i) => i.type === "user")).toMatchObject({ text: "数一数 src 下的文件" });
    await idle(host, s.id);
    const done = await until(() => items(host, child!.id), (l) => l.some((i) => i.type === "turn" && i.state === "completed"));
    expect((await sessions()).find((x) => x.id === child!.id)).toMatchObject({ status: "completed", runtimeRef: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect(done.map((i) => i.type)).toEqual(["user", "turn", "reasoning", "tool", "agent"]);
    expect(done.find((i) => i.type === "tool")).toMatchObject({ kind: "list", status: "completed", detail: "a.ts\nb.ts" });
    expect(replies(done)).toEqual(["共 2 个文件"]);
    expect(done.find((i) => i.type === "turn")).toMatchObject({ usage: { input: 100, output: 50 } });
    // The parent: a ▸ row (no tool row), what the agent sent back, and its own reply.
    const parent = await items(host, s.id);
    expect(parent.filter((i) => i.type === "tool")).toEqual([]);
    expect(parent.find((i) => i.type === "subagent")).toMatchObject({ childSessionId: child!.id, summary: "数文件", usage: { input: 100, output: 50 } });
    expect(parent.find((i) => i.type === "notice")).toMatchObject({ message: "子 agent「数文件」发回了消息：共 2 个文件" });
    expect(replies(parent).at(-1)).toMatch(/^SUB DONE /);
    // It takes no messages of its own.
    await expect(call(host, "POST", `/api/sessions/${child!.id}/messages`, { text: "你好" })).rejects.toThrow(/409.*子 agent 不能单独接收消息/);
  });

  it("fills in the tokens and speed of turns that ended without them, from DSH's log, without touching others (2026-10-27)", async () => {
    const host = await boot();
    const s = await start(host, "你好");
    await until(() => items(host, s.id), (l) => l.some((i) => i.type === "turn" && !!i.decode));
    // As every DSH turn was before 10-27: ended, no tokens, no speed.
    const store = host.service.store;
    const turn = store.findItems(s.id, "turn")[0]!;
    if (turn.type !== "turn") throw new Error("not a turn");
    const { decode: _decode, ...bare } = turn;
    store.replaceItem({ ...bare, usage: { ...turn.usage!, input: 0, cachedInput: 0, output: 0 } });
    const dsh = host.service.options.dsh!;
    expect(await dsh.backfillStats(0)).toBe(1);
    expect(store.findItems(s.id, "turn")[0]).toMatchObject({ decode: { ms: 2000, tokens: 400 }, usage: { input: 1300, cachedInput: 1000, output: 400 } });
    // Nothing left to fill: the log is not read again.
    expect(await dsh.backfillStats(0)).toBe(0);
  });

  it("delivers recent experience on each DSH prompt without replaying the launch note", async () => {
    const host = await boot();
    host.service.runtime.setBotContextResolver!(async (_session, ids) => ["固定职责", "【近期经历】" + ids.join(",")]);
    const s = await start(host, "第一条");
    await idle(host, s.id);
    await call(host, "POST", `/api/sessions/${s.id}/messages`, { text: "第二条" });
    const list = await until(() => items(host, s.id), rows => rawReplies(rows).length === 2);
    const [first, second] = rawReplies(list);
    expect(first).toContain("固定职责");
    expect(second).toContain("【近期经历】" + userRow(list, "第二条")!.id);
    expect(second).not.toContain("固定职责");
    expect(second).not.toContain(LAUNCH_NOTE);
  });

  it("sends the launch note on the first prompt, then again only after DSH's context shrank (2026-12-10)", async () => {
    const host = await boot();
    const s = await start(host, "第一条 [[context: 4321]]");
    await idle(host, s.id);
    const send = async (text: string) => {
      await call(host, "POST", `/api/sessions/${s.id}/messages`, { text });
      await until(() => items(host, s.id), (l) => rawReplies(l).some((reply) => reply.endsWith(text)));
      await idle(host, s.id);
    };
    await send("第二条 [[context: 10]]");
    await send("第三条");
    expect(rawReplies(await items(host, s.id))).toEqual([
      `MOCK-DSH: ${LAUNCH_NOTE}第一条 [[context: 4321]]`,
      "MOCK-DSH: 第二条 [[context: 10]]", // Unchanged: DSH still holds the note from the first prompt.
      `MOCK-DSH: ${LAUNCH_NOTE}第三条`, // 4321 → 10: DSH compacted, so the note goes again.
    ]);
    host.service.config.updateSettings({ subagentLimit: 7 });
    await send("更新助手上限");
    const updated = rawReplies(await items(host, s.id)).at(-1)!;
    expect(updated).toContain("每条请求最多安排 7 个，每个主会话同时最多运行 7 个");
    expect(updated).not.toContain("最多安排 4 个");
    host.service.config.updateSettings({ subagentMode: "manual" });
    await send("仅本会话处理");
    const changed = rawReplies(await items(host, s.id)).at(-1)!;
    expect(changed.match(/仅按要求开启/g)).toHaveLength(1);
    expect(changed).not.toContain("automatic: true");
  });

  it("runs a turn: thought, reply, context use; the process gets its own home, the key and the permission mode", async () => {
    const host = await boot();
    const s = await start(host, "你好 [[context: 4321]]", "workspace-write");
    expect(s.runtime).toBe("dsh");
    await idle(host, s.id);
    const list = await items(host, s.id);
    expect(list.map((i) => i.type)).toEqual(["user", "turn", "reasoning", "agent"]);
    expect(rawReplies(list)).toEqual([`MOCK-DSH: ${LAUNCH_NOTE}你好 [[context: 4321]]`]);
    expect(rawReplies(list)[0]).toContain("可用 todo_write 列出执行清单");
    expect(userRow(list, "你好 [[context: 4321]]")).toBeDefined(); // The note goes to the model only, not into the chat.
    expect(list.find((i) => i.type === "turn")).toMatchObject({ state: "completed", usage: { context: 4321, contextWindow: 1_000_000 } });
    // Tokens and speed from DSH's own log (ACP has only the context size): 400 output tokens over 2 s.
    await until(() => items(host, s.id), (l) => l.some((i) => i.type === "turn" && !!i.decode));
    expect((await items(host, s.id)).find((i) => i.type === "turn")).toMatchObject({ decode: { ms: 2000, tokens: 400 }, usage: { input: 1300, cachedInput: 1000, output: 400, context: 4321 } });

    await call(host, "POST", `/api/sessions/${s.id}/messages`, { text: "[[env]]" });
    await until(() => items(host, s.id), (l) => replies(l).length === 2);
    expect(replies(await items(host, s.id))[1]).toMatch(/^ENV permission=workspace-write key=yes home=yes /);
  });

  it("asks before a command leaves the sandbox; allowed it runs, declined it does not", async () => {
    const host = await boot();
    const s = await start(host, "[[ask: New-Item a.txt]]", "workspace-write");
    await until(() => status(host, s.id), (v) => v === "awaiting-approval");
    let approval = (await items(host, s.id)).find((i) => i.type === "approval");
    expect(approval).toMatchObject({ kind: "command", summary: "New-Item a.txt", state: "pending" });
    expect(approval?.type === "approval" && approval.detail).toContain("the person asked for it");
    await call(host, "POST", `/api/approvals/${approval?.type === "approval" ? approval.approvalId : ""}`, { sessionId: s.id, decision: "accept" });
    await idle(host, s.id);
    expect(replies(await items(host, s.id))).toEqual(["DONE New-Item a.txt"]);

    await call(host, "POST", `/api/sessions/${s.id}/messages`, { text: "[[ask: Remove-Item a.txt]]" });
    await until(() => status(host, s.id), (v) => v === "awaiting-approval");
    approval = (await items(host, s.id)).filter((i) => i.type === "approval").at(-1);
    await call(host, "POST", `/api/approvals/${approval?.type === "approval" ? approval.approvalId : ""}`, { sessionId: s.id, decision: "decline" });
    await idle(host, s.id);
    const list = await items(host, s.id);
    expect(replies(list).at(-1)).toBe("REJECTED Remove-Item a.txt");
    expect(list.filter((i) => i.type === "approval").map((i) => (i.type === "approval" ? i.state : ""))).toEqual(["accepted", "declined"]);
  });

  it("makes what a DSH goal does by itself after the prompt turns of their own: running meanwhile, one per round, each ended after its reply (问题 #13)", async () => {
    const host = await boot({ dshAutoQuietMs: 400 });
    const s = await start(host, "做到底 [[goal: 2]]");
    await until(() => items(host, s.id), (l) => replies(l).includes("ROUND 1 DONE"));
    expect(await status(host, s.id)).toBe("running");
    await until(() => items(host, s.id), (l) => replies(l).includes("ROUND 2 DONE"));
    await idle(host, s.id);
    const list = await items(host, s.id);
    const turns = list.filter((i) => i.type === "turn");
    expect(turns.map((t) => (t.type === "turn" ? t.state : ""))).toEqual(["completed", "completed", "completed"]);
    // Every row has its turn; each round's reply is the last row of its own.
    expect(list.filter((i) => i.type !== "user" && i.type !== "turn").every((i) => !!i.raw?.turnId)).toBe(true);
    const repliesOf = (t: SessionItem) => replies(list.filter((i) => t.type === "turn" && i.raw?.turnId === t.turnId));
    expect(turns.map(repliesOf)).toEqual([["MOCK-DSH: 做到底 [[goal: 2]]"], ["ROUND 1 DONE"], ["ROUND 2 DONE"]]);
  });

  it("停止 stops a DSH goal going on by itself; a message sent meanwhile ends that turn and starts the person's (问题 #13)", async () => {
    const host = await boot({ dshAutoQuietMs: 400 });
    const s = await start(host, "做 [[goal: 1 slow]]");
    await until(() => items(host, s.id), (l) => l.some((i) => i.type === "tool"));
    expect(await status(host, s.id)).toBe("running");
    await call(host, "POST", `/api/sessions/${s.id}/interrupt`);
    await idle(host, s.id);
    let list = await items(host, s.id);
    expect(list.filter((i) => i.type === "turn").map((t) => (t.type === "turn" ? t.state : ""))).toEqual(["completed", "interrupted"]);
    // DSH's last update while stopping (the call aborted) stays in the stopped turn.
    expect(list.find((i) => i.type === "tool")).toMatchObject({ status: "failed" });

    await call(host, "POST", `/api/sessions/${s.id}/messages`, { text: "再来 [[goal: 1 slow]]" });
    await until(() => items(host, s.id), (l) => l.filter((i) => i.type === "tool").length === 2 && l.filter((i) => i.type === "turn").length === 4);
    expect((await call<{ mode: string }>(host, "POST", `/api/sessions/${s.id}/messages`, { text: "先停一下" })).mode).toBe("start");
    await until(() => items(host, s.id), (l) => replies(l).includes("MOCK-DSH: 先停一下"));
    await idle(host, s.id);
    list = await items(host, s.id);
    expect(list.filter((i) => i.type === "turn").map((t) => (t.type === "turn" ? t.state : ""))).toEqual(["completed", "interrupted", "completed", "completed", "completed"]);
  });

  it("queues a message sent while a turn runs (waiting); 停止 ends the turn and the message goes on as the next (2026-11-04)", async () => {
    const host = await boot();
    const s = await start(host, "[[slow]]", "workspace-write");
    await until(() => items(host, s.id), (l) => l.some((i) => i.type === "tool"));
    const sent = await call<{ mode: string }>(host, "POST", `/api/sessions/${s.id}/messages`, { text: "还有一件事" });
    expect(sent.mode).toBe("queue");
    expect(userRow(await items(host, s.id), "还有一件事")).toMatchObject({ delivery: "waiting" });
    await call(host, "POST", `/api/sessions/${s.id}/interrupt`);
    await until(() => items(host, s.id), (l) => replies(l).includes("MOCK-DSH: 还有一件事"));
    await idle(host, s.id);
    const list = await items(host, s.id);
    expect(list.filter((i) => i.type === "turn").map((t) => (t.type === "turn" ? t.state : ""))).toEqual(["interrupted", "completed"]);
    expect(list.find((i) => i.type === "tool")).toMatchObject({ status: "failed" });
    expect(userRow(list, "还有一件事")?.delivery).toBeUndefined();

    // A queued message is sent once the turn ends.
    await call(host, "POST", `/api/sessions/${s.id}/messages`, { text: "[[ask: x]]" });
    await until(() => status(host, s.id), (v) => v === "awaiting-approval");
    expect((await call<{ mode: string }>(host, "POST", `/api/sessions/${s.id}/messages`, { text: "接着说" })).mode).toBe("queue");
    const approval = (await items(host, s.id)).filter((i) => i.type === "approval").at(-1);
    await call(host, "POST", `/api/approvals/${approval?.type === "approval" ? approval.approvalId : ""}`, { sessionId: s.id, decision: "accept" });
    await until(() => items(host, s.id), (l) => replies(l).includes("MOCK-DSH: 接着说"));
    await idle(host, s.id);
  });

  it("gives the AMO MCP with the role card in its instructions, and without the writes the person approves first", async () => {
    const host = await boot();
    const s = await start(host, "[[mcp: amo_whoami]]");
    await idle(host, s.id);
    const reply = replies(await items(host, s.id))[0]!;
    expect(reply).toContain("MCP RESULT");
    expect(reply).toContain("DSH 任务");
    expect(reply).toMatch(/INSTRUCTIONS [\s\S]*DSH 任务/);
    await call(host, "POST", `/api/sessions/${s.id}/messages`, { text: "[[mcp: canvas_place]]" });
    await until(() => items(host, s.id), (l) => replies(l).length === 2);
    expect(replies(await items(host, s.id))[1]).toContain("NO TOOL canvas_place");
  });

  it("gives the session's other MCP servers (Studio's and the person's), and a change from its next message", async () => {
    // The person's Claude Code config, in a dir of the test's own (the Host never reads the real ~/.claude.json here).
    const claudeDir = join(root, "claude-local");
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(join(claudeDir, ".claude.json"), JSON.stringify({ mcpServers: { figma: { type: "http", url: "https://mcp.figma.com/mcp" }, "amo-relay": { command: "node" } } }));
    const host = await boot({ localClaudeHome: claudeDir });
    await call(host, "POST", "/api/mcp/servers", { name: "img", spec: { command: "npx", args: ["img-mcp"], env: { KEY: "k" } } });
    const s = await start(host, "[[mcp-list]]");
    await idle(host, s.id);
    expect(replies(await items(host, s.id))[0]).toBe("MCP-LIST amo:http,figma:http,img:stdio");
    const changed = await call<{ apply: string; entries: Array<{ name: string; on: boolean }> }>(host, "PUT", `/api/sessions/${s.id}/mcp`, { choices: { figma: false, "amo-relay": true } });
    expect(changed.apply).toBe("next-message");
    expect(Object.fromEntries(changed.entries.map((e) => [e.name, e.on]))).toMatchObject({ figma: false, "amo-relay": true, img: true });
    await call(host, "POST", `/api/sessions/${s.id}/messages`, { text: "[[mcp-list]]" });
    await until(() => items(host, s.id), (l) => replies(l).length === 2);
    expect(replies(await items(host, s.id))[1]).toBe("MCP-LIST amo:http,amo-relay:stdio,img:stdio");
  });

  it("isolates an unavailable optional MCP and reports its original name without error details", async () => {
    const claudeDir = join(root, "claude-local");
    mkdirSync(claudeDir);
    writeFileSync(join(claudeDir, ".claude.json"), JSON.stringify({ mcpServers: { "figma.relay": { type: "http", url: "https://fake-acp.invalid/mcp-failure" } } }));
    const host = await boot({ localClaudeHome: claudeDir });
    const ws = await call<Workspace>(host, "POST", "/api/workspaces", { path: join(root, "ws") });
    const { task } = await call<{ task: Task }>(host, "POST", "/api/tasks", { title: "MCP failure", workspaceId: ws.id });
    const newSession = () => call<Session>(host, "POST", `/api/tasks/${task.id}/sessions`, { profileId: "dsh-deepseek", text: "hello" });
    const s = await newSession();
    await idle(host, s.id);
    const log = JSON.stringify(await items(host, s.id));
    expect(log).toContain("figma.relay");
    expect(log).toContain("设置 → MCP");
    expect(log).not.toContain("secret-test-do-not-display");
  });

  it.each(["amo", "unrecognized"] as const)("rejects ACP startup with %s without sending a prompt", async (failure) => {
    const host = await boot();
    const url = "https://fake-acp.invalid/mcp-failure";
    const original = AcpConnection.prototype.request;
    const request = vi.spyOn(AcpConnection.prototype, "request").mockImplementation(function (this: AcpConnection, method, params, timeout) {
      if (method === "session/new") {
        const open = params as { cwd: string; mcpServers: Array<{ name: string; url: string }> };
        const server = failure === "amo" ? { ...open.mcpServers[0], url } : { name: "invalid-command", command: "relative" };
        params = { ...open, mcpServers: [server] };
      }
      return original.call(this, method, params, timeout);
    });
    try {
      const expected = { amo: "MCP「amo」", unrecognized: "Invalid params" };
      await expect(start(host, "never sent")).rejects.toThrow(expected[failure]);
      expect(request.mock.calls.filter(([m]) => m === "session/new")).toHaveLength(1);
      expect(request.mock.calls.filter(([m]) => m === "session/prompt")).toHaveLength(0);
    } finally {
      request.mockRestore();
    }
  });

  it("rejects managed work when the AMO catalog lacks task_submit_result", async () => {
    const host = await boot();
    const s = await start(host, "");
    const { store } = host.service;
    const top = store.createTask({ title: "主控", workspaceId: s.workspaceId, lead: true });
    host.service.tasks.updateTask(s.taskId!, { managerTaskId: top.id, topicId: store.getTask(top.id)!.topicId });
    const realFetch = globalThis.fetch;
    const catalog = vi.spyOn(globalThis, "fetch").mockImplementation((url, init) =>
      String(url).endsWith("/mcp") && JSON.parse(String(init?.body)).method === "tools/list"
        ? Promise.resolve(Response.json({ result: { tools: [{ name: "task_get" }] } }))
        : realFetch(url, init),
    );
    const request = vi.spyOn(AcpConnection.prototype, "request");
    try {
      await expect(call(host, "POST", `/api/sessions/${s.id}/messages`, { text: "work" })).rejects.toThrow(/交付工具检查未通过.*task_submit_result/);
      expect(request.mock.calls.filter(([m]) => m === "session/prompt")).toHaveLength(0);
    } finally {
      catalog.mockRestore();
      request.mockRestore();
    }
  });

  it("reports an unavailable MCP by name on the next launch after settings change", async () => {
    const claudeDir = join(root, "claude-local");
    mkdirSync(claudeDir);
    const host = await boot({ localClaudeHome: claudeDir });
    const s = await start(host, "hello");
    await idle(host, s.id);
    const refreshed = vi.spyOn(host.service.runtime, "refreshMcp");
    await call(host, "POST", "/api/mcp/servers", { name: "missing-mcp", spec: { command: "amo-test-missing-mcp-command", env: { PATH: "" } } });
    // MCP settings apply after the API reply; finish that refresh before sending or closing the test's Host.
    await until(() => refreshed.mock.results.length, (n) => n > 0);
    await Promise.all(refreshed.mock.results.map((r) => r.value));
    refreshed.mockRestore();
    await call(host, "POST", `/api/sessions/${s.id}/messages`, { text: "hello again" });
    await idle(host, s.id);
    expect(JSON.stringify(await items(host, s.id))).toContain("已跳过：missing-mcp");
  });

  it("resumes the DSH session after a Host restart; model, effort and permission go to DSH", async () => {
    let host = await boot();
    const s = await start(host, "第一句");
    await idle(host, s.id);
    await call(host, "PATCH", `/api/sessions/${s.id}/options`, { model: "deepseek-official/deepseek-v4-pro", effort: "max", permission: "full-access" });
    await running.pop()!.shutdown();

    host = await boot();
    await call(host, "POST", `/api/sessions/${s.id}/messages`, { text: "[[env]]" });
    await until(() => items(host, s.id), (l) => replies(l).length === 2);
    expect(replies(await items(host, s.id))[1]).toBe('ENV permission=danger-full-access key=yes home=yes model=["deepseek-official","deepseek-v4-pro"] effort=max');
    await idle(host, s.id);
  });

  it("offers DSH's models and efforts and its permission settings; refuses fork and the terminal; 检查 works", async () => {
    const host = await boot();
    const checked = await call<DshStatus>(host, "POST", "/api/dsh/check");
    expect(checked.check).toMatchObject({ ok: true, message: "可用 · ACP 1 · 3 个型号" });
    const choices = await call<ProfileChoices>(host, "GET", "/api/profiles/dsh-deepseek/choices");
    expect(choices.models.map((m) => m.label)).toEqual(["deepseek-v4-flash", "DeepSeek-V4.1-Flash", "DeepSeek-V4-Pro"]);
    expect(choices.models[0]).toMatchObject({ isDefault: true, efforts: ["off", "low", "high", "max"], defaultEffort: "high" });
    expect(choices.permissions.map((p) => p.id)).toEqual(["workspace-write", "read-only", "full-access"]);
    expect(choices.defaultPermission).toBe("workspace-write");

    const s = await start(host, "hi");
    await idle(host, s.id);
    await expect(call(host, "POST", `/api/sessions/${s.id}/fork`, {})).rejects.toThrow(/不能分支/);
    await expect(call(host, "POST", `/api/sessions/${s.id}/terminal`, { launch: false })).rejects.toThrow(/不能在终端打开/);
  });

  it("uses Flash for an API-key DSH text model, then sends images natively after switching to Flash", async () => {
    const original = globalThis.fetch;
    const vision = vi.fn(async () => Response.json({ content: [{ type: "text", text: "小图测试" }] }));
    vi.spyOn(globalThis, "fetch").mockImplementation((url, init) => String(url).startsWith("https://api.deepseek.com/") ? vision() : original(url, init));
    const host = await boot();
    const upload = async () => {
      const res = await fetch(`${host.info.url}/api/attachments?name=shot.png&type=image/png`, { method: "POST", headers: { authorization: `Bearer ${host.token}`, "content-type": "image/png" }, body: Buffer.from(TINY_PNG_BASE64, "base64") });
      return ((await res.json()) as { id: string }).id;
    };
    // The default model here is text-only. Its key works with Flash on the same endpoint.
    const s = await start(host, "hi");
    await idle(host, s.id);
    await call(host, "POST", `/api/sessions/${s.id}/messages`, { text: "辅助看图", attachments: [await upload()] });
    await idle(host, s.id);
    expect(replies(await items(host, s.id)).at(-1)).toContain("小图测试");
    expect(vision).toHaveBeenCalledTimes(1);

    // Switched to V4.1-Flash: the process starts again on it, DSH offers images, the picture goes with the text.
    await call(host, "PATCH", `/api/sessions/${s.id}/options`, { model: "deepseek-official/deepseek-flash" });
    await call(host, "POST", `/api/sessions/${s.id}/messages`, { text: "看图", attachments: [await upload()] });
    await until(() => items(host, s.id), (l) => replies(l).some((r) => r.includes("看图 [1 张图 image/png]")));
    const shown = (await items(host, s.id)).filter((i) => i.type === "user").at(-1);
    expect(shown?.type === "user" && shown.images?.length).toBe(1);

    // A new session on V4.1-Flash takes images from its first message on.
    const { session: f } = await call<{ task: Task; session: Session }>(host, "POST", "/api/tasks", {
      title: "看图任务",
      workspaceId: s.workspaceId,
      firstSession: { profileId: "dsh-deepseek", text: "第一句带图", options: { model: "deepseek-official/deepseek-flash" }, attachments: [await upload()] },
    });
    await until(() => items(host, f.id), (l) => replies(l).some((r) => r.includes("第一句带图 [1 张图 image/png]")));
    expect(vision).toHaveBeenCalledTimes(1);
  });

  it("discovers image aliases on first use, queues after a model change, and lets Pro inspect an attachment again over MCP", async () => {
    const original = globalThis.fetch;
    const list = vi.fn(async () => Response.json({ data: [{ id: "aliased", input_modalities: ["image", "text"] }, { id: "relay/deepseek-flash" }] }));
    const messages = vi.fn(async (_body: Record<string, unknown>) => Response.json({ content: [{ type: "text", text: "顶部有红色按钮" }] }));
    vi.spyOn(globalThis, "fetch").mockImplementation((url, init) => {
      if (!String(url).startsWith("https://relay.example/")) return original(url, init);
      expect(new Headers(init?.headers).get("x-api-key")).toBe("sk-relay");
      expect(init?.redirect).toBe("error");
      if (String(url).endsWith("/v1/models")) return list();
      expect(String(url)).toBe("https://relay.example/anthropic/v1/messages");
      return messages(JSON.parse(String(init?.body)));
    });
    const host = await boot();
    const ws = await call<Workspace>(host, "POST", "/api/workspaces", { path: join(root, "ws") });
    const channel = await call<{ id: string }>(host, "POST", "/api/channels", { kind: "dsh", label: "中转", baseUrl: "https://relay.example/anthropic", key: "sk-relay", models: ["relay/deepseek-v4-pro", "aliased", "relay/deepseek-flash"] });
    const { session } = await call<{ session: Session }>(host, "POST", "/api/tasks", { title: "识图", workspaceId: ws.id, firstSession: { profileId: channel.id, options: { model: "deepseek-official/aliased" }, text: "普通消息" } });
    const id = session.id, path = `/api/sessions/${id}`;
    const send = (text: string, attachments: string[] = []) => call(host, "POST", path + "/messages", { text, attachments });
    const image = () => host.service.attachments.save(Buffer.from(TINY_PNG_BASE64, "base64"), { mime: "image/png" }).id;
    await idle(host, id);
    expect(list).not.toHaveBeenCalled();
    expect(messages).not.toHaveBeenCalled();
    await send("直接看图", [image()]);
    await idle(host, id);
    expect(replies(await items(host, id)).at(-1)).toContain("直接看图 [1 张图 image/png]");
    expect(messages).not.toHaveBeenCalled();
    await send("[[slow]]");
    await until(() => items(host, id), (rows) => rows.some((row) => row.type === "tool" && row.status === "running"));
    await send("对比按钮", [image(), image()]);
    await call(host, "PATCH", path + "/options", { model: "deepseek-official/relay/deepseek-v4-pro" });
    await call(host, "POST", path + "/interrupt");
    const rows = await until(() => items(host, id), (rows) => replies(rows).some((r) => r.includes("顶部有红色按钮")));
    await idle(host, id);
    const row = userRow(rows, "对比按钮")!;
    expect(row.images).toHaveLength(2);
    expect(row.delivery).toBeUndefined();
    expect(replies(rows).at(-1)).toContain(`${row.id}#2`);
    expect(replies(rows).at(-1)).not.toContain("张图 image/png");
    expect(messages).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ model: "relay/deepseek-flash", messages: [{ role: "user", content: [expect.objectContaining({ type: "image" }), expect.objectContaining({ type: "image" }), { type: "text", text: "对比按钮" }] }] }));
    await send(`[[mcp: view_image {"images":["${row.id}#2"],"question":"第二张按钮在哪"}]]`);
    await idle(host, id);
    expect(replies(await items(host, id)).at(-1)).toMatch(/MCP RESULT .*顶部有红色按钮/s);
    expect(messages).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(messages.mock.calls[1])).toContain("第二张按钮在哪");
    expect(JSON.stringify(messages.mock.calls[1])).not.toContain("对比按钮");
    expect(list).toHaveBeenCalledTimes(1);
  });

  it.runIf(process.env.AMO_TEST_DSH_VISION === "1")("uses installed DSH with a loopback Messages relay and a disposable key", async () => {
    let requested = false;
    const relay = await startMockAnthropic({ port: 47987, script: (req) => {
      const tool = req.tools.find((name) => name.endsWith("view_image"));
      if (!requested && tool && req.stream && req.body.model === "relay/deepseek-v4-pro") {
        requested = true;
        return { kind: "tool_use", name: tool, input: { images: ["screenshot.png"], question: "看一下本地截图" } };
      }
      return { kind: "text", text: req.stream ? "模拟主模型回复" : req.lastUserText.includes("本地截图") ? "真实工具返回" : "模拟视觉观察" };
    } });
    try {
      const host = await boot({ dshAgent: undefined, dshFolderAccess: null, claudeConfigFile: join(root, "empty.json"), localClaudeHome: join(root, "claude"), codexEnv: { CODEX_HOME: join(root, "codex") }, dshEnv: { ...process.env, AMO_STUDIO_DSH_DESKTOP: process.env.AMO_TEST_DSH_DIR, DEEPSEEK_API_KEY: "test-only", DEEPSEEK_BASE_URL: relay.baseUrl } });
      host.service.store.setKv("mcp:global", JSON.stringify({ loadLocal: false }));
      writeFileSync(join(root, "ws", "screenshot.png"), Buffer.from(TINY_PNG_BASE64, "base64"));
      const ws = await call<Workspace>(host, "POST", "/api/workspaces", { path: join(root, "ws") });
      const channel = await call<{ id: string }>(host, "POST", "/api/channels", { kind: "dsh", label: "本地模拟渠道", baseUrl: relay.baseUrl, key: "test-only", models: ["relay/deepseek-v4-pro", "relay/deepseek-flash"] });
      const image = host.service.attachments.save(Buffer.from(TINY_PNG_BASE64, "base64"), { mime: "image/png" }).id;
      const { session } = await call<{ session: Session }>(host, "POST", "/api/tasks", { title: "本地验证", workspaceId: ws.id, firstSession: { profileId: channel.id, options: { model: "deepseek-official/relay/deepseek-flash", permission: "read-only" }, text: "看图", attachments: [image] } });
      await until(() => status(host, session.id), (s) => s === "idle" || s === "error", 30_000);
      expect(relay.requests.some((req) => req.stream && req.images === 1 && req.body.model === "relay/deepseek-flash")).toBe(true);
      expect(relay.requests.some((req) => req.tools.some((name) => name.endsWith("view_image")))).toBe(true);
      await call(host, "PATCH", `/api/sessions/${session.id}/options`, { model: "deepseek-official/relay/deepseek-v4-pro" });
      await call(host, "POST", `/api/sessions/${session.id}/messages`, { text: "辅助看图", attachments: [image] });
      await until(() => status(host, session.id), (s) => s === "idle" || s === "error", 30_000);
      expect(relay.requests.some((req) => !req.stream && req.images === 1 && req.body.model === "relay/deepseek-flash")).toBe(true);
      expect(relay.requests.some((req) => req.stream && req.body.model === "relay/deepseek-v4-pro" && JSON.stringify(req.body.messages).includes("模拟视觉观察") && !JSON.stringify(req.body.messages).includes(TINY_PNG_BASE64))).toBe(true);
      expect(relay.requests.some((req) => req.stream && req.body.model === "relay/deepseek-v4-pro" && JSON.stringify(req.body.messages).includes("真实工具返回"))).toBe(true);
      expect(await status(host, session.id)).toBe("idle");
    } finally { await relay.close(); }
  }, 90_000);

  it("keeps a failed Pro attachment for retry, and only uses the selected fallback until revoked", async () => {
    const original = globalThis.fetch;
    const sent: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (!String(url).startsWith("https://")) return original(url, init);
      if (String(url).endsWith("/models")) return Response.json({ data: [{ id: "deepseek-v4-pro", input_modalities: ["text"] }] });
      sent.push(String(url));
      expect(new Headers(init?.headers).get("x-api-key")).toBe("test-backup");
      expect(String(init?.body)).not.toContain("不能外传的上下文");
      return Response.json({ content: [{ type: "text", text: "备用看图成功" }] });
    });
    const host = await boot();
    const ws = await call<Workspace>(host, "POST", "/api/workspaces", { path: join(root, "ws") });
    const source = host.service.channels.create({ kind: "dsh", label: "文本", baseUrl: "https://pro.example", key: "test-pro", models: ["deepseek-v4-pro"] });
    const backup = host.service.channels.create({ kind: "dsh", label: "视觉", baseUrl: "https://vision.example", key: "test-backup", models: ["deepseek-flash"] });
    const { session } = await call<{ session: Session }>(host, "POST", "/api/tasks", { title: "备用", workspaceId: ws.id, firstSession: { profileId: source.id, text: "准备" } });
    const id = session.id, path = `/api/sessions/${id}`;
    await idle(host, id);
    const image = host.service.attachments.save(Buffer.from(TINY_PNG_BASE64, "base64"), { mime: "image/png" });
    const send = () => call(host, "POST", path + "/messages", { text: "不能外传的上下文", attachments: [image.id] });
    await expect(send()).rejects.toThrow(/没有找到可用的视觉型号/);
    expect(sent).toHaveLength(0);
    const row = userRow(await items(host, id), "不能外传的上下文")!;
    expect(row.delivery).toBe("unsent");
    await host.service.channels.update(source.id, { visionFallback: { profileId: backup.id, baseUrl: backup.baseUrl } });
    await call(host, "POST", path + `/items/${row.id}/resend`);
    await idle(host, id);
    expect(sent).toEqual(["https://vision.example/v1/messages"]);
    expect(replies(await items(host, id)).at(-1)).toContain("备用看图成功");
    await host.service.channels.update(source.id, { visionFallback: null });
    await expect(send()).rejects.toThrow(/没有找到可用的视觉型号/);
    expect(sent).toHaveLength(1);
  });

  it("stops the helper before prompt dispatch, preserves the attachment and allows another message", async () => {
    const original = globalThis.fetch;
    let aborted = false, started = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (!String(url).startsWith("https://relay.example/")) return original(url, init);
      if (String(url).endsWith("/models")) return Response.json({ data: ["deepseek-v4-pro", "deepseek-flash"] });
      return new Promise<Response>((_, reject) => {
        started = true;
        init!.signal!.addEventListener("abort", () => { aborted = true; reject(init!.signal!.reason); }, { once: true });
      });
    });
    const host = await boot();
    const ws = await call<Workspace>(host, "POST", "/api/workspaces", { path: join(root, "ws") });
    const source = host.service.channels.create({ kind: "dsh", label: "文本", baseUrl: "https://relay.example", key: "test-key", models: ["deepseek-v4-pro", "deepseek-flash"] });
    const { session } = await call<{ session: Session }>(host, "POST", "/api/tasks", { title: "停止", workspaceId: ws.id, firstSession: { profileId: source.id, text: "准备" } });
    const id = session.id, path = `/api/sessions/${id}`;
    await idle(host, id);
    const image = host.service.attachments.save(Buffer.from(TINY_PNG_BASE64, "base64"), { mime: "image/png" });
    const pending = expect(call(host, "POST", path + "/messages", { text: "看图中止", attachments: [image.id] })).rejects.toThrow(/已停止看图/);
    await until(() => started, Boolean);
    await call(host, "POST", path + "/interrupt");
    await pending;
    expect(aborted).toBe(true);
    expect(userRow(await items(host, id), "看图中止")).toMatchObject({ delivery: "unsent", images: [{ id: image.id }] });
    await call(host, "POST", path + "/messages", { text: "下一句" });
    await idle(host, id);
    expect(replies(await items(host, id))).toEqual(["MOCK-DSH: 准备", "MOCK-DSH: 下一句"]);
  });

  it("runs a third-party DeepSeek channel: its address, its own key and its model (2026-10-19)", async () => {
    const host = await boot();
    const channel = await call<{ id: string; kind: string }>(host, "POST", "/api/channels", {
      kind: "dsh",
      label: "中转 DeepSeek",
      baseUrl: "https://relay.example/anthropic",
      key: "sk-relay",
      model: "deepseek-v4-pro",
    });
    expect(channel.kind).toBe("dsh");
    const profiles = (await call<StateSnapshot>(host, "GET", "/api/state")).profiles;
    expect(profiles.find((p) => p.id === channel.id)).toMatchObject({ runtime: "dsh", label: "中转 DeepSeek", custom: true, model: "deepseek-official/deepseek-v4-pro" });
    // The built-in DeepSeek keeps DeepSeek's own address and key.
    const own = await start(host, "[[endpoint]]");
    await until(() => items(host, own.id), (l) => replies(l).length === 1);
    expect(replies(await items(host, own.id))[0]).toMatch(/^ENDPOINT base= key=sk-test /);
    const { session } = await call<{ task: Task; session: Session }>(host, "POST", "/api/tasks", { title: "中转", workspaceId: own.workspaceId, firstSession: { profileId: channel.id, text: "[[endpoint]]" } });
    await until(() => items(host, session.id), (l) => replies(l).length === 1);
    expect(replies(await items(host, session.id))[0]).toBe('ENDPOINT base=https://relay.example/anthropic key=sk-relay model=["deepseek-official","deepseek-v4-pro"]');
  });

  it("a DSH channel with the site's own model names: DSH gets them as its catalog, the pickers offer them (2026-10-19)", async () => {
    const host = await boot();
    await call(host, "POST", "/api/dsh/check");
    const channel = await call<{ id: string; models: string[] }>(host, "POST", "/api/channels", {
      kind: "dsh",
      label: "中转 DeepSeek",
      baseUrl: "https://relay.example",
      key: "sk-relay",
      models: ["deepseek/deepseek-v4.1-flash", "deepseek/deepseek-v4-pro", "deepseek/deepseek-v4-pro"],
    });
    expect(channel.models).toEqual(["deepseek/deepseek-v4.1-flash", "deepseek/deepseek-v4-pro"]);
    const choices = await call<ProfileChoices>(host, "GET", `/api/profiles/${channel.id}/choices`);
    expect(choices.models.map((m) => [m.id, m.isDefault ?? false])).toEqual([
      ["deepseek-official/deepseek/deepseek-v4.1-flash", true],
      ["deepseek-official/deepseek/deepseek-v4-pro", false],
    ]);
    const ws = await call<Workspace>(host, "POST", "/api/workspaces", { path: join(root, "ws") });
    const { session } = await call<{ task: Task; session: Session }>(host, "POST", "/api/tasks", { title: "中转", workspaceId: ws.id, firstSession: { profileId: channel.id, text: "[[endpoint]]" } });
    await until(() => items(host, session.id), (l) => replies(l).length === 1);
    expect(replies(await items(host, session.id))[0]).toBe('ENDPOINT base=https://relay.example key=sk-relay model=["deepseek-official","deepseek/deepseek-v4.1-flash"]');
    // Another of its names (the fake, like DSH, refuses a model it does not offer).
    await call(host, "PATCH", `/api/sessions/${session.id}/options`, { model: "deepseek-official/deepseek/deepseek-v4-pro" });
    await call(host, "POST", `/api/sessions/${session.id}/messages`, { text: "[[endpoint]]" });
    await until(() => items(host, session.id), (l) => replies(l).length === 2);
    expect(replies(await items(host, session.id))[1]).toBe('ENDPOINT base=https://relay.example key=sk-relay model=["deepseek-official","deepseek/deepseek-v4-pro"]');
    // The built-in DeepSeek still offers DSH's own models.
    const builtin = await call<ProfileChoices>(host, "GET", "/api/profiles/dsh-deepseek/choices");
    expect(builtin.models.map((m) => m.label)).toEqual(["deepseek-v4-flash", "DeepSeek-V4.1-Flash", "DeepSeek-V4-Pro"]);
  });

  it("keeps the pending DSH approval intact and applies full access only after it settles", async () => {
    const host = await boot();
    const s = await start(host, "[[ask: New-Item a.txt]]", "workspace-write");
    await until(() => status(host, s.id), (v) => v === "awaiting-approval");
    const elevate = () => call(host, "PATCH", `/api/sessions/${s.id}/options`, { permission: "full-access" });
    await expect(elevate()).rejects.toThrow(/请先处理本轮请求/);
    expect(host.service.store.getSession(s.id)?.options.permission).toBe("workspace-write");
    const pending = (await items(host, s.id)).find(i => i.type === "approval");
    expect(pending).toMatchObject({ state: "pending" });
    await call(host, "POST", `/api/approvals/${pending!.approvalId}`, { sessionId: s.id, decision: "accept" });
    await idle(host, s.id);
    expect((await items(host, s.id)).find((i) => i.type === "approval")).toMatchObject({ state: "accepted" });
    await elevate();
    await call(host, "POST", `/api/sessions/${s.id}/messages`, { text: "[[env]]" });
    await until(() => items(host, s.id), (l) => replies(l).length === 2);
    expect(replies(await items(host, s.id))[1]).toMatch(/^ENV permission=danger-full-access key=yes /);
    // The same DSH session, resumed.
    expect(replies(await items(host, s.id))[0]).toBe("DONE New-Item a.txt");
    // DSH 0.2 keeps the permission a session started with, so it may still ask: Studio says yes.
    await call(host, "POST", `/api/sessions/${s.id}/messages`, { text: "[[ask: New-Item c.txt]]" });
    await until(() => items(host, s.id), (l) => replies(l).length === 3);
    expect(replies(await items(host, s.id))[2]).toBe("DONE New-Item c.txt");
    expect((await items(host, s.id)).filter((i) => i.type === "approval").every((i) => i.type === "approval" && i.state === "accepted")).toBe(true);
  });

  it("does not persist an ineffective downgrade on an existing DSH thread", async () => {
    const host = await boot();
    const s = await start(host, "[[ask: New-Item b.txt]]", "workspace-write");
    await until(() => status(host, s.id), (v) => v === "awaiting-approval");
    const tighten = () => call(host, "PATCH", `/api/sessions/${s.id}/options`, { permission: "read-only" });
    await expect(tighten()).rejects.toThrow(/请先处理本轮请求/);
    expect(host.service.store.getSession(s.id)?.options.permission).not.toBe("read-only");
    const approval = (await items(host, s.id)).find((i) => i.type === "approval");
    expect(approval).toMatchObject({ state: "pending" });
    await call(host, "POST", `/api/approvals/${approval?.type === "approval" ? approval.approvalId : ""}`, { sessionId: s.id, decision: "decline" });
    await idle(host, s.id);
    expect(replies(await items(host, s.id))[0]).toBe("REJECTED New-Item b.txt");
    await expect(tighten()).rejects.toThrow(/无法可靠收紧/);
  });

  /** A stand-in for icacls: what was done, in order, and a folder state to read. */
  function fakeFolders(start: { ok: boolean; labelled: boolean } | null, exes = 3) {
    const done: string[] = [];
    let state = start;
    let hold: Promise<void> | null = null;
    let release: () => void = () => undefined;
    const folderAccess: FolderAccess = {
      check: async () => state,
      grant: async (folder) => {
        if (hold) await hold;
        done.push(`grant ${folder}`);
        state = { ok: true, labelled: state?.labelled ?? false };
        return "B.acl";
      },
      label: async (folder) => {
        done.push(`label ${folder}`);
        state = { ok: state?.ok ?? false, labelled: true };
      },
      exes: async (folder) => {
        if (hold) await hold;
        done.push(`exes ${folder}`);
        return exes;
      },
      revert: async (folder, granted) => {
        done.push(`revert ${folder}${granted ? " granted" : ""}`);
        state = { ok: !granted && (state?.ok ?? false), labelled: false };
        return "R.acl";
      },
    };
    return {
      folderAccess,
      done,
      /** The next grant or scan waits for `go()`. */
      pause: () => {
        hold = new Promise((r) => (release = r));
      },
      go: () => {
        hold = null;
        release();
      },
    };
  }

  it("DSH cannot set its write sandbox up on the folder: one notice offers to set it up, and follows the setup (2026-10-23)", async () => {
    const fake = fakeFolders(null);
    const host = await boot({ dshFolderAccess: fake.folderAccess });
    const session = await start(host, "[[nosandbox]]");
    await idle(host, session.id);
    const folder = (await call<StateSnapshot>(host, "GET", "/api/state")).workspaces.find((w) => w.id === session.workspaceId)!.path;
    const notices = (list: SessionItem[]) => list.filter((i) => i.type === "notice" && i.action?.kind === "folder-access") as Array<Extract<SessionItem, { type: "notice" }>>;
    // Unreadable at the start, so the notice comes from DSH's error alone; it repeats on every command: one row.
    let list = await until(() => items(host, session.id), (l) => notices(l).length > 0);
    expect(notices(list)).toHaveLength(1);
    expect(notices(list)[0]!.action).toEqual({ kind: "folder-access", path: folder, state: "offered" });
    await call(host, "POST", `/api/sessions/${session.id}/folder-access`);
    list = await until(() => items(host, session.id), (l) => notices(l)[0]?.action?.state === "failed");
    // It could not be read: nothing was changed.
    expect(fake.done).toEqual([]);
  });

  it("设置 lists every folder; 设置权限 grants, labels and sets the exes back; the session notice follows; 重新扫描 and the scan after a turn (2026-10-23)", async () => {
    const fake = fakeFolders({ ok: false, labelled: false });
    const host = await boot({ dshFolderAccess: fake.folderAccess, dshFolderScanMs: 0 });
    const session = await start(host, "你好", "workspace-write");
    await idle(host, session.id);
    type Folders = { available: boolean; folders: Array<{ workspaceId: string; name: string; path: string; state: string; job?: string; fullControl?: boolean; exes?: number; backup?: string }> };
    const folders = () => call<Folders>(host, "GET", "/api/dsh/folders");
    const first = await folders();
    expect(first.available).toBe(true);
    // The common space is listed first, then the projects.
    expect(first.folders.map((f) => f.name)).toEqual(["公共目录", "ws"]);
    const mine = (f: Folders) => f.folders.find((x) => x.workspaceId === session.workspaceId)!;
    expect(mine(first)).toEqual(expect.objectContaining({ state: "unprepared", fullControl: false }));
    const path = mine(first).path;
    // The session's own check offered the setup too.
    const notice = async () => (await items(host, session.id)).find((i) => i.type === "notice" && i.action?.kind === "folder-access");
    await until(notice, (n) => n?.type === "notice" && n.action?.state === "offered");
    // A scan before the setup is refused.
    await expect(call(host, "POST", `/api/dsh/folders/${session.workspaceId}/scan`)).rejects.toThrow(/先「设置权限」/);

    fake.pause();
    const started = await call<{ state: string; job?: string }>(host, "POST", `/api/dsh/folders/${session.workspaceId}/fix`);
    expect(started).toEqual(expect.objectContaining({ state: "running", job: "setup" }));
    await until(notice, (n) => n?.type === "notice" && n.action?.state === "running");
    fake.go();
    const done = await until(folders, (f) => mine(f).state === "ready");
    expect(mine(done)).toEqual(expect.objectContaining({ exes: 3, backup: "B.acl", fullControl: true }));
    expect(fake.done).toEqual([`grant ${path}`, `label ${path}`, `exes ${path}`]);
    const fixed = await until(notice, (n) => n?.type === "notice" && n.action?.state === "done");
    expect(fixed?.type === "notice" && fixed.message).toContain("3 个 exe");
    expect((await call<{ state: string }>(host, "GET", `/api/dsh/folders/${session.workspaceId}`)).state).toBe("ready");

    // 重新扫描: the exes again, nothing else.
    await call(host, "POST", `/api/dsh/folders/${session.workspaceId}/scan`);
    await until(() => fake.done.length, (n) => n === 4);
    expect(fake.done[3]).toBe(`exes ${path}`);
    // A 工作区可写 session's turn ends: the set-up folder is scanned again (here at once: no wait between scans).
    await until(folders, (f) => mine(f).state === "ready");
    await call(host, "POST", `/api/sessions/${session.id}/messages`, { text: "再来" });
    await idle(host, session.id);
    await until(() => fake.done.length, (n) => n === 5);
    expect(fake.done[4]).toBe(`exes ${path}`);

    // 恢复原来的权限 (2026-10-26): the full control Studio granted goes too (it has the backup); no longer set up.
    await until(folders, (f) => mine(f).state === "ready");
    await call(host, "POST", `/api/dsh/folders/${session.workspaceId}/revert`);
    const reverted = await until(folders, (f) => mine(f).state === "unprepared");
    expect(mine(reverted)).toEqual(expect.objectContaining({ fullControl: false }));
    expect(fake.done[5]).toBe(`revert ${path} granted`);
    await expect(call(host, "POST", `/api/dsh/folders/${session.workspaceId}/scan`)).rejects.toThrow(/先「设置权限」/);
  });

  it("session_start with write in a folder not set up says so to the agent; set up, it does not (2026-10-23)", async () => {
    const fake = fakeFolders({ ok: true, labelled: false });
    const host = await boot({ dshFolderAccess: fake.folderAccess });
    const session = await start(host, `[[mcp: session_start {"text":"你好","permission":"write"}]]`, "workspace-write");
    await idle(host, session.id);
    expect(replies(await items(host, session.id)).join("\n")).toMatch(/"sandbox":\s*"这个项目还没为 DSH/);
    await call(host, "POST", `/api/dsh/folders/${session.workspaceId}/fix`);
    await until(() => call<{ state: string }>(host, "GET", `/api/dsh/folders/${session.workspaceId}`), (f) => f.state === "ready");
    // Full control was there already: only the label and the exes.
    expect(fake.done.map((d) => d.split(" ")[0])).toEqual(["label", "exes"]);
    await call(host, "POST", `/api/sessions/${session.id}/messages`, { text: `[[mcp: session_start {"text":"再开一个","permission":"write"}]]` });
    await idle(host, session.id);
    const last = replies(await items(host, session.id)).at(-1)!;
    expect(last).toMatch(/sessionId/);
    expect(last).not.toMatch(/"sandbox"/);
  });

  it("does not share an in-flight API key catalog with an account or overwrite its models on late reply", async () => {
    const home = join(root, "dsh-account");
    mkdirSync(home);
    writeFileSync(join(home, ".credentials.yaml"), "version: 1\nrecords:\n  deepseek-account-platform/default:\n    kind: grant\n");
    process.env.DSH_HOME = home;
    const host = await boot();
    const catalog = () => call<ProfileChoices>(host, "GET", "/api/profiles/dsh-deepseek/choices");
    const keyModels = await catalog();
    expect(keyModels.models.length).toBeGreaterThan(0);
    const keyOptions = host.service.store.getKv("dsh:config-options")!.value;
    let release!: () => void, arrived!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const ready = new Promise<void>(resolve => { arrived = resolve; });
    const original = AcpConnection.prototype.request;
    let probes = 0;
    const request = vi.spyOn(AcpConnection.prototype, "request").mockImplementation(function (this: AcpConnection, method, params, timeout) {
      const result = original.call(this, method, params, timeout);
      if (method !== "session/new" || ++probes !== 1) return result;
      return result.then(async reply => { arrived(); await wait; return reply; });
    });
    const late = call(host, "GET", "/api/profiles/dsh-deepseek/choices?refresh=1");
    const expected = ["deepseek-account/deepseek-flash", "deepseek-account/deepseek-v4-pro"];
    try {
      await ready;
      await call(host, "PUT", "/api/dsh", { auth: "account" });
      const current = Promise.all([catalog(), catalog()]);
      await vi.waitFor(() => expect(probes).toBe(2), { timeout: 4000 });
      for (const reply of await current) expect(reply.models.map(m => m.id)).toEqual(expected);
    } finally {
      release();
      await late;
      request.mockRestore();
    }
    expect((await catalog()).models.map(m => m.id)).toEqual(expected);
    // A previous Host may already have saved a key-only catalog into the account slot.
    host.service.store.setKv("dsh:config-options:account", keyOptions);
    expect((await catalog()).models.map(m => m.id)).toEqual(expected);
  }, 30_000);

  it("signs in with the DSH desktop app's DeepSeek account when no key is saved: no key, the app's credentials file, the account's models (2026-11-03)", async () => {
    const appHome = join(root, "desktop-home");
    mkdirSync(appHome);
    const file = join(appHome, ".credentials.yaml");
    writeFileSync(file, "version: 1\nrecords:\n  deepseek-account-platform/default:\n    kind: grant\n");
    process.env.DSH_HOME = appHome;
    const host = await boot({ credentials: new StaticCredentialReader({}) });
    expect(await call<DshStatus>(host, "GET", "/api/dsh")).toMatchObject({ auth: "account", keySaved: false, account: { file, signedIn: true } });
    const checked = await call<DshStatus>(host, "POST", "/api/dsh/check");
    expect(checked.check).toMatchObject({ ok: true, message: "可用 · ACP 1 · 2 个型号 · 用桌面版登录的 DeepSeek 账号" });
    // Only the account's models (DSH also lists the key's route when the app's file holds a key).
    const choices = await call<ProfileChoices>(host, "GET", "/api/profiles/dsh-deepseek/choices");
    expect(choices.models.map((m) => m.id)).toEqual(["deepseek-account/deepseek-flash", "deepseek-account/deepseek-v4-pro"]);
    expect(choices.models[0]).toMatchObject({ isDefault: true });

    const s = await start(host, "[[auth]]");
    await until(() => items(host, s.id), (l) => replies(l).length === 1);
    expect(replies(await items(host, s.id))[0]).toBe(`AUTH key=no credentials=${file} model=["deepseek-account","deepseek-flash"]`);
    await idle(host, s.id);
    await call(host, "PATCH", `/api/sessions/${s.id}/options`, { model: "deepseek-account/deepseek-v4-pro" });
    await call(host, "POST", `/api/sessions/${s.id}/messages`, { text: "[[auth]]" });
    await until(() => items(host, s.id), (l) => replies(l).length === 2);
    expect(replies(await items(host, s.id))[1]).toBe(`AUTH key=no credentials=${file} model=["deepseek-account","deepseek-v4-pro"]`);
    await idle(host, s.id);

    // Signed out in the app: a new session says what to do.
    writeFileSync(file, "version: 1\nrecords: {}\n");
    expect((await call<DshStatus>(host, "GET", "/api/dsh")).account.signedIn).toBe(false);
    await expect(call(host, "POST", "/api/tasks", { title: "没登录", workspaceId: s.workspaceId, firstSession: { profileId: "dsh-deepseek", text: "hi" } })).rejects.toThrow(/桌面版还没有登录 DeepSeek 账号/);
  });

  it("an API key typed in 设置 is saved and given to DSH; 「API Key」 without one says so (2026-11-03)", async () => {
    process.env.DSH_HOME = join(root, "no-desktop-app");
    const host = await boot({ credentials: new StaticCredentialReader({}) });
    expect(await call<DshStatus>(host, "PUT", "/api/dsh", { auth: "key" })).toMatchObject({ auth: "key", keySaved: false });
    const ws = await call<Workspace>(host, "POST", "/api/workspaces", { path: join(root, "ws") });
    const task = (text: string) => call<{ task: Task; session: Session }>(host, "POST", "/api/tasks", { title: "DSH 任务", workspaceId: ws.id, firstSession: { profileId: "dsh-deepseek", text } });
    await expect(task("hi")).rejects.toThrow(/还没有 DeepSeek 的 API Key/);

    const saved = await call<CredentialStatus[]>(host, "PUT", "/api/credentials/deepseek-v4", { secret: "sk-typed" });
    expect(saved.find((c) => c.id === "deepseek-v4")).toMatchObject({ saved: true, writable: true, usedBy: ["DeepSeek"] });
    expect(await call<DshStatus>(host, "GET", "/api/dsh")).toMatchObject({ auth: "key", keySaved: true });
    const { session } = await task("[[endpoint]]");
    await until(() => items(host, session.id), (l) => replies(l).length === 1);
    expect(replies(await items(host, session.id))[0]).toMatch(/^ENDPOINT base= key=sk-typed model=\["deepseek-official","deepseek-v4-flash"\]$/);
  });

  it("立即发送 and Ctrl+Enter: the running turn gives way and the waiting message goes at once (2026-11-04)", async () => {
    const host = await boot();
    const s = await start(host, "[[slow]]");
    await until(() => items(host, s.id), (l) => l.some((i) => i.type === "tool"));
    await call(host, "POST", `/api/sessions/${s.id}/messages`, { text: "先看这个" });
    const row = userRow(await items(host, s.id), "先看这个")!;
    expect(row.delivery).toBe("waiting");
    await call(host, "POST", `/api/sessions/${s.id}/items/${row.id}/send-now`);
    await until(() => items(host, s.id), (l) => replies(l).includes("MOCK-DSH: 先看这个"));
    await idle(host, s.id);
    expect((await items(host, s.id)).filter((i) => i.type === "turn").map((t) => (t.type === "turn" ? t.state : ""))).toEqual(["interrupted", "completed"]);

    // Ctrl+Enter (`now`) while a turn runs: the same, in one step.
    await call(host, "POST", `/api/sessions/${s.id}/messages`, { text: "[[slow]]" });
    await until(() => status(host, s.id), (v) => v === "running");
    await until(() => items(host, s.id), (l) => l.filter((i) => i.type === "tool").length === 2);
    expect((await call<{ mode: string }>(host, "POST", `/api/sessions/${s.id}/messages`, { text: "马上读", now: true })).mode).toBe("queue");
    await until(() => items(host, s.id), (l) => replies(l).includes("MOCK-DSH: 马上读"));
    await idle(host, s.id);
  });

  it("a turn that fails, or a process closed after 停止 went unanswered, leaves the waiting messages 没送到; 重新发送 sends them (2026-11-04)", async () => {
    const host = await boot({ stopGraceMs: 500 });
    const s = await start(host, "[[fail-after: 800]]");
    await until(() => items(host, s.id), (l) => l.some((i) => i.type === "tool"));
    await call(host, "POST", `/api/sessions/${s.id}/messages`, { text: "第二件事" });
    await until(() => status(host, s.id), (v) => v === "error");
    const lost = userRow(await items(host, s.id), "第二件事")!;
    expect(lost.delivery).toBe("unsent");
    expect(await call<{ mode: string }>(host, "POST", `/api/sessions/${s.id}/items/${lost.id}/resend`)).toMatchObject({ mode: "start" });
    await until(() => items(host, s.id), (l) => replies(l).some((r) => r.startsWith("MOCK-DSH:") && r.endsWith("第二件事")));  // the worktree rule is prepended to the prompt
    await idle(host, s.id);
    // The same row went again: no second copy.
    expect((await items(host, s.id)).filter((i) => i.type === "user" && i.text === "第二件事")).toHaveLength(1);
    expect(userRow(await items(host, s.id), "第二件事")?.delivery).toBeUndefined();

    // 停止 on a DSH that does not stop: its process is closed, the turn reads as stopped, what waited is 没送到.
    await call(host, "POST", `/api/sessions/${s.id}/messages`, { text: "[[stuck]]" });
    await until(() => items(host, s.id), (l) => l.filter((i) => i.type === "tool").length === 2);
    await call(host, "POST", `/api/sessions/${s.id}/messages`, { text: "第三件事" });
    await call(host, "POST", `/api/sessions/${s.id}/interrupt`);
    await idle(host, s.id);
    const list = await items(host, s.id);
    expect(list.filter((i) => i.type === "turn").at(-1)).toMatchObject({ state: "interrupted" });
    expect(list.some((i) => i.type === "notice" && i.message.includes("DSH 还没停下"))).toBe(true);
    expect(list.some((i) => i.type === "error" && list.indexOf(i) > list.indexOf(userRow(list, "[[stuck]]")!))).toBe(false);
    expect(userRow(list, "第三件事")).toMatchObject({ delivery: "unsent" });
    // Failure, a resend and forced CLI shutdown share this case; BelowNormal runs can cross Vitest's 5 s default.
  }, 15_000);

  it("an old stop timer does not close the process of a turn started right after the stop (停止 fallback is per turn)", async () => {
    const host = await boot({ stopGraceMs: 300 });
    const s = await start(host, "[[slow]]");
    await until(() => items(host, s.id), (l) => l.some((i) => i.type === "tool"), 4000);
    await call(host, "POST", `/api/sessions/${s.id}/interrupt`);
    await until(() => status(host, s.id), (v) => v === "idle", 4000);
    await call(host, "POST", `/api/sessions/${s.id}/messages`, { text: "[[slow]]" });
    await until(() => items(host, s.id), (l) => l.filter((i) => i.type === "tool").length === 2, 4000);
    // The first stop's timer fires at 300 ms: the second turn must still be running afterwards, with no notice.
    await new Promise((r) => setTimeout(r, 800));
    expect(await status(host, s.id)).toBe("running");
    expect((await items(host, s.id)).some((i) => i.type === "notice" && i.message.includes("DSH 还没停下"))).toBe(false);
    // It stops normally on its own stop, and the session carries on.
    await call(host, "POST", `/api/sessions/${s.id}/interrupt`);
    await idle(host, s.id);
    const list = await items(host, s.id);
    expect(list.filter((i) => i.type === "turn").map((i) => (i.type === "turn" ? i.state : ""))).toEqual(["interrupted", "interrupted"]);
    expect(list.some((i) => i.type === "notice" && i.message.includes("DSH 还没停下"))).toBe(false);
    expect(list.some((i) => i.type === "error")).toBe(false);
    // A turn that really ignores stop is still closed by the fallback, and the session carries on after it.
    await call(host, "POST", `/api/sessions/${s.id}/messages`, { text: "[[stuck]]" });
    await until(() => items(host, s.id), (l) => l.filter((i) => i.type === "tool").length === 3, 4000);
    await call(host, "POST", `/api/sessions/${s.id}/interrupt`);
    await until(() => status(host, s.id), (v) => v === "idle", 6000);
    const stuck = await items(host, s.id);
    expect(stuck.filter((i) => i.type === "turn").at(-1)).toMatchObject({ state: "interrupted" });
    expect(stuck.filter((i) => i.type === "notice" && i.message.includes("DSH 还没停下"))).toHaveLength(1);
    await call(host, "POST", `/api/sessions/${s.id}/messages`, { text: "after" });
    await until(() => items(host, s.id), (l) => replies(l).some((r) => r.endsWith("after")), 4000);
  }, 20_000);

  it("a message waiting when the Host stops is 没送到 after the restart, and can be sent again (2026-11-04)", async () => {
    let host = await boot();
    const s = await start(host, "[[slow]]");
    await until(() => items(host, s.id), (l) => l.some((i) => i.type === "tool"));
    await call(host, "POST", `/api/sessions/${s.id}/messages`, { text: "还没读到" });
    await running.pop()!.shutdown();

    host = await boot();
    const list = await items(host, s.id);
    expect(await status(host, s.id)).toBe("interrupted");
    expect(list.find((i) => i.type === "turn")).toMatchObject({ state: "interrupted" });
    const row = userRow(list, "还没读到")!;
    expect(row.delivery).toBe("unsent");
    await call(host, "POST", `/api/sessions/${s.id}/items/${row.id}/resend`);
    await until(() => items(host, s.id), (l) => replies(l).includes("MOCK-DSH: 还没读到"));
    await idle(host, s.id);
  });

  it("fails a turn when DSH fails it", async () => {
    const host = await boot();
    const s = await start(host, "[[fail]]");
    await until(() => status(host, s.id), (v) => v === "error");
    const list = await items(host, s.id);
    expect(list.find((i) => i.type === "turn")).toMatchObject({ state: "failed" });
    expect(list.find((i) => i.type === "error")).toMatchObject({ message: expect.stringContaining("fake failure") });
  });
});
