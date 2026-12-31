import { expect, it } from "vitest";
import { gorillaBoardSource, type IntakeCenter, type IntakeDelivery, type IntakeScope } from "@amo-studio/protocol";
import { assertDeliveryBinding, deliveryBinding } from "./delivery-binding.js";
import { readIntakeSettings } from "./intake-center.js";

const project = "pj_gameplay", source = gorillaBoardSource(project);
const target: IntakeDelivery = { branch: "feature/merge", mode: "auto" };
const scope = (id = "game", projectId = project): IntakeScope => ({
  id, workspaceId: "game-workspace", conditions: { enabled: true, keywords: [], requesters: [], projectIds: [projectId], delivery: target },
});
function fixture(...scopes: IntakeScope[]) {
  const settings: IntakeCenter = { version: 2, enabled: false, scopes, assignments: [] };
  return { getKv: (key: string) => key === "team-board:intake-center" ? { value: JSON.stringify(settings), updatedAt: "" } : undefined };
}

it("binds separate boards to separate branches even during a global intake pause", () => {
  const daily = scope("daily", "pj_dailydev");
  daily.conditions.delivery = { branch: "main", mode: "manual" };
  const store = fixture(scope(), daily);
  expect(readIntakeSettings(store).scopes.map(s => s.conditions.startBranch)).toEqual(["feature/merge", "main"]);
  expect(deliveryBinding(store, source)).toEqual({ workspaceId: daily.workspaceId, ...target });
  expect(deliveryBinding(store, gorillaBoardSource("pj_dailydev"))).toEqual({ workspaceId: daily.workspaceId, branch: "main", mode: "manual" });
  expect(deliveryBinding(store, gorillaBoardSource("pj_others"))).toBeUndefined();
  daily.conditions.enabled = false;
  expect(deliveryBinding(store, gorillaBoardSource("pj_dailydev"))).toBeUndefined();
});

it("refuses board ambiguity and card overrides without breaking unbound rules", () => {
  expect(() => readIntakeSettings(fixture(scope(), scope("duplicate")))).toThrow(/一条/);
  const s = scope();
  for (const fields of [{ projectIds: [] }, { projectIds: [project, "pj_dailydev"] }, { allowCardBranch: true }, { startBranch: "main" }]) {
    expect(() => readIntakeSettings(fixture({ ...s, conditions: { ...s.conditions, ...fields } }))).toThrow(/验收分支/);
  }
  s.conditions.delivery = undefined;
  s.conditions.allowCardBranch = true;
  expect(readIntakeSettings(fixture(s)).scopes[0]?.conditions.allowCardBranch).toBe(true);
});

it.each(["", "-f", "refs/heads/main", "HEAD", "amo/review/x", "x:y", "a..b", "a/.git", "a//b", "a.lock", "a@{1}", "a\\b", "x*", "a b"])("refuses unsafe target %j", (branch) => {
  const s = scope();
  s.conditions.delivery = { ...target, branch };
  expect(() => readIntakeSettings(fixture(s))).toThrow(/验收分支/);
});

it("requires a matching preview and isolated project at handoff and refuses corrupt settings", () => {
  const store = fixture(scope());
  const input = { workspaceId: "game-workspace", expectedDelivery: target };
  expect(assertDeliveryBinding(store, source, input)).toEqual({ workspaceId: input.workspaceId, ...target });
  for (const fields of [{ workspaceId: "other" }, { startBranch: "other" }, { useWorktree: false }, { expectedDelivery: null },
    { expectedDelivery: undefined }, { expectedDelivery: { ...target, mode: "manual" as const } }]) {
    expect(() => assertDeliveryBinding(store, source, { ...input, ...fields })).toThrow(/验收分支/);
  }
  expect(() => assertDeliveryBinding(fixture(), source, input)).toThrow(/验收分支/);
  expect(() => deliveryBinding({ getKv: () => ({ value: "{", updatedAt: "" }) }, source)).toThrow(/修复/);
});
