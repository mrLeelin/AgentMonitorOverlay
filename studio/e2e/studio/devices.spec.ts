import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import type { DeviceResult, DeviceState, SessionItem, Workspace } from "@amo-studio/protocol";
import { defaultScript, type MockScript } from "@amo-studio/testkit";
import { launchStudio, screenshot, type Studio } from "../support/studio.js";
import { selectSettingsPage, useWorkbenchSkin } from "../support/settings.js";

async function devicePage(s: Studio) {
  await s.page.getByRole("button", { name:"设置",exact:true }).click();
  const dialog = s.page.getByRole("dialog", { name:"设置" });
  await selectSettingsPage(dialog, "设备连接");
  return dialog.locator(".device-shell");
}

async function switchTo(s: Studio, name: string) {
  await s.page.getByRole("button", {name:/切换电脑，当前为/}).click();
  const menu = s.page.getByRole("group", {name:"选择工作电脑"});
  await menu.getByRole("button").filter({hasText:name}).first().click();
  await expect(menu).not.toBeVisible();
}
const deskOf = (s:Studio) => s.page.getByTestId("remote-desktop");

async function checkLayout(s:Studio, width:number, height:number) {
  await s.app.evaluate(({BrowserWindow}, bounds) => {
    BrowserWindow.getAllWindows().find(w => w.webContents.getURL() === bounds.url)!.setSize(bounds.width,bounds.height);
  },{url:s.page.url(),width,height});
  await expect.poll(() => s.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await expect.poll(() => s.page.locator(".topbar:visible").evaluate(el => el.scrollWidth <= el.clientWidth+1)).toBe(true);
}

test("two Studios pair in settings, create, tune, send and review from desktop, then revoke", async () => {
  test.setTimeout(175000);
  const host = await launchStudio();
  let client: Studio | undefined;
  try {
    const project = await host.api<Workspace>("POST","/api/workspaces",{ path:host.workspace("StudioLab") });
    await expect(host.page.locator(".pc-switch")).toHaveCount(0);
    await screenshot(host.app,"studio","desktop-local-only",host.page);
    const a = await devicePage(host);
    await a.getByText("开启连接",{exact:true}).click();
    if(process.env.STUDIO_DIRECT_INSTALL==="1"){
      await a.getByRole("button",{name:"手机安装码"}).click();
      await expect(a.getByAltText("Android 安装二维码")).toBeVisible();
      const offer=(await host.api<DeviceState>("GET","/api/devices")).offer!;
      const apk=await fetch(offer.link+"Studio-Remote-"+offer.version+".apk");
      expect(apk.ok).toBe(true);
      const {createHash}=await import("node:crypto");
      expect(createHash("sha256").update(Buffer.from(await apk.arrayBuffer())).digest("hex")).toBe(offer.sha256);
      await screenshot(host.app,"studio","devices-download",host.page);
      await a.getByRole("button",{name:"关闭安装码"}).click();
      await expect(a.getByAltText("Android 安装二维码")).toHaveCount(0);
      await expect(fetch(offer.link)).rejects.toThrow();
    }
    await a.getByText("生成配对邀请").click();
    await expect(a.locator("img")).toBeVisible();
    await screenshot(host.app,"studio","devices-invite",host.page);
    const invitation = (await host.api<DeviceState>("GET","/api/devices")).invitation!;
    client = await launchStudio();
    const panel = await devicePage(client);
    await panel.getByText("连接其他电脑").click();
    await panel.getByLabel("电脑地址或邀请链接").fill(invitation.link);
    await panel.getByLabel("本设备名称").fill("开发笔记本");
    await panel.getByText("请求配对").click();
    const check = panel.locator(".dc-alert .dc-code");
    await expect(check).toBeVisible();
    await a.getByLabel("输入对方屏幕上的 8 位校验码").fill((await check.innerText()).trim());
    await expect(a.getByLabel("授权项目")).toHaveCount(0);
    await expect(a.getByRole("button",{name:"我的设备",exact:true})).toHaveAttribute("aria-pressed","true");
    await screenshot(host.app,"studio","devices-default-mode",host.page);
    await a.getByRole("button",{name:"限制访问范围"}).click();
    await a.getByLabel("授权项目").selectOption(project.id);
    await a.getByLabel("授权模型渠道").selectOption("codex-mock");
    await a.getByLabel("发送消息和回答问题").check();
    await a.getByLabel("新建并执行任务").check();
    await a.getByLabel("管理会话与型号、强度").check();
    await screenshot(host.app,"studio","devices-allow",host.page);
    await a.getByText("确认授权").click();
    await expect(panel.locator(".rw")).toHaveCount(0);
    await panel.getByLabel("刷新").click();
    await expect(panel.getByRole("button",{name:"打开看板"})).toBeVisible({timeout:16000});
    await panel.getByRole("button",{name:"本机备注"}).click();
    await panel.getByLabel("备注名称").fill("笔记本 B");
    await panel.getByText("保存备注").click();
    await panel.getByRole("button",{name:"管理",exact:true}).click();
    await panel.getByLabel("备注名称").fill("工作电脑 A");
    await panel.getByText("保存备注").click();
    await screenshot(client.app,"studio","desktop-devices",client.page);
    await panel.getByRole("button",{name:"打开看板"}).click();
    const b=deskOf(client);
    await expect(b.locator(".pc-board")).toBeVisible();
    await expect(client.page.getByRole("dialog",{name:"设置"})).toHaveCount(0);
    await expect(b.locator(".rw-tabs")).toHaveCount(0);
    await expect(b.locator(".pc-column")).toHaveCount(4);
    await expect(client.page.locator(".pc-new")).toContainText("工作电脑 A");
    await client.page.keyboard.press("Control+n");
    const form=b.getByRole("dialog",{name:"新建任务"});
    await expect(form).toContainText("工作电脑 A");
    await form.getByLabel("具体型号",{exact:true}).selectOption("mock-model");
    await form.getByLabel("推理强度",{exact:true}).selectOption("high");
    await screenshot(client.app,"studio","remote-create-model",client.page);
    await form.getByLabel("消息",{exact:true}).fill("检查 Android 配对流程");
    await form.getByLabel("发送",{exact:true}).click();
    await expect(b.locator("article[data-kind=user]")).toContainText("检查 Android 配对流程",{timeout:30000});
    const getEffort=async()=>{
      const snapshot=await host.api<import("@amo-studio/protocol").StateSnapshot>("GET","/api/state");
      return snapshot.sessions.find(s=>s.taskId===snapshot.tasks.find(t=>t.title==="检查 Android 配对流程")?.id)?.options.effort;
    };
    await expect.poll(getEffort).toBe("high");
    await expect(b.locator(".rw-bar")).toContainText("空闲",{timeout:30000});
    await b.getByLabel("调整模型与推理强度").click();
    await b.getByLabel("推理强度",{exact:true}).selectOption("low");
    await screenshot(client.app,"studio","remote-session-model",client.page);
    await b.getByText("保存模型设置",{exact:true}).click();
    await expect.poll(getEffort,{timeout:15000}).toBe("low");
    await expect(b.getByRole("dialog",{name:"模型与推理强度"})).toHaveCount(0);
    await expect(b.getByLabel("调整模型与推理强度")).toContainText("低",{timeout:10000});
    await b.getByLabel("消息",{exact:true}).fill("继续验证");
    await expect(b.getByLabel("消息",{exact:true})).toHaveValue("继续验证");
    await b.getByLabel("发送",{exact:true}).click();
    await expect(b.locator("article[data-kind=user]").last()).toContainText("继续验证",{timeout:30000});
    await screenshot(client.app,"studio","devices-session",client.page);
    await b.getByLabel("消息",{exact:true}).fill("工作电脑 A 的未发草稿");
    const selector=client.page.getByRole("button",{name:/切换电脑，当前为/});
    await selector.click();
    await expect.poll(() => client!.page.locator(".pc-pop:popover-open").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await screenshot(client.app,"studio","desktop-switch",client.page);
    await client.page.getByRole("group",{name:"选择工作电脑"}).getByRole("button",{name:/本机/}).click();
    await expect(b).toHaveCount(0);
    await expect(client.page.getByText("检查 Android 配对流程",{exact:true})).toHaveCount(0);
    expect((await client.api<import("@amo-studio/protocol").StateSnapshot>("GET","/api/state")).tasks).toHaveLength(0);
    await expect(selector).toContainText("笔记本 B");
    await screenshot(client.app,"studio","desktop-local-connected",client.page);
    await switchTo(client,"工作电脑 A");
    await expect(b.getByLabel("消息",{exact:true})).toHaveValue("工作电脑 A 的未发草稿");
    await b.getByRole("button",{name:"收藏任务"}).click();
    await b.getByRole("button",{name:"返回",exact:true}).click();
    await b.getByRole("button",{name:"收藏",exact:true}).click();
    await expect(b.locator(".pc-card")).toHaveCount(1);
    await b.getByLabel("搜索任务",{exact:true}).fill("不应有结果");
    await expect(b.locator(".pc-card")).toHaveCount(0);
    await b.getByLabel("搜索任务",{exact:true}).fill("Android");
    await b.locator(".pc-card>button").first().click();
    await b.getByRole("button",{name:"新会话",exact:true}).click();
    const second=b.getByRole("dialog",{name:"新会话"});
    await second.getByLabel("推理强度",{exact:true}).selectOption("high");
    await second.getByLabel("消息",{exact:true}).fill("第二个会话");
    await second.getByLabel("发送",{exact:true}).click();
    await expect(b.locator("article[data-kind=user]").filter({hasText:"第二个会话"})).toBeVisible({timeout:25000});
    await expect(b.locator(".pc-session")).toHaveCount(2);
    await expect(b.getByLabel("消息",{exact:true})).toHaveValue("");
    await b.locator('.pc-session:not([aria-current=true])').click();
    await expect(b.getByLabel("消息",{exact:true})).toHaveValue("工作电脑 A 的未发草稿");
    await b.getByRole("button",{name:"返回",exact:true}).click();
    await switchTo(client,"本机");
    // The very same question is only remotely answerable on a task without desktop execution consent.
    const text = "[[ask-async]] 测一下提问";
    await host.api("POST","/api/tasks",{title:"电脑端测试选项",workspaceId:project.id,executionSetting:{mode:"standard"},firstSession:{profileId:"codex-mock",text}});
    await client.page.getByRole("button",{name:"跨设备待处理"}).click();
    const localOnly=client.page.locator(".pc-reminder").filter({hasText:"电脑端测试选项"});
    await expect(localOnly).toContainText("待回复",{timeout:30000});
    await localOnly.click();
    const locked=b.locator('article[data-kind="question"]');
    await expect(locked).toContainText("请在工作电脑上答复",{timeout:15000});
    await expect(locked.getByRole("radio")).toHaveCount(0);
    await expect(locked.getByRole("button",{name:"提交回答"})).toHaveCount(0);
    await screenshot(client.app,"studio","desktop-computer-only-question",client.page);
    await switchTo(client,"本机");
    const peer = (await client.api<DeviceState>("GET","/api/devices")).peers[0]!;
    await createDeviceTask(client,peer.id,project.id,"确认测试选项",text);
    await client.page.getByRole("button",{name:"跨设备待处理"}).click();
    const waiting=client.page.locator(".pc-reminder").filter({hasText:"确认测试选项"});
    await expect(waiting).toContainText("工作电脑 A",{timeout:30000});
    await expect(waiting).toContainText("待回复",{timeout:30000});
    await screenshot(client.app,"studio","devices-waiting",client.page);
    await waiting.click();
    await expect(selector).toContainText("工作电脑 A");
    await expect(b.getByText("你最喜欢哪个季节？")).toBeVisible({timeout:15000});
    await b.getByRole("radio",{name:/夏天/}).check();
    await screenshot(client.app,"studio","devices-question",client.page);
    await b.getByRole("button",{name:"提交回答"}).click();
    await expect(b.locator("article[data-kind=user]").last()).toContainText("夏天",{timeout:30000});
    await checkLayout(client,960,740);
    await screenshot(client.app,"studio","desktop-task-compact",client.page);
    await checkLayout(client,1440,900);
    await a.getByText("调整权限").click();
    await a.getByLabel("发送消息和回答问题").uncheck();
    await a.getByLabel("历史分支、操作与差异").check();
    await a.getByText("保存权限").click();
    await expect(b.getByText(/只读权限/)).toBeVisible({timeout:12000});
    await a.getByText("撤销授权").click();
    await expect(b.getByText(/设备未授权或已撤销/)).toBeVisible({timeout:12000});
    await expect(b.locator(".pc-chat,.pc-board,.pc-session,.rw-sheet")).toHaveCount(0);
    await expect(client.page.locator(".pc-new")).toBeDisabled();
    await screenshot(client.app,"studio","desktop-revoked",client.page);
    await expect(selector).toBeVisible();
    await b.getByRole("button",{name:"返回本机"}).click();
    await expect(b).toHaveCount(0);
    await expect(client.page.locator(".pc-switch")).toHaveCount(0);
  } finally {
    await client?.close();
    await host.close();
  }
});

test("personal workbench: switch grant, navigate three projects, topic chats, bot chats, groups and delegation",async()=>{
  test.setTimeout(180000);
  test.info().annotations.push({type:"scope",description:"isolated remote Windows preview"});
  const host=await launchStudio();
  let client:Studio|undefined;
  try {
    const project=async (name:string)=>host.api<Workspace>("POST","/api/workspaces",{path:host.workspace(name)});
    const demo=await project("PhoneDemo"),qa=await project("PhoneQA");
    const change=(input:unknown)=>host.api<DeviceState>("POST","/api/devices",input);
    await change({op:"enable",address:"127.0.0.1"});
    const invitation=(await change({op:"invite"})).invitation!;
    client=await launchStudio();
    client.page.on("dialog",dialog=>void dialog.accept());
    const peer=await client.api<DeviceState>("POST","/api/devices",{op:"pair",address:invitation.link.split("/")[3],pin:invitation.link.split("/")[4],name:"测试手机",code:invitation.code});
    const id=(await host.api<DeviceState>("GET","/api/devices")).pending!.id;
    await change({op:"allow",check:peer.peers[0]!.check,id,grant:{workspaceId:demo.id,profileId:"codex-mock",rights:["send","create"]}});
    const a=await devicePage(host),panel=await devicePage(client);
    await panel.getByText("连接其他电脑").click();
    await panel.getByRole("button",{name:"打开看板"}).click({timeout:16000});
    const b=deskOf(client);
    const nav=b.locator(".pc-nav");
    const open=(s:string)=>nav.getByText(s,{exact:true}).click();
    const back=()=>b.getByRole("button",{name:"返回",exact:true}).click();
    const tap=(s:string)=>b.getByRole("button",{name:s,exact:true}).click();
    const snap=async(name:string)=>screenshot(client!.app,"studio","remote-"+name,client!.page);
    await expect(nav.locator("[data-kind=project] .nav-row")).toHaveCount(1);
    await expect(b.getByText("PhoneQA",{exact:true})).toHaveCount(0);
    await a.getByText("调整权限",{exact:true}).click();
    await a.getByRole("button",{name:"我的设备",exact:true}).click();
    await expect(a.getByText("保存权限")).toBeDisabled();
    await a.getByLabel(/我确认这是我的设备/).check();
    for(const name of ["机器人派工和团队消息","配置机器人和团队","管理任务、专题与事项","历史分支、操作与差异","交付验收与决策"])await a.getByLabel(name,{exact:true}).check();
    await screenshot(host.app,"studio","devices-personal",host.page);
    await a.getByText("保存权限").click();
    await expect(b.getByText("PhoneQA",{exact:true})).toBeVisible({timeout:16000});
    const design=await project("PhoneDesign");
    await expect(b.getByText("PhoneDesign",{exact:true})).toBeVisible({timeout:16000});
    await snap("projects");
    await open("PhoneDemo");
    await tap("新建专题");
    await b.getByLabel("专题名称").fill("手机协作验收");
    for(const name of ["PhoneDemo","PhoneQA","PhoneDesign"])await b.getByLabel(name,{exact:true}).check();
    await tap("保存专题");
    await open("手机协作验收");
    await tap("新建专题会话");
    await b.getByLabel("选择项目",{exact:true}).selectOption(qa.id);
    await b.getByLabel("模型渠道",{exact:true}).selectOption("codex-mock");
    await b.getByLabel("推理强度",{exact:true}).selectOption("low");
    await b.getByLabel("消息",{exact:true}).fill("专题会话验证");
    await tap("发送");
    await expect(b.locator(".rw-bubble")).toContainText("专题会话验证",{timeout:25000});
    await back();await snap("topic");
    await client.page.locator(".pc-new").click();
    await tap("放入待办");
    await b.getByLabel("选择项目",{exact:true}).selectOption(design.id);
    await b.getByLabel("任务名称",{exact:true}).fill("设计验收");
    await tap("保存待办");
    await expect(b.getByText("设计验收",{exact:true})).toBeVisible();
    await nav.getByText("全部任务",{exact:true}).click();
    await tap("新建机器人");
    await b.getByLabel("名称",{exact:true}).fill("手机验收助手");
    await b.getByRole("textbox",{name:/职责/}).fill("验证测试流程");
    await snap("bot-setup");
    await b.getByRole("combobox",{name:/默认项目/}).selectOption(qa.id);
    await b.getByRole("combobox",{name:/模型渠道/}).selectOption("codex-mock");
    await tap("创建机器人");
    await open("手机验收助手");
    const bots = await host.api<import("@amo-studio/protocol").StudioBot[]>("GET", "/api/bots");
    expect(bots.find(bot => bot.name === "手机验收助手")).toMatchObject({ permission: "read-only", executionMode: "read-only" });
    await expect(b.getByText("验证测试流程",{exact:true})).toBeVisible();
    await tap("主聊天");
    await b.getByLabel("发给机器人").fill("机器人主聊天验证");
    await tap("发送给机器人");
    await expect(b.locator(".rw-bubble").last()).toContainText("机器人主聊天验证",{timeout:25000});
    await back();await snap("bot");
    await tap("机器人设置");await snap("bot-edit");
    await b.getByRole("textbox",{name:/职责/}).fill("修改后的验收职责");
    await tap("保存机器人设置");
    await expect(b.getByText("修改后的验收职责",{exact:true})).toBeVisible({timeout:10000});
    await tap("派任务");
    await b.getByLabel("选择项目").selectOption(qa.id);
    await b.getByLabel("消息",{exact:true}).fill("委派给验收助手");
    await tap("发送");
    await expect(b.locator(".rw-bubble").last()).toContainText("委派给验收助手",{timeout:25000});
    await back();
    await b.getByRole("button",{name:/任务 1/}).click();
    await expect(b.getByText("委派给验收助手",{exact:true})).toBeVisible();
    await back();
    await host.api("POST","/api/bots",{name:"二号助手",profileId:"codex-mock",purpose:"测试",memory:"",workspaceId:demo.id,enabled:true});
    await expect(b.getByText("二号助手",{exact:true})).toBeVisible({timeout:12000});
    await tap("创建机器人团队");
    await b.getByLabel("团队名称").fill("验收组");
    await b.getByLabel("二号助手",{exact:true}).check();
    await b.getByLabel("手机验收助手",{exact:true}).check();
    await tap("保存团队");
    await expect(nav.getByText("验收组",{exact:true})).toBeVisible();
    await snap("bots");
    await open("验收组");
    await tap("发群消息");
    await b.getByRole("checkbox",{name:"二号助手"}).check();
    await b.getByLabel("群消息",{exact:true}).fill("仅发给二号助手");
    await tap("确认发送");
    await expect(b.locator(".hub-item")).toContainText("仅发给二号助手",{timeout:18000});
    await expect(b.locator(".hub-item")).toContainText("二号助手",{timeout:18000});
    await back();
    await open("手机验收助手");
    await tap("暂停");
    await expect(b.getByRole("button",{name:"启用",exact:true})).toBeVisible({timeout:12000});
    await tap("启用");
    await expect(b.getByRole("button",{name:"暂停",exact:true})).toBeVisible({timeout:12000});
    await back();
    await change({op:"edit",id,grant:{workspaceId:demo.id,profileId:"codex-mock",rights:[]}});
    await expect(b.getByText("手机验收助手",{exact:true})).toHaveCount(0,{timeout:13000});
    await expect(nav.locator("[data-kind=project] .nav-row")).toHaveCount(1);
    await expect(nav.locator("[data-kind=bot]")).toHaveCount(0);
    await expect(client.page.locator(".pc-new")).toBeDisabled();
    await change({op:"revoke",id});
  }finally{await client?.close();await host.close();}
});

test("two isolated Studios use manual pairing in both directions and can revoke just one direction",async()=>{
  test.setTimeout(160000);
  const a=await launchStudio();
  let b: Studio|undefined;
  const setup=async(studio:Studio,label:string)=>{
    const work=await studio.api<Workspace>("POST","/api/workspaces",{path:studio.workspace(label)});
    await studio.api("POST","/api/tasks",{title:"只在 "+label+" 上的任务",workspaceId:work.id,firstSession:{profileId:"codex-mock",text:"核对设备连接"}});
    const info=()=>studio.api<DeviceState>("GET","/api/devices");
    const change=(body:unknown)=>studio.api<DeviceState>("POST","/api/devices",body);
    const {address}=await change({op:"enable",address:"127.0.0.1"});
    return {studio,work,label,address,info,change,ui:await devicePage(studio)};
  };
  type Side=Awaited<ReturnType<typeof setup>>;
  async function connect(host:Side,client:Side,mode:"selected"|"personal"){
    const h=host.ui,c=client.ui;
    await h.getByText("允许连接本机",{exact:true}).click();
    await c.getByText("连接其他电脑",{exact:true}).click();
    await c.getByLabel("电脑地址或邀请链接").fill(host.address!);
    await c.getByLabel("本设备名称").fill(client.label);
    await h.getByText("生成配对邀请").click();
    const code=h.locator(".dc-invite b.dc-code");
    await expect(code).toBeVisible();
    await c.getByLabel("一次性配对码").fill((await code.innerText()).trim());
    await screenshot(client.studio.app,"studio","link-"+client.label+"-request",client.studio.page);
    await c.getByText("请求配对").click();
    const check=c.locator(".dc-alert .dc-code");
    await expect(check).toBeVisible({timeout:12000});
    await screenshot(client.studio.app,"studio","link-"+client.label+"-check",client.studio.page);
    await h.getByLabel("输入对方屏幕上的 8 位校验码").fill((await check.innerText()).trim());
    if(mode==="selected"){
      await h.getByRole("button",{name:"限制访问范围"}).click();
      await h.getByLabel("授权项目").selectOption(host.work.id);
      await h.getByLabel("授权模型渠道").selectOption("codex-mock");
    }else{
      await h.getByLabel(/我确认这是我的设备/).check();
    }
    await h.getByRole("button",{name:"确认授权"}).click();
    await expect(c.getByRole("button",{name:"打开看板"})).toBeVisible({timeout:16000});
    await expect(c.locator(".rw, .pc-board, .pc-task")).toHaveCount(0);
    await expect(c).toContainText("只读");
    await screenshot(client.studio.app,"studio","link-"+client.label+"-connected",client.studio.page);
  }
  try{
    b=await launchStudio();
    const first=await setup(a,"Studio-A");
    const second=await setup(b,"Studio-B");
    expect(first.address).not.toBe(second.address);
    await connect(first,second,"personal");
    expect((await first.info()).peers).toHaveLength(0);
    expect((await second.info()).trusted).toHaveLength(0);
    await connect(second,first,"selected");
    for(const [host,client] of [[first,second],[second,first]] as const) {
      await client.ui.getByText("连接其他电脑",{exact:true}).click();
      await client.ui.getByRole("button",{name:"打开看板"}).click();
      const desk=deskOf(client.studio);
      await expect(desk.locator(".pc-card")).toHaveCount(1);
      await expect(desk.locator(".pc-card")).toContainText("只在 "+host.label+" 上的任务");
      await expect(desk.getByText("只在 "+client.label+" 上的任务")).toHaveCount(0);
      await expect(client.studio.page.locator(".pc-new")).toBeDisabled();
      await client.studio.page.keyboard.press("Control+n");
      await expect(client.studio.page.locator("dialog[open]")).toHaveCount(0);
      await screenshot(client.studio.app,"studio","desktop-"+client.label+"-readonly",client.studio.page);
    }
    const read=async(side:Side)=>side.studio.api<import("@amo-studio/protocol").DeviceResult>("POST","/api/devices/command",{id:(await side.info()).peers[0]!.id,action:{op:"list",edition:2,directory:true}});
    expect((await read(first)).sessions?.map(s=>s.title)).toEqual(["只在 Studio-B 上的任务"]);
    expect((await read(second)).sessions?.map(s=>s.title)).toEqual(["只在 Studio-A 上的任务"]);
    await first.change({op:"revoke",id:(await first.info()).trusted[0]!.id});
    await expect(read(second)).rejects.toThrow(/已撤销/);
    expect((await read(first)).sessions?.[0]?.title).toBe("只在 Studio-B 上的任务");
    await expect(deskOf(second.studio).getByText(/已撤销/)).toBeVisible({timeout:16000});
    await expect(deskOf(first.studio).locator(".pc-card")).toHaveCount(1);
    await second.change({op:"revoke",id:(await second.info()).trusted[0]!.id});
    await expect(read(first)).rejects.toThrow(/已撤销/);
  }finally{await b?.close();await a.close();}
});

// A plain echo can complete inside the sandbox. Explicitly request a single approval for this harmless test command.
const approvalText = "请核对这次回显操作";
const deviceApprovalScript: MockScript = req => {
  if (req.afterToolOutput || !req.lastUserText.includes(approvalText)) return defaultScript(req);
  const exec = req.tools.includes("exec_command"), command = "cmd /c echo studio-direct-check";
  return { kind: "function_call", name: exec ? "exec_command" : "shell_command", arguments: {
    ...(exec ? { cmd: command } : { command }), sandbox_permissions: "require_escalated", justification: "仅核对临时项目的一次回显",
  } };
};

async function desktopApproval(studio: Studio, workspace: Workspace, title: string) {
  const { session } = await studio.api<{ session: { id: string } }>("POST", "/api/tasks", {
    title, workspaceId: workspace.id, executionSetting: { mode: "standard" }, firstSession: { profileId: "codex-mock", text: approvalText },
  });
  const prompt = async () => (await studio.api<SessionItem[]>("GET", "/api/sessions/" + session.id + "/items")).find(i => i.type === "approval");
  await expect.poll(prompt, { timeout: 25_000 }).toMatchObject({ type: "approval", state: "pending" });
  return { sessionId: session.id, prompt };
}

async function pairDesktop(host: Studio, client: Studio) {
  const change = (input: unknown) => host.api<DeviceState>("POST", "/api/devices", input);
  await change({op:"enable",address:"127.0.0.1"});
  const invite = (await change({op:"invite"})).invitation!;
  const peer = (await client.api<DeviceState>("POST","/api/devices", {op:"pair",name:"笔记本 B",address:invite.link.split("/")[3],code:invite.code,pin:invite.link.split("/")[4]})).peers[0]!;
  const id = (await host.api<DeviceState>("GET","/api/devices")).pending!.id;
  const grant={mode:"personal",workspaceId:"",profileId:"",rights:["send","create","manage","approve","organize","details"]};
  await change({op:"allow",check:peer.check,id,personalConfirmed:true,grant});
  return { change, peer };
}

function createDeviceTask(client: Studio, peerId: string, workspaceId: string, title: string, text: string, topicId?: string) {
  return client.api<DeviceResult>("POST", "/api/devices/command", {
    id: peerId, action: { op: "create", requestId: randomUUID(), workspaceId, topicId, profileId: "codex-mock", title, text },
  });
}

async function openPairedBoard(client: Studio) {
  const manager = await devicePage(client);
  await manager.getByText("连接其他电脑",{exact:true}).click();
  await manager.getByRole("button",{name:"管理",exact:true}).click();
  await manager.getByLabel("备注名称").fill("工作电脑 A");
  await manager.getByText("保存备注").click();
  await manager.getByRole("button",{name:"打开看板"}).click({timeout:15000});
  return manager;
}

test("desktop directs computer-only approvals to the host even when the peer can approve ordinary commands", async () => {
  test.setTimeout(100000);
  const host = await launchStudio({ mockScript: deviceApprovalScript });
  let client: Studio | undefined;
  try {
    client = await launchStudio();
    const project = await host.api<Workspace>("POST", "/api/workspaces", { path: host.workspace("DesktopOnly") });
    const title = "在工作电脑核对本次命令";
    const { sessionId, prompt } = await desktopApproval(host, project, title);
    const { peer } = await pairDesktop(host, client);
    await openPairedBoard(client);
    const desk = deskOf(client);
    const task = desk.locator(".pc-card").filter({ hasText: title });
    await expect(task).toContainText("待审批");
    await task.locator("button").first().click();
    const card = desk.locator('article[data-kind="approval"]');
    await expect(card).toContainText("请在工作电脑上审批");
    await expect(card.getByRole("button", { name: /允许.*执行|拒绝/ })).toHaveCount(0);
    const field = desk.getByLabel("消息", { exact: true }), send = desk.getByRole("button", { name: "发送", exact: true });
    const draft = "保存在个人设备上的草稿";
    const messages = async () => (await host.api<SessionItem[]>("GET", "/api/sessions/" + sessionId + "/items")).filter(i => i.type === "user");
    let sends = 0;
    client.page.on("request", request => {
      if (request.method() === "POST" && request.url().endsWith("/api/devices/command") && request.postDataJSON()?.action?.op === "send") sends++;
    });
    await expect(field).toBeEditable();
    await field.fill(draft);
    await expect(send).toBeDisabled();
    await field.press("Enter");
    await expect(field).toHaveValue(draft);
    await screenshot(client.app, "studio", "desktop-computer-only-approval", client.page);
    const item = await prompt();
    expect(item).toMatchObject({ state: "pending" });
    await expect(client.api("POST", "/api/devices/command", {
      id: peer.id, action: { op: "approve", sessionId, itemId: item!.id, decision: "decline", requestId: randomUUID() },
    })).rejects.toThrow("电脑端的执行授权");
    expect(await prompt()).toMatchObject({ id: item!.id, state: "pending" });
    expect(sends).toBe(0);
    expect(await messages()).toMatchObject([{ text: approvalText }]);
    await host.page.getByTestId("task-card").filter({ hasText: title }).click();
    await host.page.locator('[data-testid="approval"][data-state="pending"]:visible').getByRole("button", { name: "拒绝", exact: true }).click();
    await expect.poll(prompt).toMatchObject({ id: item!.id, state: "declined" });
    await expect(card).toContainText("已拒绝", { timeout: 20000 });
    await expect(card).not.toContainText("请在工作电脑上审批");
    await expect(field).toHaveValue(draft);
    await expect(send).toBeDisabled();
    expect(sends).toBe(0);
    expect(await messages()).toMatchObject([{ text: approvalText }]);
    await desk.getByRole("button", { name: "跨设备待处理" }).click();
    await expect(client.page.getByRole("region", { name: "跨设备待处理" })).toContainText("暂无待处理事项", { timeout: 16000 });
  } finally {
    await client?.close(); await host.close();
  }
});

test("desktop keeps the local editor and remote drafts separate, handles approvals on the correct computer and never auto-sends after reconnect", async () => {
  test.setTimeout(175000);
  const host = await launchStudio({ mockScript: deviceApprovalScript });
  let other: Studio | undefined;
  try {
    const client = other = await launchStudio({ mockScript: deviceApprovalScript });
    const pc = client.page;
    await useWorkbenchSkin(pc, "dark");
    const desk = deskOf(client);
    const work = async (s: Studio, name: string) => s.api<Workspace>("POST","/api/workspaces",{path:s.workspace(name)});
    const demo = await work(host,"PhoneDemo"), design = await work(host,"PhoneDesign"), qa = await work(host,"PhoneQA");
    const topic = await host.api<{id:string}>("POST","/api/topics",{title:"手机协作验收"});
    const local = await work(client,"LocalProject");
    const task = async (s:Studio, ws:Workspace, title:string, text:string, column?:string) =>
      s.api<{task:{id:string};session?:{id:string}}>("POST","/api/tasks", {title, workspaceId:ws.id, column, topicId:ws===demo?topic.id:undefined,
        ...(text ? {firstSession:{profileId:"codex-mock",text}} : {})});
    await task(client,local,"笔记本上的验收记录","整理我自己的验收记录");
    await desktopApproval(client, local, "本机权限核验");
    await pc.getByTestId("task-card").filter({hasText:"笔记本上的验收记录"}).click();
    await pc.getByLabel("输入消息").fill("B 本机未发送的文稿");
    await task(host,design,"整理浅色主题反馈","","todo");
    await task(host,qa,"补齐跨设备验收清单","","todo");
    await task(host,design,"更新下载进度提示","","doing");
    await task(host,demo,"完成设备配对","","done");
    await task(host,qa,"整理测试说明","","done");
    await host.api("POST","/api/bots",{name:"验收助手",profileId:"codex-mock",purpose:"核对任务和设备配对",memory:"",workspaceId:demo.id,enabled:true});
    const { change, peer } = await pairDesktop(host, client);
    // Remote drafts and approvals belong to tasks created by this peer. Desktop execution consent stays on its own computer.
    const remote = await createDeviceTask(client, peer.id, demo.id, "验证手机与电脑的连接", "检查会话和项目权限。", topic.id);
    expect(remote.sessionId).toBeTruthy();
    await createDeviceTask(client, peer.id, qa.id, "核对发布包的文件清单", approvalText);
    const manager = await openPairedBoard(client);
    await expect(desk.locator(".pc-card")).toHaveCount(7);
    await expect(desk.locator(".pc-column")).toHaveCount(4);
    await expect(desk.locator(".pc-card").filter({hasText:"核对发布包的文件清单"})).toContainText("待审批",{timeout:30000});
    await expect(pc.locator(".toaster")).toHaveCount(0,{timeout:12000});
    await screenshot(client.app,"studio","desktop-board",pc);
    await pc.getByRole("button",{name:/切换电脑，当前为/}).click();
    await screenshot(client.app,"studio","desktop-menu",pc);
    await pc.keyboard.press("Escape");
    await desk.getByRole("button",{name:"跨设备待处理"}).click();
    const reminders = pc.getByRole("region",{name:"跨设备待处理"});
    const localRow = reminders.locator(".pc-reminder").filter({hasText:"本机权限核验"});
    const remoteRow = reminders.locator(".pc-reminder").filter({hasText:"核对发布包的文件清单"});
    await expect(localRow).toContainText("本机",{timeout:25000});
    await expect(remoteRow).toContainText("工作电脑 A");
    await screenshot(client.app,"studio","desktop-inbox",pc);
    await remoteRow.click();
    const allow=desk.getByRole("button",{name:"允许在 工作电脑 A 执行"});
    await expect(allow).toBeVisible({timeout:18000});
    await screenshot(client.app,"studio","desktop-approval",pc);
    const confirm=pc.waitForEvent("dialog").then(async dialog => {
      const message=dialog.message();await dialog.accept();return message;
    });
    await allow.click();
    expect(await confirm).toContain("工作电脑 A");
    await expect(desk.locator('article[data-kind="approval"]')).toContainText("已允许",{timeout:20000});
    await desk.locator(".pc-nav").getByText("全部任务",{exact:true}).click();
    await expect(pc.locator("html")).toHaveAttribute("data-theme","dark");
    await screenshot(client.app,"studio","desktop-board-dark",pc);
    await desk.locator(".pc-nav").getByText("PhoneDemo",{exact:true}).click();
    await expect(desk.locator(".pc-card")).toHaveCount(2);
    await desk.locator(".pc-card").filter({hasText:"验证手机与电脑的连接"}).locator("button").first().click();
    const field=desk.getByLabel("消息",{exact:true}), send=desk.getByLabel("发送",{exact:true});
    await expect(desk.locator(".rw-bubble")).toContainText("检查会话和项目权限。");
    await field.fill("A 的未发草稿");
    await switchTo(client,"本机");
    await expect(pc.getByLabel("输入消息")).toHaveText("B 本机未发送的文稿");
    await switchTo(client,"工作电脑 A");
    await expect(field).toHaveValue("A 的未发草稿");
    await checkLayout(client,960,740);
    await screenshot(client.app,"studio","desktop-chat-dark",pc);
    await change({op:"disable"});
    await expect(desk.locator(".pc-offline")).toContainText("草稿不会自动发送",{timeout:18000});
    await expect(pc.locator(".pc-new")).toBeDisabled();
    await expect(send).toBeDisabled();
    await expect(field).toHaveValue("A 的未发草稿");
    await field.fill("重新连接后只发送一次");
    await field.press("Enter");
    await expect(field).toHaveValue("重新连接后只发送一次");
    await expect(desk.locator(".rw-bubble")).toContainText("检查会话和项目权限。");
    await screenshot(client.app,"studio","desktop-offline",pc);
    const next = (await change({op:"enable",address:"127.0.0.1"})).address!;
    if(next!==peer.address){
      await desk.getByRole("button",{name:"设备与授权"}).click();
      await manager.getByRole("button",{name:"管理",exact:true}).click();
      await manager.getByLabel("电脑地址",{exact:true}).fill(next);
      await manager.getByText("验证并保存").click();
      await expect(manager.getByRole("button",{name:"打开看板"})).toBeVisible({timeout:18000});
      await pc.getByRole("button",{name:"关闭设置"}).click();
    }
    await expect(send).toBeEnabled({timeout:18000});
    await expect(field).toHaveValue("重新连接后只发送一次");
    const count = async () => (await host.api<{type:string}[]>("GET","/api/sessions/"+remote.sessionId+"/items")).filter(i=>i.type==="user").length;
    expect(await count()).toBe(1);
    await send.click();
    await expect.poll(count,{timeout:20000}).toBe(2);
    await expect(field).toHaveValue("");
    await desk.getByRole("button",{name:"跨设备待处理"}).click();
    await localRow.click();
    await expect(desk).toHaveCount(0);
    await expect(pc.getByTestId("task-title")).toContainText("本机权限核验");
    await expect(pc.getByTestId("approval").first()).toHaveAttribute("data-state","pending");
    expect(await count()).toBe(2);
    await switchTo(client,"工作电脑 A");
    await expect(field).toHaveValue("");
    await pc.reload();
    await expect(pc.getByRole("button",{name:/切换电脑，当前为本机/})).toBeVisible();
    await expect(desk).toHaveCount(0);
    await switchTo(client,"工作电脑 A");
    await expect(desk.locator(".pc-board")).toBeVisible();
  } finally {
    await other?.close(); await host.close();
  }
});
