import type { TaskAcceptanceCheck } from "@amo-studio/protocol";
import { expect, it } from "vitest";
import { assertOrderRun, assertOrderTestScope, orderMethod, parseOrderTest } from "./order-test.js";
import { EDITMODE_KIT_VERSION } from "./editmode-kit.js";
import { unityScopeInput } from "../../store/task-ownership.js";
import { previewVerification } from "./unity-input.js";

const test = { file: "Assets/Tests/AmoEditMode/OrderTests.cs", method: "Game.Tests.Verify" };
const logic = { ...test, logicOnly: true as const };
const pending: TaskAcceptanceCheck = { criterion: "检验加法", status: "unverified", deferTo: "shared", detail: "待共享实测" };
const request = { action: "plan", method: test.method };

it("keeps the lead's choice and visual row even when the label looks like a runtime instruction", () => {
  const scope = unityScopeInput.parse({ mode: "editmode", reason: "只验证按钮上的文字", visualSteps: [2] });
  const row = { ...pending, criterion: "[共享实测] 按钮显示进入游戏", videoStep: "核对实际文字", requiredId: "t/2" };
  expect(() => assertOrderRun(scope, "editmode", [row], "t")).not.toThrow();
  expect(() => assertOrderRun(scope, "playmode", [row], "t")).toThrow("EditMode");
  expect(() => assertOrderRun(scope, undefined, [row], "t")).toThrow("EditMode");
  expect(() => assertOrderRun(scope, "editmode", [{ ...row, requiredId: "t/1" }], "t")).toThrow("第 2 项");
  expect(() => assertOrderRun(scope, "editmode", [{ ...row, videoStep: undefined }], "t")).toThrow("videoStep");
  expect(() => assertOrderRun({ ...scope, mode: "playmode" }, "editmode", [row])).toThrow("PlayMode");
  expect(() => assertOrderRun(scope, "editmode", [{ ...row, deferTo: undefined }])).toThrow("共享实测");
  for (const fields of [{ mode: "auto" }, { visualSteps: [0] }, { visualSteps: [1, 1] }, { reason: " " }])
    expect(unityScopeInput.safeParse({ ...scope, ...fields }).success).toBe(false);
});

it("preserves older approved runtime requirements independently of the current title", () => {
  const plan = previewVerification({ ...request, checks: ["editmode"] }, "order", false, undefined, true);
  expect(plan.shared).toMatchObject({ mode: "visual", submissionFields: { unityPlayModeTest: test.method } });
  expect(plan.blocked.join("")).toContain("PlayMode");
  expect(() => assertOrderTestScope(test, { runtime: true, visual: false }, [pending], false)).toThrow(/PlayMode/);
});

it("pins an optional UI kit, adds one reference, and rejects arbitrary inputs and logic-only proofs", () => {
  const input = { ...test, uiKit: EDITMODE_KIT_VERSION, assemblyReferences: ["UnityEngine.UI", "Game.Core"] };
  const parsed = parseOrderTest(input)!;
  expect(parsed.assemblyReferences).toEqual(["Game.Core", "UnityEngine.UI"]);
  expect(parseOrderTest({ ...test, uiKit: input.uiKit })?.assemblyReferences).toEqual(["UnityEngine.UI"]);
  expect(() => parseOrderTest({ ...input, assemblyReferences: Array.from({ length: 32 }, (_, index) => "Game" + index) })).toThrow("32");
  for (const fields of [{ uiKit: "0".repeat(64) }, { uiKit: "helper.cs" }, { logicOnly: true }, { assemblyReferences: ["unityengine.UI"] }])
    expect(() => parseOrderTest({ ...input, ...fields })).toThrow();
  expect(() => assertOrderTestScope(parsed, { runtime: false, visual: false }, [pending], false)).toThrow("videoStep");
});

it("requires a shared runtime check even for pure logic, and retains all visual evidence for UI and binding", () => {
  const local = { runtime: false, visual: false }, ui = { ...local, visual: true };
  const shown = { ...pending, videoStep: "点击按钮" };
  const bound = { ...pending, testEvidence: { isolation: "隔离", diffReview: "已核对", binding: { entry: "Refresh", samples: [] } } };
  expect(() => assertOrderTestScope(logic, local, [pending], false)).not.toThrow();
  expect(() => assertOrderTestScope(logic, local, [{ ...pending, deferTo: undefined }], false)).toThrow(/待共享实测/);
  expect(() => assertOrderTestScope(logic, local, [pending], true)).toThrow(/logicOnly/);
  expect(() => assertOrderTestScope(logic, local, [bound], false)).toThrow(/logicOnly/);
  expect(() => assertOrderTestScope(logic, local, [shown], false)).toThrow(/logicOnly/);
  expect(() => assertOrderTestScope(logic, ui, [pending], false)).toThrow(/logicOnly/);
  expect(() => assertOrderTestScope(test, ui, [pending], false)).toThrow(/videoStep/);
  expect(() => assertOrderTestScope(test, ui, [shown], false)).not.toThrow();
});

it("keeps ordinary visual orders in EditMode unless a PlayMode run or a batch is explicitly requested", () => {
  const visual = { ...request, checks: ["visual"] };
  expect(previewVerification(visual, "order").shared).toMatchObject({ mode: "editmode", submissionFields: { unityEditModeTest: { method: test.method } } });
  expect(previewVerification({ ...visual, method: "UnityTests.PlayMode." + test.method }, "order").shared?.mode).toBe("visual");
  expect(previewVerification({ ...visual, additionalTests: ["Game.Tests.Also"] }, "order").shared?.mode).toBe("visual");
  expect(() => previewVerification({ ...visual, method: "UnityTests.EditMode." + test.method, checks: ["test"] }, "order")).toThrow(/混用/);
});

it("validates one scoped file and preserves the EditMode namespace as part of the exact C# method", () => {
  const method = "UnityTests.EditMode." + test.method;
  expect(previewVerification({ ...request, method }, "order").shared).toMatchObject({ submissionFields: { unityEditModeTest: { method } } });
  const parsed = parseOrderTest({ ...test, method, assemblyReferences: ["Game.UI", "Game.Core"] });
  expect(parsed).toEqual({ ...test, method, assemblyReferences: ["Game.Core", "Game.UI"] });
  expect(orderMethod({ unityEditModeTest: parsed })).toBe("UnityTests.EditMode." + method);
  expect(orderMethod({ unityPlayModeTest: test.method })).toBe("UnityTests.PlayMode." + test.method);
  expect(parseOrderTest(undefined)).toBeUndefined();
  for (const input of [{ file: "Assets/../AmoEditMode/Bad.cs" }, { file: "Assets/Tests/Bad.cs" }, { file: "UnityTests/EditMode/Bad.cs" },
    { method: "UnityTests.PlayMode.Game.Tests.Verify" }, { method: "Verify" }, { assemblyReferences: ["A", "a"] },
    { assemblyReferences: ["Game.Core.dll"] }, { logicOnly: "true" }, { snapshotPaths: ["Assets/Main.cs"] }])
    expect(() => parseOrderTest({ ...test, ...input })).toThrow(/EditMode/);
});
