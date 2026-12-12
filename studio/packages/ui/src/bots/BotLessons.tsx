import { useState } from "react";
import type { BotLesson, StudioBot, Workspace } from "@amo-studio/protocol";
import { IconChevronDown, IconRead } from "../chat/icons.js";
import { call, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { relativeTime } from "../lib/status.js";
import { showToast } from "../lib/toast.js";

const EMPTY: readonly BotLesson[] = [];

function projectName(workspaces: readonly Workspace[], id: string): string {
  return workspaces.find((workspace) => workspace.id === id)?.name ?? "已移除的工程";
}

/** The tag, the source line and the write button of a lesson, by its kind. */
export function lessonText(lesson: BotLesson, workspaces: readonly Workspace[]) {
  const projects = (lesson.workspaceIds ?? []).map((id) => projectName(workspaces, id));
  const card = lesson.taskTitle ? `来自卡「${lesson.taskTitle}」的交付 · 已验收` : "来自已验收的交付";
  if (lesson.kind === "project") return {
    tag: `本工程 · ${projects[0] ?? "未知工程"}`, write: "写入工程笔记", hint: "追加到这个工程的工程笔记",
    source: lesson.reason ? `${card}。${lesson.reason}` : card,
  };
  if (lesson.kind === "promote") return {
    tag: "建议提为通用", write: "写入通用经验", hint: "追加到 MEMORY.md",
    source: `${projects.join("、")} 的工程笔记里都出现过，建议提到通用经验`,
  };
  return { tag: "通用", write: "写入通用经验", hint: "追加到 MEMORY.md", source: card };
}

/**
 * Bot 持卡 step 5c (2026-12-11): the 待确认经验 section of a Bot's home page (plans/bot-card-holder.md 跨工程的经验). What an
 * accepted delivery left for MEMORY.md, what its project note could not take, and lines seen in two project notes wait
 * here; nothing is written until the person picks 写入. Hidden while there is nothing to confirm.
 */
export function BotLessonSection({ link, bot, workspaces }: { link: HostLink; bot: StudioBot; workspaces: readonly Workspace[] }) {
  const [rows, , reload] = useLiveResource({
    initial: EMPTY,
    load: () => call(link, "GET /api/bots/:id/lessons", { id: bot.id }),
    reloadOn: (event) => event.type === "bots.changed",
    reloadDelay: 150,
  }, [link.url, link.token, bot.id]);
  const [busy, setBusy] = useState<string>();
  async function settle(lesson: BotLesson, action: "adopt" | "dismiss") {
    setBusy(lesson.id);
    try {
      await call(link, "POST /api/bots/:id/lessons/:lessonId/:action", { id: bot.id, lessonId: lesson.id, action });
      showToast({ text: action === "adopt" ? (lesson.kind === "project" ? "已写入工程笔记" : "已写入 MEMORY.md") : "已丢掉这条经验" });
    } catch (error) { showToast({ text: error instanceof Error ? error.message : String(error), error: true }); }
    finally { setBusy(undefined); reload(); }
  }
  if (!rows.length) return null;
  return <details className="bot-workspace-section" open>
    <summary><IconChevronDown />待确认经验<span>{rows.length}</span></summary>
    {rows.map((lesson) => {
      const text = lessonText(lesson, workspaces);
      return <article key={lesson.id} className="bot-suggestion bot-lesson" aria-label={`待确认经验：${text.tag}`}>
        <header><IconRead /><strong><span className="bot-lesson-tag" data-kind={lesson.kind}>{text.tag}</span></strong><time dateTime={lesson.updatedAt}>{relativeTime(lesson.updatedAt)}</time></header>
        <p className="bot-lesson-text">{lesson.text}</p>
        <p>{text.source}</p>
        <div className="bot-suggestion-actions">
          <button type="button" className="btn-primary small" disabled={!!busy} title={text.hint} onClick={() => void settle(lesson, "adopt")}>{text.write}</button>
          <button type="button" className="btn-ghost small" disabled={!!busy} title="不写入，直接丢掉这条" onClick={() => void settle(lesson, "dismiss")}>丢掉</button>
        </div>
      </article>;
    })}
  </details>;
}
