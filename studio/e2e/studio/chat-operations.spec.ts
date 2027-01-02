import { chatScript } from "../support/chat-tools.js";
import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { appendFileSync,writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { BotGroup, BotGroupPost, BotWorkBoard, GroupWorkBoard, StudioBot } from "@amo-studio/protocol";
import { project, snapshot } from "../support/bot-lead-local.js";
import { launchStudio, screenshot } from "../support/studio.js";

for (const room of ["personal","temporary","group","personal-standard","temporary-standard","group-standard","personal-review","group-review"] as const) test(room+" local commit returns the actual revision to chat without a new task",async()=>{
  const group=room.startsWith("group"),standard=room.endsWith("-standard"),review=room.endsWith("-review"),temporary=room.startsWith("temporary");
  const request=review?"提交 sample.txt 前先让我确认一下范围。":"帮我把 sample.txt 的变更提交到本地，不推送。";
  const canceled="把 sample.txt 提交到本地。";
  const selected:string[]=[];
  const studio=await launchStudio({taskSidebar:false,mockScript:chatScript(
    text=>text.includes(request) || standard && text.includes(canceled),
    m=>({action:"assign",kind:"commit",inline:true,changesAllowed:true,evidence:m.本人??m.议题,...(group && {member:1}),...(review && {confirmFirst:true})}),
    undefined,m=>{
      const file=m.仓库.files.find((entry:{path:string})=>entry.path==="sample.txt");
      if (!file) return {action:"clarify",question:"没有找到指定文件。"};
      selected.push(file.path);
      return {mode:"files",files:[file.id],message:"test local change"};
    })});
  const {page,app,api}=studio;
  try {
    const ws=await project(studio,"ChatCommit");
    expect(resolve(ws.path)).toBe(resolve(studio.root,"workspaces","ChatCommit"));
    const git=(...args:string[])=>execFileSync("git",args,{cwd:ws.path,windowsHide:true,encoding:"utf8"}).trim();
    expect(resolve(git("rev-parse","--show-toplevel"))).toBe(resolve(ws.path));
    git("config","--local","user.name","Chat Fixture");
    git("config","--local","user.email","fixture@example.invalid");
    git("config","--local","core.autocrlf","false");
    git("config","--local","commit.gpgsign","false");
    // A local, initially empty remote makes an accidental push observable without using a network.
    const remote=studio.workspace("LocalRemote.git");
    git("init","--bare","-q",remote);
    git("remote","add","origin",remote);
    const original=git("rev-parse","HEAD");
    appendFileSync(join(ws.path,"sample.txt"),"finch\n");
    const bot=await api<StudioBot>("POST","/api/bots",{name:"小禾",purpose:"版本管理",executionMode:standard?"standard":"full",profileId:"codex-mock",enabled:true,memory:"",workspaceId:ws.id});
    const botPath="/api/bots/"+bot.id;
    await api("POST",botPath+"/home",{});
    const team=await api<BotGroup>("POST","/api/bot-groups",{name:"版本团队",ownerId:bot.id,memberIds:[bot.id],policy:{mode:"direct",workspaceId:ws.id}});
    const groupPath="/api/bot-groups/"+team.id;
    const tasks=async()=>(await snapshot(studio)).tasks.map(t=>t.id).sort();
    const before=await tasks();
    await page.getByTestId(group?"bot-groups-nav":"bots-nav").getByRole("button",{name:group?team.name:bot.name,exact:true}).click();
    if (temporary) await page.getByRole("button",{name:"新建临时聊天",exact:true}).first().click();
    let input=page.getByRole("textbox",{name:group?"团队消息":temporary?"聊天消息":"输入消息",exact:true});
    const approval=page.getByTestId("bot-inline-approval");
    let dispatch:unknown;
    page.on("request",r=>{
      if (r.method()==="POST" && new URL(r.url()).pathname===botPath+"/home-work/dispatch") dispatch=r.postDataJSON();
    });
    const message=(text:string)=>group?page.getByTestId("bot-group-post").filter({hasText:text}):page.getByTestId("bot-conversation-reply").last();
    if (temporary && standard) {
      await (await app.browserWindow(page)).evaluate(main=>{main.setMinimumSize(540,480);main.setContentSize(780,660);});
      await input.fill(canceled);
      await input.press("Enter");
      await expect(approval).toContainText("确认本地 Git 提交",{timeout:16000});
      await expect(approval.getByRole("button",{name:"取消",exact:true})).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(approval).toHaveCount(0);
      input=page.getByRole("textbox",{name:"输入消息",exact:true});
      await expect(input).toHaveText("");
      await expect(page.locator(".msg-user").filter({hasText:canceled})).toHaveCount(1);
      expect(git("rev-parse","HEAD")).toBe(original);
      expect(await api("GET",botPath+"/chats")).toHaveLength(2);
      expect(dispatch).toBeUndefined();
    }
    if (standard && group) {
      await input.fill(canceled);
      await input.press("Enter");
      const withdrawn=message(canceled);
      await expect(withdrawn).toContainText("确认本地 Git 提交");
      await expect(withdrawn).toContainText("test local change");
      await withdrawn.getByRole("button",{name:"取消提交",exact:true}).click();
      await expect(withdrawn).toContainText("已取消本次提交");
      await expect(withdrawn.getByRole("button",{name:"仅本次提交",exact:true})).toHaveCount(0);
      expect(git("rev-parse","HEAD")).toBe(original);
      expect(git("diff","--","sample.txt")).toContain("+finch");
      expect(git("diff","--cached","--name-only")).toBe("");
      expect(await tasks()).toEqual(before);
      expect((await api<GroupWorkBoard>("GET",groupPath+"/work")).cards).toHaveLength(0);
    }
    await input.fill(request);
    await input.press("Enter");
    const row=message(request);
    if (!group && (standard || review)) {
      const consent=approval;
      await expect(consent).toBeVisible({timeout:16000});
      await expect(consent).toContainText("确认本地 Git 提交");
      await expect(consent).toContainText("ChatCommit");
      await expect(consent).toContainText(git("branch","--show-current"));
      await expect(consent).toContainText("sample.txt");
      await expect(consent).toContainText("test local change");
      await expect(consent).toContainText("不推送");
      await expect(consent.locator(".bot-avatar")).toHaveCount(1);
      await expect(consent.getByRole("button",{name:"仅本次提交",exact:true})).toBeInViewport({ratio:1});
      expect(await consent.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(input).toHaveText("");
      await expect(page.locator(".msg-user").filter({hasText:request})).toHaveCount(1);
      await consent.locator("summary").click();
      await expect(consent.locator("code")).toHaveText(ws.path);
      await consent.locator("summary").click();
      await expect(consent).not.toContainText("创建任务");
      await expect(consent.getByRole("button",{name:"创建并开始"})).toHaveCount(0);
      expect(git("rev-parse","HEAD")).toBe(original);
      expect(await tasks()).toEqual(before);
      await screenshot(app,"studio","tmp-chat-commit-consent-"+room,page);
      await consent.getByRole("button",{name:"仅本次提交",exact:true}).click();
    } else if (group && (standard || review)) {
      await expect(row).toContainText("确认本地 Git 提交");
      await expect(row).toContainText("test local change");
      expect(git("rev-parse","HEAD")).toBe(original);
      expect(await tasks()).toEqual(before);
      await screenshot(app,"studio","tmp-chat-commit-consent-"+room,page);
      await row.getByRole("button",{name:"仅本次提交",exact:true}).click();
    }
    await expect.poll(()=>git("rev-parse","HEAD"),{timeout:20000}).not.toBe(original);
    const sha=git("rev-parse","HEAD");
    await expect(row).toContainText(sha,{timeout:12000});
    await expect(row).toContainText("没有推送");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(approval).toHaveCount(0);
    await expect(page.getByRole("button",{name:"仅本次提交",exact:true})).toHaveCount(0);
    await expect(page.getByTestId("bot-chat-empty")).toHaveCount(0);
    expect(git("show","-s","--format=%P",sha)).toBe(original);
    expect(git("show","-s","--format=%s",sha)).toBe("test local change");
    expect(git("show",sha+":sample.txt")).toBe("lark\ntern\nfinch");
    expect(git("status","--porcelain")).toBe("");
    if (group) {
      const posts=await api<BotGroupPost[]>("GET",groupPath+"/posts");
      expect(posts.find(p=>p.text===request)?.coordination?.resolution).toBe("operation");
      expect(posts.find(p=>p.text===request)?.coordination?.commitApproval).toBeUndefined();
      await expect(row.locator(".gw-card")).toHaveCount(0);
    } else {
      if (standard || review) expect(dispatch).toMatchObject({confirm:true});
      else expect(dispatch).toBeUndefined();
      expect(await api("GET",botPath+"/home-work/grants")).toEqual([]);
      // A lost HTTP reply must not let the same authorization commit a later edit.
      appendFileSync(join(ws.path,"sample.txt"),"later\n");
      if (dispatch) expect(await api("POST",botPath+"/home-work/dispatch",dispatch)).toMatchObject({repeated:true});
      expect(git("rev-parse","HEAD")).toBe(sha);
      expect(git("diff","--","sample.txt")).toContain("+later");
    }
    expect(selected).toEqual(standard && (group || temporary) ? ["sample.txt","sample.txt"] : ["sample.txt"]);
    expect(git("--git-dir="+remote,"for-each-ref")).toBe("");
    expect(await tasks()).toEqual(before);
    expect((await api<BotWorkBoard>("GET",botPath+"/work")).cards).toHaveLength(0);
    expect((await api<GroupWorkBoard>("GET",groupPath+"/work")).cards).toHaveLength(0);
    if (room==="personal" || room==="temporary") {
      const summaries=page.getByTestId("tool").locator(".pr-summary");
      await expect(summaries).toHaveText(["查看项目和聊天记录","查看本地 Git 改动","办理本地 Git 提交"]);
      await expect(page.getByTestId("msg-user")).toHaveCount(1);
    }
    await screenshot(app,"studio","tmp-chat-commit-"+room,page);
  } finally {await studio.close();}
});

for (const room of ["personal","group"] as const) test(room+" sends the selected @project to the recipient and commits only that project",async()=>{
  const group=room==="group";
  const received:string[]=[], manifests:string[]=[], preflight:string[]=[];
  const request="@AmoStudio 提交";
  const studio=await launchStudio({taskSidebar:false,mockScript:chatScript(
    source=>source.includes("@AmoStudio") && source.includes("提交"),
    facts=>{
      received.push(facts.本人??facts.议题);
      const recipient=group ? {member:facts.可用团队[0].编号} : {project:facts.可用项目.find((p:{名称:string})=>p.名称==="AmoStudio").编号};
      return {action:"assign",kind:"commit",inline:true,changesAllowed:true,evidence:"提交",...recipient};
    },undefined,facts=>{
      const files=facts.仓库.files;
      manifests.push(files.map((f:{path:string})=>f.path).join(","));
      return {mode:"files",files:files.map((f:{id:number})=>f.id),message:"保存本地布局"};
    })});
  const {api,page,app}=studio;
  try {
    const target=await project(studio,"AmoStudio"),other=await project(studio,"OtherProject");
    const git=(cwd:string,...args:string[])=>{
      expect(["AmoStudio","OtherProject"].map(name=>resolve(studio.root,"workspaces",name))).toContain(resolve(cwd));
      return execFileSync("git",args,{cwd,encoding:"utf8",windowsHide:true}).trim();
    };
    for (const dir of [target.path,other.path]) {
      git(dir,"config","--local","user.name","Chat Fixture");
      git(dir,"config","--local","user.email","fixture@example.invalid");
      git(dir,"config","--local","commit.gpgsign","false");
    }
    appendFileSync(join(target.path,"sample.txt"),"gallery\n");
    writeFileSync(join(other.path,"unrelated.txt"),"leave alone\n");
    const before=git(target.path,"rev-parse","HEAD"),unchanged=git(other.path,"rev-parse","HEAD");
    const bot=await api<StudioBot>("POST","/api/bots",{name:"小禾",purpose:"版本管理",profileId:"codex-mock",memory:"",executionMode:"full",enabled:true,workspaceId:other.id});
    await api("POST","/api/bots/"+bot.id+"/home",{});
    const team=await api<BotGroup>("POST","/api/bot-groups",{name:"版本团队",memberIds:[bot.id],ownerId:bot.id,policy:{workspaceId:other.id,mode:"direct"}});
    const tasks=async()=>(await snapshot(studio)).tasks.map(t=>t.id).sort();
    const cards=await tasks();
    page.on("request",r=>{
      const path=new URL(r.url()).pathname;
      if (path.endsWith("/resolve") || path.endsWith("/home-work/dispatch") || path.endsWith("/commit-approval")) preflight.push(path);
    });
    await page.getByTestId(group?"bot-groups-nav":"bots-nav").getByRole("button",{name:group?team.name:bot.name,exact:true}).click();
    const field=page.getByRole("textbox",{name:group?"团队消息":"输入消息",exact:true});
    await field.pressSequentially("@Amo");
    await page.getByTestId("suggest").locator('[data-kind="project"]').filter({hasText:target.name}).first().click();
    await expect(field.locator(".mention-token")).toHaveText("@AmoStudio");
    await page.keyboard.insertText("提交");
    await expect(field).toHaveText(request);
    await field.press("Enter");
    const bubble=group?page.locator(".bot-group-bubble"):page.getByTestId("msg-user");
    await expect(bubble).toHaveCount(1);
    await expect(bubble).toContainText(request);
    await expect(bubble.locator('[data-ref-kind="project"]')).toHaveText("@AmoStudio");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    const receipt=group?page.locator(".gc-panel"):page.getByTestId("bot-conversation-reply");
    await expect(receipt).toContainText("已在本地提交 1 个文件",{timeout:20000});
    const after=git(target.path,"rev-parse","HEAD");
    expect(after).not.toBe(before);
    expect(git(target.path,"show","-s","--format=%P",after)).toBe(before);
    expect(git(target.path,"show",after+":sample.txt")).toBe("lark\ntern\ngallery");
    expect(git(other.path,"rev-parse","HEAD")).toBe(unchanged);
    expect(git(other.path,"status","--porcelain")).toBe("?? unrelated.txt");
    expect(received).toHaveLength(1);
    expect(received[0]).toContain(request);
    expect(manifests).toEqual(["sample.txt"]);
    expect(await tasks()).toEqual(cards);
    expect(preflight).toEqual([]);
    await expect(receipt).toContainText(after);
    await expect(receipt).toContainText("没有推送");
    await expect(page.locator(".bot-home-work-dialog,.bot-inline-approval")).toHaveCount(0);
    await screenshot(app,"studio","chat-direct-project-"+room,page);
  } finally {await studio.close();}
});

for (const room of ["personal","group"] as const) test(room+" clarifies a mixed change in chat, then only commits the selected file",async()=>{
  const group=room==="group";
  const original="提交一下 Git。",question="首页和设置都改过，这次提交哪一处？",answer="只提交首页，保留设置的改动。";
  const seen:string[]=[];
  const studio=await launchStudio({taskSidebar:false,mockScript:chatScript(
    text=>text.includes(original)||text.includes(answer),
    data=>{
      const input=data.本人??data.议题;
      return {action:input===original?"assign":"delegate",kind:"commit",changesAllowed:true,evidence:input,
        ...(input===answer && {round:1}),...(group && {member:1})};
    },undefined,data=>{
      const input=data.本人;
      seen.push(JSON.stringify(data));
      if(input===original) return {action:"clarify",question};
      const file=data.仓库.files.find((row:{path:string})=>row.path==="home.txt");
      return {mode:"files",files:[file.id],message:"更新首页"};
    })});
  const {app,page,api}=studio;
  try {
    const ws=await project(studio,"ScopedChanges");
    expect(resolve(ws.path)).toBe(resolve(studio.root,"workspaces","ScopedChanges"));
    const git=(...args:string[])=>execFileSync("git",args,{cwd:ws.path,windowsHide:true,encoding:"utf8"}).trim();
    expect(resolve(git("rev-parse","--show-toplevel"))).toBe(resolve(ws.path));
    git("config","user.name","Test");git("config","user.email","test@example.invalid");git("config","commit.gpgsign","false");
    git("config","core.autocrlf","false");git("config","core.hooksPath",".git/hooks");
    writeFileSync(join(ws.path,"home.txt"),"home title");
    writeFileSync(join(ws.path,"settings.txt"),"initial settings");
    git("add","settings.txt");
    const originalHead=git("rev-parse","HEAD"),staged=git("write-tree");
    const bot=await api<StudioBot>("POST","/api/bots",{name:"小禾",purpose:"版本管理",executionMode:"full",profileId:"codex-mock",enabled:true,memory:"",workspaceId:ws.id});
    await api("POST","/api/bots/"+bot.id+"/home",{});
    const team=await api<BotGroup>("POST","/api/bot-groups",{name:"版本团队",ownerId:bot.id,memberIds:[bot.id],policy:{mode:"direct",workspaceId:ws.id}});
    const tasks=async()=>(await snapshot(studio)).tasks.map(t=>t.id).sort();
    const before=await tasks();
    await page.getByTestId(group?"bot-groups-nav":"bots-nav").getByRole("button",{name:group?team.name:bot.name,exact:true}).click();
    const input=page.getByRole("textbox",{name:group?"团队消息":"输入消息",exact:true});
    const send=async(text:string)=>{await input.fill(text);await input.press("Enter");};
    const row=(text:string)=>group?page.getByTestId("bot-group-post").filter({hasText:text}):page.getByTestId("bot-conversation-reply").last();
    await send(original);
    await expect(row(original)).toContainText(question,{timeout:15000});
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByRole("button",{name:"仅本次提交",exact:true})).toHaveCount(0);
    expect(git("rev-parse","HEAD")).toBe(originalHead);
    expect(git("write-tree")).toBe(staged);
    expect(await tasks()).toEqual(before);
    await screenshot(app,"studio","tmp-chat-commit-question-"+room,page);
    await send(answer);
    await expect(row(answer)).toContainText("已在本地提交 1 个文件",{timeout:18000});
    await expect(row(answer)).toContainText(git("rev-parse","HEAD"));
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(git("rev-parse","HEAD^")).toBe(originalHead);
    expect(git("diff-tree","--no-commit-id","--name-only","-r","HEAD")).toBe("home.txt");
    expect(git("show","HEAD:home.txt")).toBe("home title");
    expect(git("diff","--cached","--name-only")).toBe("settings.txt");
    expect(git("show",":settings.txt")).toBe("initial settings");
    expect(seen).toHaveLength(2);
    expect(seen[1]).toContain(original);
    expect(seen[1]).toContain(question);
    expect(seen[1]).toContain(answer);
    expect(await tasks()).toEqual(before);
    await screenshot(app,"studio","tmp-chat-commit-clarified-"+room,page);
  } finally {await studio.close();}
});
