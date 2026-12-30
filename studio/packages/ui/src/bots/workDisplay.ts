import { ownsBotWork, type BotWorkBrief, type BotWorkCard } from "@amo-studio/protocol";
import type { BotNavStatus } from "./botNavStatus.js";

export const watching = (card: BotWorkBrief) => !ownsBotWork(card) && card.roles.includes("follow");
export const finished = (card: BotWorkBrief) => card.activity === "accepted" || card.activity === "done";
export const unreadReport = (card: BotWorkCard) => card.follow?.state === "notified" && !card.follow.seen;
export const personal = (card: BotWorkBrief) => ["等你处理", "等你决定", "等你验收"].includes(card.status);
export const problem = (card: BotWorkBrief) => ownsBotWork(card) && (card.activity === "error" || card.activity === "returned" || !!card.inactiveDays);

export const workSections = ["需要你", "执行中", "待开始", "等待中", "待继续", "最近结束"] as const;
export function workGroup(card: BotWorkCard): typeof workSections[number] | undefined {
  if (!ownsBotWork(card)) return;
  if (personal(card) || card.prerequisite?.current === false) return "需要你";
  if (finished(card)) return "最近结束";
  if (card.activity === "running") return "执行中";
  if (card.activity === "pending") return "待开始";
  if (card.activity === "error" || card.activity === "returned" || card.activity === "idle" || card.activity === "paused") return "待继续";
  return "等待中";
}

function priority(card: BotWorkBrief) {
  return personal(card) ? 0 : problem(card) ? 1 : card.unread ? 2 : finished(card) ? 7 :
    card.activity === "running" ? 3 : card.activity === "idle" ? 5 : 4;
}

export function currentWork(cards: readonly BotWorkBrief[] = []) {
  return cards.filter(ownsBotWork).sort((a, b) => priority(a) - priority(b) || b.updatedAt.localeCompare(a.updatedAt))[0];
}

export function directoryStatus(base: BotNavStatus, card?: BotWorkBrief): BotNavStatus {
  if (!card || !ownsBotWork(card) || ["help", "review", "archivable", "paused"].includes(base)) return base;
  if (personal(card)) return card.status === "等你验收" ? "review" : "help";
  if (problem(card)) return "help";
  if (card.unread && base === "idle") return "unread";
  if (base !== "idle" || finished(card)) return base;
  if (card.activity === "idle") return "idle";
  return card.activity === "running" ? "working" : card.activity === "pending" ? "queued" : "waiting";
}

export function roleText(card: BotWorkBrief) {
  if (ownsBotWork(card)) return "负责";
  if (card.roles.includes("member")) return "协作";
  return "";
}

export function progressOf(card: BotWorkBrief) {
  if (card.progress?.total) return { label: "下级已验收", done: card.progress.accepted, total: card.progress.total };
  if (card.checklist?.total) return { label: "已核对", done: card.checklist.completed, total: card.checklist.total };
  if (card.plan?.total) return { label: "本轮步骤", done: card.plan.completed, total: card.plan.total };
}

export function runningTime(card: BotWorkBrief, now: number) {
  if (card.activity !== "running" || !card.runningSince || !ownsBotWork(card)) return "";
  const minutes = Math.floor((now - Date.parse(card.runningSince)) / 60000);
  if (!Number.isFinite(minutes) || minutes < 0) return "";
  return minutes === 0 ? "刚开始" : minutes < 60 ? `运行 ${minutes} 分钟` : `运行 ${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}

export function stepText(card: BotWorkBrief) {
  if (card.inactiveDays) return `${card.inactiveDays} 天没有更新`;
  if (personal(card) || card.activity === "waiting") return card.issue || card.status;
  if (finished(card)) return card.status;
  if (card.plan?.current) return "正在做 · " + card.plan.current;
  if (card.checklist?.next) return "下一项 · " + card.checklist.next;
  return card.issue || card.status;
}

export function uniqueWork(work: Record<string, BotWorkBrief[]> = {}) {
  const rows = new Map<string, BotWorkBrief>();
  for (const card of Object.values(work).flat()) {
    if (ownsBotWork(card)) rows.set(card.taskId, card);
  }
  return [...rows.values()].sort((a,b) => b.updatedAt.localeCompare(a.updatedAt));
}

// Multiple followers share one alert. Ordinary progress stays in the card.
export function workAlerts(work: Record<string, BotWorkBrief[]>) {
  const alerts = new Map<string, { card: BotWorkBrief; ids: string[]; label: string; key: string }>();
  for (const [id, cards] of Object.entries(work)) for (const card of cards) {
    const key = !ownsBotWork(card) ? (card.unread ? "收到提醒" : "") : ["等你验收", "等你决定", "等你处理"].includes(card.status) ? card.status :
      card.activity === "returned" ? "已退回" : card.inactiveDays ? "长时间没有更新" :
      card.unread && card.activity !== "error" ? "收到提醒" : "";
    if (!key) continue;
    const old = alerts.get(card.taskId);
    if (old) {
      old.ids.push(id);
      if (old.key === "收到提醒" && key !== old.key) Object.assign(old, { card, key, label: key });
      continue;
    }
    alerts.set(card.taskId, { card, ids: [id], key, label: key });
  }
  return [...alerts.values()];
}
