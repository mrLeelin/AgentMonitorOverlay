import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ResponsibilityChain, ResponsibilityInteraction, ResponsibilityNode } from "@amo-studio/protocol";
import { responsibilityBranches, workStatus } from "./responsibilityProjection.js";
import { ResponsibilityBranches } from "./ResponsibilityBranches.js";

const actor = (id: string) => ({ id, name: "同名机器人" });
const node = (id: string, lead = false): ResponsibilityNode => ({
  id, title: "同名工作", project: "界面", lead, bot: actor("a"), column: "doing", status: "等待进展", updatedAt: "2026-12-30", pending: 0,
});
const group = { kind: "group" as const, id: "g", label: "工作组" };
const main: ResponsibilityChain = { rootId: "root", origin: group, contact: group, nodes: [node("root", true), { ...node("managed", true), parentId: "root" }, { ...node("child"), parentId: "managed", pending: 1 }], actions: [] };
const ask = (id: string, from: string, to: string, parentId?: string): ResponsibilityInteraction => ({
  id, createdAt: "2026-12-30", groupId: "g", text: "核对入口", recipient: actor(to), sender: actor(from), parentId, status: "待回复",
});
describe("outer responsibility projection", () => {
  it("derives work and request icons from state even when their captions change", () => {
    const jobs: ResponsibilityChain[] = [
      { ...main, nodes:[{...node("root"),status:"已完成"}] },
      { ...main, rootId:"finished", nodes:[{...node("finished"),column:"done",status:"Accepted"}] },
      { ...main, rootId:"failed", nodes:[{...node("failed"),issue:"Tool blocked",status:"已验收"}] },
      { ...main, rootId:"supplement", nodes:[{...node("supplement"),column:"done"}],
        outcome:{id:"v1",status:"Delivered",summary:"",verification:"",supplement:true} },
    ];
    const {rows}=responsibilityBranches(jobs,[
      {...ask("done","a","b"),status:"Reply",requestState:"completed",result:"OK"},
      {...ask("failed","a","b"),status:"已完成",requestState:"failed"},
      {...ask("old","a","b"),status:"失败"},
    ]);
    expect(rows.get("root")).toMatchObject({status:"已完成",tone:"normal"});
    expect(rows.get("finished")).toMatchObject({status:"Accepted",tone:"done"});
    expect(rows.get("failed")?.tone).toBe("warn");
    expect(rows.get("supplement")?.tone).toBe("warn");
    expect(rows.get("request:done")?.tone).toBe("done");
    expect(rows.get("request:failed")?.tone).toBe("warn");
    expect(rows.get("request:old")).toMatchObject({status:"失败",tone:"normal"});
  });

  it("aggregates actual child activity and leaves a legacy child caption alone", () => {
    const child={...node("child"),parentId:"root",status:"进行中"};
    const status=(activity?: ResponsibilityNode["activity"])=>workStatus({...main,nodes:[node("root"),{...child,activity}]});
    expect(status()).toBe("等待进展");
    expect(status("awaiting-manager")).toBe("等主控处理");
    expect(status("running")).toBe("进行中");
    expect(status("issue")).toBe("需关注");
  });

  it("does not show a waiting clock on a legacy reply without a structured request state", () => {
    const tree=responsibilityBranches([],[
      {...ask("legacy","a","b"),status:"已回复"},
      {...ask("live","a","b"),status:"处理中",requestState:"running"},
    ]);
    const html=renderToStaticMarkup(createElement(ResponsibilityBranches,{tree,selected:"request:legacy",mode:"tree",select:()=>{}}));
    expect(html).toContain('data-tone="normal">已回复</small>');
    expect(html).toContain("</svg>处理中</small>");
  });

  it("keeps managed work private, binds repeated contacts to real requests, and counts an assignment once", () => {
    const jobs = [main, ...["second", "third", "fourth"].map(id => ({ ...main, rootId: id, nodes: [node(id)] }))];
    const assignment = { ...ask("request1", "a", "b"), workId: "second" };
    const tree = responsibilityBranches(jobs, [assignment, assignment, ask("request2", "b", "a", assignment.id)]);
    expect([...tree.rows.values()].filter(r => r.work)).toHaveLength(4);
    expect(tree.rows.has("managed")).toBe(false);
    expect(tree.rows.has("child")).toBe(false);
    expect(tree.rows.get("second")?.parent).toBe("request:request1");
    expect(tree.rows.get("request:request2")?.parent).toBe("request:request1");
    expect(tree.rows.get("root")?.parent).toBe("bot:group:g:a");
    expect(tree.rows.get("request:request1")?.parent).toBe("bot:group:g:a");
  });
  it("retains real approvals on hidden children and does not infer relationships from a bot name", () => {
    expect(workStatus({ ...main, actions: [{ taskId: "child", revision: "r", request: { kind: "decision", decision: { id: "d", sessionId: "s", question: "确认吗", detail: "", options: [], createdAt: "2026-12-30" } } }] })).toBe("等你处理 1");
    const { rows, children } = responsibilityBranches([], [ask("x", "a", "b", "y"), ask("y", "b", "a", "x")]);
    expect(rows.size).toBe(2);
    expect(children.get(undefined)).toHaveLength(1);
  });
});
