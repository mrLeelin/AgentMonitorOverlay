import type { DevicePeer, DeviceResult, DeviceSession, RemoteAction } from "@amo-studio/protocol";
import { alive, label, type Bridge, type Card, type Connection, type Vault } from "./model.js";

export type Place = {
  folder?: string;
  card?: string;
  session?: string;
  query?: string;
  filter?: "favorites" | "archive";
};
export type Trail = { places: Place[]; index: number };
export const home: Trail = { places: [{}], index: 0 };
export function visit(trail: Trail, place: Place, replace = false): Trail {
  const places = [...trail.places.slice(0, trail.index + (replace ? 0 : 1)), place].slice(-50);
  return { places, index: places.length - 1 };
}
export function threadFor(card: Card) {
  return card.pending[0] ?? card.sessions.find(s => s.status === "running" && !s.archived) ??
    card.sessions.find(s => !s.archived && s.kind === "main") ?? card.sessions.find(s => !s.archived) ?? card.sessions[0];
}
export function boardColumn(card: Card) {
  // A Studio user's board column is independent of the session status. Only infer it for legacy peers.
  if (card.task) return card.task.column;
  if (card.pending.length) return "review";
  if (card.running) return "doing";
  return card.sessions.some(s => s.status === "completed") ? "done" : "todo";
}
export function newSessionAllowed(c: Card) {
  const { data } = c.connection;
  return alive(c.connection) && data?.edition === 2 && data.rights.includes("create") && !c.task?.archived &&
    (!c.bot || c.bot.enabled && data.rights.includes("send")) &&
    (!(c.task?.holder || c.task?.managerId || c.task?.lead) || data.rights.includes("dispatch"));
}

export function waitingForApproval(c: Connection) {
  return !!c.error?.includes("校验码");
}
export function access(c: Connection) {
  if (c.offline) return "离线";
  if (waitingForApproval(c)) return "等待确认";
  if (c.error) return "需要授权";
  if (!c.data) return "正在连接";
  return c.data.rights.some(r => !["details", "files", "documents"].includes(r)) ? "可操作" : "只读";
}
export function aliasFor(peer: DevicePeer, peers: DevicePeer[], aliases: Record<string, string>) {
  const name = (p: DevicePeer) => aliases[p.id] || p.name;
  const duplicate = peers.some(p => p.id !== peer.id && name(p) === name(peer));
  if (!duplicate) return name(peer);
  const same = peers.filter(p => name(p) === name(peer) && p.address === peer.address);
  return name(peer) + " · " + peer.address + (same.length > 1 ? " · " + peer.id.slice(0, 6) : "");
}

export type Notice = { id: string; peer: string; title: string; detail: string; place: Place };
export function reminders(cards: Card[]): Notice[] {
  const list: Notice[] = [];
  for (const c of cards) {
    if (c.task?.archived || !alive(c.connection)) continue;
    const peer = c.connection.peer.id;
    const add = (detail: string, s?: DeviceSession) => list.push({
      id: c.key + "/" + (s?.id ?? "card"), peer, title: c.title,
      detail: [detail, s?.name !== c.title && s?.name].filter(Boolean).join(" · "),
      place: { card: c.taskId, session: s?.id },
    });
    for (const s of c.pending) add(label(s), s);
    if (c.bot?.waiting) add(c.bot.waiting + " 项待处理");
    if (!c.pending.length && c.task?.column === "review" && !c.task.checkingDelivery) add("待审阅", threadFor(c));
  }
  return list;
}

// All remote history, drafts and reading positions stay in this window's memory.
// Only aliases are stored outside it. A scope change invalidates in-flight saves as well.
export function desktopMemory() {
  const values = new Map<string, unknown>();
  const generations = new Map<string, number>();
  function clear(prefix: string) {
    for (const key of values.keys()) if (key.startsWith(prefix)) values.delete(key);
    generations.set(prefix, (generations.get(prefix) ?? 0) + 1);
  }
  const vault: Vault = {
    async read<T>(key: string) { return values.get(key) as T | undefined; },
    async save(key, value) {
      if (!key.startsWith("pc/") || key.endsWith("/list")) return;
      values.delete(key);
      if (value == null) return;
      values.set(key, value);
      if (key.includes("/history/")) {
        const histories = [...values.keys()].filter(k => k.includes("/history/"));
        if (histories.length > 12) values.delete(histories[0]!);
      }
    },
    async clear(prefix) { clear(prefix); },
  };
  function forPeer(peer: string): Vault {
    const prefix = "pc/" + peer + "/";
    const generation = generations.get(prefix);
    const current = (key: string) => key.startsWith(prefix) && generation === generations.get(prefix);
    return {
      async read<T>(key: string) { return current(key) ? vault.read<T>(key) : undefined; },
      async save(key, value) { if (current(key)) await vault.save(key, value); },
      async clear(key) { if (current(key)) await vault.clear(key); },
    };
  }
  return { vault, forPeer };
}

// The desktop work area never receives a local HostLink or an arbitrary HTTP endpoint.
// Check both the selected peer and the grant again at the time of the click.
export function scopedRunner(peer: string, scope: string | undefined, current: () => Connection | undefined, run: Bridge["run"]) {
  const allowed = () => {
    const c = current();
    return !!c && c.peer.id === peer && alive(c) && c.data?.scope === scope;
  };
  return async (target: string, action: RemoteAction): Promise<DeviceResult> => {
    if (target !== peer || !allowed()) throw new Error("连接或权限已变化，操作未发送。请重新检查执行电脑。");
    const result = await run(peer, action);
    if (!allowed() || result.scope !== scope) throw new Error("连接或权限已变化，请重新核对执行结果");
    return result;
  };
}
