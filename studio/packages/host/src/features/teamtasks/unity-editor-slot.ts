import { randomUUID } from "node:crypto";
import { editorProject, hasUnityEditorProject } from "./unity-project.js";
export { hasUnityEditorProject } from "./unity-project.js";
import type { Id } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import type { Store } from "../../store/store.js";
import { checkAdvice, DIAGNOSIS_MS, holdAdvice, HOLD_REPORT_MS, HOLD_WARNING_MS, STAGE_LABEL, type EditorCheck, type EditorProgress, type EditorStage, type TestOutcome } from "./editor-usage.js";
import { editModeCommands } from "./unity-editmode.js";
import { ResourceQueue, resourceCaller, type QueueHost, type QueueTicket } from "./resource-queue.js";
import { sameScope, type Receipt, type ReuseScope, type Run, type Sample } from "./resource-receipts.js";

// Keep the existing storage and message namespace. Older pending offers are still validated by Host.
const QUEUE_KEY = "unity-editor-slots";
const RECOVERY_KEY = "unity-editor-recovery";
export const UNITY_PROVIDER = "unity-editor";
type Preparation = { testMethod?: string; purpose?: "compile" | "inspect"; reuseScope?: ReuseScope };
type Options = Preparation & { outcome?: TestOutcome; stage?: EditorStage; inspectionId?: string; runId?: string; samples?: Sample[] };
type EditorState = Preparation & {
  run?: Run; check?: EditorCheck; reminded?: boolean;
  holdWarning?: boolean; holdReport?: boolean; yieldWarning?: boolean; progress?: EditorProgress;
};
type Ticket = QueueTicket & EditorState;
type Action = "status" | "acquire" | "progress" | "result" | "retest" | "release" | "cancel" | "confirm" | "reuse";

export const UNITY_EDITOR_GUIDANCE = [
  "仅操作本工程的共享 Unity Editor 时遵循以下规则，其他目录的独立任务使用各自工具。原项目验证直接用 Test 驱动。可重复验证必须先离线编写或复用 EditMode 测试，使用测试数据直接调用被测代码，批量断言、取证并清理。能预编译就先检查，别人测试时别往 Assets 写入半成品。",
  "不启动游戏、不切换 PlayMode、不登录真实账号、不逐步点击或反复 eval 探查。未覆盖的运行时行为标明未验证，不自动改用真实运行。正式验收仍走原流程。",
  "准备好后由原项目可写执行主会话用 unity_editor_slot({action:\"acquire\",projectPath,testMethod}) 排队，testMethod 填完整方法名。queued 时做独立工作或结束本轮等唤醒，再次 acquire。放弃用 cancel。",
  "仅 acquired 后核对工程、版本、已打开的实例和场景。可使用回执中 editMode.powershell 一次跑测，不另启 Unity。仅编译或短时只读核查用 purpose=compile 或 inspect。",
  "若 inspectionOnly=true，只读核对差异、未保存场景、测试和弹窗，确认安全才用 confirm 携带 inspectionId 并再次 acquire。无法确认时交还并报告。",
  "同卡复查可用 reuse 携带 testMethod 和 reuseScope（entry、sampleVersion、environment 含编辑器版本及构建目标）。首次 acquire 附同样参数，按脚本输出的 runId 与 testMethod 回报通过，动态绑定同时报 samples（input、expected、display）。正常交还后才能引用 testEvidence.editModeRunId，换版或换入口须复测。",
  "拿到测试结果立即用 result 回报 outcome。通过填 passed，业务失败填 failed，先存证、恢复后 release，再离线排查。现场不安全填 blocked。入口小错或缺证填 retryable，申请 retest，仅 retestGranted=true 时复测一次并再次回报 result。额外排查限 2 分钟，有人等待优先交还。",
  "status 查占用和等待数。占用满 5 分钟检查进展，满 10 分钟用 progress 回报 stage，有人等优先交还。不中断编译或测试，保护未保存现场，不代点弹窗。恢复后 release，本轮结束占用失效。",
].join("");

export function canUseUnityEditorSlot(store: Store, sessionId: Id): boolean {
  const owner = resourceCaller(store, sessionId);
  return !!owner && hasUnityEditorProject(owner.path);
}

export class UnityEditorSlots extends ResourceQueue<EditorState, Options> {
  constructor(host: QueueHost) {
    super(host, { provider: UNITY_PROVIDER, label: "编辑器", activity: "verification", queueKey: QUEUE_KEY, recoveryKey: RECOVERY_KEY,
      wakePrefix: "i-unity-editor-slot-", lifetime: "turn", legacyReceipts: true, resolve: editorProject,
      wake: name => `【编辑器排队】已轮到本会话，请在 2 分钟内重新调用 unity_editor_slot(action=acquire) 核实。多工程时请指定对应的 projectPath（${name}）。只有收到 acquired 后才可继续原授权范围的操作，结束恢复后 release。不再需要请 cancel。`,
      queued: "仅做独立准备，避免改动共享工程触发重新编译。可结束本轮等自动唤醒，收到通知后重新 acquire，返回 acquired 前不要操作 Editor。不再需要请 cancel。" });
  }

  protected prepare({ testMethod, purpose, reuseScope }: Options, prior?: Ticket): Preparation {
    if (testMethod && purpose) throw new HostError("bad_request", "测试填 testMethod，单独编译或核查才填 purpose。");
    if (prior && (testMethod || purpose) && (prior.testMethod && prior.testMethod !== testMethod || prior.purpose && prior.purpose !== purpose ||
        reuseScope && !sameScope(prior.reuseScope, reuseScope))) {
      throw new HostError("conflict", "本次排队已绑定其他用例或用途。请先恢复并交还编辑器或取消原排队。");
    }
    if (!testMethod && !purpose) {
      if (prior?.testMethod || prior?.purpose) return { testMethod: prior.testMethod, purpose: prior.purpose, reuseScope: prior.reuseScope };
      if (prior?.acquired || prior?.messageId) return {}; // A pre-test-method ticket can only inspect or release.
      throw new HostError("bad_request", "请先离线准备 EditMode 用例，填写完整 testMethod 再排队。仅编译或短时只读核查可填 purpose=compile 或 inspect。");
    }
    return { testMethod, purpose, reuseScope: reuseScope ?? prior?.reuseScope };
  }

  protected grant(t: Ticket): void {
    if (t.taskId && t.testMethod) this.receipts.invalidate(t.taskId, t.project, t.testMethod);
  }

  protected released(t: Ticket): Receipt | undefined {
    if (t.run?.passed && t.testMethod && t.reuseScope && t.run.version && t.run.version === this.version?.(t.project)) {
      return { project: t.project, method: t.testMethod, sessionId: t.sessionId, assignment: t.assignment, run: t.run, scope: t.reuseScope };
    }
  }

  protected usage(t: Ticket) { return { progress: t.progress, check: t.check }; }

  protected nextReminder(t: Ticket): number {
    if (!t.acquired) return Infinity;
    const hold = t.since === undefined || t.holdReport ? Infinity : t.since + (t.holdWarning ? HOLD_REPORT_MS : HOLD_WARNING_MS);
    return Math.min(hold, t.check && !t.reminded ? t.check.resultAt + DIAGNOSIS_MS : Infinity);
  }

  protected reminder(t: Ticket, waiting: number, now: number): string | undefined {
    const hold = holdAdvice(t.since, t.progress, waiting, now);
    const messages: string[] = [];
    if (hold.heldMs !== null && hold.heldMs >= HOLD_REPORT_MS && !t.holdReport) {
      t.holdWarning = t.holdReport = true;
      if (hold.stageRequired) messages.push("已占用编辑器 10 分钟。请立即用 unity_editor_slot(action=progress,stage=当前阶段) 说明进度，可填 compiling、testing、collecting、restoring 或 blocked。");
    } else if (hold.heldMs !== null && hold.heldMs >= HOLD_WARNING_MS && !t.holdWarning) {
      t.holdWarning = true;
      messages.push("已占用编辑器 5 分钟。请检查测试进度，仍在编译或测试时等它完成，分析和改代码放到交还后。");
    }
    if (hold.shouldYield && !t.yieldWarning) {
      t.yieldWarning = true;
      messages.push("已有其他卡等待。请完成正在进行的编译或测试，优先安全交还，不再启动新测试。");
    }
    if (t.check && !t.reminded && now >= t.check.resultAt + DIAGNOSIS_MS) {
      t.reminded = true;
      messages.push("收到首次实测结果已满 2 分钟。请完成正在运行的测试，勿继续现场排查。");
    }
    if (messages.length) return messages.join("") +
      `当前有 ${waiting} 张其他卡等待。保存证据、恢复本次改动后 release，勿强行停止或处理用户未保存的场景。`;
  }

  request(sessionId: Id, action: Action, projectPath?: string, options: Options = {}) {
    const { outcome, testMethod, stage } = options;
    if (action === "reuse") {
      if (!options.reuseScope || !testMethod) throw new HostError("bad_request", "请填写同一用例 testMethod 和 reuseScope。");
      const context = this.owner(sessionId);
      const project = editorProject(context.path, projectPath);
      const found = this.receipts.find(context.task.id, r => r.project === project && r.method === testMethod &&
        sameScope(r.scope, options.reuseScope));
      if (!found) return { state: "miss", note: "没有相同环境、样本和入口的测试回执，请按需排队。" };
      try { this.checkReceipt(context.task.id, sessionId, found.run.id, options.reuseScope.entry); }
      catch (error) {
        if (error instanceof HostError && error.code === "conflict") return { state: "miss", note: error.message };
        throw error;
      }
      return { state: "reused", mode: "EditMode", receipt: { provider: this.provider, runId: found.run.id }, testMethod, runId: found.run.id, version: found.run.version, scope: found.scope, samples: found.run.samples };
    }
    return this.operate(sessionId, action, projectPath, options, (holder, waitingCount, inspect, report) => {
      const { project } = holder, now = Date.now();
      if (action === "confirm") {
        this.confirm(holder, options.inspectionId);
        return { inspectionOnly: false, note: "现场已确认。再次 acquire 获取本轮测试脚本。" };
      }
      if (inspect) {
        if (action === "result" || action === "retest") throw new HostError("conflict", "请先核对上次异常交还的现场。");
        return { waitingCount, inspectionOnly: true, inspectionId: holder.attemptId,
          note: "上次占用异常结束。本轮仅可只读检查工程差异、未保存场景、测试状态和弹窗，不得编译或跑测。确认安全后用 confirm 携带 inspectionId，不安全时交还并报告，不替他人清理。" };
      }
      if (action === "progress") {
        if (!stage) throw new HostError("bad_request", "请用 stage 说明当前阶段。");
        if (holder.progress?.stage !== stage || holdAdvice(holder.since, holder.progress, waitingCount, now).stageRequired) {
          holder.progress = { stage, at: now };
          if (holder.since !== undefined && now - holder.since >= HOLD_REPORT_MS) {
            report(`编辑器已占用 ${Math.floor((now - holder.since) / 60_000)} 分钟，当前阶段为${STAGE_LABEL[stage]}。另有 ${waitingCount} 张卡等待。`);
          }
        }
      }
      const hold = holdAdvice(holder.since, holder.progress, waitingCount, now);
      if (action === "result") {
        if (!outcome) throw new HostError("bad_request", "请填写本次实测结果。");
        if (!holder.testMethod && (outcome === "passed" || outcome === "retryable")) throw new HostError("bad_request", "仅编译或核查不能记作测试通过或复测。请交还后携带 EditMode 用例重新申请。");
        const check = holder.check;
        if (outcome === "passed" && holder.reuseScope && (!holder.run || options.runId !== holder.run.id || testMethod !== holder.testMethod)) {
          throw new HostError("conflict", "请使用本次 EditMode 实测脚本输出的 runId 和 testMethod 回报结果。");
        }
        if (outcome === "passed" && holder.reuseScope && options.samples &&
            (new Set(options.samples.map(s => s.input)).size < 2 || options.samples.some(s => s.expected !== s.display))) {
          throw new HostError("bad_request", "请核对两组不同输入和完整显示值。实际与预期不符应回报 failed。");
        }
        if (!check) holder.check = { resultAt: now, outcome };
        else if (check.retestAt !== undefined && check.retestResultAt === undefined) {
          check.retestResultAt = now;
          check.retestOutcome = outcome;
        } else if ((check.retestOutcome ?? check.outcome) !== outcome) {
          throw new HostError("conflict", "本次结果已记录。请保留原始结果，只有获准复测后才能回报第二次结果。");
        }
      }
      let retestGranted = false;
      if (action === "retest" && holder.check && !hold.stageRequired && checkAdvice(holder.check, waitingCount, now).canRetest) {
        holder.check.retestAt = now;
        retestGranted = true;
      }
      const taskId = holder.taskId!;
      if (holder.testMethod && holder.reuseScope) {
        if ((!holder.run && action === "acquire" && !holder.check && !hold.stageRequired && !hold.shouldYield) || retestGranted) {
          holder.run = { id: randomUUID(), version: this.version?.(project), context: this.context(taskId) };
        }
        if (action === "result" && outcome === "passed" && holder.run && holder.run.passed === undefined) {
          holder.run.passed = !!holder.run.version && holder.run.context === this.context(taskId) && holder.run.version === this.version?.(project);
          if (holder.run.passed) holder.run.samples = options.samples;
        }
      }
      const advice = checkAdvice(holder.check, waitingCount, now);
      if (!holder.testMethod && !holder.check) {
        advice.next = holder.purpose ?? "inspect";
        advice.note = "本次仅限" + (holder.purpose === "compile" ? "编译" : "短时只读核查") + "，不启动游戏或逐步探查，完成后立即恢复并交还。功能验证先准备 EditMode 用例。";
      }
      if (!holder.check && holder.progress && holder.progress.stage !== "compiling") {
        advice.next = holder.progress.stage === "blocked" ? "protect" : "finish";
        advice.note = "当前阶段为" + STAGE_LABEL[holder.progress.stage] + "。请勿重复启动，完成已有测试并取证，保护用户现场，安全后交还。";
      }
      if (hold.stageRequired || hold.shouldYield) {
        advice.canRetest = false;
        if (hold.stageRequired) {
          advice.next = "progress";
          advice.note = "已占用满 10 分钟。请用 progress 和 stage 说明当前阶段，已完成可直接回报结果并安全交还。";
        } else if (!holder.check && advice.next !== "protect") {
          advice.next = "finish";
          advice.note = "仅完成已在进行的编译或测试，保存证据并恢复现场。";
        }
        if (hold.shouldYield) advice.note += "有其他卡等待，请优先安全交还，不再开始新测试。";
      }
      return { ...hold, ...advice, ...(action === "retest" && { retestGranted }),
        ...(holder.reuseScope && { reusableAfterRelease: !!holder.run?.passed }),
        ...(holder.testMethod && !hold.stageRequired && !hold.shouldYield && (advice.next === "run" && action === "acquire" || retestGranted) && {
          editMode: editModeCommands(project, holder.testMethod, holder.check && holder.check.resultAt + DIAGNOSIS_MS, holder.run?.id),
        }) };
    });
  }
}
