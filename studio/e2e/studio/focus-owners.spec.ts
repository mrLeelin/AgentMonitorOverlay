import { expect, test } from "@playwright/test";
import type { BotGroup, FocusIndex, GroupPrompt, Session, StateSnapshot, StudioBot, Task } from "@amo-studio/protocol";
import { launchStudio, screenshot, settlePaint } from "../support/studio.js";

test("Focus keeps separate requests and work under a single current contact", async () => {
  const studio = await launchStudio();
  try {
    const { app, api, page } = studio;
    const makeBot = (name:string, avatar:string) => api<StudioBot>("POST","/api/bots",{
      name, avatar: "mascot:" + avatar, purpose: "检查界面", memory: "", profileId:"codex-mock", workspaceId:null, enabled:true,
    });
    const a = await makeBot("设计助手","B1"), b = await makeBot("复核助手","A1");
    const home = await api<Session>("POST", "/api/bots/" + a.id + "/home", {});
    const group = await api<BotGroup>("POST","/api/bot-groups",{name:"美术团队",memberIds:[a.id,b.id]});
    const create = async (title:string) => {
      const {task} = await api<{task:Task}>("POST","/api/tasks",{title});
      const s = await api<Session>("POST","/api/tasks/"+task.id+"/sessions",{profileId:"codex-mock"});
      return {task,s};
    };
    const one = await create("图标适配"), two = await create("配色复核"), three = await create("更新说明"), four = await create("独立任务");
    const state = await api<StateSnapshot>("GET","/api/state");
    state.sessions = state.sessions.map(s => ({...s, status: s.id === one.s.id ? "awaiting-approval" : "running"}));
    const contact = {kind:"group" as const,id:group.id};
    const index:FocusIndex = {
      contacts:[one,two,three].map(x=>({ rootId:x.task.id,contact })),
      operations:[two,three].map(x=>({taskId:x.task.id,operation:"relay"})), conversations:[],
      requests:[{taskId:one.task.id,sessionId:one.s.id,kind:"approval",itemId:"asset",version:"v1"},
        {taskId:one.task.id,sessionId:one.s.id,kind:"question",itemId:"color",version:"v2"}],
    };
    const team:GroupPrompt[] = [{groupId:group.id,postId:"pending",kind:"start",version:"plan"}];
    let prerequisites = {};
    const ctx = app.context();
    await ctx.route("**/api/state",r=>r.fulfill({json:state}));
    await ctx.route("**/api/responsibility/focus*",r=>r.fulfill({json:index}));
    await ctx.route("**/api/responsibility/group-prompts",r=>r.fulfill({json:team}));
    await ctx.route("**/api/prerequisites",r=>r.fulfill({json:prerequisites}));
    const entry={...contact,label:group.name};
    const requestView={chains:[{rootId:one.task.id, origin:entry,contact:entry,
      nodes:[{id:one.task.id,sessionId:one.s.id,title:one.task.title,project:"美术",lead:false,column:"doing",status:"等你处理",pending:2,updatedAt:one.s.updatedAt}],
      actions:index.requests.map(r=>({taskId:r.taskId,revision:r.version,request:{kind:r.kind,item:{
        id:r.itemId,type:r.kind,sessionId:r.sessionId,seq:1,createdAt:one.s.createdAt,state:"pending",
        ...(r.kind==="approval"?{summary:"核对图片导出",kind:"fileChange",approvalId:"asset"}:
          {source:"codex-input",questions:[{id:"palette",question:"请选择图标配色",multiSelect:false,options:[]}]})
      }}}))}]};
    await page.route("**/api/responsibility/task/"+one.task.id,r=>r.fulfill({json:requestView}));
    await page.route("**/api/responsibility/group/"+group.id+"?*",r=>r.fulfill({json:requestView}));
    const badge = () => app.evaluate(() => (globalThis as {__amoTaskbarBadge?:{count:number}}).__amoTaskbarBadge?.count);
    const open = async () => {
      await page.getByRole("button",{name:"更多工具",exact:true}).click();
      const opened=app.waitForEvent("window");
      await page.getByRole("button",{name:/^Focus/}).click();
      return opened;
    };
    await page.reload();
    await expect.poll(badge).toBe(3);
    const focus=await open();
    const row=focus.getByTestId("focus-team-reply");
    const avatars=()=>row.locator(".bot-avatar img").evaluateAll(imgs=>imgs.map(img=>new URL((img as HTMLImageElement).src).pathname.split("/").at(-1)?.split(/[-.]/)[0]));
    await expect(row).toHaveCount(1);
    await expect(row.locator(".focus-title")).toHaveText(group.name);
    await expect.poll(avatars).toEqual(["B1","A1"]);
    await expect(row).toContainText("3 待处理");
    await expect(row).toContainText("1 进行中");
    await expect(focus.getByTestId("focus-running")).toHaveText("运行中 3");
    await expect(focus.getByTestId("focus-needs")).toHaveText("需要你 3");
    await expect(focus.getByTestId("focus-bots").locator(".focus-title")).toHaveText(a.name);
    await expect(focus.getByTestId("focus-working").locator(".focus-title")).toHaveText(four.task.title);
    await focus.evaluate(()=>{document.documentElement.dataset.theme="dark";});
    await settlePaint(focus);
    await screenshot(app,"studio","focus-owners-team",focus,"focus");
    await row.locator("button[aria-expanded]").click();
    const choices=row.getByTestId("focus-actions").getByRole("button");
    await expect(choices).toHaveCount(3);
    await expect(choices.locator(".focus-st")).toHaveText(["待批准","待回答","确认开工"]);
    await settlePaint(focus);
    await screenshot(app,"studio","focus-owners-choices",focus,"focus");
    await choices.nth(1).click();
    const target=page.locator('.rc-request[aria-current="true"]');
    await expect(target).toHaveCount(1);
    await expect(target).toContainText("请选择图标配色");
    await expect(target).toBeInViewport();
    await screenshot(app,"studio","focus-owners-target",page);
    await page.keyboard.press("Escape");
    await expect(target).toHaveCount(0);
    await row.locator("button[aria-expanded]").press("Enter");
    await expect(choices).toHaveCount(0);

    // After handoff only the original team confirmation stays in the team. The delivered prerequisite reappears for this version.
    index.contacts = index.contacts.map(c=>({...c, contact:{kind:"bot",id:a.id,sessionId:home.id}}));
    index.requests=[];
    state.tasks=state.tasks.map(t=>t.id===one.task.id ? {...t,lead:true,column:"done",finalDelivery:{mode:"auto",delivered:true,deliveredId:"result-2"}} : t);
    state.sessions=state.sessions.map(s=>s.id===one.s.id||s.id===home.id ? {...s,status:"idle"} : s);
    prerequisites={[four.task.id]:[one.task.id]};
    await focus.reload();
    await expect(focus.getByTestId("focus-running")).toHaveText("运行中 2");
    await expect(focus.getByTestId("focus-needs")).toHaveText("需要你 2");
    await expect(row).toContainText("确认开工");
    await expect(row).not.toContainText("待批准");
    const bot=focus.getByTestId("focus-bots");
    await expect(bot.locator(".focus-title")).toHaveText(a.name);
    await expect(bot.locator(".bot-avatar img")).toHaveAttribute("src",/\/B1[-.]/);
    await expect(bot).toContainText("待补验");
    await expect(bot).toContainText("1 进行中");
    await focus.evaluate(()=>{document.documentElement.dataset.theme="light";});
    await settlePaint(focus);
    await screenshot(app,"studio","focus-owners-transfer",focus,"focus");
    team.length=0;
    prerequisites={};
    const closed = focus.waitForEvent("close");
    await focus.getByTestId("focus-panel").click({button:"right"});
    await focus.getByTestId("focus-menu-hide").click();
    await closed;
    const reopened=await open();
    await expect(reopened.getByTestId("focus-team-reply")).toHaveCount(0);
    await expect(reopened.getByTestId("focus-needs")).toHaveText("没有待处理");
    await expect(reopened.getByTestId("focus-running")).toHaveText("运行中 2");
    await expect(reopened.getByTestId("focus-bots").locator(".focus-title")).toHaveText(a.name);
  } finally { await studio.close(); }
});
