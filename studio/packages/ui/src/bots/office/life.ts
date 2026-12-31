import type { Task } from "@amo-studio/protocol";

export function officeTime(hour:number){
  const light=hour>=22||hour<6?"night":hour>=17?"sunset":"morning";
  return {light,lunch:hour===12} as const;
}

// A cosmetic trait follows the bot, even when it changes teams or seats.
const traits=["喜欢独处","喜欢串门","喜欢庆祝"] as const;
export function personality(id:string){
  let hash=0;
  for(const char of id)hash=(hash*31+char.charCodeAt(0))>>>0;
  return traits[hash%traits.length]!;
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
