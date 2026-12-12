import { describe, expect, it } from "vitest";
import type { BotDeliveryStat, Task } from "@amo-studio/protocol";
import { heldTasks, holderRecordText, projectRecord } from "./holder.js";

const bot = { id: "b1", name: "小橙", profileId: "p1" };
const card = (x: Partial<Task>) => ({ id: "t", title: "卡", workspaceId: "w1", column: "doing", updatedAt: "2026-12-11T00:00:00.000Z", holderBot: bot, ...x }) as Task;
const stat = (x: Partial<BotDeliveryStat>): BotDeliveryStat => ({ workspaceId: "w1", accepted: 0, returned: 0, lastAt: "2026-12-11T00:00:00.000Z", ...x });

describe("Bot 持卡 step 6: held cards and delivery record", () => {
  it("lists the unfinished execution cards a Bot holds, newest first, leaving out done, archived, lead and remote cards", () => {
    const tasks = [
      card({ id: "old", updatedAt: "2026-12-10T00:00:00.000Z" }),
      card({ id: "new", column: "review", updatedAt: "2026-12-11T01:00:00.000Z" }),
      card({ id: "done", column: "done" }),
      card({ id: "archived", archivedAt: "2026-12-11T00:00:00.000Z" }),
      card({ id: "lead", lead: true } as Partial<Task>),
      card({ id: "remote", remote: {} } as Partial<Task>),
      card({ id: "other", holderBot: { ...bot, id: "b2" } }),
      card({ id: "none", holderBot: undefined }),
    ];
    expect(heldTasks("b1", tasks).map((t) => t.id)).toEqual(["new", "old"]);
  });

  it("sums a project's execution rows across models and routes, leaving lead terms and other projects out", () => {
    const rows = [stat({ accepted: 2, returned: 1, model: "a" }), stat({ accepted: 1, model: "b", routeKey: "ui" }), stat({ accepted: 5, lead: true }), stat({ workspaceId: "w2", returned: 4 })];
    expect(projectRecord(rows, "w1")).toEqual({ accepted: 3, returned: 1 });
    expect(holderRecordText(rows, "w1", 2)).toBe("这个工程验收 3 次、退回 1 次 · 手上 2 张没结束的卡");
    expect(holderRecordText(rows, "w3", 0)).toBe("这个工程还没有验收记录 · 手上 0 张没结束的卡");
  });
});
