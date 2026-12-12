import { execFileSync } from "node:child_process";
import { expect, test } from "@playwright/test";
import { createServer } from "node:http";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gorillaBoardSource, planeTicketChatId, type GorillaChatPolicy, type GorillaChatStatus, type PlaneBotJob, type Session, type Task, type Workspace } from "@amo-studio/protocol";
import { listenInStudioRange } from "@amo-studio/testkit";
import { launchStudio, screenshot, studioRoot } from "../support/studio.js";

function initGitWorkspace(dir: string) {
  const run = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], { windowsHide: true, stdio: "ignore" });
  run("init", "-q");
  run("commit", "--allow-empty", "-qm", "initial");
}

test("猩球平台页集中显示团队任务开关、看板钥匙与聊天配对", async () => {
  const studio = await launchStudio();
  try {
    const { page, app } = studio;
    await studio.api("PUT", "/api/settings", { teamTasksEnabled: true });
    const local = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("chat-permissions-amo"), name: "AmoStudio" });
    const other = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("chat-permissions-other"), name: "JellybeanUnity" });
    const added = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("chat-permissions-added"), name: "新增项目" });
    const bot = await studio.api<{ id: string }>("POST", "/api/bots", { name: "聊天演练助手", profileId: "codex-mock", purpose: "测试项目权限", memory: "", enabled: true, workspaceId: null });
    const peer = await studio.api<{ id: string }>("POST", "/api/bots", { name: "方案评审助手", profileId: "codex-mock", purpose: "只读评审", memory: "", enabled: true, workspaceId: null });
    const projects = [
      { id: "pj_fixture_1", name: "叶汉、侯鹏飞" },
      { id: "pj_fixture_2", name: "核心客户端" },
    ];
    const keys = ["gbk_fixture_single_01234567890", "gbk_fixture_replacement_09876543210"];
    const names = ["李林的 AMO Studio", "替换后的机器人"];
    let robot: { id: string; name: string } | null = null;
    let chat: GorillaChatStatus = { robot: null, policy: null, state: "unpaired", startup: true, recent: [], requests: [] };
    const requests: string[] = [];
    const cors = { "access-control-allow-origin": "*" };
    page.on("request", (request) => { const path = new URL(request.url()).pathname; if (path.startsWith("/api/team-board/")) requests.push(path); });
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
      expect(policy.projects).toEqual([
        { workspaceId: local.id, read: ["file-search", "file-read", "markdown-read"], write: { "topic-create": "confirm", "file-send": "confirm", "markdown-write": "allow", "bot-consult": "confirm" }, fileRoots: ["Docs", "Assets/Protocols"], docRoots: ["studio/plans"], consultBotIds: [peer.id], privateOnly: true },
        { workspaceId: other.id, read: ["task-read"], write: {} },
        ...(expectedPolicy ? [{ workspaceId: added.id, read: ["task-read"], write: {} }] : []),
      ]);
      expect(policy).toMatchObject({ groupAccess: "selected", groupIds: ["sample-group"], sendGroupMessage: "confirm" });
      chat = { ...chat, policy, state: "paused", recent: [
        { id: "1", conversation: "私聊", question: "能查看任务进度吗？", reply: "这是私聊回复", at: new Date().toISOString() },
        { id: "2", conversation: "开发组", question: "最近的项目改动有哪些？", reply: "请指定项目。", at: new Date().toISOString() },
      ] };
      return route.fulfill({ headers: cors, json: chat });
    });
    await page.getByRole("navigation", { name: "范围" }).getByRole("button", { name: "团队任务", exact: true }).click();
    await page.getByRole("button", { name: "团队任务设置", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "设置", exact: true });
    const dialog = settings.locator("[aria-label='团队任务设置']");
    const nav = settings.getByRole("navigation", { name: "猩球办公平台功能" });
    const chatTab = nav.getByRole("button", { name: /机器人聊天/ });
    await expect(chatTab).toBeVisible();
    await expect.poll(async () => (await nav.boundingBox())!.x < (await dialog.boundingBox())!.x).toBe(true);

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
    await expect(dialog.getByText(names[0]!, { exact: true })).toBeVisible();
    await expect(dialog.getByText("叶汉、侯鹏飞", { exact: true })).toBeVisible();
    await expect(dialog.getByRole("status")).toContainText("已连接并自动保存");
    await expect(dialog.getByLabel("机器人钥匙")).toHaveCount(0);
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await screenshot(app, "studio", "gorilla-team-settings-light", page);
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await screenshot(app, "studio", "gorilla-team-settings-dark", page);

    // 响应式宽度校验（375 / 768 / 1024 无横向溢出）
    const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    for (const width of [375, 768, 1024]) {
      await page.setViewportSize({ width, height: viewport.height });
      await expect.poll(() => dialog.evaluate((panel) => {
        const bounds = panel.getBoundingClientRect();
        return bounds.left >= 0 && bounds.right <= innerWidth && [...panel.children].every((part) => part.scrollWidth <= part.clientWidth + 1);
      })).toBe(true);
    }
    await page.setViewportSize(viewport);

    // 更换钥匙并自动保存
    await dialog.getByRole("button", { name: "更换钥匙" }).click();
    await expect(dialog.getByLabel("机器人钥匙")).toHaveValue("");
    await dialog.getByLabel("机器人钥匙").fill(keys[1]!);
    await dialog.getByRole("button", { name: "更新钥匙" }).click();
    await expect(dialog.getByText(names[1]!, { exact: true })).toBeVisible();
    await expect(dialog.getByText(names[0]!, { exact: true })).toHaveCount(0);
    await chatTab.click();
    await expect(settings.getByLabel("机器人配对码")).toBeVisible();
    await expect(settings.getByLabel("机器人钥匙")).toBeHidden();
    await screenshot(app, "studio", "gorilla-platform-chat-pairing", page);
    await settings.getByLabel("机器人配对码").fill("DEMO-2026");
    await settings.getByRole("button", { name: "验证连接", exact: true }).click();
    await expect(settings.getByLabel("处理消息的 Studio Bot")).toBeVisible();
    await settings.getByLabel("处理消息的 Studio Bot").selectOption(bot.id);
    await settings.getByLabel("一句介绍").fill("测试多项目助手");
    await settings.getByLabel("能力标签").fill("任务答疑、专题协作");
    await settings.getByRole("button", { name: "重新配对" }).click();
    await expect(settings.getByLabel("机器人配对码")).toBeVisible();
    await settings.getByRole("button", { name: "取消", exact: true }).click();
    await expect(settings.getByLabel("一句介绍")).toHaveValue("测试多项目助手");
    const openPermissions = () => settings.getByRole("button", { name: "聊天与权限" }).click();
    await openPermissions();
    await settings.getByLabel("谁可以叫它").selectOption("owner");
    await settings.getByLabel("接收群消息").selectOption("selected");
    await settings.getByLabel("已授权群 ID").fill("sample-group");
    await settings.getByLabel("主动发送群消息").selectOption("confirm");
    const permissions = settings.getByRole("region", { name: "项目权限" });
    const showRead = () => permissions.getByRole("button", { name: /^查询/ }).click();
    const showWrite = () => permissions.getByRole("button", { name: /^修改与发送/ }).click();
    async function addProject(workspace: Workspace) {
      await permissions.getByRole("button", { name: "添加项目" }).click();
      await permissions.getByLabel("本地项目").selectOption(workspace.id);
      await permissions.getByRole("button", { name: "加入", exact: true }).click();
    }
    await addProject(local);
    await showWrite();
    await expect(permissions.getByLabel("创建专题")).toHaveValue("off");
    await permissions.getByLabel("创建专题").selectOption("confirm");
    await permissions.getByLabel("可用对话").selectOption("private");
    await showRead();
    await expect(permissions.getByLabel("查找仓库文件")).not.toBeChecked();
    await permissions.getByLabel("查找仓库文件").check();
    await permissions.getByLabel("读取仓库文件").check();
    await permissions.getByLabel("可访问的仓库目录").fill("Docs\nAssets/Protocols");
    await showWrite();
    await permissions.getByLabel("回复时发送文件").selectOption("confirm");
    const markdown = permissions.getByLabel(/^读取本地 Markdown/);
    const writeMarkdown = permissions.getByLabel(/^创建或修改本地 Markdown/);
    const consult = permissions.getByLabel(/^咨询本地 Bot/);
    await expect(writeMarkdown).toBeDisabled();
    await showRead();
    await markdown.check();
    await showWrite();
    await writeMarkdown.selectOption("allow");
    await showRead();
    await markdown.uncheck();
    await showWrite();
    await expect(writeMarkdown).toHaveValue("off");
    await showRead();
    await markdown.check();
    await showWrite();
    await writeMarkdown.selectOption("allow");
    await consult.selectOption("confirm");
    await settings.getByRole("button", { name: "保存权限", exact: true }).click();
    await expect(settings.getByText(/请填写本地文档目录/)).toBeVisible();
    await showRead();
    await permissions.getByLabel(/^本地文档目录/).fill(" studio/plans \n");
    await settings.getByRole("button", { name: "保存权限", exact: true }).click();
    await expect(settings.getByText(/请选择 1 至 3 个可咨询的 Bot/)).toBeVisible();
    await showWrite();
    await expect(permissions.getByRole("checkbox", { name: "聊天演练助手" })).toHaveCount(0);
    await permissions.getByRole("checkbox", { name: "方案评审助手" }).check();
    await expect(permissions.getByLabel(/^把任务交给 Bot/)).toHaveValue("off");
    const runTask = permissions.getByLabel(/^启动本地执行任务/);
    await expect(runTask).toHaveValue("off");
    await expect(runTask.getByRole("option", { name: "直接执行" })).toHaveCount(0);
    await expect(permissions.getByLabel("删除已归档任务").getByRole("option", { name: "直接执行" })).toHaveCount(0);
    await addProject(other);
    await showRead();
    await expect(markdown).not.toBeChecked();
    await showWrite();
    await expect(consult).toHaveValue("off");
    await expect(permissions.getByLabel("创建专题")).toHaveValue("off");
    await showRead();
    await permissions.getByLabel("查看任务状态").check();
    await permissions.getByLabel("授权项目").selectOption(local.id);
    await showWrite();
    await expect(permissions.getByLabel("创建专题")).toHaveValue("confirm");
    await showRead();
    await expect(permissions.getByLabel("查看任务状态")).not.toBeChecked();
    await permissions.evaluate((element) => { const panel = element.closest(".settings-page-content"); if (panel) panel.scrollTop = 0; });
    await expect(settings.getByRole("alert")).toHaveCount(0);
    await screenshot(app, "studio", "gorilla-project-permissions-a", page);
    for (const width of [375, 768]) {
      await page.setViewportSize({ width, height: viewport.height });
      await expect.poll(() => settings.locator(".gorilla-chat").evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    }
    await page.setViewportSize(viewport);
    await permissions.getByLabel(/^本地文档目录/).evaluate((element) => element.scrollIntoView({ block: "center" }));
    await screenshot(app, "studio", "gorilla-project-markdown", page);
    await permissions.getByLabel("可访问的仓库目录").evaluate((element) => element.scrollIntoView({ block: "center" }));
    await screenshot(app, "studio", "gorilla-project-file-permissions", page);
    await showWrite();
    await consult.evaluate((element) => element.scrollIntoView({ block: "center" }));
    await screenshot(app, "studio", "gorilla-project-consult", page);
    await settings.getByRole("button", { name: "保存权限", exact: true }).click();
    await expect(settings.getByRole("button", { name: "上线接收", exact: true })).toBeVisible();
    await screenshot(app, "studio", "gorilla-chat-overview", page);
    await settings.getByRole("button", { name: "编辑资料" }).click();
    await settings.getByLabel("一句介绍").fill("未保存草稿");
    await openPermissions();
    await settings.getByRole("button", { name: "机器人概览" }).click();
    await expect(settings.getByLabel("一句介绍")).toHaveValue("未保存草稿");
    await settings.getByRole("button", { name: "取消", exact: true }).click();
    await expect(settings.getByText("测试多项目助手", { exact: true })).toBeVisible();
    await settings.getByRole("button", { name: /消息与审批/ }).click();
    await settings.getByLabel("筛选对话").selectOption("私聊");
    await settings.locator(".gorilla-chat-receipts summary").click();
    await expect(settings.getByText(/这是私聊回复/)).toBeVisible();
    await openPermissions();
    await expect(settings.getByLabel("主动发送群消息")).toHaveValue("confirm");
    await expect(permissions.getByLabel("可访问的仓库目录")).toHaveValue("Docs\nAssets/Protocols");
    await expect(permissions.getByLabel(/^本地文档目录/)).toHaveValue("studio/plans");
    await showWrite();
    await expect(writeMarkdown).toHaveValue("allow");
    await expect(permissions.getByRole("checkbox", { name: "方案评审助手" })).toBeChecked();
    await addProject(added);
    await showRead();
    await permissions.getByLabel("查看任务状态").check();
    await settings.getByRole("button", { name: "保存权限", exact: true }).click();
    await expect(settings.getByText("已配置 3 个项目的权限", { exact: true })).toBeVisible();
    await nav.getByRole("button", { name: /团队任务/ }).click();
    const feature = settings.getByTestId("feature-teamtasks");
    await feature.uncheck();
    await expect.poll(() => studio.api("GET", "/api/settings")).toMatchObject({ teamTasksEnabled: false });
    await expect(dialog.getByText(names[1]!, { exact: true })).toBeVisible();
    await feature.check();
    await expect.poll(() => studio.api("GET", "/api/settings")).toMatchObject({ teamTasksEnabled: true });
    await settings.getByRole("button", { name: "关闭设置", exact: true }).click();
    expect(requests.filter((path) => path.startsWith("/api/team-board/gorilla/")).every((path) => ["/api/team-board/gorilla/status", "/api/team-board/gorilla/connect"].includes(path))).toBe(true);
    expect(requests.some((path) => path.startsWith("/api/team-board/plane/work-items") || path === "/api/team-board/plane")).toBe(false);
    await expect(studio.api("GET", "/api/team-board/gorilla/dispatch")).rejects.toThrow(/404/);
  } finally {
    await studio.close();
  }
});

test("内嵌猩球原页跟随主题，右键卡片接入标准 Bot 工单向导并进入 Bots 工单列表", async () => {
  const projectId = "pj_gorillafixture", itemId = "cd_gorillafixture";
  const robot = { id: "rb_fixture", name: "猩球演练机器人" };
  const apiKey = "gbk_e2e_gorilla_bot_012345678901234567";
  let role = "todo";
  let assignee = { id: "rb_previous", kind: "robot", name: "之前的机器人" };
  const assignments: unknown[] = [];
  const claims: string[] = [];
  const fixture = createServer(async (request, response) => {
    const path = new URL(request.url ?? "/", "http://127.0.0.1");
    const signedIn = request.headers.cookie?.includes("gorilla_fixture=active");
    const authedAgent = request.headers.authorization === `Bearer ${apiKey}`;
    if (path.pathname === "/ai/api/board/me") return response.writeHead(signedIn ? 200 : 401, { "content-type": "application/json" }).end('{"visible":true}');
    if (path.pathname === "/api/v1/auth/login") return response.writeHead(302, { location: "/", "set-cookie": "gorilla_fixture=active; HttpOnly; Path=/" }).end();
    if (path.pathname === "/") return response.end("已登录猩球办公");
    if (path.pathname === `/ai/api/board/cards/${itemId}` && signedIn) {
      if (request.method === "PATCH") {
        let body = "";
        for await (const chunk of request) body += chunk;
        assignments.push({ header: request.headers["x-ai-request"], origin: request.headers.origin, body: JSON.parse(body) });
        assignee = { ...robot, kind: "robot" };
      }
      return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ card: { projectId, id: itemId, key: "#1", title: "核对承接说明", role, assignee } }));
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
    await studio.api("POST", "/api/team-board/gorilla/connect", { key: apiKey });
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

    // 从本地任务跳回原单详情
    await page.getByTestId("scope-ws-GorillaSource").click();
    await page.getByText("猩球原单关联", { exact: true }).click();
    await page.getByTestId("sidebar-activity").click();
    await page.getByRole("button", { name: "查看猩球原单" }).click();
    await expect.poll(guestState).toMatchObject({ card: itemId, detail: true });
    await captureGuest("gorilla-native-original");

    // 未右键选中卡片时直接调 assignCard 必须被拒绝
    expect(await page.evaluate(async ({ itemId, robotId }) => {
      const api = (window as Window & { amo?: { teamGorilla?: { assignCard(itemId: string, robotId: string): Promise<void> } } }).amo?.teamGorilla;
      if (!api) throw new Error("猩球派工桥接尚未加载");
      try { await api.assignCard(itemId, robotId); return "accepted"; }
      catch { return "rejected"; }
    }, { itemId, robotId: robot.id })).toBe("rejected");

    // 右键卡片「交给 AMO Bot…」→ 打开标准两步 Bot 工单向导（选择机器人 → 选择项目 + 独立工作树）
    const menuLabel = await app.evaluate(async ({ BrowserWindow, Menu, WebContentsView }) => {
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
          const item = this.items.find((entry) => entry.label === "交给 AMO Bot…");
          if (!item) { reject(new Error("右键菜单缺少派工命令")); return; }
          Reflect.apply(item.click, item, [item, window, {}]);
          resolve(item.label);
        };
        view.webContents.emit("context-menu", {}, { ...point, isEditable: false });
      });
    });
    expect(menuLabel).toBe("交给 AMO Bot…");

    const intake = page.getByRole("dialog", { name: "交给 Bot" });
    await expect(intake.getByText("#1")).toBeVisible();
    await expect(intake.getByText("核对承接说明")).toBeVisible();
    await intake.getByRole("group", { name: "接单机器人" }).getByRole("button", { name: /派工演练 Bot/ }).click();
    await intake.getByRole("button", { name: "下一步" }).click();
    await intake.getByRole("group", { name: "本地 Git 项目" }).getByRole("button", { name: /GorillaSource/ }).click();
    const worktree = intake.getByRole("checkbox", { name: "创建独立工作树（worktree）" });
    await expect(worktree).toBeChecked();
    await worktree.uncheck();
    await screenshot(app, "studio", "gorilla-card-dispatch", page);
    await intake.getByRole("button", { name: "开始接单" }).click();
    await expect(intake).toHaveCount(0, { timeout: 25_000 });
    await expect(page.getByTestId("thread-head")).toHaveText("派工演练 Bot · #1 · 核对承接说明");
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
    const search = chats.getByRole("searchbox", { name: "搜索聊天和工作者" });
    await search.fill("#1");
    await expect(ticketChat).toBeVisible();
    await ticketChat.click();
    await expect(ticketChat).toHaveAttribute("aria-current", "true");
    await expect(page.getByTestId("thread-head")).toHaveText("派工演练 Bot · #1 · 核对承接说明");
    await search.clear();
    const composer = page.getByRole("textbox", { name: "输入消息" });
    await composer.fill("核对 #1 工单现在的进度");
    await composer.press("Control+Enter");
    await expect(page.getByText("MOCK: 核对 #1 工单现在的进度", { exact: true })).toBeVisible();
    await screenshot(app, "studio", "gorilla-ticket-chat", page);
  } finally {
    await studio.close();
    fixture.close();
  }
});
