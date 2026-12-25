import type { Id, Session } from "@amo-studio/protocol";
import type { Store } from "../store/store.js";

/** Prompt sent to Codex `thread/sample` after a completed turn to predict the user's next message. */
export const CODEX_PROMPT_SUGGESTION_PROMPT =
  "Predict the next message the user will send in this conversation. Reply with only that message, written as the user would type it in the same language as the conversation, in under 20 words. Do not use tools. If there is no clear next step, reply with nothing.";

const MAX_SUGGESTION_CHARS = 500;

/** Only offer next-prompt suggestions on live interactive sessions where a person is typing. */
export function shouldSuggestForSession(session: Session | undefined): boolean {
  if (!session || session.archivedAt) return false;
  if (session.kind === "sub") return false;
  if (session.writer !== "workbench") return false;
  if (session.goal?.status === "active") return false;
  if (session.wake?.loop) return false;
  return true;
}

/**
 * Normalizes a predicted next prompt and filters out noise:
 * - empty strings
 * - Codex imitating delegated-task wake notices
 * - suggestions that verbatim repeat the latest user prompt when it carried images (accepting would drop attachments)
 */
export function cleanPromptSuggestion(store: Store, sessionId: Id, raw: string | null | undefined): string | null {
  const text = raw?.trim();
  if (!text) return null;
  if (/^Delegated task\b/i.test(text)) return null;
  const lastUser = store.findItems(sessionId, "user", {}, { newest: true, limit: 1 })[0];
  if (lastUser?.type === "user" && lastUser.images?.length && lastUser.text.trim().toLowerCase() === text.toLowerCase()) {
    return null;
  }
  return text.slice(0, MAX_SUGGESTION_CHARS);
}
