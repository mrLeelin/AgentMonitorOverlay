import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import type { ModelProfile, TaskAcceptanceCheck } from "@amo-studio/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { HostService } from "../../service.js";
import { Store } from "../../store/store.js";
import { assertBotTreeAvailable, botTreeDecision } from "../checkout/bot-delivery-state.js";
import { ResponsibilitySnapshot } from "../responsibility/service.js";
import { botArchivedPath } from "../checkout/bot-archive.js";

const close: (() => Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const fn of close.splice(0)) await fn(); });

async function repair(lead = false) {
  const dir = mkdtempSync(join(tmpdir(), "amo-bot-delivery-"));
  const root = join(dir, "project");
  mkdirSync(root);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: root, windowsHide: true, encoding: "utf8" }).trim();
  git("init", "-qb", "main");
  writeFileSync(join(root, "item.txt"), "base");
  writeFileSync(join(root, ".gitignore"), "/release/");
  git("add", ".");
  git("commit", "-qm", "baseline");
  const head = git("rev-parse", "HEAD");
  const store = new Store(join(dir, "studio.db"));
  const profiles: ModelProfile[] = [{id:"test", label:"模拟", runtime:"codex", provider:null, model:null}];
  const servers = new FakeServers(profiles);
  const host = new HostService(store, new CodexRuntime({ store, servers, profiles }), profiles, {commonDir:join(dir,"common")});
  close.push(async () => { await host.stopWorkflows(); await servers.close(); store.close(); await removeTempDir(dir); });
  const project = host.projects.addWorkspace({path:root,name:"Sample"});
  const bot = host.bots.save({name:"项目助理", purpose:"维护", workspaceId:project.id, enabled:true,profileId:"test",memory:""});
  const chat = await host.bots.home(bot.id);
  const draft = {sessionId:chat.id,operationId:"one",text:lead ? "请带队实现新的库存排序" : "请实现新的库存排序"};
  const work = host.bots.work, plan = work.homePreview(bot.id, draft);
  const receipt = await work.dispatchHome(bot.id, {...draft, action:lead ? "lead" : "execute", confirm:true, revision:plan.revision}, (input, record) => host.transaction(() => {
    const value = host.botLeads.appoint(input);
    record(value);
    return value;
  }));
  if (lead) await host.botLeads.flush();
  const task = store.getTask(receipt.taskId)!;
  const session = store.listSessions({taskId:task.id})[0]!;
  const cwd = session.cwd!;
  expect(cwd).toBeTruthy();
  expect(host.tasks.deliveryMode(task)?.mode).toBe("strict");
  expect(botTreeDecision(store,cwd,task.id)?.rootId).toBe(task.id);
  await vi.waitFor(() => expect(store.getSession(session.id)?.status).toBe("idle"), { timeout: 6000 });
  const checks: TaskAcceptanceCheck[] = task.requiredChecks?.map(row => ({requiredId:row.id,criterion:row.criterion,status:"verified" as const,detail:"已验证"})) ??
    [{criterion:"排序",status:"verified",detail:"已验证"}];
  const flow = host.orchestration;
  const submit = () => flow.submitAsync(session.id,"排序完成","检查通过",{acceptanceChecks:checks},
    (card, author) => host.taskPlans.worktrees.prepareDelivery(card,author),"manual");
  const decide = (id:string, action:"adopt"|"discard"="adopt") => flow.decideBotDelivery(task.id,id,action,"采用",undefined,[],[]);
  writeFileSync(join(cwd,"item.txt"),"new");
  return {store,host,task,bot,root,cwd,git,head,flow,submit,decide};
}

it("pins the bot's version, adopts it once, preserves unrelated staged changes and archives the ignored package", async () => {
  const {store,host,task,bot,root,cwd,git,head,flow,submit,decide} = await repair();
  mkdirSync(join(cwd,"release"));
  writeFileSync(join(cwd,"release","game.html"),"play");
  writeFileSync(join(cwd,"extra.txt"),"new file");
  const report = await submit();
  expect(report.botDelivery).toMatchObject({status:"pending",fileCount:2});
  expect(report.autoFinish).toBeUndefined();
  expect(() => flow.setDeliveryMode(task.id,"auto",report.id)).toThrow();
  await expect(flow.reviewByUserAsync(task.id,report.id,true,"普通验收")).rejects.toThrow("采用");
  expect(readFileSync(join(root,"item.txt"),"utf8")).toBe("base");
  writeFileSync(join(root,"other.txt"),"parallel");
  git("add","other.txt");
  const accepted = await decide(report.id);
  expect(accepted.botDelivery).toMatchObject({status:"adopted",archiveDirectory:expect.any(String)});
  expect(accepted.state).toBe("accepted");
  expect(readFileSync(join(root,"item.txt"),"utf8")).toBe("new");
  expect(readFileSync(join(root,"extra.txt"),"utf8")).toBe("new file");
  expect(readFileSync(botArchivedPath(store,cwd,"release/game.html")!,"utf8")).toBe("play");
  expect(git("diff","--cached","--name-only")).toBe("other.txt");
  expect(git("rev-parse","HEAD")).toBe(head);
  expect(botTreeDecision(store,cwd)).toMatchObject({canRemove:true,resultId:report.id});
  writeFileSync(join(root,"item.txt"),"later");
  expect((await decide(report.id)).id).toBe(report.id);
  expect(readFileSync(join(root,"item.txt"),"utf8")).toBe("later");
  await expect(decide(report.id,"discard")).rejects.toThrow();
  // A task-completed event may still own the first sweep. Wait for a real timed pass.
  const sweep = await vi.waitFor(async () => {
    const result = await host.worktrees.runAutoCleanup("schedule", Date.now()+4*86400000);
    expect(result.checked + result.skipped + result.errors.length).toBeGreaterThan(0);
    return result;
  }, {timeout:8000,interval:200});
  expect(sweep.errors).toEqual([]);
  expect(sweep.removed).toHaveLength(1);
  expect(existsSync(cwd)).toBe(false);
  expect(() => assertBotTreeAvailable(store,task)).toThrow(/回收/);
  const history = new ResponsibilitySnapshot(host).deliveries("bot",bot.id).find(item => item.id === accepted.id)!;
  expect(history.botDelivery?.status).toBe("adopted");
  const old = join(cwd,"release","game.html");
  const links = await host.chatFiles.exists({cwd:history.botDelivery?.archiveDirectory,paths:[old,"release/game.html"]});
  expect(readFileSync(links.found[old]!.path,"utf8")).toBe("play");
  expect(links.found[old]).toEqual(links.found["release/game.html"]);
}, 30000);

it("a writable bot lead delivers from its own shared tree through the same personal decision", async () => {
  const {task,root,submit,decide} = await repair(true);
  expect(task.lead).toBeTruthy();
  const pending = await submit();
  expect(pending.botDelivery?.status).toBe("pending");
  expect((await decide(pending.id)).botDelivery?.status).toBe("adopted");
  expect(readFileSync(join(root,"item.txt"),"utf8")).toBe("new");
},30000);

it("leaves an edited original alone, allows a return and rejects stale adoption", async () => {
  const {store,task,root,cwd,host,submit,decide} = await repair();
  const report = await submit();
  writeFileSync(join(root,"item.txt"),"mine");
  vi.spyOn(host.sessions.inbox,"put").mockResolvedValue({delivered:true,waiting:0});
  const returned = await decide(report.id);
  expect(returned).toMatchObject({state:"returned",reviewedBy:"automation"});
  expect(returned.userReview).toBeUndefined();
  expect(returned.review).toMatch(/重叠的本地修改.*item.txt/);
  expect(readFileSync(join(root,"item.txt"),"utf8")).toBe("mine");
  expect(store.getTask(task.id)?.column).toBe("doing");
  expect(botTreeDecision(store,cwd)?.finishedAt).toBeUndefined();
  const newer = await submit();
  await expect(decide(report.id)).rejects.toThrow();
  const discarded = await decide(newer.id,"discard");
  expect(discarded.botDelivery?.status).toBe("discarded");
  expect(discarded.userReview).toBeUndefined();
  expect(readFileSync(join(root,"item.txt"),"utf8")).toBe("mine");
  expect(existsSync(cwd)).toBe(true);
  expect(botTreeDecision(store,cwd)?.canRemove).toBe(true);
},30000);

it("refuses changed ignored builds even if Git reports the same code", async () => {
  const {store,root,cwd,submit,decide} = await repair();
  mkdirSync(join(cwd,"release"));
  const pkg = join(cwd,"release","game.html");
  writeFileSync(pkg,"build 1");
  const pending = await submit();
  writeFileSync(pkg,"build 2");
  await expect(decide(pending.id)).rejects.toThrow();
  expect(botTreeDecision(store,cwd)?.finishedAt).toBeUndefined();
  expect(readFileSync(join(root,"item.txt"),"utf8")).toBe("base");
},30000);
