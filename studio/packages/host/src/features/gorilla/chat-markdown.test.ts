import { linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HostError } from "../../core/shared.js";
import { readMarkdown, validDocPath, writeMarkdown } from "./chat-markdown.js";

describe("Gorilla local Markdown", () => {
  let root: string;
  const roots = ["studio/plans"];
  const path = "studio/plans/设计 草稿.md";
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "amo-gorilla-doc-"));
    mkdirSync(join(root, roots[0]!), { recursive: true });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("creates a new file and rejects duplicate creation and stale updates", () => {
    expect(readMarkdown(root, roots, path)).toBeNull();
    const published = writeMarkdown(root, roots, path, null, "新建草稿");
    const draft = readMarkdown(root, roots, path)!;
    expect(draft.text).toBe("新建草稿");
    expect(published).toBe(draft.version);
    expect(() => writeMarkdown(root, roots, path, null, "重复创建")).toThrow(/版本/);
    writeFileSync(join(root, path), "\uFEFF本地改动");
    expect(() => writeMarkdown(root, roots, path, draft.version, "过期")).toThrow(/版本/);
    const edited = readMarkdown(root, roots, path)!;
    expect(edited.text).toBe("本地改动");
    const final = writeMarkdown(root, roots, path, edited.version, "定稿");
    expect(final).toBe(readMarkdown(root, roots, path)!.version);
    expect(readFileSync(join(root, path), "utf8")).toBe("\uFEFF定稿");
    expect(readdirSync(join(root, roots[0]!))).toEqual(["设计 草稿.md"]);
  });

  it("requires an existing, explicitly authorized directory and a normal Markdown filename", () => {
    expect(readMarkdown(root, [], path)).toBeNull();
    for (const file of ["studio/plans2/p.md", "studio/plans/missing/p.md", "studio/plans/p.ts", "studio/plans/x.md.txt"]) {
      expect(() => writeMarkdown(root, roots, file, null, "body")).toThrow(HostError);
    }
    for (const part of ["..", ".", "", ".git", "a.", "a ", "NUL.md", "com1", "LPT²", "a:b", "a\\b", "DOCUME~1", "a\0b", "AgEnTs.md", "AGENTS.override.md", "SKILL.md", "claude.local.md", "copilot-instructions.md"]) {
      const file = `studio/plans/${part}`;
      expect(validDocPath(file), file).toBe(false);
      expect(() => readMarkdown(root, roots, file)).toThrow(HostError);
    }
  });

  it("refuses junctions, including an authorized directory redirected after approval, and hard links", () => {
    const other = join(root, "other");
    mkdirSync(other);
    writeFileSync(join(other, "test.md"), "private");
    const redirect = "studio/plans/redirect";
    symlinkSync(other, join(root, redirect), "junction");
    expect(() => readMarkdown(root, roots, redirect + "/test.md")).toThrow(HostError);
    expect(() => writeMarkdown(root, [redirect], redirect + "/new.md", null, "body")).toThrow(HostError);
    linkSync(join(other, "test.md"), join(root, path));
    expect(() => readMarkdown(root, roots, path)).toThrow(HostError);
    expect(() => writeMarkdown(root, roots, path, null, "body")).toThrow(HostError);
    expect(readdirSync(other)).toEqual(["test.md"]);
    expect(readFileSync(join(other, "test.md"), "utf8")).toBe("private");
  });

  it("rejects binary, oversized and invalid UTF-8 documents", () => {
    for (const text of ["x".repeat(24_001), "a\0b", "\ud800", " "]) {
      expect(() => writeMarkdown(root, roots, path, null, text)).toThrow(HostError);
    }
    for (const bytes of [Buffer.from([0xff]), Buffer.from([0]), Buffer.alloc(24_001, 65), Buffer.alloc(80_000, 65)]) {
      writeFileSync(join(root, path), bytes);
      expect(() => readMarkdown(root, roots, path)).toThrow(HostError);
    }
  });
});
