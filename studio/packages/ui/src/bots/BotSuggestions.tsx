import { useState, type ReactNode } from "react";
import type { BotSuggestion, StudioBot } from "@amo-studio/protocol";
import { IconChevronDown, IconSparkle } from "../chat/icons.js";
import { call, type HostLink } from "../host/client.js";
import { useLiveResource } from "../host/live.js";
import { relativeTime } from "../lib/status.js";
import { showToast } from "../lib/toast.js";

const EMPTY: readonly BotSuggestion[] = [];

/** The message a suggestion prefills: what to do, with what it points at. */
export function suggestionDraft(suggestion: BotSuggestion): string {
  return suggestion.links?.length ? `${suggestion.action}\n\n相关：\n${suggestion.links.join("\n")}` : suggestion.action;
}

/**
 * 主动发现待办 (2026-12-10): the 建议 section of a Bot's home page. What the Bot filed with bot_suggest comes first; adopting
 * prefills a new chat (the person still sends it), dismissing hides it and the same title for two weeks. `children` are
 * the fixed starters that were here before.
 */
export function BotSuggestionSection({ link, bot, onAdopt, children }: { link: HostLink; bot: StudioBot; onAdopt(text: string): void; children: ReactNode }) {
  const [rows, , reload] = useLiveResource({
    initial: EMPTY,
    load: () => call(link, "GET /api/bots/:id/suggestions", { id: bot.id }),
    reloadOn: (event) => event.type === "bots.changed",
    reloadDelay: 150,
  }, [link.url, link.token, bot.id]);
  const [busy, setBusy] = useState<string>();
  async function settle(suggestion: BotSuggestion, action: "adopt" | "dismiss") {
    setBusy(suggestion.id);
    try {
      await call(link, "POST /api/bots/:id/suggestions/:suggestionId/:action", { id: bot.id, suggestionId: suggestion.id, action });
      if (action === "adopt") onAdopt(suggestionDraft(suggestion));
    } catch (error) { showToast({ text: error instanceof Error ? error.message : String(error), error: true }); }
    finally { setBusy(undefined); reload(); }
  }
  return <details className="bot-workspace-section" open>
    <summary><IconChevronDown />建议{!!rows.length && <span>{rows.length}</span>}</summary>
    {rows.map((suggestion) => <article key={suggestion.id} className="bot-suggestion" aria-label={suggestion.title}>
      <header><IconSparkle /><strong>{suggestion.title}</strong><time dateTime={suggestion.updatedAt}>{relativeTime(suggestion.updatedAt)}</time></header>
      <p>{suggestion.reason}</p>
      {/* What 采纳 will put in the new chat is readable before choosing, not only after. */}
      <details className="bot-suggestion-action"><summary>建议做法</summary><p>{suggestion.action}</p></details>
      {!!suggestion.links?.length && <ul className="bot-suggestion-links">{suggestion.links.map((entry) => <li key={entry}>
        {/^https?:\/\//iu.test(entry) && window.amo?.openExternal
          ? <button type="button" className="link-btn" title={entry} onClick={() => void window.amo?.openExternal?.(entry)}>{entry}</button>
          : <code title={entry}>{entry}</code>}
      </li>)}</ul>}
      <div className="bot-suggestion-actions">
        <button type="button" className="btn-primary small" disabled={!!busy || !bot.enabled} title={bot.enabled ? "在新聊天里预填建议做法，由你发送" : "Bot 已暂停"}
          onClick={() => void settle(suggestion, "adopt")}>采纳</button>
        <button type="button" className="btn-ghost small" disabled={!!busy} onClick={() => void settle(suggestion, "dismiss")}>忽略</button>
      </div>
    </article>)}
    {children}
  </details>;
}
