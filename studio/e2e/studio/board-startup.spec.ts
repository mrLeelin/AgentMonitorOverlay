import { expect, test } from "@playwright/test";
import type { Session, SessionItem, StateSnapshot, Task, Topic, Workspace } from "@amo-studio/protocol";
import { launchStudio } from "../support/studio.js";

test("看板初始快照返回前创建普通任务和主控，事件补齐两张卡和已完成的首轮", async () => {
  const studio = await launchStudio();
  const { page } = studio;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    await expect(page.getByTestId("host-status")).toHaveText("Host 运行中");
    // Return the real pre-creation snapshot only after the Host has finished both turns.
    // The renderer must subscribe from that snapshot's cursor and replay the intervening events.
    let initial: StateSnapshot | undefined;
    await page.route("**/api/state", async route => {
      const response = await route.fetch();
      initial = await response.json();
      await gate;
      await route.fulfill({ response });
    }, { times: 1 });
    const cursors: number[] = [];
    page.on("websocket", socket => {
      const url = new URL(socket.url());
      if (url.pathname === "/api/events") cursors.push(Number(url.searchParams.get("since")));
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect.poll(() => initial?.tasks.length).toBe(0);
    const ws = await studio.api<Workspace>("POST", "/api/workspaces", { path: studio.workspace("board-startup") });
    const topic = await studio.api<Topic>("POST", "/api/topics", { title: "补发事件", workspaceIds: [ws.id] });
    const created = await Promise.all([false, true].map(lead => studio.api<{ task: Task; session: Session }>("POST", "/api/tasks", {
      title: lead ? "新主控" : "普通任务", workspaceId: ws.id,
      ...(lead ? { lead: true, leadMode: "local", leadWorktree: false, topicId: topic.id } : {}),
      firstSession: { profileId: "codex-mock", text: lead ? "检查主控" : "检查任务" },
    })));
    await expect.poll(() => Promise.all(created.map(async ({ session }) => {
      const items = await studio.api<SessionItem[]>("GET", `/api/sessions/${session.id}/items`);
      return items.flatMap(item => item.type === "turn" ? [item.state] : []);
    })), { timeout: 30_000 }).toEqual([["completed"], ["completed"]]);
    expect(cursors).toEqual([]);
    release();
    await expect(page.getByTestId("host-status")).toHaveText("Host 运行中");
    expect(cursors).toEqual([initial!.eventSeq]);
    for (const { task } of created) {
      const card = page.locator(`[data-testid="task-card"][data-task-id="${task.id}"]`);
      await expect(card).toHaveCount(1);
      await card.click();
      await expect(page.getByTestId("msg-agent")).toHaveCount(1);
      await expect(page.getByTestId("msg-agent")).toContainText(task.lead ? "检查主控" : "检查任务");
      await page.getByRole("button", { name: "返回看板" }).click();
    }
    expect(cursors).toHaveLength(1);
  } finally {
    release();
    await studio.close();
  }
});
