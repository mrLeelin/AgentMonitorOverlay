import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { ModelProfile } from "@amo-studio/protocol";
import { defaultScript, mockCodexProvider, removeTempDir, startMockModel } from "@amo-studio/testkit";
import { CodexRuntime } from "../../host-runtimes.js";
import { HostService } from "../../service.js";
import { startHostServer, type HostServer } from "../../http/server.js";
import { McpIdentities } from "../../mcp/identity.js";
import { Store } from "../../store/store.js";
import { setTaskExecutionPermission } from "../../store/task-execution-permission.js";
import { StaticCredentialReader } from "../credentials.js";
import { CodexServerManager } from "./server-manager.js";
import { resolveCodexCommand } from "./command.js";

// Opt-in: a real, isolated app-server with a local scripted provider, no user account.
// Keep the browser sandbox on. Only the outer execution policy changes.
it.skipIf(process.env.AMO_TEST_EXECUTION_CHROME !== "1")("runs Chrome on an authorized managed thread, then restores its sandbox", async () => {
  const root = mkdtempSync(join(tmpdir(), "amo-test-exec-permissions-"));
  const cwd = join(root, "workspace");
  mkdirSync(cwd);
  mkdirSync(join(root, "home"));
  const playwright = createRequire(import.meta.url).resolve("playwright");
  writeFileSync(join(cwd, "check.cjs"), `
const { chromium } = require(${JSON.stringify(playwright)});
(async () => {
  const browser = await chromium.launch({channel:'chrome', headless:true, chromiumSandbox:true, timeout:15000});
  try {
    const page = await browser.newPage({serviceWorkers:'block',acceptDownloads:false});
    await page.route('**/*', route => route.abort());
    await page.setContent('<button onclick=this.textContent=42>Start</button>');
    await page.click('button');
    require('node:fs').writeFileSync('result.txt', await page.textContent('button'));
  } finally { await browser.close(); }
})().catch(error => { console.error(error.message);process.exitCode=1; });
`);
  const mock = await startMockModel({ script: req => {
    if (!req.afterToolOutput && req.lastUserText.includes("[[once]]")) {
      const command = "node check.cjs";
      return { kind: "function_call", name: req.tools.includes("exec_command") ? "exec_command" : "shell_command",
        arguments: { ...(req.tools.includes("exec_command") ? { cmd: command } : { command }), sandbox_permissions: "require_escalated", justification: "Run the temporary Chrome test" } };
    }
    return defaultScript(req);
  } });
  const profiles: ModelProfile[] = [{ id: "check", label: "Mock", runtime: "codex", provider: "amo-mock", model: "mock-model", credentialId: "test" }];
  const store = new Store(":memory:");
  const identities = new McpIdentities(store);
  let http: HostServer | undefined;
  const cmd = resolveCodexCommand();
  const manager = new CodexServerManager({ dataDir: join(root, "data"), profiles, credentials: new StaticCredentialReader({ test: "mock-key" }), cwd: root,
    env: { CODEX_HOME: join(root, "home") }, providers: { "amo-mock": mockCodexProvider(mock.baseUrl) },
    mcp: () => http ? { url: http.url + "/mcp", token: "test-mcp" } : null,
    codexCommand: { ...cmd, prefixArgs: [...cmd.prefixArgs, "-c", "features.plugins=false"] }, portRange: [48260, 48280] });
  const runtime = new CodexRuntime({ store, servers: manager, profiles, identities });
  const host = new HostService(store, runtime, profiles, { commonDir: join(root, "common") });
  try {
    http = await startHostServer({ service: host, token: "test-host", mcpToken: "test-mcp", mcpIdentities: identities });
    const ws = store.addWorkspace({ name: "Chrome", path: cwd });
    const topic = host.topics.createTopic({ title: "权限验证" });
    const lead = store.createTask({ title: "本地主控", workspaceId: ws.id, topicId: topic.id, lead: true, leadMode: "local" });
    const card = store.createTask({ title: "浏览器测试", workspaceId: ws.id, topicId: topic.id, managerTaskId: lead.id, column: "doing" });
    setTaskExecutionPermission(store, card.id, "workspace-write");
    const s = await host.tasks.addSession(card.id, { profileId: "check", text: "first" });
    const idle = (count: number) => expect.poll(() => store.getSession(s.id)?.status === "idle" && store.listItems(s.id).filter(row => row.type === "turn" && row.state === "completed").length >= count,
      { timeout: 30_000 }).toBe(true);
    const adjust = (mode: "standard" | "full" | "limited") => host.taskPlans.execution.change(lead.id, { action: "apply", ids: [card.id], mode, replaceFixed: true, revision: host.taskPlans.execution.view(lead.id).revision });
    const send = (message: string) => host.sessions.sendMessage(s.id, message, [], [], { fromPerson: true, desktopInput: true });
    await idle(1);
    adjust("standard");
    await send("[[once]]");
    await expect.poll(() => store.listItems(s.id).find(i => i.type === "approval" && i.state === "pending"), { timeout: 12_000 }).toBeDefined();
    const request = store.listItems(s.id).find(i => i.type === "approval" && i.state === "pending");
    if (request?.type !== "approval" || !request.summary.includes("node check.cjs")) throw new Error("未收到本次临时用例的审批");
    await host.sessions.respondApproval(s.id, request.approvalId, "accept");
    await idle(2);
    expect(readFileSync(join(cwd, "result.txt"), "utf8")).toBe("42");
    writeFileSync(join(cwd, "result.txt"), "pending");
    adjust("full");
    await send("[[shell: node check.cjs]]");
    await idle(3);
    expect(readFileSync(join(cwd, "result.txt"), "utf8")).toBe("42");
    adjust("limited");
    await send("restored");
    await idle(4);
    expect(store.getSession(s.id)?.runtimeRef).toBe(s.runtimeRef);
    const { client } = await manager.ensure("check");
    const actual = await client.request("thread/resume", { threadId: s.runtimeRef!, excludeTurns: true });
    expect(actual).toMatchObject({ sandbox: { type: "workspaceWrite", networkAccess: false }, approvalPolicy: "never" });
  } finally {
    await host.stopWorkflows();
    await manager.stopAll();
    await http?.close();
    store.close();
    await mock.close();
    removeTempDir(root);
  }
}, 120_000);
