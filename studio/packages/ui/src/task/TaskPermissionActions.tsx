import { useState } from "react";
import { sessionExecutionMode, type ProfileChoices, type Session, type Task } from "@amo-studio/protocol";
import type { HostLink } from "../host/client.js";
import { IconChevronRight } from "../chat/icons.js";
import { TaskExecutionSettingDialog } from "./TaskExecutionSettingDialog.js";

export function TaskPermissionActions({ link, task, session, choices }: {
  link: HostLink; task: Task; session: Session; choices: ProfileChoices | null;
}) {
  const [open, setOpen] = useState(false);
  if (task.lead || task.managerTaskId || task.dispatchPermission || task.botId || task.archivedAt || task.remote ||
      session.startedBy || session.archivedAt || session.runtime === "remote") return null;
  const close = () => setOpen(false);
  return <div className="task-permission-actions">
    <button className="execution-open" type="button" data-testid="task-execution-setting-open" onClick={() => setOpen(true)}>
      整项任务限制<IconChevronRight />
    </button>
    {open && <TaskExecutionSettingDialog link={link} taskId={task.id} taskTitle={task.title}
      session={session} workMode={sessionExecutionMode(session.options)} choices={choices} onSaved={close} onClose={close} />}
  </div>;
}
