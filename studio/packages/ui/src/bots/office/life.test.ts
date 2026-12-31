import { expect, it } from "vitest";
import { companyProgress, newWinners, officeCovers, officeTime, personality } from "./life.js";
import { mealGroup, planTrips, roomsFor, type Resident } from "./layout.js";

it("工位封面每轮不重复，名单重排和重开后仍跟随本人",()=>{
  const ids=["a","d","g","j","m","p","s"];
  const covers=["cat","lounge","desk"];
  const assigned=officeCovers(ids,covers);
  expect(officeCovers([...ids].reverse(),covers)).toEqual(assigned);
  expect(officeCovers(ids,covers)).toEqual(assigned);
  for(const start of [0,3])expect(new Set(ids.slice(start,start+3).map(id=>assigned.get(id)))).toEqual(new Set(covers));
  expect(covers).toContain(assigned.get("s"));
  expect(officeCovers(ids,[]).size).toBe(0);
});
it("本地时间进入午餐和夜班，整点后退出",()=>{
  expect([5,6,11,12,13,17,21,22,23].map(h=>officeTime(h).light)).toEqual(["night","morning","morning","morning","morning","sunset","sunset","night","night"]);
  expect([11,12,13].map(h=>officeTime(h).lunch)).toEqual([false,true,false]);
});
it("本机任务去重，重开回收奖杯，只有新完成的持卡人才庆祝",()=>{
  const task={id:"1",column:"done",holderBot:{id:"c",name:"晨",profileId:"local"}} as const;
  const none=companyProgress([{...task,column:"doing"},{...task,botId:"c"}]);
  const first=companyProgress([task,task]);
  expect(none).toMatchObject({count:0,awards:0,next:1});
  expect(first).toMatchObject({count:1,awards:1,next:5});
  expect([...newWinners(none.completed,first.completed)]).toEqual(["c"]);
  expect(newWinners(first.completed,first.completed).size).toBe(0);
  expect(newWinners(first.completed,none.completed).size).toBe(0);
});
it("轮流吃饭与性格动作只给空闲成员，来访优先于午餐和撸猫",()=>{
  const ids=["a","b","c"];
  const rows:Resident[]=ids.map((id,slot)=>({id,slot,group:"",status:"idle",caption:"空闲",project:"",title:"",color:"",lead:false,review:false}));
  const rooms=roomsFor(ids,[],new Map(ids.map(id=>[id,""])));
  const destinations=(rest:ReturnType<typeof mealGroup>)=>[...planTrips(rows,rooms,[],rest)].map(([id,t])=>[id,t.kind]);
  expect(ids.map(personality)).toEqual(["喜欢串门","喜欢庆祝","喜欢独处"]);
  expect(destinations({ids,round:2})).toEqual([["a","social"],["c","coffee"]]);
  expect(destinations({ids:["b"],round:2})).toEqual([["b","arcade"]]);
  expect(destinations(mealGroup(ids,0))).toEqual([["a","noodles"],["b","takeout"]]);
  expect(destinations(mealGroup(ids,1))).toEqual([["c","noodles"],["a","takeout"]]);
  expect(destinations({ids:[],round:0,pet:"a"})).toEqual([["a","pet"]]);
  rows[0]!.status="help";rows[1]!.status="working";
  expect(destinations(mealGroup(ids,0))).toEqual([["a","boss"]]);
  expect(destinations({ids:[],round:0,pet:"a"})).toEqual([["a","boss"]]);
});
