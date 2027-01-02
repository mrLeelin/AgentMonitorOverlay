import type { DeskCommand, DirectDirectory, DirectBotPage, DirectPost, DirectWorkflow } from "./device-desk.js";
import type { QuestionAnswer, QuestionPrompt } from "./questions.js";
import type { FileDiff, SessionKind, SessionStatus, ToolStatus } from "./entities.js";

/** The first five grants retain their original meanings. Older clients never opt into the extended projection. */
export type DeviceRight = "send" | "create" | "stop" | "approve" | "files" | "details" | "documents" | "manage" | "organize" | "dispatch" | "configureBots" | "reviewWork" | "upload" | "source" | "screen" | "board" | "reading";
export interface DeviceTuning {model?:string;effort?:string;fast?:boolean}
export interface DeviceModel {id:string;label:string;efforts:string[];defaultEffort?:string;isDefault?:boolean;fast?:boolean}
export interface DeviceGrant {
  mode?: "selected" | "personal";
  workspaceId: string;
  profileId: string;
  extraWorkspaces?: string[];
  extraProfiles?: string[];
  rights: DeviceRight[];
}
export interface DevicePeer { id: string; name: string; address: string; check: string }
export type MobileCommand =
  | {type:"search";query:string;before?:number}
  | {type:"context";session:string;item:string}
  | {type:"reading";session:string;item?:string}
  | {type:"files"|"source"|"git"|"diff";workspace:string;path:string}
  | {type:"canvas";topic:string}
  | {type:"comment";topic:string;node:string;text:string;requestId:string}
  | {type:"screen";ticket:string;start?:boolean}
  | {type:"upload";token:string;offset:number;name:string;mime:string;data:string};
export type ReadingSpot={item:string;session:string;time:number;origin:"phone"|"desktop"};
export type MobileCard={id:string;title:string;x:number;y:number;task?:string;group?:string;links:string[]};
export interface DeviceState {
  screenRequests?:{peer:string;ticket:string}[];
  name: string; addresses: string[]; address?: string;
  invitation?: { link: string; code: string; expires: number };
  offer?: { link:string; version:string; sha256:string; expires:number; downloads:number };
  pending?: Omit<DevicePeer, "check"> & { expires: number };
  trusted: (DevicePeer & DeviceGrant)[];
  peers: DevicePeer[];
}
export type DeviceChange =
  | {op:"shareWindow";id:string;ticket:string;image?:string}
  | { op: "enable"; address: string }
  | { op: "disable" | "invite" | "cancel" | "offer" | "withdraw" }
  | { op: "allow"; id: string; grant: DeviceGrant; personalConfirmed?: boolean; check: string }
  | { op: "edit"; id: string; grant: DeviceGrant; personalConfirmed?: boolean }
  | { op: "relocate"; id: string; address: string }
  | { op: "forget" | "revoke"; id: string }
  | { op: "pair"; address: string; pin?: string; code: string; name: string };

export type RemoteAction =
  | {op:"mobile";command:MobileCommand}
  | { op: "receipt"; checkId: string }
  | { op: "list"; edition?: 2; directory?: boolean; focus?: boolean; watch?:{since:number;scope:string} }
  | { op:"models";profileId:string;sessionId?:string }
  | { op:"setModel";sessionId:string;profileId:string;previousProfileId:string;options:DeviceTuning;requestId:string }
  | { op: "desk"; command: DeskCommand; requestId?: string }
  | { op: "history"; sessionId: string; focusItem?:string; before?: number; after?: number; edition?: 2 }
  | { op: "create"; text: string; options?:DeviceTuning; requestId: string; title?: string; workspaceId?: string; profileId?: string; topicId?: string }
  | { op: "start"; taskId: string; options?:DeviceTuning; profileId: string; text: string; requestId: string }
  | { op: "rename"; sessionId: string; title: string; requestId: string }
  | { op: "archive"; sessionId: string; archived: boolean; requestId: string }
  | { op: "send"; upload?:string; sessionId: string; text: string; requestId: string }
  | { op: "stop"; sessionId: string; requestId: string }
  | { op: "approve"; sessionId: string; itemId: string; decision: "accept" | "decline"; requestId: string }
  | { op: "answer"; inlineScope?:string; sessionId: string; itemId: string; answers: QuestionAnswer[]; requestId: string }
  | { op: "review"; sessionId: string; itemId: string; decision: "approve" | "revise" | "dismiss"; feedback?: string; requestId: string }
  | { op: "image"; sessionId: string; itemId: string; index: number }
  | { op: "document"; sessionId: string; itemId: string; index: number; offset: number; sha256?: string }
  | { op: "appUpdate"; offset?: number; sha256?: string };
export interface DeviceOption { id: string; name: string; common?:boolean; bots?:boolean; unavailable?:boolean; runtime?:string; description?:string }
export interface DeviceCatalog {
  projects: DeviceOption[];
  profiles: DeviceOption[];
  topics: (DeviceOption & { workspaceIds: string[]; explicit?:string[] })[];
}
export interface DeviceSession {
  requests?: {id:string;type:"approval"|"question";reply?:string;prompt?:string}[];
  lastActivity?:string; startedAt?:string;
  endedAt?: string | null;
  id: string; title: string; name: string; status: SessionStatus; updatedAt: string;
  taskId?: string; profileId?: string; workspaceId?: string; kind?: SessionKind; parentId?: string; archived?: boolean;
  topicId?:string; botId?:string; tuning?:DeviceTuning;
  readonly?: boolean; topic?: string; snippet?: string; waiting?: "approval" | "question";
}
export interface DeviceDocument { name: string; label: string; index: number }
export interface DeviceChunk {
  name: string; mime: string; size: number; sha256: string; offset: number; content: string;
  versionCode?: number; versionName?: string;
}
export interface DeviceMessage {
  id: string; seq: number; type: "user" | "agent" | "approval" | "question" | "error" | "notice" | "operation" | "subagent" | "compaction" | "turn";
  text: string; time: string; images?: number; pending?: boolean; questions?: QuestionPrompt[];
  state?: string; plan?: boolean; streaming?: boolean; childId?: string; documents?: DeviceDocument[];
  operation?: { name: string; input?: string; output?: string; status: ToolStatus; exitCode?: number | null; durationMs?: number; files?: FileDiff[] };
  usage?: { input: number; output: number; duration?: number };
}
export interface DeviceResult {
  groupChat?: import("./device-desk.js").DeviceGroupChat;
  groupPreview?: import("./device-desk.js").DeviceGroupPreview;
  groupReceipt?: import("./bot-group-work.js").GroupWorkReceipt;
  /** History only. Commands and new model input need the task's own computer. Delivery review is independent. */
  desktopExecutionOnly?: true;
  mobileTools?:boolean;spot?:ReadingSpot;screenState?:"waiting"|"denied"|"ready";
  hits?:{session:string;item:string;text:string;time:string}[];
  entries?:{name:string;directory:boolean;state?:string}[];content?:string;board?:MobileCard[];
  eventSeq?:number; gap?:boolean;
  missed?:{seq:number;session:string;label:string;at:string}[];
  confirmed?:boolean; focusSnapshot?:boolean;
  modelPicker?:boolean; choices?:{models:DeviceModel[];defaultFast?:boolean};
  directory?:DirectDirectory; entityId?:string; bot?:DirectBotPage; posts?:DirectPost[]; workflow?:DirectWorkflow;
  name: string; project: string; model: string; rights: DeviceRight[];
  sessions?: DeviceSession[]; messages?: DeviceMessage[]; outstanding?: DeviceMessage[]; older?: boolean; sessionId?: string; image?: string;
  edition?: 2; catalog?: DeviceCatalog; chunk?: DeviceChunk; more?: boolean; cursor?: number; scope?: string;
}
export interface DeviceRoutes {
  "POST /api/devices/reading": {req:{session:string;item?:string};res:{enabled:boolean;spot?:ReadingSpot}};
  "GET /api/devices": { req: void; res: DeviceState };
  "POST /api/devices": { req: DeviceChange; res: DeviceState };
  "POST /api/devices/command": { req: { id: string; action: RemoteAction }; res: DeviceResult };
}
