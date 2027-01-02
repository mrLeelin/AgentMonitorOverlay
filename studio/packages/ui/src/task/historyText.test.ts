import { expect, test } from "vitest";
import { composeAnnotationRefs, composeRoleUpdate, withFileRefs } from "@amo-studio/protocol";
import { historyText } from "./historyText.js";
import { bindMention, withMentionRefs, type MentionPick } from "../attach/mentions.js";

test.each([true, false])("older messages preserve session IDs and quick commit push=%s", push => {
  const text = "@工作 @工作2 @快速提交";
  const picks = new Map<string, MentionPick>([["快速提交", bindMention({ kind: "commit", push }, text.indexOf("@快速提交"))], ["工作", { kind: "session", id: "s1", taskId: "task-a" }], ["工作2", { kind: "session", id: "s2", taskId: null }]]);
  const recalled = historyText(withMentionRefs(text, picks))!;
  expect(recalled.text).toBe(text);
  expect(recalled.picks.get("工作")).toEqual(picks.get("工作"));
  expect(recalled.picks.get("工作2")).toEqual(picks.get("工作2"));
  expect(recalled.picks.get("快速提交")).toMatchObject({ kind: "commit", push, binding: { recalled: true } });
  expect(withMentionRefs(recalled.text, recalled.picks)).not.toContain("git pull");
});

test("recalled routing mentions carry the original ID even with file references and role updates", () => {
  const text = "请开子会话 @派工组·排查";
  const picks = new Map<string, MentionPick>([["派工组·排查", { kind: "routing", id: "group-debug" }]]);
  const files = ["C:/project/a.ts"];
  const message = composeRoleUpdate(withFileRefs(withMentionRefs(text, picks), files), ["变更"]);
  expect(historyText(message)).toEqual({ text: withFileRefs(text, files), picks });
});

test("history removes AMO context in reverse order while preserving typed mentions and files", () => {
  const context = "[AMO_SHARED_CONTEXT:abc]\n共同需求轻量引用。\n{}";
  const files = ["C:/project/a.ts"];
  const input = withFileRefs("看看 @任务甲\n\n提到的任务：\n- @任务甲：task-a", files);
  const annotated = composeAnnotationRefs(input, [{ n: 1, quote: "引用", note: "备注" }]);
  expect(historyText(composeRoleUpdate(annotated, ["更新"]) + "\n\n" + context)?.text).toBe(withFileRefs("看看 @任务甲", files));
  expect(historyText(context)?.text).toBe("");
  expect(historyText("说明 [AMO_SHARED_CONTEXT:abc] 的意思")?.text).toBe("说明 [AMO_SHARED_CONTEXT:abc] 的意思");
});
