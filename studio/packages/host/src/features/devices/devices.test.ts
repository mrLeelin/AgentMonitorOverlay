import { mkdtempSync,writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { removeTempDir } from "@amo-studio/testkit";
import { randomUUID } from "node:crypto";
import { expect, it, afterEach, vi } from "vitest";
import { Store } from "../../store/store.js";
import { HostService } from "../../service.js";
import { StaticCredentialReader } from "../../runtime/credentials.js";
import { CodexRuntime } from "../../host-runtimes.js";
import { FakeServers } from "../../runtime/codex/fake-servers.test-support.js";
import { exchange, privateIP } from "./transport.js";
import type { DeviceRight, ModelProfile, RemoteAction, TaskResult } from "@amo-studio/protocol";
import { RESULTS_KEY } from "../../store/task-results.js";
import { directory, scope } from "./catalog.js";
import { executeDesk } from "./desk.js";

const hosts: HostService[] = [];
const profiles: ModelProfile[] = [{ id: "test", label: "测试模型", model: "mock", provider: "mock", runtime: "codex" }];
function setup(channels = profiles) {
  const store = new Store(":memory:");
  const runtime = new CodexRuntime({ store, servers: new FakeServers(channels), profiles: channels });
  const service = new HostService(store, runtime, channels, { credentials: new StaticCredentialReader({}) });
  hosts.push(service);
  return service;
}
afterEach(async () => {
  for (const h of hosts.splice(0)) { await h.stopWorkflows(); h.store.close(); }
  vi.restoreAllMocks();
});

it("keeps the personal directory, Focus poll and workflow aligned during automatic delivery checks", async () => {
  const host = setup();
  const workspaceId = host.store.addWorkspace({ path: "test", name: "本机项目" }).id;
  const task = host.store.createTask({ title: "最终交付", workspaceId, lead: true, column: "review" });
  const rights: DeviceRight[] = ["reviewWork", "board", "details"];
  const access = scope(host, { mode: "personal", workspaceId, profileId: "test", rights });
  const readOnly = scope(host, { mode: "personal", workspaceId, profileId: "test", rights: ["details"] });
  const base = { name: "设备", project: "本机项目", model: "模拟", rights };
  const report: TaskResult = { id: "latest", taskId: task.id, sessionId: "lead", managerTaskId: null, state: "submitted",
    summary: "本版摘要", verification: "已验证", createdAt: task.createdAt, updatedAt: task.updatedAt };
  const remember = vi.fn();
  async function check(result: TaskResult, reviewable: boolean, checking = false) {
    host.store.setKv(RESULTS_KEY + task.id, JSON.stringify([{ ...report, id: "previous" }, result]));
    for (const focus of [true, false]) {
      const row = directory(host, access, [], focus).tasks.find(t => t.id === task.id);
      expect(row?.reviewId).toBe(reviewable ? result.id : undefined);
      expect(row?.checkingDelivery).toBe(checking ? true : undefined);
      const limited = directory(host, readOnly, [], focus).tasks.find(t => t.id === task.id);
      expect(limited?.checkingDelivery).toBe(checking ? true : undefined);
      expect(limited?.reviewId).toBeUndefined();
    }
    const detail = await executeDesk(host, access, base, { op: "desk", command: { type: "workflow", id: task.id } }, remember);
    expect(detail.workflow?.results.map(r => r.reviewable)).toEqual([reviewable, false]);
  }
  const autoFinish = { workspaceId, topicId: null };
  await check(report, true);
  await check({ ...report, autoFinish }, false, true);
  await expect(executeDesk(host, access, base, { op: "desk", requestId: randomUUID(),
    command: { type: "reviewDelivery", taskId: task.id, id: report.id, accept: true, text: "确认" } }, remember)).rejects.toThrow("交付已变化");
  expect(remember).not.toHaveBeenCalled();
  await check({ ...report, autoFinish: { ...autoFinish, issue: "请核对录屏" } }, true);
  await check({ ...report, autoFinish, state: "delivered" }, false);
  await check({ ...report, verification: "长".repeat(10001) }, false);
});

async function connect(rights: DeviceRight[], channels = profiles) {
  const server = setup(channels), client = setup();
  const { store, devices } = server;
  const project = store.addWorkspace({ path: "test", name: "项目" });
  expect(devices.state().address).toBeUndefined();
  await devices.configure({ op: "enable", address: "127.0.0.1" });
  const { address, invitation } = await devices.configure({ op: "invite" });
  const pair = { op: "pair", name: "客户机", code: invitation!.code, address, pin: invitation!.link.split("/")[4] };
  const [peer] = (await client.devices.configure(pair)).peers;
  await expect(client.devices.configure(pair)).rejects.toThrow("过期");
  const pending = devices.state().pending!;
  expect(peer!.check).toMatch(/^[A-F0-9]{8}$/);
  expect(pending).not.toHaveProperty("check");
  expect(JSON.stringify(devices.state())).not.toMatch(/digest|private|secret/i);
  const command = (action: RemoteAction) => client.devices.command({ id: peer!.id, action });
  await expect(command({ op: "list" })).rejects.toThrow("核对");
  const allow = { op: "allow", id: pending.id, grant: { workspaceId: project.id, profileId: "test", rights } };
  await expect(devices.configure({ ...allow, check: "incorrect" })).rejects.toThrow("校验码");
  await devices.configure({ ...allow, check: peer!.check });
  function seed(workspaceId = project.id) {
    const task = store.createTask({ title: "任务", workspaceId });
    return store.createSession({ taskId: task.id, topicId: null, parentId: null, kind: "main", runtime: "codex", profileId: "test", workspaceId, title: "会话", status: "idle", writer: "workbench", runtimeRef: null });
  }
  return { command, server, client, devices, seed, store, id: pending.id, address, peer:peer! };
}

it("stops both sides on plugin disable, keeps grants and requires a fresh local listener", async () => {
  const { server, client, devices, command, peer, id, seed } = await connect(["reading", "screen"]);
  const s = seed();
  await command({ op: "mobile", command: { type: "screen", start: true, ticket: randomUUID() } });
  await devices.configure({ op: "invite" });
  expect(devices.state().invitation).toBeDefined();
  expect(devices.reading({ session: s.id }).enabled).toBe(true);
  await server.internalPlugins.change("remote", { action: "disable" });
  expect(devices.state()).toMatchObject({ trusted: [{ id, rights: ["reading", "screen"] }], screenRequests: [] });
  expect(devices.state().address).toBeUndefined();
  expect(devices.state().invitation).toBeUndefined();
  expect(devices.reading({ session: s.id }).enabled).toBe(false);
  await expect(devices.configure({ op: "enable", address: "127.0.0.1" })).rejects.toThrow("停用");
  await expect(command({ op: "list" })).rejects.toThrow("连接");
  await server.internalPlugins.change("remote", { action: "enable" });
  expect(devices.state().address).toBeUndefined();
  const reopened = await devices.configure({ op: "enable", address: "127.0.0.1" });
  await client.devices.configure({ op: "relocate", id: peer.id, address: reopened.address });
  expect((await command({ op: "list" })).sessions).toHaveLength(1);
  await client.internalPlugins.change("remote", { action: "disable" });
  expect(client.devices.state().peers).toHaveLength(1);
  await expect(command({ op: "list" })).rejects.toThrow("停用");
  await client.internalPlugins.change("remote", { action: "enable" });
  expect((await command({ op: "list" })).sessions).toHaveLength(1);
});

it("sends only command discriminators and flags to the two remote workers", async () => {
  const { server, client, command, seed } = await connect(["send"]);
  const session = seed();
  const outbound = vi.spyOn(client.internalPlugins, "call");
  const inbound = vi.spyOn(server.internalPlugins, "call");
  vi.spyOn(server.sessions, "sendMessage").mockResolvedValue({ mode: "start" });
  await command({ op: "send", text: "只交给会话", sessionId: session.id, requestId: randomUUID() });
  for (const spy of [outbound, inbound]) {
    const entry = spy.mock.calls.find(([id, op]) => id === "remote" && op === "remote.command");
    expect(entry?.[2]()).toEqual({ kind: "session", op: "send", upload: false, watch: false });
  }
});

it("cancels a pending client watch when the plugin is disabled without blocking shutdown", async () => {
  const { command, client, server, seed } = await connect([]);
  const a = seed();
  const seq = server.publish({ type: "session.upserted", session: a }).seq;
  const list = { op: "list", edition: 2, directory: true, focus: true } as const;
  const view = await command(list);
  const seen = vi.spyOn(server.internalPlugins, "call");
  const waiting = expect(command({ ...list, watch: { since: seq, scope: view.scope! } })).rejects.toThrow();
  await vi.waitFor(() => expect(seen.mock.calls.some(([, op]) => op === "remote.command")).toBe(true));
  await client.internalPlugins.change("remote", { action: "disable" });
  await waiting;
});

it("searches earlier user and agent messages within the grant and transfers a reading position in both directions",async()=>{
  const {command,store,seed,devices}=await connect(["reading"]);
  const s=seed(),outside=seed(store.addWorkspace({path:"outside",name:"其他"}).id);
  for(const session of [s,outside])for(let i=0;i<38;i++)store.appendItem({sessionId:session.id,id:session.id+"-"+i,type:"agent",markdown:"完整消息 "+i,createdAt:s.createdAt,streaming:false});
  const first=await command({op:"mobile",command:{type:"search",query:"完整消息"}});
  expect(first.hits).toHaveLength(30);
  expect(first.hits?.every(r=>r.session===s.id)).toBe(true);
  const second=await command({op:"mobile",command:{type:"search",query:"完整消息",before:first.cursor}});
  expect(second.hits).toHaveLength(8);
  const item=second.hits![0]!.item;
  expect((await command({op:"mobile",command:{type:"context",session:s.id,item}})).messages?.some(m=>m.id===item)).toBe(true);
  await expect(command({op:"mobile",command:{type:"context",session:outside.id,item:outside.id+"-0"}})).rejects.toThrow();
  await command({op:"mobile",command:{type:"reading",session:s.id,item}});
  expect(devices.reading({session:s.id}).spot).toMatchObject({item,origin:"phone"});
  devices.reading({session:s.id,item:s.id+"-2"});
  expect((await command({op:"mobile",command:{type:"reading",session:s.id}})).spot).toMatchObject({item:s.id+"-2",origin:"desktop"});
});

it("requires a local window approval, consumes a single image and drops requests on grant changes",async()=>{
  const {command,devices,seed,id}=await connect(["screen"]);
  const s=seed(),ticket=randomUUID();
  const request={type:"screen",ticket} as const;
  expect((await command({op:"mobile",command:{...request,start:true}})).screenState).toBe("waiting");
  expect(devices.state().screenRequests).toEqual([{peer:id,ticket}]);
  const image="data:image/jpeg;base64,/9j/";
  await devices.configure({op:"shareWindow",ticket,id,image});
  expect((await command({op:"mobile",command:request})).image).toBe(image);
  expect((await command({op:"mobile",command:request})).image).toBeUndefined();
  await command({op:"mobile",command:{...request,start:true}});
  await devices.configure({op:"edit",id,grant:{workspaceId:s.workspaceId,profileId:"test",rights:[]}});
  expect(devices.state().screenRequests).toEqual([]);
  await expect(command({op:"mobile",command:request})).rejects.toThrow("未授权");
});

it("limits project browsing to an authorized workspace and ordinary text files",async()=>{
  const {command,seed,store,devices,id}=await connect(["source"]);
  const root=mkdtempSync(join(tmpdir(),"studio-source-"));
  try{
    const w=store.addWorkspace({name:"项目",path:root});
    const s=seed();
    const read=(path:string)=>command({op:"mobile",command:{type:"source",workspace:w.id,path}});
    writeFileSync(join(root,"visible.ts"),"const visible = true;");
    writeFileSync(join(root,".env"),"hidden");
    writeFileSync(join(root,"credentials.json"),"{}");
    await expect(read("visible.ts")).rejects.toThrow();
    await devices.configure({op:"edit",id,grant:{workspaceId:s.workspaceId,profileId:"test",extraWorkspaces:[w.id],rights:["source"]}});
    const tree=await command({op:"mobile",command:{type:"files",workspace:w.id,path:""}});
    expect(tree.entries).toEqual([{name:"visible.ts",directory:false}]);
    expect((await read("visible.ts")).content).toContain("const visible");
    for(const name of ["../visible.ts","credentials.json",".env","..\\visible.ts","C:/visible.ts"])await expect(read(name)).rejects.toThrow();
  }finally{removeTempDir(root);}
});

it("stages bounded attachment chunks before a single message, refusing skipped offsets and missing rights",async()=>{
  const {server,command,seed,devices,id}=await connect(["send","upload"]);
  const sessionId=seed().id,token=randomUUID();
  const send=vi.spyOn(server.sessions,"sendMessage").mockResolvedValue({mode:"start"});
  const part={type:"upload",name:"手机.png",mime:"image/png",token,offset:0,data:"iVBORw0K"} as const;
  await command({op:"mobile",command:part});
  await expect(command({op:"mobile",command:{...part,offset:12}})).rejects.toThrow("中断");
  await command({op:"mobile",command:{...part,data:"Ggo=",offset:8}});
  expect(send).not.toHaveBeenCalled();
  const action={op:"send",sessionId,upload:token,text:"查看截图",requestId:randomUUID()} as const;
  await command(action);
  const image=send.mock.calls[0]![2]![0]!;
  try{
    expect(server.attachments.get(image).size).toBe(8);
    await expect(command({...action,requestId:randomUUID()})).rejects.toThrow("失效");
    expect(send).toHaveBeenCalledTimes(1);
    await devices.configure({op:"edit",id,grant:{workspaceId:seed().workspaceId,profileId:"test",rights:["send"]}});
    await expect(command({op:"mobile",command:part})).rejects.toThrow("未授权");
  }finally{server.attachments.remove(image);}
});

it("shows the authorized canvas and adds a note linked to the selected card",async()=>{
  const {server,store,devices,id,seed,command}=await connect([]);
  const s=seed(),topic=store.createTopic({title:"画布",workspaceIds:[s.workspaceId]}).id;
  const read={type:"canvas",topic} as const;
  await expect(command({op:"mobile",command:read})).rejects.toThrow();
  await devices.configure({op:"edit",id,personalConfirmed:true,grant:{mode:"personal",workspaceId:s.workspaceId,profileId:"test",rights:["board"]}});
  server.canvases.mutateCanvas(topic,d=>({...d,nodes:[...d.nodes,{id:"test",kind:"note",text:"审阅目标",groupId:null,pos:{x:0,y:0}}]}));
  const r=await command({op:"mobile",command:{type:"comment",topic,node:"test",text:"我的批注",requestId:randomUUID()}});
  const rows=(await command({op:"mobile",command:read})).board!;
  expect(rows.find(n=>n.id==="test")?.links).toContain(r.entityId);
  expect(rows.find(n=>n.id===r.entityId)?.title).toContain("我的批注");
});

it("restricts private IPv4 and refuses wildcard binds, public URLs and expired invitations", async () => {
  expect(["0.0.0.0", "localhost", "10.0.0.1.evil", "10.0.999.0", "8.8.8.8", "127.0.0.1", "169.254.169.254"].some(privateIP)).toBe(false);
  expect(["192.168.1.2", "100.64.0.1", "172.31.4.1", "10.1.0.1"].every(privateIP)).toBe(true);
  const { devices } = setup();
  await expect(devices.configure({ op: "enable", address: "0.0.0.0" })).rejects.toThrow();
  await devices.configure({ op: "enable", address: "127.0.0.1" });
  await devices.configure({ op: "invite" });
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 121000);
  expect(devices.state().invitation).toBeUndefined();
});

it("uses real TLS, binds visibility to project and profile, filters items and revokes immediately", async () => {
  const { command, address, store, devices, seed, id } = await connect([]);
  await expect(exchange(address!, "0".repeat(64), {}, "a".repeat(64), true)).rejects.toThrow("证书");
  const s = seed();
  const other = seed(store.addWorkspace({ name: "其他", path: "private" }).id);
  const row = { sessionId: s.id, createdAt: s.createdAt };
  store.appendItem({ ...row, id: "secret", type: "reasoning", text: "internal", streaming: false });
  store.appendItem({ ...row, id: "reply", type: "agent", markdown: "你好", streaming: false });
  expect((await command({ op: "list" })).sessions?.map(x => x.id)).toEqual([s.id]);
  expect((await command({ op: "history", sessionId: s.id })).messages?.map(m => m.text)).toEqual(["你好"]);
  await expect(command({ op: "history", sessionId: other.id })).rejects.toThrow("未授权");
  await expect(command({ op: "send", sessionId: s.id, text: "hi", requestId: randomUUID() })).rejects.toThrow("未授权");
  await devices.configure({ op: "revoke", id });
  await expect(command({ op: "list" })).rejects.toThrow("撤销");
});

it("prevents duplicate writes and rejects cross-session approvals", async () => {
  const { command, server, store, seed } = await connect(["send", "approve"]);
  const send = vi.spyOn(server.sessions, "sendMessage").mockResolvedValue({ mode: "start" });
  const approve = vi.spyOn(server.sessions, "respondApproval").mockResolvedValue();
  const a = seed(), b = seed();
  const msg = { op: "send", sessionId: a.id, text: "继续", requestId: randomUUID() } as const;
  const receipt=()=>command({op:"receipt",checkId:msg.requestId});
  expect((await receipt()).confirmed).toBe(false);
  await command(msg);
  expect((await receipt()).confirmed).toBe(true);
  expect(JSON.stringify(server.devices.state())).not.toContain(msg.requestId);
  await expect(command(msg)).rejects.toThrow("已提交");
  expect(send).toHaveBeenCalledTimes(1);
  store.appendItem({ sessionId: a.id, id: "a", createdAt: a.createdAt, type: "approval", approvalId: "req", kind: "command", summary: "操作", state: "pending" });
  const pending=await command({op:"list",edition:2,directory:true,focus:true});
  expect(pending.focusSnapshot).toBe(true);
  expect(pending.sessions?.find(s=>s.id===a.id)?.requests).toEqual([{id:"a",type:"approval"}]);
  const op = { op: "approve", itemId: "a", decision: "accept", requestId: randomUUID() } as const;
  await expect(command({ ...op, sessionId: b.id })).rejects.toThrow("失效");
  expect((await command({op:"receipt",checkId:op.requestId})).confirmed).toBe(false);
  await command({ ...op, sessionId: a.id, requestId: randomUUID() });
  expect(approve).toHaveBeenCalledWith(a.id, "req", "accept");
  await expect(command({ op: "stop", sessionId: a.id, requestId: randomUUID() })).rejects.toThrow("未授权");
});

it("shows desktop-only execution in live history without removing pending requests or granting device replies", async () => {
  const { command, server, store, seed } = await connect(["approve", "send", "manage"]);
  const s = seed(), ordinary = seed();
  const approve = vi.spyOn(server.sessions, "respondApproval").mockResolvedValue();
  const base = { sessionId: s.id, createdAt: s.createdAt, state: "pending" } as const;
  store.appendItem({ ...base, type: "approval", id: "approval", approvalId: "command", kind: "command", summary: "检查" });
  store.appendItem({ ...base, type: "question", source: "codex-input", id: "question", questions: [{ id: "target", question: "选择项目", options: [] }] });
  const history = (sessionId = s.id) => command({ op: "history", sessionId, edition: 2 });
  const requests = async (focus: boolean) => (await command({ op: "list", directory: true, edition: 2, focus })).sessions!.find(v => v.id === s.id)!.requests!;
  expect((await history()).desktopExecutionOnly).toBeUndefined();
  expect((await requests(true)).find(q => q.id === "question")?.reply).toBe("target");
  store.updateSession(s.id, { options: { ...s.options, executionMode: "standard", permission: "workspace-write" } });
  const locked = await history();
  expect(locked.desktopExecutionOnly).toBe(true);
  expect(locked.outstanding?.map(q => q.id).sort()).toEqual(["approval", "question"]);
  expect((await history(ordinary.id)).desktopExecutionOnly).toBeUndefined();
  for (const focus of [false, true]) {
    const rows = await requests(focus);
    expect(rows.find(q => q.id === "question")).toEqual({ id: "question", type: "question" });
    expect(rows.find(q => q.id === "approval")).toBeDefined();
  }
  const attempt = () => command({ op: "approve", sessionId: s.id, itemId: "approval", decision: "accept", requestId: randomUUID() });
  await expect(attempt()).rejects.toThrow("电脑端的执行授权");
  expect(approve).not.toHaveBeenCalled();
  store.updateSession(s.id, { options: s.options });
  expect((await history()).desktopExecutionOnly).toBeUndefined();
  await attempt();
  expect(approve).toHaveBeenCalledWith(s.id, "command", "accept");
});

it("keeps independent request IDs, prioritizing a notification outside the normal history window",async()=>{
  const {command,store,seed}=await connect(["approve"]);
  const s=seed(),other=seed();
  for(let i=0;i<10;i++)store.appendItem({sessionId:s.id,id:"approve-"+i,type:"approval",approvalId:"req-"+i,createdAt:s.createdAt,kind:"command",summary:"确认",state:"pending"});
  for(let i=0;i<70;i++)store.appendItem({sessionId:s.id,id:"reply-"+i,type:"agent",markdown:String(i),createdAt:s.createdAt,streaming:false});
  for(const focus of [false,true]){
    const data=await command({op:"list",edition:2,directory:true,focus});
    expect(data.sessions?.find(row=>row.id===s.id)?.requests).toHaveLength(10);
  }
  const history={op:"history",sessionId:s.id,edition:2,focusItem:"approve-9"} as const;
  const page=await command(history);
  expect(page.messages?.some(m=>m.id===history.focusItem)).toBe(false);
  expect(page.outstanding?.[0]?.id).toBe(history.focusItem);
  expect((await command({...history,sessionId:other.id})).outstanding).toEqual([]);
});

it("does not report a failed send as received, or run it twice",async()=>{
  const {command,server,seed}=await connect(["send"]);
  const send=vi.spyOn(server.sessions,"sendMessage").mockRejectedValue(new Error("failed"));
  const action={op:"send",sessionId:seed().id,text:"继续",requestId:randomUUID()} as const;
  await expect(command(action)).rejects.toThrow();
  expect((await command({op:"receipt",checkId:action.requestId})).confirmed).toBe(false);
  await expect(command(action)).rejects.toThrow("已提交");
  expect(send).toHaveBeenCalledTimes(1);
});

it("wakes a waiting phone, replays authorized missed events and handles a pruned cursor",async()=>{
  const {command,server,store,seed}=await connect(["send"]);
  const a=seed(),hidden=seed(store.addWorkspace({path:"private",name:"other"}).id);
  const initial=server.publish({type:"session.upserted",session:a});
  const list={op:"list",edition:2,directory:true,focus:true} as const;
  const view=await command(list);
  const watch={...list,watch:{since:initial.seq,scope:view.scope!}};
  const waiting=command(watch);
  await new Promise(r=>setTimeout(r,100));
  const event=server.publish({type:"session.upserted",session:{...a,status:"error",endedAt:"2026-12-01T02:00:00Z"}});
  expect((await waiting).eventSeq).toBe(event.seq);
  server.publish({type:"session.upserted",session:{...hidden,status:"error",endedAt:"2026-12-01T02:00:00Z"}});
  const replay=await command(watch);
  expect(replay.missed).toEqual([expect.objectContaining({session:a.id,label:"运行出错"})]);
  expect((await command({...list,watch:{...watch.watch,scope:"old"}})).missed).toBeUndefined();
  store.pruneEvents(1);
  expect((await command(watch)).gap).toBe(true);
});

it("checks the pinned certificate at a new address before saving, without changing credentials", async () => {
  const {client,peer,command,devices}=await connect([]);
  const stranger = setup();
  const untrusted = await stranger.devices.configure({op:"enable",address:"127.0.0.1"});
  await expect(client.devices.configure({op:"relocate",id:peer.id,address:untrusted.address})).rejects.toThrow("证书");
  expect(client.devices.state().peers[0]!.address).toBe(peer.address);
  devices.stop();
  const moved=await devices.configure({op:"enable",address:"127.0.0.1"});
  await client.devices.configure({op:"relocate",id:peer.id,address:moved.address});
  expect(client.devices.state().peers[0]!.address).toBe(moved.address);
  expect((await command({op:"list"})).model).toBe("测试模型");
});

it("paginates long messages and rechecks the profile after it changes", async () => {
  const { command, store, seed } = await connect([]);
  const s = seed();
  for (let i=0;i<75;i++) store.appendItem({ sessionId: s.id, id: "item"+i, type: "agent", markdown: String(i), createdAt: s.createdAt, streaming: false });
  const first = await command({ op: "history", sessionId: s.id });
  expect(first.older).toBe(true);
  expect(first.messages?.length).toBe(60);
  const second = await command({ op: "history", sessionId: s.id, before: first.messages![0]!.seq });
  expect(second.older).toBe(false);
  expect(second.messages?.length).toBe(15);
  store.updateSession(s.id,{profileId:"private"});
  await expect(command({ op:"history",sessionId:s.id })).rejects.toThrow("未授权");
});

it("allows ordinary answers, isolates secret questions and requires the correct image owner", async () => {
  const { command, store, seed, server } = await connect(["send","files","stop"]);
  const session=seed(), other=seed();
  const base={ sessionId:session.id, createdAt:session.createdAt };
  const question={ ...base,type:"question",source:"codex-input",state:"pending" } as const;
  const prompt={id:"name",question:"怎么做？",options:[]};
  store.appendItem({...question,id:"q",questions:[prompt]});
  store.appendItem({...question,id:"secret",questions:[{...prompt,secret:true}]});
  const answer=vi.spyOn(server.sessions,"answerQuestion").mockResolvedValue();
  const replies=[{id:"name",selected:[],other:"继续"}];
  const list=await command({op:"list",edition:2,directory:true,focus:true});
  const prompts=list.sessions!.find(s=>s.id===session.id)!.requests!;
  expect(prompts.find(p=>p.id==="q")).toMatchObject({reply:"name",prompt:"怎么做？"});
  expect(prompts.find(p=>p.id==="secret")?.reply).toBeUndefined();
  const inline={op:"answer",sessionId:session.id,itemId:"q",answers:replies} as const;
  await expect(command({...inline,inlineScope:"0".repeat(64),requestId:randomUUID()})).rejects.toThrow("提问已变化");
  await command({...inline,inlineScope:list.scope,requestId:randomUUID()});
  expect(answer).toHaveBeenCalledWith(session.id,"q",{action:"answer",answers:replies});
  await expect(command({op:"answer",sessionId:session.id,itemId:"secret",answers:replies,requestId:randomUUID()})).rejects.toThrow("电脑");
  expect(answer).toHaveBeenCalledTimes(1);
  const file=server.attachments.save(Buffer.from("image sample"),{mime:"image/png"});
  try {
    store.appendItem({...base,id:"msg",type:"user",text:"图",images:[{id:file.id,path:file.path}]});
    expect((await command({op:"image",sessionId:session.id,itemId:"msg",index:0})).image).toBe("data:image/png;base64,"+Buffer.from("image sample").toString("base64"));
    await expect(command({op:"image",sessionId:other.id,itemId:"msg",index:0})).rejects.toThrow("图片");
  } finally { server.attachments.remove(file.id); }
  const stop=vi.spyOn(server.sessions,"interrupt").mockResolvedValue();
  await command({op:"stop",sessionId:session.id,requestId:randomUUID()});
  expect(stop).toHaveBeenCalledWith(session.id);
});

it("does not extend older grants and immediately applies narrower or broader scopes without a new pairing", async () => {
  const {command,devices,id,store,seed}=await connect(["send"]);
  const s=seed();
  const other=seed(store.addWorkspace({name:"第二个项目",path:"other"}).id);
  const child=store.createSession({taskId:s.taskId,workspaceId:s.workspaceId,profileId:s.profileId,kind:"sub",runtime:"codex",topicId:null,parentId:s.id,title:"子代理",status:"idle",writer:"workbench",runtimeRef:null});
  const at={sessionId:s.id,createdAt:s.createdAt};
  store.appendItem({...at,id:"op",type:"tool",summary:"编辑",status:"completed",name:"edit",input:"api_key=mock-secret",detail:"输出",files:[{path:"plan.md",added:1,removed:0,change:"add",diff:"+第一步"}]});
  store.appendItem({...at,id:"private",type:"reasoning",streaming:false,text:"never transmit"});
  store.appendItem({...at,id:"step",type:"subagent",summary:"检查",childSessionId:child.id});
  const list=()=>command({op:"list",edition:2});
  const history=()=>command({op:"history",sessionId:s.id,edition:2});
  expect((await list()).sessions?.map(x=>x.id)).toEqual([s.id]);
  expect((await history()).messages).toEqual([]);
  const update=(rights:DeviceRight[],extraWorkspaces?:string[])=>devices.configure({op:"edit",id,grant:{profileId:s.profileId,workspaceId:s.workspaceId,rights,extraWorkspaces}});
  const oldScope=(await list()).scope;
  await update(["details","manage"],[other.workspaceId]);
  expect((await list()).scope).not.toBe(oldScope);
  expect((await list()).sessions?.map(x=>x.id).sort()).toEqual([s.id,child.id,other.id].sort());
  expect((await list()).sessions?.find(x=>x.id===child.id)).toMatchObject({readonly:true,parentId:s.id});
  expect((await command({op:"list"})).sessions?.some(x=>x.id===child.id)).toBe(false);
  const items=await history();
  expect(items.messages?.map(m=>m.type)).toEqual(["operation","subagent"]);
  expect(JSON.stringify(items)).not.toMatch(/never transmit|mock-secret/);
  expect(items.messages?.[0]?.operation?.files?.[0]?.diff).toBe("+第一步");
  await expect(command({op:"send",text:"hi",sessionId:child.id,requestId:randomUUID()})).rejects.toThrow("查看");
  await update([]);
  await expect(command({op:"history",sessionId:other.id,edition:2})).rejects.toThrow("未授权");
  expect((await history()).messages).toEqual([]);
});

it("restricts models and topics, orders incremental pages and refuses mixed-profile archives", async () => {
  const {command,server,store,seed}=await connect(["details","create","manage"]);
  const s=seed();
  const topic=store.createTopic({title:"私有专题",workspaceIds:["hidden",s.workspaceId]});
  await expect(command({op:"create",profileId:"unknown",text:"test",requestId:randomUUID()})).rejects.toThrow("未授权");
  await expect(command({op:"create",topicId:topic.id,text:"test",requestId:randomUUID()})).rejects.toThrow("未授权");
  const add=vi.spyOn(server.tasks,"addSession").mockResolvedValue(s);
  await command({op:"start",taskId:s.taskId!,profileId:s.profileId,text:"更多",requestId:randomUUID()});
  expect(add).toHaveBeenCalledWith(s.taskId,{profileId:s.profileId,text:"更多"},expect.any(Function));
  for(let i=0;i<67;i++) store.appendItem({id:"u"+i,type:"user",sessionId:s.id,text:String(i),createdAt:s.createdAt});
  const first=await command({op:"history",edition:2,after:0,sessionId:s.id});
  const next=await command({op:"history",edition:2,after:first.cursor,sessionId:s.id});
  expect(first.more).toBe(true);expect(next.more).toBe(false);
  expect([...first.messages!,...next.messages!].map(x=>x.text)).toEqual(Array.from({length:67},(_,i)=>String(i)));
  const rename=vi.spyOn(server.sessions,"renameSession").mockResolvedValue(s);
  await command({op:"rename",title:"新名称",sessionId:s.id,requestId:randomUUID()});
  expect(rename).toHaveBeenCalledWith(s.id,"新名称");
  store.createSession({taskId:s.taskId,workspaceId:s.workspaceId,profileId:"secret",kind:"fork",runtime:"codex",topicId:null,parentId:s.id,title:"不可见",status:"idle",writer:"workbench",runtimeRef:null});
  await expect(command({op:"archive",sessionId:s.id,archived:true,requestId:randomUUID()})).rejects.toThrow("未授权");
});

it("keeps a pending question accessible when tool messages fill the recent page",async()=>{
  const {command,store,seed}=await connect(["send"]);
  const session=seed(), base={sessionId:session.id,createdAt:session.createdAt};
  store.appendItem({...base,id:"wait",type:"question",state:"pending",source:"codex-async",questions:[{id:"test",question:"选择哪个？",options:[]}]});
  for(let i=0;i<80;i++)store.appendItem({...base,id:"entry"+i,type:"agent",markdown:"progress",streaming:false});
  const latest=await command({op:"history",sessionId:session.id,edition:2});
  expect(latest.messages?.some(m=>m.id==="wait")).toBe(false);
  expect(latest.outstanding?.[0]?.id).toBe("wait");
  expect((await command({op:"list",edition:2})).sessions?.[0]?.waiting).toBe("question");
});

it("only transfers linked project files with the new permission and verifies changed chunks", async () => {
  const root=mkdtempSync(join(tmpdir(),"studio-dialog-"));
  try {
    const {command,devices,id,store,seed}=await connect(["files"]);
    const s=seed();
    store.setWorkspacePath(s.workspaceId,root);
    const path=join(root,"report.md");
    writeFileSync(path,"A".repeat(700000));
    const row={sessionId:s.id,createdAt:s.createdAt,id:"doc",type:"agent",streaming:false,markdown:"[报告](report.md) [越界](../wrong.txt) [隐私](.git/config.md) [密钥](auth.json)"} as const;
    store.appendItem(row);
    const get=(offset:number,sha256?:string)=>command({op:"document",sessionId:s.id,itemId:row.id,index:0,offset,sha256});
    await expect(get(0)).rejects.toThrow("未授权");
    await devices.configure({op:"edit",id,grant:{profileId:s.profileId,workspaceId:s.workspaceId,rights:["documents"]}});
    const item=(await command({op:"history",edition:2,sessionId:s.id})).messages![0]!;
    expect(item.documents).toEqual([{index:0,label:"报告",name:"report.md"}]);
    const first=(await get(0)).chunk!;
    const size=Buffer.from(first.content,"base64").length;
    const tail=(await get(size,first.sha256)).chunk!;
    expect(size+Buffer.from(tail.content,"base64").length).toBe(first.size);
    writeFileSync(path,"B".repeat(700000));
    await expect(get(size,first.sha256)).rejects.toThrow("更改");
    await expect(command({op:"document",sessionId:s.id,itemId:row.id,index:1,offset:0})).rejects.toThrow("文件");
  } finally {removeTempDir(root);}
});

it("requires PC confirmation, dynamically includes new and empty projects, taskless topics and bot chats, then narrows",async()=>{
  const {devices,id,server,store,seed,command}=await connect([]);
  const base=seed();
  const grant={mode:"personal",workspaceId:base.workspaceId,profileId:"test",rights:[]};
  const edit={op:"edit",id,grant};
  const list=()=>command({op:"list",edition:2,directory:true});
  await expect(devices.configure(edit)).rejects.toThrow("确认");
  await expect(devices.configure({...edit,grant:{...grant,mode:"selected",rights:["dispatch"]}})).rejects.toThrow("我的设备");
  const old=await list();
  const focus=await command({op:"list",edition:2,directory:true,focus:true});
  expect(focus.sessions?.map(s=>s.id)).toEqual(old.sessions?.map(s=>s.id));
  expect(focus.catalog).toBeUndefined();
  expect(focus.sessions?.some(s=>s.snippet||s.tuning)).toBe(false);
  expect(old.directory?.personal).toBe(false);
  await devices.configure({...edit,personalConfirmed:true});
  const p=store.addWorkspace({name:"项目",path:"also-project"});
  const empty=store.addWorkspace({name:"暂无任务",path:"empty"});
  const t=store.createTopic({title:"跨项目",workspaceIds:[p.id,base.workspaceId]});
  const zero=store.createTopic({title:"空专题"});
  const card=store.createTask({workspaceId:p.id,topicId:t.id,title:"还没启动"});
  const topicSession=store.createSession({taskId:null,topicId:t.id,parentId:null,kind:"main",runtime:"codex",profileId:"test",workspaceId:p.id,title:"专题聊天",status:"idle",writer:"workbench",runtimeRef:null});
  store.appendItem({id:"th",text:"独立会话",type:"user",sessionId:topicSession.id,createdAt:topicSession.createdAt});
  const b=server.bots.save({name:"验收助手",avatar:"mascot:A1",purpose:"只读",profileId:"test",memory:"从不发给手机",workspaceId:p.id,enabled:true});
  const personal=await list();
  expect(personal.scope).not.toBe(old.scope);
  expect(personal.catalog?.projects.map(w=>w.id)).toEqual(expect.arrayContaining([base.workspaceId,p.id,empty.id]));
  expect(personal.catalog?.topics.map(x=>x.id)).toEqual(expect.arrayContaining([t.id,zero.id]));
  expect(personal.directory?.tasks.some(x=>x.id===card.id)).toBe(true);
  expect(personal.directory?.bots.map(x=>x.id)).toContain(b.id);
  expect(personal.directory?.bots.find(x=>x.id===b.id)?.avatar).toBe("mascot:A1");
  expect(personal.sessions?.find(x=>x.id===topicSession.id)?.topicId).toEqual(t.id);
  expect((await command({op:"history",sessionId:topicSession.id,edition:2})).messages?.[0]?.text).toBe("独立会话");
  const details=await command({op:"desk",command:{type:"bot",id:b.id}});
  expect(details.bot?.config).toBeUndefined();
  expect(details.bot?.avatar).toBe("mascot:A1");
  expect(JSON.stringify([personal,details])).not.toContain("从不发给手机");
  await expect(command({op:"desk",command:{type:"pauseBot",id:b.id,enabled:false},requestId:randomUUID()})).rejects.toThrow("未授权");
  await devices.configure({op:"edit",id,grant:{workspaceId:base.workspaceId,profileId:"test",rights:[]}});
  const narrowed=await list();
  expect(narrowed.directory?.personal).toBe(false);
  expect(narrowed.catalog?.projects.map(w=>w.id)).toEqual([base.workspaceId]);
  expect(narrowed.directory?.bots).toEqual([]);
  expect(narrowed.catalog?.topics).toEqual([]);
  await expect(command({op:"history",sessionId:topicSession.id,edition:2})).rejects.toThrow("未授权");
  await expect(command({op:"desk",command:{type:"bot",id:b.id}})).rejects.toThrow("我的设备");
});

it("retains the desktop grant on a device rename and starts the new channel read-only", async () => {
  const { server, seed, devices, command, id } = await connect([], [...profiles, { ...profiles[0]!, id: "second", label: "另一渠道" }]);
  const workspaceId = seed().workspaceId;
  await devices.configure({ op: "edit", id, personalConfirmed: true, grant: {
    mode: "personal", workspaceId, profileId: "test", rights: ["configureBots"],
  } });
  const config = { name: "本机助手", purpose: "只核对记录", workspaceId, profileId: "test" };
  const bot = server.bots.save({ ...config, memory: "", enabled: true, executionMode: "standard" });
  expect(bot.permission).toBe("workspace-write");
  const edit = async (name: string, profileId: string) => {
    const detail = await command({ op: "desk", command: { type: "bot", id: bot.id } });
    await command({ op: "desk", requestId: randomUUID(), command: {
      type: "saveBot", id: bot.id, revision: detail.bot!.revision, config: { ...config, name, profileId },
    } });
    return server.bots.bot(bot.id);
  };
  expect(await edit("整理助手", "test")).toMatchObject({ name: "整理助手", permission: "workspace-write", executionMode: "standard" });
  expect(await edit("整理助手", "second")).toMatchObject({ profileId: "second", permission: "read-only", executionMode: "read-only" });
});

it("creates and edits bots through host rules, protects memory, manages real items, groups and personal tasks",async()=>{
  const {devices,id,server,store,seed,command}=await connect([]);
  const ws=seed().workspaceId;
  const grant={mode:"personal",workspaceId:ws,profileId:"test",rights:["organize","configureBots","send","create"]};
  const edit={op:"edit",id,personalConfirmed:true,grant};
  await devices.configure(edit);
  const call=(body:import("@amo-studio/protocol").DeskCommand)=>command({op:"desk",command:body,requestId:randomUUID()});
  const topic=(await call({type:"createTopic",title:"手机版",workspaceIds:[ws]})).entityId!;
  const task=(await call({type:"fileTask",title:"测试任务",topicId:topic,workspaceId:ws})).entityId!;
  await call({type:"editTask",id:task,title:"已改名",column:"review",topicId:topic,updatedAt:store.getTask(task)!.updatedAt});
  expect(store.getTask(task)).toMatchObject({title:"已改名",column:"review"});
  const config={name:"工作助手",profileId:"test",purpose:"验证",workspaceId:ws};
  const botId=(await call({type:"saveBot",config})).entityId!;
  expect(server.bots.bot(botId).permission).toBe("read-only");
  const detail=(await call({type:"bot",id:botId})).bot!;
  expect(detail.config?.purpose).toBe("验证");
  const rename={type:"saveBot",config:{...config,name:"改名后"},id:botId,revision:detail.revision} as const;
  await call(rename);
  await expect(call(rename)).rejects.toThrow("已经更改");
  expect(server.bots.bot(botId).name).toBe("改名后");
  const item=server.bots.items.add(botId,null,{title:"验证状态"});
  await call({type:"item",id:item.id,botId,op:"comment",text:"已核对",version:item.version});
  await expect(call({type:"item",id:item.id,botId,op:"done",version:item.version})).rejects.toThrow("已发生变化");
  await call({type:"item",id:item.id,botId,op:"done",version:item.version+1});
  expect((await call({type:"bot",id:botId})).bot?.items[0]).toMatchObject({status:"done",comments:[{text:"已核对"}]});
  const second=(await call({type:"saveBot",config:{...config,name:"二号"}})).entityId!;
  const group=(await call({type:"saveGroup",memberIds:[botId,second],name:"测试群"})).entityId!;
  expect((await call({type:"group",id:group})).posts).toEqual([]);
  await expect(call({type:"dispatch",workspaceId:ws,id:botId,text:"看看项目"})).rejects.toThrow("未授权");
  await call({type:"pauseBot",id:botId,enabled:false});
  await expect(call({type:"botChat",id:botId,text:"你好",newChat:true})).rejects.toThrow("暂停");
  await devices.configure({...edit,grant:{...grant,rights:[]}});
  await expect(call({type:"createTopic",title:"禁止",workspaceIds:[ws]})).rejects.toThrow("未授权");
  await expect(call({type:"saveBot",config:{...config,name:"不能改"}})).rejects.toThrow("未授权");
});

function channelOptions(){
  return {profileId:"test",source:"cli" as const,defaultPermission:"read-only",permissions:[],
    hiddenModels:[{id:"old",label:"隐藏的型号",efforts:["low"]}],
    models:[{id:"astra",label:"Astra",efforts:["low","medium","high","xhigh","max","ultra","persistent"],isDefault:true,defaultEffort:"medium"},
      {id:"simple",label:"无强度选项",efforts:[]}]};
}
it("exposes only authorized visible model choices and carries supported effort into task, session and topic",async()=>{
  const {server,command,seed,store,devices,id}=await connect(["create","manage"]);
  const session=seed(), topic=store.createTopic({title:"测试专题",workspaceIds:[session.workspaceId]});
  vi.spyOn(server.config,"choices").mockResolvedValue(channelOptions());
  const catalog=await command({op:"models",profileId:"test"});
  expect(catalog.choices?.models[0]?.efforts).toContain("persistent");
  expect(JSON.stringify(catalog)).not.toMatch(/隐藏的型号|defaultPermission|read-only/);
  await expect(command({op:"models",profileId:"wrong"})).rejects.toThrow("未授权");
  const create=vi.spyOn(server.tasks,"createTask").mockResolvedValue({task:store.getTask(session.taskId!)!,session});
  await command({op:"create",text:"task",profileId:"test",options:{model:"astra",effort:"ultra"},requestId:randomUUID()});
  expect(create).toHaveBeenCalledWith(expect.objectContaining({firstSession:{profileId:"test",text:"task",options:{model:"astra",effort:"ultra"}}}));
  const start=vi.spyOn(server.tasks,"addSession").mockResolvedValue(session);
  await command({op:"start",taskId:session.taskId!,text:"session",profileId:"test",options:{model:"astra",effort:"persistent"},requestId:randomUUID()});
  expect(start).toHaveBeenCalledWith(session.taskId,{profileId:"test",text:"session",options:{model:"astra",effort:"persistent"}},expect.any(Function));
  await devices.configure({op:"edit",id,grant:{mode:"personal",workspaceId:"",profileId:"",rights:["create","manage"]},personalConfirmed:true});
  const addTopic=vi.spyOn(server.topics,"addTopicSession").mockResolvedValue(session);
  await command({op:"desk",requestId:randomUUID(),command:{type:"topicChat",id:topic.id,workspaceId:session.workspaceId,profileId:"test",text:"topic",options:{model:"astra",effort:"max"}}});
  expect(addTopic).toHaveBeenCalledWith(topic.id,expect.objectContaining({options:{model:"astra",effort:"max"}}));
  await expect(command({op:"create",text:"task",options:{model:"old"},requestId:randomUUID()})).rejects.toThrow("已隐藏");
  await expect(command({op:"create",text:"task",options:{model:"simple",effort:"ultra"},requestId:randomUUID()})).rejects.toThrow("不支持");
  await expect(command({op:"create",text:"task",options:{model:"astra",permission:"all"} as never,requestId:randomUUID()})).rejects.toThrow();
  expect(create).toHaveBeenCalledTimes(1);
});
it("lets an idle session change effort without editing MCP or permissions, refusing stale channels and busy sessions",async()=>{
  const {server,command,seed,store}=await connect(["manage"]);
  const s=seed();
  vi.spyOn(server.config,"sessionChoices").mockResolvedValue(channelOptions());
  const update=vi.spyOn(server.sessions,"updateSessionOptions").mockResolvedValue(s);
  const edit={op:"setModel" as const,sessionId:s.id,previousProfileId:"test",profileId:"test",options:{model:"astra",effort:"high"},requestId:randomUUID()};
  await command(edit);
  expect(update).toHaveBeenCalledWith(s.id,{model:"astra",effort:"high",fast:null});
  await expect(command({...edit,previousProfileId:"stale",requestId:randomUUID()})).rejects.toThrow("渠道已变化");
  store.updateSession(s.id,{status:"running"});
  await expect(command({...edit,requestId:randomUUID()})).rejects.toThrow("本轮结束");
  expect(update).toHaveBeenCalledTimes(1);
});
it("cannot reauthorize a device by finishing a model lookup after revocation",async()=>{
  const {id,devices,server,command}=await connect(["create"]);
  let ready!:()=>void,finish!:(value:ReturnType<typeof channelOptions>)=>void;
  const started=new Promise<void>(r=>ready=r),result=new Promise<ReturnType<typeof channelOptions>>(r=>finish=r);
  vi.spyOn(server.config,"choices").mockImplementation(()=>{ready();return result;});
  const create=vi.spyOn(server.tasks,"createTask");
  const pending=command({op:"create",text:"task",options:{model:"astra",effort:"high"},requestId:randomUUID()});
  await started;
  await devices.configure({op:"revoke",id});
  finish(channelOptions());
  await expect(pending).rejects.toThrow("授权已变化");
  expect(create).not.toHaveBeenCalled();
  expect(devices.state().trusted).toEqual([]);
});

it("rejects a deferred write from the previous listener after disabling and re-enabling the plugin", async () => {
  const { server, client, peer, devices, command, seed } = await connect(["create"]);
  const session = seed();
  let finish!: (value: ReturnType<typeof channelOptions>) => void;
  const result = new Promise<ReturnType<typeof channelOptions>>(resolve => { finish = resolve; });
  const choices = vi.spyOn(server.config, "choices").mockReturnValue(result);
  const create = vi.spyOn(server.tasks, "createTask").mockResolvedValue({ task: server.store.getTask(session.taskId!)!, session });
  const action = { op: "create", text: "task", options: { model: "astra", effort: "high" }, requestId: randomUUID() } as const;
  const pending = expect(command(action)).rejects.toThrow(/连接/);
  await vi.waitFor(() => expect(choices).toHaveBeenCalled());
  await server.internalPlugins.change("remote", { action: "disable" });
  await pending;
  await server.internalPlugins.change("remote", { action: "enable" });
  const reopened = await devices.configure({ op: "enable", address: "127.0.0.1" });
  await client.devices.configure({ op: "relocate", id: peer.id, address: reopened.address });
  finish(channelOptions());
  // Finishing the stale lookup cannot reserve the request ID or open a task.
  expect((await command({ op: "receipt", checkId: action.requestId })).confirmed).toBe(false);
  expect(create).not.toHaveBeenCalled();
  await command(action);
  expect(create).toHaveBeenCalledTimes(1);
});
