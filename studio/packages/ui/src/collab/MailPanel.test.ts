import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { MailMessage, MailRecipient } from "@amo-studio/protocol";
import { MailPanel } from "./MailPanel.js";

function render(recipients: MailRecipient[], fromSessionId: string | null = null) {
  const mail = recipients.map((to, i): MailMessage => ({
    id: String(i), to, fromSessionId, fromTaskId: null, state: "unread",
    text: "传话已送达", createdAt: "2026-01-01T00:00:00Z", handledAt: null,
  }));
  return renderToStaticMarkup(createElement(MailPanel, {
    mail, sessions: [], tasks: [], current: null, busy: false, onForward() {}, onDismiss() {},
  }));
}

it("groups duplicate receipts within one topic but keeps other topics separate", () => {
  const a = { kind: "topic", topicId: "a" } as const;
  const html = render([a, a, { kind: "topic", topicId: "b" }]);
  expect(html.match(/data-testid="mail-card"/g)).toHaveLength(2);
  expect(html).toContain("同类合并 ×2");
  expect(html).not.toContain("同类合并 ×3");
});

it("keeps equal IDs across recipient kinds separate and never merges agent messages", () => {
  const task = { kind: "task", taskId: "same" } as const;
  const html = render([task, { kind: "session", sessionId: "same" }, { kind: "topic", topicId: "same" }]);
  expect(html.match(/data-testid="mail-card"/g)).toHaveLength(3);
  expect(render([task, task], "sender").match(/data-testid="mail-card"/g)).toHaveLength(2);
});
