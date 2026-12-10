import { createHash, randomUUID } from "node:crypto";
import { BOT_FLOW_RETRY_LIMIT, BOT_FLOW_STAGE_LIMIT, DEFAULT_BOT_FLOW_RETRIES, type BotDestination, type BotFlow, type BotFlowOutcome, type BotFlowRun, type BotFlowStage, type BotFlowStep, type BotFlowStepReason, type BotRequest, type Id, type Session, type StudioBot, type Workspace } from "@amo-studio/protocol";
import { boundedText, HostError, isRemoteCopy, textPreview } from "../../core/shared.js";
import type { Store } from "../../store/store.js";
import type { FlowRequest } from "./service.js";

/** What the flow runner needs from the Bots feature; kept narrow so the stage routing stays testable on its own. */
export interface BotFlowDeps {
  bot(id: Id): StudioBot;
  list(): StudioBot[];
  workspace(id: Id): Workspace;
  session(id: Id): Session | undefined;
  stage(botId: Id, input: { id: Id; text: string; destination: BotDestination; flow: FlowRequest }): Promise<BotRequest>;
  request(id: Id): BotRequest | undefined;
  notify(sessionId: Id, itemId: Id, heading: string, text: string): Promise<void>;
  publish(): void;
  log(line: string): void;
}

const hash = (...parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const ID = /^[\w-]{1,80}$/u;
const STAGE_ID = /^[\w-]{1,40}$/u;
const settledStatus = (status: BotRequest["status"]) => status === "completed" || status === "failed" || status === "stopped";
const active = (run: BotFlowRun) => run.status === "running" || run.status === "waiting";
/** Reports of earlier stages repeated in a stage message; the full text stays in the run and in each stage chat. */
const PRIOR_REPORT_LIMIT = 3_000;
/** A Bot chat may have this many unfinished runs it started itself; the person's own starts are not limited. */
const BOT_STARTED_RUN_LIMIT = 3;

/**
 * 协作流程 (2026-12-10). The person configures the stages once (方案 → 开发 → 测试); the Host sends each stage to its Bot,
 * waits for that Bot's bot_flow_report, then moves on: a pass goes to the next stage, a failure goes back to the rework
 * stage and afterwards runs the failing check again. The Host owns the routing so a handoff never depends on a model
 * deciding whom to contact; a check that keeps failing past maxRetries, a stage that cannot start, or a Bot that ends
 * its turn twice without reporting waits for the person instead of looping.
 */
export class BotFlows {
  private readonly operations = new Map<Id, Promise<unknown>>();

  constructor(private readonly store: Store, private readonly deps: BotFlowDeps) {}

  list(): BotFlow[] {
    return (this.store.db.prepare("SELECT data FROM studio_bot_flows ORDER BY name_key").all() as { data: string }[]).map((row) => JSON.parse(row.data) as BotFlow);
  }

  flow(id: Id): BotFlow {
    const row = this.store.db.prepare("SELECT data FROM studio_bot_flows WHERE id = ?").get(id) as { data: string } | undefined;
    if (!row) throw new HostError("not_found", "找不到这个协作流程。");
    return JSON.parse(row.data) as BotFlow;
  }

  save(raw: Record<string, unknown>, id?: Id): BotFlow {
    const previous = id ? this.flow(id) : undefined;
    const name = boundedText(raw.name, "流程名称", 40);
    const workspaceId = raw.workspaceId === null || raw.workspaceId === undefined ? null : this.deps.workspace(boundedText(raw.workspaceId, "项目", 200)).id;
    const stages = this.stages(raw.stages);
    const maxRetries = raw.maxRetries === undefined ? DEFAULT_BOT_FLOW_RETRIES : raw.maxRetries;
    if (typeof maxRetries !== "number" || !Number.isSafeInteger(maxRetries) || maxRetries < 1 || maxRetries > BOT_FLOW_RETRY_LIMIT) {
      throw new HostError("bad_request", `退回次数上限请填 1 到 ${BOT_FLOW_RETRY_LIMIT} 的整数。`);
    }
    const now = new Date().toISOString();
    const flow: BotFlow = { id: previous?.id ?? `flow-${randomUUID()}`, name, workspaceId, stages, maxRetries,
      createdAt: previous?.createdAt ?? now, updatedAt: now };
    const key = name.toLocaleLowerCase();
    const clash = this.store.db.prepare("SELECT id FROM studio_bot_flows WHERE name_key = ?").get(key) as { id: Id } | undefined;
    if (clash && clash.id !== flow.id) throw new HostError("conflict", "已有同名的协作流程。");
    this.store.db.prepare("INSERT INTO studio_bot_flows (id, name_key, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET name_key = excluded.name_key, data = excluded.data")
      .run(flow.id, key, JSON.stringify(flow));
    this.deps.publish();
    return flow;
  }

  remove(id: Id): { ok: true } {
    this.flow(id);
    // Runs keep their own copy of the stages, so removing the template leaves running work and its history intact.
    this.store.db.prepare("DELETE FROM studio_bot_flows WHERE id = ?").run(id);
    this.deps.publish();
    return { ok: true };
  }

  private stages(raw: unknown): BotFlowStage[] {
    if (!Array.isArray(raw) || raw.length < 2 || raw.length > BOT_FLOW_STAGE_LIMIT) throw new HostError("bad_request", `协作流程需要 2 到 ${BOT_FLOW_STAGE_LIMIT} 个阶段。`);
    const given = new Set(raw.flatMap((value) => {
      const id = value && typeof value === "object" ? (value as Record<string, unknown>).id : undefined;
      return typeof id === "string" && STAGE_ID.test(id) ? [id] : [];
    }));
    const stages: BotFlowStage[] = [];
    for (const [index, value] of raw.entries()) {
      const data = value && typeof value === "object" ? value as Record<string, unknown> : {};
      const label = `第 ${index + 1} 个阶段`;
      let id = typeof data.id === "string" && STAGE_ID.test(data.id) ? data.id : "";
      if (!id) {
        // A stage without an id gets one that no other stage of this save uses.
        let n = index + 1;
        while (given.has(`stage-${n}`) || stages.some((stage) => stage.id === `stage-${n}`)) n += 1;
        id = `stage-${n}`;
      }
      if (stages.some((stage) => stage.id === id)) throw new HostError("bad_request", `${label}的编号重复。`);
      const name = boundedText(data.name, `${label}的名称`, 20);
      const bot = this.deps.bot(boundedText(data.botId, `${label}的 Bot`, 80));
      const instructions = typeof data.instructions === "string" ? data.instructions.trim() : "";
      if (instructions.length > 4_000) throw new HostError("bad_request", `${label}的要求最多 4000 字。`);
      const onFail = data.onFail === undefined || data.onFail === null || data.onFail === "" ? null : String(data.onFail);
      if (onFail !== null && !stages.some((stage) => stage.id === onFail)) throw new HostError("bad_request", `${label}未通过时只能退回到它前面的阶段。`);
      stages.push({ id, name, botId: bot.id, instructions, ...(onFail ? { onFail } : {}) });
    }
    return stages;
  }

  /** Every unfinished run, so an old one waiting for the person never drops off the list, plus the latest finished ones. */
  runs(botId?: Id): BotFlowRun[] {
    const read = (sql: string) => (this.store.db.prepare(sql).all() as { data: string }[]).map((row) => JSON.parse(row.data) as BotFlowRun);
    const runs = [...read("SELECT data FROM studio_bot_flow_runs WHERE status IN ('running', 'waiting')"),
      ...read("SELECT data FROM studio_bot_flow_runs WHERE status NOT IN ('running', 'waiting') ORDER BY created_at DESC LIMIT 100")]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return botId ? runs.filter((run) => run.stages.some((stage) => stage.botId === botId)) : runs;
  }

  run(id: Id): BotFlowRun {
    const row = this.store.db.prepare("SELECT data FROM studio_bot_flow_runs WHERE id = ?").get(id) as { data: string } | undefined;
    if (!row) throw new HostError("not_found", "找不到这次流程。");
    return JSON.parse(row.data) as BotFlowRun;
  }

  /** The run after every queued step for it has finished. */
  idle(id: Id): Promise<BotFlowRun> {
    return this.serial(id, async () => this.run(id));
  }

  /**
   * Starts a run. The id makes a retried request return the same run instead of starting a second one. A Bot chat
   * (botSessionId, from bot_flow_start) is the run's source; it cannot be a stage chat of an unfinished run, which would
   * let a stage start flows from inside a flow, and it may have only a few unfinished runs of its own.
   */
  start(flowId: Id, raw: Record<string, unknown>, botSessionId?: Id): Promise<BotFlowRun> {
    const id = boundedText(raw.id, "流程编号", 80);
    if (!ID.test(id)) throw new HostError("bad_request", "流程编号有误。");
    const text = boundedText(raw.text, "任务说明", 20_000);
    return this.serial(id, async () => {
      const existing = this.store.db.prepare("SELECT data FROM studio_bot_flow_runs WHERE id = ?").get(id) as { data: string } | undefined;
      if (existing) {
        const run = JSON.parse(existing.data) as BotFlowRun;
        if (run.flowId !== flowId || run.text !== text) throw new HostError("conflict", "流程编号已用于另一次流程。");
        return run;
      }
      const flow = this.flow(flowId);
      if (botSessionId) {
        const session = this.deps.session(botSessionId);
        if (!session || session.archivedAt || isRemoteCopy(session)) throw new HostError("bad_request", "请在可用的本机会话中启动流程。");
        const unfinished = this.runs().filter(active);
        if (unfinished.some((run) => run.steps.some((step) => this.stepSession(step) === botSessionId))) throw new HostError("read_only", "流程阶段的聊天里不能再启动流程。");
        if (unfinished.filter((run) => run.sourceSessionId === botSessionId).length >= BOT_STARTED_RUN_LIMIT) {
          throw new HostError("conflict", `这个聊天已有 ${BOT_STARTED_RUN_LIMIT} 个未结束的流程，请等它们结束后再启动。`);
        }
      }
      for (const stage of flow.stages) {
        const bot = this.deps.bot(stage.botId);
        if (!bot.enabled) throw new HostError("conflict", `「${stage.name}」的 ${bot.name} 已暂停接收消息。`);
      }
      if (flow.workspaceId) this.deps.workspace(flow.workspaceId);
      const title = raw.title === undefined || raw.title === "" ? textPreview(text.split(/\r?\n/u)[0]!, 60) : boundedText(raw.title, "标题", 80);
      const now = new Date().toISOString();
      const run: BotFlowRun = { id, flowId: flow.id, flowName: flow.name, title, text, workspaceId: flow.workspaceId, sourceSessionId: botSessionId ?? null,
        stages: flow.stages, maxRetries: flow.maxRetries, status: "running", stageIndex: 0, returns: {}, attempts: {}, steps: [], createdAt: now, updatedAt: now };
      this.store.db.prepare("INSERT INTO studio_bot_flow_runs (id, flow_id, created_at, status, data) VALUES (?, ?, ?, ?, ?)").run(id, flow.id, now, run.status, JSON.stringify(run));
      return this.dispatch(run, 0, "start");
    });
  }

  /**
   * bot_flow_report: the stage Bot settles the step it was sent (step is its index in the run), from that step's chat.
   * The result is saved before the next stage is sent, and the sending runs after this call returns, so a slow chat start
   * never times out the tool call; a repeated call with the same result returns the run unchanged.
   */
  report(sessionId: Id, raw: { runId: Id; step: number; outcome: BotFlowOutcome; report: string }): Promise<BotFlowRun> {
    const text = boundedText(raw.report, "回报内容", 20_000);
    return this.serial(raw.runId, async () => {
      const run = this.run(raw.runId);
      const step = Number.isSafeInteger(raw.step) ? run.steps[raw.step] : undefined;
      if (!step) throw new HostError("not_found", "找不到这个流程步骤，请按流程消息里的 step 回报。");
      if (this.stepSession(step) !== sessionId) throw new HostError("read_only", "请在这个流程阶段的聊天里回报。");
      if (step.outcome) {
        if (step.outcome === raw.outcome && step.report === text) return run;
        throw new HostError("conflict", "这个阶段已经回报过结论。");
      }
      if (raw.step !== run.steps.length - 1) throw new HostError("conflict", "这一步已经结束，请按最新的流程消息回报。");
      if (run.status !== "running") throw new HostError("conflict", run.status === "waiting" ? "流程在等用户决定，暂不接收回报。" : "流程已经结束。");
      Object.assign(step, { sessionId, outcome: raw.outcome, report: text, endedAt: new Date().toISOString(), resolvedBy: "bot" as const });
      this.saveRun(run);
      this.proceed(run.id);
      return run;
    });
  }

  /** The person settles a run that waits: retry sends the stage (or its rework) again; pass accepts the current stage. */
  resolve(id: Id, raw: Record<string, unknown>): Promise<BotFlowRun> {
    const action = raw.action;
    if (action !== "retry" && action !== "pass") throw new HostError("bad_request", "请选择重试或判定通过。");
    const note = typeof raw.note === "string" && raw.note.trim() ? boundedText(raw.note, "说明", 4_000) : undefined;
    const added = note ? `【用户补充】\n${note}` : undefined;
    return this.serial(id, async () => {
      const run = this.run(id);
      if (run.status !== "waiting") throw new HostError("conflict", "这次流程没有在等你决定。");
      const last = run.steps.at(-1);
      const stage = run.stages[run.stageIndex]!;
      if (action === "retry") {
        if (last?.outcome === "failed") {
          const target = this.reworkTarget(run, run.stageIndex);
          // The person chose to go on: one more rework past the limit, and the next failure of this check waits again.
          if (target >= 0) return this.sendBack(run, last, target, run.maxRetries, note);
          return this.dispatch(run, run.stageIndex, "retry", [`【上次结论】未通过：\n${last.report ?? ""}`, added].filter(Boolean).join("\n\n"));
        }
        // The step did not finish (could not start, stopped, or no report): send it again with what it carried.
        const origin = run.steps.filter((step) => step.stageId === stage.id && step.reason !== "nudge").at(-1);
        const reason = origin && !origin.outcome ? origin.reason : "retry";
        return this.dispatch(run, run.stageIndex, reason, [origin && !origin.outcome ? origin.context : undefined, added].filter(Boolean).join("\n\n") || undefined);
      }
      const now = new Date().toISOString();
      const settled: BotFlowStep = last && !last.outcome && last.stageId === stage.id ? last : {
        stageId: stage.id, stageName: stage.name, botId: stage.botId, botName: last?.botName ?? stage.name,
        requestId: `person-${run.steps.length}`, sessionId: null, reason: "retry", startedAt: now,
      };
      if (settled !== last) run.steps.push(settled);
      Object.assign(settled, { outcome: "passed" as const, report: note ?? "由你判定通过。", endedAt: now, resolvedBy: "person" as const });
      return this.advance(run, settled);
    });
  }

  stop(id: Id): Promise<BotFlowRun> {
    return this.serial(id, async () => {
      const run = this.run(id);
      if (run.status === "completed" || run.status === "stopped") return run;
      run.status = "stopped";
      run.endedAt = new Date().toISOString();
      delete run.waitingReason;
      return this.saveRun(run);
    });
  }

  /** Called when a stage request settles. A turn that ended without bot_flow_report is asked once more, then waits. */
  stageSettled(runId: Id, requestId: Id): void {
    // Deferred: the Bots feature calls this while it is still writing the settled request.
    setImmediate(() => void this.serial(runId, async () => {
      const run = this.findRun(runId);
      const step = run?.steps.at(-1);
      if (!run || run.status !== "running" || !step || step.requestId !== requestId || step.outcome) return;
      const request = this.deps.request(requestId);
      if (!request || !settledStatus(request.status)) return;
      if (request.status === "stopped") {
        await this.wait(run, `「${step.stageName}」的回合被停止。再试一次会重新发送这个阶段。`);
      } else if (request.status === "failed") {
        await this.wait(run, `「${step.stageName}」运行失败：${textPreview(request.result ?? "未知错误", 300)}`);
      } else if (step.reason === "nudge") {
        await this.wait(run, `${step.botName} 在「${step.stageName}」没有回报结论。`);
      } else {
        await this.dispatch(run, run.stageIndex, "nudge");
      }
    }).catch((error: unknown) => this.deps.log(`Bot flow ${runId}: ${String(error)}`)));
  }

  /**
   * After a restart: fills in a stage chat the Host had opened but not yet recorded, moves on a run whose last step was
   * reported but not yet followed up, and settles stage requests that ended while the Host was down.
   */
  recover(): void {
    for (const row of this.store.db.prepare("SELECT data FROM studio_bot_flow_runs WHERE status = 'running'").all() as { data: string }[]) {
      const run = JSON.parse(row.data) as BotFlowRun;
      const step = run.steps.at(-1);
      if (!step) continue;
      const request = step.requestId.startsWith("person-") ? undefined : this.deps.request(step.requestId);
      if (!step.sessionId && request?.sessionId) {
        step.sessionId = request.sessionId;
        this.saveRun(run);
      }
      if (step.outcome) this.proceed(run.id);
      else if (!request) void this.serial(run.id, () => this.wait(run, `「${step.stageName}」在重启前没有发出，请重试。`)).catch(() => {});
      else if (settledStatus(request.status)) this.stageSettled(run.id, step.requestId);
    }
  }

  private findRun(id: Id): BotFlowRun | undefined {
    try { return this.run(id); } catch { return undefined; }
  }

  /** The chat a step was sent to; read from its request when the Host stopped before recording it in the run. */
  private stepSession(step: BotFlowStep): Id | null {
    if (step.sessionId) return step.sessionId;
    return step.requestId.startsWith("person-") ? null : this.deps.request(step.requestId)?.sessionId ?? null;
  }

  /** Follows up a reported step on its own turn of the run's queue. */
  private proceed(runId: Id): void {
    void this.serial(runId, async () => {
      const run = this.findRun(runId);
      const step = run?.steps.at(-1);
      if (run?.status === "running" && step?.outcome) await this.advance(run, step);
    }).catch((error: unknown) => this.deps.log(`Bot flow ${runId}: ${String(error)}`));
  }

  private async advance(run: BotFlowRun, step: BotFlowStep): Promise<BotFlowRun> {
    const index = run.stageIndex;
    const stage = run.stages[index]!;
    if (step.outcome === "passed") {
      // A check that passes starts counting afresh the next time it fails.
      run.attempts = Object.fromEntries(Object.entries(run.attempts ?? {}).filter(([key]) => !key.startsWith(`${stage.id}>`)));
      if (index === run.stages.length - 1) return this.complete(run);
      const next = run.stages[index + 1]!;
      const previous = run.steps.filter((entry) => entry.stageId === next.id && entry.outcome).at(-1);
      return this.dispatch(run, index + 1, previous?.outcome === "failed" ? "recheck" : "next");
    }
    const target = this.reworkTarget(run, index);
    if (target < 0) return this.wait(run, `「${stage.name}」未通过，没有可以退回的阶段。`);
    const used = run.attempts?.[`${stage.id}>${run.stages[target]!.id}`] ?? 0;
    if (used >= run.maxRetries) return this.wait(run, `「${stage.name}」已经连续 ${run.maxRetries} 次退回「${run.stages[target]!.name}」修改，仍未通过。`);
    return this.sendBack(run, step, target, used);
  }

  /** Sends the stage that failed back to target for rework; used is how many times this check already sent it back in a row. */
  private sendBack(run: BotFlowRun, failed: BotFlowStep, target: number, used: number, note?: string): Promise<BotFlowRun> {
    const rework = run.stages[target]!;
    const count = used + 1;
    run.attempts = { ...run.attempts, [`${failed.stageId}>${rework.id}`]: count };
    run.returns[rework.id] = (run.returns[rework.id] ?? 0) + 1;
    return this.dispatch(run, target, "rework", [`【退回原因】「${failed.stageName}」（${failed.botName}）判定未通过，这是连续第 ${count} 次退回：\n${failed.report ?? ""}`,
      note && `【用户补充】\n${note}`].filter(Boolean).join("\n\n"));
  }

  private reworkTarget(run: BotFlowRun, index: number): number {
    const onFail = run.stages[index]?.onFail;
    return onFail ? run.stages.findIndex((stage) => stage.id === onFail) : index - 1;
  }

  /** Sends stage index to its Bot. A stage that already has a chat in this run continues there, so the rework keeps its context. */
  private async dispatch(run: BotFlowRun, index: number, reason: BotFlowStepReason, context?: string): Promise<BotFlowRun> {
    const stage = run.stages[index]!;
    let bot: StudioBot | undefined;
    try { bot = this.deps.bot(stage.botId); } catch { /* recorded below as a step that cannot start */ }
    const step: BotFlowStep = { stageId: stage.id, stageName: stage.name, botId: stage.botId, botName: bot?.name ?? "已删除的 Bot",
      requestId: hash("bot-flow", run.id, String(run.steps.length)), sessionId: null, reason, startedAt: new Date().toISOString(), ...(context ? { context } : {}) };
    const earlier = run.steps.filter((entry) => entry.stageId === stage.id).map((entry) => this.stepSession(entry)).filter(Boolean).at(-1);
    run.steps.push(step);
    run.stageIndex = index;
    run.status = "running";
    delete run.waitingReason;
    this.saveRun(run);
    if (!bot) return this.wait(run, `「${stage.name}」的 Bot 已删除。可以判定本阶段通过，或停止流程。`);
    const chat = earlier ? this.deps.session(earlier) : undefined;
    const destination: BotDestination = chat && !chat.archivedAt && chat.taskId === bot.taskId ? { sessionId: chat.id } : "new";
    try {
      const request = await this.deps.stage(bot.id, { id: step.requestId, text: this.stageText(run, run.steps.length - 1, context), destination,
        flow: { runId: run.id, title: `${run.flowName} · ${stage.name}`, heading: `协作流程「${run.flowName}」· ${stage.name}`, ...(run.workspaceId ? { workspaceId: run.workspaceId } : {}) } });
      step.sessionId = request.sessionId;
      if (request.status === "failed") return this.wait(run, `「${stage.name}」未能开始：${textPreview(request.result ?? "未知错误", 300)}`);
      return this.saveRun(run);
    } catch (error) {
      return this.wait(run, `「${stage.name}」未能开始：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private stageText(run: BotFlowRun, stepIndex: number, context?: string): string {
    const step = run.steps[stepIndex]!;
    const index = run.stageIndex;
    const stage = run.stages[index]!;
    const target = this.reworkTarget(run, index);
    const report = [`完成本阶段后调用 bot_flow_report：runId 为 ${run.id}，step 为 ${stepIndex}。`,
      `outcome 填 passed 表示通过，流程交给${index === run.stages.length - 1 ? "发起人，流程结束" : `下一阶段「${run.stages[index + 1]!.name}」`}；`
        + `填 failed 表示不通过，流程${target >= 0 ? `退回「${run.stages[target]!.name}」修改，修完再回到你这里复验` : "停下等用户决定"}。`,
      "report 写清结论和证据；不通过时写清问题、复现步骤和期望结果。流程由 AMO 转交，不要再用 bot_contact 自己转交。"].join("");
    if (step.reason === "nudge") {
      return `【协作流程「${run.flowName}」】你在「${stage.name}」阶段的回合已结束，但还没有回报结论。核对结果后回报。\n\n${report}`;
    }
    const prior = run.stages.slice(0, index).flatMap((earlier) => {
      const passed = run.steps.filter((entry) => entry.stageId === earlier.id && entry.outcome === "passed").at(-1);
      return passed?.report ? [`「${earlier.name}」（${passed.botName}）：\n${passed.report.length > PRIOR_REPORT_LIMIT ? `${passed.report.slice(0, PRIOR_REPORT_LIMIT)}…` : passed.report}`] : [];
    });
    const lastFailure = step.reason === "recheck" ? run.steps.slice(0, stepIndex).filter((entry) => entry.stageId === stage.id && entry.outcome).at(-1) : undefined;
    return [
      `你在执行协作流程「${run.flowName}」的第 ${index + 1}/${run.stages.length} 阶段「${stage.name}」。流程编号：${run.id}`,
      `【任务】${run.title}\n${run.text}`,
      `【本阶段要求】\n${stage.instructions || "按你的职责完成本阶段。"}`,
      prior.length && `【前面阶段的结论】\n${prior.join("\n\n")}`,
      lastFailure?.outcome === "failed" && `【复验】你上次判定未通过：\n${lastFailure.report ?? ""}\n前面的阶段已经处理，请按原问题复验，并检查有没有引入新问题。`,
      context,
      `【回报】${report}`,
    ].filter(Boolean).join("\n\n");
  }

  private async wait(run: BotFlowRun, reason: string): Promise<BotFlowRun> {
    run.status = "waiting";
    run.waitingReason = reason;
    this.saveRun(run);
    await this.tell(run, `等你决定 · ${run.title}`, `${reason}\n\n可以在 Bots 工作台的流程卡片里重试、判定通过或停止。`);
    return run;
  }

  private async complete(run: BotFlowRun): Promise<BotFlowRun> {
    run.status = "completed";
    run.endedAt = new Date().toISOString();
    this.saveRun(run);
    const summary = run.stages.map((stage) => {
      const step = run.steps.filter((entry) => entry.stageId === stage.id && entry.outcome === "passed").at(-1);
      return `「${stage.name}」${step?.botName ?? ""}：${textPreview(step?.report ?? "", 1_500)}`;
    });
    const reworks = Object.values(run.returns).reduce((sum, count) => sum + count, 0);
    await this.tell(run, `已完成 · ${run.title}`, `${reworks ? `中途退回 ${reworks} 次后` : ""}全部阶段通过。\n\n${summary.join("\n\n")}`);
    return run;
  }

  /** Tells the session that started the run. Missing or archived sessions only lose the notice; the run card still shows it. */
  private async tell(run: BotFlowRun, heading: string, text: string): Promise<void> {
    const sessionId = run.sourceSessionId;
    const session = sessionId ? this.deps.session(sessionId) : undefined;
    if (!session || session.archivedAt || isRemoteCopy(session)) return;
    try { await this.deps.notify(session.id, `bot-flow:${hash(run.id, run.status, String(run.steps.length))}`, `「${run.flowName}」${heading}`, text); }
    catch (error) { this.deps.log(`Bot flow notice ${run.id}: ${String(error)}`); }
  }

  private saveRun(run: BotFlowRun): BotFlowRun {
    run.updatedAt = new Date().toISOString();
    this.store.db.prepare("UPDATE studio_bot_flow_runs SET status = ?, data = ? WHERE id = ?").run(run.status, JSON.stringify(run), run.id);
    this.deps.publish();
    return run;
  }

  private serial<T>(id: Id, action: () => Promise<T>): Promise<T> {
    const result = (this.operations.get(id) ?? Promise.resolve()).catch(() => {}).then(action);
    const release = () => { if (this.operations.get(id) === result) this.operations.delete(id); };
    this.operations.set(id, result);
    void result.then(release, release);
    return result;
  }
}
