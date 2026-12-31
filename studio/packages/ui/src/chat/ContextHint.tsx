import { useState } from "react";
import { autoCompactFor, type Session, type SessionItem } from "@amo-studio/protocol";
import type { HostLink } from "../host/client.js";
import { useSettings } from "../settings/useSettings.js";
import { formatTokens, type ContextUse } from "./turns.js";
import { readStored, writeStored } from "../lib/stored.js";
import { IconX } from "./icons.js";

/** The usage footer adds a reminder once the context reaches this size. */
export const CONTEXT_HINT_AT = 150_000;
/** Claude's prompt cache on the subscription outlived ~1 hour gaps only partly (2026-10-15/16 sessions). */
const CACHE_GONE_MS = 60 * 60_000;
/** A dismissed reminder comes back once the context has grown this much more. */
const AGAIN_AFTER = 50_000;

const dismissKey = (sessionId: string) => `amo.contextHint.${sessionId}`;

const dismissedAt = (sessionId: string): number => Number(readStored(dismissKey(sessionId)) ?? 0) || 0;

function since(ms: number): string {
  const min = Math.round(ms / 60_000);
  return min < 120 ? `${min} 分钟` : `${Math.round(min / 60)} 小时`;
}

export function ContextHint({
  link,
  session,
  context,
  items,
}: {
  link: HostLink;
  session: Session;
  context: ContextUse | null;
  items: readonly SessionItem[];
}) {
  const settings = useSettings(link);
  const [dismissed, setDismissed] = useState(() => dismissedAt(session.id));
  if (!context || context.used < CONTEXT_HINT_AT || context.used < dismissed + AGAIN_AFTER) return null;
  const lastTurn = items.findLast((i): i is Extract<SessionItem, { type: "turn" }> => i.type === "turn" && !!i.endedAt);
  const idle = lastTurn?.endedAt ? Date.now() - Date.parse(lastTurn.endedAt) : 0;
  const cacheGone = session.runtime === "claude" && idle > CACHE_GONE_MS;
  // DSH compacts by itself at 80% of the model's window (stage 17) and has no command for it; the setting is the CLIs'.
  const dsh = session.runtime === "dsh";
  const auto = dsh ? (context.window ? Math.round(context.window * 0.8) : null) : session.runtime === "pi" || session.runtime === "deepseek" || session.runtime === "antigravity" ? null : settings ? autoCompactFor(settings, session.profileId) : null;
  const dismiss = () => {
    writeStored(dismissKey(session.id), String(context.used));
    setDismissed(context.used);
  };
  return (
    <span className="context-hint" data-testid="context-hint" role="group" aria-label="上下文提示">
      <span
        className="context-hint-text"
        title={`每次模型调用都要把整个上下文读一遍，上下文越大，每一步越贵。${cacheGone ? `距上次回复 ${since(idle)}，缓存可能已过期，下一条可能需要全价重读。` : ""}${auto ? (dsh ? `DSH 到 ${formatTokens(auto)}（窗口的 80%）会自动压缩。` : `到 ${formatTokens(auto)} 会自动压缩（设置 → 模型）。`) : ""}换阶段时开新会话最省。`}
      >
        {auto && context.used < auto ? `到 ${formatTokens(auto)} 自动压缩` : "上下文较长"}
        {cacheGone && " · 缓存可能已过期"}
      </span>
      <button type="button" aria-label="关闭上下文提示" title="关闭上下文提示" onClick={dismiss} data-testid="context-hint-dismiss">
        <IconX />
      </button>
    </span>
  );
}
