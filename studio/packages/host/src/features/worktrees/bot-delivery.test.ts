import { simulateTool } from "../bots/chat-tools.test-support.js";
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
  vi.spyOn(host.runtime,"replyOnly").mockResolvedValueOnce(JSON.stringify({action:"assign",kind:lead?"lead":"execute",changesAllowed:true}));
  const work=host.bots.work,plan=await simulateTool(work,bot.id,draft);
  const receipt = await work.dispatchHome(bot.id, {...draft, conversationId:plan.conversationId, action:lead ? "lead" : "execute", confirm:true, revision:plan.revision}, (input, record) => host.transaction(() => {
    const value = host.botLeads.appoint(input);
    record(value);
    return value;
  }));
  if (lead) await host.botLeads.flush();
  const task = store.getTask(receipt.taskId)!;
  const session = store.listSessions({taskId:task.id})[0]!;
  const cwd = session.cwd!;
  expect(cwd).toBeTruthy();
  expect(host.tasks.deliveryMode(task)?.mode).toBe("auto");
  expect(botTreeDecision(store,cwd,task.id)?.rootId).toBe(task.id);
  await vi.waitFor(() => expect(store.getSession(session.id)?.status).toBe("idle"), { timeout: 6000 });
  const checks: TaskAcceptanceCheck[] = task.requiredChecks?.map(row => ({requiredId:row.id,criterion:row.criterion,status:"verified" as const,detail:"已验证"})) ??
    [{criterion:"排序",status:"verified",detail:"已验证"}];
  const flow = host.orchestration;
  const submit = () => flow.submitAsync(session.id,"排序完成","检查通过",{acceptanceChecks:checks},
    (card, author) => host.taskPlans.worktrees.prepareDelivery(card,author),"manual");
  const decide = (id:string, action:"adopt"|"discard"="adopt") => flow.decideBotDelivery(task.id,id,action,"采用",undefined,[],[]);
  writeFileSync(join(cwd,"item.txt"),"new");
  const filed = async (id:string) => {
    const current = () => flow.results(task.id).at(-1)!;
    await vi.waitFor(() => expect(current(),current().autoFinish?.issue).toMatchObject({id,state:"delivered",botDelivery:{status:"pending"}}), { timeout: 8000 });
    expect(store.getTask(task.id)?.column).toBe("done");
    expect(current().userReview).toBeUndefined();
    expect(current().reviewedBy).toBeUndefined();
    expect(current().recognizedAt).toBeUndefined();
    expect(flow.readResult(task.id,id).acceptedCurrent).toBe(false);
    expect(flow.rootReviewGate(task.id)).toEqual({resultId:id,blockers:[]});
    expect(botTreeDecision(store,cwd)?.finishedAt).toBeUndefined();
    expect(new ResponsibilitySnapshot(host).badge("task",task.id).reviewCount).toBe(0);
  };
  return {store,host,task,bot,root,cwd,git,head,flow,submit,decide,filed};
}

it("pins the bot's version, adopts it once, preserves unrelated staged changes and archives the ignored package", async () => {
  const {store,host,task,bot,root,cwd,git,head,flow,submit,decide,filed} = await repair();
  mkdirSync(join(cwd,"release"));
  writeFileSync(join(cwd,"release","game.html"),"play");
  writeFileSync(join(cwd,"extra.txt"),"new file");
  const report = await submit();
  expect(report.botDelivery).toMatchObject({status:"pending",fileCount:2});
  expect(report.autoFinish).toBeDefined();
  await filed(report.id);
  await expect(flow.reviewByUserAsync(task.id,report.id,true,"普通验收")).rejects.toThrow("采用");
  await expect(flow.reviewByUserAsync(task.id,report.id,false,"普通退回")).rejects.toThrow("已经处理");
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

it("files a bot lead's work while later dependency approval still requires explicit adoption", async () => {
  const {host,flow,task,root,submit,decide,filed} = await repair(true);
  expect(task.lead).toBeTruthy();
  const pending = await submit();
  expect(pending.botDelivery?.status).toBe("pending");
  await filed(pending.id);
  const {workspaceId,topicId}=task;
  const sibling = host.tasks.createTaskRecord({ workspaceId, topicId, title:"后续工作", lead:true, leadMode:"local", column:"doing" });
  const target = host.tasks.createTaskRecord({ workspaceId, topicId, title:"等待前置", managerTaskId:sibling.id });
  for (const id of [task.id,target.id]) host.canvases.setTaskOnCanvas(id,{onCanvas:true});
  host.canvases.canvasAddDependency(task.id,target.id);
  const gate=flow.rootReviewGate(task.id)!;
  expect(gate.dependentTasks).toEqual([{taskId:target.id,title:target.title}]);
  expect(gate.supplement).toBeUndefined();
  await expect(flow.confirmDelivered(task.id,pending.id,"普通补验",[target.id],[])).rejects.toThrow();
  await expect(decide(pending.id)).rejects.toThrow("依赖");
  expect(readFileSync(join(root,"item.txt"),"utf8")).toBe("base");
  expect((await flow.decideBotDelivery(task.id,pending.id,"adopt","采用",undefined,[],[target.id])).botDelivery?.status).toBe("adopted");
  expect(readFileSync(join(root,"item.txt"),"utf8")).toBe("new");
},30000);

it("leaves an edited original alone, allows a return and rejects stale adoption", async () => {
  const {store,task,root,cwd,host,submit,decide,filed} = await repair();
  const report = await submit();
  await filed(report.id);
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
  await filed(newer.id);
  await expect(decide(report.id)).rejects.toThrow();
  const discarded = await decide(newer.id,"discard");
  expect(discarded.botDelivery?.status).toBe("discarded");
  expect(discarded.userReview).toBeUndefined();
  expect(readFileSync(join(root,"item.txt"),"utf8")).toBe("mine");
  expect(existsSync(cwd)).toBe(true);
  expect(botTreeDecision(store,cwd)?.canRemove).toBe(true);
},30000);

it("respects explicit personal review and rechecks the same submission before switching to auto", async () => {
  const {task,flow,submit,filed} = await repair();
  flow.setDeliveryMode(task.id,"strict");
  const pending = await submit();
  expect(pending.autoFinish).toBeUndefined();
  expect(() => flow.setDeliveryMode(task.id,"delivery",pending.id)).toThrow();
  expect(() => flow.setDeliveryMode(task.id,"auto","old")).toThrow("已变化");
  flow.setDeliveryMode(task.id,"auto",pending.id);
  await filed(pending.id);
},30000);

it("keeps chat recognition separate from adoption and rolls back if a chat revision supersedes the write", async () => {
  const {store,host,task,root,cwd,flow,submit,decide,filed} = await repair();
  const report = await submit();
  await filed(report.id);
  const revision = () => {
    const target = flow.chatRevisionTarget(task.id,report.id);
    if (target.team) throw new Error("unexpected external target");
    return target.revision;
  };
  const before = revision();
  const recognized = flow.recognizeDelivery(task.id,report.id,before);
  expect(recognized).toMatchObject({state:"delivered",recognizedAt:expect.any(String),botDelivery:{status:"pending"}});
  expect(recognized.userReview).toBeUndefined();
  const original = () => readFileSync(join(root,"item.txt"),"utf8");
  expect(original()).toBe("base");
  expect(() => flow.requestChatRevision(task.id,report.id,before,"过期请求",[],{})).toThrow("变化");
  const current = revision();
  vi.spyOn(host.sessions.inbox,"put").mockResolvedValue({delivered:true,waiting:0});
  const preview = flow.assertDependentPreview.bind(flow);
  // Simulate a revision at the last guard, once the local writes are visible but before the acceptance commits.
  let raced = false;
  vi.spyOn(flow,"assertDependentPreview").mockImplementation((id,ids) => {
    preview(id,ids);
    if (!raced && original()==="new") {
      flow.requestChatRevision(task.id,report.id,current,"还需调整库存顺序",[],{});
      raced = true;
    }
  });
  await expect(decide(report.id)).rejects.toThrow();
  expect(raced).toBe(true);
  expect(original()).toBe("base");
  expect(flow.results(task.id).at(-1)).toMatchObject({chatRevision:true,botDelivery:{status:"pending"}});
  expect(store.getTask(task.id)?.column).toBe("doing");
  expect(botTreeDecision(store,cwd)?.finishedAt).toBeUndefined();
},30000);

it("refuses changed ignored builds even if Git reports the same code", async () => {
  const {store,root,cwd,task,flow,submit,decide} = await repair();
  mkdirSync(join(cwd,"release"));
  const pkg = join(cwd,"release","game.html");
  writeFileSync(pkg,"build 1");
  const pending = await submit();
  writeFileSync(pkg,"build 2");
  await vi.waitFor(() => expect(flow.results(task.id).at(-1)?.autoFinish?.issue).toMatch(/变化/),{timeout:8000});
  expect(store.getTask(task.id)?.column).toBe("review");
  await expect(decide(pending.id)).rejects.toThrow();
  expect(botTreeDecision(store,cwd)?.finishedAt).toBeUndefined();
  expect(readFileSync(join(root,"item.txt"),"utf8")).toBe("base");
},30000);
