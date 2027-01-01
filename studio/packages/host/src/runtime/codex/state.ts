import type { codex, Id, ModelProfile, QuestionPrompt, Session, TurnRequest } from "@amo-studio/protocol";
import type { RuntimeCore } from "../runtime.js";
import type { CodexRpcClient, ServerRequest } from "./rpc-client.js";
import type { CodexServerHandle } from "./server-manager.js";
import type { CodexTurnClock } from "./turn-clock.js";

// What the Codex runtime keeps per session and per pending request (stage 16 split out of codex-runtime.ts), and what
// its parts (events, asks) use of it.

export interface SessionState {
  /** Only until first output. A matching native user echo binds the attempt to its turn. */
  failover?: { clientId: string; turnId?: string; retry: boolean; preparing?: boolean; next: (reason: string) => boolean };
  activeTurnId: string | null;
  /** codex item id -> our item id */
  items: Map<string, Id>;
  /** streaming text per codex item id (agent messages, reasoning) */
  text: Map<string, string>;
  /** codex turn id -> our turn item id */
  turns: Map<string, Id>;
  /** reasoning items: which stream they show (summary or raw content) and when they started */
  reasoning: Map<string, { channel?: "summary" | "content"; startedAt: number }>;
  /**
   * Turns in review mode (review/start). Their items carry the review's own turn id, which is also what turn/completed
   * names, while turn/started names another one with it as `rootTurnId` (Codex 0.162; spikes/s12-e-codex-cli.mjs).
   */
  reviewTurns: Set<string>;
  /** thread/compact/start ran and its turn is not over: Codex takes no turn/steer in it (activeTurnNotSteerable, 2026-11-17). */
  compacting: boolean;
  /**
   * thread/resume reported the thread active but named no turn in progress (a Host that took over a running app-server):
   * the turn is confirmed again (thread/read) before anything acts on activeTurnId. Cleared by turn/started and turn/completed.
   */
  unconfirmedActive: boolean;
  /** Counts turn/started and turn/completed: a restore that finished after one saw an older state and leaves activeTurnId to the events. */
  turnEvents: number;
  /** notice key -> its item, for the turn in progress (repeats update the row) */
  notices: Map<string, Id>;
  /** The turn whose item shows a retry (cleared when the model answers). */
  retrying: string | null;
  /** Monotonic timestamps are local to the observing process, never checkpointed. */
  clock?: CodexTurnClock;
  /** The RPC response can arrive before the turn/started notification. */
  acknowledged?: { turnId: string; request: TurnRequest };
  /**
   * Messages Studio shows already and Codex has not echoed yet (立即发送, 2026-11-02), by the clientUserMessageId they
   * went with: `steer` — steered into the running turn, not read yet (`waiting`); Codex drops such input when the turn
   * ends first, so Studio sends it again as the next turn. `start` — a turn 重新发送 started for a message shown before.
   * The echo (`userMessage` with that clientId) settles the row instead of adding one.
   */
  sent: Map<string, { itemId: Id; kind: "steer" | "start"; input: codex.v2.UserInput[]; received?: (turnItemId: Id) => void;
    report?: { threadId: Id; turnId: Id; handle: CodexServerHandle } }>;
}

export function newSessionState(): SessionState {
  return { activeTurnId: null, items: new Map(), text: new Map(), turns: new Map(), reasoning: new Map(), reviewTurns: new Set(), compacting: false, unconfirmedActive: false, turnEvents: 0, notices: new Map(), retrying: null, sent: new Map() };
}

export interface PendingApproval {
  turnId?: string;
  executionScope?: string;
  commandScope?: string;
  /** `elicitation`: an MCP server asking before a tool runs (answered with an action, not a decision). */
  kind: "approval" | "elicitation";
  sessionId: Id;
  itemId: Id;
  approvalId: Id;
  profileId: string;
  requestId: ServerRequest["id"];
  threadId: string;
  client: CodexRpcClient;
  claimed?: true;
}

/** request_user_input or an MCP form waiting for the person (a `question` item). */
export interface PendingQuestion {
  kind: "input" | "form";
  sessionId: Id;
  itemId: Id;
  profileId: string;
  requestId: ServerRequest["id"];
  threadId: string;
  client: CodexRpcClient;
  questions: QuestionPrompt[];
}

export type ThreadLike = { id: string; forkedFromId?: string | null; parentThreadId?: string | null; modelProvider?: string; cwd?: string };

export const ELICITATION = "mcpServer/elicitation/request";
export const USER_INPUT = "item/tool/requestUserInput";
/** Tied to one durable user row, even across a timed-out RPC or observer handover. */
export const ASYNC_ANSWER_CLIENT = "i-async-answer-";
export const isApprovalMethod = (method: string) => method.endsWith("requestApproval") || method === "applyPatchApproval" || method === "execCommandApproval" || method === ELICITATION;

export const approvalKey = (sessionId: Id, approvalId: string) => `${sessionId}:${approvalId}`;

/** The turn a turn event belongs to: a review's follow-up turn counts as the review's own (see reviewTurns). */
export function turnKey(st: { reviewTurns: Set<string> }, turn: { id: string; rootTurnId?: string | null }): string {
  return turn.rootTurnId && turn.rootTurnId !== turn.id && st.reviewTurns.has(turn.rootTurnId) ? turn.rootTurnId : turn.id;
}

/** What the parts of the Codex runtime (stage 16: events, asks) use of it. */
export interface CodexCore extends RuntimeCore {
  sessionState(id: Id): SessionState;
  /** The session's state if it has any yet (never made by asking). */
  knownState(id: Id): SessionState | undefined;
  /** The session whose thread this is. */
  findByThread(threadId: string): Session | undefined;
  handleFor(profileId: Id, sessionId: Id): Promise<CodexServerHandle>;
  profile(id: Id): ModelProfile;
}
