import type { Id } from "./entities.js";
import type { OutcomeLibrarySelection } from "./outcomes.js";

export type ExperienceSource = OutcomeLibrarySelection & { revision: string };
export interface ExperienceText {
  title: string;
  /** Require at least one concrete literal match in the new work. */
  topics: string[];
  method: string;
  boundary: string;
  check: string;
}
export interface ExperienceRef { taskId: Id; id: Id; version: number }
export interface ExperienceUse extends ExperienceRef { applied: string; checkIndex?: number }
export interface ExperienceRevision extends ExperienceText {
  version: number;
  at: string;
  enabled: boolean;
  /** Learners are distinct from documented contributors. */
  learners: Id[];
}
export interface ProjectExperience extends ExperienceRevision {
  /** Read-time marker only. The confirmed text stays available for maintenance after the source is removed. */
  sourceUnavailable?: true;
  contributors: {id:Id;name:string}[];
  id: Id;
  source: ExperienceSource;
  label: string;
  evidence: string;
  authorIds: Id[];
  history: ExperienceRevision[];
}
export interface ExperienceDraft extends ExperienceText {
  source: ExperienceSource;
  label: string;
  evidence: string;
  contributors: {id:Id;name:string}[];
  related: {id:Id;name:string;reason:string}[];
}
export interface ExperienceMatch extends ExperienceRef, ExperienceText {
  label:string;
  matched:string[];
  evidence:string;
}
export interface ExperienceBoard {
  records: ProjectExperience[];
  uses: { ref:ExperienceRef; title:string; label:string; state:"pending"|"provided"|"adopted"|"verified"|"disabled"; applied?:string; proof?:string; method?:string; boundary?:string; check?:string; evidence?:string }[];
}
export interface ExperienceRoutes {
  "POST /api/experiences/train": {req:{workspaceId:Id; ref:ExperienceRef; draft:import("./bots.js").BotInput; operationId:Id}; res:{ bot:import("./bots.js").StudioBot; record:ProjectExperience }};
  "POST /api/experiences/draft": {req:ExperienceSource; res:ExperienceDraft};
  "POST /api/experiences/save": {req:ExperienceText & { source: ExperienceSource; expected?:ExperienceRef; learners:Id[]; authorIds:Id[]; enabled:boolean; operationId:Id }; res:ProjectExperience};
  "POST /api/experiences/list": {req:{workspaceId:Id;taskId?:Id;botId?:Id};res:ExperienceBoard};
  "POST /api/experiences/skill": {req:{ workspaceId:Id; ref:ExperienceRef; slug:string; botId?:Id; confirm?:string }; res:{ path:string; markdown:string; revision:string; saved:boolean; attached:boolean } };
}
