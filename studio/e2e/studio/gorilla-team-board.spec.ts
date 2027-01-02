import { execFileSync } from "node:child_process";
import { expect, test, type Route, type WebSocketRoute } from "@playwright/test";
import { createServer } from "node:http";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gorillaBoardSource, planeTicketChatId, type GorillaChatPolicy, type GorillaChatStatus, type IntakeCenterView, type PlaneBotJob, type Session, type Task, type Workspace } from "@amo-studio/protocol";
import { listenInStudioRange } from "@amo-studio/testkit";
import { screenshot, studioRoot, type Studio } from "../support/studio.js";
import { launchStudio, moduleReader } from "../support/module-studio.js";
import { holdRequest, items, leadState, snapshot, submitMessage } from "../support/bot-lead-local.js";

function initGitWorkspace(dir: string) {
  const run = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], { windowsHide: true, stdio: "ignore" });
  run("init", "-q");
  run("commit", "--allow-empty", "-qm", "initial");
}

test("猩球平台页未登录时全量拦截，登录后集中显示团队任务开关、看板钥匙与聊天配对", async () => {
  const authFixture = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://127.0.0.1");
    const signedIn = request.headers.cookie?.includes("gorilla_fixture=active");
    if (path.pathname === "/ai/api/board/me") return response.writeHead(signedIn ? 200 : 401, { "content-type": "application/json" }).end('{"visible":true}');
    if (path.pathname === "/api/v1/auth/login") return response.writeHead(302, { location: "/", "set-cookie": "gorilla_fixture=active; HttpOnly; Path=/" }).end();
    if (path.pathname === "/") return response.end("已登录猩球办公");
    return response.writeHead(404).end();
  });
  const authPort = await listenInStudioRange(authFixture);
  const studio = await launchStudio({ env: { AMO_STUDIO_TEST_GORILLA_ORIGIN: `http://127.0.0.1:${authPort}` } });
  try {
    const { page, app } = studio;
    await studio.api("PUT", "/api/settings", { teamTasksEnabled: true });
    const local = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("chat-permissions-amo"), name: "AmoStudio" });
    const other = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("chat-permissions-other"), name: "JellybeanUnity" });
    const added = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("chat-permissions-added"), name: "新增项目" });
    const bot = await studio.api<{ id: string }>("POST", "/api/bots", { name: "聊天演练助手", avatar: "mascot:A1", profileId: "codex-mock", purpose: "测试项目权限", memory: "", enabled: true, workspaceId: null });
    const peer = await studio.api<{ id: string }>("POST", "/api/bots", { name: "方案评审助手", profileId: "codex-mock", purpose: "只读评审", memory: "", enabled: true, workspaceId: null });
    const projects = [
      { id: "pj_fixture_1", name: "叶汉、侯鹏飞" },
      { id: "pj_fixture_2", name: "核心客户端" },
    ];
    const keys = ["gbk_fixture_single_01234567890", "gbk_fixture_replacement_09876543210"];
    const names = ["李林的 AMO Studio", "替换后的机器人"];
    let robot: { id: string; name: string } | null = null;
    let chat: GorillaChatStatus = { robot: null, policy: null, state: "unpaired", startup: true, recent: [], requests: [] };
    const requests: { path: string; method: string }[] = [];
    const cors = { "access-control-allow-origin": "*" };
    page.on("request", (request) => { const path = new URL(request.url()).pathname; if (path.startsWith("/api/team-board/")) requests.push({ path, method: request.method() }); });
    const gorillaRequests = () => new Set(requests.filter(({ path }) => path.startsWith("/api/team-board/gorilla/")).map(({ method, path }) => `${method} ${path}`));
    await page.route("**/api/team-board/gorilla/connect", (route) => {
      const { key } = route.request().postDataJSON();
      const index = keys.indexOf(key);
      expect(index).toBeGreaterThanOrEqual(0);
      robot = { id: "rb_" + index, name: names[index]! };
      return route.fulfill({ headers: cors, json: { robot, projects, error: "" } });
    });
    await page.route("**/api/team-board/gorilla/status", (route) =>
      route.fulfill({ headers: cors, json: { robot, projects: robot ? projects : [], error: "" } }),
    );
    await page.route("**/api/gorilla/chat", (route) => route.fulfill({ headers: cors, json: chat }));
    await page.route("**/api/gorilla/chat/pair", (route) => {
      expect(route.request().postDataJSON()).toEqual({ code: "DEMO-2026" });
      chat = { ...chat, robot: { name: "聊天演示机器人" }, state: "setup" };
      return route.fulfill({ headers: cors, json: chat });
    });
    await page.route("**/api/gorilla/chat/policy", (route) => {
      const { expectedPolicy, ...policy } = route.request().postDataJSON() as GorillaChatPolicy & { expectedPolicy: GorillaChatPolicy | null };
      expect(expectedPolicy).toEqual(chat.policy);
      chat = { ...chat, policy, state: "paused", recent: [
        { id: "1", conversation: "私聊", question: "能查看任务进度吗？", reply: "这是私聊回复", at: new Date().toISOString() },
        { id: "2", conversation: "开发组", question: "最近的项目改动有哪些？", reply: "请指定项目。", at: new Date().toISOString() },
      ] };
      return route.fulfill({ headers: cors, json: chat });
    });
    await page.getByRole("navigation", { name: "范围" }).getByRole("button", { name: "团队任务", exact: true }).click();
    await page.getByRole("button", { name: "团队任务设置", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "设置", exact: true });

    // 未登录时全量拦截，不显示平台功能导航，也不提前轮询团队任务接口
    const loginGate = settings.getByTestId("gorilla-login-gate");
    await expect(loginGate).toBeVisible();
    await expect(loginGate.getByText("先登录猩球办公账号")).toBeVisible();
    await expect(settings.getByRole("navigation", { name: "猩球办公平台功能" })).toHaveCount(0);
    expect(gorillaRequests()).toEqual(new Set());
    await screenshot(app, "studio", "gorilla-settings-login-gate", page);

    // 亮色模式登录门禁截图
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await screenshot(app, "studio", "gorilla-settings-login-gate-light", page);
    await page.evaluate(() => { delete document.documentElement.dataset.theme; });

    // 点击登录完成授权后自动进入完整平台配置
    await loginGate.getByRole("button", { name: "登录猩球办公" }).click();
    await expect(loginGate).toHaveCount(0);

    const dialog = settings.locator("[aria-label='团队任务设置']");
    const nav = settings.getByRole("navigation", { name: "猩球办公平台功能" });
    await expect(nav.getByRole("button")).toHaveCount(2);
    await expect(dialog.getByRole("button", { name: "看板与连接" })).toHaveAttribute("aria-pressed", "true");
    await expect(dialog.getByRole("button", { name: "自动接单", exact: true })).toBeVisible();
    await expect(dialog.getByRole("button", { name: /待分配工单/ })).toBeVisible();
    const chatTab = nav.getByRole("button", { name: /机器人聊天/ });
    await expect(chatTab).toBeVisible();
    await expect.poll(async () => (await nav.boundingBox())!.y < (await dialog.boundingBox())!.y).toBe(true);

    // 确认已删除 4 处批注对应元素
    await expect(dialog.getByRole("button", { name: "历史 猩球工单" })).toHaveCount(0);
    await expect(dialog.getByText("接单设置")).toHaveCount(0);
    await expect(dialog.getByText("独立工作树", { exact: true })).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "保存设置" })).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "保存并查收" })).toHaveCount(0);

    // 未连接状态 + 密码可见性切换
    await expect(dialog.getByText("未连接", { exact: true })).toBeVisible();
    const keyInput = dialog.getByLabel("机器人钥匙");
    await expect(keyInput).toHaveAttribute("type", "password");
    await screenshot(app, "studio", "gorilla-settings-connect", page);
    await keyInput.fill(keys[0]!);
    await dialog.getByRole("button", { name: "显示钥匙" }).click();
    await expect(keyInput).toHaveAttribute("type", "text");
    await dialog.getByRole("button", { name: "连接机器人" }).click();

    // 已连接状态（自动保存 + 展示已授权看板）
    await expect(dialog.getByText("已连接", { exact: true })).toBeVisible();
    await expect(dialog.getByText(names[0]!, { exact: true }).first()).toBeVisible();
    await expect(dialog.getByText("叶汉、侯鹏飞", { exact: true })).toBeVisible();
    await expect(dialog.getByText(/已连接并自动保存/)).toBeVisible();
    await expect(dialog.getByLabel("机器人钥匙")).toHaveCount(0);
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await screenshot(app, "studio", "gorilla-team-settings-light", page);
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await screenshot(app, "studio", "gorilla-team-settings-dark", page);

    // 响应式宽度校验（375 / 768 / 1024 无横向溢出）
    const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    for (const width of [375, 768, 1024]) {
      await page.setViewportSize({ width, height: viewport.height });
      if (width === 375) await screenshot(app, "studio", "gorilla-team-settings-narrow", page);
      await expect.poll(() => dialog.evaluate((panel) => {
        const bounds = panel.getBoundingClientRect();
        return { left: Math.min(0, bounds.left), right: Math.max(0, bounds.right - innerWidth),
          overflow: [...panel.children].filter((part) => part.scrollWidth > part.clientWidth + 1).map((part) => [part.className, part.clientWidth, part.scrollWidth]) };
      }), { message: `团队任务设置宽度 ${width}px` }).toEqual({ left: 0, right: 0, overflow: [] });
    }
    await page.setViewportSize(viewport);

    // 更换钥匙并自动保存
    await dialog.getByRole("button", { name: "更换钥匙" }).click();
    await expect(dialog.getByLabel("机器人钥匙")).toHaveValue("");
    await dialog.getByLabel("机器人钥匙").fill(keys[1]!);
    await dialog.getByRole("button", { name: "更新钥匙" }).click();
    await expect(dialog.getByText(names[1]!, { exact: true }).first()).toBeVisible();
    await expect(dialog.getByText(names[0]!, { exact: true })).toHaveCount(0);
    await chatTab.click();
    await expect(settings.getByLabel("机器人配对码")).toBeVisible();
    await expect(settings.getByLabel("机器人钥匙")).toBeHidden();
    await screenshot(app, "studio", "gorilla-platform-chat-pairing", page);
    await settings.getByLabel("机器人配对码").fill("DEMO-2026");
    await settings.getByRole("button", { name: "验证连接", exact: true }).click();
    await expect(settings.getByLabel("处理消息的 Studio Bot")).toBeVisible();
    await settings.getByLabel("处理消息的 Studio Bot").selectOption(bot.id);
    const avatar = settings.locator(".gc-bot-picker-wrap :is(strong, button) > .bot-avatar img");
    await expect(avatar).toBeVisible();
    const picker = settings.getByLabel("处理消息的 Studio Bot");
    await picker.click();
    await expect(picker.locator("option:checked .bot-avatar img")).toBeVisible();
    for (const theme of ["light", "dark"]) {
      await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
      await screenshot(app, "studio", `gorilla-bot-picker-${theme}`, page);
    }
    await page.keyboard.press("Escape");
    await expect(picker).toHaveValue(bot.id);
    await settings.getByLabel("一句介绍").fill("测试多项目助手");
    await settings.getByLabel("能力标签").fill("任务答疑、专题协作");
    await settings.getByLabel("能力标签").press("Enter");
    await expect(settings.getByText("已自动保存")).toBeVisible();
    await settings.getByRole("button", { name: "重新配对" }).click();
    await expect(settings.getByLabel("机器人配对码")).toBeVisible();
    await settings.getByRole("button", { name: "取消", exact: true }).click();
    await expect(settings.getByLabel("一句介绍")).toHaveValue("测试多项目助手");

    // 切到「权限设置」并验证自动保存、无手动保存按钮、无下拉框
    await expect(settings.getByRole("button", { name: "保存权限" })).toHaveCount(0);
    await settings.getByRole("button", { name: "权限设置", exact: true }).click();
    await settings.getByRole("group", { name: "谁可以叫它" }).getByRole("button", { name: "仅我本人" }).click();
    await settings.getByRole("group", { name: "接收群消息" }).getByRole("button", { name: "指定群" }).click();
    await settings.getByLabel(/已授权群 ID/).fill("sample-group");
    await settings.getByLabel("读取近期群聊").check();
    await settings.getByRole("group", { name: "主动发送群消息" }).getByRole("button", { name: "需确认" }).click();
    await settings.getByLabel("联网查资料").check();
    await expect(settings).toContainText("独立回复暂不支持联网搜索");

    const permissions = settings.getByRole("region", { name: "授权项目" });
    async function addProject(workspace: Workspace) {
      await permissions.getByRole("button", { name: "添加项目" }).click();
      await permissions.getByLabel("选择要授权的本地项目").selectOption(workspace.id);
      await permissions.getByRole("button", { name: "加入", exact: true }).click();
    }
    await addProject(local);
    await addProject(other);
    await permissions.getByRole("group", { name: `${other.name}权限档位` }).getByRole("button", { name: "只读答疑" }).click();

    for (const theme of ["light", "dark"]) {
      await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
      await screenshot(app, "studio", `gorilla-chat-redesign-${theme}`, page);
    }

    // 响应式宽度校验（375 / 768 无横向溢出）
    for (const width of [375, 768]) {
      await page.setViewportSize({ width, height: viewport.height });
      await expect.poll(() => settings.locator(".gorilla-chat").evaluate((el) => el.scrollWidth <= el.clientWidth + 1), { timeout: 5000 }).toBe(true);
    }
    await page.setViewportSize(viewport);

    // 打开项目「细调」抽屉，核对 19 项完整权限与自动保存
    await permissions.getByRole("button", { name: `细调 ${local.name} 权限` }).click();
    const drawer = page.getByRole("dialog", { name: `${local.name}权限` });
    await expect(drawer).toBeVisible();
    await drawer.getByRole("group", { name: "可用对话" }).getByRole("button", { name: "仅私聊" }).click();
    await drawer.getByLabel("限定仓库目录（选填）").fill("Docs\nAssets/Protocols");
    await drawer.getByRole("group", { name: "咨询本地 Bot 评审" }).getByRole("button", { name: "确认" }).click();
    await expect(drawer.getByRole("button", { name: "聊天演练助手" })).toHaveCount(0);
    await expect(drawer.locator("button").filter({ hasText: "方案评审助手" })).toHaveAttribute("aria-pressed", "true");
    // 展开高级执行与清理区，核对强制仅限确认
    await drawer.locator(".gc-details summary").click();
    const runGroup = drawer.getByRole("group", { name: "启动本地执行任务" });
    await expect(runGroup.getByRole("button", { name: "直行" })).toHaveCount(0);
    await expect(drawer.getByRole("group", { name: "删除已归档任务" }).getByRole("button", { name: "直行" })).toHaveCount(0);
    await screenshot(app, "studio", "gorilla-chat-drawer-dark", page);
    await drawer.getByRole("button", { name: "完成", exact: true }).click();
    await expect(drawer).toHaveCount(0);

    // 切到「待办与记录」检查最近消息筛选
    await settings.getByRole("button", { name: /待办与记录/ }).click();
    await settings.getByLabel("筛选对话").selectOption("私聊");
    await settings.locator(".gorilla-chat-receipts summary").click();
    await expect(settings.getByText(/这是私聊回复/)).toBeVisible();
    await screenshot(app, "studio", "gorilla-chat-activity", page);

    // 添加第 3 个项目并核对顶部摘要与最终自动保存的策略
    await settings.getByRole("button", { name: "权限设置", exact: true }).click();
    await addProject(added);
    await expect(settings.getByText("已授权 3 个项目")).toBeVisible();
    await expect.poll(() => chat.policy).toMatchObject({
      audience: "owner",
      groupAccess: "selected",
      groupIds: ["sample-group"],
      sendGroupMessage: "confirm",
      readGroupHistory: true,
      webSearch: true,
    });
    expect(chat.policy?.projects.map(({ workspaceId }) => workspaceId)).toEqual([local.id, other.id, added.id]);
    expect(chat.policy?.projects[0]).toMatchObject({
      workspaceId: local.id,
      privateOnly: true,
      fileRoots: ["Docs", "Assets/Protocols"],
      consultBotIds: [peer.id],
    });
    await nav.getByRole("button", { name: /团队任务/ }).click();
    const feature = settings.getByTestId("feature-teamtasks");
    await feature.uncheck();
    await expect.poll(() => studio.api("GET", "/api/settings")).toMatchObject({ teamTasksEnabled: false });
    await expect(dialog.getByText(names[1]!, { exact: true }).first()).toBeVisible();
    await feature.check();
    await expect.poll(() => studio.api("GET", "/api/settings")).toMatchObject({ teamTasksEnabled: true });
    await settings.getByRole("button", { name: "关闭设置", exact: true }).click();
    // 登录后，设置背后的原生看板还会读取已绑定的本地任务。
    expect(gorillaRequests()).toEqual(new Set(["GET /api/team-board/gorilla/status", "POST /api/team-board/gorilla/connect", "GET /api/team-board/gorilla/links"]));
    expect(requests.some(({ path }) => path.startsWith("/api/team-board/plane/work-items") || path === "/api/team-board/plane")).toBe(false);
    await expect(studio.api("GET", "/api/team-board/gorilla/dispatch")).rejects.toThrow(/404/);
  } finally {
    await studio.close();
    await new Promise<void>((done) => authFixture.close(() => done()));
  }
});

test("旧连接回调晚到不影响新设置入口，当前连接成功只回调一次", async () => {
  const auth = createServer((req, res) => {
    if (req.url?.startsWith("/ai/api/board/me")) res.writeHead(200, { "content-type": "application/json" }).end('{"visible":true}');
    else res.writeHead(404).end();
  });
  const port = await listenInStudioRange(auth);
  const studio = await launchStudio({ env: { AMO_STUDIO_TEST_GORILLA_ORIGIN: `http://127.0.0.1:${port}` } }).catch(error => { auth.close(); throw error; });
  try {
    const { page } = studio;
    const headers = { "access-control-allow-origin": "*" };
    await page.route("**/api/team-board/gorilla/status", route => route.fulfill({ headers, json: { robot: null, projects: [], error: "" } }));
    const path = "/api/team-board/gorilla/connect";
    const held = holdRequest(page, path);
    await held.installed;
    const calls = await page.evaluateHandle(() => [] as string[]);
    const open = async (name: string) => {
      await page.evaluate(({ log, name }) => {
        window.dispatchEvent(new CustomEvent("amo:open-gorilla-settings", { detail: {
          section: "board", onCancel: () => log.push(name + "取消"), onConnected: () => log.push(name + "连接"),
        } }));
      }, { log: calls, name });
      const dialog = page.getByRole("dialog", { name: "设置", exact: true });
      await dialog.getByLabel("机器人钥匙").fill("gbk_fixture_settings_0123456789");
      await dialog.getByRole("button", { name: "连接机器人", exact: true }).click();
    };
    await open("旧页面");
    const previous = await held.arrived;
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("amo:open-settings", { detail: "features" })));
    await expect(page.getByRole("heading", { name: "功能开关" })).toBeVisible();
    const json = { robot: { id: "rb_test", name: "设置连接演练" }, projects: [], error: "" };
    const read = page.waitForResponse(response => response.url().endsWith(path) && response.ok());
    await previous.fulfill({ headers, json });
    await (await read).finished();
    await expect(page.getByTestId("shell-help")).toBeAttached();
    expect(await calls.jsonValue()).toEqual(["旧页面取消"]);
    await page.route("**" + path, route => route.fulfill({ headers, json }));
    await open("新页面");
    await expect(page.getByRole("dialog", { name: "设置", exact: true })).toBeHidden();
    expect(await calls.jsonValue()).toEqual(["旧页面取消", "新页面连接"]);
    await calls.dispose();
  } finally {
    await studio.close();
    auth.close();
  }
});

// Rotate only the isolated window's discovery result. Hold settings and the current link
// independently, forwarding other reads to the same throwaway Host.
async function rotatePreviewHost({ page, app, api }: Studio, endpoint: string, taskId: string, sockets: WebSocketRoute[]) {
  const path = `/api/team-board/local/${taskId}/reference`;
  const headers = { "access-control-allow-origin": "*" };
  // A new Host link and its socket opening may both trigger a read. Release all
  // reads of the same resource together so the most recent one gets the reply.
  type Reply = Parameters<Route["fulfill"]>[0];
  const held = new Map<string, Route[]>();
  const replies = new Map<string, Reply>();
  await page.route(`${endpoint}/api/**`, async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (req.method() !== "GET") return route.fulfill({ headers, status: 405 });
    if (url.pathname === "/api/settings" || url.pathname === path) {
      const reply = replies.get(url.pathname);
      if (reply) return route.fulfill(reply);
      held.set(url.pathname, [...(held.get(url.pathname) ?? []), route]);
      return;
    }
    return api("GET", url.pathname + url.search).then(
      json => route.fulfill({ headers, json }),
      () => route.fulfill({ headers, status: 503 }),
    );
  });
  await app.evaluate(({ ipcMain }, url) => {
    if (process.env.AMO_STUDIO_TEST !== "1") throw new Error("需要隔离测试进程");
    ipcMain.removeHandler("amo:host");
    ipcMain.handle("amo:host", () => ({ url, token: "rotated-fixture" }));
  }, endpoint);
  const reconnect = async () => {
    replies.clear();
    const count = sockets.length;
    await sockets[count - 1]!.close();
    await expect.poll(() => sockets.length, { timeout: 10_000 }).toBe(count + 1);
  };
  const nextRead = async (name: string) => {
    await expect.poll(() => held.has(name)).toBe(true);
    return { async fulfill(reply: Reply) {
      replies.set(name, reply);
      const reads = held.get(name)!;
      held.delete(name);
      await Promise.all(reads.map(route => route.fulfill(reply)));
    } };
  };
  return { path, headers, reconnect, nextRead };
}

test("看板卡片和任务顶栏共用猩球原单窗口，首次居中，重开保留位置和大小", async () => {
  const cards = [
    { projectId: "pj_alphatest", itemId: "cd_firstcard", key: "#28", title: "核对任务说明", description: "确认首次登录流程" },
    { projectId: "pj_betatest", itemId: "cd_secondcard", key: "#73", title: "检查结算界面", description: "补充奖励明细" },
  ];
  let revision = 1;
  let auth = 401;
  const fixture = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/ai/api/board/me") return response.writeHead(auth).end("{}");
    if (url.pathname === "/api/v1/auth/login") { auth = 200; return response.end("OK"); }
    const card = cards.find(c => c.projectId === url.searchParams.get("project") && c.itemId === url.searchParams.get("card"));
    if (url.pathname !== "/ai/board/" || !card) return response.writeHead(404).end();
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(
      `<!doctype html><html lang="zh-CN"><style>
        body {margin:0;background:#20252d;color:#e6ebf0;font:14px "Microsoft YaHei";color-scheme:dark}
        header,section {padding:16px 24px} header {border-bottom:1px solid #343943} header button {float:right}
        h2 {font-size:18px;margin:0 0 16px} label {display:inline-grid;width:48%;gap:8px;vertical-align:top;color:#a7b3c1}
        select {background:#101419;color:#e6ebf0;border:1px solid #475461;border-radius:5px;font:inherit} option {padding:5px 12px}
      </style><body>
        <div class="bd-app"><main class="bd-main">项目看板</main><aside class="bd-aside">项目列表</aside>
        <div class="bd-panel-scrim"><aside class="bd-panel" style="width:620px">
          <header class="bd-panel-head">${card.key}<button aria-label="关闭" onclick="this.closest('aside').remove()">×</button></header>
          <article class="bd-panel-body"><section>
            <h2>${card.key} ${card.title} · ${card.description} · 第 ${revision} 版</h2>
            <label>状态<select ${card === cards[0] ? "" : 'aria-label="状态"'}>
              <option>待规划</option><option>待办</option><option>进行中</option>
              <option ${card === cards[0] ? "selected" : ""}>待验收</option><option ${card === cards[1] ? "selected" : ""}>完成</option>
            </select></label>
            <label>负责人<select aria-label="负责人"><option>未分配</option><option>完成</option></select></label>
          </section><button id="approve">通过</button><button>打回</button><textarea aria-label="评论"></textarea></article>
          <script>
            const picker = document.querySelector('select');
            const original = picker.cloneNode(true);
            document.querySelector('#approve').onclick = () => {
              original.value = '完成';
              picker.replaceWith(original);
            };
          </script>
        </aside></div></div></body></html>`);
  });
  const port = await listenInStudioRange(fixture);
  const studio = await launchStudio({ dsh: true, env: { AMO_STUDIO_TEST_GORILLA_ORIGIN: `http://127.0.0.1:${port}` } });
  try {
    const { page, app } = studio;
    await studio.api("PUT", "/api/settings", { teamTasksEnabled: true });
    const workspace = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("GorillaPreview") });
    const sockets: WebSocketRoute[] = [];
    await page.routeWebSocket(/\/api\/events\?/, ws => {
      sockets.push(ws);
      if (new URL(ws.url()).port !== String(port)) ws.connectToServer();
    });
    await page.reload();
    await expect.poll(() => sockets.length).toBe(1);
    const button = page.getByTestId("session-gorilla-link");
    const preview = page.getByRole("dialog", { name: /猩球原单/ });
    let placement: { x: number; y: number; width: number; height: number } | undefined;
    for (const [index, card] of cards.entries()) {
      const { itemId, ...input } = card;
      const { taskId } = await studio.api<{ taskId: string }>("POST", `/api/team-board/gorilla/cards/${itemId}/todo`, { ...input, workspaceId: workspace.id });
      const session = index ? await studio.api<Session>("POST", `/api/tasks/${taskId}/sessions`, { profileId: "dsh-mock" }) : null;
      if (index) await page.getByTestId("scope-ws-GorillaPreview").click();
      const checkWindow = async () => {
        if (auth === 401) await preview.getByRole("button", { name: "登录猩球办公" }).click();
        if (auth === 503) {
          await expect(preview.getByRole("alert")).toContainText("无法打开");
          auth = 200;
          await preview.getByRole("button", { name: "重试" }).click();
        }
        await expect(page.locator(".gorilla-card-open")).toHaveCount(1);
        const cardPage = () => app.windows().find(child => child.url().includes("/ai/board/?project="));
        await expect.poll(() => !!cardPage()).toBe(true);
        const child = cardPage()!;
        await expect(child.locator(".bd-panel-body h2")).toHaveText(`${card.key} ${card.title} · ${card.description} · 第 ${revision} 版`);
        const status = child.getByLabel("状态");
        await expect(status).toHaveValue(index ? "完成" : "待验收");
        await expect(status.locator("option:enabled")).toHaveText(["待规划", "待办", "进行中", "待验收"]);
        await expect(status.locator("option[hidden]:disabled")).toHaveText("完成");
        await expect(child.getByLabel("负责人").locator("option:enabled:not([hidden])")).toHaveText(["未分配", "完成"]);
        await expect(child.locator(".bd-panel-head")).toContainText(card.key);
        await expect(child.locator(".bd-main")).toBeHidden();
        await expect(child.locator(".bd-aside")).toBeHidden();
        await expect(child.locator(".bd-panel-head")).toHaveCSS("-webkit-app-region", "drag");
        await expect(child.getByRole("button", { name: "关闭" })).toHaveCSS("-webkit-app-region", "no-drag");
        expect(await child.evaluate(() => "amo" in window)).toBe(false);
        const win = await app.browserWindow(child);
        const info = await win.evaluate(w => ({
          bounds: w.getContentBounds(), parent: w.getParentWindow()!.getContentBounds(), movable: w.isMovable(), resizable: w.isResizable(),
        }));
        expect(info.movable && info.resizable).toBe(true);
        if (placement) expect(info.bounds).toEqual(placement);
        else {
          expect(info.bounds.width).toBe(820);
          expect(info.bounds.x - info.parent.x).toBe(Math.round((info.parent.width - info.bounds.width) / 2));
          expect(info.bounds.y - info.parent.y).toBe(Math.round((info.parent.height - info.bounds.height) / 2));
        }
        return { child, win, info };
      };
      const localCard = page.getByTestId("task-card").filter({ hasText: card.title });
      const chip = localCard.getByTestId("card-gorilla-link");
      await expect(chip).toHaveText(`猩球 ${card.key}`);
      await expect(chip).toHaveAttribute("title", `打开猩球原单 ${card.key} ${card.title}`);
      await expect(chip.locator("svg.lucide-app-window")).toBeVisible();
      if (index) await screenshot(app, "studio", "gorilla-board-card-trigger", page);
      await chip.click();
      const fromBoard = await checkWindow();
      await expect(localCard).toBeVisible();
      await expect(page.locator(".taskpage, #studio-team-board")).toHaveCount(0);
      await page.mouse.click(40, 200);
      await expect(preview).toHaveCount(0);
      await expect.poll(() => fromBoard.child.isClosed()).toBe(true);
      await expect(chip).toBeVisible();
      const reads: string[] = [];
      page.on("request", request => {
        if (request.method() === "GET" && new URL(request.url()).pathname === `/api/team-board/local/${taskId}/reference`) reads.push(request.method());
      });
      await localCard.locator(".card-title").click();
      await expect(button).toHaveText(`猩球 ${card.key}`);
      await expect(button).toHaveAttribute("title", `打开猩球原单 ${card.key} ${card.title}`);
      await expect(button).toHaveAttribute("aria-expanded", "false");
      await expect(button.locator("svg.lucide-app-window")).toHaveCount(1);
      await page.getByTestId("sidebar-activity").click();
      const summary = page.locator(".tb-source-summary");
      await expect(summary).toHaveText(`${card.key} · ${card.title}`);
      await expect(summary).toHaveAttribute("title", card.title);
      expect(reads).toEqual(["GET"]);
      await expect(page.getByText("正在读取这个模型的选项…", { exact: true })).toHaveCount(0);
      await screenshot(app, "studio", `work-order-source-${index + 1}`, page);
      const composer = page.getByRole("textbox", { name: "输入消息" });
      if (session) {
        await expect(page.getByTestId("session-id")).toHaveAttribute("data-id", session.id);
        await composer.fill("还没发出的草稿");
        await page.getByTestId("sidebar-collapse").click();
      }
      const open = async () => {
        const infoButton = page.getByRole("button", { name: "任务信息", exact: true });
        if (await infoButton.isVisible()) {
          await infoButton.click();
          const compact = page.getByRole("button", { name: `猩球原单 猩球 ${card.key}` });
          await expect(compact.locator("svg.lucide-app-window")).toBeVisible();
          await expect(compact).toHaveAttribute("title", `打开猩球原单 ${card.key} ${card.title}`);
          await compact.click();
        } else {
          await expect(button.locator("svg.lucide-app-window")).toBeVisible();
          await button.click();
        }
        const opened = await checkWindow();
        await expect(button).toHaveAttribute("aria-expanded", "true");
        await expect(page.locator(".taskpage")).toBeVisible();
        if (session) {
          await expect(page.getByTestId("session-id")).toHaveAttribute("data-id", session.id);
          await expect(composer).toHaveText("还没发出的草稿");
        }
        return opened;
      };
      const { child, win, info } = await open();
      const status = child.getByLabel("状态");
      if (!index) {
        // Chromium's native popup is outside the screenshot. Show the same options inline for the snapshot.
        await status.evaluate(select => (select as HTMLSelectElement).size = 5);
        await child.locator(".bd-panel-body section").screenshot({ path: join(studioRoot, "screenshots/studio/gorilla-status-after.png") });
        await status.evaluate(select => (select as HTMLSelectElement).size = 1);
      }
      await status.selectOption({ label: "进行中" });
      await expect(status).toHaveValue("进行中");
      await status.press("End");
      await expect(status).toHaveValue("待验收");
      await expect(child.getByRole("button", { name: "打回" })).toBeEnabled();
      await child.getByRole("button", { name: "通过" }).click();
      await expect(status).toHaveValue("完成");
      await expect(status.locator("option[hidden]:disabled")).toHaveText("完成");
      if (!index) await child.locator(".bd-panel-body section").screenshot({ path: join(studioRoot, "screenshots/studio/gorilla-status-approved.png") });
      await child.getByRole("textbox", { name: "评论" }).fill("保留未提交内容");
      if (!session) {
        const readAgain = page.waitForResponse(res => new URL(res.url()).pathname === `/api/team-board/local/${taskId}/reference` && res.ok());
        await sockets[0]!.close();
        await expect.poll(() => sockets.length, { timeout: 10_000 }).toBe(2);
        await readAgain;
        await expect(button).toHaveAttribute("aria-expanded", "true");
        await expect(child.getByRole("textbox", { name: "评论" })).toHaveValue("保留未提交内容");
        expect(reads).toEqual(["GET", "GET"]);
      }
      await win.evaluate((w, second) => {
        const { x, y } = w.getContentBounds();
        w.setContentBounds({ x: x + 60, y: y - 40, width: second ? 686 : 540, height: second ? 492 : 590 });
      }, !!index);
      // Windows can include its invisible resize borders in a frameless window's bounds.
      const resized = await win.evaluate(w => w.getContentBounds());
      placement = resized;
      expect(resized.x).toBeGreaterThan(info.bounds.x + 40);
      expect(resized.y).toBeLessThan(info.bounds.y - 20);
      if (index) expect(resized.width).toBeGreaterThan(info.bounds.width + 120);
      else expect(resized.width).toBeLessThan(info.bounds.width - 240);
      expect(resized.height).toBeLessThan(info.bounds.height - 80);
      await expect(child.locator(".bd-panel")).toHaveCSS("width", `${resized.width}px`);
      await expect(child.locator(".bd-panel")).toHaveCSS("height", `${resized.height}px`);
      await expect(child.getByRole("textbox", { name: "评论" })).toHaveValue("保留未提交内容");
      await child.getByRole("button", { name: "关闭" }).click().catch(error => { if (!child.isClosed()) throw error; });
      await expect(preview).toHaveCount(0);
      await expect(button).toHaveAttribute("aria-expanded", "false");
      if (session) await expect(page.getByTestId("sidebar-expand")).toBeVisible();
      else await expect(page.getByTestId("sidebar-activity")).toHaveAttribute("aria-pressed", "true");
      revision++;
      const reopened = await open();
      if (session) await page.mouse.click(40, 200);
      else await reopened.child.keyboard.press("Escape").catch(error => { if (!reopened.child.isClosed()) throw error; });
      await expect(preview).toHaveCount(0);
      await expect.poll(() => reopened.child.isClosed()).toBe(true);
      await expect(button).toHaveAttribute("aria-expanded", "false");
      if (!session) {
        const active = await open();
        await studio.api("PUT", "/api/settings", { teamTasksEnabled: false });
        await expect(button).toHaveCount(0);
        await expect(summary).toHaveCount(0);
        await expect.poll(() => active.child.isClosed()).toBe(true);
        await studio.api("PUT", "/api/settings", { teamTasksEnabled: true });
        await expect(button).toHaveAttribute("aria-expanded", "false");
        await expect(summary).toHaveText(`${card.key} · ${card.title}`);
        await expect(preview).toHaveCount(0);
        await page.getByRole("button", { name: "移除链接", exact: true }).click();
        await expect(button).toHaveCount(0);
        await expect(summary).toHaveCount(0);
        const removed = page.locator(".toast").filter({ hasText: "原单链接已移除。" });
        await removed.getByRole("button", { name: "关闭提示" }).click();
        await expect(removed).toHaveCount(0);
      } else {
        const active = await open();
        const comment = active.child.getByRole("textbox", { name: "评论" });
        await comment.fill("换端口后保留评论");
        await expect(comment).toHaveValue("换端口后保留评论");
        const taskElement = await page.locator(".taskpage").elementHandle();
        const { path, headers, reconnect, nextRead } = await rotatePreviewHost(studio, `http://127.0.0.1:${port}`, taskId, sockets);
        await reconnect();
        const settingsRead = await nextRead("/api/settings");
        await expect(button).toHaveCount(0);
        await expect(page.getByTestId("session-id")).toHaveAttribute("data-id", session.id);
        expect(await taskElement!.evaluate(el => el.isConnected)).toBe(true);
        await expect(preview).toHaveCount(1);
        expect(active.child.isClosed()).toBe(false);
        await expect(comment).toHaveValue("换端口后保留评论");
        await settingsRead.fulfill({ headers, json: await studio.api("GET", "/api/settings") });
        const referenceRead = await nextRead(path);
        await expect(comment).toHaveValue("换端口后保留评论");
        await referenceRead.fulfill({ headers, status: 503 });
        await expect(comment).toHaveValue("换端口后保留评论");
        await reconnect();
        await (await nextRead("/api/settings")).fulfill({ headers, json: await studio.api("GET", "/api/settings") });
        await (await nextRead(path)).fulfill({ headers, json: await studio.api("GET", path) });
        await expect(button).toHaveAttribute("aria-expanded", "true");
        await expect(button).toHaveText(`猩球 ${card.key}`);
        await expect(comment).toHaveValue("换端口后保留评论");
        await expect(composer).toHaveText("还没发出的草稿");
        await reconnect();
        await (await nextRead("/api/settings")).fulfill({ headers, json: await studio.api("GET", "/api/settings") });
        await (await nextRead(path)).fulfill({ headers, json: null });
        await expect.poll(() => active.child.isClosed()).toBe(true);
        await expect(button).toHaveCount(0);
        await expect(preview).toHaveCount(0);
      }
      auth = 503;
    }
  } finally {
    await studio.close();
    fixture.close();
  }
});

test("团队看板返回上一页，顶栏、鼠标侧键和快捷键共用工作台历史", async () => {
  const fixture = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    if (path === "/ai/api/board/me") return response.writeHead(200, { "content-type": "application/json" }).end("{}");
    if (path === "/ai/board/") return response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end('<!doctype html><title>团队看板</title><button>查看任务</button>');
    return response.writeHead(404).end();
  });
  const port = await listenInStudioRange(fixture);
  const studio = await launchStudio({ env: { AMO_STUDIO_TEST_GORILLA_ORIGIN: `http://127.0.0.1:${port}` } });
  try {
    const { page, app } = studio;
    await studio.api("PUT", "/api/settings", { teamTasksEnabled: true });
    const workspace = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("History") });
    await studio.api("POST", "/api/tasks", { title: "返回前正在查看的任务", workspaceId: workspace.id });
    await page.getByTestId("task-card").filter({ hasText: "返回前正在查看的任务" }).click();
    const task = page.getByTestId("task-title");
    await expect(task).toHaveText("返回前正在查看的任务");
    const guest = () => app.evaluate(({ BrowserWindow, WebContentsView }) => {
      const view = BrowserWindow.getAllWindows().flatMap(win => win.contentView.children).find(child => child instanceof WebContentsView && child.webContents.getURL().includes("/ai/board/"));
      return view instanceof WebContentsView && view.getVisible() ? view.webContents.id : null;
    });
    await page.getByRole("navigation", { name: "范围" }).getByRole("button", { name: "团队任务", exact: true }).click();
    await expect.poll(guest).not.toBeNull();
    const id = (await guest())!;
    const input = (key: "back" | "forward" | "Alt+Left" | "Alt+Right" | "left") => app.evaluate(async ({ webContents }, { id, key }) => {
      const wc = webContents.fromId(id)!;
      if (key === "Alt+Left" || key === "Alt+Right") {
        for (const type of ["keyDown", "keyUp"] as const) wc.sendInputEvent({ type, keyCode: key === "Alt+Left" ? "Left" : "Right", modifiers: ["alt"] });
      } else {
        wc.debugger.attach();
        try {
          for (const type of ["mousePressed", "mouseReleased"]) await wc.debugger.sendCommand("Input.dispatchMouseEvent", { type, button: key, x: 28, y: 18, clickCount: 1 });
        } finally { wc.debugger.detach(); }
      }
    }, { id, key });
    await input("left");
    await page.getByTestId("nav-back").click();
    await expect(task).toHaveText("返回前正在查看的任务");
    await page.getByTestId("nav-forward").click();
    await expect.poll(guest).toBe(id);
    await input("back");
    await expect(task).toHaveText("返回前正在查看的任务");
    await screenshot(app, "studio", "gorilla-history-mouse-back", page);
    await page.getByTestId("nav-forward").click();
    await expect.poll(guest).toBe(id);
    await input("left");
    await input("Alt+Left");
    await expect(task).toHaveText("返回前正在查看的任务");
    await screenshot(app, "studio", "gorilla-history-key-back", page);
    await page.getByTestId("nav-forward").click();
    await expect.poll(guest).toBe(id);
    const card = page.getByTestId("task-card").filter({ hasText: "返回前正在查看的任务" });
    await page.getByTestId("scope-ws-History").click();
    await expect(card).toBeVisible();
    for (const key of ["forward", "Alt+Right"] as const) {
      await page.getByTestId("nav-back").click();
      await expect.poll(guest).toBe(id);
      await input(key);
      await expect(card).toBeVisible();
      await expect(page.getByTestId("nav-forward")).toBeDisabled();
    }
    await page.getByTestId("nav-back").click();
    await expect.poll(guest).toBe(id);
    await page.reload();
    await expect(page.locator(".gorilla-native-region")).toBeVisible();
    await expect.poll(guest).not.toBeNull();
    await page.getByTestId("nav-back").click();
    await expect(card).toBeVisible();
    await expect(page.getByTestId("nav-back")).toBeDisabled();
    await screenshot(app, "studio", "gorilla-history-restored-back", page);
  } finally {
    await studio.close();
    fixture.close();
  }
});

test("内嵌猩球原页跟随主题，右键卡片可创建本地待办或接入标准 Bot 工单向导", async () => {
  const projectId = "pj_gorillafixture", itemId = "cd_gorillafixture";
  const robot = { id: "rb_fixture", name: "猩球演练机器人" };
  const apiKey = "gbk_e2e_gorilla_bot_012345678901234567";
  let role = "todo";
  let assignee = { id: "rb_previous", kind: "robot", name: "之前的机器人" };
  const assignments: unknown[] = [];
  const claims: string[] = [];
  let extraComment = "";
  let loginExpired = false;
  const downloads: string[] = [];
  const file = { id: "bf_todo", name: "核对清单.txt", mime: "text/plain", size: 5 };
  const fixture = createServer(async (request, response) => {
    const path = new URL(request.url ?? "/", "http://127.0.0.1");
    const signedIn = request.headers.cookie?.includes("gorilla_fixture=active");
    const authedAgent = request.headers.authorization === `Bearer ${apiKey}`;
    if (path.pathname === "/ai/api/board/me") return response.writeHead(signedIn ? 200 : 401, { "content-type": "application/json" }).end('{"visible":true}');
    if (path.pathname === "/api/v1/auth/login") return response.writeHead(302, { location: "/", "set-cookie": "gorilla_fixture=active; HttpOnly; Path=/" }).end();
    if (path.pathname === "/") return response.end("已登录猩球办公");
    if (path.pathname.startsWith("/ai/api/board/files/") && signedIn) {
      downloads.push(path.pathname);
      return response.writeHead(200, { "content-type": "text/plain" }).end("hello");
    }
    if (path.pathname === `/ai/api/board/cards/${itemId}` && signedIn) {
      if (loginExpired) return response.writeHead(401).end();
      if (request.method === "PATCH") {
        let body = "";
        for await (const chunk of request) body += chunk;
        assignments.push({ header: request.headers["x-ai-request"], origin: request.headers.origin, body: JSON.parse(body) });
        assignee = { ...robot, kind: "robot" };
      }
      return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        comments: extraComment ? [{ id: "cm_todo", text: extraComment, files: [file] }] : [],
        card: { projectId, id: itemId, key: "#1", title: "核对承接说明", description: "核对团队原单的任务说明。", role, assignee },
      }));
    }
    // Agent API endpoints called by AMO Host
    if (path.pathname === "/ai/api/board/agent/me" && authedAgent) {
      return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ robot }));
    }
    if (path.pathname === "/ai/api/board/agent/projects" && authedAgent) {
      return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ projects: [{ id: projectId, name: "原生项目" }] }));
    }
    if (path.pathname === `/ai/api/board/agent/tasks/${itemId}` && authedAgent) {
      return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        project: { id: projectId, name: "原生项目" },
        card: { id: itemId, projectId, key: "#1", title: "核对承接说明", description: "右键接入 Bot 工单。", role, assignee, creator: { name: "策划" } },
        comments: [],
      }));
    }
    if (path.pathname === `/ai/api/board/agent/tasks/${itemId}/claim` && authedAgent && request.method === "POST") {
      claims.push(itemId);
      role = "doing";
      return response.writeHead(200, { "content-type": "application/json" }).end("{}");
    }
    if (path.pathname === "/ai/board/") return response.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'self'; frame-ancestors 'self'" }).end(`
      <!doctype html><html lang="zh-CN" data-theme="light"><meta charset="utf-8"><title>猩球原生看板</title><link rel="stylesheet" href="board.css">
      <h1>猩球原生看板</h1><main><section id="todo"><h2>待办</h2><button draggable="true" id="card" data-card="${itemId}">#1 核对承接说明</button></section><section id="doing"><h2>进行中</h2></section></main>
      <aside ${path.searchParams.get("project") === projectId && path.searchParams.get("card") === itemId ? "" : "hidden"}>原单详情 · 评论 · 变更记录</aside><script src="board.js"></script></html>`);
    if (path.pathname === "/ai/board/board.css") return response.writeHead(200, { "content-type": "text/css" }).end(":root{color-scheme:light}:root[data-theme=dark]{color-scheme:dark}body{font:16px system-ui;background:light-dark(#fff,#14191f);color:light-dark(#14191f,#eef3f8);padding:20px}main{display:grid;grid-template-columns:1fr 1fr;gap:14px}section,aside{border:1px solid #39516a;border-radius:10px;min-height:140px;padding:16px}button{padding:10px}");
    if (path.pathname === "/ai/board/board.js") return response.writeHead(200, { "content-type": "text/javascript" }).end(`const card=document.querySelector('#card'), lane=document.querySelector('#doing'); card.onclick=()=>document.querySelector('aside').hidden=false; card.ondragstart=(e)=>e.dataTransfer.setData('text/plain','card'); lane.ondragover=(e)=>e.preventDefault(); lane.ondrop=(e)=>{if(e.dataTransfer.getData('text/plain')==='card')lane.append(card)};`);
    return response.writeHead(404).end();
  });
  const port = await listenInStudioRange(fixture);
  const studio = await launchStudio({ env: { AMO_STUDIO_TEST_GORILLA_ORIGIN: `http://127.0.0.1:${port}` } });
  try {
    const { page, app } = studio;
    await studio.api("PUT", "/api/settings", { teamTasksEnabled: true });
    const repoPath = studio.workspace("GorillaSource");
    initGitWorkspace(repoPath);
    const workspace = await studio.api<Workspace>("POST", "/api/workspaces", { path: repoPath });
    const bot = await studio.api<{ id: string }>("POST", "/api/bots", { name: "派工演练 Bot", purpose: "验证猩球工单接单", memory: "", profileId: "codex-mock", workspaceId: workspace.id, enabled: true });
    const topic = await studio.api<{ id: string }>("POST", "/api/topics", { title: "验收流程", workspaceIds: [workspace.id] });
    const { task } = await studio.api<{ task: Task }>("POST", "/api/tasks", { title: "猩球原单关联", workspaceId: workspace.id });
    await page.route(`**/api/team-board/gorilla/local/${task.id}/reference`, (route) => route.fulfill({ json: { projectId, projectName: "原生项目", itemId, key: "#1", title: "核对承接说明" } }));

    await page.getByRole("navigation", { name: "范围" }).getByRole("button", { name: "团队任务", exact: true }).click();
    await page.getByRole("button", { name: "登录猩球办公" }).click();
    const guestState = () => app.evaluate(({ BrowserWindow, WebContentsView }) => {
      const view = BrowserWindow.getAllWindows()[0]?.contentView.children.find((child) => child instanceof WebContentsView && child.webContents.getURL().includes("/ai/board/"));
      if (!(view instanceof WebContentsView) || !view.getVisible()) return null;
      return view.webContents.executeJavaScript(`({ path:location.pathname, card:new URLSearchParams(location.search).get('card'), sandboxed:typeof window.amo==='undefined', lane:document.querySelector('#card')?.parentElement?.id, detail:!document.querySelector('aside').hidden, theme:document.documentElement.dataset.theme, started:performance.timeOrigin })`);
    });
    const captureGuest = async (name: string) => {
      const picture = await app.evaluate(async ({ BrowserWindow, WebContentsView }) => {
        const view = BrowserWindow.getAllWindows()[0]?.contentView.children.find((child) => child instanceof WebContentsView && child.webContents.getURL().includes("/ai/board/"));
        if (!(view instanceof WebContentsView)) throw new Error("没有找到猩球网页视图");
        const bounds = view.getBounds();
        const captured = await view.webContents.capturePage(undefined, { stayHidden: true });
        return { bounds, image: captured.toPNG().toString("base64") };
      });
      expect(picture.bounds.x).toBeGreaterThan(100);
      expect(picture.bounds.height).toBeGreaterThan(300);
      await writeFile(join(studioRoot, "screenshots", "studio", `${name}.png`), Buffer.from(picture.image, "base64"));
    };
    await expect.poll(guestState).toMatchObject({ path: "/ai/board/", sandboxed: true, lane: "todo" });
    const shown = await guestState();
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await expect.poll(guestState).toMatchObject({ theme: "dark", started: shown.started });
    await page.evaluate(() => { delete document.documentElement.dataset.theme; });
    await page.emulateMedia({ colorScheme: "light" });
    await expect.poll(guestState).toMatchObject({ theme: "light", started: shown.started });
    await page.emulateMedia({ colorScheme: "dark" });
    await expect.poll(guestState).toMatchObject({ theme: "dark", started: shown.started });
    await app.evaluate(async ({ BrowserWindow, WebContentsView }) => {
      const view = BrowserWindow.getAllWindows()[0]?.contentView.children.find((child) => child instanceof WebContentsView && child.webContents.getURL().includes("/ai/board/"));
      if (!(view instanceof WebContentsView)) throw new Error("没有找到猩球网页视图");
      await view.webContents.executeJavaScript(`(() => { const data = new DataTransfer(); document.querySelector('#card').dispatchEvent(new DragEvent('dragstart',{dataTransfer:data,bubbles:true})); document.querySelector('#doing').dispatchEvent(new DragEvent('drop',{dataTransfer:data,bubbles:true})); })()`);
    });
    await expect.poll(guestState).toMatchObject({ lane: "doing" });
    await captureGuest("gorilla-native-board");

    // The collapsed rail renders its labels outside the regular menu and popover system.
    const region = page.locator(".gorilla-native-region");
    await page.getByTestId("nav-collapse").click();
    const avatar = page.getByRole("group", { name: "机器人聊天" }).getByRole("button", { name: "派工演练 Bot" });
    await expect(avatar).toBeVisible();
    await page.locator(".scope-nav.collapsed").evaluate(async node => {
      await Promise.all(node.getAnimations().map(animation => animation.finished.catch(() => undefined)));
    });
    await page.keyboard.down("Alt");
    const label = page.locator(".nav-rail-dock-pill.is-peek").filter({ hasText: "派工演练 Bot" });
    await expect(label).toBeVisible();
    await expect.poll(guestState).toBeNull();
    await expect(region).toHaveCSS("background-image", /^url\("data:image\/png/);
    await screenshot(app, "studio", "gorilla-layer-alt", page);
    // Leave the portal mounted while its label moves outside the board and back.
    await label.evaluate(node => { node.style.translate = `0 ${24 - node.getBoundingClientRect().top}px`; });
    await expect.poll(guestState).toMatchObject({ lane: "doing", started: shown.started });
    await label.evaluate(node => { node.style.translate = ""; });
    await expect.poll(guestState).toBeNull();
    await avatar.click({ button: "right" });
    await page.keyboard.up("Alt");
    const menu = page.getByRole("menu", { name: "Bot 操作" });
    await expect(menu).toBeVisible();
    await expect.poll(guestState).toBeNull();
    await expect(region).toHaveCSS("background-image", /^url\("data:image\/png/);
    await screenshot(app, "studio", "gorilla-layer-menu", page);
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await page.mouse.move(720, 36);
    await expect.poll(guestState).toMatchObject({ lane: "doing", started: shown.started });
    await expect(region).toHaveCSS("background-image", "none");
    await avatar.hover();
    await expect(page.locator(".nav-rail-dock-pill").filter({ hasText: "派工演练 Bot" })).toBeVisible();
    await expect.poll(guestState).toBeNull();
    await expect(region).toHaveCSS("background-image", /^url\("data:image\/png/);
    await screenshot(app, "studio", "gorilla-layer-hover", page);
    await page.mouse.move(720, 36);
    await expect.poll(guestState).toMatchObject({ lane: "doing", started: shown.started });
    await expect(region).toHaveCSS("background-image", "none");
    await page.getByTestId("nav-expand").click();
    await page.locator(".scope-nav:not(.collapsed)").evaluate(async node => {
      await Promise.all(node.getAnimations().map(animation => animation.finished.catch(() => undefined)));
    });
    await expect.poll(guestState).toMatchObject({ lane: "doing", started: shown.started });
    await captureGuest("gorilla-layer-restored");

    // A floating element with no menu classes moves in and out using only a transform.
    const floating = await page.evaluateHandle(() => {
      const node = document.createElement("div");
      node.style.cssText = "position:fixed;top:8px;left:50%;width:60px;height:24px;z-index:999;background:currentColor";
      document.body.append(node);
      return node;
    });
    await floating.evaluate(node => { node.style.transform = "translateY(50vh)"; });
    await expect.poll(guestState).toBeNull();
    await floating.evaluate(node => { node.style.transform = ""; });
    await expect.poll(guestState).toMatchObject({ lane: "doing", started: shown.started });
    await floating.evaluate(node => node.remove());
    await floating.dispose();

    // 从本地任务跳回原单详情
    await page.getByTestId("scope-ws-GorillaSource").click();
    await page.getByText("猩球原单关联", { exact: true }).click();
    await page.getByTestId("sidebar-activity").click();
    await page.getByRole("button", { name: "查看猩球原单" }).click();
    await expect.poll(guestState).toMatchObject({ card: itemId, detail: true });
    await captureGuest("gorilla-native-original");

    // 只有明确选择「交给 AMO Bot」才能指派原单。
    const tryAssign = () => page.evaluate(async ({ itemId, robotId }) => {
      const api = (window as Window & { amo?: { teamGorilla?: { assignCard(itemId: string, robotId: string): Promise<void> } } }).amo?.teamGorilla;
      if (!api) throw new Error("猩球派工桥接尚未加载");
      try { await api.assignCard(itemId, robotId); return "accepted"; }
      catch { return "rejected"; }
    }, { itemId, robotId: robot.id });
    expect(await tryAssign()).toBe("rejected");

    const selectCard = (label: string) => app.evaluate(async ({ BrowserWindow, Menu, WebContentsView }, command) => {
      const window = BrowserWindow.getAllWindows()[0]!;
      const view = window.contentView.children.find((child) => child instanceof WebContentsView && child.webContents.getURL().includes("/ai/board/"));
      if (!(view instanceof WebContentsView)) throw new Error("没有找到猩球网页视图");
      const point = await view.webContents.executeJavaScript(`(() => {const r = document.querySelector('#card').getBoundingClientRect(); return {x: r.x + 5, y: r.y + 5};})()`);
      const original = Menu.prototype.popup;
      return new Promise<string>((resolve, reject) => {
        const timeout = setTimeout(() => { Menu.prototype.popup = original; reject(new Error("猩球右键菜单未打开")); }, 5000);
        Menu.prototype.popup = function () {
          clearTimeout(timeout);
          Menu.prototype.popup = original;
          const item = this.items.find((entry) => entry.label === command);
          if (!item) { reject(new Error("右键菜单缺少 " + command)); return; }
          Reflect.apply(item.click, item, [item, window, {}]);
          resolve(item.label);
        };
        view.webContents.emit("context-menu", {}, { ...point, isEditable: false });
      });
    }, label);

    // 仅登录网页，尚未连接机器人。项目和专题均能直接创建，原单保留原有负责人。
    const todo = page.getByRole("dialog", { name: "创建本地待办" });
    await selectCard("创建本地待办…");
    await expect(todo).toBeVisible();
    expect(await tryAssign()).toBe("rejected");
    await page.keyboard.press("Escape");
    await expect(todo).toHaveCount(0);
    await expect.poll(guestState).toMatchObject({ card: itemId, detail: true });
    for (const destination of ["验收流程", "GorillaSource"]) {
      if (destination === "GorillaSource") await expect(page.getByTestId("gorilla-active-link-bar")).toContainText("验收流程");
      await selectCard(destination === "验收流程" ? "创建本地待办…" : "再创建本地待办…");
      await expect(todo.getByText(/核对承接说明/)).toBeVisible();
      if (destination === "验收流程") {
        await screenshot(app, "studio", "gorilla-card-todo", page);
        await todo.getByRole("searchbox").fill("验收");
        await expect(todo.getByRole("region", { name: "项目" })).toHaveCount(0);
      } else {
        await page.emulateMedia({ colorScheme: "light" });
        await screenshot(app, "studio", "gorilla-card-todo-light", page);
        await page.emulateMedia({ colorScheme: "dark" });
      }
      await todo.getByRole("button", { name: new RegExp("^" + destination) }).click();
      await expect(page.getByTestId("task-title")).toContainText("核对承接说明");
      const state = await studio.api<{ tasks: Task[]; sessions: Session[] }>("GET", "/api/state");
      expect(state.tasks.filter((t) => t.title === "核对承接说明")).toHaveLength(destination === "验收流程" ? 1 : 2);
      const created = state.tasks.find((t) => t.title === "核对承接说明" && t.topicId === (destination === "验收流程" ? topic.id : null));
      expect(created).toMatchObject({ workspaceId: workspace.id, column: "todo", description: "核对团队原单的任务说明。" });
      expect(state.sessions.some((s) => s.taskId === created!.id)).toBe(false);
      if (destination === "GorillaSource") {
        // The session requests current data after creation, with the native board hidden and no Bot key.
        extraComment = "建卡后补充的评论";
        const session = await studio.api<Session>("POST", `/api/tasks/${created!.id}/sessions`, { profileId: moduleReader });
        const read = async (args: object, expected: string) => {
          const seen = new Set((await items(studio, session.id)).map((entry) => entry.id));
          await submitMessage(studio, session.id, `[[mcp: team_task_get ${JSON.stringify(args)}]]`);
          // The mock answer echoes only the first 200 characters. Check this turn's actual tool output.
          await expect.poll(async () => JSON.stringify((await items(studio, session.id)).filter((entry) =>
            !seen.has(entry.id) && entry.type === "tool")), { timeout: 25_000 }).toContain(expected);
          await expect.poll(async () => (await snapshot(studio)).sessions.find((s) => s.id === session.id)?.status).toBe("idle");
        };
        await read({ section: "details" }, extraComment);
        await read({ section: "attachment", fileId: "bf_other" }, "找不到这个附件");
        expect(downloads).toEqual([]);
        await read({ section: "attachment", fileId: file.id }, "核对清单.txt");
        expect(downloads).toEqual(["/ai/api/board/files/bf_todo"]);
        loginExpired = true;
        await read({}, "重新登录猩球办公");
        loginExpired = false;
      }
      await page.getByTestId("sidebar-activity").click();
      await page.getByRole("button", { name: "查看猩球原单" }).click();
      await expect.poll(guestState).toMatchObject({ card: itemId, detail: true });
    }
    expect(assignments).toEqual([]);
    expect(claims).toEqual([]);
    expect(role).toBe("todo");

    await studio.api("POST", "/api/team-board/gorilla/connect", { key: apiKey });
    expect(await selectCard("交给 AMO Bot…")).toBe("交给 AMO Bot…");

    const intake = page.getByRole("dialog", { name: "交给 Bot" });
    await expect(intake.getByText("#1")).toBeVisible();
    await expect(intake.getByText("核对承接说明")).toBeVisible();
    const botSearch = intake.getByRole("searchbox", { name: "搜索机器人" });
    await botSearch.fill("验证猩球工单接单");
    await intake.getByRole("group", { name: "接单机器人" }).locator("button").filter({ hasText: "派工演练 Bot" }).click();
    await botSearch.clear();
    const chosenBot = intake.locator('.plane-bot-choice[aria-pressed="true"]');
    await expect(chosenBot.locator(".bot-avatar")).toBeVisible();
    await expect(chosenBot.locator(".bot-model-summary .mark")).toBeVisible();
    await expect(chosenBot.locator(".bot-model-summary")).toContainText("思考");
    await screenshot(app, "studio", "gorilla-intake-robots", page);
    await expect(intake.getByRole("tab").last().locator(".plane-intake-step-num")).toHaveText("2");
    await studio.api("POST", "/api/bots", { name: "核对助手", purpose: "核实交付记录", memory: "", profileId: "codex-mock", model: "mock-model", effort: "medium", avatar: "mascot:B1", workspaceId: workspace.id, enabled: true });
    const alternate = intake.locator(".plane-bot-choice").filter({ hasText: "核对助手" });
    await alternate.click();
    await expect(chosenBot.locator(".plane-bot-choice-meta")).toHaveText("核实交付记录");
    await expect(chosenBot.locator(".bot-model-summary")).toContainText("mock-model");
    await expect(chosenBot.locator(".effort-summary")).toHaveText("思考 中");
    await expect(chosenBot.locator(".bot-model-summary .mark")).toBeVisible();
    const chosenAvatar = await chosenBot.locator(".bot-avatar img").getAttribute("src");
    await intake.getByRole("button", { name: "下一步" }).click();
    await expect(intake.locator(".plane-intake-assignee strong")).toHaveText("核对助手");
    await expect(intake.locator(".plane-intake-assignee img")).toHaveAttribute("src", chosenAvatar!);
    await intake.getByRole("button", { name: "更换", exact: true }).click();
    const box = (await intake.boundingBox())!;
    await page.mouse.move(box.x + box.width - 5, box.y + box.height - 5);
    await page.mouse.down();
    await page.mouse.move(box.x + 410, box.y + 512, { steps: 10 });
    await page.mouse.up();
    await expect.poll(async () => (await intake.boundingBox())!.width).toBeLessThan(480);
    expect(await intake.locator(".plane-intake-content").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await screenshot(app, "studio", "gorilla-intake-narrow", page);
    await intake.locator(".plane-bot-choice").filter({ hasText: "派工演练 Bot" }).click();
    await intake.getByRole("button", { name: "下一步" }).click();
    await expect(intake.locator(".plane-intake-assignee strong")).toHaveText("派工演练 Bot");
    await expect(intake.getByRole("button", { name: "开始接单" })).toBeInViewport();
    const small = (await intake.boundingBox())!;
    await page.mouse.move(small.x + small.width - 5, small.y + small.height - 5);
    await page.mouse.down();
    await page.mouse.move(small.x + box.width - 5, small.y + 630, { steps: 10 });
    await page.mouse.up();
    await expect.poll(async () => (await intake.boundingBox())!.width).toBeCloseTo(box.width, 0);
    const branch = "feature/merge";
    execFileSync("git", ["branch", branch], { cwd: repoPath, windowsHide: true });
    const endpoint = "/api/team-board/intake-center";
    const { settings, revision } = await studio.api<IntakeCenterView>("GET", endpoint);
    const configured = await studio.api<IntakeCenterView>("PUT", endpoint, { revision, settings: { ...settings, enabled: false, scopes: [
      { id: "board-delivery", workspaceId: workspace.id, conditions: { enabled: true, projectIds: [projectId], keywords: [], requesters: [],
        startBranch: branch, delivery: { branch, mode: "auto" } } },
    ] } });
    const preview = intake.getByRole("region", { name: "项目交付设置" });
    await expect(preview).toContainText("origin/feature/merge");
    await expect(preview).toContainText("自动核验");
    await expect(intake.getByRole("checkbox", { name: "创建独立工作树（worktree）" })).toBeDisabled();
    await expect(intake.getByRole("button", { name: "开始接单" })).toBeEnabled();
    await expect(page.getByText("已在「GorillaSource」创建待办。", { exact: true })).toBeHidden({ timeout: 10_000 });
    await screenshot(app, "studio", "gorilla-card-delivery", page);
    await studio.api("PUT", endpoint, { revision: configured.revision, settings });
    await intake.getByRole("group", { name: "本地 Git 项目" }).getByRole("button", { name: /GorillaSource/ }).click();
    const worktree = intake.getByRole("checkbox", { name: "创建独立工作树（worktree）" });
    await expect(worktree).toBeChecked();
    const checkout = intake.getByRole("radiogroup", { name: "本单检出方式" });
    await expect(checkout.getByRole("radio", { name: "跟随设置" })).toBeChecked();
    await checkout.getByRole("radio", { name: "按需检出" }).check();
    await expect(intake).toContainText("本单使用按需检出");
    await screenshot(app, "studio", "checkout-mode-team", page);
    await intake.getByRole("button", { name: "上一步" }).click();
    await expect(chosenBot).toContainText("派工演练 Bot");
    await intake.getByRole("button", { name: "下一步" }).click();
    await expect(checkout.getByRole("radio", { name: "按需检出" })).toBeChecked();
    await worktree.uncheck();
    await expect(checkout).toHaveCount(0);
    await expect(intake.getByRole("button", { name: "开始接单" })).toBeEnabled();
    await screenshot(app, "studio", "gorilla-card-dispatch", page);
    await intake.getByRole("button", { name: "开始接单" }).click();
    await expect(intake).toHaveCount(0, { timeout: 25_000 });
    await expect(page.getByTestId("thread-head").locator(".bot-chat-identity")).toHaveText("派工演练 Bot · #1 · 核对承接说明");
    const botPanel = page.getByRole("complementary", { name: "派工演练 Bot 的 Bot 侧栏" });
    const chats = botPanel.getByRole("region", { name: "Bot 聊天列表" });
    const ticketChat = chats.getByRole("button", { name: /^#1 · 核对承接说明/ });
    await expect(ticketChat).toHaveAttribute("aria-current", "true");

    // 验证已指派猩球机器人、已领单进入 doing、且已创建标准 Bot 工单并出现在 Bots 工单列表
    expect(assignments).toEqual([{ header: "1", origin: `http://127.0.0.1:${port}`, body: { assignee: { id: robot.id, kind: "robot" } } }]);
    expect(claims).toEqual([itemId]);
    const job = await studio.api<PlaneBotJob>("GET", `/api/team-board/gorilla/cards/${itemId}/bot?source=${encodeURIComponent(gorillaBoardSource(projectId))}`);
    expect(job).toMatchObject({ botId: bot.id, workspaceId: workspace.id, useWorktree: false, manualIntake: true, rootTaskId: expect.any(String) });
    expect(job.botSessionId).toBe(planeTicketChatId(job.jobId!));
    expect(job.botTaskId).not.toBe(job.rootTaskId);
    expect(await studio.api<Session[]>("GET", `/api/bots/${bot.id}/chats`)).toMatchObject([{ id: job.botSessionId, title: "#1 · 核对承接说明", taskId: job.botTaskId, topicId: null }]);
    const botJobs = await studio.api<PlaneBotJob[]>("GET", `/api/team-board/bots/${bot.id}/jobs?unfinished=1`);
    expect(botJobs.some((entry) => entry.jobId === job.jobId)).toBe(true);

    await page.getByTestId("bots-nav").getByRole("button", { name: "派工演练 Bot", exact: true }).press("Enter");
    await botPanel.getByRole("button", { name: "聊天", exact: true }).click();
    await expect(chats.getByRole("button", { name: /^主聊天/ })).toHaveAttribute("aria-current", "true");
    const search = chats.getByRole("searchbox", { name: "搜索聊天" });
    await search.fill("#1");
    await expect(ticketChat).toBeVisible();
    await ticketChat.click();
    await expect(ticketChat).toHaveAttribute("aria-current", "true");
    await expect(page.getByTestId("thread-head").locator(".bot-chat-identity")).toHaveText("派工演练 Bot · #1 · 核对承接说明");
    await search.clear();
    const composer = page.getByRole("textbox", { name: "输入消息" });
    await composer.fill("核对 #1 工单现在的进度");
    await composer.press("Control+Enter");
    await expect(page.getByText("MOCK: 核对 #1 工单现在的进度", { exact: true })).toBeVisible();
    await screenshot(app, "studio", "gorilla-ticket-chat", page);

    const currentLead = async () => {
      const { state } = await leadState(studio, job.rootTaskId!);
      return state?.kind === "appointed" ? state.term : undefined;
    };
    await expect.poll(async () => (await currentLead())?.runState).toBe("idle");
    const leadId = (await currentLead())!.sessionId!;
    const ticket = page.getByTestId("plane-bot-conversation-job");
    // The offline module fixture uses an echo-only server for the lead. The standard mock exercises real MCP dispatch.
    if (moduleReader === "codex-mock") {
      const split = { summary: "复核承接说明", operationKey: "ticket-pause-worker", tasks: [
        { key: "verify", title: "核对启动入口", firstMessage: "只读核对入口", execution: { kind: "project" } },
      ] };
      await submitMessage(studio, leadId, `[[mcp: task_plan_propose ${JSON.stringify(split)}]]`);
      const worker = async () => {
        const state = await snapshot(studio);
        const child = state.tasks.find(t => t.managerTaskId === job.rootTaskId && t.title === "核对启动入口");
        return child && state.sessions.find(s => s.taskId === child.id && s.kind === "main" && !s.archivedAt);
      };
      await expect.poll(async () => (await worker())?.status, { timeout: 25000 }).toBe("idle");
      const workerId = (await worker())!.id;
      await studio.api("POST", `/api/sessions/${workerId}/interrupt`);
      await expect(ticket.getByRole("button", { name: "打开执行卡" })).toBeVisible({ timeout: 15000 });
      await expect(ticket).toContainText("1 张执行卡已暂停");
      await expect(ticket.getByRole("button", { name: "恢复主控" })).toHaveCount(0);
      await screenshot(app, "studio", "gorilla-ticket-paused-worker", page);
      await ticket.getByRole("button", { name: "打开执行卡" }).click();
      await expect(page.getByTestId("task-title")).toHaveText("核对启动入口");
      await composer.fill("继续核对承接说明");
      await composer.press("Control+Enter");
      await expect.poll(async () => (await items(studio, workerId)).some(row => row.type === "agent" && row.markdown.includes("继续核对承接说明")), { timeout: 25000 }).toBe(true);
      await page.getByRole("button", { name: "后退", exact: true }).click();
      await expect(ticket).toBeVisible();
      await expect(ticket).not.toContainText("执行卡已暂停");
      await expect.poll(async () => (await currentLead())?.runState).toBe("idle");
    }
    const stopLead = async () => {
      await studio.api("POST", `/api/sessions/${leadId}/interrupt`);
      await expect(ticket.getByRole("button", { name: "恢复主控" })).toBeVisible();
      await expect(composer).toBeEditable();
    };
    await stopLead();
    await screenshot(app, "studio", "gorilla-ticket-paused", page);
    const leadTurns = async () => (await items(studio, leadId)).filter(row => row.type === "turn");
    const beforeResume = (await leadTurns()).length;
    await ticket.getByRole("button", { name: "恢复主控" }).click();
    await expect.poll(async () => (await leadTurns()).length, { timeout: 15000 }).toBe(beforeResume + 1);
    await expect.poll(async () => (await leadTurns()).at(-1)?.state).toBe("completed");
    await expect.poll(async () => (await currentLead())?.runState).toBe("idle");
    await expect(ticket.getByRole("button", { name: "恢复主控" })).toHaveCount(0);
    await expect(page.getByText(/已提交续办要求/)).toBeHidden({ timeout: 10000 });
    await stopLead();
    await ticket.getByRole("button", { name: "查看工单" }).click();
    const dialog = page.getByRole("dialog", { name: "Bot 工单" });
    await expect(dialog.getByRole("button", { name: "恢复主控" })).toBeVisible();
    await screenshot(app, "studio", "gorilla-ticket-paused-details", page);
    await dialog.getByRole("button", { name: "打开主控" }).click();
    const paused = page.getByRole("group", { name: "主控已暂停" });
    await expect(paused).toBeVisible();
    const request = "按现有记录整理这次检查并提交交付";
    await composer.fill(request);
    await composer.press("Control+Enter");
    expect((await currentLead())?.runState).toBe("paused");
    await screenshot(app, "studio", "gorilla-ticket-paused-lead", page);
    await paused.getByRole("button", { name: "恢复主控" }).click();
    await expect.poll(async () => (await currentLead())?.runState).toBe("idle");
    await expect(paused).toHaveCount(0);
    expect(await leadTurns()).toHaveLength(beforeResume + 1);
    await composer.press("Control+Enter");
    await expect(page.getByText("MOCK: " + request, { exact: true })).toBeVisible();
    expect((await currentLead())?.sessionId).toBe(leadId);
    expect((await items(studio, leadId)).filter(row => row.type === "user" && row.text.includes(request))).toHaveLength(1);
  } finally {
    await studio.close();
    fixture.close();
  }
});

test("左栏团队任务数字红点合并统计我的与当前连接机器人，并支持按看板自定义列", async () => {
  const robot = { id: "rb_badge_main", name: "角标测试机器人" };
  const fixture = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/ai/api/board/me") {
      return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        visible: true,
        me: { id: "u_owner_1", name: "李林" },
        projects: [
          { id: "pj_badge01", name: "核心客户端" },
          { id: "pj_badge02", name: "自定义研发看板" },
        ],
      }));
    }
    if (url.pathname === "/ai/api/board/projects/pj_badge01") {
      return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        me: { id: "u_owner_1", name: "李林" },
        project: {
          id: "pj_badge01",
          name: "核心客户端",
          columns: [
            { id: "col_todo", name: "待办", role: "todo" },
            { id: "col_doing", name: "进行中", role: "doing" },
            { id: "col_review", name: "待验收", role: "review" },
          ],
        },
        cards: [
          { id: "cd_mine0001", columnId: "col_todo", role: "todo", assignee: { id: "u_owner_1", kind: "person", name: "李林" } },
          { id: "cd_robot001", columnId: "col_doing", role: "doing", assignee: { id: robot.id, kind: "robot", name: robot.name } },
          { id: "cd_otherbot", columnId: "col_todo", role: "todo", assignee: { id: "rb_other_bot", kind: "robot", name: "其他机器人" } },
          { id: "cd_review01", columnId: "col_review", role: "review", assignee: { id: "u_owner_1", kind: "person", name: "李林" } },
        ],
      }));
    }
    if (url.pathname === "/ai/api/board/projects/pj_badge02") {
      return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        me: { id: "u_owner_1", name: "李林" },
        project: {
          id: "pj_badge02",
          name: "自定义研发看板",
          columns: [
            { id: "col_pool", name: "需求池" },
            { id: "col_dev", name: "研发中" },
            { id: "col_qa", name: "测试中" },
          ],
        },
        cards: [
          { id: "cd_c_mine01", columnId: "col_pool", assignee: { id: "u_owner_1", kind: "person", name: "李林" } },
          { id: "cd_c_robot1", columnId: "col_dev", assignee: { id: robot.id, kind: "robot", name: robot.name } },
          { id: "cd_c_qa0001", columnId: "col_qa", assignee: { id: "u_owner_1", kind: "person", name: "李林" } },
        ],
      }));
    }
    return response.writeHead(404).end();
  });
  const port = await listenInStudioRange(fixture);
  const studio = await launchStudio({ env: { AMO_STUDIO_TEST_GORILLA_ORIGIN: `http://127.0.0.1:${port}` } });
  try {
    const { page, app } = studio;
    const cors = { "access-control-allow-origin": "*" };
    await page.route("**/api/team-board/gorilla/status", (route) =>
      route.fulfill({ headers: cors, json: { robot, projects: [{ id: "pj_badge01", name: "核心客户端" }, { id: "pj_badge02", name: "自定义研发看板" }], error: "" } }),
    );
    await studio.api("PUT", "/api/settings", { teamTasksEnabled: true });

    // 展开态左栏应显示合并后的红色数字 2（我的 1 · 机器人 1）
    const expandedBadge = page.getByTestId("nav-team-badge");
    await expect(expandedBadge).toHaveText("2", { timeout: 15_000 });
    await expect(page.getByTestId("nav-team")).toHaveAttribute("title", /我的 1 · 机器人 1/);

    // 切换到收起态，检查红色数字角标并截图（深浅主题）
    await page.getByTestId("nav-collapse").click();
    const railBadge = page.getByTestId("nav-rail-team-badge");
    await expect(railBadge).toHaveText("2");
    await screenshot(app, "studio", "team-board-badge-rail-dark", page);
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await screenshot(app, "studio", "team-board-badge-rail-light", page);
    await page.evaluate(() => { delete document.documentElement.dataset.theme; });

    // 打开设置 -> 平台接入 -> 看板与连接，配置自定义看板列
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "设置", exact: true });
    await settings.getByRole("button", { name: "平台接入", exact: true }).click();
    const customBoard = settings.getByTestId("team-badge-board-pj_badge02");
    await expect(customBoard).toBeVisible({ timeout: 15_000 });
    await customBoard.getByRole("button", { name: "选列", exact: true }).click();
    await customBoard.getByLabel("需求池").check();
    await customBoard.getByLabel("研发中").check();
    await expect(customBoard).toContainText("自定义 · 已选 2 列");

    await screenshot(app, "studio", "team-board-badge-settings-dark", page);
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await screenshot(app, "studio", "team-board-badge-settings-light", page);
    await page.evaluate(() => { delete document.documentElement.dataset.theme; });

    // 关闭设置后左栏红点应实时变为 4
    await page.keyboard.press("Escape");
    await expect(railBadge).toHaveText("4", { timeout: 10_000 });
    await expect(page.getByTestId("nav-rail-team")).toHaveAttribute("title", /我的 2 · 机器人 2/);

    // 关闭红点开关后角标消失
    await studio.api("PUT", "/api/settings", {
      teamBoardBadge: { enabled: false, includeMine: true, includeRobot: true, roles: ["todo", "doing"], projectColumns: {} },
    });
    await expect(railBadge).toHaveCount(0);
  } finally {
    await studio.close();
    fixture.close();
  }
});
