import { composeGitReviewMessage, isSessionChangesScope, isSessionGitRange, sortComments, type GitReviewComment, type Id, type SessionChangesResponse } from "@amo-studio/protocol";
import type { FeatureHost } from "../../core/feature.js";
import { HostError } from "../../core/shared.js";
import type { SendMode } from "../../runtime/runtime.js";
import { LocalGitReview } from "./local.js";
import { rehearse } from "./rehearsal.js";
import { readSessionChanges } from "../repository/session-changes.js";

/** Task rehearsal, recorded session changes and returning drafts need the Studio session service. */
export class GitReviewFeature extends LocalGitReview {
  constructor(private readonly studio: FeatureHost<"sessions">) { super(studio); }

  rehearsal(workspaceId: Id, taskId: string, worktree?: string | null) {
    return this.git(() => rehearse(this.store, workspaceId, this.directory(workspaceId, worktree), taskId));
  }

  sessionChanges(sessionId: Id, scope?: unknown, gitRange?: unknown): Promise<SessionChangesResponse> {
    const s = scope === undefined || scope === null || scope === "" ? "session" : isSessionChangesScope(scope) ? scope : (() => {
      throw new HostError("bad_request", `unknown scope ${String(scope)}`);
    })();
    const r = gitRange === undefined || gitRange === null || gitRange === "" ? "working" : isSessionGitRange(gitRange) ? gitRange : (() => {
      throw new HostError("bad_request", `unknown gitRange ${String(gitRange)}`);
    })();
    return this.git(() => readSessionChanges(this.store, sessionId, { scope: s, gitRange: r }));
  }

  async send(workspaceId: Id, sessionId: unknown, ids?: unknown): Promise<{ mode: SendMode; sent: GitReviewComment[] }> {
    const ws = this.requireWorkspace(workspaceId);
    if (typeof sessionId !== "string" || !sessionId) throw new HostError("bad_request", "sessionId is required");
    const session = this.studio.requireSession(sessionId);
    if (session.archivedAt) throw new HostError("read_only", "the session is archived");
    if (ids !== undefined && !(Array.isArray(ids) && ids.every((x) => typeof x === "string"))) throw new HostError("bad_request", "ids must be a list of comment ids");
    const wanted = ids ? new Set(ids as string[]) : null;
    const drafts = sortComments(this.comments(workspaceId).filter((c) => c.state === "draft" && (!wanted || wanted.has(c.id))));
    if (!drafts.length) throw new HostError("bad_request", "no comments to send");
    const result = await this.studio.sessions.sendMessage(session.id, composeGitReviewMessage(drafts, ws.name), [], [], { fromPerson: true });
    const at = new Date().toISOString();
    const sent = drafts.map((c) => {
      const next: GitReviewComment = { ...c, state: "sent", sessionId: session.id, sentAt: at, updatedAt: at };
      this.store.putReviewComment(next);
      return next;
    });
    return { mode: result.mode, sent };
  }
}
