import { expect, test } from "@playwright/test";
import type { Annotation, Session, SessionItem, Task, Workspace } from "@amo-studio/protocol";
import { launchStudio } from "../support/studio.js";

// Exercise both directions with testkit's scripted ACP process. No account, real model or pre-existing store is used.
test("子会话先回报，再按批注回复，调用方每轮只收到一份回报", async () => {
  const studio = await launchStudio({ dsh: true });
  try {
    const workspace = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("annotation-reports") });
    const text = `[[mcp: session_start ${JSON.stringify({ text: "检查甲稿", title: "校对", model: "dsh-mock", report: true })}]]`;
    const { task, session: caller } = await studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
      workspaceId: workspace.id, title: "批注回报", firstSession: { profileId: "dsh-mock", text },
    });
    const items = (id: string) => studio.api<SessionItem[]>("GET", `/api/sessions/${id}/items`);
    const children = async () => (await studio.api<{ sessions: Session[] }>("GET", "/api/state")).sessions.filter(s => s.taskId === task.id && s.startedBy === caller.id);
    await expect.poll(children, { timeout: 30_000 }).toHaveLength(1);
    const child = (await children())[0]!;
    expect(child).toMatchObject({ profileId: "dsh-mock", reportTo: caller.id });
    const reports = async () => (await items(caller.id)).flatMap(i => i.type === "user" && i.delegationReport?.childSessionId === child.id ? [i] : []);
    const delivered = async () => (await reports()).filter(i => i.delivery === undefined && i.delegationReport?.outcome === "completed").length;
    await expect.poll(delivered, { timeout: 30_000 }).toBe(1);
    const reply = (await items(child.id)).find(i => i.type === "agent" && i.markdown.includes("甲稿"));
    if (reply?.type !== "agent") throw new Error("缺少子会话第一轮回复");
    const start = reply.markdown.indexOf("甲稿");
    const path = `/api/sessions/${child.id}`;
    const annotation = await studio.api<Annotation>("POST", path + "/annotations", { itemId: reply.id, quote: "甲稿", start, end: start + 2, note: "改为乙稿" });
    expect(annotation).toMatchObject({ n: 1, sentAt: null });
    await studio.api("POST", path + "/messages", { text: "按批注改", annotations: [annotation.id, annotation.id] });
    await expect.poll(delivered, { timeout: 30_000 }).toBe(2);
    const refs = (await items(child.id)).flatMap(i => i.type === "user" && i.text.includes("改为乙稿") ? [i.text] : []);
    expect(refs).toHaveLength(1);
    expect(refs[0]!.match(/【批注1】/g)).toHaveLength(1);
    expect(refs[0]).toContain("> 甲稿\n我的批注：改为乙稿");
    expect(await studio.api<Annotation[]>("GET", path + "/annotations")).toMatchObject([{ id: annotation.id, n: 1, sentAt: expect.any(String) }]);
    const result = await reports();
    expect(result.map(i => i.messagePurpose)).toEqual(["notification", "notification"]);
    expect(new Set(result.map(i => i.delegationReport!.turnId)).size).toBe(2);
    expect(result[1]!.text).toContain("改为乙稿");
  } finally {
    await studio.close();
  }
});
