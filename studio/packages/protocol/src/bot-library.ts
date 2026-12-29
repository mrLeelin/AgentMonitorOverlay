import type { Id } from "./entities.js";
import type { ExecutionMode } from "./execution-permissions.js";

export interface GroupPolicy {
  mode: "review" | "plan" | "direct";
  workspaceId?: Id;
}
export interface GroupScope {
  workspaceId?: Id;
  batch?:{id:Id; index:number; count:number};
  invite?: { postId: Id; groupId?: Id; botIds: Id[] };
  /** Only set by the host. */
  references?: LibraryHit[];
  revoked?: boolean;
  decisionId?: Id;
  recordingIssue?:string;
}
export type LibraryKind = "knowledge" | "skill";
export interface LibraryVersion {
  version: number;
  text: string;
  source: string;
  at: string;
}
export interface LibraryEntry {
  id: Id;
  kind: LibraryKind;
  workspaceId: Id | null;
  title: string;
  version: number;
  state: "active" | "draft" | "conflict";
  revision: number;
  updatedAt: string;
  summary: string;
  source: string;
  candidate?: { text: string; source: string };
  botIds: Id[];
}
export interface LibraryDetail extends LibraryEntry {
  versions: LibraryVersion[];
  sourceUnavailable?:boolean;
}
export type LibraryHit = Pick<LibraryEntry, "id" | "kind" | "title" | "workspaceId" | "state" | "version" | "revision">;
export type LibraryChange =
  | { action:"create"; kind:LibraryKind; workspaceId: Id | null; title:string; text:string; source:string; draft?:boolean; origin?:{groupId:Id; postId:Id} }
  | { id:Id; revision:number } & (
    { action:"revise"; text:string; source:string } | { action:"assign"; botIds:Id[] } |
    { action:"restore"; version:number } | { action:"publish" | "keep" | "accept" | "remove" }
  );
export interface LibraryList {
  entries:LibraryEntry[];
  total:number;
  projects:LibraryProject[];
}
export interface LibraryProject { id:Id; name:string; autoRecord:boolean; permission?:ExecutionMode; allowedBotIds?:Id[] }
export interface LibraryFilter {
  kind:LibraryKind;
  workspaceId?: Id | null;
  query?:string;
  offset?:number;
  botId?:Id;
}
export interface BotLibraryRoutes {
  "GET /api/bot-groups/:id/library-impact": { req:void; res:{messages:number; knowledge:number; skills:number; pending:number; summaries:string[]} };
  "POST /api/bot-library/skill-file": { req:{workspaceId?:Id;path:string};res:{text:string;name:string} };
  "GET /api/bot-library/projects": { req:void; res:LibraryProject[] };
  "POST /api/bot-library/list": { req:LibraryFilter; res:LibraryList };
  "GET /api/bot-library/:id": { req:void; res:LibraryDetail };
  "POST /api/bot-library/change": { req:LibraryChange; res:{ id:Id } };
  "PUT /api/bot-library/projects/:id": { req:{ autoRecord:boolean }; res:{ autoRecord:boolean } };
  "POST /api/bot-groups/:id/posts/:postId/revoke": { req:void; res:{ ok:true } };
}
