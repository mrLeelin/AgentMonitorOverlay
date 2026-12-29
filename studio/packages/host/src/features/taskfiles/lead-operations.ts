import { execFile } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import type { LeadOperation, SessionItem } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { isLocalLeadSession } from "../../core/bot-lead-access.js";
import { writeAsync, type AmoTool, type McpCaller } from "../../mcp/tool-kit.js";
import { currentMessagePurpose, keepsAcceptance } from "../../runtime/message-purpose.js";
import { newId } from "../../store/store.js";
import { executionDigest, isTaskEffectivelyReadOnly, relayExecutionStamp } from "../../store/execution-policy.js";
import { workOrder } from "../../store/work-order.js";
import { checkFile } from "./task-git.js";
import { requireQuietTree, type LeadPatchHost } from "./lead-patch-scope.js";

const run = promisify(execFile);
const request = z.object({
  action: z.enum(["stage", "commit", "merge", "push", "browser", "status"]),
  paths: z.array(z.string().min(1).max(512)).min(1).max(100).optional(),
  message: z.string().trim().min(1).max(2000).optional(),
  target: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/).optional(),
  url: z.string().url().max(2048).optional(),
  search: z.string().trim().min(1).max(240).optional(),
  clicks: z.array(z.string().trim().min(1).max(100)).max(6).optional(),
  itemId: z.string().optional(),
}).strict();
const fail = (msg: string) => new HostError("conflict", msg);
const title = { stage: "暂存", commit: "提交", merge: "快进合并", push: "推送", browser: "Chrome 验收" };
const locks = new Set<string>();

function context(host: LeadPatchHost, sessionId: string, browser: boolean) {
  const { store } = host;
  const session = store.getSession(sessionId);
  const task = session?.taskId && store.getTask(session.taskId);
  if (!session || session.archivedAt || !task || !task.lead || task.archivedAt || task.remote || task.workspaceId !== session.workspaceId ||
      session.writer !== "workbench" || !session.runtimeRef || keepsAcceptance(currentMessagePurpose(store, sessionId)))
    throw fail("只有当前主控的工作回合能申请验收或交付。");
  if (!isLocalLeadSession(store, session)) host.botLeads.assertManagementSession(session.id);
  const ws = store.getWorkspace(task.workspaceId);
  if (!ws || ws.archivedAt) throw fail("当前项目已变化。");
  const cwd = realpathSync.native(session.cwd ?? ws.path);
  if (!browser) {
    if (task.managerTaskId || workOrder(store, task.id) || isTaskEffectivelyReadOnly(store, task.id) || ws.builtin)
      throw fail("仅本地总主控可申请 Git 交付，工单请走原交付流程。");
    host.worktrees.assertAvailable(cwd);
    const tree = host.taskPlans.worktrees.view(task.id).worktree;
    if (relative(realpathSync.native(tree?.cwd ?? ws.path), cwd)) throw fail("主控目录与交付工作树不一致。");
    requireQuietTree(host, store.listTasks(), session, cwd);
  }
  const stamp = relayExecutionStamp(store, task.id);
  if (!stamp) throw fail("主控授权已变化。");
  return { taskId: task.id, cwd, scope: executionDigest([session.id, session.runtimeRef, session.botLeadTerm, task.holderGeneration, task.workspaceId, task.topicId, stamp, cwd]) };
}

async function git(cwd: string, ...args: string[]) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
  for (const k of Object.keys(env)) if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|CONFIG.*)$/i.test(k)) Reflect.deleteProperty(env, k);
  try {
    return (await run("git", ["--literal-pathspecs", "-c", "core.fsmonitor=false", ...args],
      { cwd, env, windowsHide: true, timeout: 60000, maxBuffer: 4194304 })).stdout.trimEnd();
  } catch { throw fail("Git 操作未确认成功。请核对分支、文件和远端状态，勿重复提交。"); }
}

export async function deliveryVersion(cwd: string, op: Pick<LeadOperation, "action" | "paths" | "message" | "target">) {
  const head = await git(cwd, "rev-parse", "--verify", "HEAD");
  const branch = await git(cwd, "symbolic-ref", "--short", "HEAD");
  if (!branch || branch.startsWith("-") || relative(realpathSync.native(await git(cwd, "rev-parse", "--show-toplevel")), cwd)) throw fail("请在本地分支的工作树根目录交付。");
  const paths = op.paths ?? [];
  let target = op.target;
  const files = [];
  if (op.action === "stage" || op.action === "commit") {
    if (!paths.length || new Set(paths).size !== paths.length) throw fail("请逐个列出文件。");
    for (const file of paths) {
      checkFile(cwd, file);
      const path = join(cwd, file);
      const stat = statSync(path, { throwIfNoEntry: false });
      if (stat && stat.size > 32 * 1024 * 1024) throw fail("文件过大，请人工核对后交付。");
      files.push([file, stat ? executionDigest(readFileSync(path).toString("base64")) : null]);
    }
    if (op.action === "commit") {
      if (!op.message) throw fail("请提供提交说明。");
      const staged = (await git(cwd, "diff", "--cached", "--name-only", "--no-renames", "-z")).split("\0").filter(Boolean);
      if (staged.length !== paths.length || paths.some(p => !staged.includes(p)) || await git(cwd, "diff", "--name-only", "--", ...paths))
        throw fail("仅能提交与暂存区完全一致的文件清单，请先单独申请暂存。");
    }
  } else if (op.action === "merge") {
    if (!target || await git(cwd, "status", "--porcelain")) throw fail("合并需要完整提交号和干净工作树。");
    await git(cwd, "merge-base", "--is-ancestor", head, target);
  } else if (op.action === "push") {
    const urls = (await git(cwd, "remote", "get-url", "--push", "--all", "origin")).split(/\r?\n/);
    if (urls.length !== 1 || !/^(https:\/\/[\w.-]+(?::\d+)?\/|git@[\w.-]+:|ssh:\/\/git@[\w.-]+(?::\d+)?\/)[\w./-]+$/.test(urls[0]!))
      throw fail("仅支持单个不含凭据的 origin HTTPS 或 Git SSH 地址。");
    target = urls[0];
  }
  const index = paths.length ? await git(cwd, "ls-files", "--stage", "-z", "--", ...paths) : undefined;
  return { head, branch, target, version: executionDigest([op.action, head, branch, paths, files, index, op.message, target]) };
}

async function inspectPage(op: LeadOperation) {
  const { chromium } = await import("playwright-core");
  const origin = new URL(op.url!).origin;
  const browser = await chromium.launch({ channel: "chrome", headless: true, chromiumSandbox: true, timeout: 15000 });
  try {
    const ctx = await browser.newContext({ acceptDownloads: false, serviceWorkers: "block" });
    await ctx.route("**/*", route => {
      const req = route.request();
      const address = new URL(req.url());
      return address.origin === origin && !address.username && !address.password && ["GET", "HEAD"].includes(req.method())
        ? route.continue() : route.abort();
    });
    await ctx.routeWebSocket("**/*", socket => socket.close());
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on("pageerror", e => { if (errors.length < 5) errors.push(e.message.slice(0, 200)); });
    await page.goto(op.url!, { waitUntil: "domcontentloaded", timeout: 20000 });
    for (const text of op.clicks ?? []) await page.getByText(text, { exact: true }).click({ timeout: 4000 });
    const screenshot = (await page.screenshot({ type: "jpeg", quality: 65, timeout: 5000 })).toString("base64");
    const links = await page.getByRole("link").evaluateAll(nodes => nodes.slice(0, 30).map(el => {
      const href = (el as { href?: string }).href;
      if (!href?.startsWith("https://")) return "";
      const u = new URL(href);
      return u.origin + u.pathname.slice(0, 240);
    }).filter(Boolean));
    const result = [await page.title(), (await page.locator("body").innerText({ timeout: 3000 })).slice(0, 5000), ...links, ...errors].join("\n");
    return { screenshot, result };
  } finally { await browser.close(); }
}

export function leadOperationTools(host: LeadPatchHost, caller: McpCaller | null): AmoTool[] {
  const taskId = caller && host.store.getSession(caller.sessionId)?.taskId;
  if (!taskId || !host.store.getTask(taskId)?.lead) return [];
  return [{
    name: "lead_operation", title: "主控验收与交付申请", autoApprove: true, readOnly: false, inputSchema: request.shape,
    description: "Propose one action for explicit desktop approval. browser: supply search (Bing keywords) or a public HTTPS or local test URL in isolated Chrome, optional exact visible text clicks, same-origin GET only. No secrets. Git: stage or commit exact paths, merge a full commit id (fast-forward), or separately push HEAD to the same branch on origin. End the turn after requesting. Later use status with itemId for the result. Never treat a proposal as approval.",
    run: args => writeAsync(caller, async c => {
      const input = request.safeParse(args);
      if (!input.success) throw fail("请检查操作、文件清单、目标版本或网页地址。");
      const { action, paths, target, message, search, clicks, itemId } = input.data;
      const url = search ? "https://www.bing.com/search?q=" + encodeURIComponent(search) : input.data.url;
      const base = context(host, c.sessionId, action === "browser" || action === "status");
      if (action === "status") {
        const row = itemId && host.store.getItem(itemId);
        if (!row || row.sessionId !== c.sessionId || row.type !== "notice" || row.leadOperation?.taskId !== base.taskId) throw fail("找不到该主控的申请。");
        return { state: row.leadOperation.state, result: row.leadOperation.result };
      }
      let op: LeadOperation;
      if (action === "browser") {
        if (!url) throw fail("请提供验收地址。");
        const u = new URL(url);
        if (u.username || u.password || (!search && u.search) || u.hash || !(u.protocol === "https:" || u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)))
          throw fail("请使用不含凭据、查询参数和片段的 HTTPS 网页或本机测试地址。");
        op = { ...base, action, url, clicks, version: executionDigest([base, url, clicks]), state: "pending" };
      } else {
        const spec = { action, paths: action === "stage" || action === "commit" ? paths : undefined, message: action === "commit" ? message : undefined, target: action === "merge" ? target : undefined };
        op = { ...base, ...spec, action, ...await deliveryVersion(base.cwd, spec), state: "pending" };
      }
      const item = host.store.appendItem({ id: newId("i"), sessionId: c.sessionId, type: "notice", level: "info", createdAt: new Date().toISOString(),
        message: title[action] + "待确认", leadOperation: op });
      host.publish({ type: "item.appended", item });
      return { itemId: item.id, state: "pending", note: "尚未执行，等待本人确认。请结束本轮。" };
    }),
  }];
}

export async function decideLeadOperation(host: LeadPatchHost, sessionId: string, id: string, body: unknown): Promise<SessionItem> {
  const input = z.object({ decision: z.enum(["approve", "reject"]), version: z.string() }).strict().safeParse(body);
  const row = host.store.getItem(id);
  if (!input.success || row?.type !== "notice" || row.sessionId !== sessionId || !row.leadOperation ||
      row.leadOperation.state !== "pending" || row.leadOperation.version !== input.data.version) throw fail("申请已处理或内容已变化。");
  const op = row.leadOperation;
  const save = (state: LeadOperation["state"], result: string, screenshot?: string) => {
    const item = host.store.replaceItem({ ...row, message: title[op.action] + " · " + result.slice(0, 100),
      level: state === "failed" ? "warning" : "info", leadOperation: { ...op, state, result, screenshot } });
    host.publish({ type: "item.updated", item });
    return item;
  };
  if (input.data.decision === "reject") return save("rejected", "已拒绝");
  if (locks.has(op.cwd)) throw fail("同一工作树有操作正在进行，请稍后核对。");
  locks.add(op.cwd);
  try {
    save("running", "正在执行");
    const check = () => {
      if (Date.now() - Date.parse(row.createdAt) > 30 * 60_000 || context(host, sessionId, op.action === "browser").scope !== op.scope)
        throw fail("申请超时或主控授权已变化。");
    };
    check();
    if (op.action === "browser") {
      const page = await inspectPage(op);
      return save("completed", page.result, page.screenshot);
    }
    if ((await deliveryVersion(op.cwd, op)).version !== op.version) throw fail("文件、暂存区、分支或目标已变化。");
    check();
    if (op.action === "stage") await git(op.cwd, "add", "--", ...op.paths!);
    if (op.action === "commit") await git(op.cwd, "commit", "-m", op.message!, "--only", "--", ...op.paths!);
    if (op.action === "merge") await git(op.cwd, "merge", "--ff-only", "--no-overwrite-ignore", op.target!);
    if (op.action === "push") await git(op.cwd, "push", "--no-follow-tags", "--recurse-submodules=no", op.target!, op.head + ":refs/heads/" + op.branch);
    return save("completed", "已完成 · " + await git(op.cwd, "rev-parse", "HEAD"));
  } catch (e) {
    return save("failed", e instanceof HostError ? e.message : "无法确认操作结果。请检查本机 Chrome、访问地址或 Git 工作树。");
  } finally { locks.delete(op.cwd); }
}
