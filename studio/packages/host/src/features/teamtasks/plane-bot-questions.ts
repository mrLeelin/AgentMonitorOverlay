import type { DecisionRequest } from "@amo-studio/protocol";
import { activeManagementTerm } from "../../core/bot-lead-access.js";
import type { FeatureHost } from "../../core/feature.js";
import type { TeamBoardHost } from "./board.js";

type QuestionJob = { bot_id: string; source: string; item_id: string; viewer_id: string };

export class PlaneBotQuestions {
  private pending?: Promise<void>;
  private timer?: ReturnType<typeof setInterval>;
  private stopped = false;

  constructor(private readonly host: FeatureHost<"orchestration">, private readonly board: TeamBoardHost) {}

  watch(): void {
    this.host.on("event", (event) => {
      if (event.type === "decision.upserted" && this.jobFor(event.decision)) void this.refresh();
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

  canAutoDispatch(sessionId: string): boolean {
    const rows = this.host.store.db.prepare("SELECT body FROM decisions WHERE session_id = ? AND state = 'open'").all(sessionId) as { body: string }[];
    return !rows.some(({ body }) => this.jobFor(JSON.parse(body) as DecisionRequest));
  }

  async refresh(): Promise<void> {
    if (this.stopped || !this.host.teamTasksEnabled()) return;
    if (this.pending) return this.pending;
    this.pending = this.checkOpenQuestions().finally(() => { this.pending = undefined; });
    return this.pending;
  }

  private async checkOpenQuestions(): Promise<void> {
    const { store } = this.host;
    for (const decision of store.listDecisions({ state: "open" })) {
      if (this.stopped || !this.host.teamTasksEnabled()) return;
      const current = store.getDecision(decision.id);
      const job = current && this.jobFor(current);
      if (!job || job.viewer_id !== this.board.planeBotTarget()?.viewerId) continue;
      // The decision is the durable outbox. Its ID lets Plane recover a lost comment receipt without notifying twice.
      const options = decision.options.map((option, i) => `${i + 1}. ${option}`).join("\n");
      const text = [`机器人需要确认：${decision.question}`, options].filter(Boolean).join("\n\n");
      try {
        const reply = await this.board.syncPlaneBotQuestion(job.source, job.item_id, job.viewer_id, decision.id, text);
        if (this.stopped || !reply || !this.host.teamTasksEnabled()) continue;
        const latest = store.getDecision(decision.id);
        if (latest && this.jobFor(latest)) this.host.orchestration.answerDecisionByUser(decision.id, reply.answer, "plane-requester");
      } catch {
        // A disconnected account or lost response leaves the question open for the next check or a local answer.
      }
    }
  }
}
