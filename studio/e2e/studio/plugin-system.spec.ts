import { mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";
import { startHost, StaticCredentialReader } from "@amo-studio/host";
import { DEFAULT_BOT_PREFERENCES, GORILLA_BOARD_PATH, manualAssignment, type GorillaChatPolicy, type IntakeCenterView, type StudioSettings } from "@amo-studio/protocol";
import { listenInStudioRange, removeTempDir } from "@amo-studio/testkit";
import { launchStudio, settlePaint, studioRoot, type Studio } from "../support/studio.js";
import { selectSettingsPage } from "../support/settings.js";

const hubPath = "/api/v1/agent-hub/agent/v1";
const profileId = "codex-fixture";
const samples = [
  {
    bot: "文档核对 Bot", avatar: "A1", concurrency: 2, receives: true, intake: true, orderDays: 7, frameDays: 3,
    key: "gbk_plugin_system_alpha_012345678900", board: "甲看板机器人", projects: ["甲文档"],
    tickets: [{ id: "cd_fixturealpha", key: "FIX-11", title: "核对发布说明" }],
    pair: "DEMO-1001", chat: "甲聊天机器人", description: "核对发布文档", tags: ["文档"], rules: "只查看验收目录",
    turn: { input: 100, cachedInput: 30, output: 12 }, total: ["70", "30", "12", "112", "100%", "1"],
  },
  {
    bot: "项目核对 Bot", avatar: "B1", concurrency: 5, receives: false, intake: false, orderDays: 30, frameDays: 90,
    key: "gbk_plugin_system_beta_987654321000", board: "乙看板机器人", projects: ["乙文档", "乙客户端"],
    tickets: [{ id: "cd_fixturebeta", key: "FIX-27", title: "核对打包选项" }, { id: "cd_fixturegamma", key: "FIX-28", title: "核对资源清单" }],
    pair: "DEMO-2002", chat: "乙聊天机器人", description: "核对客户端与文档", tags: ["客户端", "计划"], rules: "仅核对本地项目",
    turn: { input: 240, cachedInput: 80, output: 48 }, total: ["230", "110", "60", "400", "100%", "2"],
  },
] as const;
type Sample = (typeof samples)[number];
type Plugin = "gorilla" | "orders" | "chat" | "unity" | "usage";
const projectIdFor = (sample: number, project: number) => `pj_fixture${sample}${project}`;

async function localPlatform() {
  const owner = { id: "fixture-owner" };
  const groups = [{ id: "source-group", kind: "group", name: "插件验收群" }, { id: "target-group", kind: "group", name: "本地审批群" }];
  const agent = (index: number) => ({ id: "ag_fixture_" + index, name: samples[index]!.chat, owner });
  const events: unknown[] = [];
  const polls = { events: 0, boardPage: 0 };
  const server = createServer(async (request, response) => {
    const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    const json = (data: unknown, status = 200) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
    if (path === "/ai/api/board/me") return json({ visible: true });
    if (path === GORILLA_BOARD_PATH) {
      polls.boardPage++;
      return response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end("<h1>隔离猩球看板</h1>");
    }
    if (path.startsWith("/ai/api/board/agent/")) {
      const index = samples.findIndex(sample => request.headers.authorization === `Bearer ${sample.key}`);
      const sample = samples[index];
      if (!sample) return json({}, 401);
      const robot = { id: "rb_fixture_" + index, name: sample.board, kind: "robot" };
      const projects = sample.projects.map((name, i) => ({ id: projectIdFor(index, i), name }));
      const project = projects[0]!;
      if (path.endsWith("/me")) return json({ robot });
      if (path.endsWith("/projects")) return json({ projects });
      if (path.endsWith("/tasks")) {
        const projectId = new URL(request.url!, "http://127.0.0.1").searchParams.get("project");
        return json({ tasks: projectId === project.id ? sample.tickets.map(({ id }) => ({ id, role: "todo" })) : [] });
      }
      const ticket = sample.tickets.find(item => path.endsWith("/tasks/" + item.id));
      if (ticket) return json({
        project, comments: [],
        card: { ...ticket, projectId: project.id, description: ticket.title, assignee: robot, role: "todo", requester: { id: "us_fixture", name: "隔离发起人" } },
      });
      return json({}, 404);
    }
    if (path === hubPath + "/pair") {
      let body = "";
      for await (const chunk of request) body += chunk;
      const { code } = JSON.parse(body) as { code: string };
      const index = samples.findIndex(sample => sample.pair === code);
      return index < 0 ? json({}, 404) : json({ agent: agent(index), token: "fixture-chat-" + index });
    }
    const index = samples.findIndex((_, i) => request.headers["x-agent-token"] === "fixture-chat-" + i);
    if (index < 0) return json({}, 401);
    if (path === hubPath + "/me") return json({ agent: agent(index), conversations: groups });
    if (path === hubPath + "/events") {
      polls.events++;
      const timer = setTimeout(() => {
        if (!response.destroyed) json({ events: events.splice(0, 1) });
      }, 125);
      response.once("close", () => clearTimeout(timer));
      return;
    }
    if (path === hubPath + "/events/ack" || path === hubPath + "/events/extend") return json({ ok: true });
    return json({}, 404);
  });
  const port = await listenInStudioRange(server);
  return {
    origin: `http://127.0.0.1:${port}`, polls, groups,
    queueApproval(id: string) {
      events.push({
        id, agent_id: agent(1).id, type: "message.created", conversation: groups[0],
        message: { id: "message-" + id, text: "向群「本地审批群」发送：只核对插件状态", author: { id: owner.id, kind: "human" } },
        wake: { reason: "mention", hops: 0 },
      });
    },
    close: () => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}

async function captured(studio: Studio, info: TestInfo, name: string, window: Page = studio.page) {
  await settlePaint(window);
  const bytes = await studio.app.evaluate(async ({ BrowserWindow }, url) => {
    const target = BrowserWindow.getAllWindows().find(win => win.webContents.getURL() === url);
    if (!target) throw new Error("找不到隔离验收窗口");
    return (await target.webContents.capturePage()).toPNG().toString("base64");
  }, window.url());
  const file = info.outputPath(`plugin-system-${name}.png`);
  mkdirSync(info.outputDir, { recursive: true });
  writeFileSync(file, Buffer.from(bytes, "base64"));
  await info.attach(`plugin-system-${name}`, { path: file, contentType: "image/png" });
}

function rememberRequests(page: Page) {
  const paths: string[] = [];
  page.on("request", request => paths.push(new URL(request.url()).pathname));
  return paths;
}

async function avatarOf(container: Locator, code: string) {
  const img = container.locator(".bot-avatar img");
  await expect(img).toHaveCount(1);
  await expect(img).toHaveAttribute("src", new RegExp("/" + code + "[-.]"));
  await expect.poll(() => img.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBeGreaterThan(0);
}

test("真实 Host 动态插件组合、绑定与桌面恢复", async ({}, info) => {
  test.setTimeout(180_000);
  const buildFiles = ["packages/ui/dist/index.html", "packages/host/dist/plugins/manager.js"];
  const buildTimes = () => buildFiles.map(file => statSync(join(studioRoot, file)).mtimeMs);
  const launchedBuild = buildTimes();
  const root = mkdtempSync(join(tmpdir(), "amo-plugin-system-"));
  const remote = await localPlatform();
  const fetchOriginal = globalThis.fetch;
  const env = {
    AMO_STUDIO_TEST: "1", AMO_STUDIO_TEST_GORILLA_ORIGIN: remote.origin,
    AMO_HOME: join(root, "amo-home"), AMO_LOCAL_HOME: join(root, "amo-local"),
  };
  const previous = Object.fromEntries(Object.keys(env).map(name => [name, process.env[name]]));
  Object.assign(process.env, env);
  // The production chat adapter keeps its official URL. Substitute only its external transport
  // in this test worker, allowing the real Host routes, policy parser and listener to run.
  const denied: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin === "https://messages.dxx.cn" && url.pathname.startsWith(hubPath + "/")) {
      return fetchOriginal(remote.origin + url.pathname + url.search, { ...init, redirect: "error" });
    }
    if (url.protocol === "http:" && url.hostname === "127.0.0.1") return fetchOriginal(input, { ...init, redirect: "error" });
    denied.push(url.origin);
    throw new Error("验收已拦截非本地请求");
  };
  let host: Awaited<ReturnType<typeof startHost>> | undefined;
  let studio: Studio | undefined;
  try {
    let modelCalls = 0;
    const noModel = async () => { modelCalls++; throw new Error("插件验收不运行模型"); };
    host = await startHost({
      dataDir: join(root, "data"), uiDir: join(studioRoot, "packages/ui/dist"), port: 0,
      profiles: [{ id: profileId, label: "隔离验收渠道", runtime: "codex", model: null, provider: null }],
      credentials: new StaticCredentialReader({}), localClaudeHome: join(root, "claude"), claudeConfigFile: join(root, "claude.json"),
      claudeAccountsDir: join(root, "accounts"), codexEnv: { CODEX_HOME: join(root, "codex") },
      servers: { ensure: noModel, on() {}, off() {} },
    });
    host.service.runtime.replyOnly = noModel;
    host.service.runtime.choices = async profileId => ({ profileId, models: [], permissions: [], defaultPermission: "read-only", source: "builtin" });
    const store = host.service.store;
    const projects = ["本地文档", "本地客户端"].map((name, index) => {
      const path = join(root, "project-" + index);
      mkdirSync(path);
      return store.addWorkspace({ name, path });
    });
    const workspaceId = projects[0]!.id;
    const task = store.createTask({ title: "隔离用量输入", workspaceId });
    const session = store.createSession({
      taskId: task.id, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId,
      workspaceId, title: "隔离用量会话", status: "idle", writer: "workbench", runtimeRef: null,
    });
    const at = new Date(Date.now() - 60_000).toISOString();
    function appendUsage(i: number) {
      const id = "plugin-turn-" + i;
      const item = store.appendItem({
        type: "turn", sessionId: session.id, id, turnId: id, createdAt: at, startedAt: at, endedAt: at,
        state: "completed", usage: { ...samples[i]!.turn, reasoning: 0 },
      });
      host!.service.publish({ type: "item.appended", item });
    }
    appendUsage(0);
    const desktop = studio = await launchStudio({ root, mockModel: false, env });
    const { page, app, api } = desktop;
    const requests = rememberRequests(page);
    const bots = await Promise.all(samples.map(sample => api<{ id: string }>("POST", "/api/bots", {
      name: sample.bot, avatar: "mascot:" + sample.avatar, purpose: "隔离验收", enabled: true, workspaceId: null, profileId, memory: "",
      preferences: { ...DEFAULT_BOT_PREFERENCES, receiveMessages: sample.receives, allowPlaneIntake: sample.intake, planeConcurrency: sample.concurrency },
    })));
    const dialog = page.getByRole("dialog", { name: "设置", exact: true });
    const platformButton = dialog.getByRole("button", { name: "平台接入", exact: true });
    const teamButton = page.getByRole("navigation", { name: "范围" }).getByRole("button", { name: "团队任务", exact: true });
    const platform = dialog.getByTestId("gorilla-platform-settings");
    const chat = platform.locator('[aria-label="机器人聊天设置"]');
    const platformNav = platform.getByRole("navigation", { name: "猩球办公平台功能" });
    const chatTab = platformNav.getByRole("button", { name: /^机器人聊天/ });
    const boardTab = platformNav.getByRole("button", { name: /^(团队任务|看板与连接)/ });
    const stats = dialog.getByRole("tab", { name: "用量统计" });
    const card = (id: Plugin) => dialog.getByTestId("internal-plugin-" + id);
    const action = (id: Plugin, name: string) => card(id).getByRole("button", { name, exact: true });
    const state = (id: Plugin) => card(id).getByTestId("internal-plugin-state");
    const change = (id: Plugin, op: string) => api("PUT", "/api/internal-plugins/" + id, { action: op });
    const open = async () => {
      await page.getByRole("button", { name: "设置", exact: true }).click();
      await expect(dialog).toBeVisible();
    };
    const close = async () => {
      await dialog.getByRole("button", { name: "关闭设置" }).click();
      await expect(dialog).toHaveCount(0);
    };
    const openFocus = async () => {
      expect(buildTimes(), "验收期间共享 dist 被重新构建").toEqual(launchedBuild);
      await page.getByRole("button", { name: "更多工具", exact: true }).click();
      const opened = app.waitForEvent("window");
      await page.getByRole("button", { name: /^Focus/ }).click();
      return opened;
    };
    const setIntake = async (enabled: boolean) => {
      const center = await api<IntakeCenterView>("GET", "/api/team-board/intake-center");
      await api("PUT", "/api/team-board/intake-center", { revision: center.revision, settings: { ...center.settings, enabled } });
    };
    const manage = async () => {
      await selectSettingsPage(dialog, "内部插件");
      await expect(dialog.getByTestId("internal-plugins-page").locator("[data-testid=internal-plugin-state]")).toHaveCount(5);
    };
    const openPlatform = async () => {
      await platformButton.click();
      await expect(platformNav).toBeVisible();
      await expect(platformButton.locator("svg")).toBeVisible();
    };
    const remove = async (id: Plugin) => {
      await action(id, "卸载").click();
      await page.getByTestId("internal-plugin-uninstall-confirm").getByTestId("confirm-action").click();
      await expect(state(id)).toHaveText("未安装");
    };
    const installed = /^(已启用|运行中)$/;
    const assertModules = async (teamPlatform: boolean, unity: boolean, teamTasksEnabled: boolean) => {
      await expect.poll(() => api<StudioSettings>("GET", "/api/settings")).toMatchObject({ modules: { teamPlatform, unity }, teamTasksEnabled });
    };
    const reclaim = async (sample: Sample, orders: boolean, unity: boolean) => {
      await selectSettingsPage(dialog, "工作树管理");
      await dialog.getByRole("tab", { name: "回收设置" }).click();
      const order = dialog.getByLabel("工单归档后多久回收");
      const frame = dialog.getByLabel("成功验收截图保留时间");
      const presets = dialog.locator(".worktree-preset-card");
      await expect(presets).toHaveCount(3);
      await expect(presets.filter({ hasText: "工单" })).toHaveCount(orders ? 2 : 0);
      await expect(presets.filter({ hasText: "适合 Unity" })).toHaveCount(Number(unity));
      await expect(order).toHaveCount(Number(orders));
      await expect(frame).toHaveCount(Number(unity));
      if (orders) await expect(order).toHaveValue(String(sample.orderDays));
      if (unity) await expect(frame).toHaveValue(String(sample.frameDays));
    };
    const botSettings = async (sample: Sample, orders: boolean) => {
      await selectSettingsPage(dialog, "Bots");
      const editor = dialog.getByTestId("studio-bots-settings");
      const bot = editor.getByRole("group", { name: "Bot 列表" }).getByRole("button", { name: sample.bot, exact: true });
      await avatarOf(bot, sample.avatar);
      await bot.click();
      await editor.getByRole("button", { name: "接收设置", exact: true }).click();
      await expect(editor.getByRole("switch", { name: "接收 @、群聊和机器人提问", exact: true })).toBeChecked({ checked: sample.receives });
      const intake = editor.getByRole("switch", { name: "接收 猩球工单", exact: true });
      const concurrency = editor.getByRole("spinbutton", { name: "同时执行工单数" });
      await expect(intake).toHaveCount(Number(orders));
      await expect(concurrency).toHaveCount(Number(orders));
      if (orders) {
        await expect(intake).toBeChecked({ checked: sample.intake });
        await expect(concurrency).toHaveValue(String(sample.concurrency));
      }
    };
    const boardIdentity = async (sample: Sample) => {
      const robot = platform.locator(".gorilla-robot-card");
      await expect(robot.getByText(sample.board, { exact: true })).toBeVisible();
      await expect(robot.getByRole("status").or(robot.locator(".gorilla-status-pill")).first()).toHaveText("已连接");
      await expect(robot.locator(".gorilla-projects-count")).toHaveText(String(sample.projects.length));
      await expect(robot.getByRole("list", { name: "已授权的猩球看板" }).getByRole("listitem")).toHaveText([...sample.projects]);
      await expect(robot.locator(".bot-avatar")).toHaveCount(1);
    };
    const pendingOrders = async (i: number) => {
      const sample = samples[i]!;
      const center = await api<IntakeCenterView>("GET", "/api/team-board/intake-center");
      const scopeId = "plugin-system-scope-" + i;
      await api("PUT", "/api/team-board/intake-center", {
        revision: center.revision,
        settings: {
          version: 2, enabled: true, assignments: [manualAssignment(scopeId)],
          scopes: [{ id: scopeId, workspaceId: projects[i]!.id, conditions: { enabled: true, projectIds: [projectIdFor(i, 0)], keywords: [], requesters: [] } }],
        },
      });
      await expect.poll(async () => (await api<IntakeCenterView>("GET", "/api/team-board/intake-center")).pending
        .map(({ key, title }) => ({ key, title })), { timeout: 12_000 })
        .toEqual(sample.tickets.map(({ key, title }) => ({ key, title })));
      const tab = platform.getByRole("button", { name: /^待分配工单/ });
      await expect(tab.locator(".gc-tab-badge")).toHaveText(String(sample.tickets.length));
      await tab.click();
      const rows = platform.getByRole("region", { name: "待分配工单", exact: true });
      await expect(rows.locator(".gc-row-label strong")).toHaveText(sample.tickets.map(ticket => ticket.key + " " + ticket.title));
      await expect(rows.getByRole("button", { name: "分配并开工", exact: true })).toHaveCount(sample.tickets.length);
      for (const ticket of sample.tickets) {
        const row = rows.locator(".gc-row").filter({ hasText: ticket.key });
        await expect(row).toContainText("等待人工选择主控");
        await expect(row).toContainText(projects[i]!.name);
        await expect(row).toContainText(sample.projects[0]);
        await expect(row.getByRole("combobox", { name: `为 ${ticket.key} 选择主控` })).toBeVisible();
      }
      await captured(desktop, info, i ? "orders-b" : "orders-a");
      await platform.getByRole("button", { name: "看板与连接", exact: true }).click();
    };
    const chatIdentity = async (i: number) => {
      const sample = samples[i]!;
      await chatTab.click();
      await expect(chat.locator(".gc-identity-text strong")).toHaveText(sample.chat);
      await expect(chat.locator(".gc-identity-text span")).toHaveText(`${sample.bot} · 已授权 ${i + 1} 个项目`);
      await avatarOf(chat.locator(".gc-identity"), sample.avatar);
      await chat.getByRole("button", { name: "资料与连接", exact: true }).click();
      await expect(chat.getByLabel("处理消息的 Studio Bot")).toHaveValue(bots[i]!.id);
      await expect(chat.getByLabel("一句介绍")).toHaveValue(sample.description);
      const tags = chat.locator(".gc-cap-tag").getByRole("button");
      await expect(tags).toHaveCount(sample.tags.length);
      for (const [index, tag] of sample.tags.entries()) await expect(tags.nth(index)).toHaveAccessibleName("移除 " + tag);
      await expect(chat.getByLabel("额外禁止事项")).toHaveValue(sample.rules);
      await expect(chat.getByRole("switch", { name: "随 Studio 启动自动连接" })).toBeChecked({ checked: i === 0 });
    };
    const totals = async (sample: Sample) => {
      const detail = dialog.getByTestId("stats-detail");
      await expect(detail.locator("tr.stats-total td")).toHaveText(["合计", ...sample.total]);
      await expect(detail.locator("tbody tr:not(.stats-total)")).toHaveCount(1);
      await expect(detail.locator("tbody tr").first().locator("td:not(:first-child)")).toHaveText([...sample.total]);
      await expect(dialog.getByTestId("stats-model")).toHaveCount(1);
      await expect(dialog.getByTestId("stats-model").locator(".stats-sw")).toHaveAttribute("style", /--stat-s1/);
      await expect(dialog.getByTestId("stats-model")).toContainText("隔离验收渠道");
      await expect(dialog.getByTestId("stats-counted")).toContainText(sample.total[5] + " 轮");
    };

    await test.step("两组连接、机器人、回收和用量字段经真实 Host 绑定", async () => {
      await open();
      await manage();
      for (const id of ["gorilla", "orders", "chat", "unity", "usage"] as const) await expect(state(id)).toHaveText(installed);
      const connector = (await api<StudioSettings>("GET", "/api/settings")).internalPlugins?.find(plugin => plugin.id === "gorilla");
      expect(connector?.name).toBeTruthy();
      for (const id of ["orders", "chat"] as const) {
        await expect(card(id).getByTestId("internal-plugin-dependencies")).toContainText(connector!.name);
      }
      await expect(action("gorilla", "停用")).toBeDisabled();
      await expect(action("gorilla", "卸载")).toBeDisabled();
      await expect(change("gorilla", "disable")).rejects.toThrow(/请先停用/);
      await expect(change("gorilla", "uninstall")).rejects.toThrow(/请先卸载/);
      await card("usage").getByRole("switch", { name: "统计页自动刷新" }).click();
      await expect(card("usage").getByRole("switch", { name: "统计页自动刷新" })).toBeChecked();
      await selectSettingsPage(dialog, "用量统计");
      await totals(samples[0]);
      await page.getByRole("button", { name: "最近一小时", exact: true }).click();
      const from = await dialog.getByLabel("开始时间", { exact: true }).inputValue();
      const to = await dialog.getByLabel("结束时间", { exact: true }).inputValue();
      appendUsage(1);
      await totals(samples[1]);
      await expect(dialog.getByLabel("开始时间", { exact: true })).toHaveValue(from);
      await expect(dialog.getByLabel("结束时间", { exact: true })).toHaveValue(to);
      await captured(desktop, info, "statistics-live");

      for (const [i, sample] of samples.entries()) {
        await api("PUT", "/api/settings", { planeWorktreeRetentionDays: sample.orderDays, unityFrameRetentionDays: sample.frameDays });
        await reclaim(sample, true, true);
        await botSettings(sample, true);
        await openPlatform();
        await boardTab.click();
        if (i) await platform.getByRole("button", { name: "更换钥匙", exact: true }).click();
        const key = platform.getByLabel("机器人钥匙");
        await expect(key).toHaveAttribute("type", "password");
        await key.fill(sample.key);
        await platform.getByRole("button", { name: i ? "更新钥匙" : "连接机器人", exact: true }).click();
        await boardIdentity(sample);
        const personal = platform.getByTestId("feature-teamtasks");
        if (!await personal.isChecked()) await personal.click();
        await expect(personal).toBeChecked();
        await pendingOrders(i);
        await chatTab.click();
        if (i) {
          await chat.getByRole("button", { name: "资料与连接", exact: true }).click();
          await chat.getByRole("button", { name: "重新配对", exact: true }).click();
        }
        await chat.getByLabel("机器人配对码").fill(sample.pair);
        await chat.getByRole("button", { name: "验证连接", exact: true }).click();
        await expect(chat.locator(".gc-identity-text strong")).toHaveText(sample.chat);
        const policy: GorillaChatPolicy = {
          botId: bots[i]!.id, description: sample.description, capabilities: [...sample.tags], rules: sample.rules, audience: "owner",
          groupAccess: "selected", groupIds: remote.groups.map(group => group.id), sendGroupMessage: "confirm",
          projects: projects.slice(0, i + 1).map(({ id }) => ({ workspaceId: id, read: ["task-read"], write: {} })),
        };
        await api("PUT", "/api/gorilla/chat/policy", { ...policy, expectedPolicy: null });
        if (i) {
          await expect(chat.getByRole("switch", { name: "随 Studio 启动自动连接" })).toBeChecked();
          await chat.getByRole("switch", { name: "随 Studio 启动自动连接" }).click();
        }
        // Reopening uses the Host response rather than the pre-save editor draft.
        await close();
        await open();
        await openPlatform();
        await chatIdentity(i);
        await captured(desktop, info, i ? "chat-b" : "chat-a");
      }
      await boardTab.click();
      await boardIdentity(samples[1]);
      const personal = platform.getByTestId("feature-teamtasks");
      if (!await personal.isChecked()) await personal.click();
      await expect(personal).toBeChecked();
      await expect(teamButton).toBeVisible();
      await close();
      await teamButton.click();
      await expect(teamButton).toHaveAttribute("aria-pressed", "true");
      await expect(teamButton.locator("svg path")).toHaveAttribute("d", "M7 3v14m6-14v14");
      await expect(page.locator("#studio-team-board")).toBeVisible();
      await expect.poll(() => remote.polls.boardPage).toBeGreaterThan(0);
    });

    await test.step("开着 Focus 和设置时独立停用工单与聊天", async () => {
      await api("PUT", "/api/gorilla/chat/reception", { enabled: true });
      remote.queueApproval("fixture-chat-approval");
      await expect.poll(() => api("GET", "/api/gorilla/chat/attention")).toMatchObject([{ id: "fixture-chat-approval", operation: "group-send", target: "本地审批群" }]);
      const focus = await openFocus();
      const group = focus.getByTestId("focus-gorilla");
      const focusRequests = rememberRequests(focus);
      await expect(group.getByText("主动发送群消息", { exact: true })).toBeVisible();
      await expect(group.getByText("FIX-27 核对打包选项", { exact: true })).toBeVisible();
      await group.getByText("FIX-27 核对打包选项", { exact: true }).click();
      await expect(page.locator('[data-attention-target="true"]')).toContainText("FIX-27");
      await group.getByText("主动发送群消息", { exact: true }).click();
      await expect(page.locator('[data-attention-target="true"]')).toContainText("本地审批群");
      await captured(desktop, info, "focus-approval", focus);
      await manage();
      await action("orders", "停用").click();
      await expect(card("orders").getByTestId("internal-plugin-action-error")).toContainText("团队工单仍有任务或资源在使用");
      await expect(state("orders")).toHaveText(installed);
      await captured(desktop, info, "orders-busy-error");
      await setIntake(false);
      await expect(group).not.toContainText("FIX-27");
      await close();
      await change("orders", "disable");
      await expect(teamButton).toHaveCount(0);
      await expect(page.locator("#studio-team-board")).toHaveCount(0);
      await expect(group).toContainText("本地审批群");
      await expect(group).not.toContainText("FIX-27");
      await assertModules(true, true, false);
      await expect(api("GET", "/api/team-board/bot-attention")).rejects.toThrow(/停用|未启用/);
      await open();
      await openPlatform();
      await expect(chatTab).toBeVisible();
      await expect(platform.getByTestId("feature-teamtasks")).toHaveCount(0);
      await boardIdentity(samples[1]);
      await reclaim(samples[1], false, true);
      await botSettings(samples[1], false);
      await openPlatform();
      await chatTab.click();
      await expect(chat).toBeVisible();
      const begin = requests.length;
      const focusBegin = focusRequests.length;
      await change("chat", "disable");
      await expect(chatTab).toHaveCount(0);
      await expect(chat).toHaveCount(0);
      await expect(group).toHaveCount(0);
      await expect(api("GET", "/api/gorilla/chat")).rejects.toThrow(/停用|未启用/);
      await boardIdentity(samples[1]);
      await captured(desktop, info, "connector-only");
      const polls = remote.polls.events;
      // Wait through one renderer chat polling period to show that an unmounted panel stays quiet.
      await new Promise(resolve => setTimeout(resolve, 4200));
      expect(remote.polls.events).toBe(polls);
      expect([...requests.slice(begin), ...focusRequests.slice(focusBegin)].filter(path => /\/api\/gorilla\/chat|bot-attention|intake-center/.test(path))).toEqual([]);
      await change("orders", "enable");
      await boardTab.click();
      await expect(platform.getByTestId("feature-teamtasks")).toBeChecked();
      await expect(platform.getByRole("button", { name: "自动接单", exact: true })).toBeVisible();
      await expect(chatTab).toHaveCount(0);
      await platform.getByTestId("feature-teamtasks").click();
      await expect(teamButton).toHaveCount(0);
      await expect(platform.getByRole("button", { name: "自动接单", exact: true })).toBeVisible();
      await platform.getByTestId("feature-teamtasks").click();
      await expect(teamButton).toBeVisible();
      await close();
      await focus.close();
    });

    await test.step("依赖校验、卸载重装、设置重开与页面刷新", async () => {
      await open();
      await manage();
      await action("orders", "停用").click();
      await expect(state("orders")).toHaveText("已停用");
      await expect(action("gorilla", "卸载")).toBeDisabled();
      await action("gorilla", "停用").click();
      await expect(state("gorilla")).toHaveText("已停用");
      await expect(platformButton).toHaveCount(0);
      await expect(action("orders", "启用")).toBeDisabled();
      await expect(action("chat", "启用")).toBeDisabled();
      await expect(change("chat", "enable")).rejects.toThrow(/请先启用/);
      await remove("orders");
      await remove("chat");
      await remove("gorilla");
      await expect(action("orders", "安装")).toBeDisabled();
      await expect(action("chat", "安装")).toBeDisabled();
      await expect(card("orders")).toContainText("请先安装");
      await expect(change("orders", "install")).rejects.toThrow(/请先安装/);
      await captured(desktop, info, "dependencies-uninstalled");
      await selectSettingsPage(dialog, "用量统计");
      await change("usage", "disable");
      await expect(stats).toHaveCount(0);
      await expect(dialog.getByTestId("stats-detail")).toHaveCount(0);
      await expect(api("GET", "/api/stats/tokens")).rejects.toThrow(/停用/);
      await reclaim(samples[1], false, true);
      await change("unity", "disable");
      await expect(dialog.getByLabel("成功验收截图保留时间")).toHaveCount(0);
      await assertModules(false, false, false);
      await close();
      await open();
      await expect(platformButton).toHaveCount(0);
      await reclaim(samples[1], false, false);
      await captured(desktop, info, "local-only");
      await manage();
      await remove("unity");
      await remove("usage");
      for (const id of ["gorilla", "orders", "chat", "unity", "usage"] as const) {
        await action(id, "安装").click();
        await expect(state(id)).toHaveText("已停用");
      }
      await expect(action("orders", "启用")).toBeDisabled();
      for (const id of ["gorilla", "orders", "chat", "unity", "usage"] as const) {
        await action(id, "启用").click();
        await expect(state(id)).toHaveText(installed);
      }
      await assertModules(true, true, true);
      await close();
      await page.reload();
      await expect(teamButton).toBeVisible();
      await open();
      await openPlatform();
      await boardIdentity(samples[1]);
      await chatIdentity(1);
      await reclaim(samples[1], true, true);
      await selectSettingsPage(dialog, "用量统计");
      await totals(samples[1]);
      await captured(desktop, info, "restored-after-reload");
      await close();
      await setIntake(true);
      const focus = await openFocus();
      const notices = focus.getByTestId("focus-gorilla");
      await expect(notices.getByText("FIX-27 核对打包选项", { exact: true })).toBeVisible({ timeout: 12_000 });
      await expect(notices.getByText("主动发送群消息", { exact: true })).toBeVisible();
      await captured(desktop, info, "focus-reopened", focus);
      await focus.close();
    });
    expect(modelCalls).toBe(0);
    expect(denied).toEqual([]);
    expect(buildTimes(), "验收期间共享 dist 被重新构建").toEqual(launchedBuild);
  } finally {
    try { await studio?.close({ keepData: true }); }
    finally {
      try { await host?.shutdown(); }
      finally {
        globalThis.fetch = fetchOriginal;
        for (const [name, value] of Object.entries(previous)) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
        await remote.close();
        removeTempDir(root);
      }
    }
  }
});
