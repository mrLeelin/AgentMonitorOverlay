import { openStation } from "../bots/botSurface.js";
import { TaskPage } from "./TaskPage.js";
import { backTo, type ViewDef } from "../shell/views.js";
import { leadCanvasView } from "../bots/lead-navigation.js";

/** One task: its sessions and conversation, notes, mail, decisions and checklist. "←" returns where it was opened from. */
export const taskView: ViewDef<"task"> = {
  kind: "task",
  render: (view, { link, state, data, setView, views, botsEnabled }) => {
    if (view.botWorkspace && view.sessionId && !state.sessions.some((session) => session.id === view.sessionId)) {
      return <div className="placeholder" role="status">正在打开 Bot 聊天…</div>;
    }
    const task = state.tasks.find((t) => t.id === view.taskId);
    if (!task) return <div className="placeholder">任务不存在或已被删除。</div>;
    const back = backTo(view.back, views);
    return (
      <TaskPage
        key={`${task.id}:${view.nav ?? 0}`}
        link={link}
        task={task}
        sessions={state.sessions}
        tasks={state.tasks}
        workspaces={state.workspaces}
        topics={state.topics}
        profiles={state.profiles}
        checklist={data.checklist.filter((i) => i.taskId === task.id)}
        {...(view.sessionId ? { initialSessionId: view.sessionId } : {})}
        {...(view.passage ? { passage: view.passage } : {})}
        initialDeliveryId={view.deliveryId}
        {...(view.scroll !== undefined ? { restoreScroll: view.scroll } : {})}
        justCreated={!!view.created}
        inBotWorkspace={botsEnabled && !!view.botWorkspace}
        onBack={() => setView(back.view)}
        onOpenTask={(taskId, sessionId) => setView({ kind: "task", taskId, ...(sessionId ? { sessionId } : {}), back: view.back })}
        onOpenBot={botsEnabled ? (botId) => openStation(botId) : undefined}
        onOpenContact={entry => {
          if (entry.kind === "group") return setView({ kind: "bots", groupId: entry.id });
          if (entry.kind === "order" && entry.projectId) return setView({ kind: "team", gorillaProject: entry.projectId, gorillaItem: entry.itemId });
          if (entry.kind === "task") return setView({ kind: "task", taskId: entry.id });
          const session = state.sessions.find(s => s.id === entry.sessionId && !s.archivedAt);
          const owner = session && state.tasks.find(t => t.id === session.taskId);
          if (session && owner?.botId) return setView({ kind: "task", taskId: owner.id, sessionId: session.id, botWorkspace: owner.botId, back: view.back, nav: Date.now() });
          if (entry.kind === "bot") setView({ kind: "bots", botId: entry.id, chat: "empty-home", nav: Date.now() });
        }}
        onOpenCanvas={(topicId, taskId, review, sessionId) => setView(leadCanvasView(topicId, taskId, review, { ...view, ...(sessionId ? { sessionId } : {}) }))}
        onOpenGorillaOriginal={(reference) => setView({ kind: "team", gorillaProject: reference.projectId, gorillaItem: reference.itemId })}
      />
    );
  },
};
