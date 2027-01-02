import { sessionRoutingMention, splitAnnotationRefs, splitFileRefItems, splitHandoffContext, splitRoleUpdate, withFileRefs } from "@amo-studio/protocol";
import { bindMention, mentionPosition, QUICK_COMMIT, splitMentionRefs, type MentionPick } from "../attach/mentions.js";

// Recover stable IDs from withMentionRefs, never guess by matching a current display name.
function referencePick(description: string): MentionPick | undefined {
  const topic = /^AMO 专题 (\S+)$/.exec(description);
  if (topic) return { kind: "topic", id: topic[1]! };
  const project = /^AMO 项目 ([^，]+)，文件夹 (.+)（可以用 AMO 的 project_context 查看）$/.exec(description);
  if (project) return { kind: "project", id: project[1]!, path: project[2]! };
  const task = /^AMO 任务 ([^（\s]+)(?:（.*）)?$/.exec(description);
  if (task) return { kind: "task", id: task[1]! };
  const session = /^AMO 会话 ([^，\s]+)(?:，属于任务 ([^（\s]+)(?:（.*）)?)?$/.exec(description);
  if (session) return { kind: "session", id: session[1]!, taskId: session[2] ?? null };
}

// Unwrap in reverse send order. Keep the file table until the inline tokens are restored.
export function historyText(message: string) {
  const sent = splitHandoffContext(message).text;
  const context = sent.search(/(?:^|\r?\n\r?\n)(?:\[AMO_SHARED_CONTEXT:[^\]\r\n]+\]\r?\n|本任务属于团队工单专属根 .*，执行基准 |本任务关联猩球原单。用 team_task_get )/);
  const body = context < 0 ? sent : sent.slice(0, context);
  const own = splitAnnotationRefs(splitRoleUpdate(body).text).text;
  if (/^(?:【画布回答】专题「|(?:Git Review |文件)批注：我看了)/.test(own)) return null;
  const files = splitFileRefItems(own);
  const { text, names, commit } = splitMentionRefs(files.text);
  const picks = new Map<string, MentionPick>();
  const routing = sessionRoutingMention(files.text);
  if (routing) picks.set(routing.tag, { kind: "routing", id: routing.id });
  const commitAt = mentionPosition(text, QUICK_COMMIT);
  if (commit && commitAt >= 0) picks.set(QUICK_COMMIT, bindMention({ kind: "commit", push: commit.push }, commitAt, true));
  for (const [name, description] of names) {
    const pick = referencePick(description);
    if (pick && mentionPosition(text, name) >= 0) picks.set(name, pick);
  }
  return { text: withFileRefs(text, files.refs), picks };
}
