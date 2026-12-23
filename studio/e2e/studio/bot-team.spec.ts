import { test, expect } from "@playwright/test";
import type { StudioBot, Session, Task, TeamBoard, TaskResult, Topic } from "@amo-studio/protocol";
import { launchStudio, screenshot } from "../support/studio.js";
import { firstSession, project, snapshot } from "../support/bot-lead-local.js";

for (const automatic of [true, false]) test((automatic ? "一次授权复验" : "手动复验") + " · 固定小组按依赖派工，独立检查退回实现，换人后只复验受影响的交付", async () => {
  test.setTimeout(120000);
  const studio = await launchStudio();
  const { page, app } = studio;
  try {
    const ws = await project(studio, "Client");
    const topic = await studio.api<Topic>("POST", "/api/topics", { title:"背包专题", workspaceIds:[ws.id] });
    const bots: StudioBot[] = [];
    for (const name of ["需求助手","设计助手","实现甲","独立检查员","实现乙"]) bots.push(await studio.api<StudioBot>("POST","/api/bots",{
      name, purpose:name + "负责背包布局验证", memory:"", profileId:"codex-mock", workspaceId:ws.id, enabled:true,
    }));
    const { task: lead, session } = await studio.api<{ task:Task; session:Session }>("POST","/api/tasks",{
      title:"背包总主控", workspaceId:ws.id, topicId:topic.id, lead:true, leadMode:"local", firstSession:{ profileId:"codex-mock", text:"等待派工" },
    });
    const idle = async (id:string, turns = 1) => {
      await expect.poll(async () => (await studio.api<{type:string;state:string}[]>("GET","/api/sessions/"+id+"/items")).filter(i => i.type === "turn" && i.state==="completed").length,{timeout:18000}).toBeGreaterThanOrEqual(turns);
      await expect.poll(async () => (await snapshot(studio)).sessions.find(s => s.id === id)?.status,{timeout:15000}).toBe("idle");
    };
    await idle(session.id);
    await page.getByTestId("scope-topic-"+topic.title).click();
    await page.getByTestId("task-card").filter({hasText:lead.title}).click();
    await page.getByText("固定小组",{exact:true}).click();
    const panel = page.locator(".tm-dialog");
    for (let i=0;i<4;i++) await panel.getByLabel("本次成员 r"+i).selectOption(bots[i]!.id);
    await panel.getByLabel("本次可写").last().check();
    await panel.getByLabel("测试范围").nth(2).selectOption("isolated");
    await panel.getByLabel("本次委托").fill("本轮按方案 F 实现，保留底部高度 64");
    await panel.getByText("另存为小组").click();
    await expect(panel).toContainText("已保存小组");
    const root = "/api/tasks/" + lead.id;
    const team = () => studio.api<TeamBoard>("POST",root+"/team",{action:"board"});
    const template = (await team()).templates[0]!;
    expect(template.roles[2]?.testScope).toBe("isolated");
    for (const forbidden of [ws.id, session.id, "本轮按方案", "workspace-write", "operation"]) expect(JSON.stringify(template)).not.toContain(forbidden);
    await panel.getByLabel("套用小组").selectOption(template.id);
    await expect(panel.getByLabel("测试范围").nth(2)).toHaveValue("isolated");
    expect(await panel.evaluate(el => el.querySelector(".tm-scroll")!.getBoundingClientRect().bottom <= el.querySelector("footer")!.getBoundingClientRect().top)).toBe(true);
    if (automatic) await screenshot(app,"studio","team-test-scope",page);
    await expect(panel.getByLabel("本次委托")).toHaveValue("");
    await expect(panel.getByLabel("本次可写").last()).not.toBeChecked();
    await panel.getByLabel("本次委托").fill("本次委托 · 方案 F 保持底部不变");
    await panel.getByLabel("本次成员 r3").selectOption(bots[2]!.id);
    await panel.getByText("预览本次分工").click();
    await expect(panel).toContainText("检查员不能检查自己的交付");
    await expect(panel.getByText("确认分工并派发")).toBeDisabled();
    await panel.getByText("返回修改").click();
    await panel.getByLabel("本次成员 r3").selectOption(bots[3]!.id);
    await panel.getByLabel("本次可写").last().check();
    await panel.getByText("预览本次分工").click();
    await expect(panel.getByText("确认分工并派发")).toBeEnabled();
    await expect(panel).toContainText("测试范围 · 测试数据隔离");
    if (automatic) await screenshot(app,"studio","team-recheck-preview",page);
    await panel.getByText("确认分工并派发").click();
    await expect(panel).toContainText("已派发",{timeout:18000});
    const tasks = (await snapshot(studio)).tasks.filter(t => t.managerTaskId === lead.id);
    expect(tasks).toHaveLength(4);
    const cards = bots.slice(0,4).map(b => tasks.find(t => t.holderBot?.id === b.id)!);
    expect((await snapshot(studio)).sessions.some(s => s.taskId === cards[2]!.id)).toBe(false);
    const submit = async (t:Task, summary:string, failed=false) => {
      const s = await firstSession(studio,t.id,15000);
      await idle(s.id);
      return studio.api<TaskResult>("POST","/api/tasks/"+t.id+"/workflow/submit",{
        sessionId:s.id, summary, verification:"检查顶部与底部", acceptanceChecks:[{criterion:"底部保持 64", status:failed?"failed":"verified",detail:summary,
          ...(t.id === cards[2]!.id && {testEvidence:{isolation:"仅用隔离预览",diffReview:"已核对新增和修改的界面文件"}})}],
      });
    };
    const review = async (r:TaskResult, accept=true) => {
      await idle(session.id);
      return studio.api("POST",root+"/workflow/review",{sessionId:session.id,resultId:r.id,accept,review:accept?"核对通过":"按新版重新检查"});
    };
    const first:TaskResult[] = [];
    for (const [i,t] of cards.entries()) {
      const r = await submit(t,["需求已确认","选用 F","实现交付","发现底部变为 72"][i]!,i===3);
      first.push(r);
      if (i<3) await review(r);
    }
    await panel.getByText("原卡与验收记录").click();
    await panel.getByText(/按独立检查退回原卡/).click();
    if (automatic) await screenshot(app,"studio","team-recheck-confirm",page);
    await panel.getByText(automatic ? /退回并安排复验/ : /确认退回原交付/).click();
    await expect(panel).toContainText("已退回原卡");
    const impl = cards[2]!;
    const worker = await firstSession(studio,impl.id);
    await idle(worker.id,2);
    await studio.api("PATCH","/api/tasks/"+impl.id,{column:"doing"});
    await expect(studio.api("POST","/api/tasks/"+impl.id+"/holder",{ botId:bots[3]!.id,operationId:"team-invalid",reason:"职责冲突" })).rejects.toThrow(/不能由同一成员/);
    await studio.api("POST","/api/tasks/"+impl.id+"/holder",{ botId:bots[4]!.id,operationId:"team-handover",reason:"修正底部",summary:"沿用已选 F 与验收证据" });
    await expect.poll(async () => (await snapshot(studio)).tasks.find(t => t.id===impl.id)?.holderBot?.id,{timeout:18000}).toBe(bots[4]!.id);
    const revised = await submit(impl,"恢复 64");
    expect(revised.submittedByBotId).toBe(bots[4]!.id);
    expect(revised.prerequisiteResultIds).toContain(first[1]!.id);
    if (automatic) expect((await team()).history.find(h=>h.taskId===cards[3]!.id)?.recheck?.status).toContain("待主控验收");
    await review(revised);
    if (!automatic) await review(first[3]!,false);
    else {
      await review(revised);
      await panel.getByText("原卡与验收记录").click();
      await expect(panel).toContainText("依据已更新");
    }
    await idle((await firstSession(studio,cards[3]!.id)).id,2);
    const events = await studio.api<{type:string;text?:string}[]>("GET","/api/sessions/"+first[3]!.sessionId+"/items");
    const notices = events.filter(i => i.type==="user" && i.text?.includes("原卡只读复验"));
    expect(notices).toHaveLength(automatic ? 1 : 0);
    if (automatic) {
      expect(notices[0]?.text).toContain(revised.id);
      expect(events.filter(i => i.type==="turn")).toHaveLength(2);
      await screenshot(app,"studio","team-recheck-inbox",page);
    }
    const audit = await submit(cards[3]!,"复验通过");
    if (automatic) expect(audit.recheckOf).toEqual({checkId:first[3]!.id,targetResultId:revised.id});
    expect(audit.prerequisiteResultIds).toContain(revised.id);
    await review(audit);
    const final = await submit(lead,"需求、设计、实现和检查均已核对");
    await studio.api("POST",root+"/workflow/user-review",{resultId:final.id,accept:true,review:"人工确认 F"});
    const history = (await team()).history;
    expect(cards.map(t => history.find(h => h.taskId===t.id)!.versions.length)).toEqual([1,1,2,2]);
    expect(history.find(t => t.taskId===impl.id)?.versions.map(v => v.owner)).toEqual(["实现甲","实现乙"]);
    await panel.getByText("原卡与验收记录").click();
    await expect(panel).toContainText("实现乙");
    await page.evaluate(() => document.documentElement.setAttribute("data-theme","light"));
    if (automatic) await screenshot(app,"studio","team-recheck-history",page);
  } finally { await studio.close(); }
});
