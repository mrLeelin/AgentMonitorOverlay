import { describe, expect, it } from "vitest";
import type { BotGroupPost } from "@amo-studio/protocol";
import { activeDiscussion, breakGroup, encodeLayout, planTrips, roomsFor, type Resident } from "./layout.js";

const group={id:"art", name:"视觉",memberIds:["a","b"]};
const other={id:"dev", name:"开发",memberIds:["b","c"]};
function resident(id:string,slot:number,fields:Partial<Resident>={}):Resident {
  return {id,slot,status:"working",caption:"工作中",project:"",color:"",title:"",lead:false,group:"art",review:false,...fields};
}

describe("机器人办公室",()=>{
  it("空闲时跨岛轮换，小团队优先结伴聊天，单人轮流去街机和茶水间",()=>{
    const rows=Array.from({length:12},(_,slot)=>resident(String(slot),slot,{status:"idle"}));
    const ids=rows.map(r=>r.id);
    const rooms=roomsFor(ids,[],new Map(ids.map(id=>[id,""])));
    const places=(n:number,round:number)=>[...planTrips(rows,rooms,[],breakGroup(ids.slice(0,n),round))].map(([id,t])=>[id,t.kind]);
    expect(places(0,0)).toEqual([]);
    expect(places(1,0)).toEqual([["0","arcade"]]);
    expect(places(1,1)).toEqual([["0","coffee"]]);
    expect(places(2,0)).toEqual([["0","sofa"],["1","sofa"]]);
    expect(places(2,1)).toEqual([["1","pingpong"],["0","pingpong"]]);
    expect(places(12,0)).toEqual([["0","sofa"],["2","sofa"],["4","pingpong"],["6","pingpong"],["8","arcade"],["10","coffee"]]);
    expect(places(12,1)).toEqual([["1","pingpong"],["3","pingpong"],["5","sofa"],["7","sofa"],["9","coffee"],["11","arcade"]]);
    expect(places(12,12)).toEqual(places(12,0));
  });
  it("真实工作、群聊和回工位优先，不拆散其他休息小组",()=>{
    const rows=Array.from({length:6},(_,slot)=>resident(String(slot),slot,{status:"idle"}));
    const rest={ids:rows.map(r=>r.id),round:0};
    rows[1]!.status="working";
    rows[4]!.status="help";
    rows[5]!.status="paused";
    const talk={group:"art",ids:["0","1"]};
    const list=(talks:typeof talk[])=>[...planTrips(rows,[],talks,rest)].map(([id,t])=>[id,t.kind]);
    expect(list([])).toContainEqual(["4","boss"]);
    rows[4]!.status="working";
    expect(list([])).toEqual([["2","pingpong"],["3","pingpong"]]);
    expect(list([talk])).toEqual([["0","meeting"],["1","meeting"],["2","pingpong"],["3","pingpong"]]);
    expect(list([{...talk,ids:["2"]}])).toEqual([]);
    expect(planTrips(rows,[],[],undefined).size).toBe(0);
  });
  it("大厅只收未入群的成员，跨群时只分配一个主工位",()=>{
    const homes=new Map([["a","art"],["b","dev"],["c","dev"],["d",""]]);
    const ids=Array.from(homes.keys());
    expect(encodeLayout(ids,[group,other],homes)).toEqual([
      {id:"0",groups:["0"],previous:"0"},{id:"1",groups:["0","1"],previous:"1"},
      {id:"2",groups:["1"],previous:"1"},{id:"3",groups:[]}
    ]);
    const rooms=roomsFor(ids,[group,other],homes);
    expect(rooms.map(r=>r.seats)).toEqual([["a"],["b","c"],["d"]]);
    expect(rooms[0]?.members).toEqual(["a","b"]);
    expect(encodeLayout(ids,[group],homes)[1]).toEqual({id:"1",groups:["0"]});
  });
  it("超过 24 人后可以换层，没有丢失或复制机器人",()=>{
    const ids=Array.from({length:30},(_,i)=>String(i));
    const rooms=roomsFor(ids,[{...group,memberIds:ids}],new Map(ids.map(id=>[id,"art"])));
    expect(rooms.map(r=>r.seats.length)).toEqual([6,6,6,6,6]);
    expect(rooms.flatMap(r=>r.seats)).toEqual(ids);
  });
  it("不让已离群、排队或完成的成员参加讨论",()=>{
    const replies=["running","queued","completed","running"].map((status,i)=>({status,botId:"abcd"[i]}));
    expect(activeDiscussion(group,[{replies} as BotGroupPost])).toEqual({group:"art",ids:["a"]});
  });
  it("需要本人处理的成员优先去老板办公室，不占用会议和验收的位置",()=>{
    const rows=[resident("a",5,{review:true,status:"review"}),resident("b",6),
      resident("c",13,{group:"dev",lead:true}),resident("d",14,{status:"idle"}),resident("e",20,{status:"help"})];
    const trips=planTrips(rows,[],[{group:"dev",ids:["a","b","c","e"]}],{ids:["d"],round:1});
    expect([...trips.values()].map(t=>t.kind)).toEqual(["boss","review","meeting","meeting","coffee"]);
    expect(trips.get("c")?.path.at(-1)?.x).toBe(-8);
    expect(trips.get("e")?.kind).toBe("boss");
    expect(planTrips(rows,[],[],undefined).has("c")).toBe(false);
  });
  it("桌前最多三位，空出位置补入下一位，其余来访者保持原位",()=>{
    const rows=[0,1,2,3].map(slot=>resident(String(slot),slot,{status:"help"}));
    const rooms=roomsFor(rows.map(r=>r.id),[],new Map(rows.map(r=>[r.id,""])));
    const before=planTrips(rows,rooms,[],undefined);
    expect([...before.keys()]).toEqual(["0","1","2"]);
    expect(new Set([...before.values()].map(t=>t.path.at(-1)?.z)).size).toBe(3);
    rows[0]!.status="working";
    const after=planTrips(rows,rooms,[],undefined,0,before);
    expect([...after.keys()]).toEqual(["1","2","3"]);
    expect(after.get("3")?.path.at(-1)).toEqual(before.get("0")?.path.at(-1));
    expect(after.get("2")).toEqual(before.get("2"));
  });
  it("单人跨群回复时走向目标房间，非工作中的成员不会模拟串门",()=>{
    const rooms=roomsFor(["b"],[group,other],new Map([["b","art"]]));
    const discussion=[{group:"dev",ids:["b"]}];
    expect(planTrips([resident("b",1)],rooms,discussion,undefined).get("b")?.kind).toBe("visit");
    expect(planTrips([resident("b",1,{status:"paused"})],rooms,discussion,undefined).size).toBe(0);
  });
});
