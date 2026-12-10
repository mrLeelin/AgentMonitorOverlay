import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { DEFAULT_BOT_PREFERENCES, type BotAutoIntake, type ModelProfile } from "@amo-studio/protocol";
import { removeTempDir, startFakeAppServer } from "@amo-studio/testkit";
import { CodexRuntime } from "../../runtime/codex/codex-runtime.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { GORILLA_BOARD_CREDENTIAL } from "../gorilla/board.js";
import { AUTO_INTAKE_RECHECK_MS, autoIntakeMatches } from "./plane-bot-auto-intake.js";

const rules = (change: Partial<BotAutoIntake>): BotAutoIntake => ({ enabled: true, projectIds: [], keywords: [], requesters: [], ...change });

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

it("takes matching Gorilla cards once, in Bot creation order, and rereads a skipped card only after the recheck window", async () => {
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
      card: { id: card.id, projectId, key: card.key, title: card.title, description: card.title, role: card.role, assignee: robot, requester: { id: `us_${card.key}`, name: card.requester } },
      comments: [],
    });
  });
  try {
    execFileSync("cmd", ["/c", "mkdir", repoDir], { windowsHide: true });
    const git = (...args: string[]) => execFileSync("git", ["-C", repoDir, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], { windowsHide: true, stdio: "ignore" });
    git("init", "-q");
    writeFileSync(join(repoDir, "README.md"), "fixture\n", "utf8");
    git("add", "README.md");
    git("commit", "-qm", "initial");
    servers.fakes.set("local", await startFakeAppServer({ script: (ctx) => ctx.agentMessage("已查看。") }));
    host.config.updateSettings({ teamTasksEnabled: true });
    await host.teamTasks.gorilla.connect("gbk_test_gorilla_auto_intake_0123456789");
    const workspace = store.addWorkspace({ name: "AutoRepo", path: repoDir });
    const intake = vi.spyOn(host.teamTasks.planeBots, "intake");
    const auto = host.teamTasks.planeAutoIntake;
    // Rounds are run by hand below; the poke a rule change sends is only counted.
    const poke = vi.spyOn(host.teamTasks.poller, "poke").mockResolvedValue();

    // Without enabled rules the pass reads nothing from Gorilla.
    const save = (name: string, autoIntake?: BotAutoIntake, workspaceId: string | null = workspace.id) => host.bots.save({ name, purpose: "接单", memory: "", workspaceId, profileId: "local", enabled: true,
      preferences: { ...DEFAULT_BOT_PREFERENCES, ...(autoIntake ? { autoIntake } : {}) } });
    save("没有规则");
    calls.length = 0;
    await auto.check();
    expect(calls).toEqual([]);
    expect(poke).not.toHaveBeenCalled();

    // Saved rules are cleaned; a Bot without a project of its own never takes cards.
    expect(() => save("坏规则", rules({ projectIds: ["not-a-project"] }))).toThrow(/项目格式无效/);
    save("无项目", rules({}), null);
    const second = save("后建的 Bot", rules({ requesters: ["策划同学"] }));
    const first = save("先建的 Bot", rules({ requesters: ["策划同学"] }));
    expect(first.preferences?.autoIntake).toEqual(rules({ requesters: ["策划同学"] }));
    // Creation order decides, not the name: the older Bot "后建的 Bot" now only takes release notes.
    host.bots.save({ changes: { preferences: { ...second.preferences!, autoIntake: rules({ keywords: [" 发布 ", "发布"] }) } }, expectedFiles: {} }, second.id);
    expect(host.bots.list().find((bot) => bot.id === second.id)?.preferences?.autoIntake?.keywords).toEqual(["发布"]);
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
  } finally {
    host.teamTasks.planeBots.stopRecoveryRetries();
    await host.teamTasks.planeBots.stopWorktreeReclamation();
    host.removeAllListeners("event");
    await host.botLeads.flush();
    vi.spyOn(host.botLeads, "flush").mockResolvedValue();
    await servers.close();
    fetchSpy.mockRestore();
    store.close();
    removeTempDir(root);
  }
});
