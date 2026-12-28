import { describe, expect, it } from "vitest";
import type { BotGroupPost } from "@amo-studio/protocol";
import { activeDiscussion, encodeLayout, planTrips, roomsFor, type Resident } from "./layout.js";

const group={id:"art", name:"视觉",memberIds:["a","b"]};
const other={id:"dev", name:"开发",memberIds:["b","c"]};
function resident(id:string,slot:number,fields:Partial<Resident>={}):Resident {
  return {id,slot,status:"working",caption:"工作中",project:"",color:"",title:"",lead:false,group:"art",review:false,...fields};
}

describe("机器人办公室",()=>{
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
    expect(rooms.map(r=>r.seats.length)).toEqual([8,8,8,6]);
    expect(rooms.flatMap(r=>r.seats)).toEqual(ids);
  });
  it("不让已离群、排队或完成的成员参加讨论",()=>{
    const replies=["running","queued","completed","running"].map((status,i)=>({status,botId:"abcd"[i]}));
    expect(activeDiscussion(group,[{replies} as BotGroupPost])).toEqual({group:"art",ids:["a"]});
  });
  it("会议和验收只占用一个位置，有待处理事项就回到工位",()=>{
    const rows=[resident("a",5,{review:true,status:"review"}),resident("b",6),
      resident("c",13,{group:"dev",lead:true}),resident("d",14,{status:"idle"}),resident("e",20,{status:"help"})];
    const trips=planTrips(rows,[],[{group:"dev",ids:["a","b","c","e"]}],"d");
    expect([...trips.values()].map(t=>t.kind)).toEqual(["review","meeting","meeting","coffee"]);
    expect(trips.get("c")?.path.at(-1)?.x).toBe(-16.8);
    expect(trips.has("e")).toBe(false);
    expect(planTrips(rows,[],[],undefined).has("c")).toBe(false);
  });
  it("单人跨群回复时走向目标房间，非工作中的成员不会模拟串门",()=>{
    const rooms=roomsFor(["b"],[group,other],new Map([["b","art"]]));
    const discussion=[{group:"dev",ids:["b"]}];
    expect(planTrips([resident("b",1)],rooms,discussion,undefined).get("b")?.kind).toBe("visit");
    expect(planTrips([resident("b",1,{status:"paused"})],rooms,discussion,undefined).size).toBe(0);
  });
});
