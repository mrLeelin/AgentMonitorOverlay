import { gorillaProjectFromSource, type DecisionRequest } from "@amo-studio/protocol";
import { activeManagementTerm } from "../../core/bot-lead-access.js";
import type { PlatformHost } from "../../platform-host.js";
import { HostError } from "../../core/shared.js";
import type { GorillaQuestionProgress, TeamBoardHost } from "./board.js";
import { gorillaQuestionConfirming } from "../gorilla/board.js";
import type { TeamBoardPoller } from "./team-board-poller.js";

type QuestionJob = { bot_id: string; source: string; item_id: string; viewer_id: string };
type QuestionDelivery = NonNullable<DecisionRequest["planeDelivery"]>;

function deliveryProgress(delivery: DecisionRequest["planeDelivery"]): GorillaQuestionProgress {
  if (!delivery) return {};
  const { reviewerId, reviewerName, confirmed, sentAt, reposted, allowAllReplies } = delivery;
  // A "posted" saved before sentAt was kept had its receipt.
  return {
    ...(allowAllReplies ? { allowAllReplies } : {}),
    ...(reviewerId ? { reviewerId } : {}), ...(reviewerName ? { reviewerName } : {}),
    ...(confirmed || delivery.state === "posted" && !sentAt ? { confirmed: true } : {}),
    ...(sentAt ? { sentAt } : {}), ...(reposted ? { reposted } : {}),
  };
}

export class PlaneBotQuestions {
  private watching = false;
  constructor(private readonly host: PlatformHost<"orchestration">, private readonly board: TeamBoardHost, private readonly poller: TeamBoardPoller) {
    poller.add("bot-questions", () => this.checkOpenQuestions());
  }

  /**
   * Only a new question (pending, nobody recorded yet) triggers a round now. Recording the reviewer mid-round also publishes an
   * upsert; following it with another round would reread a card whose fresh comment may not show yet (2026-12-09 review).
   */
  watch(): void {
    if (this.watching) return;
    this.watching = true;
    this.host.observe((event) => {
      if (!this.poller.running) return;
      const delivery = event.type === "decision.upserted" ? event.decision.planeDelivery : undefined;
      if (event.type === "decision.upserted" && delivery?.state === "pending" && !delivery.reviewerId && !delivery.confirmed && this.jobFor(event.decision)) void this.refresh();
    });
  }

  private jobFor(decision: DecisionRequest): QuestionJob | undefined {
    if (decision.state !== "open" || decision.routedToTaskId || !decision.taskId) return;
    const store = this.host.store;
    const job = store.db.prepare(`SELECT j.bot_id, j.source, j.item_id, j.viewer_id FROM plane_bot_jobs j
      JOIN tasks t ON t.id = j.root_task_id
      WHERE j.root_task_id = ? AND j.manual_intake = 1 AND j.archived_at IS NULL AND j.declined_at IS NULL
        AND j.approved_at <= ? AND t.archived_at IS NULL AND t.manager_task_id IS NULL AND t.column_name = 'doing'`)
      .get(decision.taskId, decision.createdAt) as QuestionJob | undefined;
    const session = job && store.getSession(decision.sessionId);
    if (job && gorillaProjectFromSource(job.source) && session?.taskId === decision.taskId && activeManagementTerm(store, session)?.botId === job?.bot_id) return job;
  }

  canAskRequester(decision: DecisionRequest): boolean {
    return decision.audience === "plane-requester" && this.poller.running && !!this.jobFor(decision);
  }

  canAutoDispatch(sessionId: string): boolean {
    const rows = this.host.store.db.prepare("SELECT body FROM decisions WHERE session_id = ? AND state = 'open'").all(sessionId) as { body: string }[];
    return !rows.some(({ body }) => this.jobFor(JSON.parse(body) as DecisionRequest));
  }

  /** Runs a round of the shared team-board poll now (a new question should not wait for the next tick). */
  refresh(): Promise<void> {
    return this.poller.poke();
  }

  private async checkOpenQuestions(): Promise<void> {
    const { store } = this.host;
    if (!this.poller.running) return;
    // A Gorilla card's reply is what the reviewer writes until the robot's next comment, so a second question posted meanwhile
    // would cut the first one's reply short: one open question per card, the next one after it is answered (2026-12-09 review).
    const askingCards = new Set<string>();
    for (const decision of store.listDecisions({ state: "open" })) {
      if (!this.poller.running) return;
      const current = store.getDecision(decision.id);
      const job = current?.audience === "plane-requester" ? this.jobFor(current) : undefined;
      if (!job || !current) continue;
      const card = `${job.source}\n${job.item_id}`;
      if (askingCards.has(card)) continue;
      askingCards.add(card);
      // The decision keeps the send budget and comment marker across Host restarts.
      const options = decision.options.map((option, i) => `${i + 1}. ${option}`).join("\n");
      const text = [`机器人需要确认：${decision.question}`, options].filter(Boolean).join("\n\n");
      try {
        const recorded = deliveryProgress(current.planeDelivery);
        const { reply, reviewer, waiting } = await this.board.syncPlaneBotQuestion(job.source, job.item_id, job.viewer_id, decision.id, text, () => {
          const latest = this.poller.running ? store.getDecision(decision.id) : undefined;
          return !!latest && this.canAskRequester(latest);
        }, Object.keys(recorded).length ? recorded : undefined, (progress) => {
          const latest = this.poller.running ? store.getDecision(decision.id) : undefined;
          if (!latest || !this.canAskRequester(latest)) throw new HostError("conflict", "提问已回答或主控已更换。");
          const delivery = latest.planeDelivery;
          const state = progress.sentAt || !delivery ? { state: "posted" as const }
            : delivery.state === "failed" ? { state: "failed" as const, error: delivery.error } : { state: delivery.state };
          this.setDelivery(latest, { ...deliveryProgress(delivery), ...progress, ...state });
        });
        if (!this.poller.running) continue;
        const latest = store.getDecision(decision.id);
        if (latest && this.jobFor(latest)) {
          this.setDelivery(latest, { ...deliveryProgress(latest.planeDelivery), ...(reviewer ? { reviewerId: reviewer.id, reviewerName: reviewer.name } : {}), ...(!waiting ? { confirmed: true } : {}), state: "posted" });
          if (reply) this.host.orchestration.answerDecisionByUser(decision.id, reply.answer, "plane-requester");
        }
      } catch (error) {
        const latest = this.poller.running ? store.getDecision(decision.id) : undefined;
        if (latest && this.jobFor(latest)) {
          const progress = deliveryProgress(latest.planeDelivery);
          // All POST failures wait for reconciliation; a reply error after confirmation still needs the person.
          if (!progress.confirmed && gorillaQuestionConfirming(progress.sentAt)) this.setDelivery(latest, { ...progress, state: "posted" });
          else this.setDelivery(latest, { ...progress, state: "failed", error: (error instanceof Error ? error.message : "无法向猩球同步提问。").slice(0, 300) });
        }
      }
    }
  }

  private setDelivery(decision: DecisionRequest, planeDelivery: QuestionDelivery): void {
    if (JSON.stringify(decision.planeDelivery) === JSON.stringify(planeDelivery)) return;
    const next = { ...decision, planeDelivery };
    this.host.store.putDecision(next);
    this.host.publish({ type: "decision.upserted", decision: next });
  }
}
