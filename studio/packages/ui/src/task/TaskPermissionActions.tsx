import { sessionExecutionMode, type ProfileChoices, type Session, type Task } from "@amo-studio/protocol";
import type { HostLink } from "../host/client.js";
import { TaskExecutionSettings } from "./TaskExecutionSettings.js";

export function TaskPermissionActions({ link, task, session, choices }: {
  link: HostLink; task: Task; session: Session; choices: ProfileChoices | null;
}) {
  if (task.lead || task.managerTaskId || task.dispatchPermission || task.botId || task.archivedAt || task.remote ||
      session.startedBy || session.archivedAt || session.runtime === "remote") return null;
  return <TaskExecutionSettings link={link} taskId={task.id} taskTitle={task.title}
    session={session} workMode={sessionExecutionMode(session.options)} choices={choices} />;
}
