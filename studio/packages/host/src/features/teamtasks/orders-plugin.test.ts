import { expect, it } from "vitest";
import { ordersOperations } from "../../plugins/orders.js";
import orders from "../../plugins/packages/orders.js";

it("reserves running slots and admits eligible queued jobs in FIFO order", () => {
  const rows = [
    { id: "wrong-account", queued: true, sameAccount: false, approved: true, failedLead: false },
    { id: "first", queued: true, sameAccount: true, approved: false, failedLead: false },
    { id: "second", queued: true, sameAccount: true, approved: true, failedLead: false },
    { id: "occupied", queued: false, sameAccount: false, approved: true, failedLead: false },
    { id: "failed", queued: false, sameAccount: false, approved: true, failedLead: true },
  ];
  const dispatch = orders.handlers["orders.dispatch"];
  expect(dispatch({ capacity: 1, rows })).toEqual({ ready: [] });
  expect(dispatch({ capacity: 2, rows })).toEqual({ ready: ["first"] });
  const result = dispatch({ capacity: 3, rows });
  expect(result).toEqual({ ready: ["first", "second"] });
  expect(ordersOperations["orders.dispatch"].reply.parse(result)).toEqual(result);
});

it("fits the delivery budget while retaining the evidence for each section", () => {
  const result = orders.handlers["orders.delivery"]({
    summary: "本轮交付".repeat(500), verification: "离线核对".repeat(300), limit: 320,
    acceptanceChecks: [{ criterion: "完成条件", status: "needs-human", detail: "复查显示" }],
    pushed: { branch: "develop", commit: "submitted" },
    integrated: { commit: "local", evidence: { environment: "隔离夹具", tested: "流程", untested: "", artifacts: "核对记录" } },
  });
  expect(result.text.length).toBeLessThanOrEqual(320);
  for (const line of ["人工验收通过", "已推送 origin/develop，提交 submitted", "交付摘要", "验证记录", "【需人工验证】完成条件",
    "已接入本地提交 local", "未测：无记录", "证据：核对记录", "（内容已截断）"]) expect(result.text).toContain(line);
  expect(ordersOperations["orders.delivery"].reply.parse(result)).toEqual(result);
});
