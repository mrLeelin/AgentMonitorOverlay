import { sessionKeepsBusy } from "@amo-studio/protocol";
import { z } from "zod";
import { latestPersonMessage } from "../core/lead-request.js";
import { HostError } from "../core/shared.js";
import { isBotTask, taskExecutor } from "../features/botdata/data.js";
import type { HostService } from "../service.js";
import { isOrderOwnedTask } from "../store/work-order-identity.js";
import { writeAsync, type AmoTool, type McpCaller } from "./tool-kit.js";

// Archiving is a personal board action, never part of delegated management or acceptance.
function personalSession(service: HostService, sessionId: string) {
  const session = service.store.getSession(sessionId);
  if (!session || session.kind !== "main" || session.parentId || session.startedBy || session.botLeadTerm) return false;
  // Do not expose a cross-task write to runtimes without a tool approval channel.
  if (session.runtime !== "codex" && session.runtime !== "claude" && session.runtime !== "antigravity") return false;
  if (!session.taskId) return !!session.topicId;
  const task = service.store.getTask(session.taskId);
  return !!task && !task.remote && !task.lead && !task.managerTaskId && !task.botId && !taskExecutor(service.store, task.id) && !isOrderOwnedTask(service.store, task.id);
}

export function archiveTools(service: HostService, caller: McpCaller | null, kind: "task" | "topic"): AmoTool[] {
  // Discovery can precede session binding. Recheck cached handles on every invocation.
  if (caller && !personalSession(service, caller.sessionId)) return [];
  const key = kind === "task" ? "taskId" : "topicId";
  return [{
    name: kind === "task" ? "task_archive" : "topic_archive",
    title: kind === "task" ? "归档任务及其下辖任务" : "归档整个专题",
    description: (kind === "task"
      ? "Archive a local task, its managed descendants and their sessions. Check task_get and task_management first. An individually archived accepted worker retains its delivery."
      : "Archive a whole local topic, its canvas, tasks and sessions. Check topic_list and topic_get first. Pass the exact topic ID, never a title.")
      + " Only on the person's explicit request. Refuses active sessions and your own session. Does not accept deliveries. Archived tasks are subject to the person's auto-deletion settings.",
    inputSchema: { [key]: z.string().trim().min(1) },
    readOnly: false, autoApprove: false,
    run: (args) => writeAsync(caller, async ({ sessionId }) => {
      if (!personalSession(service, sessionId)) throw new HostError("bad_request", "归档只能由本人使用的独立主会话发起。");
      if (!latestPersonMessage(service.store, sessionId)) throw new HostError("bad_request", "只能根据本人最新送达的消息归档，不能根据转发或自动通知归档。");
      const id = args[key];
      if (typeof id !== "string" || !id.trim()) throw new HostError("bad_request", "请提供要归档的准确 ID。");
      const task = kind === "task" ? service.requireTask(id) : undefined;
      const target = task ?? service.requireTopic(id);
      const receipt = { [key]: id, title: target.title, archived: true };
      if (target.archivedAt) return { ...receipt, alreadyArchived: true, archivedAt: target.archivedAt, taskIds: [], sessionIds: [] };

      const tasks = task ? [task, ...(task.lead ? service.tasks.management(id).descendants : [])]
        : service.store.listTasks().filter(t => t.topicId === id && !t.archivedAt);
      const taskIds = tasks.map(t => t.id);
      const sessions = [...(kind === "topic" ? service.store.listSessions({ topicId: id }) : []),
        ...taskIds.flatMap(taskId => service.store.listSessions({ taskId }))].filter(s => !s.archivedAt);
      // Check the entire cascade before the first write. Studio's manual action can interrupt a turn.
      if (sessions.some(s => s.id === sessionId)) throw new HostError("conflict", "归档范围包含当前会话，请从其他独立会话操作。");
      const busy = sessions.find(sessionKeepsBusy);
      if (busy) throw new HostError("conflict", `会话 ${busy.id} 正在运行、等待处理或由终端接管，暂不能归档。`);
      const together = new Set(taskIds);
      for (const task of tasks) {
        if (task.remote || isBotTask(service.store, task.id) || isOrderOwnedTask(service.store, task.id)) {
          throw new HostError("bad_request", "归档范围含远程任务、机器人主聊天或猩球工单，请从对应入口处理。");
        }
        service.tasks.checkArchive(task.id, together);
      }
      if (task) await service.orchestration.archiveTaskByUser(id);
      else await service.topics.archiveTopic(id);
      // Session shutdown yields. A child may have been transferred away while its siblings were closing.
      const archivedAt = task ? service.requireTask(id).archivedAt : service.requireTopic(id).archivedAt;
      const archivedTasks = taskIds.filter(taskId => service.store.getTask(taskId)?.archivedAt);
      const archivedSessions = sessions.filter(s => service.store.getSession(s.id)?.archivedAt);
      if (!archivedAt || archivedTasks.length !== tasks.length || archivedSessions.length !== sessions.length) {
        throw new HostError("conflict", `归档范围发生变化，已归档 ${archivedTasks.length}/${tasks.length} 个任务、${archivedSessions.length}/${sessions.length} 个会话，请重新核对。`);
      }
      return { ...receipt, alreadyArchived: false, archivedAt, taskIds, sessionIds: sessions.map(s => s.id) };
    }),
  }];
}
