import type { BotWorkCard } from "./bot-work.js";
import type { Id } from "./entities.js";
import type { OutcomeLibrarySelection } from "./outcomes.js";

export type DiscussionSource = { kind:"chat"; sessionId:Id; itemId:Id } | ({ kind:"outcome"; revision:string } & OutcomeLibrarySelection);
export interface DiscussionInput {
  source: DiscussionSource;
  groupId: Id;
  postId: Id;
  targetIds: Id[];
  text: string;
  includeImage?: boolean;
}
export interface DiscussionPreview {
  revision: string;
  text: string;
  version: string;
  image?: Id;
  workspaceId: Id;
  sourceTaskId: Id;
  destinationId: Id;
}
export interface DiscussionDraft {
  taskId: Id; workspaceId: Id; sessionId: Id; botId?: Id; text: string;
}

/** The first selection anchors the card in the timeline. A post can have multiple independent replies. */
export interface GroupWorkSource { postId: Id; replyId?: Id }

export const GROUP_WORK_TEXT_MAX = 6000;

export interface GroupWorkDraft {
  /** The person's explicit choice in the manual handoff. Existing tasks retain their own settings. */
  readOnly?: boolean;
  /** The editor loaded the whole long source before the person shortened their own request. */
  originalLength?: number;
  /** One send from the composer. Bind the displayed rule, user message and any accepted summary. */
  autoStart?: "direct" | "plan";
  /** A deliberate one-click assignment from the group composer. */
  direct?: boolean;
  /** Explicitly authorize this one preview in a review-only group. */
  once?: boolean;
  /** Explicitly confirmed at preview. Applies only to a new lead from a completed group summary. */
  coordination?: "collaborate" | "relay";
  operationId: Id;
  workspaceId: Id;
  sources: GroupWorkSource[];
  text: string;
  target: { action: "lead"; botId: Id; title: string; useWorktree: boolean }
    | { action: "execute"; botId: Id; title: string }
    | { action: "local"; profileId: Id; title: string; useWorktree: boolean }
    | { action: "append"; taskId: Id };
}

export interface GroupWorkTarget {
  taskId: Id;
  workspaceId: Id;
  title: string;
  ownerId?: Id;
  owner?: string;
  sessionId?: Id;
  /** Detect a replacement while the person is composing an in-place follow-up. */
  recipientKey: string;
  blocked?: string;
}

export interface GroupWorkReceipt {
  taskId: Id;
  action: GroupWorkDraft["target"]["action"];
  state: "carded" | "queued" | "delivered" | "failed" | "unknown";
}

/** Local task status only. Never forward child reports, notes or conversations into a group message. */
export type GroupWorkStep = Pick<BotWorkCard, "taskId" | "title" | "ownerId" | "owner" | "activity" | "status" | "live"> & {
  recheck?: string;
};

export interface GroupWorkCard extends GroupWorkTarget {
  /** Current group contact, distinct from other material quoted by this card. */
  originPostId?: Id;
  /** Local display only. Never part of a post or model history. */
  openingReply?: string;
  openingCwd?: string;
  sources: GroupWorkSource[];
  receipt: GroupWorkReceipt;
  work: BotWorkCard;
  steps?: GroupWorkStep[];
  leadControl?: import("./bot-leads.js").BotLeadTermRef & { paused: boolean };
}

export interface GroupWorkBoard {
  cards: GroupWorkCard[];
  /** Sent only while choosing where to work. Not a list of projects shared with the group. */
  projects: { id: Id; name: string; eligible: Id[]; workers: Id[]; access?:Record<Id,import("./execution-permissions.js").ExecutionMode|"unavailable">;
    autoLeads?: Id[] }[];
  targets: GroupWorkTarget[];
}

export interface GroupWorkPreview {
  revision: string;
  useWorktree?: boolean;
  message: string;
  recipient: string;
  recipientKey?: string;
  botId?: Id;
  project: string;
  title: string;
  receipt?: GroupWorkReceipt;
}

export interface GroupWorkRoutes {
  "POST /api/bot-discussions/preview": { req: DiscussionInput; res: DiscussionPreview };
  "POST /api/bot-discussions/send": { req: DiscussionInput & { revision:string }; res: { postId: Id } };
  "POST /api/bot-discussions/return": { req: { groupId:Id; postId:Id; replyId:Id }; res: DiscussionDraft };
  "GET /api/bot-groups/:id/work": { req: void; res: GroupWorkBoard };
  "POST /api/bot-groups/:id/work/preview": { req: GroupWorkDraft; res: GroupWorkPreview };
  "POST /api/bot-groups/:id/work/dispatch": { req: GroupWorkDraft & { revision: string }; res: GroupWorkReceipt };
}
