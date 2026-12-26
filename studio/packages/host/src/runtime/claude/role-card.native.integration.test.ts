import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { defaultClaudeScript, MOCK_CLAUDE_MODEL, mockClaudeProvider, removeTempDir, startMockAnthropic } from "@amo-studio/testkit";
import type { ModelProfile, Session } from "@amo-studio/protocol";
import { expect, it, vi } from "vitest";
import { bindLeadFixture } from "../../features/botleads/lead.test-support.js";
import { botSessionPrompt } from "../../features/botdata/data.js";
import { roleCard } from "../../features/guide/role.js";
import { hostPaths, startHost, type RunningHost } from "../../host-process.js";
import { setTaskExecutionPermission } from "../../store/task-execution-permission.js";
import { FakeServers } from "../codex/fake-servers.test-support.js";
import { StaticCredentialReader } from "../credentials.js";
import { requireClaudeCode } from "./executable.js";
import { ROLE_CARD_GUIDANCE } from "./role-input.js";

const profiles: ModelProfile[] = [{ id: "claude-mock", label: "Claude mock", runtime: "claude", provider: "mock", model: MOCK_CLAUDE_MODEL, credentialId: "mock" }];
type TextBlock = { type: string; text?: string };
function textOf(content: unknown): string {
  return typeof content === "string" ? content : Array.isArray(content) ? (content as TextBlock[]).map((b) => b.text ?? "").join("\n") : "";
}

it("sends current Claude role cards in real CLI HTTP input, including when legacy system and parent cards exist", async () => {
  const root = mkdtempSync(join(tmpdir(), "amo-native-role-card-"));
  const cwd = join(root, "project"), home = join(root, "empty-home"), dataDir = join(root, "data");
  mkdirSync(cwd);
  mkdirSync(home);
  writeFileSync(join(cwd, "AGENTS.md"), "ISOLATED-PROJECT-INSTRUCTIONS");
  const key = `loopback-${randomUUID()}`;
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(ANTHROPIC_|CLAUDE)/i.test(name))),
    USERPROFILE: home, HOME: home, AMO_STUDIO_AGENT_PRIORITY: "low",
  };
  let host: RunningHost | undefined;
  let watched: string | undefined;
  const stamp = (id: string) => host?.service.store.getKv(`role-stamp:${id}`)?.value;
  const requests: Array<{ text: string; user: string; previous: string; system: string; stamp?: string }> = [];
  const mock = await startMockAnthropic({ script: (req) => {
    if (req.stream && !req.subagent && req.tools.length) {
      const messages = req.body.messages as Array<{ role: string; content: unknown }>;
      const users = messages.filter(({ role }) => role === "user");
      requests.push({
        text: req.lastUserText, user: textOf(users.at(-1)?.content),
        previous: users.slice(0, -1).map(({ content }) => textOf(content)).join("\n"),
        system: textOf(req.body.system), stamp: watched ? stamp(watched) : undefined,
      });
    }
    // Only the failing prompt on its own: after a failed turn the CLI sends it again together with the retry.
    if (req.lastUserText.trim() === "native role HTTP 400") return { kind: "error", status: 400, type: "invalid_request_error", message: `loopback rejected ${key}` };
    return defaultClaudeScript(req);
  } });
  const boot = () => startHost({
    dataDir, port: 0, profiles, servers: new FakeServers([]),
    claudeBaseEnv: env, localClaudeHome: join(home, ".claude"), claudeConfigFile: join(home, ".claude.json"), claudeAccountsDir: join(home, "accounts"),
    credentials: new StaticCredentialReader({ mock: key }), claudeProviders: { mock: mockClaudeProvider(mock.baseUrl) },
  });
  const settle = (s: Session, status = "idle") => vi.waitFor(() => {
    const store = host!.service.store;
    expect(store.getSession(s.id)?.status).toBe(status);
    expect(store.findItems(s.id, "turn", {}, { newest: true, limit: 1 })[0]).toMatchObject({ state: status === "error" ? "failed" : "completed" });
  }, { timeout: 45_000 });
  const receipt = (s: Session, prompt: string, card: string, role: "lead" | "worker" | "fork") => {
    // A message sent after a failed turn reaches the model after the failed text, in the same user turn.
    const request = requests.find(({ text }) => text.trim() === prompt) ?? requests.find(({ text }) => text.trim().endsWith(`\n${prompt}`));
    expect(request?.user).toContain(card);
    expect(request?.user).toContain(ROLE_CARD_GUIDANCE);
    expect(request?.system).toContain("ISOLATED-PROJECT-INSTRUCTIONS");
    expect(JSON.parse(stamp(s.id)!)).toMatchObject({ role });
    return request!;
  };
  try {
    host = await boot();
    const { store } = host.service;
    const workspace = store.addWorkspace({ name: "native role fixture", path: cwd });
    const topicId = host.service.topics.createTopic({ title: "隔离角色验收" }).id;
    const top = store.createTask({ title: "总主控", workspaceId: workspace.id, topicId, lead: true });
    const lead = store.createTask({ title: "受管主控", workspaceId: workspace.id, topicId, managerTaskId: top.id, lead: true, description: "首版管理要求" });
    for (let i = 0; i < 8; i++) store.createTask({ title: `直属任务 ${i} ${"管理事项".repeat(70)}`, workspaceId: workspace.id, topicId, managerTaskId: lead.id });
    const nativeId = randomUUID();
    const session = bindLeadFixture(host.service, store.createSession({ taskId: lead.id, topicId: null, parentId: null, kind: "main", runtime: "claude", profileId: "claude-mock", workspaceId: workspace.id, title: lead.title, status: "idle", writer: "workbench", runtimeRef: nativeId }));
    watched = session.id;
    const openingCard = roleCard(host.service, session.id);
    expect(openingCard.length).toBeGreaterThan(4000);
    await host.service.runtime.sendMessage(session.id, "native role opening");
    await settle(session);
    expect(receipt(session, "native role opening", openingCard, "lead").stamp).toBeUndefined();
    const openingStamp = stamp(session.id);

    store.updateTask(lead.id, { description: "冷恢复当前版 ROLE-RESUMED" });
    await host.shutdown();
    host = await boot();
    const resumeCard = roleCard(host.service, session.id);
    await host.service.runtime.sendMessage(session.id, "native role resume");
    await settle(session);
    const resumed = receipt(session, "native role resume", resumeCard, "lead");
    expect(resumed.stamp).toBe(openingStamp);
    expect(resumed.previous).toContain(openingCard);
    expect(resumed.user).not.toContain(openingCard);

    const worker = host.service.store.createTask({ title: "原生执行", workspaceId: workspace.id, topicId, description: "当前执行版 ROLE-WORKER" });
    setTaskExecutionPermission(host.service.store, worker.id, "read-only");
    const work = await host.service.runtime.startSession({ taskId: worker.id, topicId: null, profileId: "claude-mock", workspace });
    watched = work.id;
    // Produce an old Studio transcript by speaking to the SDK/CLI directly. The production path only reads it.
    const legacy = "旧的系统角色要求 LEGACY-SYSTEM-ROLE";
    const legacyEnv = { ...env, CLAUDE_CONFIG_DIR: hostPaths(dataDir).claudeHome, ANTHROPIC_AUTH_TOKEN: key, ANTHROPIC_BASE_URL: mock.baseUrl,
      ANTHROPIC_MODEL: MOCK_CLAUDE_MODEL, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" };
    for await (const _ of query({ prompt: "legacy conversation", options: {
      cwd, env: legacyEnv, sessionId: work.runtimeRef!, pathToClaudeCodeExecutable: requireClaudeCode(), settingSources: [],
      systemPrompt: { type: "preset", preset: "claude_code", append: `ISOLATED-PROJECT-INSTRUCTIONS\n${legacy}` },
    } })) { /* finish writing the native transcript */ }
    await host.service.runtime.sendMessage(work.id, "native legacy resume");
    await settle(work);
    // Read after the first message: it names the untitled session, and the card sent already carries that name.
    const workerCard = roleCard(host.service, work.id);
    const legacyResumed = receipt(work, "native legacy resume", workerCard, "worker");
    expect(legacyResumed.previous).toContain("legacy conversation");
    expect(legacyResumed.user).not.toContain(legacy);

    const fork = await host.service.runtime.fork(work.id);
    watched = fork.id;
    const forkCard = roleCard(host.service, fork.id);
    await host.service.runtime.sendMessage(fork.id, "native role fork");
    await settle(fork);
    const branched = receipt(fork, "native role fork", forkCard, "fork");
    expect(branched.previous).toContain(workerCard);
    expect(branched.user).not.toContain(workerCard);
    await host.service.runtime.runCommand!(fork.id, "compact", "");
    await vi.waitFor(() => expect(host!.service.store.listItems(fork.id)).toContainEqual(expect.objectContaining({ type: "compaction", state: "completed", trigger: "manual" })), { timeout: 45_000 });
    await settle(fork);
    await host.service.runtime.sendMessage(fork.id, "native role after compaction");
    await settle(fork);
    receipt(fork, "native role after compaction", forkCard, "fork");

    watched = work.id;
    const prior = stamp(work.id);
    await host.service.runtime.sendMessage(work.id, "[[slow]] native queue front");
    await vi.waitFor(() => expect(requests.some(({ text }) => text.includes("native queue front"))).toBe(true));
    host.service.store.updateTask(worker.id, { description: "队列当前版 ROLE-QUEUED" });
    const queuedCard = roleCard(host.service, work.id);
    expect((await host.service.runtime.sendMessage(work.id, "native queued update")).mode).toBe("queue");
    expect(stamp(work.id)).toBe(prior);
    await vi.waitFor(() => expect(requests.some(({ text }) => text.trim() === "native queued update")).toBe(true), { timeout: 30_000 });
    // The session is idle for a moment between the slow turn and the queued one: wait for the queued message's own reply.
    await vi.waitFor(() => expect(host!.service.store.listItems(work.id).some((i) => i.type === "agent" && !i.streaming && i.markdown === "MOCK: native queued update")).toBe(true), { timeout: 30_000 });
    await settle(work);
    expect(receipt(work, "native queued update", queuedCard, "worker").stamp).toBe(prior);
    expect(JSON.parse(stamp(work.id)!)).toMatchObject({ description: "队列当前版 ROLE-QUEUED" });

    const first = await host.service.runtime.startSession({ taskId: worker.id, topicId: null, profileId: "claude-mock", workspace });
    watched = first.id;
    await host.service.sessions.sendMessage(first.id, "native role HTTP 400");
    await settle(first, "error");
    expect(requests.find(({ text }) => text.includes("native role HTTP 400"))?.user).toContain("ROLE-QUEUED");
    expect(stamp(first.id)).toBeUndefined();
    await host.service.sessions.inbox.put(first.id, "native inbox retry");
    await settle(first);
    const retried = receipt(first, "native inbox retry", roleCard(host.service, first.id), "worker");
    expect(retried.text.trim()).toBe("native role HTTP 400\nnative inbox retry");
    expect(retried.stamp).toBeUndefined();
    expect(JSON.parse(stamp(first.id)!)).toMatchObject({ description: "队列当前版 ROLE-QUEUED" });

    // The person's composer (SessionsFeature.sendMessage) on success: the old receipt stays until the model answers.
    const beforePerson = stamp(first.id);
    host.service.store.updateTask(worker.id, { description: "人工发送当前版 ROLE-PERSON" });
    await host.service.sessions.sendMessage(first.id, "native person send");
    await settle(first);
    const person = receipt(first, "native person send", roleCard(host.service, first.id), "worker");
    expect(person.stamp).toBe(beforePerson);
    expect(person.user).toContain("ROLE-PERSON");
    expect(JSON.parse(stamp(first.id)!)).toMatchObject({ description: "人工发送当前版 ROLE-PERSON" });
    console.log(JSON.stringify({ openingCardLength: openingCard.length, legacySystemRetainedByCli: legacyResumed.system.includes(legacy), currentForkInput: true, nativeCompaction: true, http400Unstamped: true, personSendStampedAfterReply: true }));
  } finally {
    await host?.shutdown();
    await mock.close();
    removeTempDir(root);
  }
}, 180_000);

it("sends Claude Bot identity and skills once per confirmed context, then refreshes on resume, edits and compaction", async () => {
  const root = mkdtempSync(join(tmpdir(), "amo-native-bot-card-"));
  const cwd = join(root, "project"), home = join(root, "empty-home"), dataDir = join(root, "data");
  const skillDir = join(cwd, ".agents", "skills", "design-review");
  const skillPath = join(skillDir, "SKILL.md").replaceAll("\\", "/");
  mkdirSync(skillDir, { recursive: true });
  mkdirSync(home);
  writeFileSync(skillPath, "---\nname: design-review\ndescription: Review interface changes\n---\nRead the design brief.\n");
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(ANTHROPIC_|CLAUDE)/i.test(name))),
    USERPROFILE: home, HOME: home, AMO_STUDIO_AGENT_PRIORITY: "low",
  };
  const mock = await startMockAnthropic();
  vi.stubEnv("AMO_STUDIO_TEST", "1");
  vi.stubEnv("AMO_STUDIO_TEST_PROVIDER_URL", mock.baseUrl);
  const boot = () => startHost({
    dataDir, port: 0, profiles, servers: new FakeServers([]),
    claudeBaseEnv: env, localClaudeHome: join(home, ".claude"), claudeConfigFile: join(home, ".claude.json"), claudeAccountsDir: join(home, "accounts"),
    credentials: new StaticCredentialReader({ mock: "loopback-bot-test" }), claudeProviders: { mock: mockClaudeProvider(mock.baseUrl) },
  });
  let host: RunningHost | undefined;
  try {
    host = await boot();
    const workspace = host.service.store.addWorkspace({ name: "Bot fixture", path: cwd });
    const { skills } = await host.service.bots.skillCatalog({ profileId: "claude-mock", workspaceId: workspace.id });
    const skill = skills.find(({ name, source }) => name === "design-review" && source === "project");
    expect(skill).toBeDefined();
    const bot = host.service.bots.save({ name: "美化大师", purpose: "审核界面", memory: "遵循项目视觉规范", skills: [skill!], profileId: "claude-mock", workspaceId: workspace.id, enabled: true });
    const session = await host.service.bots.home(bot.id);
    const initial = botSessionPrompt(host.service.store, session.id);
    expect(initial).toContain("你是 美化大师");
    expect(initial).toContain(skillPath);

    const send = async (prompt: string) => {
      await host!.service.sessions.sendMessage(session.id, prompt);
      await vi.waitFor(() => {
        expect(host!.service.store.getSession(session.id)?.status).toBe("idle");
        expect(host!.service.store.findItems(session.id, "agent", { markdown: `MOCK: ${prompt}` })).toHaveLength(1);
      }, { timeout: 25_000 });
      const request = mock.requests.find((req) => req.stream && !req.subagent && req.tools.length && req.lastUserText.trim() === prompt);
      expect(request).toBeDefined();
      // The CLI can append an environment message. Inspect the prompt's own block separately from replayed history.
      const users = (request!.body.messages as Array<{ role: string; content: unknown }>).filter(({ role }) => role === "user").map(({ content }) => textOf(content));
      const index = users.findLastIndex(message => message.includes(prompt));
      expect(index).toBeGreaterThanOrEqual(0);
      return { prompt, current: users[index]!, previous: users.slice(0, index).join("\n"), system: textOf(request!.body.system) };
    };
    const identity = ["你是 美化大师", "遵循项目视觉规范", "design-review", skillPath];
    const expectCard = ({ current, prompt }: Awaited<ReturnType<typeof send>>, purpose: string) => {
      expect(current).toContain(`${prompt}\n<system-reminder>`);
      for (const expected of [...identity, purpose, "</system-reminder>"]) expect(current).toContain(expected);
    };
    const first = await send("Bot role on first native request");
    expect(first.system).toContain("你是 美化大师");
    expectCard(first, bot.purpose);
    const unchanged = await send("Bot role on the next unchanged turn");
    expect(unchanged.previous).toContain(first.prompt);
    for (const expected of [...identity, bot.purpose]) {
      expect(unchanged.previous).toContain(expected);
      expect(unchanged.current).not.toContain(expected);
    }

    // No edit before resuming: the previous CLI's receipt alone must not suppress the first reminder.
    await host.shutdown();
    host = await boot();
    expectCard(await send("Bot role on revived native session"), bot.purpose);
    host.service.bots.save({ ...bot, purpose: "复核设计方案" }, bot.id);
    const edited = await send("Bot role after editing the current purpose");
    expectCard(edited, "复核设计方案");
    expect(edited.current).not.toContain(bot.purpose);
    await host.service.runtime.runCommand!(session.id, "compact", "");
    await vi.waitFor(() => {
      expect(host!.service.store.getSession(session.id)?.status).toBe("idle");
      expect(host!.service.store.findItems(session.id, "compaction", { state: "completed", trigger: "manual" })).toHaveLength(1);
    }, { timeout: 25_000 });
    expectCard(await send("Bot role after native compaction"), "复核设计方案");
  } finally {
    await host?.shutdown();
    vi.unstubAllEnvs();
    await mock.close();
    removeTempDir(root);
  }
}, 120_000);
