import { describe, expect, it, vi } from "vitest";
import type { GorillaProjectPermissions, Workspace } from "@amo-studio/protocol";
import { git } from "../repository/git.js";
import { findRepoAttachment, findRepoFiles, namedFile, suppliedPath } from "./chat-files.js";

vi.mock("../repository/git.js", () => ({ git: vi.fn() }));

const workspace: Workspace = { id: "w1", name: "可改项目", path: "mock", createdAt: "2026-12-12" };
const grant: GorillaProjectPermissions = { workspaceId: workspace.id, read: [], write: { "file-send": "allow" }, fileRoots: ["Docs"] };
const tree = (...paths: string[]) => paths.map((path) => `100644 blob ${"a".repeat(40)} 5\t${path}\0`).join("");

describe("Gorilla file replies", () => {
  it.each([
    "把 Docs/A.proto 传一份，可以吗？", "请问如何把 Docs/A.proto 发到群里？", "请不要把 Docs/A.proto 发到群里", "有人说「把 Docs/A.proto 发到群里」",
  ])("only checks operand provenance, never interprets the phrase: %s", (text) => {
    expect(suppliedPath("Docs/A.proto", [text])).toBe(true);
    expect(suppliedPath("A.proto", [text])).toBe(false);
    expect(suppliedPath("Docs/A.proto", [text.replace("A.proto", "A.proto.txt")])).toBe(false);
  });

  it("requires a complete scoped path or a unique filename, with no fallback for a different path", async () => {
    vi.mocked(git).mockResolvedValue(tree("Docs/A.proto", "Private/A.proto", "Docs/中文 说明.md"));
    for (const path of ["Docs/A.proto", "A.proto"]) {
      expect((await findRepoAttachment(workspace, grant, path))?.path).toBe("Docs/A.proto");
    }
    expect((await findRepoAttachment(workspace, grant, "Docs/中文 说明.md"))?.path).toBe("Docs/中文 说明.md");
    for (const name of ["Private/A.proto", "Docs/A.proto.txt", "SuperDocs/A.proto", "BA.proto", "../Docs/A.proto", "Docs/A.proto 和 B.proto", "其他项目的 Docs/A.proto"]) {
      expect(await findRepoAttachment(workspace, grant, name)).toBeUndefined();
    }
    expect(await findRepoFiles(workspace, grant, { terms: ["proto"] })).toEqual([]);
    const results = await findRepoFiles(workspace, { ...grant, read: ["file-search"] }, { terms: ["A.proto"] });
    expect(namedFile("A.proto", results)?.path).toBe("Docs/A.proto");
    expect(namedFile("Private/A.proto", results)).toBeUndefined();
    expect(namedFile("Docs/A.proto.txt", results)).toBeUndefined();
  });

  it("checks the entire tree even when search truncates the exact path or duplicate name", async () => {
    vi.mocked(git).mockResolvedValue(tree("Docs/A.proto", ...Array.from({ length: 30 }, (_, n) => `Docs/${n}/A.proto`)));
    expect(await findRepoAttachment(workspace, grant, "A.proto")).toBeUndefined();
    expect((await findRepoAttachment(workspace, grant, "Docs/29/A.proto"))?.path).toBe("Docs/29/A.proto");
  });
});
