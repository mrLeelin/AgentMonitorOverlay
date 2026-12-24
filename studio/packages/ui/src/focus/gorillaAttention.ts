import { workbenchEntries, type EntrySettings } from "../shell/entries.js";
import { GORILLA_CHAT_WRITES, type IntakeCenterView, type RouteResponse } from "@amo-studio/protocol";
import { useEffect } from "react";
import { call, type HostLink } from "../host/client.js";
import type { GorillaAttentionTarget } from "../platforms/gorilla/navigation.js";
import { useLiveResource } from "../host/live.js";

type Notice = { target: GorillaAttentionTarget; word: string; title: string; detail: string };

export function gorillaNotices(center: Pick<IntakeCenterView, "pending" | "persistentError"> | null, requests: RouteResponse<"GET /api/gorilla/chat/attention">): Notice[] {
  const notices: Notice[] = [];
  for (const item of center?.pending ?? []) {
    notices.push({ target: { kind: "intake", id: item.id }, word: "分配", title: `${item.key} ${item.title}`, detail: item.reason });
  }
  for (const request of requests) {
    const operation = request.operation === "group-send" ? "主动发送群消息" : GORILLA_CHAT_WRITES[request.operation].name;
    notices.push({ target: { kind: "chat", id: request.id }, word: "确认", title: operation, detail: `${request.workspace} · ${request.target}` });
  }
  if (center?.persistentError) {
    notices.push({ target: { kind: "error", id: "intake-error" }, word: "异常", title: "自动接单持续失败", detail: center.persistentError });
  }
  return notices;
}

export function useGorillaAttention(source: HostLink | null, settings: EntrySettings | null) {
  const { chat, orderAttention: intakeEnabled } = workbenchEntries(settings);
  const chatLink = chat ? source : null;
  const intakeLink = intakeEnabled ? source : null;
  // Chat approvals remain actionable even when the team board is disabled.
  const [requests] = useLiveResource<RouteResponse<"GET /api/gorilla/chat/attention">>({
    load: chatLink ? () => call(chatLink, "GET /api/gorilla/chat/attention") : null,
    initial: [], reset: true, reloadDelay: 100,
    reloadOn: (e) => e.type === "gorilla.chat.changed" || e.type === "workspace.upserted" || e.type === "workspace.removed" || e.type === "data.purged",
  }, [chatLink]);
  const [center, , reload] = useLiveResource<IntakeCenterView | null>({
    load: intakeLink ? () => call(intakeLink, "GET /api/team-board/intake-center") : null,
    initial: null, reset: true, reloadDelay: 100,
    reloadOn: (e) => e.type === "gorilla.intake.changed" || e.type === "plane.bot.changed" || e.type === "bots.changed" || e.type === "data.purged",
  }, [intakeLink]);
  useEffect(() => {
    if (!intakeLink) return;
    const timer = setInterval(reload, 30_000);
    return () => clearInterval(timer);
  }, [intakeLink, reload]);
  return gorillaNotices(intakeLink ? center : null, chatLink ? requests : []);
}
