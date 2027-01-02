/** A choice records the person's editing basis. It never changes workflow review state. */
export interface OutcomeView {
  tab: string;
  scrollY: number;
  width: number;
  height: number;
  resources: string[];
}
export interface OutcomeSource {
  taskId: string;
  path: string;
  versionId?: string;
  sessionId?: string;
}
export interface OutcomeVersion {
  id: string;
  at: string;
  kind: "image" | "markdown" | "html";
  resultId?: string;
  decision?: "use" | "reject";
  reason?: string;
  keep?: string;
  view?: OutcomeView;
  thumbnail?: string;
  removed?: boolean;
  selected?: boolean;
  references: string[];
}
export interface OutcomeGroup {
  taskId: string;
  title: string;
  project: string;
  workspaceId: string;
  path: string;
  currentAt?: string;
  versions: OutcomeVersion[];
}
export interface OutcomePreview {
  source: OutcomeSource;
  version: OutcomeVersion;
  revision: string;
  image?: string;
  text?: string;
}
export interface OutcomeChoice {
  source: OutcomeSource;
  revision: string;
  decision: "use" | "reject";
  reason: string;
  keep: string;
  view?: OutcomeView;
  capture?: string;
  thumbnail?: string;
}
export interface OutcomeTransfer {
  taskId: string;
  versionId: string;
  botId?: string;
  /** New Bot tasks only. Continuing an existing session keeps its original permission. */
  readOnly?: boolean;
  title?: string;
  text: string;
  operationId: string;
}
export interface OutcomePlan {
  revision: string;
  target: string;
  text: string;
  attachments: string[];
  excluded: string[];
}
export interface OutcomeReceipt { taskId: string; status: string }

export const OUTCOME_LIBRARY_KINDS = ["文档", "原型", "图片", "代码记录", "链接", "结论", "交付"] as const;
export type OutcomeLibraryKind = typeof OUTCOME_LIBRARY_KINDS[number];
export interface OutcomeLibraryScope { workspaceId: string; taskId?: string }
export interface OutcomeLibraryQuery extends OutcomeLibraryScope {
  text?: string;
  kind?: OutcomeLibraryKind;
  kinds?: OutcomeLibraryKind[];
  excludeKinds?: OutcomeLibraryKind[];
  selectedOnly?: boolean;
  offset?: number;
}
export interface OutcomeLibraryCounts {
  all: number;
  selected: number;
  byKind: Record<OutcomeLibraryKind, number>;
}
export interface OutcomeLibraryEntry {
  id: string;
  taskId: string;
  taskTitle: string;
  sessionId?: string;
  title: string;
  kind: OutcomeLibraryKind;
  thumbnail?: string;
  imageFile?: string;
  at: string;
  version: string;
  path?: string;
}
export interface OutcomeLibrarySelection { workspaceId: string; taskId: string; entryId: string }
export interface OutcomeWindowTarget extends OutcomeLibrarySelection { orderedIds: string[] }
export type OutcomeReferenceRequest = OutcomeLibrarySelection & { targetTaskId: string; targetSessionId?: string; revision: string };
export interface OutcomeLibraryPreview {
  entry: OutcomeLibraryEntry;
  revision: string;
  text?: string;
  image?: string;
  html?: string;
  file?: string;
  /** Exact recorded change. Its patch is in text, never read from the live checkout. */
  edit?: Omit<import("./entities.js").FileDiff, "diff">;
  currentFile?: string;
  url?: string;
}
export interface OutcomeDraftTarget { taskId: string; taskTitle: string; sessionId?: string; sessionTitle?: string }
/** A single insertion of a frozen version. A later insertion owns a different id, even in the same task. */
export interface OutcomeDraftPin { id: string; sourceTaskId: string; versionId: string; targetTaskId: string }

export interface OutcomeRoutes {
  "POST /api/outcomes/library": { req: OutcomeLibraryQuery; res: { entries: OutcomeLibraryEntry[]; total: number; counts?: OutcomeLibraryCounts } };
  "POST /api/outcomes/library/preview": { req: OutcomeLibrarySelection; res: OutcomeLibraryPreview };
  "POST /api/outcomes/library/targets": { req: OutcomeLibrarySelection; res: OutcomeDraftTarget[] };
  "POST /api/outcomes/library/reference": { req: OutcomeReferenceRequest;
    res: { workspaceId: string; sessionId?: string; taskId: string; text: string; image?: string; file?: string; url?: string; pin?: OutcomeDraftPin } };
  "POST /api/outcomes/library/finish-draft": { req: OutcomeDraftPin & { sent: boolean }; res: { ok: true } };
  "POST /api/outcomes/library/conclusion": { req: OutcomeLibraryScope & { taskId: string; title: string; text: string }; res: OutcomeLibraryEntry };
  "POST /api/outcomes/list": { req: { workspaceId?: string; botId?: string; taskId?: string; resultId?: string }; res: OutcomeGroup[] };
  "POST /api/outcomes/preview": { req: OutcomeSource; res: OutcomePreview };
  "POST /api/outcomes/choose": { req: OutcomeChoice; res: OutcomeVersion };
  "POST /api/outcomes/change": { req: { taskId: string; versionId: string; action: "unselect" | "clean"; revision?: string; noLocalDraft?: boolean }; res: { revision: string; message: string; blocked: boolean } };
  "POST /api/outcomes/plan": { req: OutcomeTransfer; res: OutcomePlan };
  "POST /api/outcomes/continue": { req: OutcomeTransfer & { revision: string }; res: OutcomeReceipt };
}
