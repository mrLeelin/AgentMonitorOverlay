import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { DEFAULT_BOT_PREFERENCES, gorillaBoardSource, manualAssignment, type IntakeCenter, type BotAutoIntake, type ModelProfile } from "@amo-studio/protocol";
import { removeTempDir, startFakeAppServer } from "@amo-studio/testkit";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { GORILLA_BOARD_CREDENTIAL } from "../gorilla/board.js";
import { migrateIntake } from "./intake-center.js";
import * as recommendation from "./intake-recommend.js";
import { AUTO_INTAKE_RECHECK_MS } from "./plane-bot-auto-intake.js";
import { autoIntakeMatches, intakeBranch } from "../../plugins/packages/orders.js";

const rules = (change: Partial<BotAutoIntake>): BotAutoIntake => ({ enabled: true, projectIds: [], keywords: [], requesters: [], ...change });

it("only accepts an explicit standalone card branch when allowed", () => {
  const configured = rules({ startBranch: "develop", allowCardBranch: true });
  expect(intakeBranch(rules({}), "起始分支：other")).toBeUndefined();
  expect(intakeBranch(configured, "请看起始分支：test")).toBe("develop");
  expect(intakeBranch(configured, "说明\r\n 起始分支: release/1.0 ")).toBe("release/1.0");
  for (const text of ["起始分支：", "起始分支：amo/review/x", "起始分支：a\n起始分支：b", "起始分支：a b"]) expect(() => intakeBranch(configured, text)).toThrow();
});

it("matches a card only when every configured rule holds", () => {
  const card = { projectId: "pj_one", title: "修订 Release 说明", requester: "Zhang San" };
  expect(autoIntakeMatches(rules({}), card)).toBe(true);
  expect(autoIntakeMatches(rules({ projectIds: ["pj_two"] }), card)).toBe(false);
  expect(autoIntakeMatches(rules({ keywords: ["release", "热更"] }), card)).toBe(true);
  expect(autoIntakeMatches(rules({ keywords: ["热更"] }), card)).toBe(false);
  expect(autoIntakeMatches(rules({ requesters: ["zhang san"] }), card)).toBe(true);
  expect(autoIntakeMatches(rules({ requesters: ["Zhang"] }), card)).toBe(false);
  expect(autoIntakeMatches(rules({ requesters: ["Zhang San"] }), { ...card, requester: null })).toBe(false);
  expect(autoIntakeMatches(rules({ projectIds: ["pj_one"], keywords: ["说明"], requesters: ["别人"] }), card)).toBe(false);
});

async function setup() {
  const root = mkdtempSync(join(tmpdir(), "amo-studio-test-auto-intake-"));
  const repoDir = join(root, "repo");
  const store = new Store(join(root, "studio.db"));
  const profiles: ModelProfile[] = [{ id: "local", label: "测试模型", runtime: "codex", provider: null, model: "mock" }];
  const servers = new FakeServers(profiles);
  const runtime = new CodexRuntime({ store, servers, profiles });
  let storedKey: string | null = null;
  const credentials = {
    read: (id: string) => (id === GORILLA_BOARD_CREDENTIAL ? storedKey : null),
    write: (id: string, value: string) => { if (id === GORILLA_BOARD_CREDENTIAL) storedKey = value; },
  };
  const host = new HostService(store, runtime, profiles, { commonDir: join(root, "common"), credentials });
  const projectId = "pj_autointake", robot = { id: "rb_fixture", name: "AMO 机器人", kind: "robot" };
  const cards = [
    { id: "cd_releasenote", key: "#1", title: "修订发布说明", role: "todo", requester: "策划同学" },
    { id: "cd_searchjump", key: "#2", title: "修复搜索跳动", role: "todo", requester: "其他同事" },
    { id: "cd_buttonfix", key: "#3", title: "修复按钮样式", role: "todo", requester: "策划同学" },
    { id: "cd_alreadydoing", key: "#4", title: "发布热更", role: "doing", requester: "策划同学" },
  ];
  const calls: string[] = [];
  const network = globalThis.fetch;
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.origin !== "https://workbench.dxx.cn") return network(input, init);
    const path = url.pathname.replace("/ai/api/board/agent/", "");
    calls.push(`${init?.method ?? "GET"} ${path}`);
    if (path === "me") return Response.json({ robot: { id: robot.id, name: robot.name } });
    if (path === "projects") return Response.json({ projects: [{ id: projectId, name: "自动接单看板" }] });
    if (path === "tasks") return Response.json({ tasks: cards.map(({ id, role }) => ({ id, role })) });
    const [, id, action] = path.split("/");
    const card = cards.find((entry) => entry.id === id);
    if (!card) return new Response(null, { status: 404 });
    if (action === "claim") { card.role = "doing"; return Response.json({ id }); }
    return Response.json({
      project: { id: projectId, name: "自动接单看板" },
      card: { id: card.id, projectId, key: card.key, title: card.title, description: "起始分支：release/demo", role: card.role, assignee: robot, requester: { id: `us_${card.key}`, name: card.requester } },
      comments: [],
    });
  });
  onTestFinished(async () => {
    await host.teamTasks.pausePlugin();
    await host.retention.stop();
    host.removeAllListeners("event");
    await host.botLeads.flush();
    vi.spyOn(host.botLeads, "flush").mockResolvedValue();
    await servers.close();
    await host.internalPlugins.stop();
    fetchSpy.mockRestore();
    store.close();
    removeTempDir(root);
  });
  mkdirSync(repoDir);
  const git = (...args: string[]) => execFileSync("git", ["-C", repoDir, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], { windowsHide: true, stdio: "ignore" });
  git("init", "-q");
  writeFileSync(join(repoDir, "README.md"), "fixture\n", "utf8");
  git("add", "README.md");
  git("commit", "-qm", "initial");
  git("branch", "release/demo");
  servers.fakes.set("local", await startFakeAppServer({ script: (ctx) => {
    if (ctx.userText.startsWith('{"title":')) {
      const { candidates } = JSON.parse(ctx.userText) as { candidates: { id: string }[] };
      return ctx.agentMessage(JSON.stringify({ leadBotId: candidates[0]?.id ?? null }));
    }
    return ctx.agentMessage("已查看。");
  } }));
  host.config.updateSettings({ teamTasksEnabled: true });
  await host.teamTasks.gorilla.connect("gbk_test_gorilla_auto_intake_0123456789");
  const workspace = store.addWorkspace({ name: "AutoRepo", path: repoDir });
  const intake = vi.spyOn(host.teamTasks.planeBots, "intake");
  const auto = host.teamTasks.planeAutoIntake;
  // Rounds are run by hand below; the poke a rule change sends is only counted.
  const poke = vi.spyOn(host.teamTasks.poller, "poke").mockResolvedValue();
  const save = (name: string, autoIntake?: BotAutoIntake, workspaceId: string | null = workspace.id) => host.bots.save({ name, purpose: "接单", memory: "", workspaceId, profileId: "local", enabled: true,
    preferences: { ...DEFAULT_BOT_PREFERENCES, ...(autoIntake ? { autoIntake } : {}) } });
  const migrate = () => {
    store.deleteKv("team-board:intake-center");
    migrateIntake(host);
    host.publish({ type: "bots.changed" });
  };
  return { host, store, runtime, projectId, robot, cards, calls, workspace, intake, auto, poke, save, migrate };
}

it("alerts only after a second failed board read, keeps the alert during backoff and clears it on recovery", async () => {
  const { host, auto, save, migrate } = await setup();
  save("主控", rules({ keywords: ["不匹配"] }));
  migrate();
  const changed = vi.fn();
  host.on("event", (event) => { if (event.type === "gorilla.intake.changed") changed(); });
  const offline = new Error("offline");
  vi.spyOn(host.teamTasks.gorilla, "robotCards").mockRejectedValueOnce(offline).mockRejectedValueOnce(offline);
  const now = Date.now();
  await auto.check(now);
  await auto.check(now + 1000);
  expect(auto.view().persistentError).toBeUndefined();
  expect(changed).not.toHaveBeenCalled();
  await auto.check(now + AUTO_INTAKE_RECHECK_MS);
  await auto.check(now + AUTO_INTAKE_RECHECK_MS + 1000);
  expect(auto.view().persistentError).toContain("读取猩球看板失败");
  expect(changed).toHaveBeenCalledTimes(1);
  const identity = vi.spyOn(host.teamTasks.gorilla, "cachedIdentity").mockReturnValue({ id: "rb_other", name: "另一机器人" });
  expect(auto.view().persistentError).toBeUndefined();
  identity.mockRestore();
  await auto.check(now + 2 * AUTO_INTAKE_RECHECK_MS);
  expect(auto.view().persistentError).toBeUndefined();
  expect(changed).toHaveBeenCalledTimes(2);
});

it("clears repeated intake errors when the card leaves the board", async () => {
  const { cards, auto, save, migrate } = await setup();
  save("主控", rules({ keywords: ["搜索"], startBranch: "missing" }));
  migrate();
  const now = Date.now();
  await auto.check(now);
  expect(auto.view().persistentError).toBeUndefined();
  await auto.check(now + AUTO_INTAKE_RECHECK_MS);
  expect(auto.view().persistentError).toContain("#2 接单失败");
  cards[1]!.role = "doing";
  await auto.check(now + AUTO_INTAKE_RECHECK_MS + 1000);
  expect(auto.view().persistentError).toBeUndefined();
});

it("leaves a desktop intake to the person until the reservation expires, without backing off other cards", async () => {
  const { host, projectId, robot, cards, calls, workspace, auto, save, migrate } = await setup();
  const bot = save("主控", rules({}));
  migrate();
  const jobs = host.teamTasks.planeBots, first = cards[0]!.id, second = cards[1]!.id;
  const args = { projectId, robotId: robot.id, botId: bot.id, workspaceId: workspace.id, checkoutMode: "sparse" as const };
  await jobs.validateGorillaIntake(first, args);
  expect(jobs.manualIntakePending(gorillaBoardSource(projectId), first, robot.id)).toBe(true);
  expect(jobs.manualIntakePending(gorillaBoardSource(projectId), first, "rb_other")).toBe(false);
  expect(jobs.manualIntakePending(gorillaBoardSource("pj_other"), first, robot.id)).toBe(false);
  await auto.check();
  expect(calls.filter(c => c.endsWith("/claim"))).toEqual([`POST tasks/${second}/claim`]);
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31_000);
  try { await auto.check(); } finally { clock.mockRestore(); }
  expect(calls.filter(c => c.endsWith("/claim"))).toContain(`POST tasks/${first}/claim`);
  expect(auto.view().persistentError).toBeUndefined();
}, 30_000);

it("yields a poll already reading its final card to a validated desktop checkout choice", async () => {
  const { host, projectId, robot, cards, workspace, auto, save, migrate, store, calls } = await setup();
  save("自动主控", rules({ keywords: ["搜索"] }));
  const manual = save("手动主控");
  migrate();
  const jobs = host.teamTasks.planeBots, id = cards[1]!.id, source = gorillaBoardSource(projectId);
  const board = host.teamTasks.board, read = board.planeBotItem.bind(board);
  const choice = { workspaceId: workspace.id, botId: manual.id, startBranch: "release/demo", checkoutMode: "sparse" as const };
  vi.spyOn(board, "planeBotItem").mockImplementationOnce(async (...args) => {
    const detail = await read(...args);
    await jobs.validateGorillaIntake(id, { ...choice, projectId, robotId: robot.id });
    return detail;
  });
  await auto.check();
  expect(store.db.prepare("SELECT id FROM plane_bot_jobs").all()).toEqual([]);
  expect(calls.some(call => call.endsWith("/claim"))).toBe(false);
  expect(auto.view().lastCheck?.message ?? "").not.toContain("接单失败");
  const order = await jobs.intake(id, { ...choice, source, viewerId: robot.id });
  expect(order).toMatchObject(choice);
  expect(jobs.manualIntakePending(source, id, robot.id)).toBe(false);
  await auto.check();
  expect(calls.filter(c => c.endsWith("/claim"))).toEqual([`POST tasks/${id}/claim`]);
  expect((await jobs.forItem(id))?.checkoutMode).toBe("sparse");
}, 30_000);

it("takes matching Gorilla cards once, in Bot creation order, and rereads a skipped card only after the recheck window", async () => {
  const { host, cards, calls, workspace, intake, auto, poke, save, migrate } = await setup();
  // Without enabled rules the pass reads nothing from Gorilla.
  save("没有规则");
  calls.length = 0;
  await auto.check();
  expect(calls).toEqual([]);
  expect(poke).not.toHaveBeenCalled();

  // Saved rules are cleaned; a Bot without a project of its own never takes cards.
  expect(() => save("坏规则", rules({ projectIds: ["not-a-project"] }))).toThrow(/项目格式无效/);
  save("无项目", rules({}), null);
  const second = save("后建的 Bot", rules({ requesters: ["策划同学"] }));
  const firstRules = rules({ requesters: ["策划同学"], allowCardBranch: true, startBranch: "missing" });
  const first = save("先建的 Bot", firstRules);
  expect(first.preferences?.autoIntake).toEqual(firstRules);
  // Creation order decides, not the name: the older Bot "后建的 Bot" now only takes release notes.
  host.bots.save({ changes: { preferences: { ...second.preferences!, autoIntake: rules({ keywords: [" 发布 ", "发布"] }) } }, expectedFiles: {} }, second.id);
  expect(host.bots.list().find((bot) => bot.id === second.id)?.preferences?.autoIntake?.keywords).toEqual(["发布"]);
  migrate();
  expect(poke).toHaveBeenCalled();

  const now = Date.now();
  calls.length = 0;
  await auto.check(now);
  // One card per round, so the shared poller's other passes do not wait behind several Bot starts.
  expect(intake.mock.calls.map(([itemId, input]) => [itemId, input.botId, input.workspaceId])).toEqual([["cd_releasenote", second.id, workspace.id]]);
  await auto.check(now + 500);
  expect(intake.mock.calls.map(([itemId, input]) => [itemId, input.botId, input.workspaceId])).toEqual([
    ["cd_releasenote", second.id, workspace.id],
    ["cd_buttonfix", first.id, workspace.id],
  ]);
  // A card already in progress is never read; the unmatched one is read once.
  expect(intake.mock.calls[1]?.[1].startBranch).toBe("release/demo");
  expect(auto.status(first.id)?.message).toContain("已接单 #3");
  expect(calls.filter((call) => call.startsWith("GET tasks/cd_alreadydoing"))).toEqual([]);
  expect(calls.filter((call) => call === "GET tasks/cd_searchjump")).toHaveLength(1);
  // The project list is cached instead of being fetched every round.
  expect(calls.filter((call) => call === "GET projects")).toHaveLength(1);

  // Later rounds (and a restarted Host, since jobs are rows) neither retake cards nor reread the skipped one early,
  // even if the taken cards were moved back to 待办 on Gorilla.
  for (const card of cards) if (card.id === "cd_releasenote" || card.id === "cd_buttonfix") card.role = "todo";
  calls.length = 0;
  await auto.check(now + 1000);
  expect(intake).toHaveBeenCalledTimes(2);
  expect(calls.filter((call) => /^GET tasks\/cd_/u.test(call))).toEqual([]);
  await auto.check(now + AUTO_INTAKE_RECHECK_MS + 1000);
  expect(intake).toHaveBeenCalledTimes(2);
  expect(calls.filter((call) => /^GET tasks\/cd_/u.test(call))).toEqual(["GET tasks/cd_searchjump"]);
  const missing = save("未找到分支", rules({ startBranch: "missing" }));
  migrate();
  await auto.check(now + AUTO_INTAKE_RECHECK_MS + 2000);
  expect(auto.status(missing.id)?.message).toMatch(/#2 未接单.*missing.*不存在/);
  expect(calls).not.toContain("POST tasks/cd_searchjump/claim");
}, 20_000);

it("notifies open manual previews of binding changes while automatic intake is paused", async () => {
  const { auto, projectId, workspace, host } = await setup();
  const changed = vi.fn();
  host.on("event", event => { if (event.type === "gorilla.intake.changed") changed(); });
  const settings: IntakeCenter = { version: 2, enabled: false, assignments: [],
    scopes: [{ id: "bound", workspaceId: workspace.id, conditions: rules({ projectIds: [projectId], delivery: { branch: "release/demo", mode: "manual" } }) }] };
  auto.save({ revision: auto.view().revision, settings });
  expect(changed).toHaveBeenCalledOnce();
});

it("pins automatic handoff to the board's delivery settings ahead of a catch-all or a branch in the card", async () => {
  const { projectId, intake, auto, save, workspace } = await setup();
  const lead = save("交付主控");
  const delivery = { branch: "feature/merge", mode: "manual" } as const;
  const scopes = [{ id: "any", workspaceId: workspace.id, conditions: rules({ allowCardBranch: true }) },
    { id: "bound", workspaceId: workspace.id, conditions: rules({ projectIds: [projectId], delivery, keywords: ["搜索"] }) }];
  const settings: IntakeCenter = { version: 2, enabled: true, scopes,
    assignments: scopes.map(s => ({ ...manualAssignment(s.id), fallback: "fixed", botId: lead.id })) };
  const saved = auto.save({ revision: auto.view().revision, settings });
  expect(saved.settings.scopes[1]?.conditions).toMatchObject({ startBranch: delivery.branch, delivery });
  intake.mockRejectedValue(new Error("stop before checkout"));
  await auto.check();
  expect(intake).toHaveBeenCalledOnce();
  expect(intake.mock.calls[0]?.[0]).toBe("cd_searchjump");
  expect(intake.mock.calls[0]?.[1]).toMatchObject({ botId: lead.id, startBranch: delivery.branch, expectedDelivery: delivery });
});

it("adopts the previous order, pauses all automatic work, and never reimports old Bot rules after a center save", async () => {
  const { calls, auto, save, intake, migrate, workspace, host } = await setup();
  const old = save("旧规则", rules({ keywords: ["发布"], allowCardBranch: true, startBranch: "release/demo" }));
  migrate();
  const first = auto.view();
  expect(first.settings).toMatchObject({ enabled: true, scopes: [{ workspaceId: workspace.id, conditions: old.preferences?.autoIntake }], assignments: [{ botId: old.id, fallback: "fixed" }] });
  const paused = auto.save({ revision: first.revision, settings: { ...first.settings, enabled: false } });
  expect(paused.settings.scopes).toEqual(first.settings.scopes);
  expect(() => auto.save(first)).toThrow(/已变化/);
  save("后来的 Bot", rules({}));
  host.bots.save({ changes: { workspaceId: null }, expectedFiles: {} }, old.id);
  calls.length = 0;
  await auto.check();
  expect(calls).toEqual([]);
  const latest = auto.view();
  expect(latest.settings).toEqual(paused.settings);
  auto.save({ revision: latest.revision, settings: { ...latest.settings, enabled: true } });
  await auto.check();
  await auto.check();
  expect(intake).toHaveBeenCalledTimes(1);
  expect(intake.mock.calls[0]?.[1]).toMatchObject({ botId: old.id, startBranch: "release/demo" });
});

it("keeps intake off when saved center data cannot be read, even if a legacy Bot still has a catch-all rule", async () => {
  const { auto, save, store, calls } = await setup();
  save("旧规则", rules({}));
  store.setKv("team-board:intake-center", "{");
  const view = auto.view();
  expect(view.warning).toContain("已暂停");
  expect(view.settings.enabled).toBe(false);
  expect(view.settings.scopes).toEqual([]);
  calls.length = 0;
  await auto.check();
  expect(calls).toEqual([]);
  expect(auto.save(view).warning).toBeUndefined();
});

async function smartSetup() {
  const fixture = await setup();
  const { save, auto, projectId, runtime } = fixture;
  const dispatcher = save("调度", undefined, null);
  const lead = save("修复", rules({ keywords: ["发布"], allowCardBranch: true }));
  const fallback = save("搜索", undefined, null);
  const current = auto.view();
  const settings: IntakeCenter = {
    version: 2, enabled: true, scopes: [{ id: "work", workspaceId: fixture.workspace.id, conditions: rules({ projectIds: [projectId], requesters: ["其他同事"], startBranch: "release/demo" }) }],
    assignments: [{ ...manualAssignment("work"), fallback: "smart", dispatcherBotId: dispatcher.id, candidateBotIds: [fallback.id], routes: [{ keywords: ["发布"], botId: lead.id }] }],
  };
  const reply = vi.spyOn(runtime, "replyOnly");
  return { ...fixture, dispatcher, lead, fallback, settings, current, reply };
}

it("applies Studio admission before both keyword and smart routing, preserving the same project and branch", async () => {
  const { current, settings, auto, lead, fallback, intake, reply, calls, workspace } = await smartSetup();
  const update = (change: Partial<IntakeCenter["assignments"][number]>) => auto.save({
    revision: current.revision, settings: { ...settings, assignments: [{ ...settings.assignments[0]!, ...change }] },
  });
  expect(() => update({ dispatcherBotId: "deleted" })).toThrow(/重新选择/);
  expect(() => update({ candidateBotIds: [] })).toThrow(/请选择/);
  expect(() => update({ candidateBotIds: ["unknown"] })).toThrow(/重新选择/);
  expect(() => update({ routes: [{ botId: lead.id, keywords: [] }] })).toThrow(/关键词/);
  const changeScope = (change: Partial<BotAutoIntake>) => auto.save({ revision: auto.view().revision,
    settings: { ...settings, scopes: [{ ...settings.scopes[0]!, conditions: { ...settings.scopes[0]!.conditions, ...change } }] } });
  expect(() => changeScope({ projectIds: ["bad"] })).toThrow(/项目格式/);
  changeScope({ projectIds: ["pj_unlisted"] });
  await auto.check();
  changeScope({ keywords: ["完全不同的标题"] });
  await auto.check();
  expect(intake).not.toHaveBeenCalled();
  expect(reply).not.toHaveBeenCalled();
  changeScope({ requesters: [], keywords: ["发布"] });
  await auto.check();
  expect(intake.mock.calls[0]?.[1]).toMatchObject({ botId: lead.id, startBranch: "release/demo" });
  expect(reply).not.toHaveBeenCalled();
  changeScope({});
  await auto.check();
  await vi.waitFor(() => expect(auto.status(fallback.id)?.message).toContain("智能分配"), { timeout: 10000 });
  expect(JSON.parse(reply.mock.calls[0]![0].text)).toEqual({ title: "修复搜索跳动", candidates: [{ id: fallback.id, name: fallback.name, purpose: "接单" }] });
  expect(intake.mock.calls[1]?.[1]).toMatchObject({ botId: fallback.id, startBranch: "release/demo", workspaceId: workspace.id });
  await auto.check();
  expect(reply).toHaveBeenCalledTimes(1);
  expect(intake).toHaveBeenCalledTimes(2);
  expect(calls.filter((call) => call.endsWith("/claim"))).toEqual(["POST tasks/cd_releasenote/claim", "POST tasks/cd_searchjump/claim"]);
});

it("admits a matching card before any Bot exists and checks for reassignment before manual dispatch", async () => {
  const { auto, workspace, save, intake, cards, calls, projectId } = await setup();
  const settings: IntakeCenter = { version: 2, enabled: true, scopes: [{ id: "ui", workspaceId: workspace.id, conditions: rules({ projectIds: [projectId], keywords: ["按钮"] }) }], assignments: [] };
  auto.save({ revision: auto.view().revision, settings });
  await auto.check();
  expect(auto.view().pending.map((entry) => entry.key)).toEqual(["#3"]);
  expect(intake).not.toHaveBeenCalled();
  const bot = save("临时主控", undefined, null);
  await auto.check();
  const { revision, pending } = auto.view();
  cards[2]!.role = "doing";
  await expect(auto.assign({ revision, botId: bot.id, id: pending[0]!.id })).rejects.toThrow(/已变更/);
  expect(auto.view().pending).toEqual([]);
  expect(calls.filter((call) => call.endsWith("/claim"))).toEqual([]);
});

it("refuses to disable orders with a pending assignment and resumes without adding observers", async () => {
  const { auto, workspace, host, cards, calls, projectId } = await setup();
  const settings: IntakeCenter = { version: 2, enabled: true,
    scopes: [{ id: "ui", workspaceId: workspace.id, conditions: rules({ projectIds: [projectId], keywords: ["按钮"] }) }], assignments: [] };
  auto.save({ revision: auto.view().revision, settings });
  await auto.check();
  expect(auto.view().pending.map(entry => entry.key)).toEqual(["#3"]);
  expect(host.teamTasks.pluginBusy()).toBe(true);
  await expect(host.internalPlugins.change("orders", { action: "disable" })).rejects.toThrow(/仍有任务或资源在使用/);
  cards[2]!.role = "doing";
  await auto.check(Date.now() + AUTO_INTAKE_RECHECK_MS + 1);
  expect(auto.view().pending).toEqual([]);
  await vi.waitFor(() => expect(host.teamTasks.pluginBusy()).toBe(false));
  const observers = host.listenerCount("event");
  const poller = host.teamTasks.poller;
  await host.internalPlugins.change("orders", { action: "disable" });
  cards[2]!.role = "todo";
  calls.length = 0;
  await auto.check();
  expect(calls).toEqual([]);
  expect(poller.running).toBe(false);
  expect(() => host.teamTasks).toThrow(/未启用团队工单/);
  await host.internalPlugins.change("orders", { action: "enable" });
  expect(host.listenerCount("event")).toBe(observers);
  await auto.check(Date.now() + 2 * AUTO_INTAKE_RECHECK_MS + 1);
  expect(auto.view().pending.map(entry => entry.key)).toEqual(["#3"]);
});

it("applies Studio priority then internal priority, independently of Bot creation order and defaults", async () => {
  const { settings, current, lead, fallback, auto, intake, workspace, reply } = await smartSetup();
  const conditions = rules({ keywords: ["发布"], startBranch: "release/demo" });
  const work = { id: "work", conditions, workspaceId: workspace.id };
  const routes = [{ keywords: ["说明"], botId: fallback.id }, { keywords: ["发布"], botId: lead.id }];
  auto.save({ revision: current.revision, settings: { ...settings,
    scopes: [work, { ...work, id: "other", conditions: rules({ keywords: ["发布"], startBranch: "missing" }) }],
    assignments: [{ ...settings.assignments[0]!, routes }, { ...manualAssignment("other"), fallback: "fixed", botId: lead.id }],
  } });
  await auto.check();
  expect(intake.mock.calls[0]?.[1]).toMatchObject({ botId: fallback.id, workspaceId: workspace.id, startBranch: "release/demo" });
  expect(reply).not.toHaveBeenCalled();
});

it("keeps an inconclusive recommendation for manual assignment without re-sending an unchanged title", async () => {
  const { settings, current, auto, reply, intake, lead, workspace, host } = await smartSetup();
  const changed = vi.fn();
  host.on("event", (event) => { if (event.type === "gorilla.intake.changed") changed(); });
  reply.mockResolvedValue('{"leadBotId":null}');
  auto.save({ revision: current.revision, settings });
  // Saving the binding refreshes manual previews independently of changes to the pending list.
  expect(changed).toHaveBeenCalledOnce();
  changed.mockClear();
  const now = Date.now();
  await auto.check(now);
  await vi.waitFor(() => expect(auto.view().pending).toHaveLength(1));
  await auto.check(now + AUTO_INTAKE_RECHECK_MS + 1);
  expect(reply).toHaveBeenCalledTimes(1);
  const { revision, pending } = auto.view();
  expect(changed).toHaveBeenCalledTimes(1);
  await auto.assign({ id: pending[0]!.id, botId: lead.id, revision });
  expect(changed).toHaveBeenCalledTimes(2);
  expect(intake.mock.calls[0]?.[1]).toMatchObject({ botId: lead.id, workspaceId: workspace.id, startBranch: "release/demo" });
});

it("migrates saved v1 rules in creation order and freezes their project even after the Bot changes", async () => {
  const { store, auto, save, workspace, host, projectId, intake } = await setup();
  const a = save("甲"), b = save("乙");
  store.setKv("team-board:intake-center", JSON.stringify({ enabled: true,
    rules: [{ botId: b.id, conditions: rules({}) }, { botId: a.id, conditions: rules({ keywords: ["发布"], startBranch: "release/demo" }) }],
    dispatch: { enabled: true, dispatcherBotId: a.id, projectIds: [projectId], candidateBotIds: [a.id, b.id], requesters: ["其他同事"] } }));
  migrateIntake(host);
  const before = auto.view().settings;
  expect(before.assignments.map((a) => a.fallback)).toEqual(["fixed", "fixed", "smart"]);
  expect(before.scopes[0]).toMatchObject({ workspaceId: workspace.id, conditions: { keywords: ["发布"] } });
  host.bots.save({ changes: { workspaceId: null }, expectedFiles: {} }, a.id);
  migrateIntake(host);
  expect(auto.view().settings).toEqual(before);
  await auto.check();
  expect(intake.mock.calls[0]?.[1]).toMatchObject({ botId: a.id, workspaceId: workspace.id, startBranch: "release/demo" });
});

it.each(["pause", "edit", "manual", "changed card", "disable bot", "stop"])("drops an outstanding recommendation after %s", async (scenario) => {
  const { current, settings, auto, fallback, lead, host, cards, calls, intake, robot, workspace, projectId, store } = await smartSetup();
  const saved = auto.save({ revision: current.revision, settings });
  let resolve!: (lead: string) => void;
  const pending = new Promise<string>((done) => { resolve = done; });
  const recommend = vi.spyOn(recommendation, "recommendLead").mockReturnValue(pending);
  onTestFinished(() => { recommend.mockRestore(); });
  await auto.check();
  await auto.check();
  expect(recommend).toHaveBeenCalledTimes(1);
  expect(recommend.mock.calls[0]?.[3]).toBe(cards[1]!.title);
  if (scenario === "pause") {
    auto.save({ revision: saved.revision, settings: { ...saved.settings, enabled: false } });
    expect(recommend.mock.calls[0]?.[4]?.aborted).toBe(true);
    auto.save({ revision: auto.view().revision, settings: saved.settings });
  }
  if (scenario === "edit") auto.save({ revision: saved.revision, settings: { ...settings, scopes: [{ ...settings.scopes[0]!, conditions: rules({ requesters: ["其他人"] }) }] } });
  if (scenario === "disable bot") host.bots.save({ changes: { enabled: false }, expectedFiles: {} }, fallback.id);
  if (scenario === "manual") await host.teamTasks.planeBots.intake(cards[1]!.id, { source: gorillaBoardSource(projectId), viewerId: robot.id, workspaceId: workspace.id, botId: lead.id });
  if (scenario === "changed card") cards[1]!.requester = "别人";
  if (scenario === "stop") host.teamTasks.poller.stop();
  resolve(fallback.id);
  await pending;
  if (scenario === "manual") expect(auto.view().lastCheck?.message).toContain("已接走");
  if (scenario === "changed card") await vi.waitFor(() => expect(auto.status(fallback.id)?.message).toContain("已变更"), { timeout: 5000 });
  else expect(intake).toHaveBeenCalledTimes(scenario === "manual" ? 1 : 0);
  expect(store.db.prepare("SELECT bot_id FROM plane_bot_jobs").all()).toEqual(scenario === "manual" ? [{ bot_id: lead.id }] : []);
  expect(calls.filter((call) => call.endsWith("/claim"))).toHaveLength(scenario === "manual" ? 1 : 0);
});

it("rechecks the master switch after git and the final remote read, before persisting any job", async () => {
  const { auto, host, save, store, calls, migrate } = await setup();
  save("主控", rules({}));
  migrate();
  const { revision, settings } = auto.view();
  const read = host.teamTasks.gorilla.readCardForRobot.bind(host.teamTasks.gorilla);
  const spy = vi.spyOn(host.teamTasks.gorilla, "readCardForRobot").mockImplementation(async (...args) => {
    const result = await read(...args);
    if (spy.mock.calls.length === 2) auto.save({ revision, settings: { ...settings, enabled: false } });
    return result;
  });
  await auto.check();
  expect(spy).toHaveBeenCalledTimes(2);
  expect(store.db.prepare("SELECT * FROM plane_bot_jobs").all()).toEqual([]);
  expect(calls.some((call) => call.endsWith("/claim"))).toBe(false);
});
