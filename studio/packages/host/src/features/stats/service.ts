import type { BotDeliveryStat, DeliveryStats, RoutingBehavior, StudioBot, TokenStats } from "@amo-studio/protocol";
import { WorkspaceFeature, type WorkspaceHost, type HostCore } from "../../core/feature.js";
import { HostError } from "../../core/shared.js";
import type { InternalPluginManager } from "../../plugins/manager.js";
import { communicationStats } from "../../store/communication.js";

type StatsHost = WorkspaceHost & Pick<HostCore, "profiles"> & { internalPlugins: Pick<InternalPluginManager, "call"> };
type DeliverySource = {
  bots: (Pick<StudioBot, "id" | "name" | "avatar"> & { rows: BotDeliveryStat[] })[];
  routes: RoutingBehavior[];
};

/** Stateless HTTP adapter. The resident Host owns the process, including across a business replacement. */
export class StatsFeature extends WorkspaceFeature<StatsHost> {
  async deliveries(role: string, read: () => DeliverySource): Promise<DeliveryStats> {
    if (role !== "all" && role !== "execution" && role !== "lead") throw new HostError("bad_request", "请选择有效的交付角色。");
    // Only counters and grouping keys leave the Host. Keep names, project paths and avatars out of the worker.
    const bots = new Map<string, Pick<StudioBot, "name" | "avatar">>();
    const routes = new Map<string, string>();
    const report = await this.host.internalPlugins.call("usage", "delivery.report", () => {
      const source = read();
      for (const { id, name, avatar } of source.bots) bots.set(id, { name, avatar });
      for (const { id, key, name } of source.routes) routes.set(id, name).set(key, name);
      return { role, rows: source.bots.flatMap(({ id: botId, rows }) => rows.map(({ workspaceId, profileId, model, routeKey, lead, accepted, returned }) =>
        ({ botId, workspaceId, profileId, model, routeKey, lead, accepted, returned }))) };
    });
    return {
      ...report,
      bots: report.bots.map(row => ({ ...row, ...(bots.get(row.botId) ?? { name: "历史机器人" }) })),
      projects: report.projects.map(row => ({ ...row, name: this.store.getWorkspace(row.workspaceId)?.name ?? "已移除的项目" })),
      routes: report.routes.map(row => ({ ...row, name: row.routeKey ? routes.get(row.routeKey) : undefined })),
    };
  }

  async tokens(range?: TokenStats["range"]): Promise<TokenStats> {
    const started = performance.now();
    const from = range ? Date.parse(range.from) : 0;
    const to = range ? Date.parse(range.to) : 0;
    if (range && (!(from < to) || from % 60000 || to % 60000 || new Date(from).toISOString() !== range.from || new Date(to).toISOString() !== range.to)) {
      throw new HostError("bad_request", "请提供精确到分钟的起止时间，结束时间必须晚于开始时间。");
    }
    const result = await this.host.internalPlugins.call("usage", "usage.report", () => ({
      rows: this.store.listTurnUsage(),
      profiles: this.host.profiles.map(({ id, label, runtime, model }) => ({ profileId: id, label, runtime, model, removed: false })),
      range,
    }));
    return { ...result, communication: communicationStats(this.store, range), ms: Math.round(performance.now() - started) };
  }
}
