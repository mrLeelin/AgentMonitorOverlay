import type { TokenStats } from "@amo-studio/protocol";
import { WorkspaceFeature, type WorkspaceHost, type HostCore } from "../../core/feature.js";
import { HostError } from "../../core/shared.js";
import type { InternalPluginManager } from "../../plugins/manager.js";
import { communicationStats } from "../../store/communication.js";

type StatsHost = WorkspaceHost & Pick<HostCore, "profiles"> & { internalPlugins: Pick<InternalPluginManager, "call"> };

/** Stateless HTTP adapter. The resident Host owns the process, including across a business replacement. */
export class StatsFeature extends WorkspaceFeature<StatsHost> {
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
