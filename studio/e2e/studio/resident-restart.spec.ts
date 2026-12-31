import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import type { CanvasDoc, Session, SessionItem, Topic, Workspace } from "@amo-studio/protocol";
import { defaultScript, MOCK_MODEL_CATALOG, TINY_PNG_BASE64, removeTempDir, startMockModel } from "@amo-studio/testkit";
import { packedApp, programLaunch } from "../support/packed.js";
import { launchStudio, screenshot, studioBuild, type Studio } from "../support/studio.js";

test("Host 意外退出后，同一 Claude 审批和二进制附件仍可用", async () => {
  const studio = await launchStudio({ env: { AMO_STUDIO_KEEPALIVE_MS: "400" } });
  try {
    const info = () => JSON.parse(readFileSync(join(studio.dataDir, "host.json"), "utf8"));
    const before = info();
    const { page } = studio;
    const headers = { authorization: "Bearer " + readFileSync(join(studio.dataDir, "host-token"), "utf8").trim() };
    const image = Buffer.from(TINY_PNG_BASE64, "base64");
    const upload = await fetch(before.url + "/api/attachments?type=image%2Fpng&name=sample.png", { method: "POST", headers, body: image });
    expect(upload.status).toBe(200);
    const attachment = await upload.json() as { id: string };
    const path = studio.workspace("claude-restart");
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path });
    await studio.api("POST", "/api/tasks", { title: "恢复审批", workspaceId: ws.id,
      executionSetting: { mode: "standard" }, firstSession: { profileId: "claude-mock", text: "[[shell: mkdir after-restart]]" } });
    await page.getByTestId("task-card").filter({ hasText: "恢复审批" }).click();
    const card = page.getByTestId("approval").first();
    await expect(card).toHaveAttribute("data-state", "pending", { timeout: 30000 });
    expect(before.runtimePid).toBeTruthy();
    expect(before.pid).not.toBe(before.runtimePid);
    process.kill(before.pid);
    await expect.poll(() => info().pid, { timeout: 15000 }).not.toBe(before.pid);
    expect(info()).toMatchObject({ runtimePid: before.runtimePid, runtimePort: before.runtimePort, url: before.url });
    await expect(page.getByTestId("host-status")).toHaveText("Host 运行中", { timeout: 15000 });
    await expect(card).toHaveAttribute("data-state", "pending");
    await card.getByRole("button", { name: "批准", exact: true }).click();
    await expect(page.getByTestId("msg-agent").last()).toContainText("MOCK-DONE", { timeout: 30000 });
    expect(existsSync(join(path, "after-restart"))).toBe(true);
    const download = await fetch(before.url + "/api/attachments/" + attachment.id, { headers });
    expect(Buffer.from(await download.arrayBuffer())).toEqual(image);
  } finally {
    await studio.close();
  }
});

test("替换 Host 和桌面端时保留 Runtime、流式回复、待审批和正在执行的工具", async () => {
  test.skip(!!packedApp, "测试使用源码版的独立 Host 入口");
  const root = mkdtempSync(join(tmpdir(), "amo-resident-e2e-"));
  const data = join(root, "data");
  const home = join(root, "codex-home");
  mkdirSync(home);
  writeFileSync(join(home, "config.toml"), "[features]\nplugins = false\n");
  // Ordinary workspace commands need no approval. Request a single explicit approval so the swap really crosses one.
  const mock = await startMockModel({ script: req => {
    const reply = defaultScript(req);
    if (req.lastUserText.includes("跨重启核对回报") && req.tools.length && req.lastTool && req.afterToolOutput) {
      if (req.lastTool.name.endsWith("session_start")) {
        const sessionId = /s-[0-9a-f-]{36}/i.exec(req.lastTool.output)?.[0];
        if (sessionId) return defaultScript({ ...req, afterToolOutput: false,
          lastUserText: `[[mcp: session_wait ${JSON.stringify({ sessionIds: [sessionId], timeoutMs: 25000 })}]]` });
      } else if (req.lastTool.name.endsWith("session_wait") && req.lastTool.output.includes("子会话检查完成")) {
        return { kind: "text", text: "跨重启核对已完成", waitMs: 9000 };
      }
    }
    if (!req.afterToolOutput && req.lastUserText.includes("restart-check.txt") && reply.kind === "function_call") {
      return { ...reply, arguments: { ...reply.arguments, sandbox_permissions: "require_escalated", justification: "核对重启后同一条命令只执行一次" } };
    }
    return reply;
  } });
  const env = { ...process.env, AMO_HOME: join(root, "amo-home"), AMO_LOCAL_HOME: join(root, "amo-local"),
    AMO_STUDIO_TEST: "1", AMO_STUDIO_VERSION: "dev", AMO_STUDIO_DATA_DIR: data, AMO_STUDIO_PORT: "0", AMO_STUDIO_UI_DIR: join(studioBuild, "packages/ui/dist"),
    AMO_STUDIO_TEST_PROVIDER_URL: mock.baseUrl, AMO_STUDIO_TEST_CATALOG: MOCK_MODEL_CATALOG, AMO_STUDIO_TEST_CODEX_HOME: home };
  // Own the Runtime outside Playwright so closing the Electron process cannot end it.
  const child = spawn(process.execPath, [join(studioBuild, "packages/host/dist/bin.js")], { env, windowsHide: true, stdio: ["ignore", "ignore", "ignore", "ipc"] });
  const exited = once(child, "exit");
  const info = (name: string) => JSON.parse(readFileSync(join(data, name + ".json"), "utf8"));
  let current: Studio | undefined;
  async function open() {
    const hostPid = info("host").pid;
    current = await launchStudio({ root, mockModel: false, env: { AMO_STUDIO_EXPECT_HOST: String(hostPid) } });
    await expect(current.page.getByTestId("host-status")).toHaveText("Host 运行中");
    const pid = await current.app.evaluate(() => process.pid);
    await expect.poll(() => info("shell")).toMatchObject({ pid, hostPid, ready: true });
    expect(info("host").runtimePid).toBe(child.pid);
    expect(hostPid).not.toBe(child.pid);
    return current;
  }
  async function replaceHost() {
    const before = info("host");
    const url = "http://127.0.0.1:" + before.runtimePort + "/api/runtime/restart-host";
    const request = (key: string) => fetch(url, { method: "POST", headers: {
      authorization: "Bearer " + readFileSync(join(data, key), "utf8").trim(), "content-type": "application/json",
    }, body: JSON.stringify({ expectedPid: before.pid, expectedRuntimePid: child.pid, bridge: before.bridge }) });
    expect((await request("mcp-token")).status).toBe(401);
    const swap = await request("host-token");
    expect(swap.status, await swap.text()).toBe(200);
    const after = info("host");
    expect(after).toMatchObject({ url: before.url, runtimePort: before.runtimePort, runtimePid: child.pid });
    expect(after.pid).not.toBe(before.pid);
    expect((await request("host-token")).status).toBe(409);
    expect(info("host").pid).toBe(after.pid);
  }
  async function detach(s: Studio) {
    const closed = s.app.waitForEvent("close");
    const signal = programLaunch("app", join(studioBuild, "packages/app/dist/main.js"));
    const pid = await s.app.evaluate(() => process.pid);
    await promisify(execFile)(signal.executablePath, [...signal.args, "--amo-detach-desktop=" + pid], { env, windowsHide: true, timeout: 15000 });
    await closed;
    current = undefined;
    expect(child.exitCode).toBeNull();
  }
  try {
    await expect.poll(() => existsSync(join(data, "host.json")), { timeout: 20000 }).toBe(true);
    const first = await open();
    const relayPid = info("host").relayPid;
    expect(relayPid).toBeGreaterThan(0);
    expect(relayPid).not.toBe(child.pid);
    const firstPid = info("shell").pid;
    const ws = await first.api<Workspace>("POST", "/api/workspaces", { path: first.workspace("restart") });
    const start = (title: string, text: string) => first.api<{ session: Session }>("POST", "/api/tasks", {
      title, workspaceId: ws.id, executionSetting: { mode: "standard" }, firstSession: { profileId: "codex-mock", text },
    });
    const items = (session: Session) => first.api<SessionItem[]>("GET", "/api/sessions/" + session.id + "/items");
    const { session: command } = await start("跨重启审批", '[[shell: cmd /c "echo start>>restart-check.txt & ping -n 7 127.0.0.1 >nul & echo resident-ok"]]');
    await first.page.getByTestId("task-card").filter({ hasText: "跨重启审批" }).click();
    await expect(first.page.getByTestId("approval").first()).toHaveAttribute("data-state", "pending", { timeout: 30000 });
    const approval = (await items(command)).find((item) => item.type === "approval");
    // A live MCP call can itself be waiting on an approval. It must not follow the
    // replaceable HTTP listener, nor should the replacement replay a write.
    const topic = await first.api<Topic>("POST", "/api/topics", { title: "持续执行" });
    const { session: writing } = await first.api<{ session: Session }>("POST", "/api/tasks", {
      title: "跨重启工具调用", workspaceId: ws.id, topicId: topic.id, executionSetting: { mode: "standard" },
      firstSession: { profileId: "codex-mock", text: '[[mcp: canvas_group_create {"title":"保留的分组"}]]' },
    });
    const mcpApproval = async () => (await items(writing)).find((item) => item.type === "approval" && item.state === "pending");
    await expect.poll(mcpApproval, { timeout: 30000 }).toBeTruthy();
    const asking = await mcpApproval();
    if (asking?.type !== "approval") throw new Error("MCP approval missing");
    const { session: parent } = await start("跨重启核对回报", '跨重启核对回报 [[mcp: session_start {"model":"codex-mock","text":"子会话检查完成","report":true,"permission":"read-only"}]]');
    await expect.poll(async () => (await items(parent)).some(i => i.type === "tool" && i.name === "amo.session_wait" && i.status === "completed"), { timeout: 30000 }).toBe(true);
    const receipt = (await items(parent)).find(i => i.type === "user" && i.delegationReport);
    expect(receipt).toMatchObject({ delivery: "held", delegationReport: { outcome: "completed" } });
    const { session: streaming } = await start("并行回复", "[[slow]]");
    await expect.poll(async () => (await items(streaming)).some((i) => i.type === "agent" && i.markdown.includes("slow")), { timeout: 15000 }).toBe(true);
    await detach(first);
    await replaceHost();
    const second = await open();
    expect(info("shell").pid).not.toBe(firstPid);
    await expect(second.page.getByTestId("approval").first()).toHaveAttribute("data-state", "pending");
    expect((await items(command)).filter((i) => i.type === "approval")).toEqual([approval]);
    expect(await mcpApproval()).toEqual(asking);
    const groups = async () => (await second.api<CanvasDoc>("GET", "/api/topics/" + topic.id + "/canvas")).groups.filter((g) => g.title === "保留的分组").length;
    expect(await groups()).toBe(0);
    await second.api("POST", "/api/approvals/" + encodeURIComponent(asking.approvalId), { sessionId: writing.id, decision: "accept" });
    await expect.poll(groups, { timeout: 15000 }).toBe(1);
    await screenshot(second.app, "studio", "restart-pending", second.page);
    await second.page.getByRole("button", { name: "批准", exact: true }).first().click();
    const marker = join(ws.path, "restart-check.txt");
    await expect.poll(() => existsSync(marker), { timeout: 12000 }).toBe(true);
    await expect.poll(async () => (await items(command)).some((i) => i.type === "tool" && i.status === "running")).toBe(true);
    await detach(second);
    await replaceHost();
    const third = await open();
    expect(info("host").relayPid).toBe(relayPid);
    expect(await groups()).toBe(1);
    await expect(third.page.getByTestId("msg-agent").last()).toContainText("MOCK-DONE", { timeout: 30000 });
    const result = await items(command);
    expect(readFileSync(marker, "utf8").trim()).toBe("start");
    expect(result.filter((i) => i.type === "tool" && i.status === "completed" && i.detail?.includes("resident-ok"))).toHaveLength(1);
    await expect.poll(async () => (await items(streaming)).flatMap((i) => i.type === "agent" ? [i.markdown] : []), { timeout: 15000 }).toEqual(["slow ".repeat(40).trim()]);
    await expect.poll(async () => (await items(parent)).flatMap(i => i.type === "agent" && !i.streaming ? [i.markdown] : []), { timeout: 15000 }).toEqual(["跨重启核对已完成"]);
    const reviewed = await items(parent);
    expect(reviewed.flatMap(i => i.type === "turn" ? [i.state] : [])).toEqual(["completed"]);
    expect(reviewed.flatMap(i => i.type === "user" && i.delegationReport ? [[i.id, i.delivery]] : [])).toEqual([[receipt!.id, undefined]]);
    await third.api("POST", "/api/sessions/" + command.id + "/messages", { text: "[[mcp: amo_whoami]]" });
    await expect(third.page.getByTestId("msg-agent").last()).toContainText("MOCK-MCP:", { timeout: 20000 });
  } finally {
    await current?.app.close().catch(() => {});
    if (child.connected) child.send("shutdown");
    await exited;
    await mock.close();
    removeTempDir(root);
  }
});
