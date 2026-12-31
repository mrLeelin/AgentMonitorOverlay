import { bays, dinerSeats, floorGrid, leisureAreas, petSpot, placement, seatsPerBay, visitorSpots } from "./floor.js";
import { personality } from "./life.js";
import type { BotGroup, BotGroupPost } from "@amo-studio/protocol";
import type { BotNavStatus } from "../botNavStatus.js";

export interface OfficeRoom {
  group: string;
  name: string;
  seats: string[];
  members: string[];
}
export interface Resident {
  id: string;
  slot: number;
  status: BotNavStatus;
  caption: string;
  title: string;
  project: string;
  color: string;
  group: string;
  lead: boolean;
  review: boolean;
}
export interface Discussion { group: string; ids: string[] }

export function activeDiscussion(group: BotGroup, posts: BotGroupPost[]): Discussion {
  const byThread = new Map<string, Set<string>>();
  for (const post of posts) {
    const running = post.replies.filter(reply => reply.status === "running");
    if (!running.length) continue;
    const key = post.rootPostId ?? post.id;
    const ids = byThread.get(key) ?? new Set<string>();
    byThread.set(key, ids);
    for (const reply of running) ids.add(reply.botId);
    if (post.author) ids.add(post.author.botId);
  }
  // Unrelated single-recipient requests in one group must not turn into a meeting.
  const threads = [...byThread.values()].map(ids=>group.memberIds.filter(id=>ids.has(id)));
  return { group:group.id, ids:threads.sort((a,b)=>b.length-a.length)[0]??[] };
}

// The worker gets only ephemeral roster indexes. Neither bot names nor work content leave the renderer.
export function encodeLayout(ids: string[], groups: readonly BotGroup[], previous: ReadonlyMap<string, string>) {
  const indexes = groups.map(group => new Set(group.memberIds));
  return ids.map((id, index) => {
    const allowed = indexes.flatMap((members, i) => members.has(id) ? [String(i)] : []);
    const old = String(groups.findIndex(g => g.id === previous.get(id)));
    return { id: String(index), groups: allowed, ...(allowed.includes(old) ? {previous: old} : {}) };
  });
}

export function roomsFor(ids: string[], groups: readonly BotGroup[], homes: ReadonlyMap<string,string>) {
  const rooms: OfficeRoom[] = [];
  const visible = new Set(ids);
  for (const group of [...groups, {id:"", name:"公共办公区", memberIds:ids.filter(id => !homes.get(id))}]) {
    const members = group.memberIds.filter(id => visible.has(id));
    const seats = ids.filter(id => homes.get(id) === group.id);
    if (!group.id && !seats.length && groups.length) continue;
    for (let offset = 0; offset < Math.max(seats.length,1); offset += seatsPerBay) {
      const suffix = seats.length > seatsPerBay ? " · " + (offset / seatsPerBay + 1) : "";
      rooms.push({ name:group.name + suffix, group:group.id, seats:seats.slice(offset,offset+seatsPerBay), members });
    }
  }
  return rooms;
}

export type Destination = "desk" | "meeting" | "review" | "coffee" | "visit" | "sofa" | "pingpong" | "arcade" | "boss" | "pet" | "noodles" | "takeout" | "social";
export interface BreakGroup { ids:string[]; round:number; lunch?:boolean; pet?:string }
export function mealGroup(ids:string[],round:number):BreakGroup {
  return {round,lunch:true,ids:Array.from({length:Math.min(ids.length,dinerSeats.length)},(_,i)=>ids[(round*dinerSeats.length+i)%ids.length]!)};
}
export function breakGroup(idle:string[],round:number):BreakGroup {
  // Spread departures across desk islands instead of emptying the first one.
  const count=Math.min(idle.length,6,Math.max(2,Math.ceil(idle.length/2)));
  const ids=Array.from({length:count},(_,i)=>idle[(round+Math.floor(i*idle.length/count))%idle.length]!);
  return {ids,round};
}
export interface Point { x:number; z:number; yaw:number }
export type Trip = { kind: Destination; path:Point[] };
const spot = (x:number, z:number, yaw = 0) => ({x,z,yaw});

// React refreshes work summaries more often than routes change. Cache only anonymous
// seat coordinates for the current floor geometry, never member identities or tasks.
let cachedFloor: { key:string; grid:ReturnType<typeof floorGrid>; routes:Map<string,Point[]> } | undefined;

// A path runs from a fixed desk to a shared space. Walking back retraces the same aisle.
export function planTrips(rows: Resident[], rooms: OfficeRoom[], talks: Discussion[], resting: BreakGroup | undefined, level=0, previous?:ReadonlyMap<string,Trip>) {
  const trips = new Map<string,Trip>();
  const available = (id:string) => rows.find(r => r.id === id && r.status !== "paused" && r.status !== "help" && !trips.has(id));
  const send = (row:Resident,kind:Destination,target:Point) => {
    const key=rooms.length+":"+level;
    if(cachedFloor?.key!==key) cachedFloor={key,grid:floorGrid(rooms.length,level),routes:new Map()};
    const routeKey=[row.slot,target.x,target.z,target.yaw].join("/");
    const path=cachedFloor.routes.get(routeKey)??cachedFloor.grid.route(row.slot,target.x,target.z);
    if(!path.length)return;
    path[path.length-1]!.yaw=target.yaw;
    cachedFloor.routes.set(routeKey,path);
    trips.set(row.id,{kind,path});
  };
  // Keep a visitor's place when another request is resolved. Reassigning it
  // would make the visitor walk back to the desk and then come here again.
  const visitors=rows.filter(r=>r.status==="help");
  const free=new Set(visitorSpots);
  for(const row of visitors){
    const last=previous?.get(row.id);
    const seat=last?.kind==="boss"&&visitorSpots.find(p=>p.z===last.path.at(-1)?.z);
    if(seat&&free.delete(seat))send(row,"boss",seat);
  }
  for(const row of visitors){
    if(trips.has(row.id))continue;
    const seat=free.values().next().value;
    if(!seat)break;
    free.delete(seat);send(row,"boss",seat);
  }
  const reviewer = rows.find(r => r.review && available(r.id));
  if (reviewer) send(reviewer,"review",spot(-6.6,-5,Math.PI));
  let meeting = false;
  for (const talk of talks) {
    const members = talk.ids.flatMap(id => available(id) ?? []);
    if (!meeting && members.length >= 2) {
      meeting = true;
      members.sort((a,b)=>Number(b.lead)-Number(a.lead)).slice(0,3).forEach((row,i)=>{
        const x = [-8,-7.1,-6.2][i]!;
        send(row,"meeting",spot(x,-2.5,Math.PI));
      });
    } else {
      const index = rooms.findIndex(room => room.group===talk.group);
      const guest = members.find(row => row.group !== talk.group && row.status==="working");
      if (index>=0 && guest && !Array.from(trips.values()).some(t=>t.kind==="visit")) {
        const bay=bays[index]!;
        send(guest,"visit",spot(bay.cx,Math.sign(bay.cz)*.8,bay.cz<0?Math.PI:0));
      }
    }
  }
  if(!resting)return trips;
  const {sofa,table,arcade}=leisureAreas(rooms.length);
  const {ids,round}=resting;
  const idle=(i:number)=>{
    const id=ids[i];
    const row=id&&available(id);
    return row&&row.status==="idle"&&!talks.some(t=>t.ids.includes(row.id))?row:undefined;
  };
  if(resting.lunch){
    dinerSeats.forEach((seat,i)=>{
      const row=idle(i);
      if(row)send(row,i===0?"noodles":"takeout",seat);
    });
    return trips;
  }
  if(resting.pet){
    const row=available(resting.pet);
    if(row?.status==="idle"&&!talks.some(t=>t.ids.includes(row.id)))send(row,"pet",petSpot);
  }
  // Alternate free visits with shared games so small teams can still pair up.
  if(round%3===2){
    const used=new Set<number>();
    for(let i=0;i<ids.length;i++){
      const row=idle(i);
      if(!row||used.has(row.slot))continue;
      const trait=personality(row.id);
      if(trait==="喜欢独处"){
        if(!used.has(-1)){send(row,"coffee",spot(6.3,-4.8,Math.PI));used.add(-1)}
      }else if(trait==="喜欢串门"){
        const hosts=rows.filter(r=>r.id!==row.id&&r.status==="idle"&&available(r.id)&&!used.has(r.slot)&&!talks.some(t=>t.ids.includes(r.id)));
        const host=hosts.find(r=>r.group!==row.group)??hosts[0];
        if(!host)continue;
        const seat=placement(host.slot);
        send(row,"social",spot(seat.x,seat.entryZ,seat.turn));used.add(host.slot);
      }else if(!used.has(-2)){send(row,"arcade",spot(arcade.x,arcade.z+.9,Math.PI));used.add(-2)}
    }
    return trips;
  }
  // Keep partners fixed until the next break. A change of work state cancels
  // that pair instead of sending a replacement through a returning partner.
  let index=0;
  const pair=(game:boolean)=>{
    if(ids.length<index+2)return;
    const left=idle(index++),right=idle(index++);
    if(!left||!right)return;
    for(const [row,side] of [[left,-1],[right,1]] as const){
      if(game&&table)send(row,"pingpong",spot(table.x+side*1.8,table.z,-side*Math.PI/2));
      else {
        send(row,"sofa",spot(sofa.x+side*.8,sofa.z+1,Math.PI));
        // Only the last step from the aisle may enter the reserved cushion.
        const trip=trips.get(row.id);
        if(trip)trip.path=[...trip.path,spot(sofa.x+side*.8,sofa.z+.06,-side*.94)];
      }
    }
  };
  const playFirst=!!table&&round%2===1;
  pair(playFirst);
  if(table)pair(!playFirst);
  for(const coffee of [round%2===1,round%2===0]){
    if(index>=ids.length)break;
    const row=idle(index++);
    if(row) {
      if(coffee)send(row,"coffee",spot(6.3,-4.8,Math.PI));
      else send(row,"arcade",spot(arcade.x,arcade.z+.9,Math.PI));
    }
  }
  return trips;
}
