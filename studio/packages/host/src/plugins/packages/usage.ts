import type { DeliveryCounts, TokenStatsDay, TokenStatsModel } from "@amo-studio/protocol";
import type { InternalPlugin } from "../sdk.js";
import type { DeliveryRow, SessionUsage, UsageRow } from "../usage.js";

// A single import-free payload. Only JSON values supplied by the broker are available here.
export function localDate(at: string): string | null {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return null;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function add(total: SessionUsage, row: Pick<UsageRow, "input" | "cached" | "output">) {
  // Reported input includes cache hits.
  const input = Number(row.input) || 0, cached = Number(row.cached) || 0, output = Number(row.output) || 0;
  if (input + output <= 0) return;
  total.input += Math.max(0, input - cached);
  total.cached += Math.min(cached, input);
  total.output += output;
  total.turns++;
}

function groupReviews<T extends object>(rows: DeliveryRow[], select: (row: DeliveryRow) => T) {
  const groups = new Map<string, T & DeliveryCounts>();
  for (const row of rows) {
    const fields = select(row);
    const key = JSON.stringify(fields);
    const group = groups.get(key) ?? { ...fields, accepted: 0, returned: 0 };
    group.accepted += row.accepted;
    group.returned += row.returned;
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => b.accepted + b.returned - a.accepted - a.returned);
}

const plugin: InternalPlugin<"usage.report" | "delivery.report" | "session_token_usage" | "usage.changed", "usage.report"> = {
  id: "usage", apiVersion: 1, version: "1.1.0",
  handlers: {
    "delivery.report"({ rows, role }) {
      const selected = role === "all" ? rows : rows.filter(row => !!row.lead === (role === "lead"));
      const totals = { accepted: 0, returned: 0 };
      for (const row of selected) {
        totals.accepted += row.accepted;
        totals.returned += row.returned;
      }
      return {
        totals,
        bots: groupReviews(selected, ({ botId }) => ({ botId })),
        projects: groupReviews(selected, ({ workspaceId }) => ({ workspaceId })),
        models: groupReviews(selected, ({ profileId, model }) => ({ profileId, model })),
        routes: groupReviews(selected, ({ routeKey }) => ({ routeKey })),
      };
    },
    async "usage.report"({ rows, profiles, range }) {
      const started = Date.now();
      const from = range ? Date.parse(range.from) : 0;
      const to = range ? Date.parse(range.to) : 0;
      const days = new Map<string, TokenStatsDay>();
      let turns = 0;
      for (const row of rows) {
        if (range) {
          const at = Date.parse(row.startedAt);
          if (!(at >= from && at < to)) continue;
        }
        const profileId = row.profileId, date = localDate(row.startedAt);
        if (!profileId || !date) continue;
        const key = date + "|" + profileId;
        const day = days.get(key) ?? { date, profileId, input: 0, cached: 0, output: 0, turns: 0 };
        const before = day.turns;
        add(day, row);
        if (before === day.turns) continue;
        days.set(key, day);
        turns++;
      }
      const used = new Set([...days.values()].map(d => d.profileId));
      const models: TokenStatsModel[] = [...used].map(id => profiles.find(p => p.profileId === id) ??
        { profileId: id, label: id, runtime: null, model: null, removed: true });
      return {
        ...(range ? { range } : {}), generatedAt: new Date().toISOString(), ms: Date.now() - started, turns,
        days: [...days.values()].sort((a, b) => (a.date === b.date ? a.profileId.localeCompare(b.profileId) : a.date < b.date ? -1 : 1)),
        models,
      };
    },
    session_token_usage({ rows }) {
      const total = { input: 0, cached: 0, output: 0, turns: 0 };
      for (const row of rows) add(total, row);
      return total;
    },
    "usage.changed"() { return { refresh: true }; },
  },
};
export default plugin;
