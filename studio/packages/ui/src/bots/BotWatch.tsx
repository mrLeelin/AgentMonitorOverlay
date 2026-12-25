import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Bell } from "lucide-react";
import { acceptsBotMessages, type Rect, type Session, type StudioBot, type Task } from "@amo-studio/protocol";
import type { HostLink } from "../host/client.js";
import { Modal } from "../lib/Modal.js";
import { relativeTime, SESSION_LOOK } from "../lib/status.js";
import { saveWatch as save, useWatches, WATCH_KEY } from "./localWatches.js";
import { showError, showToast } from "../lib/toast.js";
import { BotAvatar } from "./BotAvatar.js";
import { beginBotIntent, openBotAction, readSurface, type BotMaterial } from "./botSurface.js";
import { activityIndex, changedTurn, readLatestReply, newAttention, relation, trailPoints, watchKey, type Activity, type Watch } from "./watchActivity.js";
import "./botWatch.css";

const TOPIC_ALERTS = "专题新增本地任务，或任务转为待批准、等你回答、待审阅时，在本机提醒。不会自动接单或执行任务。";

export function BotWatch({ bot, item, onClose }: { bot: StudioBot; item: BotMaterial; onClose(): void }) {
  const list = useWatches();
  if (!item.key || (item.kind !== "session" && item.kind !== "topic")) return null;
  const topic = item.kind === "topic";
  const watch = { botId: bot.id, kind: item.kind, id: item.key } as const;
  const watching = list.some(row => watchKey(row) === watchKey(watch));
  const name = topic ? "专题提醒" : "会话提醒";
  return <div className="bot-watch-pick">
    <Bell size={18}/>
    <span><strong>{topic ? "提醒我 · 本专题" : "提醒我 · 本会话"}</strong><br />{topic ? <>{TOPIC_ALERTS}可在画布关闭提醒。</> : "有新结果或需要你回答时在本机提醒，不自动读取对话。"}</span>
    <button type="button" className="brief-switch" aria-pressed={watching} aria-label={watching ? "停止" + name : "开启" + name} data-testid="bot-watch-pick" disabled={!bot.enabled && !watching} onClick={() => {
      if (!save(watch, !watching)) return;
      showToast({ key: WATCH_KEY + watch.kind + watch.id, text: watching ? "已停止" + name : topic ? "已开启专题提醒，可在画布查看或关闭。" : "会话有结果或需要你时会提醒。" });
      onClose();
    }}/>
  </div>;
}

type LayerProps = {
  link: HostLink; bots: readonly StudioBot[]; tasks: readonly Task[]; sessions: readonly Session[];
  topicId?: string; taskId?: string; sessionId?: string; onTask(taskId: string, sessionId?: string): void;
};
export function WatchLayer(props: LayerProps) {
  const watches = useWatches();
  return watches.length ? <ActiveWatches {...props} watches={watches} /> : null;
}

function ActiveWatches({ link, watches, bots, tasks, sessions, topicId, taskId, sessionId, onTask }: LayerProps & { watches: Watch[] }) {
  const index = useMemo(() => activityIndex(tasks, sessions), [tasks, sessions]);
  const enabled = useMemo(() => {
    const active = new Map(bots.filter(bot => bot.enabled).map(bot => [bot.id, bot]));
    return watches.flatMap(watch => {
      const bot = active.get(watch.botId);
      return bot ? [{ watch, bot }] : [];
    });
  }, [bots, watches]);
  const previous = useRef<{ index: typeof index; keys: Set<string> } | null>(null);
  useEffect(() => {
    const earlier = previous.current;
    previous.current = { index, keys: new Set(enabled.map(({ watch }) => watchKey(watch))) };
    if (!earlier || earlier.index === index) return;
    const notified = new Set<string>();
    for (const { bot, watch } of enabled) {
      if (!earlier.keys.has(watchKey(watch))) continue;
      const key = WATCH_KEY + watch.kind + watch.id;
      if (notified.has(key)) continue;
      notified.add(key);
      if (watch.kind === "topic") {
        const changed = newAttention(earlier.index.topics.get(watch.id) ?? [], index.topics.get(watch.id) ?? []);
        const first = changed[0];
        if (first) showToast({ key: "bot-work:" + first.task.id, testId: "bot-watch-alert", text: bot.name + " 专题提醒 · " + first.reason + "「" + (first.task.title || "未命名任务") + "」" + (changed.length > 1 ? " 等 " + changed.length + " 项" : ""),
          action: { label: "打开任务", onClick: () => onTask(first.task.id) } });
      } else {
        const before = earlier.index.byId.get(watch.id), now = index.byId.get(watch.id);
        if (before && now && changedTurn(before, now)) showToast({ key: now.taskId ? "bot-work:" + now.taskId : key, testId: "bot-listen-alert", text: bot.name + " 会话提醒 · " + (now.title || "新会话") + " · " + SESSION_LOOK[now.status].label,
          action: now.taskId ? { label: "打开会话", onClick: () => onTask(now.taskId!, now.id) } : undefined });
      }
    }
  }, [enabled, index, onTask]);
  const rows = useMemo(() => [...(index.topics.get(topicId ?? "") ?? [])].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)), [index, topicId]);
  const listeners = enabled.filter(({ watch }) => {
    if (watch.kind === "topic") return topicId === watch.id;
    const chat = index.byId.get(watch.id);
    return chat && (sessionId ? chat.id === sessionId : (chat.taskId && chat.taskId === taskId) || (chat.topicId && chat.topicId === topicId));
  });
  if (!listeners.length) return null;
  return <aside aria-label="机器人值守" className="bot-watch-strip" data-testid="bot-watch-strip">
    {listeners.map(({ bot, watch }) => watch.kind === "topic"
      ? <Guard key={watchKey(watch)} watch={watch} bot={bot} rows={rows} onTask={onTask} />
      : <Listener key={watchKey(watch)} watch={watch} bot={bot} chat={index.byId.get(watch.id)!} link={link} />)}
  </aside>;
}

// Use only rendered cards and their registered drop IDs. The canvas supplies zoom and pan via its world transform.
function WatchTrail({ world, rows, bot }: { world: HTMLElement; rows: Activity[]; bot: StudioBot }) {
  const [cards, setCards] = useState(new Map<string, Rect>());
  useLayoutEffect(() => {
    const refresh = () => {
      const geometry = new Map<string, Rect>();
      for (const card of world.querySelectorAll<HTMLElement>(":scope > .canvas-card[data-bot-surface]")) {
        const id = readSurface(card, card)?.taskId;
        if (id) geometry.set(id, { x: card.offsetLeft, y: card.offsetTop, w: card.offsetWidth, h: card.offsetHeight });
      }
      setCards(geometry);
    };
    refresh();
    const observer = new MutationObserver(records => {
      if (records.some(row => row.type === "childList" ? row.target === world : row.target instanceof HTMLElement && row.target.classList.contains("canvas-card"))) refresh();
    });
    observer.observe(world, { childList: true, subtree: true, attributeFilter: ["style", "data-bot-surface"] });
    return () => observer.disconnect();
  }, [world]);
  const points = trailPoints(rows, cards);
  const latest = points.at(-1);
  if (!latest) return <span>画布暂无关联卡片</span>;
  return createPortal(<div className="bot-watch-stage">
    <svg className="bot-watch-line"><polyline points={points.map(p => p.x + "," + p.y).join(" ")} /></svg>
    {points.map(({ id, x, y, waiting }, i) => <span key={id} className="bot-watch-pin" style={{ left: x, top: y }}>{i + 1}{waiting && "✋"}</span>)}
    <span className="bot-watch-face" style={{ left: latest.x, top: latest.y }}><BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={27} /></span>
  </div>, world);
}

function Guard({ watch, bot, rows, onTask }: { watch: Watch; bot: StudioBot; rows: Activity[]; onTask: LayerProps["onTask"] }) {
  const [open, setOpen] = useState(false);
  const [onlyRelated, setRelated] = useState(false);
  const waiting = rows.filter(row => row.waiting).length;
  const related = rows.filter(row => relation(row.task, bot.id));
  const [world, setWorld] = useState<HTMLElement | null>(null);
  const heading = "工作轨迹 · " + bot.name;
  return <>
    <button type="button" className="bot-watch-token" onClick={() => setOpen(true)} aria-label={heading} title={TOPIC_ALERTS}>
      <BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={21} />
      <strong>{bot.name} · 专题提醒</strong><span>{rows.length} 项</span>
      {waiting > 0 && <b className="bot-watch-waiting">✋ {waiting} 项待处理</b>}
      <span className="bot-watch-trace">工作轨迹 ›</span>
    </button>
    <button className="link-btn bot-watch-draw" type="button" title={`停止${bot.name}对该专题的本机提醒`} onClick={() => save(watch, false)}>关闭专题提醒</button>
    {(world || related.length > 0) && <>
      <button type="button" className="link-btn bot-watch-draw" aria-pressed={!!world} title="按更新时间标出画布上最近六张关联任务卡" data-testid="bot-watch-trace" onClick={e => {
        if (world) { setWorld(null); return; }
        const target = e.currentTarget.closest(".main-col")?.querySelector<HTMLElement>(".canvas-page:not([data-task-list]) .canvas-world");
        if (target) setWorld(target);
        else showToast("请切换到画布查看足迹。");
      }}>{world ? "收起足迹" : "显示足迹"}</button>
      {world && <WatchTrail world={world} rows={related} bot={bot} />}
    </>}
    {open && <Modal portal label={heading} className="bot-watch-detail" onClose={() => setOpen(false)} testId="bot-watch-detail">
      <div className="bot-watch-head"><BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={32} /><strong>{heading}</strong>
        <button className="btn-ghost small" type="button" onClick={() => setOpen(false)}>关闭</button></div>
      <div className="bot-watch-filter">
        <button type="button" aria-pressed={!onlyRelated} onClick={() => setRelated(false)}>专题任务 {rows.length}</button>
        <button type="button" aria-pressed={onlyRelated} onClick={() => setRelated(true)}>与我有关 {related.length}</button>
        <span>按任务与会话最近更新排序</span>
      </div>
      <div className="bot-watch-track">
        {(onlyRelated ? related : rows).map(({ task, label, waiting, updatedAt }) => {
          const role = relation(task, bot.id);
          const title = task.title || "未命名任务";
          return <div key={task.id} className="bot-watch-step" data-related={role || undefined}>
            <span className="bot-watch-marker">{role && <BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={22} />}</span>
            <button type="button" className="bot-watch-card" title={title} onClick={() => { setOpen(false); onTask(task.id); }}>
              <strong>{title}</strong>
              <span><b className={waiting ? "bot-watch-waiting" : undefined}>{waiting && "✋ "}{label}</b> · {role || "未参与"} · {relativeTime(updatedAt)}</span>
            </button>
            <button type="button" className="btn-ghost small" onClick={() => {
              setOpen(false);
              openBotAction({ number: "10", ids: [bot.id], items: [{ kind: "task", title, key: task.id, taskId: task.id, hint: "松手安排任务",
                text: ["AMO 任务 " + task.id + " · " + label, task.description].filter(Boolean).join("\n") }] });
            }}>安排任务</button>
          </div>;
        })}
        {!(onlyRelated ? related : rows).length && <p>{onlyRelated ? "还没有负责或协作记录。" : "专题还没有本地任务。"}</p>}
      </div>
      <div className="bot-watch-foot"><span>{TOPIC_ALERTS}</span>
        <button type="button" className="btn-ghost small" onClick={() => save(watch, false)}>关闭专题提醒</button></div>
    </Modal>}
  </>;
}

function Listener({ watch, bot, chat, link }: { watch: Watch; bot: StudioBot; chat: Session; link: HostLink }) {
  const [busy, setBusy] = useState(false);
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  async function ask() {
    if (busy) return;
    const current = beginBotIntent();
    setBusy(true);
    try {
      const text = await readLatestReply(link, chat.id);
      if (!mounted.current || !current()) return;
      if (!text) { showToast("最近的会话记录里还没有可确认的完整 AI 回复。"); return; }
      openBotAction({ number: "04", ids: [bot.id], items: [{ kind: "reply", title: "旁听摘录 · " + (chat.title || "新会话"), text, hint: "松手请我点评回复" }] });
    } catch (error) {
      if (mounted.current && current()) showError(error instanceof Error ? error.message : "会话暂时无法读取。");
    } finally { if (mounted.current) setBusy(false); }
  }
  return <div className="bot-watch-token" data-testid="bot-listener">
    <BotAvatar botId={bot.id} name={bot.name} avatar={bot.avatar} size={21} />
    <strong>{bot.name} · 会话提醒</strong><span className="bot-watch-title" title={chat.title}>{chat.title || "新会话"}</span><span>{SESSION_LOOK[chat.status].label}</span>
    <button type="button" className="link-btn" disabled={busy || !acceptsBotMessages(bot)} onClick={() => void ask()} title={acceptsBotMessages(bot) ? "预览最近一条完整的 AI 回复" : "机器人已关闭消息"}>{busy ? "读取中…" : "请它点评"}</button>
    <button type="button" className="link-btn" onClick={() => save(watch, false)}>关闭会话提醒</button>
  </div>;
}
