import type { Id, Session, SessionItem, SessionOptions, SessionRuntime } from "@amo-studio/protocol";
import type { Store } from "../store/store.js";

export interface HandoffDigestMeta {
  sessionId: Id;
  fromRuntime: SessionRuntime;
  fromLabel: string;
  fromModel?: string;
  toRuntime: SessionRuntime;
  toLabel: string;
  toModel?: string;
  cwd: string;
  isolatedCwd?: boolean;
  budgetChars?: number;
}

export interface HandoffDigest {
  text: string;
  digestChars: number;
  initialRequest: boolean;
  recentTurns: number;
  editedFiles: number;
  omittedTurns: number;
}

/** The caller supplies all policy checks, including when an adapter is used without a router. */
export interface RuntimePolicy {
  newChatOptions(store: Store, task: Id | null, profile: Id, runtime: string, options?: SessionOptions): SessionOptions;
  updatedChatOptions(store: Store, session: Session, options: SessionOptions): SessionOptions;
  isReadOnlyTask(store: Store, task: Id | null, runtime: string, options: SessionOptions): boolean;
  assignmentPermission(store: Store, task: Id | null): string | undefined;
  taskExecutor(store: Store, task: Id | null): { prompt: string } | undefined;
  isBotTask(store: Store, task: Id | null): boolean;
  isBotHome(store: Store, session: Id): boolean;
  codexHomeChange(store: Store, session: Session): { workspaceId: Id; cwd: undefined; options: SessionOptions } | undefined;
  botTaskInstructions(store: Store, task: Id | null): string | undefined;
  botSessionPrompt(store: Store, session: Id): string | undefined;
  botSessionPromptKey(id: Id): string;
  withBotContextGuidance(prompt?: string): string;
  botPromptText(store: Store, session: Id, task: Id | null, itemIds: readonly Id[], text: string): string;
  replaceWorktreeInstructions(prompt: string | undefined, instructions: string): string;
  sessionWorktreeInstructions(store: Store, task: Id | null, cwd?: string, managedPeer?: boolean): string;
  buildHandoffDigest(items: readonly SessionItem[], meta: HandoffDigestMeta): HandoffDigest;
  agentCommandProblem(store: Store, cwd?: string, command?: string | null): string | undefined;
  guardAgentShell(store: Store, cwd: string | undefined, env: NodeJS.ProcessEnv): void;
  codexAgentShell(store: Store, cwd?: string): Record<string, string>;
  recordInitialPendingSegment(store: Store, session: Session): void;
  captureSessionGitBase(store: Store, session: Session): Promise<string | null>;
}
