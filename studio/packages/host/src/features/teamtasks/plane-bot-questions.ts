import type { DecisionRequest } from "@amo-studio/protocol";
import { activeManagementTerm } from "../../core/bot-lead-access.js";
import type { FeatureHost } from "../../core/feature.js";
import type { TeamBoardHost } from "./board.js";

type QuestionJob = { bot_id: string; source: string; item_id: string; viewer_id: string };

export class PlaneBotQuestions {
  private pending?: Promise<void>;
  private dirty = false;
  private timer?: ReturnType<typeof setInterval>;
  private stopped = false;

  constructor(private readonly host: FeatureHost<"orchestration">, private readonly board: TeamBoardHost) {}

  watch(): void {
    this.host.on("event", (event) => {
      if (event.type === "decision.upserted" && event.decision.planeDelivery?.state === "pending" && this.jobFor(event.decision)) void this.refresh();
    });
  }

  startPolling(): void {
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), 25_000).unref();
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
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
    if (session?.taskId === decision.taskId && activeManagementTerm(store, session)?.botId === job?.bot_id) return job;
  }

  canAskRequester(decision: DecisionRequest): boolean {
    return decision.audience === "plane-requester" && this.host.teamTasksEnabled() && !!this.jobFor(decision);
  }

  canAutoDispatch(sessionId: string): boolean {
    const rows = this.host.store.db.prepare("SELECT body FROM decisions WHERE session_id = ? AND state = 'open'").all(sessionId) as { body: string }[];
    return !rows.some(({ body }) => this.jobFor(JSON.parse(body) as DecisionRequest));
  }

  async refresh(): Promise<void> {
    if (this.stopped || !this.host.store.db.isOpen || !this.host.teamTasksEnabled()) return;
    if (this.pending) {
      this.dirty = true;
      return this.pending;
    }
    this.pending = Promise.resolve().then(async () => {
      do {
        this.dirty = false;
        await this.checkOpenQuestions();
      } while (this.dirty && !this.stopped && this.host.store.db.isOpen && this.host.teamTasksEnabled());
    }).finally(() => {
      this.dirty = false;
      this.pending = undefined;
    });
    return this.pending;
  }

  private async checkOpenQuestions(): Promise<void> {
    const { store } = this.host;
    if (!store.db.isOpen) return;
    for (const decision of store.listDecisions({ state: "open" })) {
      if (this.stopped || !store.db.isOpen || !this.host.teamTasksEnabled()) return;
      const current = store.getDecision(decision.id);
      const job = current?.audience === "plane-requester" ? this.jobFor(current) : undefined;
      if (!job) continue;
      // The decision is the durable outbox. Its ID lets Plane recover a lost comment receipt without notifying twice.
      const options = decision.options.map((option, i) => `${i + 1}. ${option}`).join("\n");
      const text = [`机器人需要确认：${decision.question}`, options].filter(Boolean).join("\n\n");
      try {
        const reply = await this.board.syncPlaneBotQuestion(job.source, job.item_id, job.viewer_id, decision.id, text, () => {
          const latest = this.stopped || !store.db.isOpen ? undefined : store.getDecision(decision.id);
          return !!latest && this.canAskRequester(latest);
        });
        if (this.stopped || !store.db.isOpen || !this.host.teamTasksEnabled()) continue;
        const latest = store.getDecision(decision.id);
        if (latest && this.jobFor(latest)) {
          this.setDelivery(latest, { state: "posted" });
          if (reply) this.host.orchestration.answerDecisionByUser(decision.id, reply.answer, "plane-requester");
        }
      } catch (error) {
        const latest = this.stopped || !store.db.isOpen ? undefined : store.getDecision(decision.id);
        if (latest && this.jobFor(latest)) {
          this.setDelivery(latest, { state: "failed", error: (error instanceof Error ? error.message : "无法与 Plane 同步提问。").slice(0, 300) });
        }
      }
    }
  }

  private setDelivery(decision: DecisionRequest, planeDelivery: NonNullable<DecisionRequest["planeDelivery"]>): void {
    if (JSON.stringify(decision.planeDelivery) === JSON.stringify(planeDelivery)) return;
    const next = { ...decision, planeDelivery };
    this.host.store.putDecision(next);
    this.host.publish({ type: "decision.upserted", decision: next });
  }
}
