import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultScript } from "@amo-studio/testkit";
import type { Task, Session, TaskResult, Topic, ReleaseProgress } from "@amo-studio/protocol";
import { launchStudio, screenshot } from "../support/studio.js";
import { createBot, project, firstSession, snapshot } from "../support/bot-lead-local.js";

test("已有主控验收后 Git 持卡机器人仅在无远端的测试仓库提交一次",async()=>{
  const studio=await launchStudio({mockScript:req=>{
    if(req.afterToolOutput && req.lastTool?.name.includes("release_step"))return {kind:"text",text:"已核对提交结果"};
    const operation=/operation 填 ([a-f0-9-]{36})/.exec(req.lastUserText)?.[1];
    if(operation && !req.afterToolOutput)return defaultScript({...req,lastUserText:"[[mcp: release_step "+JSON.stringify({operation})+"]]"});
    return defaultScript(req);
  }});
  const {page,app}=studio;
  try {
    const ws=await project(studio,"LocalOnly");
    const git=(...args:string[])=>execFileSync("git",args,{cwd:ws.path,windowsHide:true,encoding:"utf8",stdio:"pipe"}).trim();
    expect(git("remote")).toBe("");
    git("config","user.name","Fixture");git("config","user.email","fixture@example.invalid");
    git("config","commit.gpgsign","false");
    const topic=await studio.api<Topic>("POST","/api/topics",{title:"本地提交验证",workspaceIds:[ws.id]});
    await createBot(studio,ws,"修复员");await createBot(studio,ws,"提交员");
    const {task:lead,session:manager}=await studio.api<{task:Task;session:Session}>("POST","/api/tasks",{
      title:"只读验收",workspaceId:ws.id,topicId:topic.id,lead:true,leadMode:"local",leadWorktree:false,firstSession:{profileId:"codex-mock",text:"等待验收"}
    });
    const idle=async(id:string)=>{
      await expect.poll(async()=>(await studio.api<{type:string;state:string}[]>("GET","/api/sessions/"+id+"/items")).some(i=>i.type==="turn" && i.state==="completed"),{timeout:15000}).toBe(true);
      await expect.poll(async()=>(await snapshot(studio)).sessions.find(s=>s.id===id)?.status,{timeout:15000}).toBe("idle");
    };
    await idle(manager.id);
    const endpoint="/api/sessions/"+manager.id+"/release-plan";
    await page.getByTestId("scope-topic-"+topic.title).click();
    await page.getByTestId("task-card").filter({hasText:lead.title}).click();
    const input=page.getByRole("textbox",{name:"输入消息"});
    await input.fill("@修复员 修复 sample.txt 并验证，然后 @提交员 提交");
    await input.press("Enter");
    await expect(page.getByRole("region",{name:"协作进度"})).toContainText("仅本地提交",{timeout:15000});
    const start=await studio.api<ReleaseProgress>("POST",endpoint,{action:"status"});
    expect(start.managerId).toBe(lead.id);
    expect(start.error).toBeUndefined();
    const [a,b]=start.stages;
    expect(start.stages).toHaveLength(2);
    expect(git("rev-list","--count","HEAD")).toBe("1");
    const s=await firstSession(studio,a!.taskId,15000);
    await idle(s.id);
    const required=(await snapshot(studio)).tasks.find(t=>t.id===a!.taskId)!.requiredChecks ?? [];
    const file=join(ws.path,"sample.txt");
    const before=readFileSync(file,"utf8");
    expect(before).not.toBe("verified\n");
    writeFileSync(file,"verified\n");
    expect(readFileSync(file,"utf8")).toBe("verified\n");
    expect(git("diff","--name-only")).toBe("sample.txt");
    const result=await studio.api<TaskResult>("POST","/api/tasks/"+a!.taskId+"/workflow/submit",{
      sessionId:s.id,summary:"已修复",verification:"本地验证通过",acceptanceChecks:[
        ...required.map(c=>({requiredId:c.id,criterion:c.criterion,status:"verified",detail:`隔离仓库 ${start.base} 的 sample.txt 原内容为 ${JSON.stringify(before)}，修改后通过 readFileSync 回读 verified，git diff --name-only 仅含 sample.txt。`})),
        {criterion:"文件正确",status:"verified",detail:"验证通过"}
      ]
    });
    await idle(manager.id);
    await studio.api("POST","/api/tasks/"+lead.id+"/workflow/review",{sessionId:manager.id,resultId:result.id,accept:true,review:"通过"});
    const next=await firstSession(studio,b!.taskId,15000);
    await idle(next.id);
    const status=await studio.api<ReleaseProgress>("POST",endpoint,{action:"status"});
    expect(status.error).toBeUndefined();
    expect(status.sha).toBe(git("rev-parse","HEAD"));
    expect(status.pushed).toBeUndefined();
    expect(git("rev-list","--count","HEAD")).toBe("2");
    const card=page.getByRole("region",{name:"协作进度"});
    await expect(card.locator("[aria-current=step]")).toContainText("提交员");
    await expect(card.locator(".collaboration-count")).toHaveText("已验收 1/2");
    await expect(card.locator(".collaboration-step").first()).toHaveAttribute("data-tone","done");
    await expect(card.getByText("核对并恢复")).toHaveCount(0);
    await expect(card.locator(".collaboration-trigger")).toHaveAttribute("aria-expanded","true");
    await expect(card.getByRole("button",{name:"打开画布"})).toBeVisible();
    await expect(card.getByRole("button",{name:"查看主控"})).toHaveCount(0);
    await expect(card.getByRole("button",{name:"原任务"})).toHaveCount(0);
    await card.getByText("原要求与授权记录").click();
    await expect(card).toContainText(status.sha!);
    await screenshot(app,"studio","release-local-commit",page);
  } finally { await studio.close(); }
});
