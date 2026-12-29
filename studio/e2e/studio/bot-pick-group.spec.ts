import { expect, test } from "@playwright/test";
import { defaultScript } from "@amo-studio/testkit";
import type { BotGroup,Topic } from "@amo-studio/protocol";
import { createBot, firstSession, items, project, snapshot, submitMessage } from "../support/bot-lead-local.js";
import { fillDraftTitle } from "../support/newtask.js";
import { launchStudio, screenshot } from "../support/studio.js";

test("lead picks a preferred group, refreshes an obsolete group, then delegates a single collaborator without waking the room", async () => {
  const studio=await launchStudio({mockScript:defaultScript});
  const {page,app}=studio;
  try {
    const w=await project(studio,"战斗原型");
    const a=await createBot(studio,w,"武器表现"), b=await createBot(studio,w,"美术方向");
    const topic=await studio.api<Topic>("POST","/api/topics",{title:"战斗试验",workspaceIds:[w.id]});
    const make=()=>studio.api<BotGroup>("POST","/api/bot-groups",{name:"游戏创作群",memberIds:[a.id,b.id]});
    const group=await make();
    await page.getByTestId("scope-topic-"+topic.title).click();
    await page.getByRole("button",{name:"+ 新任务",exact:true}).click();
    await page.getByTestId("all-models").click();
    await page.getByTestId("model-drawer").getByRole("group",{name:"Mock 模型",exact:true}).getByRole("button",{name:"Mock Model",exact:true}).click();
    await fillDraftTitle(page,"近防炮验证");
    await page.getByLabel("第一句话").fill("先整理一份手感检查清单");
    await page.getByTestId("draft-lead").check();
    const picker=page.getByLabel("优先从团队找人");
    await picker.selectOption(group.id);
    await studio.api("DELETE","/api/bot-groups/"+group.id);
    await expect(picker).toContainText("原团队不可用");
    await picker.selectOption("");
    const next=await make();
    await picker.selectOption(next.id);
    await screenshot(app,"studio","bot-group-preference",page);
    await page.getByTestId("draft-start").click();
    await expect(page.getByTestId("task-title")).toContainText("近防炮验证");
    const root=(await snapshot(studio)).tasks.find(t=>t.title==="近防炮验证")!;
    const s=await firstSession(studio,root.id);
    const command=async(tool:string,args:unknown)=>{
      await expect.poll(async()=>(await snapshot(studio)).sessions.find(row=>row.id===s.id)?.status,{timeout:25000}).toBe("idle");
      await submitMessage(studio,s.id,"[[mcp: "+tool+" "+JSON.stringify(args)+"]]");
      const receipt=async()=> (await items(studio,s.id)).find(i=>i.type==="tool" && i.name.endsWith(tool) && i.status!=="running");
      await expect.poll(receipt,{timeout:25000}).toBeTruthy();
      const result=await receipt();
      expect(result).toMatchObject({status:"completed"});
      return result?.type==="tool" ? result.detail : "";
    };
    const roster=await command("task_bots",{ query:"武器表现" });
    expect(roster).toMatch(/"preferred":\s*true/);
    await command("task_plan_propose",{summary:"武器检查",tasks:[{ key:"test",title:"复查连射散布",firstMessage:"先核对手感",capabilityBotIds:[a.id]}]});
    const child=(await snapshot(studio)).tasks.find(t=>t.managerTaskId===root.id)!;
    expect(child.capabilityBots?.map(c=>c.id)).toEqual([a.id]);
    expect(child.holderBot).toBeUndefined();
    expect((await firstSession(studio,child.id)).profileId).toBe(s.profileId);
    expect(await studio.api("GET","/api/bot-groups/"+next.id+"/posts")).toEqual([]);
  } finally { await studio.close(); }
});
