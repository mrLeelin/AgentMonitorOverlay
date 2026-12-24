import { z } from "zod";
import { fail, json, writeAsync, type AmoTool, type ToolContext } from "../../mcp/tool-kit.js";
import { HostError, isRemoteCopy } from "../../core/shared.js";
import { GitError, readSessionHistory } from "../repository/git.js";

const historyInput = z.strictObject({
  operation: z.enum(["log", "show"]),
  ref: z.string().min(1).max(200).regex(/^[^\s\x00-\x1f:]+$/).optional(),
  path: z.string().min(1).max(4096).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

/** Git history for the calling session and the human's review UI. */
export function gitReviewTools({ service, caller }: ToolContext): AmoTool[] {
  return [{
    name: "git_history",
    title: "只读 Git 历史",
    description: "Read local Git history in this AMO session's checkout, including in read-only tasks without Bash. operation=log lists commits from ref (default HEAD), optionally limited to a project-relative file or directory and a limit (default 20, max 100). operation=show reads a commit and its patch, or the committed text of a file if path is given. Use a local branch, tag, or commit hash as ref. Output is limited to 256 KiB per command. Requires a local project session.",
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
      if (!input.success) return fail("请提供有效的 Git 历史操作、引用、相对路径或条数。");
      const cwd = session.cwd ?? workspace.path;
      try {
        if (task) service.taskPlans.worktrees.assertStartable(task.id, cwd, false);
        return json(await readSessionHistory(cwd, input.data));
      } catch (err) {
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
