import { describe, expect, it } from "vitest";
import type { Session, SessionItem } from "@amo-studio/protocol";
import type { Store } from "../store/store.js";
import { cleanPromptSuggestion, shouldSuggestForSession } from "./prompt-suggestion.js";

function session(patch: Partial<Session> = {}): Session {
  return {
    id: "sess-1",
    taskId: "task-1",
    topicId: null,
    parentId: null,
    workspaceId: "ws-1",
    kind: "main",
    runtime: "codex",
    profileId: "prof-1",
    runtimeRef: "thr-1",
    status: "idle",
    writer: "workbench",
    title: "测试",
    options: {},
    createdAt: "2026-12-07T00:00:00.000Z",
    updatedAt: "2026-12-07T00:00:00.000Z",
    archivedAt: null,
    ...patch,
  };
}

function storeWithUser(user: Extract<SessionItem, { type: "user" }> | undefined): Store {
  return {
    findItems: () => (user ? [user] : []),
  } as unknown as Store;
}

describe("shouldSuggestForSession", () => {
  it("allows active main workbench sessions", () => {
    expect(shouldSuggestForSession(session())).toBe(true);
  });

  it("skips subagents, archived sessions, non-workbench writers, active goals, and active loops", () => {
    expect(shouldSuggestForSession(undefined)).toBe(false);
    expect(shouldSuggestForSession(session({ kind: "sub" }))).toBe(false);
    expect(shouldSuggestForSession(session({ archivedAt: "2026-12-07T01:00:00.000Z" }))).toBe(false);
    expect(shouldSuggestForSession(session({ writer: "terminal-handoff" }))).toBe(false);
    expect(shouldSuggestForSession(session({ goal: { status: "active" } as unknown as Session["goal"] }))).toBe(false);
    expect(shouldSuggestForSession(session({ wake: { loop: { at: "2026-12-07T00:05:00.000Z", reason: "poll", prompt: "/loop" } } }))).toBe(false);
  });
});

describe("cleanPromptSuggestion", () => {
  it("trims text and ignores empty or delegated-task notices", () => {
    const store = storeWithUser(undefined);
    expect(cleanPromptSuggestion(store, "sess-1", "  再跑一遍单测  ")).toBe("再跑一遍单测");
    expect(cleanPromptSuggestion(store, "sess-1", "   ")).toBeNull();
    expect(cleanPromptSuggestion(store, "sess-1", null)).toBeNull();
    expect(cleanPromptSuggestion(store, "sess-1", "Delegated task finished")).toBeNull();
  });

  it("suppresses suggestions that verbatim repeat a user prompt with images", () => {
    const withImage: Extract<SessionItem, { type: "user" }> = {
      id: "item-1",
      sessionId: "sess-1",
      seq: 1,
      type: "user",
      text: "帮我看看这个界面",
      images: [{ id: "img-1", path: "/tmp/a.png" }],
      createdAt: "2026-12-07T00:00:00.000Z",
    };
    const withoutImage: Extract<SessionItem, { type: "user" }> = {
      id: "item-2",
      sessionId: "sess-1",
      seq: 2,
      type: "user",
      text: "帮我看看这个界面",
      createdAt: "2026-12-07T00:00:00.000Z",
    };
    expect(cleanPromptSuggestion(storeWithUser(withImage), "sess-1", "帮我看看这个界面")).toBeNull();
    expect(cleanPromptSuggestion(storeWithUser(withImage), "sess-1", "把按钮往左挪一点")).toBe("把按钮往左挪一点");
    expect(cleanPromptSuggestion(storeWithUser(withoutImage), "sess-1", "帮我看看这个界面")).toBe("帮我看看这个界面");
  });
});
