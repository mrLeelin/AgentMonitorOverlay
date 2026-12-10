import { gorillaBoardSource, isCommon, type BotAutoIntake, type BotInput } from "@amo-studio/protocol";
import { leadBotUnavailable } from "../../core/bot-lead-access.js";
import type { FeatureHost } from "../../core/feature.js";
import { gorillaReviewer, type GorillaTeamBoard } from "../gorilla/board.js";
import type { PlaneBotJobs } from "./plane-bot-jobs.js";
import type { TeamBoardPoller } from "./team-board-poller.js";

/** A card that did not match, or whose intake failed, is not read again for this long; nor is a project that could not be listed. */
export const AUTO_INTAKE_RECHECK_MS = 5 * 60_000;
/** Card details read per round, so a large board is spread over several rounds instead of one burst. */
export const AUTO_INTAKE_READS_PER_ROUND = 20;
const PROJECTS_CACHE_MS = 5 * 60_000;

type Rule = { botId: string; workspaceId: string; rules: BotAutoIntake };
type CardFacts = { projectId: string; title: string; requester: string | null };

const fold = (text: string) => text.trim().toLowerCase();

export function autoIntakeMatches(rules: BotAutoIntake, card: CardFacts): boolean {
  if (rules.projectIds.length && !rules.projectIds.includes(card.projectId)) return false;
  const title = fold(card.title);
  if (rules.keywords.length && !rules.keywords.some((word) => title.includes(fold(word)))) return false;
  const requester = card.requester && fold(card.requester);
  return !rules.requesters.length || (!!requester && rules.requesters.some((name) => fold(name) === requester));
}

/**
 * 自动接单 (2026-12-10): a pass on the shared team-board poller. Cards assigned to the AMO robot and still in 待办 go to the first
 * Bot (in creation order) whose rules match, through the same intake as 「交给 AMO Bot…」 (the user: 和手动接单一样直接开工), so
 * concurrency limits and the queue apply. A card that ever had a local job or task is never taken again, which also holds
 * across Host restarts without a table of its own.
 */
export class PlaneBotAutoIntake {
  private readonly skipped = new Map<string, number>();
  private signature = "[]";
  /** Bumped when the rules change, so a round that started under the old rules does not write its skips back. */
  private generation = 0;
  private projectCache?: { at: number; ids: string[] };

  constructor(private readonly host: FeatureHost<"bots">, private readonly gorilla: GorillaTeamBoard, private readonly jobs: PlaneBotJobs,
    private readonly poller: TeamBoardPoller) {
    poller.add("bot-auto-intake", () => this.check());
  }

  /** Changed rules take effect now rather than on the next tick, and cards skipped under the old rules are read again. */
  watch(): void {
    this.signature = JSON.stringify(this.rules());
    this.host.on("event", (event) => {
      if (event.type !== "bots.changed" && event.type !== "settings.updated") return;
      // A listener that throws would surface in whoever published the event, after their change was already saved.
      try {
        const signature = JSON.stringify(this.rules());
        if (signature === this.signature) return;
        this.signature = signature;
        this.generation++;
        this.skipped.clear();
        if (signature !== "[]") void this.poller.poke();
      } catch (error) { this.host.log(`auto intake rules: ${String(error)}`); }
    });
  }

  /** Enabled rules of Bots that can take a card now, oldest Bot first. Reads the rows only: this runs on every bots.changed. */
  private rules(): Rule[] {
    const store = this.host.store;
    if (!store.db.isOpen || store.getKv("bots.enabled")?.value === "0") return [];
    const rows = store.db.prepare(`SELECT id, data FROM studio_bots WHERE json_extract(data, '$.deletedAt') IS NULL
      AND json_extract(data, '$.preferences.autoIntake.enabled') = 1 ORDER BY rowid`).all() as { id: string; data: string }[];
    return rows.flatMap((row) => {
      let bot: BotInput;
      try { bot = JSON.parse(row.data) as BotInput; } catch { return []; }
      const rules = bot.preferences?.autoIntake;
      if (!rules?.enabled || !bot.enabled || bot.preferences?.allowPlaneIntake === false || !bot.workspaceId) return [];
      const workspace = store.getWorkspace(bot.workspaceId);
      return workspace && !workspace.archivedAt && !isCommon(workspace) ? [{ botId: row.id, workspaceId: bot.workspaceId, rules }] : [];
    });
  }

  private taken(projectId: string, itemId: string): boolean {
    return !!this.host.store.db.prepare(`SELECT 1 FROM plane_bot_jobs WHERE source = ? AND item_id = ?
      UNION ALL SELECT 1 FROM local_gorilla_board_links WHERE project_id = ? AND item_id = ?
      UNION ALL SELECT 1 FROM gorilla_board_dispatches WHERE project_id = ? AND item_id = ? LIMIT 1`)
      .get(gorillaBoardSource(projectId), itemId, projectId, itemId, projectId, itemId);
  }

  private async projectIds(rules: Rule[], now: number): Promise<string[]> {
    if (!rules.some((rule) => !rule.rules.projectIds.length)) return [...new Set(rules.flatMap((rule) => rule.rules.projectIds))];
    if (!this.projectCache || now - this.projectCache.at >= PROJECTS_CACHE_MS) {
      this.projectCache = { at: now, ids: (await this.gorilla.projects()).projects.map((project) => project.id) };
    }
    return this.projectCache.ids;
  }

  async check(now = Date.now()): Promise<void> {
    const rules = this.rules();
    if (!rules.length) return;
    const robot = await this.gorilla.currentRobot();
    if (!robot || !this.poller.running) return;
    const generation = this.generation;
    const skip = (key: string) => { if (generation === this.generation) this.skipped.set(key, now + AUTO_INTAKE_RECHECK_MS); };
    for (const [key, until] of this.skipped) if (until <= now) this.skipped.delete(key);
    let reads = 0;
    for (const projectId of await this.projectIds(rules, now)) {
      if (!this.poller.running) return;
      if (this.skipped.has(projectId)) continue;
      let cards: { id: string; role?: string }[];
      try { cards = await this.gorilla.robotCards(projectId); }
      catch (error) { this.host.log(`auto intake: list ${projectId}: ${String(error)}`); skip(projectId); continue; }
      for (const card of cards) {
        const key = `${projectId}:${card.id}`;
        if ((card.role && card.role !== "todo") || this.skipped.has(key) || this.taken(projectId, card.id)) continue;
        if (reads++ >= AUTO_INTAKE_READS_PER_ROUND || !this.poller.running) return;
        const taken = await this.consider(projectId, card.id, robot.id).catch((error: unknown) => { this.host.log(`auto intake ${card.id}: ${String(error)}`); return false; });
        // One card per round: intake waits for the Bot to start, and the other passes of the shared poller should not wait
        // behind several of those. Anything short of a new job waits out the recheck window, so a failing card is not retried every tick.
        if (taken) return;
        skip(key);
      }
    }
  }

  private async consider(projectId: string, itemId: string, robotId: string): Promise<boolean> {
    const { detail } = await this.gorilla.readCardForRobot(itemId, projectId, robotId);
    const { card } = detail;
    if (card.role !== "todo" || card.assignee?.kind !== "robot" || card.assignee.id !== robotId) return false;
    // The requester is the person the delivery goes to for review; the same rule picks whom the Bot's questions go to.
    const facts = { projectId, title: card.title, requester: gorillaReviewer(detail)?.name ?? null };
    // Read again after the network wait: the person may have changed the rules or taken the card meanwhile.
    const match = this.rules().find((rule) => autoIntakeMatches(rule.rules, facts) && !leadBotUnavailable(this.host.store, rule.botId));
    if (!match || this.taken(projectId, itemId) || !this.poller.running) return false;
    const job = await this.jobs.intake(itemId, { source: gorillaBoardSource(projectId), viewerId: robotId, botId: match.botId, workspaceId: match.workspaceId });
    // A manual intake that won the race keeps its own Bot; the log says who actually has the card.
    this.host.log(`auto intake: ${card.key} → Bot ${job.botId}${job.botId === match.botId ? "" : " (taken by hand first)"}`);
    return true;
  }
}
