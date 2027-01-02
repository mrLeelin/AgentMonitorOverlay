import { defaultScript } from "@amo-studio/testkit";
import { expect, test } from "@playwright/test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Session, TaskResult } from "@amo-studio/protocol";
import { launchStudio, screenshot } from "../support/studio.js";
import { createBot, firstSession, items, project, snapshot, workflow } from "../support/bot-lead-local.js";

test("the original bot chat can adopt or decline a local delivery without touching other changes", async () => {
  const studio = await launchStudio({taskSidebar:false,mockScript:r=>r.lastUserText.includes('"单聊意图":true')
    ? {kind:"text",text:'{"action":"assign","kind":"execute","changesAllowed":true}'} : defaultScript(r)});
  try {
    const {page, app, api} = studio;
    const ws = await project(studio, "排序示例");
    const bot = await createBot(studio, ws, "小夏");
    const endpoint = "/api/bots/" + bot.id;
    const chat = await api<Session>("POST", endpoint + "/home", {});
    await page.getByTestId("bots-nav").getByRole("button", { name:bot.name,exact:true }).click();
    await expect(page.getByTestId("thread-head")).toContainText(bot.name);
    const independent = join(ws.path, "notes.txt");
    writeFileSync(independent, "parallel");
    for (const adopt of [false,true]) {
      const draft = {sessionId:chat.id, operationId:adopt ? "adopt" : "discard", text:adopt ? "请实现库存排序" : "请实现订单排序"};
      const preview = await api<{ conversationId:string; revision:string; execution:{useWorktree:boolean} }>("POST",endpoint + "/home-work/resolve",draft);
      expect(preview.execution.useWorktree).toBe(true);
      const {taskId} = await api<{taskId:string}>("POST",endpoint+"/home-work/dispatch",{...draft,conversationId:preview.conversationId,action:"execute",confirm:true,revision:preview.revision});
      // Exercise the explicit review flow for v1, then switch back to ordinary delivery for v2.
      if (adopt) await api("PATCH","/api/tasks/"+taskId+"/workflow/delivery-mode",{mode:"strict"});
      const session = await firstSession(studio,taskId);
      expect(session.cwd).toBeTruthy();
      expect(session.cwd).not.toBe(ws.path);
      await expect.poll(async () => (await items(studio,session.id)).filter(item => item.type === "turn").at(-1)?.state,{timeout:30000}).toBe("completed");
      await expect.poll(async () => (await snapshot(studio)).sessions.find(s => s.id === session.id)?.status).toBe("idle");
      writeFileSync(join(session.cwd!,"sample.txt"), "sorted");
      const submit = (summary:string) => api<TaskResult>("POST","/api/tasks/"+taskId+"/workflow/submit",{
        sessionId:session.id,summary,verification:"已检查示例清单中的排序结果。",
        acceptanceChecks:[{criterion:"名称顺序",status:"verified",detail:"已核对示例清单。"}],
      });
      const result = await submit("已按名称排序。");
      expect(result.botDelivery?.status).toBe("pending");
      const filed = async (id:string) => {
        await expect.poll(async () => (await snapshot(studio)).tasks.find(t=>t.id===taskId)?.column,{timeout:15000}).toBe("done");
        const latest=(await workflow(studio,taskId)).results.at(-1);
        expect(latest).toMatchObject({id,state:"delivered",botDelivery:{status:"pending"}});
        expect(latest?.userReview).toBeUndefined();
        expect(readFileSync(join(ws.path,"sample.txt"),"utf8")).toContain("lark");
      };
      if (!adopt) await filed(result.id);
      const card = page.locator('[data-testid="delivery-chat-card"][data-result-id="'+result.id+'"]');
      await card.getByRole("button",{name:/查看交付/}).click();
      const dialog = page.getByTestId("root-delivery-review-dialog");
      await expect(dialog.getByRole("button",{name:"采用",exact:true})).toBeEnabled();
      await expect(dialog.getByText("选稿与复用")).toBeVisible();
      await expect(dialog.getByRole("button",{name:"用这版"})).toHaveCount(0);
      expect(readFileSync(join(ws.path,"sample.txt"),"utf8")).toContain("lark");
      if (!adopt) {
        await dialog.getByRole("button",{name:"放弃",exact:true}).click();
        await expect(dialog.getByRole("button",{name:"确认放弃"})).toBeVisible();
        await screenshot(app,"studio","bot-delivery-local-decline",page);
        await dialog.getByRole("button",{name:"确认放弃"}).click();
      } else {
        const turns = async () => (await items(studio,session.id)).filter(i => i.type === "turn" && i.state === "completed").length;
        const before = await turns();
        await dialog.getByRole("button",{name:"继续修改"}).click();
        await dialog.getByTestId("root-delivery-modal-reason").fill("请补充名称相同时的排序规则。");
        await dialog.getByTestId("root-delivery-modal-return").click();
        await expect(dialog).toHaveCount(0);
        await expect.poll(turns,{timeout:30000}).toBe(before + 1);
        const resumed = await firstSession(studio,taskId);
        expect(resumed.cwd).toBe(session.cwd);
        expect(readFileSync(join(ws.path,"sample.txt"),"utf8")).toContain("lark");
        await expect.poll(async () => (await snapshot(studio)).sessions.find(s => s.id === session.id)?.status).toBe("idle");
        await api("PATCH","/api/tasks/"+taskId+"/workflow/delivery-mode",{mode:"auto"});
        writeFileSync(join(resumed.cwd!,"sample.txt"),"sorted by name and id");
        const next = await submit("已按名称排序，名称相同时按编号排序。");
        await filed(next.id);
        const revisedCard = page.locator('[data-testid="delivery-chat-card"][data-result-id="'+next.id+'"]');
        await revisedCard.getByRole("button",{name:"版本对照"}).click();
        await expect(dialog.getByRole("tab",{name:/版本对照/})).toHaveAttribute("aria-selected","true");
        await expect(dialog.locator(".delivery-compare")).toContainText("名称相同时按编号排序");
        await dialog.getByRole("button",{name:"关闭",exact:true}).click();
        await revisedCard.getByRole("button",{name:/查看交付/}).click();
        await expect(dialog.getByRole("button",{name:"采用",exact:true})).toBeEnabled();
        await expect(page.getByTestId("toast")).toHaveCount(0,{timeout:10000});
        await screenshot(app,"studio","bot-delivery-local-accept",page);
        await dialog.getByRole("button",{name:"采用",exact:true}).click();
      }
      await expect(dialog).toHaveCount(0,{timeout:20000});
      const saved = (await workflow(studio,taskId)).results.at(-1);
      expect(saved?.botDelivery?.status).toBe(adopt ? "adopted" : "discarded");
      expect(readFileSync(join(ws.path,"sample.txt"),"utf8")).toContain(adopt ? "sorted by name and id" : "lark");
      expect(readFileSync(independent,"utf8")).toBe("parallel");
    }
  } finally { await studio.close(); }
});
