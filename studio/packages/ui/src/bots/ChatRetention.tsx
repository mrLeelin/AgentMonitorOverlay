import type { BotChatRetention, Session } from "@amo-studio/protocol";
import { useEffect, useId, useLayoutEffect, useRef, useState, type ComponentPropsWithoutRef } from "react";
import { createPortal } from "react-dom";
import "./ChatRetention.css";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function dateTime(value: number | string) {
  const d = new Date(value);
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function remaining(ms: number) {
  if (ms < MINUTE) return "不足 1 分钟";
  const minutes = Math.floor(ms / MINUTE);
  const units = [Math.floor(minutes / 1440), Math.floor(minutes / 60) % 24, minutes % 60];
  return units.map((n, i) => n ? `${n} ${["天", "小时", "分钟"][i]}` : "").filter(Boolean).slice(0, 2).join(" ");
}

// Only the Host knows when a pin was removed, or whether a chat has special retention rules.
export function chatTiming(policy: BotChatRetention | undefined, archived: boolean, now: number) {
  if (!policy) return;
  if (policy.kept) return { label: "长期保留", detail: "长期保留", kept: true, showInList: true };
  const deadline = archived ? policy.deleteAt : policy.archiveAt;
  if (deadline == null) {
    if (archived && policy.archiveAt == null) return { label: "不自动删除", detail: "不自动删除", kept: false, showInList: true };
    return;
  }
  const ms = deadline - now;
  const action = archived ? "删除" : "归档";
  const duration = ms >= DAY ? `${Math.ceil(ms / DAY)} 天` : ms >= HOUR ? `${Math.ceil(ms / HOUR)} 小时` : `${Math.ceil(ms / MINUTE)} 分钟`;
  const label = ms > 0 ? `${duration}后${action}` : `待${action}`;
  return {
    label, detail: archived && ms > 0 ? `${duration}后自动删除` : label, kept: false, deadline, action,
    tone: ms < DAY ? "urgent" : ms <= 2 * DAY ? "soon" : undefined,
    showInList: archived || ms <= 2 * DAY,
  };
}

type Timing = NonNullable<ReturnType<typeof chatTiming>>;

function RetentionTip({ id, anchor, timing, chat, heading, close }: {
  id: string; anchor: HTMLButtonElement; timing: Timing; chat: Session; heading?: string; close(): void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const tip = ref.current!;
    const rect = anchor.getBoundingClientRect();
    const left = heading ? rect.right - tip.offsetWidth : rect.left;
    tip.style.left = Math.max(8, Math.min(left, innerWidth - tip.offsetWidth - 8)) + "px";
    tip.style.top = (rect.bottom + tip.offsetHeight + 16 <= innerHeight ? rect.bottom + 6 : Math.max(8, rect.top - tip.offsetHeight - 6)) + "px";
  });
  useEffect(() => {
    function dismiss(event: KeyboardEvent) {
      if (event.key === "Escape") { event.stopPropagation(); close(); }
    }
    window.addEventListener("keydown", dismiss, true);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("keydown", dismiss, true);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [close]);
  const left = timing.deadline == null ? null : timing.deadline - Date.now();
  return createPortal(<div ref={ref} id={id} role="tooltip" className="chat-retention-tip">
    {heading && <strong>{heading}</strong>}
    <dl>
      <dt>{chat.archivedAt ? "归档时间" : "最后活动"}</dt><dd>{dateTime(chat.archivedAt || chat.updatedAt)}</dd>
      {timing.deadline != null && left != null ? <>
        <dt>预计{timing.action}</dt><dd>{dateTime(timing.deadline)}</dd>
        <dt>剩余时间</dt><dd data-retention={timing.tone}>{left > 0 ? remaining(left) : "已到期，等待后台处理"}</dd>
      </> : <><dt>保留规则</dt><dd>{timing.kept ? "不自动归档或删除" : timing.label}</dd></>}
    </dl>
    <span>{heading ? "右键" : "点击"}{timing.kept ? "取消长期保留，重新计时" : "设为长期保留"}</span>
  </div>, document.body);
}

export function ChatTimingButton({ timing, chat, heading, ...props }: ComponentPropsWithoutRef<"button"> & {
  timing?: Timing; chat?: Session; heading?: string;
}) {
  const id = useId();
  const ref = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const timer = useRef<number>(undefined);
  const close = () => { window.clearTimeout(timer.current); setOpen(false); };
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const visible = open && chat && timing && ref.current;
  return <>
    <button {...props} ref={ref} aria-describedby={visible ? id : undefined}
      onMouseEnter={() => { if (timing) timer.current = window.setTimeout(() => setOpen(true), 350); }}
      onFocus={event => { if (event.currentTarget.matches(":focus-visible")) setOpen(true); }}
      onMouseLeave={close} onBlur={close} onPointerDown={close} onKeyDown={event => {
        if (event.key === "Enter" || event.key === " " || event.key === "ContextMenu" || event.key === "F10") close();
        props.onKeyDown?.(event);
      }} />
    {visible && <RetentionTip id={id} anchor={visible} chat={chat} timing={timing} heading={heading} close={close} />}
  </>;
}
