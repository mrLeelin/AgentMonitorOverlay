import { describe, expect, it, vi } from "vitest";
import type { GorillaProjectPermissions, Workspace } from "@amo-studio/protocol";
import { git } from "../repository/git.js";
import { findRepoAttachment, findRepoFiles, namedFile, requestsFile } from "./chat-files.js";

vi.mock("../repository/git.js", () => ({ git: vi.fn() }));

const workspace: Workspace = { id: "w1", name: "可改项目", path: "mock", createdAt: "2026-12-12" };
const grant: GorillaProjectPermissions = { workspaceId: workspace.id, read: [], write: { "file-send": "allow" }, fileRoots: ["Docs"] };
const tree = (...paths: string[]) => paths.map((path) => `100644 blob ${"a".repeat(40)} 5\t${path}\0`).join("");

describe("Gorilla file replies", () => {
  it.each([
    "请问如何把 Docs/A.proto 发到群里？", "怎么把 Docs/A.proto 发到群里", "请不要把 Docs/A.proto 发到群里",
    "把 Docs/A.proto 发到群里可以吗", "把 Docs/A.proto 发到群里？", "如果需要，把 Docs/A.proto 发到群里",
    "有人说「把 Docs/A.proto 发到群里」", "请查一下 Docs/A.proto 文件", "把 Docs/A.proto 发到群里\n不要真的发",
  ])("keeps questions, negatives and examples out of attachment delivery: %s", async (text) => {
    expect(requestsFile(text)).toBe(false);
    expect(await findRepoAttachment(workspace, grant, text)).toBeUndefined();
  });

  it("requires a complete scoped path or a unique filename, with no fallback for a different path", async () => {
    vi.mocked(git).mockResolvedValue(tree("Docs/A.proto", "Private/A.proto", "Docs/中文 说明.md"));
    for (const question of ["把可改项目的 Docs/A.proto 发到群里", "请将 Docs\\A.proto 原文件发给我。", "请发送文件「A.proto」", "发送文件 Docs/A.proto 到群里"]) {
      expect(requestsFile(question)).toBe(true);
      expect((await findRepoAttachment(workspace, grant, question))?.path).toBe("Docs/A.proto");
    }
    expect((await findRepoAttachment(workspace, grant, "把「Docs/中文 说明.md」作为附件发给我"))?.path).toBe("Docs/中文 说明.md");
    for (const name of ["Private/A.proto", "Docs/A.proto.txt", "SuperDocs/A.proto", "BA.proto", "../Docs/A.proto", "Docs/A.proto 和 B.proto", "其他项目的 Docs/A.proto"]) {
      const question = `把 ${name} 发到群里`;
      expect(await findRepoAttachment(workspace, grant, question)).toBeUndefined();
    }
    const results = await findRepoFiles(workspace, grant, "请查 A.proto 文件");
    expect(namedFile("请查 A.proto 文件", results)?.path).toBe("Docs/A.proto");
    expect(namedFile("把 Private/A.proto 发到群里", results)).toBeUndefined();
    expect(namedFile("把 Docs/A.proto.txt 发到群里", results)).toBeUndefined();
  });

  it("checks the entire tree even when search truncates the exact path or duplicate name", async () => {
    vi.mocked(git).mockResolvedValue(tree("Docs/A.proto", ...Array.from({ length: 30 }, (_, n) => `Docs/${n}/A.proto`)));
    expect(await findRepoAttachment(workspace, grant, "把 A.proto 发到群里")).toBeUndefined();
    expect((await findRepoAttachment(workspace, grant, "把 Docs/29/A.proto 发到群里"))?.path).toBe("Docs/29/A.proto");
  });
});
