import { describe, expect, it, vi } from "vitest";
import type { DeviceSession, RemoteAction } from "@amo-studio/protocol";
import { cardsFor, type Connection } from "./model.js";
import { access, aliasFor, boardColumn, desktopMemory, home, newSessionAllowed, reminders, scopedRunner, threadFor, visit } from "./desktopModel.js";

const session: DeviceSession = { id: "same", taskId: "task", title: "同名任务", name: "主会话", status: "idle", updatedAt: "2026-12-14T11:00:00Z", kind: "main" };
function computer(id: string): Connection {
  return { peer: {id, name: "同名", address: "127.0.0.1:12345", check: "12345678"},
    data: { name: "同名", project: "演示", model: "测试", rights: ["send","create"], scope: "grant-1", edition: 2, sessions:[session] } };
}
describe("Studio desktop device boundaries", () => {
  it("never routes a stale operation to another device, a disconnected computer or a new authorization", async () => {
    let selected: Connection | undefined = computer("A");
    const run = vi.fn(async () => computer("A").data!);
    const send = scopedRunner("A", "grant-1", () => selected, run);
    const action: RemoteAction = { op:"send", requestId:"request", sessionId:session.id, text:"只发到 A" };
    await expect(send("B",action)).rejects.toThrow("未发送");
    selected = undefined;
    await expect(send("A",action)).rejects.toThrow("未发送");
    selected = computer("B");
    await expect(send("A",action)).rejects.toThrow("未发送");
    selected = { ...computer("A"), offline:true };
    await expect(send("A",action)).rejects.toThrow("未发送");
    selected = computer("A");
    selected.data!.scope="grant-2";
    await expect(send("A",action)).rejects.toThrow("未发送");
    expect(run).not.toHaveBeenCalled();
    selected = computer("A");
    await send("A",action);
    expect(run).toHaveBeenCalledExactlyOnceWith("A",action);
    const late = send("A",action);
    selected = computer("B");
    await expect(late).rejects.toThrow("核对执行结果");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("does not accept history returned for a changed permission scope", async () => {
    const a=computer("A");
    const read=scopedRunner("A","grant-1",()=>a,async () => ({...a.data!,scope:"grant-2"}));
    await expect(read("A",{op:"history",sessionId:"same"})).rejects.toThrow("权限已变化");
  });

  it("separates drafts, aliases and histories even for identical task, session, machine and address values", async () => {
    const devices = [computer("A-id").peer,computer("B-id").peer];
    expect(aliasFor(devices[0]!,devices,{})).not.toBe(aliasFor(devices[1]!,devices,{}));
    expect(aliasFor(devices[0]!,devices,{"A-id":"工作电脑 A"})).toBe("工作电脑 A");
    const memory = desktopMemory();
    const a = memory.forPeer("A"), b = memory.forPeer("B");
    const one = "pc/A/draft/same", two = "pc/B/draft/same";
    await a.save(one,"A");
    await a.save("pc/A/history/same",["message"]);
    await b.save(two,"B");
    expect(await a.read(two)).toBeUndefined();
    expect(await b.read(one)).toBeUndefined();
    await b.save(one,"bad");
    expect(await a.read(one)).toBe("A");
    await memory.vault.clear("pc/A/");
    await a.save(one,"stale");
    const again = memory.forPeer("A");
    expect(await again.read(one)).toBeUndefined();
    expect(await again.read("pc/A/history/same")).toBeUndefined();
    await again.save(one,"new");
    expect(await again.read(one)).toBe("new");
    expect(await b.read(two)).toBe("B");
  });

  it("groups only the current peer on the board, deduplicates review, and routes a pending question to its own thread", () => {
    const a=computer("A"), b=computer("B");
    a.data!.sessions!.push({...session,id:"ask",waiting:"question"});
    a.data!.directory={personal:true,botsEnabled:true,bots:[{id:"bot",name:"助手",enabled:true,open:3,waiting:2,profileId:"p",workspaceId:"one",homeSessionId:"h",taskId:"t"}],groups:[],
      tasks:[{id:"task",column:"review",title:session.title,workspaceId:"one",updatedAt:session.updatedAt}]};
    b.data!.sessions=[{...session,waiting:"approval"}];
    const cards=cardsFor([a,b]);
    const first=cards.find(c=>c.key==="A/task")!;
    expect(threadFor(first)?.id).toBe("ask");
    expect(boardColumn(first)).toBe("review");
    expect(reminders(cards).map(t=>t.id).sort()).toEqual(["A/bot:bot/card","A/task/ask","B/task/same"]);
    expect(reminders(cards).find(t=>t.peer==="B")?.place).toEqual({card:"task",session:"same"});
    b.offline=true;
    expect(reminders(cards).some(t=>t.peer==="B")).toBe(false);
    expect(newSessionAllowed(first)).toBe(true);
    a.data!.rights=["details","files"];
    expect(access(a)).toBe("只读");
    expect(newSessionAllowed(first)).toBe(false);
  });

  it("keeps board searches and history independent and bounds the stack", () => {
    const project=visit(home,{folder:"project:1"});
    const searched=visit(project,{folder:"project:1",query:"测试"},true);
    const inside=visit(searched,{card:"one",session:"same"});
    expect(inside.places[inside.index-1]).toEqual({folder:"project:1",query:"测试"});
    const back=visit({...inside,index:inside.index-1},{card:"two"});
    expect(back.places.at(-1)).toEqual({card:"two"});
    expect(back.places).toHaveLength(3);
    expect(home.places).toEqual([{}]);
    let many=home;
    for(let i=0;i<100;i++)many=visit(many,{card:String(i)});
    expect(many.places).toHaveLength(50);
  });

  it("skips only the automatic check reminder and keeps manual review and native prompts visible", () => {
    const peer = computer("A");
    const task = { id: "task", column: "review" as const, title: session.title, workspaceId: "one", updatedAt: session.updatedAt };
    peer.data!.directory = { personal: true, botsEnabled: false, bots: [], groups: [], tasks: [task] };
    const notices = () => reminders(cardsFor([peer]));
    expect(notices()).toMatchObject([{ title: task.title, detail: expect.stringContaining("待审阅") }]);
    peer.data!.directory.tasks = [{ ...task, checkingDelivery: true }];
    expect(notices()).toEqual([]);
    expect(boardColumn(cardsFor([peer])[0]!)).toBe("review");
    peer.data!.sessions = [{ ...session, waiting: "approval" }];
    expect(notices()).toMatchObject([{ detail: expect.stringContaining("待审批") }]);
    peer.data!.sessions = [session];
    peer.data!.directory.tasks = [{ ...task, reviewId: "current" }];
    expect(notices()).toMatchObject([{ detail: expect.stringContaining("待审阅") }]);
  });
});
