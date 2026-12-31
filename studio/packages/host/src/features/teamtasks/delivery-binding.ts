import { gorillaProjectFromSource, intakeDeliveryForProject, type IntakeDelivery, type PlaneBotIntake } from "@amo-studio/protocol";
import { HostError } from "../../core/shared.js";
import { readIntakeSettings } from "./intake-center.js";

type SettingsStore = Parameters<typeof readIntakeSettings>[0];
export type DeliveryBinding = IntakeDelivery & { workspaceId: string };

export function deliveryBinding(store: SettingsStore, source: string): DeliveryBinding | undefined {
  const projectId = gorillaProjectFromSource(source);
  if (!projectId) return;
  try { return intakeDeliveryForProject(readIntakeSettings(store), projectId); }
  catch { throw new HostError("conflict", "无法核对验收分支，请先修复团队任务的接单设置。"); }
}

/** The client can attest to the displayed policy, but cannot grant a push by sending one. */
export function assertDeliveryBinding(store: SettingsStore, source: string,
  input: Pick<PlaneBotIntake, "workspaceId" | "startBranch" | "useWorktree" | "expectedDelivery">): DeliveryBinding | undefined {
  const binding = deliveryBinding(store, source);
  const expected = input.expectedDelivery;
  if (binding ? expected?.branch !== binding.branch || expected.mode !== binding.mode : expected != null) {
    throw new HostError("conflict", "验收分支或交付方式已变化，请重新打开接单窗口。");
  }
  if (binding && (input.workspaceId !== binding.workspaceId || (input.startBranch !== undefined && input.startBranch !== binding.branch) || input.useWorktree === false)) {
    throw new HostError("conflict", "请按看板绑定的本地项目和验收分支，使用独立工作树接单。");
  }
  return binding;
}
