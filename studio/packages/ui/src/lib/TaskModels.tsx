import { Zap } from "lucide-react";
import type { ModelProfile, ProfileChoices, Session, Task } from "@amo-studio/protocol";
import { Mark } from "../chat/pickers.js";
import { RUNTIME_LETTERS, taskModelBadges, type TaskModelBadge } from "./task-models.js";
import "./task-models.css";

export function TaskModelPill({ model }: { model?: TaskModelBadge }) {
  if (!model) return null;
  return <span className="task-models" data-testid="task-models" aria-label={model.title}>
    <span className="task-model-badge" data-runtime={model.runtime} title={model.title}>
      {model.profile ? <Mark profile={model.profile} small /> : <span className="task-model-letter" aria-hidden="true">{model.runtime ? RUNTIME_LETTERS[model.runtime] : "?"}</span>}
      {model.channel !== model.name && <span className="task-model-channel">{model.channel}</span>}
      <span className="task-model-name">{model.name}</span>
      <span className="task-model-effort"><span>思考 </span>{model.effort}</span>
      <span className="task-model-fast" data-fast={model.fast}><Zap size={11} aria-hidden="true" />{model.fast}</span>
    </span>
  </span>;
}

export function TaskModels({ sessions, profiles, choices, planned }: { sessions: readonly Session[]; profiles: readonly ModelProfile[]; choices: ReadonlyMap<string, ProfileChoices | null>; planned?: Task["plannedModel"] }) {
  return <TaskModelPill model={taskModelBadges(sessions, profiles, choices, planned)[0]} />;
}
