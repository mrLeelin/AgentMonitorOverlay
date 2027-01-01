import { DEFAULT_BOARD_REPLIES } from "@amo-studio/protocol";
import { z } from "zod";
import { HostError } from "../../core/shared.js";
import { pluginEnabled, withPluginWork } from "../../plugins/ports.js";
import { PlatformFeature, type PlatformHost } from "../../platform-host.js";
import type { GorillaTeamBoard } from "../gorilla/board.js";
import { workerItemIndex } from "./dispatch-facts.js";
import { TeamBoardHost } from "./board.js";
import { PlaneBotJobs } from "./plane-bot-jobs.js";
import type { OrderVerification } from "../verification/order-contract.js";
import { PlaneBotAutoIntake } from "./plane-bot-auto-intake.js";
import { PlaneBotFeedback } from "./plane-bot-feedback.js";
import { PlaneBotQuestions } from "./plane-bot-questions.js";
import { TeamBoardPoller } from "./team-board-poller.js";

const replyKey = "team-board:reply-settings";
const replySchema = z.object({
  pollSeconds: z.number().int().min(5).max(600),
  mergeSeconds: z.number().int().min(0).max(600),
  recipient: z.enum(["reviewer", "all", "creator"]),
}).strict();

type TeamDependencies = "tasks" | "bots" | "orchestration" | "sessions" | "botLeads" | "topics" | "topicDocs" | "attachments";

export class TeamTasksFeature extends PlatformFeature<TeamDependencies> {
  readonly board: TeamBoardHost;
  readonly planeFeedback: PlaneBotFeedback;
  readonly planeBots: PlaneBotJobs;
  readonly poller: TeamBoardPoller;
  readonly planeQuestions: PlaneBotQuestions;
  readonly planeAutoIntake: PlaneBotAutoIntake;
  private pausing?: Promise<void>;

  constructor(host: PlatformHost<TeamDependencies>, readonly gorilla: GorillaTeamBoard, verification: OrderVerification | undefined) {
    super(host);
    this.board = new TeamBoardHost(host, gorilla);
    this.planeFeedback = new PlaneBotFeedback(host, this.board);
    this.planeBots = new PlaneBotJobs(host, this.board, this.planeFeedback, verification);
    this.poller = new TeamBoardPoller(() => this.store.db.isOpen && pluginEnabled(this.store, "orders") && host.teamTasksEnabled(),
      message => host.log(message), undefined, pass => withPluginWork(this.store, "orders", pass));
    this.planeQuestions = new PlaneBotQuestions(host, this.board, this.poller);
    this.poller.add("bot-feedback", () => this.planeFeedback.check());
    this.planeAutoIntake = new PlaneBotAutoIntake(host, gorilla, this.planeBots, this.poller);
  }

  workerItemIndex(id: string, root: string) {
    const index = workerItemIndex(this.store, id, root);
    if (index) this.planeBots.prepareWorker(id, root);
    return index;
  }

  pluginBusy(): boolean {
    return this.store.db.isOpen && (!!this.pausing || this.poller.checking || this.planeBots.pluginBusy ||
      this.planeFeedback.busy || this.planeAutoIntake.hasPending ||
      this.store.listDecisions({ state: "open" }).some(decision => this.planeQuestions.canAskRequester(decision)));
  }

  pausePlugin(): Promise<void> {
    return this.pausing ??= Promise.all([
      this.poller.pause(), this.planeAutoIntake.pause(), this.planeBots.pausePlugin(), this.planeFeedback.pause(),
    ]).then(() => {}).finally(() => { this.pausing = undefined; });
  }

  resumePlugin(): void {
    if (this.pausing) throw new HostError("conflict", "团队工单正在挂起。");
    this.planeFeedback.resumePlugin();
    this.planeBots.resumePlugin();
    this.poller.resume();
    this.planeAutoIntake.resume();
  }

  get keepsHostAlive(): boolean {
    // Merely being signed in starts the poller, even when both passes have no work.
    if (this.poller.checking || this.planeBots.keepsHostAlive) return true;
    if (!this.poller.running) return false;
    const { settings } = this.planeAutoIntake.view();
    return (settings.enabled && settings.scopes.some(scope => scope.conditions.enabled)) ||
      this.store.listDecisions({ state: "open" }).some(d => this.planeQuestions.canAskRequester(d));
  }

  loadReplies(): void {
    const stored = this.store.getKv(replyKey);
    if (!stored) return;
    try { this.applyReplies(replySchema.parse(JSON.parse(stored.value))); }
    catch { this.host.log("Invalid board reply settings, using defaults"); }
  }

  saveReplies(body: unknown) {
    const result = replySchema.safeParse(body);
    if (!result.success) throw new HostError("bad_request", "请检查回复人、检查间隔（5 至 600 秒）和合并等待时间（0 至 600 秒）。");
    this.store.setKv(replyKey, JSON.stringify(result.data));
    this.applyReplies(result.data);
    return result.data;
  }

  private applyReplies(settings: typeof DEFAULT_BOARD_REPLIES) {
    this.board.replySettings = settings;
    this.poller.setIntervalMs(settings.pollSeconds * 1000);
  }
}
