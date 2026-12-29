import { describe, expect, it } from "vitest";
import { createBotFolder, folderOfBot, moveBotToFolder, removeBotFolder, sanitizeFolders, updateBotFolder } from "./botFolders.js";

describe("botFolders", () => {
  it("keeps each bot in at most one folder when creating or moving", () => {
    let folders = createBotFolder([], { id: "f1", name: "前端", color: "#6366f1", botIds: ["b1", "b2"] });
    folders = createBotFolder(folders, { id: "f2", name: "研发", color: "#0ea5e9", botIds: ["b2", "b3"] });

    expect(folders.find((f) => f.id === "f1")?.botIds).toEqual(["b1"]);
    expect(folders.find((f) => f.id === "f2")?.botIds).toEqual(["b2", "b3"]);
    expect(folderOfBot(folders, "b2")?.id).toBe("f2");

    folders = moveBotToFolder(folders, "b2", "f1");
    expect(folders.find((f) => f.id === "f1")?.botIds).toEqual(["b1", "b2"]);
    expect(folders.find((f) => f.id === "f2")?.botIds).toEqual(["b3"]);

    folders = moveBotToFolder(folders, "b2", null);
    expect(folderOfBot(folders, "b2")).toBeUndefined();
  });

  it("updates members and dissolves a folder without affecting other folders", () => {
    let folders = createBotFolder([], { id: "f1", name: "界面", botIds: ["b1"] });
    folders = createBotFolder(folders, { id: "f2", name: "测试", botIds: ["b2"] });

    folders = updateBotFolder(folders, "f1", { name: "界面与动效", botIds: ["b1", "b2"] });
    expect(folders[0]?.name).toBe("界面与动效");
    expect(folders[0]?.botIds).toEqual(["b1", "b2"]);
    expect(folders[1]?.botIds).toEqual([]);

    folders = removeBotFolder(folders, "f1");
    expect(folders.map((f) => f.id)).toEqual(["f2"]);
  });

  it("sanitizes corrupted or duplicated storage entries", () => {
    const cleaned = sanitizeFolders([
      { id: "f1", name: "  一组  ", color: "#6366f1", botIds: ["b1", "b1", 123, "b2"] },
      { id: "f1", name: "重复ID", botIds: ["b3"] },
      { id: "f2", name: "二组", botIds: ["b2", "b3"] },
      { id: "", name: "无效" },
    ]);
    expect(cleaned).toEqual([
      { id: "f1", name: "一组", color: "#6366f1", botIds: ["b1", "b2"] },
      { id: "f2", name: "二组", color: "#6366f1", botIds: ["b3"] },
    ]);
  });
});
