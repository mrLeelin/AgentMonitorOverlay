import { UNITY_PLAYMODE_TEST_NAME } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";

/** The wire format keeps unityPlayModeTest for existing tools and saved deliveries. */
export function assertPlayModeEntry(entry: unknown, hasChecks: boolean): void {
  if (entry !== undefined && (typeof entry !== "string" || entry.length > 230 ||
      entry.startsWith("UnityTests.PlayMode.") || !UNITY_PLAYMODE_TEST_NAME.test(entry) || !hasChecks)) {
    throw new HostError("bad_request", "请提供完整的 PlayMode 测试方法名和对应的 acceptanceChecks。方法名从命名空间开始。");
  }
}

export function assertPlayModeScope(entry: string | undefined, rootCandidate: boolean, deferred: boolean): void {
  if (rootCandidate && deferred && !entry) throw new HostError("bad_request", "汇总含待正式验证项，请指定本版共享验收的 unityPlayModeTest。");
  if (entry && !rootCandidate) throw new HostError("bad_request", "只有共享 Unity 工单的总主控交付可以指定自动排队的 PlayMode 测试。");
}

/** Only called for an unverified child before its root can run the candidate. */
export function pendingRunNotice(review: string, resultId: string) {
  const missing = /(?:尚无|尚未|没有|缺少|未提供|未生成)\s*(?:同轮|本轮|正式|真实|实际)?\s*(?:共享\s*)?(?:Unity\s*)?(?:run\s*Id|PlayMode|NUnit|录像|帧回放|frame-index)|\b(?:missing|no|without)\s+(?:shared\s+)?(?:Unity\s+)?(?:run\s*id|PlayMode|NUnit|recording)\b/i.test(review);
  if (!missing) return;
  const message = "共享 Unity 必须由总主控先提交候选才会启动。请核对执行卡的可冻结源码、测试入口和静态证据；如果具备这些证据，验收本次源码交付，再由总主控提交含 unityPlayModeTest 的候选。各项实测暂记未验证。若有源码或静态证据问题，请指出执行卡能直接修正的具体问题。";
  return { id: `i-${resultId}-unity-candidate-order`, message, text: `【Studio 自动纠正共享 Unity 交付顺序】\n执行交付 ${resultId} 仍待审核。\n${message}` };
}
