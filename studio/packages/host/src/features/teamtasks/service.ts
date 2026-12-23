import { DEFAULT_BOARD_REPLIES } from "@amo-studio/protocol";
import { z } from "zod";
import { HostError } from "../../core/shared.js";
import { Feature } from "../../core/feature.js";
import { workerItemIndex } from "./dispatch-facts.js";
import { TeamBoardHost } from "./board.js";
import { PlaneBotJobs } from "./plane-bot-jobs.js";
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

export class TeamTasksFeature extends Feature<"tasks" | "bots" | "orchestration" | "sessions" | "botLeads" | "topics" | "topicDocs" | "gorilla" | "attachments"> {
  get gorilla() { return this.f.gorilla.board; }
  workerItemIndex(id: string, root: string) { return workerItemIndex(this.store, id, root); }
  readonly board = new TeamBoardHost(this.host, this.gorilla);
  readonly planeFeedback = new PlaneBotFeedback(this.host, this.board);
  readonly planeBots = new PlaneBotJobs(this.host, this.board, this.planeFeedback);
  readonly poller = new TeamBoardPoller(() => this.store.db.isOpen && this.host.teamTasksEnabled(), (message) => this.host.log(message));
  readonly planeQuestions = new PlaneBotQuestions(this.host, this.board, this.poller);
  readonly planeAutoIntake = new PlaneBotAutoIntake(this.host, this.gorilla, this.planeBots, this.poller);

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
