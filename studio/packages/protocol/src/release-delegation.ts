export type ReleaseRole = "fix" | "git" | "publish" | `job${number}`;
export interface CollaborationJob { botId:string; instruction:string; write:boolean; contract?:"repair"|"archive-repair" }
export function collaborationRoles(r:ReleaseRequest):ReleaseRole[] {
  if (r.jobs) return r.jobs.map((_,i)=>`job${i}` as const);
  const roles:ReleaseRole[]=["fix"];
  if (r.commit) roles.push("git");
  if (r.releases.length) roles.push("publish");
  return roles;
}
export interface ReleaseRequest {
  operation: string;
  request: string;
  /** Pin an explicitly selected workspace and any deferred question to this relay. */
  workspaceId?: string;
  includePreviousAnswer?: true;
  followUp?: string;
  managerId?: string;
  members: Record<ReleaseRole, string>;
  jobs?: CollaborationJob[];
  paths: string[];
  commit: boolean;
  push: boolean;
  releases: { product: "studio" | "android"; version: string; publish: boolean; promote: boolean }[];
  notes: string;
}
export interface ReleaseProgress {
  operation: string;
  /** User message or composer-only receipt in the source transcript. */
  messageId?: string;
  source: string;
  original: string;
  authorizedAt: string;
  managerId?: string;
  request: ReleaseRequest;
  branch: string;
  repository: string;
  base: string;
  sha?: string;
  pushed?: string;
  stopped?: boolean;
  error?: string;
  stages: { role: ReleaseRole; taskId: string; status: string; sessionId?: string; resultId?: string; evidence?: string; live?: import("./bot-work.js").WorkActivity }[];
  publications: { product: string; status: string; url?: string }[];
  preview?: string;
  queued?: boolean;
}
export interface ReleaseDelegationRoutes {
  "GET /api/sessions/:id/release-plans": { req: void; res: ReleaseProgress[] };
  "POST /api/sessions/:id/release-plan": {
    req: { action:"preview" | "confirm"; input: ReleaseRequest; preview?: string } |
      { action:"status" | "stop" | "retry"; operation?:string };
    res: ReleaseProgress | null;
  };
}
