import type { PlaneBotJob, PlaneOriginalReview, PlaneUnityRun } from "@amo-studio/protocol";

type Progress = Pick<PlaneUnityRun, "state" | "waitReason" | "failureStage">;
export function unityStage(run?: Progress) {
  if (!run) return "准备 Unity 验收";
  if (run.failureStage === "environment") return "Unity 环境受阻";
  if (run.failureStage === "candidate") return "候选预检失败";
  if (run.waitReason === "foreground") return "等待确认验收方式";
  if (run.waitReason === "paused") return "Unity 验收已暂停";
  if (run.waitReason === "preflight") return "正在预检测试入口";
  if (run.waitReason === "externalEditor") return "等待 Unity 释放工程";
  return { queued: "Unity 测试排队中", preparing: "准备隔离工程", opening: "正在启动 Unity",
    playing: "Unity 自动测试中", recording: "正在保存画面", ready: "等待主控复核", failed: "Unity 测试未通过" }[run.state];
}

export function earlyStage(early: NonNullable<PlaneBotJob["activity"]>["earlyUnity"]) {
  if (!early || early.state === "deferred") return;
  if (early.state === "blocked") return early.run?.failureStage === "environment" ? "Unity 环境受阻" : "验收受阻，等待主控处理";
  if (early.state === "passed") return "等待主控复核";
  if (early.state === "failed") return "已退回执行卡";
  return early.run?.state === "ready" ? "正在核对实测证据" : unityStage(early.run);
}

export function unityProgressText(run?: Progress) {
  if (!run || run.state === "queued") return unityStage(run) + "，完成后会自动更新进度。";
  if (run.state === "failed") return run.failureStage === "environment" ? "已保留本版候选，待环境恢复后重试。" : "本轮未通过，请查看下方失败原因和运行日志。";
  if (run.state === "ready") return "实测结果和画面已收集，主控复核后自动生成验收报告。";
  if (run.state === "opening") return "正在等待 Unity 就绪，测试尚未开始。";
  if (run.state === "preparing") return "正在将本版代码和测试文件载入隔离工程。";
  return run.state === "recording" ? "正在收集截图或 GIF 和运行日志。" : "Unity 正在执行测试用例，结束后自动收集实测证据。";
}

// A manual note or a previous candidate's result cannot satisfy a required shared run.
export function needsUnityEvidence(review?: PlaneOriginalReview) {
  if (!review) return false;
  const unity = review.unity;
  if (!unity?.requiresVisual && !unity?.requiresRecording) return false;
  const run = unity.current;
  return !run || run.state !== "ready" || !!run.ephemeral || (!run.image && !run.video) || run.resultId !== review.resultId ||
    (!!review.commit && run.commit !== review.commit) || (!!unity.botVerification && !unity.botReport?.passed);
}
