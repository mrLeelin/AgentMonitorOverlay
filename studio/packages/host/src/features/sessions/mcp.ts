import { z } from "zod";
import { answer, fail, writeAsync, type AmoTool, type ToolContext } from "../../mcp/tool-kit.js";
import { PEER_PERMISSION_LEVELS } from "../../runtime/permissions.js";
import { dshPermissionMode } from "../../runtime/choices.js";
import { MAX_SESSION_TEXT_CHARS, MAX_SESSION_TITLE_CHARS } from "../../core/shared.js";
import { peerWaitInput } from "./peer-wait.js";

/** The AMO MCP tools of this feature (gathered in mcp/tools.ts). */
export function sessionsTools({ service, caller, model }: ToolContext): AmoTool[] {
  return [
    {
      name: "session_tree",
      title: "会话树",
      description: "A task's sessions as a tree (main sessions, branches, subagents) with an excerpt of each one's latest reply.",
      inputSchema: { taskId: z.string() },
      readOnly: true,
      autoApprove: true,
      run: (args) => answer(() => model.sessionTree(String(args.taskId))),
    },
    {
      name: "session_wait",
      title: "查询或等待子会话结果",
      description: "Read the latest turn of 1–16 session_start children. timeoutMs: 0 returns now, 1–30000 waits for any (default) or all. Pending human input returns early. done includes failure and interruption. Read truncated replies with task_read_reply(itemId). Fully read successes need no repeat notification after a successful root turn. Managed workers still need the inbox receipt before submission.",
      inputSchema: peerWaitInput.shape,
      readOnly: true,
      autoApprove: true,
      run: (args, signal) => caller ? writeAsync(caller, c => service.sessions.peerWaits.read(c.sessionId, args, signal)) : fail("查询子会话需要发起会话的身份。"),
    },
    {
      name: "session_routes",
      title: "查询子会话派工组",
      description: "Read the AMO sub-session routing group for this message (@派工组, otherwise the default), with behavior keys, descriptions, channels, models, reasoning efforts, Fast and channel availability. For proactive checks the matching route must have available and readOnlySupported. If unsupported, do the work yourself. When the person specifies a channel or model, skip routing and use session_start with model, even if absent here. This never assigns a task or a Bot.",
      inputSchema: {},
      readOnly: true,
      autoApprove: true,
      run: () => answer(() => service.sessions.peerRoutes(caller?.sessionId ?? "")),
    },
    {
      name: "session_start",
      title: "开会话",
      description:
        "Start another AMO session in your own task by default. Only for an explicit user request for a separate task, use newTask:true with workspace, title, permission (read-only or write), no report, automatic or forPerson. One task per user input. Read its session_tree by taskId. For proactive investigation or independent checks, use automatic: true only when the current policy permits it. Check session_routes first, use route for a group, omit model/effort/fast. Read-only helpers report automatically. Respect the configured per-request and concurrent limit. Do not retry without automatic if refused. Omit automatic for explicit user requests. A named review, discussion, analysis or execution request (e.g. 使用 Codex 进行审核) requires this tool even without the words “open a session”. Set model and report: true without route, even with an active group. For reviews use read-only where supported. Never start a model CLI or subprocess. Report failures and only claim success with a sessionId. Look up channels and models via task_plan_models if needed. Otherwise check session_routes first. With a group (@派工组 or default), use an available route or fallback if none fits. The group supplies model, effort and fast. Without a group you may choose a model (default your channel). Direct selection allows effort and fast (Claude Fast costs extra, only on request). Bot-held cards keep their model. Optional title, workspace (project name/id/path), permission (read-only, write, full, never wider than yours). With report: true each turn's result comes back to you. On managed execution tasks only the responsible session can start helpers. They are read-only, report automatically, and cannot delegate or submit. Use session_send for a follow-up. Use forPerson: true without report only when the person wants a separate session to work in themselves. Leads must use task_plan_propose for execution tasks.",
      inputSchema: { text: z.string().max(MAX_SESSION_TEXT_CHARS), newTask: z.boolean().optional().describe("Only when the person explicitly requests a separate task. Use workspace, title and permission (read-only or write). No automatic, report or forPerson. Check session_tree with the returned taskId."), automatic: z.boolean().optional().describe("True for assistant-initiated delegation only. Read-only, same project, automatic reporting."), model: z.string().optional().describe("Use a channel label or profileId from task_plan_models. For a specific model use profileId/modelId. Never prefix with a sessionId or taskId. Bypasses routing when the person names a model. Omit route."), title: z.string().max(MAX_SESSION_TITLE_CHARS).optional(), report: z.boolean().optional(), workspace: z.string().optional(), permission: z.enum(PEER_PERMISSION_LEVELS).optional(), effort: z.string().optional(), forPerson: z.boolean().optional(), fast: z.boolean().optional(), route: z.string().trim().min(1).optional().describe("Behavior key from session_routes, or fallback. Required for automatic dispatch with a group. Omit when the person specifies a model.") },
      readOnly: false,
      autoApprove: true,
      run: (args) =>
        writeAsync(caller, async (c) => {
          const s = await service.sessions.startPeer(c.sessionId, args);
          // A DeepSeek · DSH session sandboxed to its folder, where the folder is not set up for it (2026-10-23).
          const folder = s.runtime === "dsh" && dshPermissionMode(s.options.permission) === "workspace-write" ? await service.dsh.folder(s.workspaceId).catch(() => null) : null;
          const sandbox =
            folder && folder.state !== "ready"
              ? "这个项目还没为 DSH 的「工作区可写」沙箱设置过权限：它的命令可能一条条要人批准，项目里的 exe 也会降级运行。要跑很多命令就用 permission: full 重开；要沙箱就请人在 设置 → 项目与目录 → DSH 沙箱权限 里设置。"
              : null;
          return { sessionId: s.id, ...(args.newTask === true && { taskId: s.taskId }), title: s.title, model: s.options.model ? `${service.requireProfile(s.profileId).label}/${s.options.model}` : service.requireProfile(s.profileId).label, project: service.store.getWorkspace(s.workspaceId)?.name, permission: s.options.permission ?? "default", effort: s.options.effort ?? "default", ...(s.options.fast !== undefined ? { fast: s.options.fast } : {}), ...(typeof args.route === "string" ? { route: args.route } : {}),
            report: s.reportTo === c.sessionId, note: args.newTask === true ? "已创建独立任务，用 session_tree 查看结果。" : args.forPerson === true ? "已开会话，给人自己推进：它和你平级列在任务的会话列表里，结果不回到你这里。" : s.reportTo === c.sessionId ? "已开会话；它每一轮做完后，回复会作为消息回到你这里（被人停下或出错也会告诉你）。" : "已开会话；它在任务的会话列表里。", ...(sandbox ? { sandbox } : {}) };
        }),
    },
    {
      name: "session_switch_worktree",
      title: "当前会话新建并切换工作树",
      description: "Use only when the user explicitly asks to create a worktree for this local Codex conversation. Use the local branch and checkout type explicitly chosen by the user. If the type is missing, ask in chat ‘要稀疏树还是全量树？’ and wait for an answer. Ask for the branch if missing. The person approves the call first. AMO creates the worktree from that local branch and rebinds the same conversation after the current turn. Once queued, finish the turn and wait for the result in that conversation before continuing work.",
      inputSchema: { branch: z.string().trim().min(1), checkout: z.enum(["sparse", "full"]), paths: z.array(z.string().max(4096)).max(100).optional().describe("稀疏树需要检出的项目相对路径，可省略。") },
      readOnly: false,
      // 2026-12-08 (用户): creating a tree waits for the person's approval (PROMPTED_WRITE_TOOLS), not only the prompt's rule.
      autoApprove: false,
      run: (args) => writeAsync(caller, (c) => service.sessions.queueWorktreeSwitch(c.sessionId, args)),
    },
    {
      // 2026-11-01 (a session running a staged test: 「让我能往自己开的子会话里继续发消息」).
      name: "session_send",
      title: "往会话里续发",
      description:
        "Send another message into a session you started with session_start (its id from session_start or session_tree), at once (no approval) — the next stage, a correction, an answer to what it asked. It arrives marked as from you. Only sessions you started: not yourself, not the person's, not another session's, not one you opened forPerson, not an archived one. One still in a turn (running, or waiting on an approval or an answer) gets it when that turn is over — with report: true its report of that turn reaches you first; several sent meanwhile go in together. The person sees it in that session and can stop it.",
      inputSchema: { sessionId: z.string(), text: z.string().max(MAX_SESSION_TEXT_CHARS), replyItemId: z.string().optional().describe("Attach a reported agent reply or error by itemId. Keep all instructions in text.") },
      readOnly: false,
      autoApprove: true,
      run: (args) =>
        writeAsync(caller, async (c) => {
          if (args.replyItemId !== undefined) service.orchestration.replyEvidence(c.sessionId, String(args.replyItemId));
          const r = await service.sessions.sendPeer(c.sessionId, args);
          return { sessionId: r.session.id, title: r.session.title, delivered: r.delivered, waiting: r.waiting, note: r.delivered ? "已发进会话。" : `它这一轮还没结束（${r.session.status}），等它停下就送进去（排着 ${r.waiting} 条）。` };
        }),
    },
    {
      // 问题 #6 (2026-11-01): what session_start opens, the session can put away again.
      name: "session_archive",
      title: "归档会话",
      description:
        "Archive a session you started with session_start (its id from session_start or session_tree), at once (no approval), when its work is done — as the person's 归档 in the session list: its branches and subagents go with it, and the person can unarchive it there. Only sessions you started: not yourself, not the person's, not another session's, not one you opened forPerson. One still in a turn (running, or waiting on an approval or an answer) is refused, since archiving cuts the turn off; stop: true stops it first and archives it.",
      inputSchema: { sessionId: z.string(), stop: z.boolean().optional() },
      readOnly: false,
      autoApprove: true,
      run: (args) =>
        writeAsync(caller, async (c) => {
          const archived = await service.sessions.archivePeer(c.sessionId, args);
          return { archived: archived.map((s) => ({ sessionId: s.id, title: s.title, kind: s.kind })), note: "已归档；人可以在任务的会话列表里取消归档。" };
        }),
    },
  ];
}
