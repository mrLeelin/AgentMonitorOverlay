import type { OrderEditModeTest, OrderUnityScope, TaskAcceptanceCheck, TaskResult } from "@amo-studio/protocol";
import { EDITMODE_KIT_VERSION } from "./editmode-kit.js";
import { HostError } from "../../core/shared.js";
import { orderEditModeTest } from "./editmode-source.js";
import { unityMethod } from "./unity-input.js";

// The lead owns the interpretation. Only frozen decisions and proof references are checked here.
export function assertOrderRun(scope: OrderUnityScope, mode: OrderUnityScope["mode"] | undefined,
  checks: TaskAcceptanceCheck[], workerId?: string) {
  if (mode !== scope.mode)
    throw new HostError("bad_request", "请按派工时确定的 " + (scope.mode === "editmode" ? "EditMode" : "PlayMode") + " 入口提交，不能换用其他模式或静态结论。");
  if (!checks.some(row => row.deferTo))
    throw new HostError("bad_request", "请保留派工时确定的待共享实测项。");
  // The summary has no worker-local requiredId. carryPendingChecks checks its exact criterion, order and videoStep.
  if (workerId) for (const index of scope.visualSteps) {
    const row = checks.find(check => check.requiredId === workerId + "/" + index);
    if (!row?.videoStep || !row.deferTo) throw new HostError("bad_request", "第 " + index + " 项须保留共享实测和 videoStep 画面证据。");
  }
}

export function parseOrderTest(raw: unknown): OrderEditModeTest | undefined {
  if (raw === undefined) return;
  const parsed = orderEditModeTest.safeParse(raw);
  if (!parsed.success) throw new HostError("bad_request", "请按工单 plan 返回的独立 EditMode 测试路径、方法和程序集名称填写 unityEditModeTest。");
  const test = parsed.data;
  unityMethod(test.method, true, true);
  const references = new Set(test.assemblyReferences);
  if (test.uiKit) {
    if (test.uiKit !== EDITMODE_KIT_VERSION) throw new HostError("bad_request", "UI 预览工具版本已变化，请核对 plan.shared.uiKit。");
    if (test.logicOnly) throw new HostError("bad_request", "UI 预览不能声明 logicOnly。");
    for (const ref of references) if (ref.toLowerCase() === "unityengine.ui" && ref !== "UnityEngine.UI")
      throw new HostError("bad_request", "UI 预览使用 UnityEngine.UI，请核对程序集名称的大小写。");
    references.add("UnityEngine.UI");
    if (references.size > 32) throw new HostError("bad_request", "独立 EditMode 程序集引用（含 UnityEngine.UI）不能超过 32 个。");
  }
  return { ...test, assemblyReferences: [...references].sort() };
}

export function assertOrderTestScope(test: OrderEditModeTest, scope: { runtime: boolean; visual: boolean }, checks: TaskAcceptanceCheck[], dynamic: boolean) {
  if (scope.runtime) throw new HostError("bad_request", "原派工已要求 PlayMode，不能降为 EditMode。");
  const visual = dynamic || !!test.uiKit || scope.visual || checks.some(c => c.videoStep || c.testEvidence?.binding);
  if (test.logicOnly && visual) throw new HostError("bad_request", "界面、交互及动态绑定必须保留本版画面证据，不可使用 logicOnly。");
  if (visual && !checks.some(c => c.videoStep)) throw new HostError("bad_request", "界面或交互请在对应共享实测项中填写 videoStep，保留真实图片和操作证据。");
  if (!checks.some(c => c.deferTo)) throw new HostError("bad_request", "独立 EditMode 测试必须包含待共享实测项。");
}

export function orderMethod(result: Pick<TaskResult, "unityEditModeTest" | "unityPlayModeTest">, fallback?: string) {
  const test = result.unityEditModeTest;
  return test ? "UnityTests.EditMode." + test.method : "UnityTests.PlayMode." + (result.unityPlayModeTest ?? fallback);
}
