import type { StudioBot } from "@amo-studio/protocol";
import { useEffect } from "react";
import { onHostEvent } from "../host/events.js";
import { showToast } from "../lib/toast.js";
import { BotAvatar } from "./BotAvatar.js";

export function useBotNotifications(bots: readonly StudioBot[], localName?: string) {
  useEffect(() => onHostEvent(event => {
    if (event.type !== "bot.notification") return;
    const avatar = bots.find(bot => bot.id === event.botId)?.avatar;
    const label = { approval: "需要授权", completed: "已回复", failed: "回复失败" }[event.notice];
    showToast({
      icon: <BotAvatar botId={event.botId} name={event.botName} avatar={avatar} size={20} />,
      text: (localName ? localName + " · " : "") + `${event.botName} · ${label}`,
      error: event.notice === "failed",
    });
  }), [bots, localName]);
}
