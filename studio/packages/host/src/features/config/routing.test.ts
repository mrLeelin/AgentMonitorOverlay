import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS } from "../../store/migrations.js";
import { DEFAULT_ROUTING_BEHAVIORS, type ModelProfile, type ProfileChoices, type RoutingConfig } from "@amo-studio/protocol";
import { removeTempDir, startFakeAppServer } from "@amo-studio/testkit";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { checkRoutingConfig, defaultRoutingConfig, readRoutingConfig, ROUTING_CONFIG_KEY } from "./routing.js";
import { generateRoutingGroup } from "./routing-ai.js";
import { formatLeadRoutingGuide, sessionRoutes, resolveRouteAssignment, type RoutingHostLike } from "./routing-resolve.js";

const profiles: ModelProfile[] = [
  { id: "p-claude", label: "Claude", runtime: "claude", provider: "anthropic", model: null },
  { id: "p-codex", label: "Dxx_Codex", runtime: "codex", provider: "openai", model: null },
  { id: "p-ds", label: "DeepSeek", runtime: "deepseek", provider: "deepseek", model: null },
  { id: "p-off", label: "Offline", runtime: "codex", provider: "openai", model: null, unavailable: "未登录" },
];

describe("routingConfig validation and resolution", () => {
  it.each([55, 62])("keeps retired settings inert across a real v%i schema upgrade and reopen", (version) => {
    const dir = mkdtempSync(join(tmpdir(), "amo-studio-test-routing-"));
    const path = join(dir, "studio.db");
    const legacy = JSON.stringify([{ name: "old", profileId: "p-codex", model: null, fast: true, effort: "high", permission: "full" }]);
    try {
      const db = new DatabaseSync(path);
      try {
        db.exec("PRAGMA foreign_keys = OFF; CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
        const record = db.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)");
        const at = new Date().toISOString();
        for (const [index, migration] of MIGRATIONS.slice(0, version).entries()) {
          db.exec(typeof migration === "string" ? migration : migration.sql);
          record.run(index + 1, at);
        }
        const put = db.prepare("INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)");
        put.run("settings:subsession-notes", legacy, at);
        put.run("subsession-setup:old-session", legacy, at);
        put.run(ROUTING_CONFIG_KEY, JSON.stringify({ defaultGroupId: "old", behaviors: [], groups: [
          { id: "old", name: "已有组", lanes: [{ id: "lane", profileId: "p-codex", model: null, behaviorIds: [], isFallback: true }] },
        ] }), at);
      } finally { db.close(); }
      for (let run = 0; run < 2; run++) {
        const store = new Store(path);
        try {
          expect(store.schemaVersion()).toBe(MIGRATIONS.length);
          expect(store.getKv("settings:subsession-notes")?.value).toBe(legacy);
          expect(store.getKv("subsession-setup:old-session")?.value).toBe(legacy);
          expect(sessionRoutes({ store, profiles }, "old-session", false)).toMatchObject({
            group: { id: "old" }, routes: [{ route: "fallback", profileId: "p-codex", effort: null, fast: null }],
          });
        } finally { store.close(); }
      }
    } finally { removeTempDir(dir); }
  });

  it("provides default shared behaviors when unset", () => {
    const cfg = readRoutingConfig(undefined);
    expect(cfg.behaviors.length).toBe(DEFAULT_ROUTING_BEHAVIORS.length);
    expect(cfg.groups).toEqual([]);
    expect(cfg.defaultGroupId).toBeNull();
    expect(cfg.askOnUpgrade).toBe(true);
  });

  it("enforces mutually exclusive behaviors per group, unique group names, and fallback lane", () => {
    const raw: RoutingConfig = {
      behaviors: [
        { id: "b1", key: "plan", name: "方案拆解", description: "架构设计" },
        { id: "b2", key: "code", name: "常规开发", description: "写代码" },
      ],
      groups: [{
        id: "g1",
        name: "多模型合作组",
        lanes: [
          { id: "l1", profileId: "p-claude", model: "opus", effort: "high", fast: false, behaviorIds: ["b1"] },
          // b1 duplicated in second lane must be deduplicated cleanly
          { id: "l2", profileId: "p-codex", model: null, behaviorIds: ["b1", "b2"] },
        ],
      }],
      defaultGroupId: "g1",
      askOnUpgrade: false,
    };
    const checked = checkRoutingConfig(raw, profiles);
    expect(checked.groups[0]!.lanes[0]!.isFallback).toBe(true);
    expect(checked.groups[0]!.lanes[1]!.behaviorIds).toEqual(["b2"]);
    expect(checked.defaultGroupId).toBe("g1");
    expect(checked.askOnUpgrade).toBe(false);

    expect(() => checkRoutingConfig({ ...raw, groups: [raw.groups[0], { ...raw.groups[0], id: "g2" }] }, profiles)).toThrow(/重复/);
    expect(() => checkRoutingConfig({ ...raw, groups: [{ id: "g1", name: "Bad", lanes: [{ id: "l1", profileId: "nope", model: null, behaviorIds: [] }] }] }, profiles)).toThrow(/未知的模型渠道/);
  });

  it("resolves route assignments with fallback on unknown route or unavailable profile without inheriting retired sub-session defaults", () => {
    const config: RoutingConfig = {
      behaviors: [
        { id: "b1", key: "plan", name: "架构拆解", description: "方案设计" },
        { id: "b2", key: "offline_work", name: "离线测试", description: "走不可用渠道" },
      ],
      groups: [{
        id: "g1",
        name: "测试组",
        lanes: [
          { id: "l1", profileId: "p-claude", model: "claude-opus", effort: "high", behaviorIds: ["b1"] },
          { id: "l2", profileId: "p-off", model: null, behaviorIds: ["b2"] },
          { id: "l3", profileId: "p-codex", model: null, isFallback: true, behaviorIds: [] },
        ],
      }],
      defaultGroupId: "g1",
    };
    const kvMap = new Map<string, string>([
      [ROUTING_CONFIG_KEY, JSON.stringify(config)],
      ["settings:subsession-notes", JSON.stringify([{ profileId: "p-codex", model: null, note: "默认", effort: "medium", fast: true }])],
    ]);
    const host: RoutingHostLike = {
      store: { getKv: (k: string) => (kvMap.has(k) ? { key: k, value: kvMap.get(k)!, updatedAt: "" } : undefined) } as unknown as RoutingHostLike["store"],
      profiles,
    };
    const g = config.groups[0]!;
    const hit = resolveRouteAssignment(host, g, "plan");
    expect(hit).toMatchObject({ profileId: "p-claude", model: "claude-opus", effort: "high", routeKey: "plan" });

    // An old global profile note must not change the group.
    const degraded = resolveRouteAssignment(host, g, "offline_work");
    expect(degraded).toMatchObject({ profileId: "p-codex", model: null });
    expect(degraded?.effort).toBeUndefined();
    expect(degraded?.fast).toBeUndefined();

    const fb = resolveRouteAssignment(host, g, "fallback");
    expect(fb).toMatchObject({ profileId: "p-codex", routeKey: "fallback" });

    expect(() => resolveRouteAssignment(host, g, "", { strict: true })).toThrow(/测试组.*须指定 route.*"plan".*"fallback"/);
    expect(() => resolveRouteAssignment(host, g, "unknown_route", { strict: true })).toThrow(/测试组.*不包含路线「unknown_route」.*"plan".*"fallback"/);
    expect(resolveRouteAssignment(host, g, "plan", { strict: true })).toMatchObject({ profileId: "p-claude", model: "claude-opus", effort: "high", routeKey: "plan" });
    expect(resolveRouteAssignment(host, g, "fallback", { strict: true })).toMatchObject({ profileId: "p-codex", routeKey: "fallback" });

    const guide = formatLeadRoutingGuide(host, g).join("\n");
    expect(guide).toContain("主控派工组「测试组」");
    expect(guide).toContain('route: "plan"');
    expect(guide).toContain('route: "fallback"');
  });
});

describe("behaviors handed to Bots (Bot 持卡 step 4, 2026-12-11)", () => {
  const behaviors = [{ id: "b-ui", key: "ui", name: "复杂 UI", description: "界面" }, { id: "b-code", key: "code", name: "常规开发", description: "" }];
  const lane = { id: "l1", profileId: "p-codex", model: null, isFallback: true, behaviorIds: ["b-code"] };

  function withBots(run: (service: HostService, botId: string) => void) {
    const store = new Store(":memory:");
    const service = new HostService(store, new CodexRuntime({ store, servers: new FakeServers(profiles), profiles }), profiles);
    try {
      run(service, service.bots.save({ name: "UI 助手", purpose: "做界面", memory: "", workspaceId: null, profileId: "p-claude", model: "opus", enabled: true }).id);
    } finally {
      store.close();
    }
  }
  const save = (service: HostService, group: Record<string, unknown>) => service.config.updateSettings({ routingConfig: { behaviors, groups: [{ id: "g1", name: "界面组", ...group }], defaultGroupId: "g1" } as RoutingConfig });

  it("saves a Bot route and refuses a behavior in two places, no lane, or a deleted Bot", () => withBots((service, botId) => {
    save(service, { lanes: [lane], botRoutes: [{ behaviorId: "b-ui", botId }] });
    expect(service.config.routingConfig().groups[0]!.botRoutes).toEqual([{ behaviorId: "b-ui", botId }]);
    expect(() => save(service, { lanes: [lane], botRoutes: [{ behaviorId: "b-code", botId }] })).toThrow("「常规开发」同时放在了模型列和交给 Bot");
    expect(() => save(service, { lanes: [], botRoutes: [{ behaviorId: "b-ui", botId }] })).toThrow("至少一个模型列");
    expect(() => save(service, { lanes: [lane], botRoutes: [{ behaviorId: "b-ui", botId: "nope" }] })).toThrow("不存在或已删除");
    // A disabled Bot still saves; the guide and dispatch say it cannot take the card.
    service.bots.save({ name: "UI 助手", purpose: "做界面", memory: "", workspaceId: null, profileId: "p-claude", model: "opus", enabled: false }, botId);
    save(service, { lanes: [lane], botRoutes: [{ behaviorId: "b-ui", botId }] });
  }));

  it("does not shadow a Bot route key with a model behavior's display name", () => withBots((service, botId) => {
    save(service, { lanes: [lane], botRoutes: [{ behaviorId: "b-ui", botId }] });
    const config = service.config.routingConfig();
    config.behaviors.find(b => b.id === "b-code")!.name = "ui";
    service.config.updateSettings({ routingConfig: config });
    expect(resolveRouteAssignment(service, config.groups[0]!, "ui", { strict: true })).toMatchObject({ botId, routeKey: "ui" });
  }));

  it("resolves a Bot route to its Bot and shows it in the lead's guide", () => withBots((service, botId) => {
    save(service, { lanes: [lane], botRoutes: [{ behaviorId: "b-ui", botId }] });
    const group = service.config.routingConfig().groups[0]!;
    expect(resolveRouteAssignment(service, group, "ui", { strict: true })).toMatchObject({ botId, routeKey: "ui", profileId: "p-codex" });
    expect(resolveRouteAssignment(service, group, "code", { strict: true })?.botId).toBeUndefined();
    const guide = formatLeadRoutingGuide(service, group).join("\n");
    expect(guide).toContain('route: "ui"（复杂 UI） → 交给 Bot「UI 助手」（Claude · opus）');
    expect(guide).toContain("holderBotId: null");
    service.bots.save({ name: "UI 助手", purpose: "做界面", memory: "", workspaceId: null, profileId: "p-claude", model: "opus", enabled: false }, botId);
    expect(formatLeadRoutingGuide(service, group).join("\n")).toContain("【Bot 不可用：Bot「UI 助手」已停用】");
  }));

  it("marks a route whose Bot is off the lead's project 可接卡 list", () => withBots((service, botId) => {
    save(service, { lanes: [lane], botRoutes: [{ behaviorId: "b-ui", botId }] });
    const group = service.config.routingConfig().groups[0]!;
    const ws = service.store.addWorkspace({ path: "E:/nowhere/alpha", name: "alpha" });
    const other = service.bots.save({ name: "别的 Bot", purpose: "做后台", memory: "", workspaceId: null, profileId: "p-claude", model: "opus", enabled: true }).id;
    service.projects.updateWorkspace(ws.id, { allowedBotIds: [other] });
    expect(formatLeadRoutingGuide(service, group, false, ws.id).join("\n")).toContain(`【Bot 不可用：项目「${ws.name}」的可接卡 Bot 名单里没有它】`);
    expect(formatLeadRoutingGuide(service, group).join("\n")).not.toContain("可接卡");
    service.projects.updateWorkspace(ws.id, { allowedBotIds: [botId, other] });
    expect(formatLeadRoutingGuide(service, group, false, ws.id).join("\n")).not.toContain("可接卡");
  }));

  it("lets AI generation hand behaviors only to the Bots it was given", async () => {
    const generator = profiles[1]!;
    const catalogs = new Map<string, ProfileChoices>([[generator.id, { profileId: generator.id, models: [{ id: "m", label: "M", efforts: [], isDefault: true }], permissions: [], defaultPermission: "", source: "cli" }]]);
    const aiLane = { profileId: generator.id, model: null, isFallback: true, behaviorIds: ["b-code"] };
    const run = (botRoutes: unknown) => generateRoutingGroup({
      prompt: "UI 交给 Bot", target: undefined, behaviors, bots: [{ id: "bot-ui", name: "UI 助手", purpose: "做界面", profileId: "p-claude", model: "opus" }],
      profiles: [generator], catalogs, generator, replyOnly: async () => JSON.stringify({ name: "界面组", lanes: [aiLane], botRoutes }),
    });
    await expect(run([{ behaviorId: "b-ui", botId: "bot-ui" }])).resolves.toMatchObject({ botRoutes: [{ behaviorId: "b-ui", botId: "bot-ui" }] });
    await expect(run([{ behaviorId: "b-ui", botId: "invented" }])).rejects.toThrow("不在可用的 Bot 里");
    await expect(run([{ behaviorId: "b-code", botId: "bot-ui" }])).rejects.toThrow("同时分给了模型列和 Bot");
  });
});

describe("AI routing generation", () => {
  const generator = profiles[1]!;
  const behaviors = defaultRoutingConfig().behaviors;
  const lane = { profileId: generator.id, model: "fake-model", effort: "high", fast: true, isFallback: true, behaviorIds: ["beh-review"] };
  const catalogs = new Map<string, ProfileChoices>([[generator.id, {
    profileId: generator.id, models: [{ id: "fake-model", label: "Fake", efforts: ["high"], isDefault: true }],
    permissions: [], defaultPermission: "", source: "cli",
  }]]);

  it("uses a real isolated runtime turn and returns the configured channel's output", async () => {
    const store = new Store(":memory:");
    const servers = new FakeServers([generator]);
    const service = new HostService(store, new CodexRuntime({ store, servers, profiles: [generator] }), [generator]);
    const prompt = "共用一个模型，只分配审查，临时配置叫发布守门";
    let sent = "";
    const fake = await startFakeAppServer({ script: (ctx) => {
      sent = ctx.userText;
      return ctx.agentMessage(JSON.stringify({ name: "发布守门", lanes: [lane] }));
    } });
    servers.fakes.set(generator.id, fake);
    try {
      const before = service.config.routingConfig();
      const result = await service.config.generateRouting({ prompt, mode: "new", profileId: generator.id });
      expect(JSON.parse(sent)).toMatchObject({ prompt, behaviors, channels: [{ id: generator.id, models: expect.arrayContaining([expect.objectContaining({ id: "fake-model" })]) }] });
      expect(result).toMatchObject({ name: "发布守门", lanes: [lane], generatedBy: { profileId: generator.id, model: "fake-model" } });
      expect(fake.calls.filter((call) => call.method === "thread/start").map((call) => call.params))
        .toMatchObject([{ ephemeral: true, sandbox: "read-only", model: "fake-model", config: { "tools.update_plan.enabled": false } }]);
      expect(service.config.routingConfig()).toEqual(before);
      expect(store.listSessions()).toEqual([]);
    } finally {
      await servers.close();
      store.close();
    }
  });

  it.each([
    { lanes: [{ ...lane, model: "invented" }], reason: "不在渠道目录" },
    { lanes: [{ ...lane, effort: "ultra" }], reason: "不支持强度" },
    { lanes: [lane], reason: "不支持 Fast" },
    { lanes: [{ ...lane, fast: false, isFallback: false }], reason: "主力兜底列" },
    { lanes: [{ ...lane, fast: false }, { ...lane, fast: false, isFallback: false }], reason: "被分配给了多个模型列" },
    { lanes: [{ ...lane, fast: false, behaviorIds: ["invented"] }], reason: "不在公用行为池" },
  ])("rejects model output that violates the routing catalog ($reason)", async ({ lanes, reason }) => {
    await expect(generateRoutingGroup({
      prompt: "安排当前行为", target: undefined, behaviors, profiles: [generator], catalogs, generator,
      replyOnly: async () => JSON.stringify({ name: "自定义派工", lanes }),
    })).rejects.toThrow(reason);
  });
});
