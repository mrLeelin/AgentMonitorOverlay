import { Fragment } from "react";
import { call } from "../host/client.js";
import { showToast } from "../lib/toast.js";
import { mailByTask } from "../collab/useInbox.js";
import { checklistByTask } from "../collab/ChecklistPanel.js";
import { Board } from "./Board.js";
import { moveTask } from "../task/moveTask.js";
import { featureOn } from "../lib/features.js";
import type { BoardPanel, ViewDef } from "../shell/views.js";
import { leadCanvasView } from "../bots/lead-navigation.js";

/** The board: the tasks in scope by column, under the panels other features add (scheduler proposals). */
export function boardView(panels: readonly BoardPanel[]): ViewDef<"board"> {
  return {
    kind: "board",
    tab: { label: "看板", open: () => ({ kind: "board" }), alsoFor: ["task"] },
    render: (_view, ctx) => {
      const { link, state, scope, data, setView } = ctx;
      return (
        <>
          {panels.map((panel, i) => featureOn(ctx.disabled, panel.feature) && <Fragment key={i}>{panel.render(ctx)}</Fragment>)}
            <Board
            link={link}
            tasks={state.tasks.filter((task) => !task.botId)}
            sessions={state.sessions}
            workspaces={state.workspaces}
            topics={state.topics}
            profiles={state.profiles}
            botsEnabled={ctx.botsEnabled}
            teamTasksEnabled={ctx.teamTasksEnabled}
            scope={scope}
            onOpen={(task, sessionId) => setView({ kind: "task", taskId: task.id, ...(sessionId ? { sessionId } : {}) })}
            onOpenGorillaOriginal={(reference) => setView({ kind: "team", gorillaProject: reference.projectId, gorillaItem: reference.itemId })}
            onOpenCanvas={(task) => { if (task.topicId) setView(leadCanvasView(task.topicId, task.id, undefined, { kind: "board" })); }}
            onNew={(column) => setView({ kind: "new", todoOnly: column === "todo" })}
            onMove={(task, column) => moveTask(link, task, column)}
            onArchive={(tasks) =>
              void (async () => {
                let firstError = "";
                for (const task of tasks) await call(link, "POST /api/tasks/:id/archive", { id: task.id }).catch((err: unknown) => {
                  if (!firstError) firstError = err instanceof Error ? err.message : String(err);
                });
                if (firstError) showToast(firstError);
              })()
            }
            mail={mailByTask(data.unreadMail, state.sessions)}
            decisions={data.decisionsByTask}
            checklist={checklistByTask(data.checklist)}
          />
        </>
      );
    },
  };
}

