import { expect, it } from "vitest";
import type { FocusIndex, PlaneBotAttention, StateSnapshot, Task } from "@amo-studio/protocol";
import { exampleTasks, exampleSessions } from "@amo-studio/testkit";
import { focusOwners, focusPrompts } from "./owners.js";

const task = (id: string, patch: Partial<Task> = {}): Task => ({...exampleTasks[0]!, id, title: id, archivedAt:null, ...patch});
const root = task("lead",{lead:true});
const child = task("child",{managerTaskId:root.id});
const extra = task("extra");
const tasks = [root, child, extra, task("bot-home",{botId:"art"})];
const empty:FocusIndex = {contacts:[], requests:[], operations:[], conversations:[]};
const ticket:PlaneBotAttention = { id:"order", rootTaskId:"lead", taskId:null, botName:"设计", botTaskId:"bot-home", botSessionId:null,
  requestTaskIds:["child"], state:"awaiting-user", pendingOperation:true, item:{number:"1",title:"图标"} };

it("tracks the contact rather than the holder and the commission rather than the number of running tasks", () => {
  const contacts = [root, extra].map(t=>({rootId:t.id,contact:{kind:"group" as const,id:"team"}}));
  const owners = focusOwners(tasks,{ ...empty, contacts },[]);
  expect(owners("child")).toMatchObject({key:"group:team", work:"task:lead"});
  expect(owners("extra")).toMatchObject({key:"group:team", work:"task:extra"});
  expect(owners("bot-home").key).toBe("bot:art");
  const operations = [root,extra].map(t=>({taskId:t.id, operation:"relay"}));
  const relay = focusOwners(tasks,{ ...empty,contacts,operations },[]);
  expect(relay("child").work).toBe(relay("extra").work);
  const moved = focusOwners(tasks,{ ...empty,contacts:[{rootId:"lead",contact:{kind:"bot",id:"art",sessionId:"temp"}}] },[]);
  expect(moved("child")).toMatchObject({key:"bot:art",contact:{sessionId:"temp"}});
  expect(moved("extra").key).toBe("task:extra");
  const orders=focusOwners(tasks,empty,[ticket,{...ticket,id:"other",rootTaskId:"extra",requestTaskIds:[]}]);
  expect([orders("child").key,orders("extra").key,orders("bot-home").key]).toEqual(["order:order","order:other","bot:art"]);
});

it("keeps a personal operation and a question on the same ticket, excluding the requester and stale deliveries", () => {
  const session = {...exampleSessions[0]!, id:"s", taskId:"child",status:"awaiting-answer" as const,archivedAt:null};
  const state = { tasks, sessions:[session] } as StateSnapshot;
  const requests:FocusIndex["requests"] = [
    {itemId:"operation",version:"1",kind:"operation",taskId:"child",sessionId:"s"},
    {itemId:"question",version:"2",kind:"question",taskId:"child",sessionId:"s"},
  ];
  const result = focusPrompts(state,[],[ticket],{ ...empty,requests },new Set(),[]);
  expect(result.requests).toEqual(requests);
  expect([result.planeNeeds,result.waiting,result.asks]).toEqual([[],[],[]]);
  const cleared={...state,sessions:[{...session,status:"idle" as const}]};
  expect(focusPrompts(cleared,[],[{...ticket,pendingOperation:undefined,awaitingRequester:true}],empty,new Set(),[]).planeNeeds).toEqual([]);
  const delivered = {...cleared,tasks:[task("lead",{lead:true,column:"done",finalDelivery:{mode:"auto",delivered:true,deliveredId:"v3"}})]};
  expect(focusPrompts(delivered,[],[],empty,new Set(["lead"]),[]).deliveries).toMatchObject([{key:"supplement:v3",supplement:true}]);
  expect(focusPrompts(delivered,[],[],empty,new Set(),[]).deliveries).toEqual([]);
});
