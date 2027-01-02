import { UNITY_PLAYMODE_TEST_NAME, type TaskAcceptanceCheck } from "@amo-studio/protocol";
import { OBSERVED_LIMIT, UNITY_CHECK, UNITY_COMPLETE, UNITY_READY, UnityCheckReader } from "../../plugins/unity-checks.js";
import { verifiedRunCheck } from "./acceptance-checks.js";
import { HostError } from "../../core/shared.js";
import { checkTestDeclaration } from "../../core/unity-declaration.js";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";

export type PlayModeReportPlan = {
  playModeCheckCount?: number;
  playModePreview?: { index: number; observed: string }[];
};

/** Validate the fixture's emission plan, never copy synthetic values into a delivery or a run. */
export function checkPlayModeReport(checks: readonly TaskAcceptanceCheck[], plan: PlayModeReportPlan, root: boolean) {
  const preview = plan.playModePreview, count = plan.playModeCheckCount ?? preview?.length;
  if ((root || count !== undefined) && count !== checks.length)
    throw new HostError("bad_request", `请按夹具实际输出填写 playModeCheckCount，当前${count ?? "未提供"}，候选有 ${checks.length} 项。含静态检查也须逐项产生真实 CHECK，编号从 1 开始。`);
  for (const [i, check] of checks.entries()) {
    const binding = check.testEvidence?.binding;
    if (!binding) continue;
    // Every planned expected pair is required in the final observations. Even the shortest passing encoding must fit.
    const samples = binding.samples.filter(s => s.expected).map(({ input, expected }) => ({ input, expected, display: expected }));
    const min = JSON.stringify({ entry: binding.entry, samples }).length;
    if (min > OBSERVED_LIMIT) throw new HostError("bad_request", `CHECK ${i + 1} 的动态绑定预期至少需要 ${min} 字符，超过 ${OBSERVED_LIMIT}。请精简字段表述，保留所有必测输入、预期和实际显示。`);
  }
  if (!preview) return;
  const reader = new UnityCheckReader(true);
  reader.line(UNITY_READY);
  for (const row of preview) reader.line(UNITY_CHECK + JSON.stringify({ index: row.index, observed: row.observed, passed: true }));
  reader.line(UNITY_COMPLETE);
  const result = reader.result(checks.length);
  if (!result.complete) throw new HostError("bad_request", result.protocolError ?? "预检缺少完整的 CHECK。");
  for (const row of result.checks) {
    if (!verifiedRunCheck(checks[row.index - 1]!, row.observed))
      throw new HostError("bad_request", `CHECK ${row.index} 预览不符合动态绑定要求，核对 entry、两组不同输入、expected 和 display。预览不能代替实测。`);
  }
}

/** Shared source preflight only. NUnit still decides whether the selected test is runnable. */
export function checkPlayModeSource(cwd: string | undefined, file: unknown, method: unknown, edit = false): string {
  if (!cwd || typeof file !== "string" || file.length > 1024 || !/\.cs$/i.test(file) ||
      /[:\0]/.test(file) || file.split(/[\\/]/).some(part => !part || part === "." || part === ".." || /^\.git$/i.test(part)) || !method) {
    if (edit) throw new HostError("bad_request", "请核对 unityEditModeTest 的测试文件和完整方法名。");
    throw new HostError("bad_request", "共享运行项请填写 playModeFile（工作树相对 .cs 路径）和完整测试名（执行卡 playModeMethod，总主控 unityPlayModeTest）。尚未写好夹具请先补齐，技术阻塞请告知主控。");
  }
  assertPlayModeEntry(method, true);
  let source: string;
  try {
    const root = realpathSync(cwd), path = join(root, file);
    const local = relative(root, realpathSync(path));
    const stat = lstatSync(path);
    if (isAbsolute(local) || /^\.\.(?:[\\/]|$)/.test(local) || !stat.isFile() || stat.size > (edit ? 1 : 4) * 1024 * 1024) throw new Error();
    source = readFileSync(path, "utf8");
  } catch {
    if (edit) throw new HostError("conflict", "无法读取当前工作树内的独立 EditMode 测试文件，请核对相对路径和文件是否已落盘（上限 1 MiB）。");
    throw new HostError("conflict", "无法读取当前工作树内的 PlayMode 测试文件，请核对相对路径和文件是否已落盘（上限 4 MiB）。");
  }
  checkTestDeclaration(source, method as string);
  return (edit ? "EditMode" : "PlayMode") + " 源码预检（未运行） " + file + " · " + method;
}

/** The wire format keeps unityPlayModeTest for existing tools and saved deliveries. */
export function assertPlayModeEntry(entry: unknown, hasChecks: boolean): void {
  if (entry !== undefined && (typeof entry !== "string" || entry.length > 230 ||
      entry.startsWith("UnityTests.PlayMode.") || !UNITY_PLAYMODE_TEST_NAME.test(entry) || !hasChecks)) {
    throw new HostError("bad_request", "请提供完整的 PlayMode 测试方法名和对应的 acceptanceChecks。方法名从命名空间开始。");
  }
}

export function assertPlayModeScope(entry: string | undefined, rootCandidate: boolean, deferred: boolean): void {
  if (rootCandidate && deferred && !entry) throw new HostError("bad_request", "汇总含待正式验证项，请指定本版共享验收的 unityEditModeTest 或 unityPlayModeTest。");
  if (entry && !rootCandidate) throw new HostError("bad_request", "只有共享 Unity 工单的总主控交付可以指定自动排队的 PlayMode 测试。");
}

export function pendingRunNotice(checks?: readonly TaskAcceptanceCheck[]) {
  return checks?.some(row => row.deferTo)
    ? "\n待共享实测项由总主控提交候选后运行。先核对源码、测试入口和静态证据，暂缺运行号无需退回。"
    : "";
}
