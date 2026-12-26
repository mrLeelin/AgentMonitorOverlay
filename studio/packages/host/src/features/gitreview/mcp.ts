import { createHash } from "node:crypto";
import { z } from "zod";
import { fail, json, writeAsync, type AmoTool, type ToolContext } from "../../mcp/tool-kit.js";
import { HostError, isRemoteCopy } from "../../core/shared.js";
import { GitError, readSessionHistory } from "../repository/git.js";

const historyRef = z.string().min(1).max(200).regex(/^[^\s\x00-\x1f:]+$/);
const historyInput = z.strictObject({
  operation: z.enum(["log", "show", "diff", "find", "grep", "status"]).optional().describe("Default log. Use status alone in a managed main session to compare the current checkout with the last test evidence. Only commit, never the version suffix, is a Git ref."),
  compareTaskId: z.string().min(1).max(200).optional().describe("Only for status. A lead may compare a direct report's latest evidence for the same checkout. Omit to check your own card."),
  offset: z.number().int().nonnegative().optional().describe("Continue status or diff with its nextOffset and diffId. Preserve all other options."),
  diffId: z.string().regex(/^[a-f0-9]{64}$/).optional().describe("The first page's diffId. Required for offset > 0 to prevent mixing revisions."),
  ref: historyRef.optional(),
  toRef: historyRef.optional().describe("Only for diff. Omit for the working tree, or give the second local commit."),
  // SDK schema parsing drops undeclared arguments before run(). A discarded commit can show HEAD as old evidence.
  commit: historyRef.optional().describe("Alias for ref outside diff. For diff, use base and commit together instead of ref and toRef."),
  base: historyRef.optional().describe("Only for diff with commit. Never mix these aliases with ref or toRef."),
  path: z.string().min(1).max(4096).optional(),
  fileName: z.string().trim().min(1).max(255).optional().describe("For find only. An exact file name such as Foo.cs, without directory or wildcard. Search the committed tree, not the sparse checkout."),
  nameContains: z.string().trim().min(1).max(255).optional().describe("For find only (instead of fileName). Case-insensitive substring of the file name (e.g. \".asmdef\" or \"Analytics\"), without directory or wildcard."),
  ignoreCase: z.boolean().optional().describe("For grep only. Case-insensitive literal search."),
  limit: z.number().int().min(1).max(400).optional(),
  startLine: z.number().int().positive().optional().describe("For show with a file path, return an excerpt starting at this 1-based line. Use nextLine to continue with the same commit."),
  findText: z.string().min(1).max(256).regex(/^[^\x00\r\n]+$/).optional().describe("For show (first literal match at or after startLine) or grep (literal search across committed files under ref/path; returns matches: [] when absent)."),
});

/** Git history for the calling session and the human's review UI. */
export function gitReviewTools({ service, caller }: ToolContext): AmoTool[] {
  return [{
    name: "git_history",
    title: "只读 Git 历史",
    description: "Read local Git history in this AMO session's checkout, including in read-only tasks without Bash. Use operation=status alone on your managed card to obtain the current commit, test version and changed paths since its previous delivery. A direct manager in the same checkout may supply compareTaskId. The version suffix is not a Git ref. Use operation=find with ref and fileName (exact) or nameContains (substring) to locate files in the frozen project before show or diff; optional path restricts find to a directory. Use operation=grep with ref (default HEAD), findText (literal string) and optional path/ignoreCase to search across committed text files (returns matches: [] when not found, never errors on 0 matches). operation=log lists commits from ref (default HEAD). operation=show reads a commit patch, a directory listing if path is a directory, or a committed text file; for long files supply findText (matched=false means no literal match) or startLine (limit default 20, max 400 for show, max 100 for log/find/grep). operation=diff requires ref and one project-relative file path (compare against disk or supply toRef). For a paged diff, repeat the call with diffId and offset=nextOffset until nextOffset is null. Uniform LF/CRLF conversions are reported in lineEndings separately from the code patch. onlyChange=true means only line endings changed. Each input file and Git or diff output is limited to 256 KiB. Requires a local project session.",
    inputSchema: historyInput.shape,
    readOnly: true,
    autoApprove: true,
    run: async (args) => {
      const session = caller && service.store.getSession(caller.sessionId);
      const task = session?.taskId ? service.store.getTask(session.taskId) : null;
      const workspace = session && service.store.getWorkspace(session.workspaceId);
      if (!session || session.archivedAt || task?.archivedAt || isRemoteCopy(session) || task?.remote || !workspace || workspace.archivedAt) {
        return fail("需要有本地项目的有效 AMO 会话才能读取 Git 历史。");
      }
      const input = historyInput.safeParse(args);
      if (!input.success) return fail("请核对 Git 历史操作、引用、相对路径和条数。起始行从 1 开始，查找文本须为单行。");
      const { operation = "log", base, commit, compareTaskId, offset, diffId, ...query } = input.data;
      if (compareTaskId && operation !== "status") return fail("compareTaskId 仅适用于 status。");
      if (operation !== "diff" && operation !== "status" && (offset !== undefined || diffId)) return fail("offset 和 diffId 仅适用于 diff 或 status。");
      if (offset && !diffId) return fail("续读差异时请带上首页的 diffId 和 nextOffset 给出的 offset。");
      if (operation === "status" && (base || commit || Object.values(query).some(value => value !== undefined)))
        return fail("核对工作区请只传 operation=status，直属主控可另填 compareTaskId。不要传指纹、ref、path 或 limit。");
      if (base !== undefined || commit !== undefined) {
        if (query.ref !== undefined || query.toRef !== undefined) return fail("请只使用一组版本字段，避免混用 ref/toRef 和 base/commit。");
        if (operation === "diff") {
          if (!base || !commit) return fail("比较两个版本请同时提供 base 和 commit。要与工作区比较，请只使用 ref。");
          query.ref = base;
          query.toRef = commit;
        } else {
          if (base !== undefined) return fail("base 只用于 diff。读取指定版本请填写 ref。");
          query.ref = commit;
        }
      }
      const cwd = session.cwd ?? workspace.path;
      try {
        if (task) service.taskPlans.worktrees.assertStartable(task.id, cwd, false);
        if (operation === "status") return json(await service.orchestration.testChanges(session.id, cwd, compareTaskId, offset, diffId));
        const result = await readSessionHistory(cwd, { ...query, operation });
        if (operation !== "diff" || !("output" in result) || typeof result.output !== "string" || (result.output.length <= 8000 && !diffId && !offset)) return json(result);
        // The SDK files a long tool response as an escaped JSON line. Page before
        // that happens, and bind continuation to the exact comparison, not just HEAD.
        const key = createHash("sha256").update(JSON.stringify(result)).digest("hex");
        if (diffId && key !== diffId) return fail("差异在续读期间发生变化。请重新核对工作区，从首段读取，不要拼接新旧内容。");
        const start = offset ?? 0, length = result.output.length;
        if (start >= length) return fail("差异读取位置无效，请使用上一段返回的 nextOffset。");
        let end = Math.min(start + 8000, length);
        if (end < length) {
          const newline = result.output.lastIndexOf("\n", end - 1);
          if (newline > start + 4000) end = newline + 1;
          else if (/[\uD800-\uDBFF]/.test(result.output[end - 1]!)) end--;
        }
        return json({ ...result, output: result.output.slice(start, end), length, offset: start, truncated: end < length,
          nextOffset: end < length ? end : null, diffId: key });
      } catch (err) {
        if (err instanceof GitError && [query.ref, query.toRef].some(ref => ref && /^(?:[a-f\d]{40}\/)?[a-f\d]{64}$/i.test(ref)))
          return fail(err.message + " 若引用的是 Studio 实测指纹，请用 operation=status 查询工作区，ref 使用返回的 commit。");
        if (err instanceof GitError || err instanceof HostError) return fail(err.message);
        throw err;
      }
    },
  }, {
    name: "review_open",
    title: "打开文件审阅",
    description: "Open AMO's reviewer for the person. To show several files (or files with highlighted lines, or proposed changes) use view_open instead. mode=file shows the current file (even unchanged/non-git), with optional 1-based line/endLine; mode=changes (default) shows Git changes, optionally selecting file. base compares the working tree with a ref; commit or range A..B/A...B shows read-only committed changes. Reopening reads the latest saved content. Defaults to your session's project; workspaceId selects another registered project. The person copies their comments and pastes them where the work goes on (often back to you); nothing comes back by itself. Opening the UI does not mean the person has reviewed or approved the work.",
    inputSchema: {
      workspaceId: z.string().optional(),
      mode: z.enum(["file", "changes"]).optional(),
      file: z.string().optional(),
      line: z.number().int().positive().optional(),
      endLine: z.number().int().positive().optional(),
      base: z.string().optional(),
      commit: z.string().optional(),
      range: z.string().optional(),
    },
    readOnly: false,
    autoApprove: true,
    run: (args) => writeAsync(caller, async (c) => {
      const session = service.store.getSession(c.sessionId);
      if (!session) throw new HostError("not_found", "AMO session not found");
      const workspaceId = typeof args.workspaceId === "string" ? args.workspaceId : session.workspaceId;
      if (!workspaceId) throw new HostError("bad_request", "This session has no project; supply workspaceId from project_context or board_list");
      // One file to look at goes into a 查看包 (2026-10-23), so quick calls about two files share one window.
      const file = typeof args.file === "string" && args.file ? args.file : null;
      if (file && (args.mode === "file" || args.mode === undefined || args.mode === "changes")) {
        const fileMode = args.mode === "file";
        const item = fileMode
          ? { kind: "file", path: file, ...(args.line !== undefined ? { line: args.line } : {}), ...(args.endLine !== undefined ? { endLine: args.endLine } : {}) }
          : { kind: "git", files: [file], ...(args.range ? { range: args.range } : args.commit ? { commit: args.commit, ...(args.base ? { base: args.base } : {}) } : args.base ? { base: args.base } : {}) };
        const { pack, merged } = await service.viewPacks.open({ workspaceId, items: [item] }, { sessionId: c.sessionId });
        return { packId: pack.id, title: pack.title, merged, note: "已在 Studio 里打开给人看；这不代表人已经看过或认可。" };
      }
      return service.gitReview.openReview({ ...args, workspaceId, sessionId: c.sessionId }, { background: true });
    }),
  }];
}
