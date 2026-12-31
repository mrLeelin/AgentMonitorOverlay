import type { Task } from "@amo-studio/protocol";

export function officeTime(hour:number){
  const light=hour>=22||hour<6?"night":hour>=17?"sunset":"morning";
  return {light,lunch:hour===12} as const;
}

// A cosmetic trait follows the bot, even when it changes teams or seats.
const traits=["喜欢独处","喜欢串门","喜欢庆祝"] as const;
function botHash(id:string){
  let hash=0;
  for(const char of id)hash=(hash*31+char.charCodeAt(0))>>>0;
  return hash;
}
export function personality(id:string){
  return traits[botHash(id)%traits.length]!;
}

// 名单按名字展示，封面按稳定的 ID 顺序抽取，改名和状态刷新不洗牌。每轮用完再重复。
export function officeCovers(ids:readonly string[],covers:readonly string[]){
  const result=new Map<string,string>();
  if(!covers.length)return result;
  const remaining:string[]=[];
  for(const id of [...ids].sort()){
    if(!remaining.length)remaining.push(...covers);
    const index=botHash(id)%remaining.length;
    result.set(id,remaining.splice(index,1)[0]!);
  }
  return result;
}

export const milestones=[1,5,10,25,50,100,500,1000];
export function companyProgress(tasks:readonly Pick<Task,"id"|"botId"|"remote"|"column"|"holderBot"|"executorBot">[]){
  const completed=new Map<string,string>();
  for(const task of tasks){
    if(task.column==="done"&&!task.botId&&!task.remote)completed.set(task.id,task.holderBot?.id??task.executorBot?.id??"");
  }
  const count=completed.size;
  return {count,completed,next:milestones.find(n=>n>count),awards:milestones.filter(n=>n<=count).length};
}

export function newWinners(before:ReadonlyMap<string,string>,after:ReadonlyMap<string,string>){
  const winners=new Set<string>();
  for(const [id,owner] of after)if(owner&&!before.has(id))winners.add(owner);
  return winners;
}
