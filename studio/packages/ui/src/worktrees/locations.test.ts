import { describe, expect, it, vi } from "vitest";
import { physicalWorktreePath, readWorktreeLocations, worktreeKey } from "./locations.js";
import { call } from "../host/client.js";

vi.mock("../host/client.js", () => ({ call: vi.fn() }));

const name = "Game-amo-checkout-abcd1234-1234-4a00-8000-000000000000";
const entry = "E:\\Project\\" + name + "\\worktree";
const root = "R:/AMO/Worktrees/" + name + "/worktree";
const physical = root.replaceAll("/", "\\");

describe("执行工作树实际位置", () => {
  it("沿用 Git 返回的盘符和工程子目录，目录入口允许斜杠、大小写差异", () => {
    expect(physicalWorktreePath(entry, root)).toBe(physical);
    expect(physicalWorktreePath(entry + "\\Client", root.replace("R:", "V:"))).toBe(physical.replace("R:", "V:") + "\\Client");
    expect(worktreeKey(entry.toLowerCase().replaceAll("\\", "/") + "/")).toBe(worktreeKey(entry));
  });

  it("会话换树、项目不同、非工作树、越界路径或未重定向时保留原文", () => {
    for (const other of [undefined, root.replace("abcd", "efab"), root.replace("Game", "Other"), "R:/Other/worktree", entry, root + "/Child"]) {
      expect(physicalWorktreePath(entry, other)).toBeUndefined();
    }
    expect(physicalWorktreePath(entry + "\\..\\other", root)).toBeUndefined();
    expect(physicalWorktreePath("E:\\Project\\Game", root)).toBeUndefined();
  });

  it("按证据所属项目和会话核对，重复记录只查一次，查不到的路径不替换", async () => {
    const link = { url: "http://localhost", token: "" };
    const tree = { cwd: entry, sessionId: "s1", workspaceId: "child" };
    vi.mocked(call).mockResolvedValueOnce({ repo: true, root, branch: null, head: null, upstream: null, base: null, mergeBase: null }).mockRejectedValueOnce(new Error("已回收"));
    const paths = await readWorktreeLocations(link, "parent", [tree, tree, { cwd: entry.replace("Game", "Other"), sessionId: "s2" }, { cwd: "E:\\Project", sessionId: "s3" }]);
    expect(call).toHaveBeenCalledTimes(2);
    expect(call).toHaveBeenCalledWith(link, "GET /api/workspaces/:id/git/status", { id: "child" }, undefined, { worktree: "s1" });
    expect([...paths]).toEqual([[worktreeKey(entry), physical]]);
  });
});
