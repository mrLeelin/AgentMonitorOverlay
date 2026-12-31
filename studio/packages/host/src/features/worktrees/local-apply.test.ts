import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir } from "@amo-studio/testkit";
import { afterEach, expect, it, vi } from "vitest";
import { git } from "../repository/git.js";
import { applyLocalDelivery, commitContainsDelivery, previewLocalApply } from "../checkout/local-apply.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) removeTempDir(root); });

const commit = (repo: string) => git(repo, ["-c", "user.name=AMO test", "-c", "user.email=amo@example.test", "-c", "commit.gpgsign=false", "commit", "-qm", "snapshot"]);
const write = (repo: string, file: string, text: string) => writeFileSync(join(repo, file), text);
const read = (repo: string, file: string) => readFileSync(join(repo, file), "utf8");
async function sample(sub = "") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "amo-local-apply-")));
  roots.push(root);
  const repo = join(root, "original"), tree = join(root, "tree"), project = join(repo, sub), cwd = join(tree, sub);
  mkdirSync(join(project, "view"), { recursive: true });
  await git(repo, ["init", "-qb", "main"]);
  await git(repo, ["config", "core.autocrlf", "false"]);
  write(project, "view/[中文].txt", "before");
  write(project, "keep", "keep");
  write(project, "remove", "remove");
  write(project, ".gitignore", "out/\n");
  await git(repo, ["add", "."]);
  await commit(repo);
  const baseCommit = (await git(repo, ["rev-parse", "HEAD"])).trim();
  await git(repo, ["worktree", "add", "--detach", tree, baseCommit]);
  return { repo, tree, root, project, cwd, baseCommit };
}

it("requires adopted paths in the successor commit and ignores unrelated local changes", async () => {
  const input = await sample("my app");
  const { project, cwd, baseCommit } = input;
  write(cwd, "created", "new");
  write(cwd, "view/[中文].txt", "edit");
  unlinkSync(join(cwd, "remove"));
  const { digest } = await previewLocalApply(input);
  await applyLocalDelivery({ ...input, digest }, () => {}, () => {});
  await git(project, ["add", "."]);
  expect(await commitContainsDelivery(input, digest, baseCommit)).toBe(false);
  await commit(project);
  write(project, "keep", "unrelated local change");
  const head = (await git(project, ["rev-parse", "HEAD"])).trim();
  expect(await commitContainsDelivery(input, digest, head)).toBe(true);
  write(cwd, "created", "another version");
  expect(await commitContainsDelivery(input, digest, head)).toBe(false);
}, 30_000);

it.each(["", "my app"])("applies only the final scoped delivery to the local project (%s) and preserves the index", async sub => {
  const input = await sample(sub);
  const { project, cwd } = input;
  write(cwd, "view/[中文].txt", "new");
  await git(cwd, ["add", "."]);
  await commit(cwd);
  write(cwd, "staged", "v1");
  await git(cwd, ["add", "staged"]);
  write(cwd, "staged", "v2");
  unlinkSync(join(cwd, "remove"));
  mkdirSync(join(cwd, "new"));
  writeFileSync(join(cwd, "new/image"), Buffer.from([0, 255, 2, 3]));
  mkdirSync(join(cwd, "out"));
  write(cwd, "out/build", "ignored");
  write(project, "keep", "user stage");
  await git(project, ["add", "keep"]);
  write(project, "keep", "user pending");
  const staged = await git(project, ["ls-files", "-s"]);
  const preview = await previewLocalApply(input);
  expect(preview.paths).toEqual(["new/image", "remove", "staged", "view/[中文].txt"]);
  const finish = vi.fn();
  await applyLocalDelivery({ ...input, digest: preview.digest }, () => {}, finish);
  expect(finish).toHaveBeenCalledOnce();
  expect(read(project, "keep")).toBe("user pending");
  expect(read(project, "view/[中文].txt")).toBe("new");
  expect(read(project, "staged")).toBe("v2");
  expect(readFileSync(join(project, "new/image"))).toEqual(Buffer.from([0, 255, 2, 3]));
  expect(existsSync(join(project, "remove"))).toBe(false);
  expect(existsSync(join(project, "out"))).toBe(false);
  expect((await git(project, ["rev-parse", "HEAD"])).trim()).toBe(input.baseCommit);
  expect(await git(project, ["ls-files", "-s"])).toBe(staged);
  await applyLocalDelivery({ ...input, ...preview }, () => {}, finish);
  expect(finish).toHaveBeenCalledTimes(2);
}, 60_000);

it("allows empty deliveries, rejects drift and never writes the rest of a conflicting candidate", async () => {
  const input = await sample();
  const { project, cwd } = input;
  const finalize = vi.fn();
  const empty = await previewLocalApply(input);
  expect(empty.paths).toEqual([]);
  await applyLocalDelivery({ ...input, ...empty }, () => {}, finalize);
  write(cwd, "aaa", "first");
  write(cwd, "keep", "edit");
  await expect(applyLocalDelivery({ ...input, ...empty }, () => {}, finalize)).rejects.toThrow("变化");
  const preview = await previewLocalApply(input);
  write(project, "keep", "user");
  await expect(applyLocalDelivery({ ...input, ...preview }, () => {}, finalize)).rejects.toThrow("重叠");
  expect(read(project, "keep")).toBe("user");
  await git(project, ["add", "keep"]);
  write(project, "keep", "keep");
  await expect(applyLocalDelivery({ ...input, ...preview }, () => {}, finalize)).rejects.toThrow("已有改动");
  await commit(project);
  await expect(applyLocalDelivery({ ...input, ...preview }, () => {}, finalize)).rejects.toThrow("已有改动");
  expect(existsSync(join(project, "aaa"))).toBe(false);
  expect(finalize).toHaveBeenCalledOnce();
}, 60_000);

it("rolls back updates, deletions and new files when final approval fails", async () => {
  const input = await sample();
  const { project, cwd } = input;
  write(cwd, "keep", "new");
  mkdirSync(join(cwd, "nested"));
  write(cwd, "nested/add", "add");
  unlinkSync(join(cwd, "remove"));
  const preview = await previewLocalApply(input);
  await expect(applyLocalDelivery({ ...input, ...preview }, () => {}, () => {
    expect(read(project, "keep")).toBe("new");
    expect(read(project, "nested/add")).toBe("add");
    expect(existsSync(join(project, "remove"))).toBe(false);
    throw new Error("approval cancelled");
  })).rejects.toThrow("approval cancelled");
  expect(read(project, "keep")).toBe("keep");
  expect(read(project, "remove")).toBe("remove");
  expect(existsSync(join(project, "nested"))).toBe(false);
  expect(await git(project, ["status", "--porcelain"])).toBe("");
}, 60_000);

it("refuses another repository and out-of-scope changes", async () => {
  const input = await sample("src");
  const { tree, project } = input;
  const other = await sample("src");
  await expect(previewLocalApply({ ...input, cwd: other.cwd })).rejects.toThrow();
  await expect(previewLocalApply({ ...input, cwd: project })).rejects.toThrow();
  write(tree, "outside", "outside");
  await expect(previewLocalApply(input)).rejects.toThrow("越界");
}, 60_000);

it("rejects a redirected target parent without touching the linked file", async context => {
  const input = await sample("src");
  const { project, cwd, root } = input;
  write(cwd, "view/[中文].txt", "changed");
  const preview = await previewLocalApply(input);
  const saved = join(root, "moved");
  renameSync(join(project, "view"), saved);
  try { symlinkSync(saved, join(project, "view"), process.platform === "win32" ? "junction" : "dir"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") return context.skip("此环境不允许创建测试目录联接");
    throw error;
  }
  await expect(applyLocalDelivery({ ...input, ...preview }, () => {})).rejects.toThrow("链接");
  expect(read(saved, "[中文].txt")).toBe("before");
}, 60_000);

it("does not overwrite an interrupted write or its recovery manifest", async () => {
  const input = await sample();
  const { project, cwd } = input;
  write(cwd, "keep", "new");
  const preview = await previewLocalApply(input);
  const recovery = join(project, ".git", ".amo-local-apply");
  mkdirSync(recovery);
  write(recovery, "files.json", "recover");
  renameSync(join(project, "keep"), join(recovery, "0.old"));
  const finalize = vi.fn();
  await expect(applyLocalDelivery({ ...input, ...preview }, () => {}, finalize)).rejects.toThrow("上次写回中断");
  expect(read(recovery, "files.json")).toBe("recover");
  expect(read(recovery, "0.old")).toBe("keep");
  expect(existsSync(join(project, "keep"))).toBe(false);
  expect(finalize).not.toHaveBeenCalled();
}, 60_000);

it("does not apply to a newly selected target branch, or install drift after preflight", async () => {
  const input = await sample();
  write(input.cwd, "keep", "new");
  const preview = await previewLocalApply(input);
  await git(input.project, ["switch", "-c", "other"]);
  await expect(applyLocalDelivery({ ...input, ...preview }, () => {})).rejects.toThrow("分支");
  expect(read(input.project, "keep")).toBe("keep");
  await git(input.project, ["switch", "main"]);
  const finalize = vi.fn();
  const guard = () => {
    if (read(input.project, "keep") === "new") return;
    if (existsSync(join(input.project, ".git/.amo-local-apply/0.new"))) write(input.cwd, "keep", "changed during apply");
  };
  await expect(applyLocalDelivery({ ...input, ...preview }, guard, finalize)).rejects.toThrow("变化");
  expect(read(input.project, "keep")).toBe("keep");
  expect(read(input.cwd, "keep")).toBe("changed during apply");
  expect(finalize).not.toHaveBeenCalled();
  expect(existsSync(join(input.project, ".git/.amo-local-apply"))).toBe(false);
}, 60_000);

it("preserves concurrent edits after installation and retains the original for recovery", async () => {
  const input = await sample();
  const { project, cwd } = input;
  write(cwd, "keep", "new");
  write(cwd, "late", "more");
  const preview = await previewLocalApply(input);
  const guard = () => {
    if (read(project, "keep") === "new") {
      write(project, "keep", "new user edit");
      throw new Error("cancel");
    }
  };
  await expect(applyLocalDelivery({ ...input, ...preview }, guard)).rejects.toThrow("并发修改");
  expect(read(project, "keep")).toBe("new user edit");
  expect(read(project, ".git/.amo-local-apply/0.old")).toBe("keep");
  expect(existsSync(join(project, "late"))).toBe(false);
  await expect(applyLocalDelivery({ ...input, ...preview }, () => {})).rejects.toThrow("上次写回中断");
}, 60_000);

it("rejects hidden source edits instead of silently treating them as an empty delivery", async () => {
  const input = await sample();
  await git(input.cwd, ["update-index", "--skip-worktree", "keep"]);
  write(input.cwd, "keep", "changed");
  await expect(previewLocalApply(input)).rejects.toThrow("隐藏改动");
}, 60_000);

it("never treats missing sparse files as deletions", async () => {
  const input = await sample();
  await git(input.cwd, ["sparse-checkout", "set", "--no-cone", "/keep"]);
  expect(existsSync(join(input.cwd, "remove"))).toBe(false);
  write(input.cwd, "keep", "edited");
  const preview = await previewLocalApply(input);
  expect(preview.paths).toEqual(["keep"]);
  await applyLocalDelivery({ ...input, ...preview }, () => {});
  expect(read(input.project, "remove")).toBe("remove");
  expect(read(input.project, "keep")).toBe("edited");
}, 60_000);
