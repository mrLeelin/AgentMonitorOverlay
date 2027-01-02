import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { MailMessage, MailRecipient } from "@amo-studio/protocol";
import { MailPanel } from "./MailPanel.js";

function render(recipients: MailRecipient[], fromSessionId: string | null = null, origins?:MailMessage["origin"][]) {
  const mail = recipients.map((to, i): MailMessage => ({
    id: String(i), to, fromSessionId, fromTaskId: null, state: "unread",origin:origins?origins[i]:fromSessionId?undefined:"relay",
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

it("keeps authorship when the words are identical, including legacy records",()=>{
  const task={kind:"task",taskId:"same"} as const;
  const mixed=render([task,task,task],null,["relay","dispatch","person"]);
  expect(mixed.match(/data-testid="mail-card"/g)).toHaveLength(3);
  for(const label of ["传话回执","派工回执","本人留言"]) expect(mixed).toContain(label);
  const legacy=render([task,task,task],null,[undefined,"plane-requester","manager"]);
  expect(legacy).toContain("来源未标注");
  expect(legacy).toContain("猩球原单发起人");
  expect(legacy).toContain("直属主控");
  expect(legacy).not.toContain("传话回执");
});
